'use strict';

/**
 * device-audit.js — Device Audit Trail & Shared-Device / Credential-Sharing Detection
 * ────────────────────────────────────────────────────────────────────────────────────
 * - Multi-layer device identity reconciliation (`X-Device-Id` + `HttpOnly` `wf_did` cookie + `X-Device-Meta` + UA parser).
 * - Always anchored to the Primary Identity Database (never fragmented across `dbwins_worldfert2`).
 * - Always attributes activity to the real physical operator (`actorSub`, NEVER `Access-As` effective `sub`).
 * - 30s single-flight buffered touch flush prevents `ownerPool` starvation on SQL Server 2008 R2 Express.
 * - Real-time CRITICAL shared-device alert engine with `ADMIN` auto-exemption, `ALLOWED_SHARED` kiosk exemption,
 *   1-hour notification rate-limit, Webhook alert (`obs.alert`), and optional LINE OA push to `ADMIN` users.
 * - Strictly SQL Server 2008 R2 compat-80 safe (no CONCAT, TRY_CAST, TRY_CONVERT, IIF, THROW, OFFSET, STRING_AGG).
 */

const crypto = require('crypto');

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const COOKIE_NAME = 'wf_did';
const COOKIE_MAX_AGE_SEC = 63072000; // 2 years
const MAX_META_HEADER_BYTES = 2048;
const MAX_KNOWN_BINDINGS = 5000;
const ALERT_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const FLUSH_INTERVAL_MS = 30 * 1000;
const VALID_ALERT_RESOLVE_STATUSES = new Set(['ACKNOWLEDGED', 'RESOLVED', 'DISMISSED_KIOSK']);
const LINE_PUSH_SETTING_KEY = 'DEVICE_ALERT_LINE_PUSH_ENABLED';

const schemaReadyCache = new Map(); // cacheKey -> { ready: true, hasUserRole: boolean, hasApiAuditDeviceId: boolean }
const touchBuffer = new Map();      // `${deviceId}:${actorUserId}` -> buffered touch
const knownBindings = new Set();    // `${deviceId}:${actorUserId}`
const inFlightAuthChecks = new Set();

let flushTimer = null;
let flushing = false;

function runOnIdentityDb(fn) {
  const db = require('../db');
  if (typeof db.getTarget !== 'function' || db.getTarget() !== 'onprem') return fn();
  const activeDb = require('./active-database');
  const primary = activeDb.primaryDatabase();
  if (!primary) throw Object.assign(new Error('PRIMARY_DATABASE_REQUIRED'), { status: 503 });
  return db.runWithTarget('onprem', fn, primary);
}

function getSchemaCacheKey() {
  const db = require('../db');
  return JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
}

function clearDeviceAuditCache() {
  schemaReadyCache.clear();
  touchBuffer.clear();
  knownBindings.clear();
  inFlightAuthChecks.clear();
}

async function getSchemaCapabilities(queryFn) {
  const key = getSchemaCacheKey();
  if (!queryFn && schemaReadyCache.has(key)) return schemaReadyCache.get(key);
  const qf = queryFn || require('../db').wfQuery;
  try {
    const res = await qf(`
      SELECT
        OBJECT_ID('wf.ClientDevice', 'U') AS ClientDeviceId,
        OBJECT_ID('wf.UserDeviceBinding', 'U') AS UserDeviceBindingId,
        OBJECT_ID('wf.DeviceSecurityAlert', 'U') AS DeviceSecurityAlertId,
        OBJECT_ID('wf.UserRole', 'U') AS UserRoleId,
        COL_LENGTH('wf.ApiAuditLog', 'DeviceId') AS ApiAuditDeviceIdCol
    `);
    const row = res?.recordset?.[0] || {};
    const caps = {
      ready: row.ClientDeviceId != null && row.UserDeviceBindingId != null && row.DeviceSecurityAlertId != null,
      hasUserRole: row.UserRoleId != null,
      hasApiAuditDeviceId: row.ApiAuditDeviceIdCol != null,
    };
    if (!queryFn && caps.ready) schemaReadyCache.set(key, caps);
    return caps;
  } catch {
    return { ready: false, hasUserRole: false, hasApiAuditDeviceId: false };
  }
}

function clampStr(val, maxLen) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeDeviceId(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return DEVICE_ID_RE.test(trimmed) ? trimmed : null;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(rawVal);
    } catch {
      out[name] = rawVal;
    }
  }
  return out;
}

