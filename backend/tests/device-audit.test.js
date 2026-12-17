'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const jwt = require('jsonwebtoken');
const h = require('./helpers/route-harness.cjs');

// In-memory mock store backing route tests
const state = {
  devices: new Map(),
  bindings: new Map(),
  alerts: [],
  nextAlertId: 1,
  auditLogs: [],
  changeEvents: [],
  linePushEnabled: false,
  users: new Map([
    [1, { Id: 1, Username: 'admin1', DisplayName: 'Admin Demo', Role: 'ADMIN', RoleCode: 'ADMIN', IsActive: 1, PositionCode: 'IT-ADMIN', LineUserId: 'U_ADMIN_001' }],
    [2, { Id: 2, Username: 'clevel1', DisplayName: 'Exec Demo', Role: 'C_LEVEL', RoleCode: 'C_LEVEL', IsActive: 1, PositionCode: 'EXEC-SALE', LineUserId: null }],
    [3, { Id: 3, Username: 'mgr1', DisplayName: 'Manager Demo', Role: 'MANAGER', RoleCode: 'MANAGER', IsActive: 1, PositionCode: 'SMGR-N', LineUserId: null }],
    [10, { Id: 10, Username: 'sales10', DisplayName: 'Sales Ten', Role: 'SALES', RoleCode: 'SALES', IsActive: 1, PositionCode: 'SALE-01', LineUserId: null }],
    [20, { Id: 20, Username: 'sales20', DisplayName: 'Sales Twenty', Role: 'SALES', RoleCode: 'SALES', IsActive: 1, PositionCode: 'SALE-02', LineUserId: null }],
  ]),
};

function resetState() {
  state.devices.clear();
  state.bindings.clear();
  state.alerts = [];
  state.nextAlertId = 1;
  state.auditLogs = [];
  state.changeEvents = [];
  state.linePushEnabled = false;
}

