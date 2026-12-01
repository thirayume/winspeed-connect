'use strict';

const crypto = require('crypto');
const net = require('net');
const db = require('../db');

const EXTERNAL_ENDPOINTS = Object.freeze([
  {
    code: 'me.read',
    method: 'GET',
    path: '/api/v1/external/me',
    label: 'ตรวจสอบสถานะและสิทธิ์ของ API Key',
    requiredScopes: [],
    defaultEnabled: true,
  },
  {
    code: 'orders.list',
    method: 'GET',
    path: '/api/v1/external/orders',
    label: 'ค้นหารายการใบสั่งจอง (103) และใบสั่งขาย (104) รวม',
    requiredScopes: ['orders:103:read', 'orders:104:read'],
    defaultEnabled: true,
  },
  {
    code: 'bookings.list',
    method: 'GET',
    path: '/api/v1/external/bookings',
    label: 'ค้นหารายการเฉพาะใบสั่งจอง (103)',
    requiredScopes: ['orders:103:read'],
    defaultEnabled: true,
  },
  {
    code: 'sales_orders.list',
    method: 'GET',
    path: '/api/v1/external/sales-orders',
    label: 'ค้นหารายการเฉพาะใบสั่งขาย (104)',
    requiredScopes: ['orders:104:read'],
    defaultEnabled: true,
  },
  {
    code: 'orders.detail',
    method: 'GET',
    path: '/api/v1/external/orders/:soid',
    label: 'ดูรายละเอียดเอกสารรายใบตาม SOID',
    requiredScopes: ['orders:103:read', 'orders:104:read'],
    defaultEnabled: true,
  },
  {
    code: 'orders.by_docuno',
    method: 'GET',
    path: '/api/v1/external/orders/by-docuno/:docuNo',
    label: 'ค้นหาเอกสารรายใบตามเลขที่เอกสาร (DocuNo)',
    requiredScopes: ['orders:103:read', 'orders:104:read'],
    defaultEnabled: true,
  },
]);

const EXTERNAL_SCOPES = Object.freeze([
  {
    code: 'orders:103:read',
    label: 'อ่านใบสั่งจอง (DocuType 103)',
    description: 'อนุญาตให้เข้าถึงข้อมูลหัวเอกสารใบสั่งจอง (103)',
    defaultEnabled: true,
  },
  {
    code: 'orders:104:read',
    label: 'อ่านใบสั่งขาย (DocuType 104)',
    description: 'อนุญาตให้เข้าถึงข้อมูลหัวเอกสารใบสั่งขาย (104)',
    defaultEnabled: true,
  },
  {
    code: 'orders:lines:read',
    label: 'อ่านรายการสินค้าในบิล (SODT)',
    description: 'อนุญาตให้แนบรายการสินค้าและจำนวนตัน/กระสอบในผลลัพธ์',
    defaultEnabled: true,
  },
  {
    code: 'orders:amounts:read',
    label: 'แสดงราคาขายและยอดเงินรวม',
    description: 'เปิดเผยราคาต่อตันและมูลค่ารวม (หากปิดไว้จะซ่อนตัวเลขราคาทั้งหมด)',
    defaultEnabled: false,
  },
  {
    code: 'orders:cancelled:read',
    label: 'รวมเอกสารที่ยกเลิกแล้ว (DocuStatus = C)',
    description: 'อนุญาตให้ดึงเอกสารที่มีสถานะยกเลิกใน WinSpeed ได้',
    defaultEnabled: false,
  },
]);

const ENDPOINT_PRESETS = Object.freeze([
  {
    code: 'booking_only',
    label: 'เฉพาะใบสั่งจอง (103)',
    endpoints: ['me.read', 'bookings.list', 'orders.detail', 'orders.by_docuno'],
    scopes: ['orders:103:read', 'orders:lines:read'],
  },
  {
    code: 'sales_order_only',
    label: 'เฉพาะใบสั่งขาย (104)',
    endpoints: ['me.read', 'sales_orders.list', 'orders.detail', 'orders.by_docuno'],
    scopes: ['orders:104:read', 'orders:lines:read'],
  },
  {
    code: 'standard_both',
    label: 'ทั้ง 103 & 104 (มาตรฐาน)',
    endpoints: ['me.read', 'orders.list', 'bookings.list', 'sales_orders.list', 'orders.detail', 'orders.by_docuno'],
    scopes: ['orders:103:read', 'orders:104:read', 'orders:lines:read'],
  },
]);

const VALID_ENDPOINT_CODES = new Set(EXTERNAL_ENDPOINTS.map(e => e.code));
const VALID_SCOPE_CODES = new Set(EXTERNAL_SCOPES.map(s => s.code));
const KEY_PREFIX_REGEX = /^(wf_(?:live|uat)_[0-9a-f]{8})_[A-Za-z0-9_-]{20,}$/;
const KEY_CACHE_TTL_MS = 30 * 1000;
const LAST_USED_TOUCH_INTERVAL_MS = 60 * 1000;

const keyCache = new Map();
const lastTouchByKeyId = new Map();
const minuteBuckets = new Map();
const dailyBuckets = new Map();
const activeConcurrency = new Map();

function isExternalApiEnabled(env = process.env) {
  return String(env?.EXTERNAL_API_ENABLED || '').toLowerCase() === 'true';
}

function getEnvironmentTag(env = process.env) {
  return String(env?.ONPREM_TARGET_KIND || '').toLowerCase() === 'production' ? 'live' : 'uat';
}