function decodeDeviceMetaHeader(raw) {
  if (!raw || typeof raw !== 'string') return {};
  if (Buffer.byteLength(raw, 'utf8') > MAX_META_HEADER_BYTES) return {};
  try {
    const normalized = raw.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const jsonStr = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8');
    if (jsonStr.length > MAX_META_HEADER_BYTES * 2) return {};
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseUserAgentDevice(uaRaw) {
  const ua = String(uaRaw || '');
  if (!ua.trim()) {
    return { deviceType: 'UNKNOWN', deviceModel: null, osName: null, browserName: null };
  }

  let browserName = null;
  if (/\bLine\/[\d.]+/i.test(ua)) browserName = 'LINE IAB';
  else if (/\b(Edg|EdgA|EdgiOS)\/[\d.]+/i.test(ua)) browserName = 'Edge';
  else if (/\bSamsungBrowser\/[\d.]+/i.test(ua)) browserName = 'Samsung Internet';
  else if (/\bOPR\/[\d.]+/i.test(ua)) browserName = 'Opera';
  else if (/\b(Firefox|FxiOS)\/[\d.]+/i.test(ua)) browserName = 'Firefox';
  else if (/\b(Chrome|CriOS)\/[\d.]+/i.test(ua)) browserName = 'Chrome';
  else if (/\bSafari\/[\d.]+/i.test(ua)) browserName = 'Safari';

  let osName = null;
  let deviceType = 'UNKNOWN';
  let deviceModel = null;

  const androidMatch = ua.match(/Android\s+([\d.]+)/i);
  if (androidMatch) {
    osName = `Android ${androidMatch[1]}`;
    const paren = ua.match(/\(([^)]+)\)/);
    if (paren) {
      const tokens = paren[1].split(';').map(s => s.trim()).filter(Boolean);
      const modelToken = tokens.find(t =>
        !/^Linux$/i.test(t) &&
        !/^U$/i.test(t) &&
        !/^K$/i.test(t) &&
        !/^Android\b/i.test(t) &&
        !/^wv$/i.test(t) &&
        !/^[a-z]{2}(?:-[a-z]{2})?$/i.test(t)
      );
      if (modelToken) {
        deviceModel = clampStr(modelToken.replace(/\s+Build\/.*$/i, '').trim(), 120);
      }
    }
    const isTabletModel = Boolean(deviceModel && /^(SM-[TXP]|Tab|Pad|TB-|Lenovo\s+Tab|Mi\s+Pad|Redmi\s+Pad|CPH.*Pad)/i.test(deviceModel));
    deviceType = (!/\bMobile\b/i.test(ua) || isTabletModel) ? 'TABLET' : 'MOBILE';
  } else if (/\biPad\b/i.test(ua)) {
    const ver = ua.match(/OS\s+([\d_]+)/i);
    osName = ver ? `iPadOS ${ver[1].replace(/_/g, '.')}` : 'iPadOS';
    deviceType = 'TABLET';
    deviceModel = 'iPad';
  } else if (/\biPhone\b/i.test(ua)) {
    const ver = ua.match(/iPhone\s+OS\s+([\d_]+)/i);
    osName = ver ? `iOS ${ver[1].replace(/_/g, '.')}` : 'iOS';
    deviceType = 'MOBILE';
    deviceModel = 'iPhone';
  } else if (/Windows NT\s+([\d.]+)/i.test(ua)) {
    const ver = ua.match(/Windows NT\s+([\d.]+)/i)[1];
    osName = ver === '10.0' ? 'Windows 10/11' : `Windows NT ${ver}`;
    deviceType = 'DESKTOP';
    deviceModel = 'Windows PC';
  } else if (/Mac OS X\s+([\d_]+)/i.test(ua)) {
    const ver = ua.match(/Mac OS X\s+([\d_]+)/i)[1].replace(/_/g, '.');
    osName = `macOS ${ver}`;
    deviceType = 'DESKTOP';
    deviceModel = 'Mac';
  } else if (/\bCrOS\b/i.test(ua)) {
    osName = 'ChromeOS';
    deviceType = 'DESKTOP';
    deviceModel = 'Chromebook';
  } else if (/\bLinux\b/i.test(ua)) {
    osName = 'Linux';
    deviceType = 'DESKTOP';
    deviceModel = 'Linux PC';
  }

  return { deviceType, deviceModel, osName, browserName };
}

function computeSignatureHash(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const norm = v => (v ? String(v).trim().toLowerCase() : '');
  const traits = [
    norm(meta.deviceModel),
    norm(meta.osName),
    norm(meta.gpuRenderer),
    norm(meta.screenSpec),
    norm(meta.timezone),
  ];
  const nonEmptyCount = traits.filter(Boolean).length;
  if (nonEmptyCount < 2) return null;
  const dt = meta.deviceType && meta.deviceType !== 'UNKNOWN' ? norm(meta.deviceType) : '';
  const payload = [dt, ...traits].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function setDeviceCookie(req, res, deviceId) {
  if (!res || res.headersSent || !deviceId) return;
  const isSecure = Boolean(
    req?.secure ||
    String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase().split(',')[0].trim() === 'https'
  );
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(deviceId)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${COOKIE_MAX_AGE_SEC}`,
  ];
  if (isSecure) parts.push('Secure');
  const cookieHeader = parts.join('; ');
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookieHeader);
  } else if (typeof res.setHeader === 'function') {
    const prev = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : null;
    if (!prev) res.setHeader('Set-Cookie', cookieHeader);
    else if (Array.isArray(prev)) res.setHeader('Set-Cookie', [...prev, cookieHeader]);
    else res.setHeader('Set-Cookie', [prev, cookieHeader]);
  }
}

function resolveDeviceContext(req, res, options = {}) {
  const cookies = parseCookies(req?.headers?.cookie || '');
  const cookieId = sanitizeDeviceId(cookies[COOKIE_NAME]);
  const headerId = sanitizeDeviceId(req?.headers?.['x-device-id'] || (typeof req?.get === 'function' ? req.get('x-device-id') : null));
  const fallbackId = sanitizeDeviceId(options.fallbackDeviceId);

  let deviceId = null;
  if (cookieId) {
    deviceId = cookieId;
  } else if (headerId) {
    deviceId = headerId;
  } else if (fallbackId) {
    deviceId = fallbackId;
  } else if (options.generateIfMissing) {
    deviceId = crypto.randomUUID();
  }

  if (deviceId && res && !res.headersSent && (!cookieId || cookieId !== deviceId)) {
    setDeviceCookie(req, res, deviceId);
  }

  const ua = req?.headers?.['user-agent'] || (typeof req?.get === 'function' ? req.get('user-agent') : '') || '';
  const uaParsed = parseUserAgentDevice(ua);
  const headerMeta = decodeDeviceMetaHeader(req?.headers?.['x-device-meta'] || (typeof req?.get === 'function' ? req.get('x-device-meta') : null));
  const bodyMeta = req?.body?.deviceInfo && typeof req.body.deviceInfo === 'object' && !Array.isArray(req.body.deviceInfo)
    ? req.body.deviceInfo
    : {};
  const clientMeta = { ...headerMeta, ...bodyMeta };

  // Upgrade iPad desktop-mode Safari when touch points > 1 on macOS
  let deviceType = clampStr(clientMeta.deviceType, 20)?.toUpperCase() || uaParsed.deviceType || 'UNKNOWN';
  if (!['DESKTOP', 'TABLET', 'MOBILE', 'UNKNOWN'].includes(deviceType)) {
    deviceType = uaParsed.deviceType || 'UNKNOWN';
  }
  if (deviceType === 'DESKTOP' && /macOS/i.test(uaParsed.osName || '') && Number(clientMeta.maxTouchPoints) > 1) {
    deviceType = 'TABLET';
  }

  const deviceModel = clampStr(clientMeta.deviceModel || clientMeta.model, 120) || uaParsed.deviceModel;
  const osName = clampStr(
    clientMeta.osName ||
    (clientMeta.platform ? `${clientMeta.platform}${clientMeta.platformVersion ? ' ' + clientMeta.platformVersion : ''}` : null),
    80
  ) || uaParsed.osName;
  const browserName = clampStr(clientMeta.browserName, 80) || uaParsed.browserName;
  const gpuRenderer = clampStr(clientMeta.gpuRenderer, 160);
  const screenSpec = clampStr(clientMeta.screenSpec || clientMeta.screen, 40);
  const timezone = clampStr(clientMeta.timezone || clientMeta.tz, 60);

  const meta = {
    deviceType,
    deviceModel,
    osName,
    browserName,
    gpuRenderer,
    screenSpec,
    timezone,
    maxTouchPoints: Number.isFinite(Number(clientMeta.maxTouchPoints)) ? Number(clientMeta.maxTouchPoints) : null,
    hardwareConcurrency: Number.isFinite(Number(clientMeta.hardwareConcurrency)) ? Number(clientMeta.hardwareConcurrency) : null,
    deviceMemory: Number.isFinite(Number(clientMeta.deviceMemory)) ? Number(clientMeta.deviceMemory) : null,
    standalone: clientMeta.pwaStandalone === true || clientMeta.standalone === true,
  };
  meta.signatureHash = computeSignatureHash(meta);
  meta.platformMetaJson = clampStr(JSON.stringify({
    timezone: meta.timezone,
    maxTouchPoints: meta.maxTouchPoints,
    hardwareConcurrency: meta.hardwareConcurrency,
    deviceMemory: meta.deviceMemory,
    standalone: meta.standalone,
  }), 4000);

  if (req) {
    req.deviceId = deviceId;
    req.deviceMeta = meta;
  }

  return { deviceId, cookieId, headerId, meta };
}

function getActorUserId(user) {
  const id = Number(user?.actorSub ?? user?.actorId ?? user?.sub ?? user?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function rememberBinding(key) {
  if (knownBindings.size >= MAX_KNOWN_BINDINGS) {
    const oldest = knownBindings.values().next().value;
    if (oldest !== undefined) knownBindings.delete(oldest);
  }
  knownBindings.add(key);
}

async function upsertDeviceAndBinding(qf, {
  deviceId,
  actorUserId,
  ipAddress = null,
  userAgent = null,
  meta = {},
  requestDelta = 1,
  loginDelta = 0,
  authMethod = null,
  lastSeenAt = null,
}) {
  const { sql } = require('../db');
  const seenAt = lastSeenAt ? new Date(lastSeenAt) : new Date();
  const deviceType = clampStr(meta?.deviceType, 20) || 'UNKNOWN';

  await qf(`
    MERGE wf.ClientDevice WITH (HOLDLOCK) AS target
    USING (SELECT @deviceId AS DeviceId) AS source
    ON target.DeviceId = source.DeviceId
    WHEN MATCHED THEN
      UPDATE SET
        SignatureHash    = COALESCE(@signatureHash, target.SignatureHash),
        DeviceType       = CASE WHEN @deviceType <> 'UNKNOWN' THEN @deviceType ELSE target.DeviceType END,
        DeviceModel      = COALESCE(@deviceModel, target.DeviceModel),
        OsName           = COALESCE(@osName, target.OsName),
        BrowserName      = COALESCE(@browserName, target.BrowserName),
        GpuRenderer      = COALESCE(@gpuRenderer, target.GpuRenderer),
        ScreenSpec       = COALESCE(@screenSpec, target.ScreenSpec),
        PlatformMetaJson = COALESCE(@platformMetaJson, target.PlatformMetaJson),
        LastIpAddress    = COALESCE(@ipAddress, target.LastIpAddress),
        LastUserAgent    = COALESCE(@userAgent, target.LastUserAgent),
        LastSeenAt       = CASE WHEN @seenAt > target.LastSeenAt THEN @seenAt ELSE target.LastSeenAt END,
        TotalRequests    = target.TotalRequests + @requestDelta
    WHEN NOT MATCHED THEN
      INSERT (
        DeviceId, SignatureHash, DeviceType, DeviceModel, OsName, BrowserName,
        GpuRenderer, ScreenSpec, PlatformMetaJson, LastIpAddress, LastUserAgent,
        FirstSeenAt, LastSeenAt, TotalRequests
      )
      VALUES (
        @deviceId, @signatureHash, @deviceType, @deviceModel, @osName, @browserName,
        @gpuRenderer, @screenSpec, @platformMetaJson, @ipAddress, @userAgent,
        @seenAt, @seenAt, @requestDelta
      );
  `, {
    deviceId:         { type: sql.NVarChar(64), value: deviceId },
    signatureHash:    { type: sql.NVarChar(64), value: clampStr(meta?.signatureHash, 64) },
    deviceType:       { type: sql.VarChar(20), value: deviceType },
    deviceModel:      { type: sql.NVarChar(120), value: clampStr(meta?.deviceModel, 120) },
    osName:           { type: sql.NVarChar(80), value: clampStr(meta?.osName, 80) },
    browserName:      { type: sql.NVarChar(80), value: clampStr(meta?.browserName, 80) },
    gpuRenderer:      { type: sql.NVarChar(160), value: clampStr(meta?.gpuRenderer, 160) },
    screenSpec:       { type: sql.NVarChar(40), value: clampStr(meta?.screenSpec, 40) },
    platformMetaJson: { type: sql.NVarChar(sql.MAX), value: clampStr(meta?.platformMetaJson, 4000) },
    ipAddress:        { type: sql.NVarChar(80), value: clampStr(ipAddress, 80) },
    userAgent:        { type: sql.NVarChar(500), value: clampStr(userAgent, 500) },
    seenAt:           { type: sql.DateTime2, value: seenAt },
    requestDelta:     { type: sql.BigInt, value: Math.max(0, Math.trunc(Number(requestDelta) || 0)) },
  });

  if (Number.isInteger(actorUserId) && actorUserId > 0) {
    const isLogin = loginDelta > 0;
    await qf(`
      MERGE wf.UserDeviceBinding WITH (HOLDLOCK) AS target
      USING (SELECT @userId AS UserId, @deviceId AS DeviceId) AS source
      ON target.UserId = source.UserId AND target.DeviceId = source.DeviceId
      WHEN MATCHED THEN
        UPDATE SET
          LastSeenAt     = CASE WHEN @seenAt > target.LastSeenAt THEN @seenAt ELSE target.LastSeenAt END,
          LastLoginAt    = CASE WHEN @isLogin = 1 THEN @seenAt ELSE target.LastLoginAt END,
          LoginCount     = target.LoginCount + @loginDelta,
          RequestCount   = target.RequestCount + @requestDelta,
          LastIpAddress  = COALESCE(@ipAddress, target.LastIpAddress),
          LastAuthMethod = COALESCE(@authMethod, target.LastAuthMethod)
      WHEN NOT MATCHED THEN
        INSERT (
          UserId, DeviceId, FirstSeenAt, LastSeenAt, LastLoginAt,
          LoginCount, RequestCount, LastIpAddress, LastAuthMethod
        )
        VALUES (
          @userId, @deviceId, @seenAt, @seenAt, CASE WHEN @isLogin = 1 THEN @seenAt ELSE NULL END,
          @loginDelta, @requestDelta, @ipAddress, @authMethod
        );
    `, {
      userId:       { type: sql.Int, value: actorUserId },
      deviceId:     { type: sql.NVarChar(64), value: deviceId },
      seenAt:       { type: sql.DateTime2, value: seenAt },
      isLogin:      { type: sql.Int, value: isLogin ? 1 : 0 },
      loginDelta:   { type: sql.Int, value: Math.max(0, Math.trunc(Number(loginDelta) || 0)) },
      requestDelta: { type: sql.BigInt, value: Math.max(0, Math.trunc(Number(requestDelta) || 0)) },
      ipAddress:    { type: sql.NVarChar(80), value: clampStr(ipAddress, 80) },
      authMethod:   { type: sql.VarChar(20), value: clampStr(authMethod, 20) },
    });
  }
}

async function getDeviceAlertLinePushEnabled(queryFn) {
  const exec = async () => {
    const { sql, wfQuery } = require('../db');
    const qf = queryFn || wfQuery;
    try {
      const res = await qf(
        `SELECT TOP 1 SettingValue FROM wf.SystemSetting WITH (NOLOCK) WHERE SettingKey = @key`,
        { key: { type: sql.NVarChar(100), value: LINE_PUSH_SETTING_KEY } }
      );
      return String(res?.recordset?.[0]?.SettingValue || '').trim().toLowerCase() === 'true';
    } catch {
      return false;
    }
  };
  return queryFn ? exec() : runOnIdentityDb(exec);
}

async function setDeviceAlertLinePushEnabled(enabled, adminUserId, ipAddress = null, options = {}) {
  const val = enabled ? 'true' : 'false';
  const exec = async () => {
    const { sql, wfTransaction } = require('../db');
    const { logChangeEvent } = require('./policy-contract');
    return wfTransaction(async (tx) => {
      const prevRes = await tx.request()
        .input('key', sql.NVarChar(100), LINE_PUSH_SETTING_KEY)
        .query(`SELECT TOP 1 SettingValue FROM wf.SystemSetting WHERE SettingKey = @key`);
      const prevVal = String(prevRes?.recordset?.[0]?.SettingValue || 'false').trim().toLowerCase() === 'true';

      await tx.request()
        .input('key', sql.NVarChar(100), LINE_PUSH_SETTING_KEY)
        .input('val', sql.NVarChar(500), val)
        .input('desc', sql.NVarChar(500), 'Enable LINE OA push alert to ADMIN when shared-device CRITICAL alert triggers')
        .query(`
          IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = @key)
            UPDATE wf.SystemSetting SET SettingValue = @val, UpdatedAt = GETUTCDATE() WHERE SettingKey = @key
          ELSE
            INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
            VALUES (@key, @val, @desc, GETUTCDATE())
        `);

      await logChangeEvent(tx, {
        entityType: 'SYSTEM_SETTING',
        entityId: LINE_PUSH_SETTING_KEY,
        action: 'UPDATE',
        beforeJson: { linePushEnabled: prevVal },
        afterJson: { linePushEnabled: Boolean(enabled) },
        userId: adminUserId,
        ipAddress,
      });

      return { linePushEnabled: Boolean(enabled) };
    });
  };
  return options.skipIdentitySwitch ? exec() : runOnIdentityDb(exec);
}

async function pushSharedDeviceLineAlerts(qf, messageText, pushLineFn) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const sender = pushLineFn || (token ? require('../routes/line').pushLine : null);
  if (!sender) return 0;
  try {
    const res = await qf(`
      SELECT DISTINCT LTRIM(RTRIM(u.LineUserId)) AS LineUserId
      FROM wf.AppUser u WITH (NOLOCK)
      WHERE u.IsActive = 1
        AND NULLIF(LTRIM(RTRIM(ISNULL(u.LineUserId, N''))), N'') IS NOT NULL
        AND (
          UPPER(ISNULL(u.Role, '')) = 'ADMIN'
          OR UPPER(ISNULL(u.RoleCode, '')) = 'ADMIN'
        )
    `);
    const recipients = (res?.recordset || []).map(r => String(r.LineUserId || '').trim()).filter(Boolean);
    let sent = 0;
    for (const lineUserId of recipients) {
      try {
        await sender(lineUserId, messageText);
        sent++;
      } catch {
        // fail-safe per recipient
      }
    }
    return sent;
  } catch {
    return 0;
  }
}

async function evaluateSharedDeviceAlert(deviceId, triggerUserId, options = {}) {
  const { sql, wfQuery } = require('../db');
  const qf = options.queryFn || wfQuery;
  const obsModule = options.obsModule || require('./observability');
  const caps = options.caps || await getSchemaCapabilities(options.queryFn);
  if (!caps.ready) return { alerted: false, reason: 'SCHEMA_NOT_READY' };

  const devRes = await qf(`
    SELECT TOP 1
      DeviceId, DeviceLabel, DeviceModel, OsName, BrowserName,
      LastIpAddress, IsAllowedShared, AssignedOwnerUserId
    FROM wf.ClientDevice WITH (NOLOCK)
    WHERE DeviceId = @deviceId
  `, { deviceId: { type: sql.NVarChar(64), value: deviceId } });

  const device = devRes?.recordset?.[0];
  if (!device) return { alerted: false, reason: 'DEVICE_NOT_FOUND' };
  if (device.IsAllowedShared === true || device.IsAllowedShared === 1) {
    return { alerted: false, reason: 'ALLOWED_SHARED' };
  }

  const userRoleClause = caps.hasUserRole
    ? `AND NOT EXISTS (SELECT 1 FROM wf.UserRole ur WITH (NOLOCK) WHERE ur.UserId = u.Id AND UPPER(ISNULL(ur.RoleCode, '')) = 'ADMIN')`
    : '';

  const usersRes = await qf(`
    SELECT
      b.UserId,
      u.Username,
      u.DisplayName,
      u.Role,
      u.RoleCode,
      b.LoginCount,
      b.RequestCount,
      b.LastLoginAt,
      b.LastSeenAt,
      b.LastIpAddress
    FROM wf.UserDeviceBinding b WITH (NOLOCK)
    JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = b.UserId
    WHERE b.DeviceId = @deviceId
      AND b.LastSeenAt >= DATEADD(day, -30, GETUTCDATE())
      AND UPPER(ISNULL(u.Role, '')) <> 'ADMIN'
      AND UPPER(ISNULL(u.RoleCode, '')) <> 'ADMIN'
      ${userRoleClause}
    ORDER BY b.LastSeenAt DESC
  `, { deviceId: { type: sql.NVarChar(64), value: deviceId } });

  const nonAdminUsers = usersRes?.recordset || [];
  // ADMIN auto-exemption: an ADMIN logging in to troubleshoot never triggers or re-opens a shared alert
  const triggerIsNonAdmin = nonAdminUsers.some(u => Number(u.UserId) === Number(triggerUserId));
  if (!triggerIsNonAdmin) {
    return { alerted: false, reason: 'ADMIN_EXEMPT' };
  }
  if (nonAdminUsers.length < 2) {
    return { alerted: false, reason: 'SINGLE_USER' };
  }

  const sortedIds = [...new Set(nonAdminUsers.map(u => Number(u.UserId)).filter(Number.isFinite))].sort((a, b) => a - b);
  const userIdsCsv = sortedIds.join(',');
  const previousUser = nonAdminUsers.find(u => Number(u.UserId) !== Number(triggerUserId)) || nonAdminUsers[1];
  const deviceDisplay = device.DeviceLabel || device.DeviceModel || device.OsName || String(deviceId).slice(0, 12);
  const userLabels = nonAdminUsers.map(u => u.DisplayName || u.Username || `User #${u.UserId}`).join(', ');
  const summary = clampStr(
    `ตรวจพบผู้ใช้ ${nonAdminUsers.length} บัญชีใช้งานบนอุปกรณ์เดียวกัน (${deviceDisplay}): ${userLabels}`,
    500
  );
  const detailsJson = JSON.stringify({
    deviceLabel: device.DeviceLabel || null,
    deviceModel: device.DeviceModel || null,
    osName: device.OsName || null,
    browserName: device.BrowserName || null,
    lastIpAddress: device.LastIpAddress || null,
    users: nonAdminUsers.map(u => ({
      userId: Number(u.UserId),
      username: u.Username,
      displayName: u.DisplayName,
      role: u.RoleCode || u.Role,
      loginCount: Number(u.LoginCount || 0),
      requestCount: Number(u.RequestCount || 0),
      lastSeenAt: u.LastSeenAt,
      lastLoginAt: u.LastLoginAt,
    })),
  });

  const existingRes = await qf(`
    SELECT TOP 1 AlertId, Status, UserIdsCsv, LastNotifiedAt, OccurrenceCount
    FROM wf.DeviceSecurityAlert WITH (NOLOCK)
    WHERE DeviceId = @deviceId AND AlertType = 'SHARED_DEVICE_MULTI_USER'
    ORDER BY AlertId DESC
  `, { deviceId: { type: sql.NVarChar(64), value: deviceId } });

  const existing = existingRes?.recordset?.[0] || null;
  if (existing && existing.Status === 'DISMISSED_KIOSK') {
    return { alerted: false, reason: 'DISMISSED_KIOSK', alertId: existing.AlertId };
  }

  let alertId;
  if (existing) {
    alertId = Number(existing.AlertId);
    const keepAck = existing.Status === 'ACKNOWLEDGED' && String(existing.UserIdsCsv || '') === userIdsCsv;
    const nextStatus = keepAck ? 'ACKNOWLEDGED' : 'OPEN';
    await qf(`
      UPDATE wf.DeviceSecurityAlert
      SET Status          = @status,
          UserIdsCsv      = @userIdsCsv,
          UserCount       = @userCount,
          TriggerUserId   = @triggerUserId,
          PreviousUserId  = @previousUserId,
          Summary         = @summary,
          DetailsJson     = @detailsJson,
          LastDetectedAt  = GETUTCDATE(),
          OccurrenceCount = OccurrenceCount + 1,
          ResolvedBy      = CASE WHEN @status = 'OPEN' THEN NULL ELSE ResolvedBy END,
          ResolvedAt      = CASE WHEN @status = 'OPEN' THEN NULL ELSE ResolvedAt END
      WHERE AlertId = @alertId
    `, {
      alertId:        { type: sql.BigInt, value: alertId },
      status:         { type: sql.VarChar(20), value: nextStatus },
      userIdsCsv:     { type: sql.NVarChar(500), value: userIdsCsv },
      userCount:      { type: sql.Int, value: nonAdminUsers.length },
      triggerUserId:  { type: sql.Int, value: Number(triggerUserId) },
      previousUserId: { type: sql.Int, value: previousUser ? Number(previousUser.UserId) : null },
      summary:        { type: sql.NVarChar(500), value: summary },
      detailsJson:    { type: sql.NVarChar(sql.MAX), value: detailsJson },
    });
  } else {
    const ins = await qf(`
      INSERT INTO wf.DeviceSecurityAlert (
        DeviceId, Severity, AlertType, Status, UserIdsCsv, UserCount,
        TriggerUserId, PreviousUserId, Summary, DetailsJson,
        FirstDetectedAt, LastDetectedAt, OccurrenceCount
      )
      OUTPUT INSERTED.AlertId
      VALUES (
        @deviceId, 'CRITICAL', 'SHARED_DEVICE_MULTI_USER', 'OPEN', @userIdsCsv, @userCount,
        @triggerUserId, @previousUserId, @summary, @detailsJson,
        GETUTCDATE(), GETUTCDATE(), 1
      )
    `, {
      deviceId:       { type: sql.NVarChar(64), value: deviceId },
      userIdsCsv:     { type: sql.NVarChar(500), value: userIdsCsv },
      userCount:      { type: sql.Int, value: nonAdminUsers.length },
      triggerUserId:  { type: sql.Int, value: Number(triggerUserId) },
      previousUserId: { type: sql.Int, value: previousUser ? Number(previousUser.UserId) : null },
      summary:        { type: sql.NVarChar(500), value: summary },
      detailsJson:    { type: sql.NVarChar(sql.MAX), value: detailsJson },
    });
    alertId = Number(ins?.recordset?.[0]?.AlertId || 0);
  }

  const lastNotifiedMs = existing?.LastNotifiedAt ? new Date(existing.LastNotifiedAt).getTime() : 0;
  const nowMs = Date.now();
  const shouldNotify = !lastNotifiedMs || !Number.isFinite(lastNotifiedMs) || (nowMs - lastNotifiedMs >= ALERT_NOTIFY_COOLDOWN_MS);
  let notified = false;
  let linePushedCount = 0;

  if (shouldNotify && alertId) {
    await qf(
      `UPDATE wf.DeviceSecurityAlert SET LastNotifiedAt = GETUTCDATE() WHERE AlertId = @alertId`,
      { alertId: { type: sql.BigInt, value: alertId } }
    );
    const alertText = `[CRITICAL SHARED DEVICE] ${summary} | IP: ${device.LastIpAddress || '-'}`;
    try {
      await Promise.resolve(obsModule.alert(alertText, `shared-device:${deviceId}`, 'critical')).catch(() => {});
    } catch { /* fail-safe */ }
    notified = true;

    const linePushOn = await getDeviceAlertLinePushEnabled(qf);
    if (linePushOn) {
      linePushedCount = await pushSharedDeviceLineAlerts(qf, `🚨 แจ้งเตือนใช้เครื่องร่วม\n${summary}\nIP: ${device.LastIpAddress || '-'}`, options.pushLineFn);
    }
  }

  return { alerted: true, alertId, notified, linePushedCount, userCount: nonAdminUsers.length };
}

async function recordDeviceAuthEvent({
  deviceId,
  actorUserId,
  ipAddress = null,
  userAgent = null,
  meta = {},
  authMethod = 'SESSION',
  queryFn = null,
  obsModule = null,
  pushLineFn = null,
}) {
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  const uid = Number(actorUserId);
  if (!cleanDeviceId || !Number.isInteger(uid) || uid <= 0) return { recorded: false, reason: 'INVALID_INPUT' };

  const exec = async () => {
    const qf = queryFn || require('../db').wfQuery;
    const caps = await getSchemaCapabilities(queryFn);
    if (!caps.ready) return { recorded: false, reason: 'SCHEMA_NOT_READY' };

    const normalizedMethod = String(authMethod || 'SESSION').toUpperCase();
    const isLogin = normalizedMethod === 'PASSWORD' || normalizedMethod === 'LINE';
    await upsertDeviceAndBinding(qf, {
      deviceId: cleanDeviceId,
      actorUserId: uid,
      ipAddress,
      userAgent,
      meta,
      requestDelta: 1,
      loginDelta: isLogin ? 1 : 0,
      authMethod: normalizedMethod,
    });
    rememberBinding(`${cleanDeviceId}:${uid}`);

    if (normalizedMethod === 'LOGOUT') {
      return { recorded: true, alerted: false };
    }

    const alertResult = await evaluateSharedDeviceAlert(cleanDeviceId, uid, {
      queryFn: qf,
      obsModule,
      pushLineFn,
      caps,
    });
    return { recorded: true, ...alertResult };
  };

  try {
    return queryFn ? await exec() : await runOnIdentityDb(exec);
  } catch {
    return { recorded: false, reason: 'ERROR' };
  }
}

function recordDeviceTouch({ deviceId, actorUserId, ipAddress = null, userAgent = null, meta = {} }) {
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  const uid = Number(actorUserId);
  if (!cleanDeviceId || !Number.isInteger(uid) || uid <= 0) return;

  const key = `${cleanDeviceId}:${uid}`;

  // First-seen (deviceId, actorUserId) in this process -> immediate single-flight check
  // (already accounts for requestDelta=1, so do NOT double-count in touchBuffer!)
  if (!knownBindings.has(key) && !inFlightAuthChecks.has(key)) {
    inFlightAuthChecks.add(key);
    Promise.resolve()
      .then(() => recordDeviceAuthEvent({
        deviceId: cleanDeviceId,
        actorUserId: uid,
        ipAddress,
        userAgent,
        meta,
        authMethod: 'SESSION',
      }))
      .catch(() => {})
      .finally(() => { inFlightAuthChecks.delete(key); });
    return;
  }

  const now = new Date();
  const existing = touchBuffer.get(key);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    if (ipAddress) existing.ipAddress = ipAddress;
    if (userAgent) existing.userAgent = userAgent;
    if (meta && Object.keys(meta).length) existing.meta = { ...existing.meta, ...meta };
  } else {
    touchBuffer.set(key, {
      deviceId: cleanDeviceId,
      actorUserId: uid,
      count: 1,
      lastSeenAt: now,
      ipAddress,
      userAgent,
      meta: meta || {},
    });
  }
}