const db = h.installDbStub(({ text, inputs }) => {
  // Schema capability probes
  if (/OBJECT_ID\('wf\.ClientDevice'/i.test(text)) {
    return [{
      ClientDeviceId: 101,
      UserDeviceBindingId: 102,
      DeviceSecurityAlertId: 103,
      UserRoleId: 104,
      ApiAuditDeviceIdCol: 128,
    }];
  }
  if (/OBJECT_ID\('wf\.ApiAuditLog'/i.test(text)) {
    return [{
      ObjectId: 200,
      IdentityColumn: 128,
      BusinessColumn: 128,
      BusinessActorColumn: 4,
      BusinessEffectiveColumn: 4,
      IdentityServerColumn: 128,
      BusinessServerColumn: 128,
      DeviceIdColumn: 128,
    }];
  }
  if (/SELECT TOP 1 SettingValue FROM wf\.SystemSetting/i.test(text)) {
    return [{ SettingValue: state.linePushEnabled ? 'true' : 'false' }];
  }
  if (/wf\.SystemSetting/i.test(text) && /UPDATE wf\.SystemSetting/i.test(text)) {
    state.linePushEnabled = String(inputs.val || '').toLowerCase() === 'true';
    return [];
  }
  if (/INSERT INTO wf\.ChangeEvent/i.test(text)) {
    state.changeEvents.push({
      entityType: inputs.entityType,
      entityId: inputs.entityId,
      action: inputs.action,
      userId: inputs.userId,
    });
    return [];
  }
  if (/INSERT INTO wf\.ApiAuditLog/i.test(text)) {
    state.auditLogs.push({
      actorUserId: inputs.actorUserId,
      effectiveUserId: inputs.effectiveUserId,
      method: inputs.method,
      path: inputs.path,
      statusCode: inputs.statusCode,
      deviceId: inputs.deviceId || null,
    });
    return [];
  }
  if (/SELECT COUNT\(\*\) AS Cnt\s+FROM wf\.DeviceSecurityAlert/i.test(text)) {
    return [{ Cnt: state.alerts.filter(a => a.Status === 'OPEN').length }];
  }
  if (/FROM wf\.ClientDevice d WITH \(NOLOCK\)/i.test(text) && /WHERE d\.DeviceId = @deviceId/i.test(text)) {
    const dev = state.devices.get(inputs.deviceId);
    return dev ? [{ ...dev, AssignedOwnerName: state.users.get(dev.AssignedOwnerUserId)?.DisplayName || null, IsOnline: 1 }] : [];
  }
  if (/FROM wf\.ClientDevice d WITH \(NOLOCK\)/i.test(text)) {
    return Array.from(state.devices.values()).map(d => ({
      ...d,
      AssignedOwnerName: state.users.get(d.AssignedOwnerUserId)?.DisplayName || null,
      IsOnline: 1,
    }));
  }
  if (/SELECT TOP 1[\s\S]*FROM wf\.ClientDevice\s+WHERE DeviceId = @deviceId/i.test(text)) {
    const dev = state.devices.get(inputs.deviceId);
    return dev ? [dev] : [];
  }
  if (/UPDATE wf\.ClientDevice/i.test(text)) {
    const dev = state.devices.get(inputs.deviceId);
    if (dev) {
      if (inputs.deviceLabel !== undefined) dev.DeviceLabel = inputs.deviceLabel;
      if (inputs.assignedOwnerUserId !== undefined) dev.AssignedOwnerUserId = inputs.assignedOwnerUserId;
      if (inputs.assetTag !== undefined) dev.AssetTag = inputs.assetTag;
      if (inputs.companySimPhone !== undefined) dev.CompanySimPhone = inputs.companySimPhone;
      if (inputs.isAllowedShared !== undefined) dev.IsAllowedShared = Boolean(inputs.isAllowedShared);
      else if (/SET IsAllowedShared = 1/i.test(text)) dev.IsAllowedShared = true;
      if (inputs.sharedReason !== undefined) dev.SharedReason = inputs.sharedReason;
      if (inputs.reason !== undefined) dev.SharedReason = inputs.reason;
      if (inputs.adminNotes !== undefined) dev.AdminNotes = inputs.adminNotes;
    }
    return [];
  }
  if (/FROM wf\.UserDeviceBinding b WITH \(NOLOCK\)/i.test(text)) {
    return Array.from(state.bindings.values())
      .filter(b => !inputs.deviceId || b.DeviceId === inputs.deviceId)
      .map(b => {
        const u = state.users.get(b.UserId) || {};
        return { ...b, Username: u.Username, DisplayName: u.DisplayName, Role: u.Role, RoleCode: u.RoleCode, PositionCode: u.PositionCode, PositionName: null };
      });
  }
  if (/SELECT TOP 1 AlertId, DeviceId, Status, ResolutionNote\s+FROM wf\.DeviceSecurityAlert/i.test(text)) {
    const a = state.alerts.find(x => x.AlertId === Number(inputs.alertId));
    return a ? [a] : [];
  }
  if (/FROM wf\.DeviceSecurityAlert a WITH \(NOLOCK\)/i.test(text)) {
    return state.alerts
      .filter(a => !inputs.deviceId || a.DeviceId === inputs.deviceId)
      .map(a => ({ ...a, ResolvedByName: state.users.get(a.ResolvedBy)?.DisplayName || null }));
  }
  if (/UPDATE wf\.DeviceSecurityAlert/i.test(text)) {
    if (inputs.alertId != null) {
      const a = state.alerts.find(x => x.AlertId === Number(inputs.alertId));
      if (a) {
        a.Status = inputs.status;
        a.ResolvedBy = inputs.resolvedBy;
        a.ResolutionNote = inputs.note;
        a.ResolvedAt = new Date().toISOString();
      }
    } else if (inputs.deviceId) {
      for (const a of state.alerts) {
        if (a.DeviceId === inputs.deviceId && (a.Status === 'OPEN' || a.Status === 'ACKNOWLEDGED')) {
          a.Status = 'DISMISSED_KIOSK';
          a.ResolvedBy = inputs.resolvedBy;
          a.ResolutionNote = inputs.note;
        }
      }
    }
    return [];
  }
  if (/FROM wf\.ApiAuditLog l WITH \(NOLOCK\)/i.test(text)) {
    return state.auditLogs
      .filter(l => l.deviceId === inputs.deviceId)
      .map((l, idx) => ({
        Id: idx + 1,
        ActorUserId: l.actorUserId,
        EffectiveUserId: l.effectiveUserId,
        Method: l.method,
        Path: l.path,
        StatusCode: l.statusCode,
        DurationMs: 12,
        IpAddress: '10.0.0.5',
        UserAgent: 'TestUA',
        CreatedAt: new Date().toISOString(),
        DeviceId: l.deviceId,
        ActorName: state.users.get(l.actorUserId)?.DisplayName || null,
        ActorUsername: state.users.get(l.actorUserId)?.Username || null,
        EffectiveName: state.users.get(l.effectiveUserId)?.DisplayName || null,
        EffectiveUsername: state.users.get(l.effectiveUserId)?.Username || null,
      }));
  }
  if (/SELECT TOP 1 Id FROM wf\.AppUser WHERE Id = @uid/i.test(text)) {
    return state.users.has(Number(inputs.uid)) ? [{ Id: Number(inputs.uid) }] : [];
  }
  if (/SELECT u\.Id, u\.Username, u\.DisplayName, u\.Role, u\.RoleCode, u\.PositionCode/i.test(text)) {
    return Array.from(state.users.values());
  }
  if (/SELECT 1 AS ok/i.test(text)) return [{ ok: 1 }];
  return [];
}, { activeUserIds: [1, 2, 3, 10, 20] });

const deviceAudit = require('../services/device-audit');
const apiAudit = require('../middleware/apiAudit');
const { SECRET } = require('../middleware/auth');

test('resolveDeviceContext reconciles wf_did cookie vs X-Device-Id, decodes X-Device-Meta, parses UAs, and computes signatureHash', () => {
  // 1) Prefers valid wf_did cookie over rotated X-Device-Id
  const cookiesSet = [];
  const res1 = { headersSent: false, append: (k, v) => cookiesSet.push(`${k}: ${v}`) };
  const req1 = {
    secure: true,
    headers: {
      cookie: 'other=1; wf_did=cookie-device-12345678',
      'x-device-id': 'rotated-header-99999999',
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; SM-X216B Build/UP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    },
  };
  const ctx1 = deviceAudit.resolveDeviceContext(req1, res1);
  assert.equal(ctx1.deviceId, 'cookie-device-12345678');
  assert.equal(cookiesSet.length, 0, 'cookie already matched; no redundant Set-Cookie');
  assert.equal(ctx1.meta.deviceType, 'TABLET');
  assert.equal(ctx1.meta.deviceModel, 'SM-X216B');
  assert.equal(ctx1.meta.osName, 'Android 14');
  assert.equal(ctx1.meta.browserName, 'Chrome');
  assert.match(ctx1.meta.signatureHash, /^[0-9a-f]{64}$/);

  // 2) Accepts X-Device-Id when cookie missing, sets HttpOnly Secure cookie, decodes base64url X-Device-Meta
  const metaJson = JSON.stringify({
    gpuRenderer: 'ANGLE (Intel, UHD Graphics)',
    screenSpec: '1920x1080@1',
    timezone: 'Asia/Bangkok',
    pwaStandalone: true,
  });
  const b64url = Buffer.from(metaJson, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const res2Headers = [];
  const res2 = { headersSent: false, append: (k, v) => res2Headers.push(`${k}: ${v}`) };
  const req2 = {
    secure: false,
    headers: {
      'x-forwarded-proto': 'https',
      'x-device-id': 'client-uuid-1234-5678',
      'x-device-meta': b64url,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
    },
  };
  const ctx2 = deviceAudit.resolveDeviceContext(req2, res2);
  assert.equal(ctx2.deviceId, 'client-uuid-1234-5678');
  assert.equal(res2Headers.length, 1);
  assert.match(res2Headers[0], /wf_did=client-uuid-1234-5678/);
  assert.match(res2Headers[0], /HttpOnly/);
  assert.match(res2Headers[0], /SameSite=Lax/);
  assert.match(res2Headers[0], /Secure/);
  assert.equal(ctx2.meta.deviceType, 'DESKTOP');
  assert.equal(ctx2.meta.browserName, 'Edge');
  assert.equal(ctx2.meta.gpuRenderer, 'ANGLE (Intel, UHD Graphics)');
  assert.equal(ctx2.meta.screenSpec, '1920x1080@1');
  assert.equal(ctx2.meta.standalone, true, 'must accept pwaStandalone from deviceIdentity.ts');
  assert.equal(JSON.parse(ctx2.meta.platformMetaJson).standalone, true);

  // 3) UA parsing: iPhone LINE IAB, Android phone, iPad, empty UA signatureHash === null
  const lineIos = deviceAudit.parseUserAgentDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.2.0');
  assert.equal(lineIos.deviceType, 'MOBILE');
  assert.equal(lineIos.deviceModel, 'iPhone');
  assert.equal(lineIos.osName, 'iOS 17.4');
  assert.equal(lineIos.browserName, 'LINE IAB');

  const androidPhone = deviceAudit.parseUserAgentDevice('Mozilla/5.0 (Linux; Android 13; I12_Power Build/TP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36');
  assert.equal(androidPhone.deviceType, 'MOBILE');
  assert.equal(androidPhone.deviceModel, 'I12_Power');

  const ipad = deviceAudit.parseUserAgentDevice('Mozilla/5.0 (iPad; CPU OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1');
  assert.equal(ipad.deviceType, 'TABLET');
  assert.equal(ipad.deviceModel, 'iPad');

  assert.equal(deviceAudit.computeSignatureHash({ deviceType: 'UNKNOWN', osName: 'Linux' }), null, 'fewer than 2 traits must return null');
});

test('evaluateSharedDeviceAlert triggers CRITICAL alert + 1h rate limit + optional LINE OA push, while exempting ADMIN and ALLOWED_SHARED kiosks', async () => {
  const obsAlerts = [];
  const linePushes = [];
  const mockObs = { alert: async (text, key, level) => obsAlerts.push({ text, key, level }) };
  const mockPushLine = async (to, text) => linePushes.push({ to, text });

  let isAllowedShared = false;
  let boundUsers = [];
  let savedAlert = null;
  let linePushEnabled = false;

  const mockQueryFn = async (text, inputs) => {
    if (/OBJECT_ID\('wf\.ClientDevice'/i.test(text)) {
      return { recordset: [{ ClientDeviceId: 1, UserDeviceBindingId: 1, DeviceSecurityAlertId: 1, UserRoleId: 1, ApiAuditDeviceIdCol: 1 }] };
    }
    if (/FROM wf\.ClientDevice WITH \(NOLOCK\)/i.test(text)) {
      return {
        recordset: [{
          DeviceId: inputs.deviceId.value,
          DeviceLabel: 'Tablet-Zone-A',
          DeviceModel: 'SM-X216B',
          OsName: 'Android 14',
          BrowserName: 'Chrome',
          LastIpAddress: '10.1.2.3',
          IsAllowedShared: isAllowedShared ? 1 : 0,
        }],
      };
    }
    if (/FROM wf\.UserDeviceBinding b WITH \(NOLOCK\)/i.test(text)) {
      return { recordset: boundUsers.filter(u => u.Role !== 'ADMIN' && u.RoleCode !== 'ADMIN') };
    }
    if (/SELECT TOP 1 AlertId, Status/i.test(text)) {
      return { recordset: savedAlert ? [savedAlert] : [] };
    }
    if (/INSERT INTO wf\.DeviceSecurityAlert/i.test(text)) {
      savedAlert = {
        AlertId: 77,
        Status: 'OPEN',
        UserIdsCsv: inputs.userIdsCsv.value,
        LastNotifiedAt: null,
        OccurrenceCount: 1,
      };
      return { recordset: [{ AlertId: 77 }] };
    }
    if (/UPDATE wf\.DeviceSecurityAlert\s+SET LastNotifiedAt/i.test(text)) {
      if (savedAlert) savedAlert.LastNotifiedAt = new Date().toISOString();
      return { recordset: [] };
    }
    if (/UPDATE wf\.DeviceSecurityAlert\s+SET Status/i.test(text)) {
      if (savedAlert) {
        savedAlert.Status = inputs.status.value;
        savedAlert.UserIdsCsv = inputs.userIdsCsv.value;
        savedAlert.OccurrenceCount += 1;
      }
      return { recordset: [] };
    }
    if (/FROM wf\.SystemSetting/i.test(text)) {
      return { recordset: [{ SettingValue: linePushEnabled ? 'true' : 'false' }] };
    }
    if (/SELECT DISTINCT LTRIM\(RTRIM\(u\.LineUserId\)\)/i.test(text)) {
      return { recordset: [{ LineUserId: 'U_ADMIN_TEST_1' }] };
    }
    return { recordset: [] };
  };

  // Case 1: ADMIN + 1 regular user -> ZERO alert (ADMIN auto-exempt)
  boundUsers = [
    { UserId: 1, Username: 'admin1', DisplayName: 'Admin', Role: 'ADMIN', RoleCode: 'ADMIN', LoginCount: 1, RequestCount: 5 },
    { UserId: 10, Username: 'sales10', DisplayName: 'Sales 10', Role: 'SALES', RoleCode: 'SALES', LoginCount: 5, RequestCount: 50 },
  ];
  const rAdmin = await deviceAudit.evaluateSharedDeviceAlert('dev-shared-0001', 1, { queryFn: mockQueryFn, obsModule: mockObs, pushLineFn: mockPushLine });
  assert.equal(rAdmin.alerted, false);
  assert.equal(rAdmin.reason, 'ADMIN_EXEMPT');
  const rSingle = await deviceAudit.evaluateSharedDeviceAlert('dev-shared-0001', 10, { queryFn: mockQueryFn, obsModule: mockObs, pushLineFn: mockPushLine });
  assert.equal(rSingle.alerted, false);
  assert.equal(rSingle.reason, 'SINGLE_USER');
  assert.equal(obsAlerts.length, 0);

  // Case 2: 2 non-ADMIN users on same device -> CRITICAL alert + Webhook + LINE OA push (when enabled)
  linePushEnabled = true;
  boundUsers = [
    { UserId: 10, Username: 'sales10', DisplayName: 'Sales 10', Role: 'SALES', RoleCode: 'SALES', LoginCount: 5, RequestCount: 50 },
    { UserId: 20, Username: 'sales20', DisplayName: 'Sales 20', Role: 'SALES', RoleCode: 'SALES', LoginCount: 2, RequestCount: 12 },
  ];
  const rCrit1 = await deviceAudit.evaluateSharedDeviceAlert('dev-shared-0001', 20, { queryFn: mockQueryFn, obsModule: mockObs, pushLineFn: mockPushLine });
  assert.equal(rCrit1.alerted, true);
  assert.equal(rCrit1.alertId, 77);
  assert.equal(rCrit1.notified, true);
  assert.equal(rCrit1.linePushedCount, 1);
  assert.equal(obsAlerts.length, 1);
  assert.equal(obsAlerts[0].level, 'critical');
  assert.equal(linePushes.length, 1);
  assert.equal(linePushes[0].to, 'U_ADMIN_TEST_1');

  // Case 3: Immediate repeat within 1h -> updates occurrence but rate-limits notification (no duplicate spam)
  const rCrit2 = await deviceAudit.evaluateSharedDeviceAlert('dev-shared-0001', 10, { queryFn: mockQueryFn, obsModule: mockObs, pushLineFn: mockPushLine });
  assert.equal(rCrit2.alerted, true);
  assert.equal(rCrit2.notified, false);
  assert.equal(savedAlert.OccurrenceCount, 2);
  assert.equal(obsAlerts.length, 1);
  assert.equal(linePushes.length, 1);

  // Case 4: ALLOWED_SHARED Kiosk -> ZERO alert
  isAllowedShared = true;
  const rKiosk = await deviceAudit.evaluateSharedDeviceAlert('dev-shared-0001', 20, { queryFn: mockQueryFn, obsModule: mockObs, pushLineFn: mockPushLine });
  assert.equal(rKiosk.alerted, false);
  assert.equal(rKiosk.reason, 'ALLOWED_SHARED');
});

test('Access-As attributes device touches strictly to actorSub (never effective sub) and flushDeviceTouches runs strictly sequentially', async () => {
  deviceAudit.clearDeviceAuditCache();

  // Simulate deviceContextMiddleware with actorSub=10 impersonating sub=20
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.append = () => {};
  const req = {
    headers: { 'x-device-id': 'dev-access-as-1234', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' },
    ip: '10.0.0.10',
    user: { sub: 20, actorSub: 10, role: 'SALES', isImpersonating: true },
    get: k => req.headers[String(k).toLowerCase()],
  };
  // Pre-seed knownBindings so middleware only buffers (no background DB call)
  deviceAudit.__testing.knownBindings.add('dev-access-as-1234:10');
  deviceAudit.deviceContextMiddleware(req, res, () => {});
  res.emit('finish');

  assert.equal(deviceAudit.__testing.touchBuffer.has('dev-access-as-1234:10'), true, 'must attribute to actorSub=10');
  assert.equal(deviceAudit.__testing.touchBuffer.has('dev-access-as-1234:20'), false, 'must NEVER attribute to Access-As effective sub=20');

  // Add second device entry and verify strict single-flight sequential flush (zero concurrent queries)
  deviceAudit.__testing.knownBindings.add('dev-access-as-5678:20');
  deviceAudit.recordDeviceTouch({ deviceId: 'dev-access-as-5678', actorUserId: 20, ipAddress: '10.0.0.20' });

  let inFlight = 0;
  let maxConcurrent = 0;
  let mergeCalls = 0;
  const strictSingleFlightQuery = async (text) => {
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    if (inFlight > 1) throw new Error('EREQINPROG: concurrent SQL query detected during flush');
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    if (/OBJECT_ID\('wf\.ClientDevice'/i.test(text)) {
      return { recordset: [{ ClientDeviceId: 1, UserDeviceBindingId: 1, DeviceSecurityAlertId: 1, UserRoleId: 1, ApiAuditDeviceIdCol: 1 }] };
    }
    if (/MERGE wf\./i.test(text)) mergeCalls++;
    return { recordset: [] };
  };

  const flushRes = await deviceAudit.flushDeviceTouches({ queryFn: strictSingleFlightQuery });
  assert.equal(flushRes.flushed, 2);
  assert.equal(maxConcurrent, 1, 'flushDeviceTouches must execute strictly sequentially');
  assert.equal(mergeCalls, 4, '2 buffered entries x (ClientDevice + UserDeviceBinding) MERGEs');

  // First-seen (deviceId, actorUserId) must trigger immediate auth event WITHOUT double-buffering count=1
  deviceAudit.clearDeviceAuditCache();
  deviceAudit.recordDeviceTouch({ deviceId: 'dev-first-seen-9999', actorUserId: 10, ipAddress: '10.0.0.99' });
  assert.equal(deviceAudit.__testing.touchBuffer.has('dev-first-seen-9999:10'), false, 'first-seen touch must not double-increment touchBuffer');
  await new Promise(r => setImmediate(r));
});

test('describeAuditAction translates auth, SO, Costlist, Access-As, and Excel export routes into crisp Thai labels', () => {
  assert.equal(deviceAudit.describeAuditAction('POST', '/api/auth/login'), 'เข้าสู่ระบบ (Password)');
  assert.equal(deviceAudit.describeAuditAction('GET', '/api/auth/line/callback'), 'เข้าสู่ระบบ (LINE)');
  assert.equal(deviceAudit.describeAuditAction('POST', '/api/auth/logout'), 'ออกจากระบบ');
  assert.equal(deviceAudit.describeAuditAction('POST', '/api/auth/access-as'), 'เปิดใช้งาน Access-As');
  assert.equal(deviceAudit.describeAuditAction('POST', '/api/so'), 'สร้างใบสั่งจอง (SO)');
  assert.equal(deviceAudit.describeAuditAction('PATCH', '/api/so/123/confirm'), 'ยืนยันใบสั่งจอง (SO)');
  assert.equal(deviceAudit.describeAuditAction('PUT', '/api/so/123'), 'แก้ไขใบสั่งจอง (SO)');
  assert.equal(deviceAudit.describeAuditAction('POST', '/api/costbook/periods'), 'จัดการตารางราคาทุน (Costlist)');
  assert.equal(deviceAudit.describeAuditAction('GET', '/api/reports/sales-performance/export?from=2026-01-01'), 'ส่งออกรายงาน Excel');
  assert.equal(deviceAudit.describeAuditAction('GET', '/api/custom/unknown'), 'GET /api/custom/unknown');
});

test('PDPA RBAC on /api/ops/devices/* and POST /api/auth/logout audit row with DeviceId', async () => {
  resetState();
  deviceAudit.clearDeviceAuditCache();
  apiAudit.clearSchemaCache();

  state.devices.set('dev-tablet-0001', {
    DeviceId: 'dev-tablet-0001',
    SignatureHash: 'a'.repeat(64),
    DeviceType: 'TABLET',
    DeviceModel: 'SM-X216B',
    OsName: 'Android 14',
    BrowserName: 'Chrome',
    GpuRenderer: 'Adreno',
    ScreenSpec: '1200x1920@2',
    LastIpAddress: '10.1.1.10',
    LastUserAgent: 'Android Tablet',
    DeviceLabel: 'Tablet Sale 1',
    AssignedOwnerUserId: 10,
    AssetTag: 'WF-TAB-01',
    CompanySimPhone: '080-000-0001',
    IsAllowedShared: false,
    SharedReason: null,
    AdminNotes: null,
    FirstSeenAt: new Date().toISOString(),
    LastSeenAt: new Date().toISOString(),
    TotalRequests: 45,
  });
  state.bindings.set('10:dev-tablet-0001', {
    UserId: 10,
    DeviceId: 'dev-tablet-0001',
    FirstSeenAt: new Date().toISOString(),
    LastSeenAt: new Date().toISOString(),
    LastLoginAt: new Date().toISOString(),
    LoginCount: 3,
    RequestCount: 40,
    LastIpAddress: '10.1.1.10',
    LastAuthMethod: 'PASSWORD',
  });
  state.bindings.set('20:dev-tablet-0001', {
    UserId: 20,
    DeviceId: 'dev-tablet-0001',
    FirstSeenAt: new Date().toISOString(),
    LastSeenAt: new Date().toISOString(),
    LastLoginAt: new Date().toISOString(),
    LoginCount: 1,
    RequestCount: 5,
    LastIpAddress: '10.1.1.10',
    LastAuthMethod: 'PASSWORD',
  });
  state.alerts.push({
    AlertId: 1,
    DeviceId: 'dev-tablet-0001',
    Severity: 'CRITICAL',
    AlertType: 'SHARED_DEVICE_MULTI_USER',
    Status: 'OPEN',
    UserIdsCsv: '10,20',
    UserCount: 2,
    TriggerUserId: 20,
    PreviousUserId: 10,
    Summary: 'ตรวจพบผู้ใช้ 2 บัญชีใช้งานบนอุปกรณ์เดียวกัน',
    FirstDetectedAt: new Date().toISOString(),
    LastDetectedAt: new Date().toISOString(),
    OccurrenceCount: 1,
    ResolvedBy: null,
    ResolvedAt: null,
    ResolutionNote: null,
  });

  const app = await h.startApp([
    ['/api/ops', '../../routes/ops'],
    ['/api/auth', '../../routes/auth'],
  ]);
  try {
    const admin = { sub: 1, role: 'ADMIN' };
    const clevel = { sub: 2, role: 'C_LEVEL' };
    const manager = { sub: 3, role: 'MANAGER' };
    const sales = { sub: 10, role: 'SALES' };

    // 1) /api/ops/status openDeviceAlerts visibility
    const stAdmin = await app.call('GET', '/api/ops/status', { user: admin });
    assert.equal(stAdmin.status, 200);
    assert.equal(stAdmin.body.openDeviceAlerts, 1);

    const stClevel = await app.call('GET', '/api/ops/status', { user: clevel });
    assert.equal(stClevel.status, 200);
    assert.equal(stClevel.body.openDeviceAlerts, 1);

    const stMgr = await app.call('GET', '/api/ops/status', { user: manager });
    assert.equal(stMgr.status, 200);
    assert.equal(stMgr.body.openDeviceAlerts, 0, 'MANAGER must not see openDeviceAlerts count');

    // 1b) Access-As PDPA parity: ADMIN impersonating MANAGER cannot view device alerts; ADMIN impersonating C_LEVEL is read-only
    const adminAsMgr = { sub: 3, role: 'MANAGER', actorSub: 1, actorRole: 'ADMIN' };
    const stAdminAsMgr = await app.call('GET', '/api/ops/status', { user: adminAsMgr });
    assert.equal(stAdminAsMgr.status, 200);
    assert.equal(stAdminAsMgr.body.openDeviceAlerts, 0, 'ADMIN impersonating MANAGER must have openDeviceAlerts masked to 0');
    assert.equal((await app.call('GET', '/api/ops/devices/overview', { user: adminAsMgr })).status, 403);

    const adminAsClevel = { sub: 2, role: 'C_LEVEL', actorSub: 1, actorRole: 'ADMIN' };
    const ovAdminAsClevel = await app.call('GET', '/api/ops/devices/overview', { user: adminAsClevel });
    assert.equal(ovAdminAsClevel.status, 200);
    assert.equal(ovAdminAsClevel.body.canManage, false, 'ADMIN impersonating C_LEVEL must be read-only (canManage: false)');

    // 2) MANAGER & SALES -> 403 on ALL /api/ops/devices/*
    for (const u of [manager, sales]) {
      assert.equal((await app.call('GET', '/api/ops/devices/overview', { user: u })).status, 403);
      assert.equal((await app.call('GET', '/api/ops/devices/dev-tablet-0001/detail', { user: u })).status, 403);
      assert.equal((await app.call('PUT', '/api/ops/devices/dev-tablet-0001', { user: u, body: { deviceLabel: 'X' } })).status, 403);
      assert.equal((await app.call('POST', '/api/ops/devices/alerts/1/resolve', { user: u, body: { status: 'RESOLVED' } })).status, 403);
      assert.equal((await app.call('GET', '/api/ops/devices/settings', { user: u })).status, 403);
      assert.equal((await app.call('PUT', '/api/ops/devices/settings', { user: u, body: { linePushEnabled: true } })).status, 403);
    }

    // 3) C_LEVEL -> Read-only (GET 200 with canManage: false, writes 403)
    const ovClevel = await app.call('GET', '/api/ops/devices/overview', { user: clevel });
    assert.equal(ovClevel.status, 200);
    assert.equal(ovClevel.body.canManage, false);
    assert.equal(ovClevel.body.kpis.openCriticalAlerts, 1);
    assert.equal(ovClevel.body.devices.length, 1);
    assert.equal(ovClevel.body.users.length, 2);

    // Bind ADMIN user too so forensic detail verifies isAdmin boolean on users[]
    state.bindings.set('1:dev-tablet-0001', {
      UserId: 1,
      DeviceId: 'dev-tablet-0001',
      FirstSeenAt: new Date().toISOString(),
      LastSeenAt: new Date().toISOString(),
      LastLoginAt: new Date().toISOString(),
      LoginCount: 1,
      RequestCount: 2,
      LastIpAddress: '10.1.1.1',
      LastAuthMethod: 'PASSWORD',
    });

    const detClevel = await app.call('GET', '/api/ops/devices/dev-tablet-0001/detail', { user: clevel });
    assert.equal(detClevel.status, 200);
    assert.equal(detClevel.body.device.deviceId, 'dev-tablet-0001');
    const adminBindingInDetail = detClevel.body.users.find(u => u.userId === 1);
    const salesBindingInDetail = detClevel.body.users.find(u => u.userId === 10);
    assert.equal(adminBindingInDetail?.isAdmin, true, 'forensic detail users[] must expose isAdmin=true for ADMIN');
    assert.equal(salesBindingInDetail?.isAdmin, false, 'forensic detail users[] must expose isAdmin=false for SALES');

    assert.equal((await app.call('PUT', '/api/ops/devices/dev-tablet-0001', { user: clevel, body: { deviceLabel: 'X' } })).status, 403);
    assert.equal((await app.call('POST', '/api/ops/devices/alerts/1/resolve', { user: clevel, body: { status: 'RESOLVED' } })).status, 403);
    assert.equal((await app.call('GET', '/api/ops/devices/settings', { user: clevel })).status, 403);
    assert.equal((await app.call('PUT', '/api/ops/devices/settings', { user: clevel, body: { linePushEnabled: true } })).status, 403);

    // 4) ADMIN -> Full read + write + settings + alert resolve + ChangeEvent audit
    const ovAdmin = await app.call('GET', '/api/ops/devices/overview', { user: admin });
    assert.equal(ovAdmin.status, 200);
    assert.equal(ovAdmin.body.canManage, true);

    const putSettings = await app.call('PUT', '/api/ops/devices/settings', { user: admin, body: { linePushEnabled: true } });
    assert.equal(putSettings.status, 200);
    assert.equal(putSettings.body.linePushEnabled, true);

    const getSettings = await app.call('GET', '/api/ops/devices/settings', { user: admin });
    assert.equal(getSettings.status, 200);
    assert.equal(getSettings.body.linePushEnabled, true);

    const resolveRes = await app.call('POST', '/api/ops/devices/alerts/1/resolve', {
      user: admin,
      body: { status: 'ACKNOWLEDGED', note: 'ตรวจสอบแล้ว รอติดตาม' },
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.status, 'ACKNOWLEDGED');

    const updateDev = await app.call('PUT', '/api/ops/devices/dev-tablet-0001', {
      user: admin,
      body: { deviceLabel: 'Warehouse Kiosk 1', isAllowedShared: true, sharedReason: 'เครื่องส่วนกลางคลัง' },
    });
    assert.equal(updateDev.status, 200);
    assert.equal(updateDev.body.isAllowedShared, true);
    assert.equal(state.alerts[0].Status, 'DISMISSED_KIOSK');
    assert.ok(state.changeEvents.some(e => e.entityType === 'CLIENT_DEVICE'));
    assert.ok(state.changeEvents.some(e => e.entityType === 'DEVICE_SECURITY_ALERT'));

    // 5) POST /api/auth/logout records audit row with DeviceId (end-to-end with X-Device-Id header)
    const express = require('express');
    const http = require('http');
    const logoutApp = express();
    logoutApp.use(express.json());
    logoutApp.use(deviceAudit.deviceContextMiddleware);
    logoutApp.use('/api/auth', require('../routes/auth'));
    const logoutServer = http.createServer(logoutApp);
    await new Promise(resolve => logoutServer.listen(0, '127.0.0.1', resolve));
    try {
      const logoutPort = logoutServer.address().port;
      const logoutToken = jwt.sign({ sub: 10, actorSub: 10, role: 'SALES', ver: 1 }, SECRET, { expiresIn: '1h' });
      const logoutRes = await fetch(`http://127.0.0.1:${logoutPort}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${logoutToken}`,
          'X-Device-Id': 'dev-tablet-0001',
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-X216B)',
        },
      });
      assert.equal(logoutRes.status, 200);
      const logoutBody = await logoutRes.json();
      assert.equal(logoutBody.ok, true);
      const logoutAudit = state.auditLogs.find(l => l.method === 'POST' && l.path === '/api/auth/logout');
      assert.ok(logoutAudit, 'logout must write wf.ApiAuditLog row');
      assert.equal(logoutAudit.actorUserId, 10);
      assert.equal(logoutAudit.deviceId, 'dev-tablet-0001');
    } finally {
      await new Promise(resolve => logoutServer.close(resolve));
    }
  } finally {
    await app.close();
  }
});