function resolvePepper(explicitPepper, env = process.env) {
  if (typeof explicitPepper === 'string' && explicitPepper.trim()) return explicitPepper.trim();
  const configured = String(env?.EXTERNAL_API_KEY_PEPPER || '').trim();
  if (configured) return configured;
  if (String(env?.NODE_ENV || '').toLowerCase() === 'production' && isExternalApiEnabled(env)) {
    throw Object.assign(new Error('API_KEY_PEPPER_NOT_CONFIGURED'), {
      status: 503,
      code: 'API_KEY_PEPPER_NOT_CONFIGURED',
    });
  }
  return 'dev_external_api_key_pepper_local_only';
}

function parseKeyPrefix(rawKey) {
  const match = KEY_PREFIX_REGEX.exec(String(rawKey || '').trim());
  return match ? match[1] : null;
}

function generateApiKeyPair(env = process.env) {
  const envTag = getEnvironmentTag(env);
  const shortHex = crypto.randomBytes(4).toString('hex');
  const secretPart = crypto.randomBytes(32).toString('base64url');
  const keyPrefix = `wf_${envTag}_${shortHex}`;
  const plainTextKey = `${keyPrefix}_${secretPart}`;
  const keyHash = hashApiKey(plainTextKey, undefined, env);
  return { keyPrefix, plainTextKey, keyHash };
}

function hashApiKey(rawKey, explicitPepper, env = process.env) {
  const pepper = resolvePepper(explicitPepper, env);
  return crypto.createHmac('sha256', pepper).update(String(rawKey || '')).digest('hex');
}

function verifyApiKeyHash(rawKey, expectedHexHash, explicitPepper, env = process.env) {
  const expected = String(expectedHexHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const actual = hashApiKey(rawKey, explicitPepper, env);
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeIp(ip) {
  const raw = String(ip || '').trim();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = (num * 256) + n;
  }
  return num >>> 0;
}

function matchCidrOrExact(clientIp, entry) {
  const target = normalizeIp(entry);
  if (!target) return false;
  if (target.includes('/')) {
    const [baseIpRaw, maskRaw] = target.split('/');
    const baseIp = normalizeIp(baseIpRaw);
    const prefix = Number(maskRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    if (net.isIPv4(clientIp) && net.isIPv4(baseIp)) {
      const clientInt = ipv4ToInt(clientIp);
      const baseInt = ipv4ToInt(baseIp);
      if (clientInt === null || baseInt === null) return false;
      const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
      return (clientInt & mask) === (baseInt & mask);
    }
    return false;
  }
  return clientIp.toLowerCase() === target.toLowerCase();
}

function isIpAllowed(rawClientIp, allowedIpsStr) {
  const rawList = String(allowedIpsStr || '').trim();
  if (!rawList) return true;
  const entries = rawList.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  if (entries.length === 0) return true;
  const clientIp = normalizeIp(rawClientIp);
  if (!clientIp) return false;
  return entries.some(entry => matchCidrOrExact(clientIp, entry));
}

function validateAllowedIps(allowedIpsStr) {
  const raw = String(allowedIpsStr || '').trim();
  if (!raw) return null;
  const entries = raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  for (const entry of entries) {
    if (entry.includes('/')) {
      const [ipPart, maskPart] = entry.split('/');
      const prefix = Number(maskPart);
      if (!net.isIPv4(normalizeIp(ipPart)) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        throw Object.assign(new Error(`Invalid CIDR entry: ${entry}`), { status: 400, code: 'INVALID_ALLOWED_IPS' });
      }
    } else if (net.isIP(normalizeIp(entry)) === 0) {
      throw Object.assign(new Error(`Invalid IP entry: ${entry}`), { status: 400, code: 'INVALID_ALLOWED_IPS' });
    }
  }
  return entries.join(', ');
}

function runOnIdentityDatabase(fn) {
  if (typeof db.getTarget !== 'function' || db.getTarget() !== 'onprem') return fn();
  const primary = require('./active-database').primaryDatabase();
  if (!primary) {
    throw Object.assign(new Error('PRIMARY_DATABASE_REQUIRED'), { status: 503, code: 'PRIMARY_DATABASE_REQUIRED' });
  }
  return db.runWithTarget('onprem', fn, primary);
}

function parseJsonArray(raw, fallback = []) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function hydrateKeyRow(row) {
  if (!row) return null;
  const allowedEndpoints = parseJsonArray(row.AllowedEndpoints);
  const scopes = parseJsonArray(row.Scopes);
  const isActive = row.IsActive === true || row.IsActive === 1;
  const revokedAt = row.RevokedAt || null;
  const expiresAt = row.ExpiresAt || null;
  let status = 'ACTIVE';
  if (revokedAt) status = 'REVOKED';
  else if (!isActive) status = 'DISABLED';
  else if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) status = 'EXPIRED';

  return {
    id: row.Id,
    keyPrefix: row.KeyPrefix,
    keyHash: row.KeyHash,
    clientName: row.ClientName,
    description: row.Description || null,
    allowedEndpoints,
    scopes,
    boundDatabase: row.BoundDatabase,
    allowedIps: row.AllowedIps || null,
    rateLimitPerMin: Number(row.RateLimitPerMin || 60),
    dailyQuota: Number(row.DailyQuota || 5000),
    maxConcurrency: Number(row.MaxConcurrency || 3),
    maxPageSize: Number(row.MaxPageSize || 100),
    maxDateRangeDays: Number(row.MaxDateRangeDays || 90),
    minDocuDate: row.MinDocuDate ? String(row.MinDocuDate).slice(0, 10) : null,
    isActive,
    status,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    lastUsedAt: row.LastUsedAt ? new Date(row.LastUsedAt).toISOString() : null,
    lastUsedIp: row.LastUsedIp || null,
    revokedAt: revokedAt ? new Date(revokedAt).toISOString() : null,
    revokedBy: row.RevokedBy ?? null,
    revokedReason: row.RevokedReason || null,
    rotatedFromId: row.RotatedFromId ?? null,
    createdBy: row.CreatedBy ?? null,
    createdAt: row.CreatedAt ? new Date(row.CreatedAt).toISOString() : null,
    updatedBy: row.UpdatedBy ?? null,
    updatedAt: row.UpdatedAt ? new Date(row.UpdatedAt).toISOString() : null,
  };
}

function toPublicKeyMetadata(record) {
  if (!record) return null;
  const { keyHash: _omit, ...rest } = record;
  return rest;
}

function clearKeyCache(keyPrefix) {
  if (!keyPrefix) keyCache.clear();
  else keyCache.delete(String(keyPrefix).trim());
}

function allowedBoundDatabases(env = process.env) {
  const kind = String(env?.ONPREM_TARGET_KIND || '').toLowerCase();
  const primary = String(env?.ONPREM_DB_NAME || process.env.DB_NAME || 'dbwins_worldfert9').trim();
  if (kind === 'uat') {
    return [primary || 'dbwins_worldfert9_uat'];
  }
  if (typeof db.getTarget === 'function' && db.getTarget() === 'onprem') {
    const { list } = require('../onprem-target').switchableDatabases(env);
    const filtered = list.filter(name => !String(name).toLowerCase().includes('uat'));
    return filtered.length > 0 ? filtered : (primary ? [primary] : ['dbwins_worldfert9']);
  }
  return [primary || 'dbwins_worldfert9'];
}

function normalizeEndpointsInput(endpoints) {
  const raw = Array.isArray(endpoints) ? endpoints : [];
  const clean = [...new Set(raw.map(v => String(v || '').trim()).filter(Boolean))];
  for (const ep of clean) {
    if (!VALID_ENDPOINT_CODES.has(ep)) {
      throw Object.assign(new Error(`Unknown endpoint code: ${ep}`), { status: 400, code: 'INVALID_ENDPOINT' });
    }
  }
  if (!clean.includes('me.read')) clean.unshift('me.read');
  return clean;
}

function normalizeScopesInput(scopes) {
  const raw = Array.isArray(scopes) ? scopes : [];
  const clean = [...new Set(raw.map(v => String(v || '').trim()).filter(Boolean))];
  for (const s of clean) {
    if (!VALID_SCOPE_CODES.has(s)) {
      throw Object.assign(new Error(`Unknown scope code: ${s}`), { status: 400, code: 'INVALID_SCOPE' });
    }
  }
  if (!clean.includes('orders:103:read') && !clean.includes('orders:104:read')) {
    throw Object.assign(new Error('At least one document scope (orders:103:read or orders:104:read) is required'), {
      status: 400,
      code: 'SCOPE_REQUIRED',
    });
  }
  return clean;
}

function normalizeBoundDatabase(boundDatabase, env = process.env) {
  const allowed = allowedBoundDatabases(env);
  const candidate = String(boundDatabase || allowed[0] || '').trim();
  const match = allowed.find(dbName => dbName.toLowerCase() === candidate.toLowerCase());
  if (!match) {
    throw Object.assign(new Error(`Database "${candidate}" is not permitted in this environment`), {
      status: 400,
      code: 'INVALID_BOUND_DATABASE',
    });
  }
  return match;
}

function clampBoundedInt(val, fallback, min, max, code) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw Object.assign(new Error(`Value out of range (${min}..${max})`), { status: 400, code });
  }
  return n;
}