async function flushDeviceTouches(options = {}) {
  if (flushing || touchBuffer.size === 0) return { flushed: 0 };
  flushing = true;
  const items = Array.from(touchBuffer.values());
  touchBuffer.clear();

  const exec = async () => {
    const qf = options.queryFn || require('../db').wfQuery;
    const caps = await getSchemaCapabilities(options.queryFn);
    if (!caps.ready) return { flushed: 0, skipped: 'SCHEMA_NOT_READY' };

    let flushed = 0;
    for (const item of items) {
      await upsertDeviceAndBinding(qf, {
        deviceId: item.deviceId,
        actorUserId: item.actorUserId,
        ipAddress: item.ipAddress,
        userAgent: item.userAgent,
        meta: item.meta,
        requestDelta: item.count,
        loginDelta: 0,
        authMethod: null,
        lastSeenAt: item.lastSeenAt,
      });
      flushed++;
    }
    return { flushed };
  };

  try {
    return options.queryFn ? await exec() : await runOnIdentityDb(exec);
  } catch {
    // Re-queue failed items up to a safe cap
    for (const item of items) {
      if (touchBuffer.size >= MAX_KNOWN_BINDINGS) break;
      const key = `${item.deviceId}:${item.actorUserId}`;
      const cur = touchBuffer.get(key);
      if (cur) cur.count += item.count;
      else touchBuffer.set(key, item);
    }
    return { flushed: 0, error: true };
  } finally {
    flushing = false;
  }
}