function parseOptionalDate(val, code) {
  if (val === undefined || val === null || val === '') return null;
  const str = String(val).trim();
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) {
    throw Object.assign(new Error('Invalid date value'), { status: 400, code });
  }
  return d;
}

function parseOptionalDateOnly(val, code) {
  if (val === undefined || val === null || val === '') return null;
  const str = String(val).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw Object.assign(new Error('Date must be YYYY-MM-DD'), { status: 400, code });
  }
  const d = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) {
    throw Object.assign(new Error('Invalid date value'), { status: 400, code });
  }
  return str;
}

function validatePolicyPayload(payload, { isCreate = false, existing = null, env = process.env } = {}) {
  const clientName = payload.clientName !== undefined
    ? String(payload.clientName || '').trim()
    : existing?.clientName || '';
  if (!clientName || clientName.length > 150) {
    throw Object.assign(new Error('Client name is required (1..150 chars)'), { status: 400, code: 'INVALID_CLIENT_NAME' });
  }
  const description = payload.description !== undefined
    ? (String(payload.description || '').trim().slice(0, 500) || null)
    : (existing?.description ?? null);

  const allowedEndpoints = payload.allowedEndpoints !== undefined
    ? normalizeEndpointsInput(payload.allowedEndpoints)
    : (existing?.allowedEndpoints || ['me.read', 'orders.list', 'bookings.list', 'sales_orders.list', 'orders.detail', 'orders.by_docuno']);

  const scopes = payload.scopes !== undefined
    ? normalizeScopesInput(payload.scopes)
    : (existing?.scopes || ['orders:103:read', 'orders:104:read', 'orders:lines:read']);

  const boundDatabase = isCreate || payload.boundDatabase !== undefined
    ? normalizeBoundDatabase(payload.boundDatabase || existing?.boundDatabase, env)
    : existing.boundDatabase;

  const allowedIps = payload.allowedIps !== undefined
    ? validateAllowedIps(payload.allowedIps)
    : (existing?.allowedIps ?? null);

  const rateLimitPerMin = clampBoundedInt(
    payload.rateLimitPerMin, existing?.rateLimitPerMin ?? 60, 1, 600, 'INVALID_RATE_LIMIT'
  );
  const dailyQuota = clampBoundedInt(
    payload.dailyQuota, existing?.dailyQuota ?? 5000, 1, 1000000, 'INVALID_DAILY_QUOTA'
  );
  const maxConcurrency = clampBoundedInt(
    payload.maxConcurrency, existing?.maxConcurrency ?? 3, 1, 20, 'INVALID_MAX_CONCURRENCY'
  );
  const maxPageSize = clampBoundedInt(
    payload.maxPageSize, existing?.maxPageSize ?? 100, 1, 100, 'INVALID_MAX_PAGE_SIZE'
  );
  const maxDateRangeDays = clampBoundedInt(
    payload.maxDateRangeDays, existing?.maxDateRangeDays ?? 90, 1, 366, 'INVALID_MAX_DATE_RANGE'
  );
  const minDocuDate = payload.minDocuDate !== undefined
    ? parseOptionalDateOnly(payload.minDocuDate, 'INVALID_MIN_DOCU_DATE')
    : (existing?.minDocuDate ?? null);
  const expiresAt = payload.expiresAt !== undefined
    ? parseOptionalDate(payload.expiresAt, 'INVALID_EXPIRES_AT')
    : (existing?.expiresAt ? new Date(existing.expiresAt) : null);

  return {
    clientName,
    description,
    allowedEndpoints,
    scopes,
    boundDatabase,
    allowedIps,
    rateLimitPerMin,
    dailyQuota,
    maxConcurrency,
    maxPageSize,
    maxDateRangeDays,
    minDocuDate,
    expiresAt,
  };
}

function getUatBootstrapRecord(keyPrefix, env = process.env) {
  if (String(env?.ONPREM_TARGET_KIND || '').toLowerCase() !== 'uat') return null;
  const bootPrefix = String(env?.EXTERNAL_API_UAT_BOOTSTRAP_KEY_PREFIX || '').trim();
  const bootHash = String(env?.EXTERNAL_API_UAT_BOOTSTRAP_KEY_HASH || '').trim().toLowerCase();
  if (!bootPrefix || !bootHash || bootPrefix !== keyPrefix) return null;
  return {
    id: 0,
    keyPrefix: bootPrefix,
    keyHash: bootHash,
    clientName: 'UAT Bootstrap Test Client',
    description: 'Configured via UAT environment bootstrap settings',
    allowedEndpoints: ['me.read', 'orders.list', 'bookings.list', 'sales_orders.list', 'orders.detail', 'orders.by_docuno'],
    scopes: ['orders:103:read', 'orders:104:read', 'orders:lines:read'],
    boundDatabase: normalizeBoundDatabase(env?.ONPREM_DB_NAME || 'dbwins_worldfert9_uat', env),
    allowedIps: null,
    rateLimitPerMin: 60,
    dailyQuota: 5000,
    maxConcurrency: 3,
    maxPageSize: 100,
    maxDateRangeDays: 90,
    minDocuDate: null,
    isActive: true,
    status: 'ACTIVE',
    expiresAt: null,
    revokedAt: null,
    isBootstrap: true,
  };
}

async function fetchKeyByPrefix(keyPrefix, { queryFn = db.wfQuery, env = process.env } = {}) {
  const cached = keyCache.get(keyPrefix);
  if (cached && (Date.now() - cached.at) < KEY_CACHE_TTL_MS) {
    return cached.record;
  }
  const result = await runOnIdentityDatabase(() => queryFn(
    `SELECT TOP 1 *
     FROM wf.ApiClientKey WITH (NOLOCK)
     WHERE KeyPrefix = @keyPrefix`,
    { keyPrefix: { type: db.sql.NVarChar(32), value: keyPrefix } }
  ));
  let record = hydrateKeyRow(result?.recordset?.[0] || null);
  if (!record) {
    record = getUatBootstrapRecord(keyPrefix, env);
  }
  if (record) {
    keyCache.set(keyPrefix, { at: Date.now(), record });
  }
  return record;
}

async function authenticateRawApiKey(rawKey, { queryFn = db.wfQuery, env = process.env } = {}) {
  const prefix = parseKeyPrefix(rawKey);
  if (!prefix) {
    return { ok: false, status: 401, code: 'API_KEY_INVALID', message: 'Invalid API key format' };
  }
  const record = await fetchKeyByPrefix(prefix, { queryFn, env });
  if (!record || !verifyApiKeyHash(rawKey, record.keyHash, undefined, env)) {
    return { ok: false, status: 401, code: 'API_KEY_INVALID', message: 'Invalid API key' };
  }
  if (record.revokedAt) {
    return { ok: false, status: 401, code: 'API_KEY_REVOKED', message: 'API key has been revoked', record };
  }
  if (!record.isActive) {
    return { ok: false, status: 401, code: 'API_KEY_DISABLED', message: 'API key is currently disabled', record };
  }
  if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 401, code: 'API_KEY_EXPIRED', message: 'API key has expired', record };
  }
  return { ok: true, record };
}