function startFlushWorker() {
  if (flushTimer) return;
  if (process.env.NODE_ENV === 'test') return;
  if (String(process.env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() === 'true') return;
  flushTimer = setInterval(() => {
    flushDeviceTouches().catch(() => {});
  }, FLUSH_INTERVAL_MS);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function stopFlushWorker() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}

function deviceContextMiddleware(req, res, next) {
  try {
    const hasAuth = Boolean(req.headers?.authorization);
    resolveDeviceContext(req, res, { generateIfMissing: hasAuth });
    res.on('finish', () => {
      if (!req.user || res.statusCode >= 500) return;
      const actorUserId = getActorUserId(req.user);
      if (!actorUserId || !req.deviceId) return;
      recordDeviceTouch({
        deviceId: req.deviceId,
        actorUserId,
        ipAddress: req.ip || null,
        userAgent: typeof req.get === 'function' ? req.get('user-agent') : req.headers?.['user-agent'],
        meta: req.deviceMeta,
      });
    });
  } catch {
    // Never block requests on device telemetry resolution
  }
  next();
}

function describeAuditAction(methodRaw, pathRaw) {
  const method = String(methodRaw || '').toUpperCase().trim();
  const cleanPath = String(pathRaw || '').split('?')[0].trim();

  if (method === 'POST' && cleanPath === '/api/auth/login') return 'เข้าสู่ระบบ (Password)';
  if (method === 'GET' && cleanPath === '/api/auth/line/callback') return 'เข้าสู่ระบบ (LINE)';
  if (method === 'POST' && cleanPath === '/api/auth/line/link') return 'ผูกบัญชี LINE และเข้าสู่ระบบ';
  if (method === 'POST' && cleanPath === '/api/auth/logout') return 'ออกจากระบบ';
  if (method === 'POST' && cleanPath === '/api/auth/access-as') return 'เปิดใช้งาน Access-As';
  if (method === 'POST' && cleanPath === '/api/auth/access-as/stop') return 'หยุดใช้งาน Access-As';
  if ((method === 'PUT' || method === 'POST') && cleanPath === '/api/auth/change-password') return 'เปลี่ยนรหัสผ่าน';
  if (method === 'POST' && cleanPath === '/api/so') return 'สร้างใบสั่งจอง (SO)';
  if ((method === 'PATCH' || method === 'POST') && /^\/api\/so\/[^/]+\/confirm$/i.test(cleanPath)) return 'ยืนยันใบสั่งจอง (SO)';
  if ((method === 'PATCH' || method === 'POST') && /^\/api\/so\/[^/]+\/cancel$/i.test(cleanPath)) return 'ยกเลิกใบสั่งจอง (SO)';
  if (method === 'POST' && cleanPath === '/api/so/bulk-cancel-delete') return 'ยกเลิก/ลบใบสั่งจองแบบกลุ่ม';
  if ((method === 'PUT' || method === 'PATCH') && /^\/api\/so\/[^/]+/i.test(cleanPath)) return 'แก้ไขใบสั่งจอง (SO)';
  if (method === 'POST' && cleanPath.startsWith('/api/trips')) return 'สร้าง/จัดการเที่ยวรถ (Sale Trip)';
  if ((method === 'PUT' || method === 'PATCH' || method === 'DELETE') && cleanPath.startsWith('/api/trips')) return 'อัปเดตเที่ยวรถ (Sale Trip)';
  if (method === 'POST' && cleanPath.startsWith('/api/quotation')) return 'สร้างใบเสนอราคา';
  if ((method === 'PUT' || method === 'PATCH') && cleanPath.startsWith('/api/quotation')) return 'แก้ไขใบเสนอราคา';
  if (cleanPath.startsWith('/api/costbook')) return 'จัดการตารางราคาทุน (Costlist)';
  if (cleanPath.startsWith('/api/pricebook')) return 'จัดการตารางราคาขาย (Pricelist)';
  if (method === 'GET' && /^\/api\/reports\/[^/]+\/export$/i.test(cleanPath)) return 'ส่งออกรายงาน Excel';
  if (cleanPath.startsWith('/api/reports/admin')) return 'ตั้งค่าสิทธิ์รายงาน';
  if (cleanPath.startsWith('/api/reports')) return 'เปิดดูรายงาน';
  if (cleanPath.startsWith('/api/settings')) return 'อัปเดตการตั้งค่าระบบ';
  if (cleanPath.startsWith('/api/native-documents')) return 'ออกเอกสาร WinSpeed Native';
  if (cleanPath.startsWith('/api/edit-requests')) return 'คำขออนุมัติ/แก้ไขราคา';
  if (cleanPath.startsWith('/api/rebate')) return 'จัดการรายการ Rebate';
  if (cleanPath.startsWith('/api/budget')) return 'จัดการงบประมาณส่งเสริมการขาย';
  if (cleanPath.startsWith('/api/giveaway')) return 'จัดการของแถม/โควตา';
  if (cleanPath.startsWith('/api/coupons')) return 'จัดการตั๋วปุ๋ย/ใบขน';
  if (cleanPath.startsWith('/api/papertrail')) return 'บันทึก Paper Trail เอกสาร';
  if (cleanPath.startsWith('/api/master')) return 'จัดการข้อมูลหลัก (Master)';
  if (cleanPath.startsWith('/api/ops/devices')) return 'จัดการทะเบียนอุปกรณ์ / ปิดแจ้งเตือน';
  if (cleanPath.startsWith('/api/admin-management')) return 'จัดการผู้ใช้งาน/สิทธิ์ระบบ';

  return `${method} ${cleanPath}`.trim();
}

async function getOpenDeviceAlertCount(queryFn = null) {
  const exec = async () => {
    const qf = queryFn || require('../db').wfQuery;
    const caps = await getSchemaCapabilities(queryFn);
    if (!caps.ready) return 0;
    const res = await qf(`
      SELECT COUNT(*) AS Cnt
      FROM wf.DeviceSecurityAlert WITH (NOLOCK)
      WHERE Status = 'OPEN'
    `);
    return Number(res?.recordset?.[0]?.Cnt || 0);
  };
  try {
    return queryFn ? await exec() : await runOnIdentityDb(exec);
  } catch {
    return 0;
  }
}

async function getUserDeviceSummaryMap(userIds = [], queryFn = null) {
  const cleanIds = [...new Set((userIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  const map = new Map();
  if (!cleanIds.length) return map;

  const exec = async () => {
    const qf = queryFn || require('../db').wfQuery;
    const caps = await getSchemaCapabilities(queryFn);
    if (!caps.ready) return map;

    const { sql } = require('../db');
    const inputs = {};
    const placeholders = cleanIds.map((id, idx) => {
      const name = `u${idx}`;
      inputs[name] = { type: sql.Int, value: id };
      return `@${name}`;
    });

    const bindingsRes = await qf(`
      SELECT
        b.UserId,
        b.DeviceId,
        b.RequestCount,
        d.DeviceLabel,
        d.DeviceModel,
        d.OsName,
        d.AssignedOwnerUserId
      FROM wf.UserDeviceBinding b WITH (NOLOCK)
      JOIN wf.ClientDevice d WITH (NOLOCK) ON d.DeviceId = b.DeviceId
      WHERE b.UserId IN (${placeholders.join(', ')})
    `, inputs);

    const openAlertsRes = await qf(`
      SELECT DeviceId, UserIdsCsv
      FROM wf.DeviceSecurityAlert WITH (NOLOCK)
      WHERE Status = 'OPEN'
    `);

    const openAlertByDevice = new Set((openAlertsRes?.recordset || []).map(r => String(r.DeviceId)));
    const byUser = new Map();
    for (const row of bindingsRes?.recordset || []) {
      const uid = Number(row.UserId);
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(row);
    }

    for (const uid of cleanIds) {
      const list = byUser.get(uid) || [];
      const ownerDev = list.find(d => Number(d.AssignedOwnerUserId) === uid);
      const topDev = ownerDev || [...list].sort((a, b) => Number(b.RequestCount || 0) - Number(a.RequestCount || 0))[0] || null;
      const sharedAlertCount = list.filter(d => openAlertByDevice.has(String(d.DeviceId))).length;
      const primaryDeviceLabel = topDev
        ? (topDev.DeviceLabel || topDev.DeviceModel || topDev.OsName || String(topDev.DeviceId).slice(0, 12))
        : null;
      map.set(uid, {
        totalDevices: list.length,
        sharedAlertCount,
        hasSharedAlert: sharedAlertCount > 0,
        primaryDeviceLabel,
      });
    }
    return map;
  };

  try {
    return queryFn ? await exec() : await runOnIdentityDb(exec);
  } catch {
    return map;
  }
}

async function getDeviceAuditOverview({
  days = 30,
  search = '',
  onlyShared = false,
  onlyOpenAlerts = false,
  canManage = false,
  queryFn = null,
} = {}) {
  const parsedDays = Number(days);
  const windowDays = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(Math.trunc(parsedDays), 3650) : 0;
  const searchLower = String(search || '').trim().toLowerCase();

  const emptyPayload = {
    days: windowDays,
    canManage: Boolean(canManage),
    linePushEnabled: false,
    kpis: {
      openCriticalAlerts: 0,
      totalDevices: 0,
      onlineDevices: 0,
      allowedSharedDevices: 0,
      usersTracked: 0,
      softSignatureHints: 0,
    },
    alerts: [],
    softHints: [],
    users: [],
    devices: [],
    allUsers: [],
  };

  const exec = async () => {
    const { sql, wfQuery } = require('../db');
    const qf = queryFn || wfQuery;
    const caps = await getSchemaCapabilities(queryFn);
    if (!caps.ready) return emptyPayload;

    // Flush buffered touches first so overview reflects live requests
    if (!queryFn) await flushDeviceTouches().catch(() => {});

    const linePushEnabled = await getDeviceAlertLinePushEnabled(qf);

    const devicesRes = await qf(`
      SELECT
        d.DeviceId, d.SignatureHash, d.DeviceType, d.DeviceModel, d.OsName, d.BrowserName,
        d.GpuRenderer, d.ScreenSpec, d.LastIpAddress, d.LastUserAgent,
        d.DeviceLabel, d.AssignedOwnerUserId, d.AssetTag, d.CompanySimPhone,
        d.IsAllowedShared, d.SharedReason, d.AdminNotes,
        d.FirstSeenAt, d.LastSeenAt, d.TotalRequests,
        ou.DisplayName AS AssignedOwnerName,
        ou.Username AS AssignedOwnerUsername,
        CASE WHEN d.LastSeenAt >= DATEADD(minute, -15, GETUTCDATE()) THEN 1 ELSE 0 END AS IsOnline
      FROM wf.ClientDevice d WITH (NOLOCK)
      LEFT JOIN wf.AppUser ou WITH (NOLOCK) ON ou.Id = d.AssignedOwnerUserId
      ORDER BY d.LastSeenAt DESC
    `);

    const isAdminExpr = caps.hasUserRole
      ? `CASE WHEN UPPER(ISNULL(u.Role, '')) = 'ADMIN' OR UPPER(ISNULL(u.RoleCode, '')) = 'ADMIN' OR EXISTS (SELECT 1 FROM wf.UserRole ur WITH (NOLOCK) WHERE ur.UserId = u.Id AND UPPER(ISNULL(ur.RoleCode, '')) = 'ADMIN') THEN 1 ELSE 0 END AS IsAdmin`
      : `CASE WHEN UPPER(ISNULL(u.Role, '')) = 'ADMIN' OR UPPER(ISNULL(u.RoleCode, '')) = 'ADMIN' THEN 1 ELSE 0 END AS IsAdmin`;

    const bindingsRes = await qf(`
      SELECT
        b.UserId, b.DeviceId, b.FirstSeenAt, b.LastSeenAt, b.LastLoginAt,
        b.LoginCount, b.RequestCount, b.LastIpAddress, b.LastAuthMethod,
        u.Username, u.DisplayName, u.Role, u.RoleCode, u.PositionCode,
        p.PositionName,
        ${isAdminExpr}
      FROM wf.UserDeviceBinding b WITH (NOLOCK)
      JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = b.UserId
      LEFT JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode
      ORDER BY b.LastSeenAt DESC
    `);

    const alertsRes = await qf(`
      SELECT
        a.AlertId, a.DeviceId, a.Severity, a.AlertType, a.Status,
        a.UserIdsCsv, a.UserCount, a.TriggerUserId, a.PreviousUserId,
        a.Summary, a.DetailsJson, a.FirstDetectedAt, a.LastDetectedAt,
        a.OccurrenceCount, a.LastNotifiedAt, a.ResolvedBy, a.ResolvedAt, a.ResolutionNote,
        ru.DisplayName AS ResolvedByName
      FROM wf.DeviceSecurityAlert a WITH (NOLOCK)
      LEFT JOIN wf.AppUser ru WITH (NOLOCK) ON ru.Id = a.ResolvedBy
      ORDER BY
        CASE a.Status WHEN 'OPEN' THEN 0 WHEN 'ACKNOWLEDGED' THEN 1 ELSE 2 END,
        a.LastDetectedAt DESC
    `);

    const allUsersRes = await qf(`
      SELECT u.Id, u.Username, u.DisplayName, u.Role, u.RoleCode, u.PositionCode, p.PositionName
      FROM wf.AppUser u WITH (NOLOCK)
      LEFT JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode
      WHERE u.IsActive = 1
      ORDER BY u.DisplayName, u.Username
    `);

    const nowMs = Date.now();
    const cutoffMs = windowDays > 0 ? nowMs - windowDays * 24 * 60 * 60 * 1000 : 0;
    const inWindow = ts => {
      if (!windowDays) return true;
      if (!ts) return false;
      const ms = new Date(ts).getTime();
      return Number.isFinite(ms) && ms >= cutoffMs;
    };

    const rawDevices = devicesRes?.recordset || [];
    const rawBindings = bindingsRes?.recordset || [];
    const rawAlerts = alertsRes?.recordset || [];
    const allUsers = (allUsersRes?.recordset || []).map(u => ({
      id: Number(u.Id),
      username: u.Username,
      displayName: u.DisplayName || u.Username,
      role: u.RoleCode || u.Role || 'USER',
      positionCode: u.PositionCode || null,
      positionName: u.PositionName || null,
    }));

    const deviceMap = new Map();
    for (const d of rawDevices) {
      deviceMap.set(d.DeviceId, {
        deviceId: d.DeviceId,
        signatureHash: d.SignatureHash || null,
        deviceType: d.DeviceType || 'UNKNOWN',
        deviceModel: d.DeviceModel || null,
        osName: d.OsName || null,
        browserName: d.BrowserName || null,
        gpuRenderer: d.GpuRenderer || null,
        screenSpec: d.ScreenSpec || null,
        lastIpAddress: d.LastIpAddress || null,
        lastUserAgent: d.LastUserAgent || null,
        deviceLabel: d.DeviceLabel || null,
        assignedOwnerUserId: d.AssignedOwnerUserId != null ? Number(d.AssignedOwnerUserId) : null,
        assignedOwnerName: d.AssignedOwnerName || null,
        assignedOwnerUsername: d.AssignedOwnerUsername || null,
        assetTag: d.AssetTag || null,
        companySimPhone: d.CompanySimPhone || null,
        isAllowedShared: Boolean(d.IsAllowedShared === true || d.IsAllowedShared === 1),
        sharedReason: d.SharedReason || null,
        adminNotes: d.AdminNotes || null,
        firstSeenAt: d.FirstSeenAt,
        lastSeenAt: d.LastSeenAt,
        totalRequests: Number(d.TotalRequests || 0),
        isOnline: Boolean(d.IsOnline === 1 || d.IsOnline === true),
        userCount: 0,
        nonAdminUserCount: 0,
        openAlertCount: 0,
        hasOpenAlert: false,
        users: [],
      });
    }

    const bindingsByDevice = new Map();
    const bindingsByUser = new Map();
    for (const b of rawBindings) {
      const entry = {
        userId: Number(b.UserId),
        deviceId: b.DeviceId,
        username: b.Username || `user-${b.UserId}`,
        displayName: b.DisplayName || b.Username || `User #${b.UserId}`,
        role: b.RoleCode || b.Role || 'USER',
        isAdmin: Boolean(b.IsAdmin === 1 || b.IsAdmin === true || String(b.Role || '').toUpperCase() === 'ADMIN' || String(b.RoleCode || '').toUpperCase() === 'ADMIN'),
        positionCode: b.PositionCode || null,
        positionName: b.PositionName || null,
        firstSeenAt: b.FirstSeenAt,
        lastSeenAt: b.LastSeenAt,
        lastLoginAt: b.LastLoginAt,
        loginCount: Number(b.LoginCount || 0),
        requestCount: Number(b.RequestCount || 0),
        lastIpAddress: b.LastIpAddress || null,
        lastAuthMethod: b.LastAuthMethod || null,
      };
      if (!bindingsByDevice.has(entry.deviceId)) bindingsByDevice.set(entry.deviceId, []);
      bindingsByDevice.get(entry.deviceId).push(entry);

      if (!bindingsByUser.has(entry.userId)) bindingsByUser.set(entry.userId, []);
      bindingsByUser.get(entry.userId).push(entry);
    }

    const openAlertsByDevice = new Map();
    for (const a of rawAlerts) {
      if (a.Status === 'OPEN') {
        openAlertsByDevice.set(a.DeviceId, (openAlertsByDevice.get(a.DeviceId) || 0) + 1);
      }
    }

    for (const [did, dev] of deviceMap.entries()) {
      const list = bindingsByDevice.get(did) || [];
      const windowList = list.filter(b => inWindow(b.lastSeenAt));
      dev.users = list.map(u => ({
        userId: u.userId,
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        isAdmin: u.isAdmin,
        positionCode: u.positionCode,
        positionName: u.positionName,
        loginCount: u.loginCount,
        requestCount: u.requestCount,
        firstSeenAt: u.firstSeenAt,
        lastSeenAt: u.lastSeenAt,
        lastLoginAt: u.lastLoginAt,
        lastIpAddress: u.lastIpAddress,
        lastAuthMethod: u.lastAuthMethod,
      }));
      dev.userCount = windowList.length;
      dev.nonAdminUserCount = windowList.filter(u => !u.isAdmin).length;
      dev.openAlertCount = openAlertsByDevice.get(did) || 0;
      dev.hasOpenAlert = dev.openAlertCount > 0;
    }

    // Build Alerts list
    let alerts = rawAlerts
      .filter(a => (a.Status === 'OPEN' || a.Status === 'ACKNOWLEDGED' || inWindow(a.LastDetectedAt)))
      .map(a => {
        const dev = deviceMap.get(a.DeviceId) || null;
        const userIds = String(a.UserIdsCsv || '').split(',').map(Number).filter(Number.isFinite);
        const devUsers = bindingsByDevice.get(a.DeviceId) || [];
        const matchedUsers = devUsers.filter(u => userIds.includes(u.userId));
        return {
          alertId: Number(a.AlertId),
          deviceId: a.DeviceId,
          severity: a.Severity || 'CRITICAL',
          alertType: a.AlertType || 'SHARED_DEVICE_MULTI_USER',
          status: a.Status,
          userIdsCsv: a.UserIdsCsv || '',
          userIds,
          userCount: Number(a.UserCount || matchedUsers.length),
          triggerUserId: Number(a.TriggerUserId),
          previousUserId: a.PreviousUserId != null ? Number(a.PreviousUserId) : null,
          summary: a.Summary,
          firstDetectedAt: a.FirstDetectedAt,
          lastDetectedAt: a.LastDetectedAt,
          occurrenceCount: Number(a.OccurrenceCount || 1),
          lastNotifiedAt: a.LastNotifiedAt,
          resolvedBy: a.ResolvedBy != null ? Number(a.ResolvedBy) : null,
          resolvedByName: a.ResolvedByName || null,
          resolvedAt: a.ResolvedAt,
          resolutionNote: a.ResolutionNote || null,
          deviceLabel: dev?.deviceLabel || null,
          deviceType: dev?.deviceType || null,
          deviceModel: dev?.deviceModel || null,
          osName: dev?.osName || null,
          browserName: dev?.browserName || null,
          gpuRenderer: dev?.gpuRenderer || null,
          lastIpAddress: dev?.lastIpAddress || null,
          assignedOwnerUserId: dev?.assignedOwnerUserId ?? null,
          assignedOwnerName: dev?.assignedOwnerName || null,
          isAllowedShared: Boolean(dev?.isAllowedShared),
          device: dev,
          users: matchedUsers,
        };
      });

    if (onlyOpenAlerts) {
      alerts = alerts.filter(a => a.status === 'OPEN' || a.status === 'ACKNOWLEDGED');
    }

    // Build Soft Signature Hints (same SignatureHash + same LastIpAddress across >= 2 distinct non-ADMIN users on distinct DeviceIds)
    const sigIpBuckets = new Map();
    for (const dev of deviceMap.values()) {
      if (!dev.signatureHash || !dev.lastIpAddress || dev.isAllowedShared) continue;
      if (!inWindow(dev.lastSeenAt)) continue;
      const bucketKey = `${dev.signatureHash}|${dev.lastIpAddress}`;
      if (!sigIpBuckets.has(bucketKey)) sigIpBuckets.set(bucketKey, []);
      sigIpBuckets.get(bucketKey).push(dev);
    }

    const softHints = [];
    for (const [, groupDevs] of sigIpBuckets.entries()) {
      if (groupDevs.length < 2) continue;
      const userEntries = [];
      const seenUserIds = new Set();
      for (const dev of groupDevs) {
        const list = (bindingsByDevice.get(dev.deviceId) || []).filter(b => !b.isAdmin && inWindow(b.lastSeenAt));
        for (const b of list) {
          seenUserIds.add(b.userId);
          userEntries.push({
            userId: b.userId,
            username: b.username,
            displayName: b.displayName,
            role: b.role,
            deviceId: dev.deviceId,
            lastSeenAt: b.lastSeenAt,
          });
        }
      }
      if (seenUserIds.size < 2) continue;
      // Exclude if all devices in this bucket already have an OPEN hard alert
      if (groupDevs.every(d => d.hasOpenAlert)) continue;
      const latestHintSeen = groupDevs.reduce((max, d) => (!max || new Date(d.lastSeenAt) > new Date(max) ? d.lastSeenAt : max), null);
      softHints.push({
        signatureHash: groupDevs[0].signatureHash,
        ipAddress: groupDevs[0].lastIpAddress,
        deviceIds: groupDevs.map(d => d.deviceId),
        deviceCount: groupDevs.length,
        userCount: seenUserIds.size,
        deviceModel: groupDevs[0].deviceModel || null,
        osName: groupDevs[0].osName || null,
        browserName: groupDevs[0].browserName || null,
        lastSeenAt: latestHintSeen,
        devices: groupDevs.map(d => ({
          deviceId: d.deviceId,
          deviceLabel: d.deviceLabel,
          deviceModel: d.deviceModel,
          osName: d.osName,
          browserName: d.browserName,
          lastSeenAt: d.lastSeenAt,
        })),
        users: userEntries,
      });
    }

    // Build Per-User Device Profiles
    let users = [];
    for (const [uid, list] of bindingsByUser.entries()) {
      const sample = list[0];
      const totalReq = list.reduce((sum, b) => sum + Number(b.requestCount || 0), 0);
      const ownerBinding = list.find(b => Number(deviceMap.get(b.deviceId)?.assignedOwnerUserId) === uid);
      const sorted = [...list].sort((a, b) => Number(b.requestCount || 0) - Number(a.requestCount || 0));
      const primaryBinding = ownerBinding || sorted[0] || null;

      const userDevices = sorted.map(b => {
        const dev = deviceMap.get(b.deviceId) || {};
        const usagePct = totalReq > 0 ? Math.round((Number(b.requestCount || 0) / totalReq) * 100) : 0;
        return {
          deviceId: b.deviceId,
          deviceLabel: dev.deviceLabel || null,
          deviceType: dev.deviceType || 'UNKNOWN',
          deviceModel: dev.deviceModel || null,
          osName: dev.osName || null,
          browserName: dev.browserName || null,
          lastIpAddress: b.lastIpAddress || dev.lastIpAddress || null,
          isAllowedShared: Boolean(dev.isAllowedShared),
          isOwner: Number(dev.assignedOwnerUserId) === uid,
          isAssignedOwner: Number(dev.assignedOwnerUserId) === uid,
          isPrimary: primaryBinding ? b.deviceId === primaryBinding.deviceId : false,
          isOnline: Boolean(dev.isOnline),
          loginCount: b.loginCount,
          requestCount: b.requestCount,
          usagePct,
          firstSeenAt: b.firstSeenAt,
          lastSeenAt: b.lastSeenAt,
          lastLoginAt: b.lastLoginAt,
          lastAuthMethod: b.lastAuthMethod,
          hasOpenAlert: Boolean(dev.hasOpenAlert),
        };
      });

      const primaryDevObj = userDevices.find(d => d.isPrimary) || null;
      const sharedAlertCount = userDevices.filter(d => d.hasOpenAlert).length;
      const activeDevicesInWindow = list.filter(b => inWindow(b.lastSeenAt)).length;
      const lastSeenAt = list.reduce((max, b) => (!max || new Date(b.lastSeenAt) > new Date(max) ? b.lastSeenAt : max), null);
      const isOnline = list.some(b => Boolean(deviceMap.get(b.deviceId)?.isOnline) && (nowMs - new Date(b.lastSeenAt).getTime() <= 15 * 60 * 1000));

      users.push({
        userId: uid,
        username: sample.username,
        displayName: sample.displayName,
        role: sample.role,
        positionCode: sample.positionCode,
        positionName: sample.positionName,
        totalDevices: userDevices.length,
        totalRequests: totalReq,
        activeDevicesInWindow,
        isOnline,
        lastSeenAt,
        sharedAlertCount,
        hasSharedAlert: sharedAlertCount > 0,
        primaryDevice: primaryDevObj,
        devices: userDevices,
      });
    }

    users.sort((a, b) => (Number(b.hasSharedAlert) - Number(a.hasSharedAlert)) || (b.totalDevices - a.totalDevices));

    let devices = Array.from(deviceMap.values()).filter(d => inWindow(d.lastSeenAt) || d.hasOpenAlert || d.isAllowedShared);
    if (onlyShared) {
      devices = devices.filter(d => d.nonAdminUserCount >= 2 || d.hasOpenAlert || d.isAllowedShared);
    }

    // Apply search filter cleanly across alerts, users, devices
    if (searchLower) {
      const matchStr = v => String(v || '').toLowerCase().includes(searchLower);
      const matchDevice = d => !d ? false : (
        matchStr(d.deviceId) || matchStr(d.deviceLabel) || matchStr(d.deviceModel) ||
        matchStr(d.osName) || matchStr(d.browserName) || matchStr(d.lastIpAddress) ||
        matchStr(d.assetTag) || matchStr(d.companySimPhone) || matchStr(d.assignedOwnerName) ||
        (d.users || []).some(u => matchStr(u.displayName) || matchStr(u.username))
      );
      devices = devices.filter(matchDevice);
      alerts = alerts.filter(a =>
        matchStr(a.summary) || matchDevice(a.device) ||
        (a.users || []).some(u => matchStr(u.displayName) || matchStr(u.username))
      );
      users = users.filter(u =>
        matchStr(u.displayName) || matchStr(u.username) || matchStr(u.positionCode) ||
        (u.devices || []).some(d => matchStr(d.deviceLabel) || matchStr(d.deviceModel) || matchStr(d.deviceId) || matchStr(d.lastIpAddress))
      );
    }

    const allDeviceList = Array.from(deviceMap.values());
    return {
      days: windowDays,
      canManage: Boolean(canManage),
      linePushEnabled,
      kpis: {
        openCriticalAlerts: rawAlerts.filter(a => a.Status === 'OPEN').length,
        totalDevices: allDeviceList.filter(d => inWindow(d.lastSeenAt)).length,
        onlineDevices: allDeviceList.filter(d => d.isOnline).length,
        allowedSharedDevices: allDeviceList.filter(d => d.isAllowedShared).length,
        usersTracked: bindingsByUser.size,
        softSignatureHints: softHints.length,
      },
      alerts,
      softHints,
      users,
      devices,
      allUsers,
    };
  };

  return queryFn ? exec() : runOnIdentityDb(exec);
}

async function getDeviceForensicDetail(deviceId, { days = 30, userId = null, limit = 200, queryFn = null } = {}) {
  const cleanId = sanitizeDeviceId(deviceId);
  if (!cleanId) throw Object.assign(new Error('INVALID_DEVICE_ID'), { status: 400, code: 'INVALID_DEVICE_ID' });

  const parsedDays = Number(days);
  const windowDays = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(Math.trunc(parsedDays), 3650) : 0;
  const maxRows = Math.min(Math.max(1, Math.trunc(Number(limit) || 200)), 500);
  const filterUserId = userId != null && userId !== '' ? Number(userId) : null;

  const exec = async () => {
    const { sql, wfQuery } = require('../db');
    const qf = queryFn || wfQuery;
    const caps = await getSchemaCapabilities(queryFn);
    if (!caps.ready) throw Object.assign(new Error('DEVICE_AUDIT_SCHEMA_NOT_READY'), { status: 503 });

    const devRes = await qf(`
      SELECT TOP 1
        d.DeviceId, d.SignatureHash, d.DeviceType, d.DeviceModel, d.OsName, d.BrowserName,
        d.GpuRenderer, d.ScreenSpec, d.PlatformMetaJson, d.LastIpAddress, d.LastUserAgent,
        d.DeviceLabel, d.AssignedOwnerUserId, d.AssetTag, d.CompanySimPhone,
        d.IsAllowedShared, d.SharedReason, d.AdminNotes,
        d.UpdatedBy, d.UpdatedAt, d.FirstSeenAt, d.LastSeenAt, d.TotalRequests,
        ou.DisplayName AS AssignedOwnerName,
        CASE WHEN d.LastSeenAt >= DATEADD(minute, -15, GETUTCDATE()) THEN 1 ELSE 0 END AS IsOnline
      FROM wf.ClientDevice d WITH (NOLOCK)
      LEFT JOIN wf.AppUser ou WITH (NOLOCK) ON ou.Id = d.AssignedOwnerUserId
      WHERE d.DeviceId = @deviceId
    `, { deviceId: { type: sql.NVarChar(64), value: cleanId } });

    const d = devRes?.recordset?.[0];
    if (!d) throw Object.assign(new Error('DEVICE_NOT_FOUND'), { status: 404, code: 'DEVICE_NOT_FOUND' });

    const isAdminExpr = caps.hasUserRole
      ? `CASE WHEN UPPER(ISNULL(u.Role, '')) = 'ADMIN' OR UPPER(ISNULL(u.RoleCode, '')) = 'ADMIN' OR EXISTS (SELECT 1 FROM wf.UserRole ur WITH (NOLOCK) WHERE ur.UserId = u.Id AND UPPER(ISNULL(ur.RoleCode, '')) = 'ADMIN') THEN 1 ELSE 0 END AS IsAdmin`
      : `CASE WHEN UPPER(ISNULL(u.Role, '')) = 'ADMIN' OR UPPER(ISNULL(u.RoleCode, '')) = 'ADMIN' THEN 1 ELSE 0 END AS IsAdmin`;

    const usersRes = await qf(`
      SELECT
        b.UserId, b.FirstSeenAt, b.LastSeenAt, b.LastLoginAt,
        b.LoginCount, b.RequestCount, b.LastIpAddress, b.LastAuthMethod,
        u.Username, u.DisplayName, u.Role, u.RoleCode, u.PositionCode,
        p.PositionName,
        ${isAdminExpr}
      FROM wf.UserDeviceBinding b WITH (NOLOCK)
      JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = b.UserId
      LEFT JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode
      WHERE b.DeviceId = @deviceId
      ORDER BY b.LastSeenAt DESC
    `, { deviceId: { type: sql.NVarChar(64), value: cleanId } });

    const alertsRes = await qf(`
      SELECT
        a.AlertId, a.DeviceId, a.Severity, a.AlertType, a.Status,
        a.UserIdsCsv, a.UserCount, a.TriggerUserId, a.PreviousUserId,
        a.Summary, a.FirstDetectedAt, a.LastDetectedAt, a.OccurrenceCount,
        a.ResolvedBy, a.ResolvedAt, a.ResolutionNote,
        ru.DisplayName AS ResolvedByName
      FROM wf.DeviceSecurityAlert a WITH (NOLOCK)
      LEFT JOIN wf.AppUser ru WITH (NOLOCK) ON ru.Id = a.ResolvedBy
      WHERE a.DeviceId = @deviceId
      ORDER BY a.LastDetectedAt DESC
    `, { deviceId: { type: sql.NVarChar(64), value: cleanId } });

    let actions = [];
    const ipCounts = new Map();

    if (caps.hasApiAuditDeviceId) {
      const datePredicate = windowDays > 0 ? 'AND l.CreatedAt >= DATEADD(day, -@windowDays, GETUTCDATE())' : '';
      const userPredicate = Number.isInteger(filterUserId) && filterUserId > 0 ? 'AND l.ActorUserId = @filterUserId' : '';
      const actRes = await qf(`
        SELECT TOP (${maxRows})
          l.Id, l.ActorUserId, l.EffectiveUserId, l.Method, l.Path,
          l.StatusCode, l.DurationMs, l.IpAddress, l.UserAgent, l.CreatedAt, l.DeviceId,
          au.DisplayName AS ActorName, au.Username AS ActorUsername, COALESCE(au.RoleCode, au.Role) AS ActorRole,
          eu.DisplayName AS EffectiveName, eu.Username AS EffectiveUsername
        FROM wf.ApiAuditLog l WITH (NOLOCK)
        LEFT JOIN wf.AppUser au WITH (NOLOCK) ON au.Id = l.ActorUserId
        LEFT JOIN wf.AppUser eu WITH (NOLOCK) ON eu.Id = l.EffectiveUserId
        WHERE l.DeviceId = @deviceId
          ${datePredicate}
          ${userPredicate}
        ORDER BY l.CreatedAt DESC
      `, {
        deviceId: { type: sql.NVarChar(64), value: cleanId },
        ...(windowDays > 0 ? { windowDays: { type: sql.Int, value: windowDays } } : {}),
        ...(Number.isInteger(filterUserId) && filterUserId > 0 ? { filterUserId: { type: sql.Int, value: filterUserId } } : {}),
      });

      actions = (actRes?.recordset || []).map(row => {
        if (row.IpAddress) {
          const prev = ipCounts.get(row.IpAddress);
          if (prev) {
            prev.count += 1;
            prev.hitCount += 1;
            if (new Date(row.CreatedAt) > new Date(prev.lastSeenAt)) prev.lastSeenAt = row.CreatedAt;
          } else {
            ipCounts.set(row.IpAddress, { ipAddress: row.IpAddress, count: 1, hitCount: 1, lastSeenAt: row.CreatedAt });
          }
        }
        const actorId = row.ActorUserId != null ? Number(row.ActorUserId) : null;
        const effectiveId = row.EffectiveUserId != null ? Number(row.EffectiveUserId) : null;
        const actorDisplayName = row.ActorName || row.ActorUsername || (actorId ? `User #${actorId}` : '-');
        const effectiveDisplayName = row.EffectiveName || row.EffectiveUsername || null;
        return {
          id: Number(row.Id),
          createdAt: row.CreatedAt,
          actorUserId: actorId,
          actorName: actorDisplayName,
          actorDisplayName,
          actorUsername: row.ActorUsername || null,
          actorRole: row.ActorRole || null,
          effectiveUserId: effectiveId,
          effectiveName: effectiveDisplayName,
          effectiveDisplayName,
          effectiveUsername: row.EffectiveUsername || null,
          isAccessAs: Boolean(actorId && effectiveId && actorId !== effectiveId),
          method: row.Method,
          path: row.Path,
          actionLabel: describeAuditAction(row.Method, row.Path),
          statusCode: Number(row.StatusCode || 0),
          durationMs: Number(row.DurationMs || 0),
          ipAddress: row.IpAddress || null,
          userAgent: row.UserAgent || null,
          deviceId: row.DeviceId || cleanId,
        };
      });
    }

    if (d.LastIpAddress && !ipCounts.has(d.LastIpAddress)) {
      ipCounts.set(d.LastIpAddress, { ipAddress: d.LastIpAddress, count: 1, hitCount: 1, lastSeenAt: d.LastSeenAt });
    }

    const actionCountByUser = new Map();
    for (const a of actions) {
      if (a.actorUserId) actionCountByUser.set(a.actorUserId, (actionCountByUser.get(a.actorUserId) || 0) + 1);
    }

    const users = (usersRes?.recordset || []).map(u => ({
      userId: Number(u.UserId),
      username: u.Username,
      displayName: u.DisplayName || u.Username,
      role: u.RoleCode || u.Role || 'USER',
      isAdmin: Boolean(u.IsAdmin === 1 || u.IsAdmin === true || String(u.Role || '').toUpperCase() === 'ADMIN' || String(u.RoleCode || '').toUpperCase() === 'ADMIN'),
      positionCode: u.PositionCode || null,
      positionName: u.PositionName || null,
      loginCount: Number(u.LoginCount || 0),
      requestCount: Number(u.RequestCount || 0),
      actionCount: actionCountByUser.get(Number(u.UserId)) || 0,
      firstSeenAt: u.FirstSeenAt,
      lastSeenAt: u.LastSeenAt,
      lastLoginAt: u.LastLoginAt,
      lastIpAddress: u.LastIpAddress || null,
      lastAuthMethod: u.LastAuthMethod || null,
    }));

    const alerts = (alertsRes?.recordset || []).map(a => ({
      alertId: Number(a.AlertId),
      deviceId: a.DeviceId,
      severity: a.Severity,
      alertType: a.AlertType,
      status: a.Status,
      userIds: String(a.UserIdsCsv || '').split(',').map(Number).filter(Number.isFinite),
      userCount: Number(a.UserCount || 0),
      summary: a.Summary,
      firstDetectedAt: a.FirstDetectedAt,
      lastDetectedAt: a.LastDetectedAt,
      occurrenceCount: Number(a.OccurrenceCount || 1),
      resolvedBy: a.ResolvedBy != null ? Number(a.ResolvedBy) : null,
      resolvedByName: a.ResolvedByName || null,
      resolvedAt: a.ResolvedAt,
      resolutionNote: a.ResolutionNote || null,
    }));

    return {
      device: {
        deviceId: d.DeviceId,
        signatureHash: d.SignatureHash || null,
        deviceType: d.DeviceType || 'UNKNOWN',
        deviceModel: d.DeviceModel || null,
        osName: d.OsName || null,
        browserName: d.BrowserName || null,
        gpuRenderer: d.GpuRenderer || null,
        screenSpec: d.ScreenSpec || null,
        platformMetaJson: d.PlatformMetaJson || null,
        lastIpAddress: d.LastIpAddress || null,
        lastUserAgent: d.LastUserAgent || null,
        deviceLabel: d.DeviceLabel || null,
        assignedOwnerUserId: d.AssignedOwnerUserId != null ? Number(d.AssignedOwnerUserId) : null,
        assignedOwnerName: d.AssignedOwnerName || null,
        assetTag: d.AssetTag || null,
        companySimPhone: d.CompanySimPhone || null,
        isAllowedShared: Boolean(d.IsAllowedShared === true || d.IsAllowedShared === 1),
        sharedReason: d.SharedReason || null,
        adminNotes: d.AdminNotes || null,
        firstSeenAt: d.FirstSeenAt,
        lastSeenAt: d.LastSeenAt,
        totalRequests: Number(d.TotalRequests || 0),
        isOnline: Boolean(d.IsOnline === 1 || d.IsOnline === true),
        openAlertCount: alerts.filter(a => a.status === 'OPEN').length,
      },
      users,
      actions,
      ips: Array.from(ipCounts.values()).sort((a, b) => b.count - a.count),
      alerts,
    };
  };

  return queryFn ? exec() : runOnIdentityDb(exec);
}

async function updateDeviceRegistry(deviceId, patch = {}, adminUserId, ipAddress = null) {
  const cleanId = sanitizeDeviceId(deviceId);
  if (!cleanId) throw Object.assign(new Error('INVALID_DEVICE_ID'), { status: 400, code: 'INVALID_DEVICE_ID' });

  return runOnIdentityDb(async () => {
    const { sql, wfTransaction } = require('../db');
    const { logChangeEvent } = require('./policy-contract');

    return wfTransaction(async (tx) => {
      const beforeRes = await tx.request()
        .input('deviceId', sql.NVarChar(64), cleanId)
        .query(`
          SELECT TOP 1
            DeviceId, DeviceLabel, AssignedOwnerUserId, AssetTag, CompanySimPhone,
            IsAllowedShared, SharedReason, AdminNotes
          FROM wf.ClientDevice
          WHERE DeviceId = @deviceId
        `);
      const before = beforeRes?.recordset?.[0];
      if (!before) throw Object.assign(new Error('DEVICE_NOT_FOUND'), { status: 404, code: 'DEVICE_NOT_FOUND' });

      const ownerUserId = patch.assignedOwnerUserId !== undefined
        ? (patch.assignedOwnerUserId === null || patch.assignedOwnerUserId === '' ? null : Number(patch.assignedOwnerUserId))
        : (before.AssignedOwnerUserId != null ? Number(before.AssignedOwnerUserId) : null);

      if (ownerUserId !== null) {
        if (!Number.isInteger(ownerUserId) || ownerUserId <= 0) {
          throw Object.assign(new Error('INVALID_OWNER_USER_ID'), { status: 400, code: 'INVALID_OWNER_USER_ID' });
        }
        const checkUser = await tx.request()
          .input('uid', sql.Int, ownerUserId)
          .query(`SELECT TOP 1 Id FROM wf.AppUser WHERE Id = @uid`);
        if (!checkUser?.recordset?.[0]) {
          throw Object.assign(new Error('OWNER_USER_NOT_FOUND'), { status: 400, code: 'OWNER_USER_NOT_FOUND' });
        }
      }

      const next = {
        deviceLabel: patch.deviceLabel !== undefined ? clampStr(patch.deviceLabel, 120) : before.DeviceLabel,
        assignedOwnerUserId: ownerUserId,
        assetTag: patch.assetTag !== undefined ? clampStr(patch.assetTag, 60) : before.AssetTag,
        companySimPhone: patch.companySimPhone !== undefined ? clampStr(patch.companySimPhone, 40) : before.CompanySimPhone,
        isAllowedShared: patch.isAllowedShared !== undefined ? Boolean(patch.isAllowedShared) : Boolean(before.IsAllowedShared),
        sharedReason: patch.sharedReason !== undefined ? clampStr(patch.sharedReason, 250) : before.SharedReason,
        adminNotes: patch.adminNotes !== undefined ? clampStr(patch.adminNotes, 500) : before.AdminNotes,
      };

      await tx.request()
        .input('deviceId', sql.NVarChar(64), cleanId)
        .input('deviceLabel', sql.NVarChar(120), next.deviceLabel)
        .input('assignedOwnerUserId', sql.Int, next.assignedOwnerUserId)
        .input('assetTag', sql.NVarChar(60), next.assetTag)
        .input('companySimPhone', sql.NVarChar(40), next.companySimPhone)
        .input('isAllowedShared', sql.Bit, next.isAllowedShared ? 1 : 0)
        .input('sharedReason', sql.NVarChar(250), next.sharedReason)
        .input('adminNotes', sql.NVarChar(500), next.adminNotes)
        .input('updatedBy', sql.Int, Number(adminUserId) || null)
        .query(`
          UPDATE wf.ClientDevice
          SET DeviceLabel         = @deviceLabel,
              AssignedOwnerUserId = @assignedOwnerUserId,
              AssetTag            = @assetTag,
              CompanySimPhone     = @companySimPhone,
              IsAllowedShared     = @isAllowedShared,
              SharedReason        = @sharedReason,
              AdminNotes          = @adminNotes,
              UpdatedBy           = @updatedBy,
              UpdatedAt           = GETUTCDATE()
          WHERE DeviceId = @deviceId
        `);

      let dismissedAlerts = 0;
      if (next.isAllowedShared) {
        const dismissRes = await tx.request()
          .input('deviceId', sql.NVarChar(64), cleanId)
          .input('resolvedBy', sql.Int, Number(adminUserId) || null)
          .input('note', sql.NVarChar(500), next.sharedReason || 'อนุญาตเป็นเครื่องส่วนกลาง (Kiosk)')
          .query(`
            UPDATE wf.DeviceSecurityAlert
            SET Status         = 'DISMISSED_KIOSK',
                ResolvedBy     = @resolvedBy,
                ResolvedAt     = GETUTCDATE(),
                ResolutionNote = @note
            WHERE DeviceId = @deviceId
              AND Status IN ('OPEN', 'ACKNOWLEDGED')
          `);
        dismissedAlerts = Number(dismissRes?.rowsAffected?.[0] || 0);
      }

      await logChangeEvent(tx, {
        entityType: 'CLIENT_DEVICE',
        entityId: cleanId,
        action: 'UPDATE',
        beforeJson: before,
        afterJson: next,
        reasonText: next.sharedReason || next.adminNotes || null,
        userId: adminUserId,
        ipAddress,
      });

      return { ok: true, deviceId: cleanId, ...next, dismissedAlerts };
    });
  });
}

async function resolveDeviceAlert(alertId, { status, note = null, markAllowedShared = false } = {}, adminUserId, ipAddress = null) {
  const numericId = Number(alertId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw Object.assign(new Error('INVALID_ALERT_ID'), { status: 400, code: 'INVALID_ALERT_ID' });
  }
  const normalizedStatus = String(status || '').trim().toUpperCase();
  if (!VALID_ALERT_RESOLVE_STATUSES.has(normalizedStatus)) {
    throw Object.assign(new Error('INVALID_ALERT_STATUS'), {
      status: 400,
      code: 'INVALID_ALERT_STATUS',
      message: 'สถานะต้องเป็น ACKNOWLEDGED, RESOLVED หรือ DISMISSED_KIOSK',
    });
  }
  const cleanNote = clampStr(note, 500);
  const shouldMarkKiosk = Boolean(markAllowedShared) || normalizedStatus === 'DISMISSED_KIOSK';

  return runOnIdentityDb(async () => {
    const { sql, wfTransaction } = require('../db');
    const { logChangeEvent } = require('./policy-contract');

    return wfTransaction(async (tx) => {
      const beforeRes = await tx.request()
        .input('alertId', sql.BigInt, numericId)
        .query(`
          SELECT TOP 1 AlertId, DeviceId, Status, ResolutionNote
          FROM wf.DeviceSecurityAlert
          WHERE AlertId = @alertId
        `);
      const before = beforeRes?.recordset?.[0];
      if (!before) throw Object.assign(new Error('ALERT_NOT_FOUND'), { status: 404, code: 'ALERT_NOT_FOUND' });

      await tx.request()
        .input('alertId', sql.BigInt, numericId)
        .input('status', sql.VarChar(20), normalizedStatus)
        .input('resolvedBy', sql.Int, Number(adminUserId) || null)
        .input('note', sql.NVarChar(500), cleanNote)
        .query(`
          UPDATE wf.DeviceSecurityAlert
          SET Status         = @status,
              ResolvedBy     = @resolvedBy,
              ResolvedAt     = GETUTCDATE(),
              ResolutionNote = @note
          WHERE AlertId = @alertId
        `);

      if (shouldMarkKiosk) {
        await tx.request()
          .input('deviceId', sql.NVarChar(64), before.DeviceId)
          .input('reason', sql.NVarChar(250), clampStr(cleanNote, 250) || 'อนุญาตเป็นเครื่องส่วนกลาง (Kiosk)')
          .input('updatedBy', sql.Int, Number(adminUserId) || null)
          .query(`
            UPDATE wf.ClientDevice
            SET IsAllowedShared = 1,
                SharedReason    = COALESCE(NULLIF(@reason, N''), SharedReason),
                UpdatedBy       = @updatedBy,
                UpdatedAt       = GETUTCDATE()
            WHERE DeviceId = @deviceId
          `);
      }

      await logChangeEvent(tx, {
        entityType: 'DEVICE_SECURITY_ALERT',
        entityId: String(numericId),
        action: normalizedStatus,
        beforeJson: before,
        afterJson: { status: normalizedStatus, note: cleanNote, markAllowedShared: shouldMarkKiosk },
        reasonText: cleanNote,
        userId: adminUserId,
        ipAddress,
      });

      return { ok: true, alertId: numericId, deviceId: before.DeviceId, status: normalizedStatus, markAllowedShared: shouldMarkKiosk };
    });
  });
}

module.exports = {
  COOKIE_NAME,
  LINE_PUSH_SETTING_KEY,
  sanitizeDeviceId,
  parseCookies,
  decodeDeviceMetaHeader,
  parseUserAgentDevice,
  computeSignatureHash,
  resolveDeviceContext,
  deviceContextMiddleware,
  recordDeviceTouch,
  flushDeviceTouches,
  startFlushWorker,
  stopFlushWorker,
  recordDeviceAuthEvent,
  evaluateSharedDeviceAlert,
  describeAuditAction,
  getOpenDeviceAlertCount,
  getUserDeviceSummaryMap,
  getDeviceAuditOverview,
  getDeviceForensicDetail,
  updateDeviceRegistry,
  resolveDeviceAlert,
  getDeviceAlertLinePushEnabled,
  setDeviceAlertLinePushEnabled,
  clearDeviceAuditCache,
  __testing: {
    touchBuffer,
    knownBindings,
    getSchemaCapabilities,
  },
};