async function listApiKeys({ queryFn = db.wfQuery } = {}) {
  const r = await runOnIdentityDatabase(() => queryFn(
    `SELECT Id, KeyPrefix, ClientName, Description, AllowedEndpoints, Scopes,
            BoundDatabase, AllowedIps, RateLimitPerMin, DailyQuota, MaxConcurrency,
            MaxPageSize, MaxDateRangeDays, MinDocuDate, IsActive, ExpiresAt,
            LastUsedAt, LastUsedIp, RevokedAt, RevokedBy, RevokedReason,
            RotatedFromId, CreatedBy, CreatedAt, UpdatedBy, UpdatedAt
     FROM wf.ApiClientKey WITH (NOLOCK)
     ORDER BY Id DESC`
  ));
  return (r?.recordset || []).map(row => toPublicKeyMetadata(hydrateKeyRow(row)));
}

async function getApiKeyById(id, { queryFn = db.wfQuery } = {}) {
  const keyId = Number(id);
  if (!Number.isInteger(keyId) || keyId <= 0) return null;
  const r = await runOnIdentityDatabase(() => queryFn(
    `SELECT Id, KeyPrefix, ClientName, Description, AllowedEndpoints, Scopes,
            BoundDatabase, AllowedIps, RateLimitPerMin, DailyQuota, MaxConcurrency,
            MaxPageSize, MaxDateRangeDays, MinDocuDate, IsActive, ExpiresAt,
            LastUsedAt, LastUsedIp, RevokedAt, RevokedBy, RevokedReason,
            RotatedFromId, CreatedBy, CreatedAt, UpdatedBy, UpdatedAt
     FROM wf.ApiClientKey WITH (NOLOCK)
     WHERE Id = @id`,
    { id: { type: db.sql.Int, value: keyId } }
  ));
  return toPublicKeyMetadata(hydrateKeyRow(r?.recordset?.[0] || null));
}

async function createApiKey(payload, actorUserId, { queryFn = db.wfQuery, env = process.env } = {}) {
  const clean = validatePolicyPayload(payload, { isCreate: true, env });
  const { keyPrefix, plainTextKey, keyHash } = generateApiKeyPair(env);
  const rotatedFromId = payload.rotatedFromId ? Number(payload.rotatedFromId) : null;

  const inserted = await runOnIdentityDatabase(() => queryFn(
    `INSERT INTO wf.ApiClientKey (
       KeyPrefix, KeyHash, ClientName, Description, AllowedEndpoints, Scopes,
       BoundDatabase, AllowedIps, RateLimitPerMin, DailyQuota, MaxConcurrency,
       MaxPageSize, MaxDateRangeDays, MinDocuDate, IsActive, ExpiresAt,
       RotatedFromId, CreatedBy, CreatedAt
     )
     OUTPUT INSERTED.Id
     VALUES (
       @keyPrefix, @keyHash, @clientName, @description, @allowedEndpoints, @scopes,
       @boundDatabase, @allowedIps, @rateLimitPerMin, @dailyQuota, @maxConcurrency,
       @maxPageSize, @maxDateRangeDays, @minDocuDate, 1, @expiresAt,
       @rotatedFromId, @createdBy, SYSUTCDATETIME()
     )`,
    {
      keyPrefix: { type: db.sql.NVarChar(32), value: keyPrefix },
      keyHash: { type: db.sql.Char(64), value: keyHash },
      clientName: { type: db.sql.NVarChar(150), value: clean.clientName },
      description: { type: db.sql.NVarChar(500), value: clean.description },
      allowedEndpoints: { type: db.sql.NVarChar(db.sql.MAX), value: JSON.stringify(clean.allowedEndpoints) },
      scopes: { type: db.sql.NVarChar(db.sql.MAX), value: JSON.stringify(clean.scopes) },
      boundDatabase: { type: db.sql.NVarChar(128), value: clean.boundDatabase },
      allowedIps: { type: db.sql.NVarChar(1000), value: clean.allowedIps },
      rateLimitPerMin: { type: db.sql.Int, value: clean.rateLimitPerMin },
      dailyQuota: { type: db.sql.Int, value: clean.dailyQuota },
      maxConcurrency: { type: db.sql.Int, value: clean.maxConcurrency },
      maxPageSize: { type: db.sql.Int, value: clean.maxPageSize },
      maxDateRangeDays: { type: db.sql.Int, value: clean.maxDateRangeDays },
      minDocuDate: { type: db.sql.Date, value: clean.minDocuDate ? new Date(`${clean.minDocuDate}T00:00:00Z`) : null },
      expiresAt: { type: db.sql.DateTime2, value: clean.expiresAt },
      rotatedFromId: { type: db.sql.Int, value: rotatedFromId },
      createdBy: { type: db.sql.Int, value: actorUserId ? Number(actorUserId) : null },
    }
  ));
  clearKeyCache(keyPrefix);
  const newId = inserted?.recordset?.[0]?.Id;
  const item = await getApiKeyById(newId, { queryFn });
  return { item, plainTextKey };
}

async function updateApiKey(id, payload, actorUserId, { queryFn = db.wfQuery, env = process.env } = {}) {
  const existing = await getApiKeyById(id, { queryFn });
  if (!existing) throw Object.assign(new Error('API key not found'), { status: 404, code: 'API_KEY_NOT_FOUND' });
  if (existing.revokedAt) throw Object.assign(new Error('Cannot edit a revoked API key'), { status: 409, code: 'API_KEY_REVOKED' });

  const clean = validatePolicyPayload(payload, { isCreate: false, existing, env });
  await runOnIdentityDatabase(() => queryFn(
    `UPDATE wf.ApiClientKey
     SET ClientName = @clientName,
         Description = @description,
         AllowedEndpoints = @allowedEndpoints,
         Scopes = @scopes,
         BoundDatabase = @boundDatabase,
         AllowedIps = @allowedIps,
         RateLimitPerMin = @rateLimitPerMin,
         DailyQuota = @dailyQuota,
         MaxConcurrency = @maxConcurrency,
         MaxPageSize = @maxPageSize,
         MaxDateRangeDays = @maxDateRangeDays,
         MinDocuDate = @minDocuDate,
         ExpiresAt = @expiresAt,
         UpdatedBy = @updatedBy,
         UpdatedAt = SYSUTCDATETIME()
     WHERE Id = @id`,
    {
      id: { type: db.sql.Int, value: existing.id },
      clientName: { type: db.sql.NVarChar(150), value: clean.clientName },
      description: { type: db.sql.NVarChar(500), value: clean.description },
      allowedEndpoints: { type: db.sql.NVarChar(db.sql.MAX), value: JSON.stringify(clean.allowedEndpoints) },
      scopes: { type: db.sql.NVarChar(db.sql.MAX), value: JSON.stringify(clean.scopes) },
      boundDatabase: { type: db.sql.NVarChar(128), value: clean.boundDatabase },
      allowedIps: { type: db.sql.NVarChar(1000), value: clean.allowedIps },
      rateLimitPerMin: { type: db.sql.Int, value: clean.rateLimitPerMin },
      dailyQuota: { type: db.sql.Int, value: clean.dailyQuota },
      maxConcurrency: { type: db.sql.Int, value: clean.maxConcurrency },
      maxPageSize: { type: db.sql.Int, value: clean.maxPageSize },
      maxDateRangeDays: { type: db.sql.Int, value: clean.maxDateRangeDays },
      minDocuDate: { type: db.sql.Date, value: clean.minDocuDate ? new Date(`${clean.minDocuDate}T00:00:00Z`) : null },
      expiresAt: { type: db.sql.DateTime2, value: clean.expiresAt },
      updatedBy: { type: db.sql.Int, value: actorUserId ? Number(actorUserId) : null },
    }
  ));
  clearKeyCache(existing.keyPrefix);
  return getApiKeyById(existing.id, { queryFn });
}

async function setApiKeyActive(id, isActive, actorUserId, { queryFn = db.wfQuery } = {}) {
  const existing = await getApiKeyById(id, { queryFn });
  if (!existing) throw Object.assign(new Error('API key not found'), { status: 404, code: 'API_KEY_NOT_FOUND' });
  if (existing.revokedAt) throw Object.assign(new Error('Cannot toggle a revoked API key'), { status: 409, code: 'API_KEY_REVOKED' });

  await runOnIdentityDatabase(() => queryFn(
    `UPDATE wf.ApiClientKey
     SET IsActive = @isActive, UpdatedBy = @updatedBy, UpdatedAt = SYSUTCDATETIME()
     WHERE Id = @id`,
    {
      id: { type: db.sql.Int, value: existing.id },
      isActive: { type: db.sql.Bit, value: isActive ? 1 : 0 },
      updatedBy: { type: db.sql.Int, value: actorUserId ? Number(actorUserId) : null },
    }
  ));
  clearKeyCache(existing.keyPrefix);
  return getApiKeyById(existing.id, { queryFn });
}

async function revokeApiKey(id, reason, actorUserId, { queryFn = db.wfQuery } = {}) {
  const existing = await getApiKeyById(id, { queryFn });
  if (!existing) throw Object.assign(new Error('API key not found'), { status: 404, code: 'API_KEY_NOT_FOUND' });
  if (existing.revokedAt) return existing;

  await runOnIdentityDatabase(() => queryFn(
    `UPDATE wf.ApiClientKey
     SET IsActive = 0,
         RevokedAt = SYSUTCDATETIME(),
         RevokedBy = @revokedBy,
         RevokedReason = @reason,
         UpdatedBy = @revokedBy,
         UpdatedAt = SYSUTCDATETIME()
     WHERE Id = @id`,
    {
      id: { type: db.sql.Int, value: existing.id },
      revokedBy: { type: db.sql.Int, value: actorUserId ? Number(actorUserId) : null },
      reason: { type: db.sql.NVarChar(300), value: String(reason || '').trim().slice(0, 300) || null },
    }
  ));
  clearKeyCache(existing.keyPrefix);
  return getApiKeyById(existing.id, { queryFn });
}

async function rotateApiKey(id, { graceHours = 24, actorUserId } = {}, { queryFn = db.wfQuery, env = process.env } = {}) {
  const existing = await getApiKeyById(id, { queryFn });
  if (!existing) throw Object.assign(new Error('API key not found'), { status: 404, code: 'API_KEY_NOT_FOUND' });
  if (existing.revokedAt) throw Object.assign(new Error('Cannot rotate a revoked API key'), { status: 409, code: 'API_KEY_REVOKED' });

  const hours = clampBoundedInt(graceHours, 24, 0, 720, 'INVALID_GRACE_HOURS');
  const { item, plainTextKey } = await createApiKey(
    {
      clientName: existing.clientName,
      description: existing.description,
      allowedEndpoints: existing.allowedEndpoints,
      scopes: existing.scopes,
      boundDatabase: existing.boundDatabase,
      allowedIps: existing.allowedIps,
      rateLimitPerMin: existing.rateLimitPerMin,
      dailyQuota: existing.dailyQuota,
      maxConcurrency: existing.maxConcurrency,
      maxPageSize: existing.maxPageSize,
      maxDateRangeDays: existing.maxDateRangeDays,
      minDocuDate: existing.minDocuDate,
      expiresAt: existing.expiresAt,
      rotatedFromId: existing.id,
    },
    actorUserId,
    { queryFn, env }
  );

  let previousKeyExpiresAt = null;
  if (hours === 0) {
    await revokeApiKey(existing.id, 'Rotated immediately', actorUserId, { queryFn });
  } else {
    previousKeyExpiresAt = new Date(Date.now() + hours * 3600 * 1000);
    await runOnIdentityDatabase(() => queryFn(
      `UPDATE wf.ApiClientKey
       SET ExpiresAt = CASE WHEN ExpiresAt IS NULL OR ExpiresAt > @graceEnd THEN @graceEnd ELSE ExpiresAt END,
           UpdatedBy = @updatedBy,
           UpdatedAt = SYSUTCDATETIME()
       WHERE Id = @id`,
      {
        id: { type: db.sql.Int, value: existing.id },
        graceEnd: { type: db.sql.DateTime2, value: previousKeyExpiresAt },
        updatedBy: { type: db.sql.Int, value: actorUserId ? Number(actorUserId) : null },
      }
    ));
    clearKeyCache(existing.keyPrefix);
  }

  return {
    item,
    plainTextKey,
    previousKeyExpiresAt: previousKeyExpiresAt ? previousKeyExpiresAt.toISOString() : null,
  };
}

function touchKeyUsage(keyId, ipAddress, { queryFn = db.wfQuery } = {}) {
  const id = Number(keyId);
  if (!Number.isInteger(id) || id <= 0) return;
  const now = Date.now();
  const last = lastTouchByKeyId.get(id) || 0;
  if (now - last < LAST_USED_TOUCH_INTERVAL_MS) return;
  lastTouchByKeyId.set(id, now);
  Promise.resolve()
    .then(() => runOnIdentityDatabase(() => queryFn(
      `UPDATE wf.ApiClientKey
       SET LastUsedAt = SYSUTCDATETIME(), LastUsedIp = @ip
       WHERE Id = @id`,
      {
        id: { type: db.sql.Int, value: id },
        ip: { type: db.sql.NVarChar(80), value: normalizeIp(ipAddress).slice(0, 80) || null },
      }
    )))
    .catch(() => {
      // Non-critical diagnostic timestamp update
    });
}

function recordExternalAudit(entry, { queryFn = db.wfQuery } = {}) {
  return Promise.resolve()
    .then(() => runOnIdentityDatabase(() => queryFn(
      `INSERT INTO wf.ApiClientAuditLog (
         KeyId, KeyPrefix, EndpointCode, Method, Path, BoundDatabase,
         StatusCode, ResultRows, DurationMs, IpAddress, UserAgent, DeniedReason, CreatedAt
       )
       VALUES (
         @keyId, @keyPrefix, @endpointCode, @method, @path, @boundDatabase,
         @statusCode, @rowCount, @durationMs, @ipAddress, @userAgent, @deniedReason, SYSUTCDATETIME()
       )`,
      {
        keyId: { type: db.sql.Int, value: entry.keyId > 0 ? entry.keyId : null },
        keyPrefix: { type: db.sql.NVarChar(32), value: entry.keyPrefix || null },
        endpointCode: { type: db.sql.NVarChar(64), value: entry.endpointCode || null },
        method: { type: db.sql.NVarChar(12), value: String(entry.method || 'GET').slice(0, 12) },
        path: { type: db.sql.NVarChar(500), value: String(entry.path || '').split('?')[0].slice(0, 500) },
        boundDatabase: { type: db.sql.NVarChar(128), value: entry.boundDatabase || null },
        statusCode: { type: db.sql.Int, value: Number(entry.statusCode || 500) },
        rowCount: { type: db.sql.Int, value: entry.rowCount ?? null },
        durationMs: { type: db.sql.Int, value: Math.max(0, Number(entry.durationMs || 0)) },
        ipAddress: { type: db.sql.NVarChar(80), value: normalizeIp(entry.ipAddress).slice(0, 80) || null },
        userAgent: { type: db.sql.NVarChar(300), value: String(entry.userAgent || '').slice(0, 300) || null },
        deniedReason: { type: db.sql.NVarChar(100), value: entry.deniedReason ? String(entry.deniedReason).slice(0, 100) : null },
      }
    )))
    .catch(() => {
      console.error('[external-api-audit] AUDIT_WRITE_FAILED');
    });
}

async function listAuditLogs({ keyId, statusCode, deniedOnly, limit = 100 } = {}, { queryFn = db.wfQuery } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const filters = [];
  const inputs = { limit: { type: db.sql.Int, value: safeLimit } };
  if (keyId) {
    filters.push('l.KeyId = @keyId');
    inputs.keyId = { type: db.sql.Int, value: Number(keyId) };
  }
  if (statusCode) {
    filters.push('l.StatusCode = @statusCode');
    inputs.statusCode = { type: db.sql.Int, value: Number(statusCode) };
  }
  if (String(deniedOnly) === 'true' || deniedOnly === true) {
    filters.push('l.StatusCode >= 400');
  }
  const whereSql = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const r = await runOnIdentityDatabase(() => queryFn(
    `SELECT TOP (@limit)
       l.Id, l.KeyId, l.KeyPrefix, k.ClientName, l.EndpointCode, l.Method, l.Path,
       l.BoundDatabase, l.StatusCode, l.ResultRows, l.DurationMs, l.IpAddress,
       l.UserAgent, l.DeniedReason, l.CreatedAt
     FROM wf.ApiClientAuditLog l WITH (NOLOCK)
     LEFT JOIN wf.ApiClientKey k WITH (NOLOCK) ON k.Id = l.KeyId
     ${whereSql}
     ORDER BY l.Id DESC`,
    inputs
  ));
  return (r?.recordset || []).map(row => ({
    id: Number(row.Id),
    keyId: row.KeyId ?? null,
    keyPrefix: row.KeyPrefix || null,
    clientName: row.ClientName || null,
    endpointCode: row.EndpointCode || null,
    method: row.Method,
    path: row.Path,
    boundDatabase: row.BoundDatabase || null,
    statusCode: Number(row.StatusCode),
    rowCount: row.ResultRows ?? null,
    durationMs: Number(row.DurationMs),
    ipAddress: row.IpAddress || null,
    userAgent: row.UserAgent || null,
    deniedReason: row.DeniedReason || null,
    createdAt: row.CreatedAt ? new Date(row.CreatedAt).toISOString() : null,
  }));
}

function checkAndConsumeRateLimit(keyRecord, nowMs = Date.now()) {
  const bucketKey = String(keyRecord.id ?? keyRecord.keyPrefix);
  const limit = Math.max(1, Number(keyRecord.rateLimitPerMin || 60));
  const windowMs = 60 * 1000;
  let bucket = minuteBuckets.get(bucketKey);
  if (!bucket || nowMs >= bucket.resetAt) {
    bucket = { count: 0, resetAt: nowMs + windowMs };
    minuteBuckets.set(bucketKey, bucket);
  }
  const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
  if (bucket.count >= limit) {
    return { allowed: false, limit, remaining: 0, resetSeconds, retryAfter: resetSeconds };
  }
  bucket.count += 1;
  return { allowed: true, limit, remaining: Math.max(0, limit - bucket.count), resetSeconds, retryAfter: 0 };
}

function checkAndConsumeDailyQuota(keyRecord, nowMs = Date.now()) {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const bucketKey = `${keyRecord.id ?? keyRecord.keyPrefix}:${dayKey}`;
  const quota = Math.max(1, Number(keyRecord.dailyQuota || 5000));
  const count = (dailyBuckets.get(bucketKey) || 0) + 1;
  if (count > quota) {
    const tomorrowUtc = Date.UTC(
      new Date(nowMs).getUTCFullYear(),
      new Date(nowMs).getUTCMonth(),
      new Date(nowMs).getUTCDate() + 1,
      0, 0, 0
    );
    const retryAfter = Math.max(1, Math.ceil((tomorrowUtc - nowMs) / 1000));
    return { allowed: false, quota, remaining: 0, retryAfter };
  }
  dailyBuckets.set(bucketKey, count);
  if (dailyBuckets.size > 5000) {
    for (const k of dailyBuckets.keys()) {
      if (!k.endsWith(`:${dayKey}`)) dailyBuckets.delete(k);
    }
  }
  return { allowed: true, quota, remaining: Math.max(0, quota - count), retryAfter: 0 };
}

function acquireConcurrencySlot(keyRecord) {
  const bucketKey = String(keyRecord.id ?? keyRecord.keyPrefix);
  const maxConc = Math.max(1, Number(keyRecord.maxConcurrency || 3));
  const current = activeConcurrency.get(bucketKey) || 0;
  if (current >= maxConc) {
    return { acquired: false, maxConcurrency: maxConc, release: () => {} };
  }
  activeConcurrency.set(bucketKey, current + 1);
  let released = false;
  return {
    acquired: true,
    maxConcurrency: maxConc,
    release: () => {
      if (released) return;
      released = true;
      const nextCount = Math.max(0, (activeConcurrency.get(bucketKey) || 1) - 1);
      if (nextCount === 0) activeConcurrency.delete(bucketKey);
      else activeConcurrency.set(bucketKey, nextCount);
    },
  };
}

function resetRuntimeStateForTest() {
  keyCache.clear();
  lastTouchByKeyId.clear();
  minuteBuckets.clear();
  dailyBuckets.clear();
  activeConcurrency.clear();
}

module.exports = {
  EXTERNAL_ENDPOINTS,
  EXTERNAL_SCOPES,
  ENDPOINT_PRESETS,
  isExternalApiEnabled,
  getEnvironmentTag,
  parseKeyPrefix,
  generateApiKeyPair,
  hashApiKey,
  verifyApiKeyHash,
  isIpAllowed,
  validateAllowedIps,
  allowedBoundDatabases,
  runOnIdentityDatabase,
  authenticateRawApiKey,
  listApiKeys,
  getApiKeyById,
  createApiKey,
  updateApiKey,
  setApiKeyActive,
  revokeApiKey,
  rotateApiKey,
  touchKeyUsage,
  recordExternalAudit,
  listAuditLogs,
  checkAndConsumeRateLimit,
  checkAndConsumeDailyQuota,
  acquireConcurrencySlot,
  clearKeyCache,
  resetRuntimeStateForTest,
};
