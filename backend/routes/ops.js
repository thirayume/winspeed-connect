/**
 * ops.js — FR-030 Ops dashboard (ADMIN)
 * status / recent errors / test alert · อ่าน wf.ErrorLog + in-memory telemetry
 */
const express = require('express');
const router = express.Router();
const db = require('../db');
const { sql, query, wfQuery } = db;
const readQuery = (...args) => (typeof db.wfReadQuery === 'function' ? db.wfReadQuery(...args) : db.wfQuery(...args));
const obs = require('../services/observability');
const deviceAudit = require('../services/device-audit');
const { requireAuth, requireRole, canViewRebateAmounts } = require('../middleware/auth');
const { hasRole, hasPermission, featureEnabled } = require('../services/role-capabilities');
const { isManagerOrAbove } = require('../services/approval-authority');
const { getVisibleScope, scopeFilter } = require('../services/visible-scope');
const { actorPerspective } = require('../services/business-identity');
const { createReadCache, scopedReadKey } = require('../services/read-cache');
const { readGlobalDataWindow } = require('../services/global-data-window-store');
const { isValidStartDate } = require('../services/data-window');
const { getBangkokDateString } = require('../services/so-pickup-policy');

const approvalCountsCache = createReadCache(256);
function invalidateApprovalCountsCache() {
  approvalCountsCache.clear();
}

function hasRoleAcrossPerspectives(user, ...roles) {
  if (!user) return false;
  const actor = user.isImpersonating ? { role: user.actorRole, roles: user.actorRoles } : user;
  const qualifies = u => hasRole(u, ...roles) || hasRole(u, 'ADMIN');
  return qualifies(user) && qualifies(actor);
}

function canViewDeviceAudit(user) {
  return hasRoleAcrossPerspectives(user, 'ADMIN', 'C_LEVEL');
}

function canManageDeviceAudit(user) {
  return hasRoleAcrossPerspectives(user, 'ADMIN');
}

router.use(requireAuth, requireRole('ADMIN', 'MANAGER', 'C_LEVEL'));

// GET /api/ops/status — telemetry + DB health รวม
router.get('/status', async (req, res) => {
  // MySQL ถูกลบออกถาวรเมื่อ 04/09/2569 · แหล่งข้อมูลการชั่งคือ dbo.WGHD เท่านั้น
  const db = { sqlserver: 'unknown' };
  try { await query('SELECT 1 AS ok'); db.sqlserver = 'up'; } catch { db.sqlserver = 'down'; }
  db.weighing = db.sqlserver === 'up' ? 'winspeed:WGHD' : 'unknown';
  const openDeviceAlerts = canViewDeviceAudit(req.user)
    ? await deviceAudit.getOpenDeviceAlertCount().catch(() => 0)
    : 0;
  res.json({ ...obs.getStatus(), db, openDeviceAlerts });
});

// GET /api/ops/errors?limit= — error log ถาวร (fallback in-memory)
router.get('/errors', async (req, res) => {
  const limit = Math.min(Math.max(1, Math.trunc(Number(req.query.limit) || 50)), 200);
  let window;
  try { window = await readGlobalDataWindow(); }
  catch { return res.status(503).json({ code: 'DATA_WINDOW_UNAVAILABLE', message: 'ไม่สามารถตรวจวันเริ่มข้อมูลได้' }); }
  try {
    const r = await wfQuery(
      `SELECT TOP (${limit}) Id, OccurredAt, Level, Source, Message, ReqMethod, ReqPath, StatusCode, UserId, AppVersion
       FROM wf.ErrorLog WHERE OccurredAt >= @globalStartUtc ORDER BY OccurredAt DESC`,
      { globalStartUtc: { type: sql.DateTime2, value: window.utcInstant } });
    res.json({ source: 'db', errors: r.recordset || [] });
  } catch {
    const start = window.utcInstant.getTime();
    const errors = obs.getRecentErrors(100).filter(entry => {
      const at = Date.parse(entry.at);
      return Number.isFinite(at) && at >= start;
    }).slice(0, limit);
    res.json({ source: 'memory', errors });
  }
});

// GET /api/ops/outbox — สรุป + รายการล่าสุดของ integration outbox (FR-029)
router.get('/outbox', async (req, res) => {
  let window;
  try { window = await readGlobalDataWindow(); }
  catch { return res.status(503).json({ code: 'DATA_WINDOW_UNAVAILABLE', message: 'ไม่สามารถตรวจวันเริ่มข้อมูลได้' }); }
  try {
    // The summary must retain older pending/failed work; only history is
    // bounded. The worker and underlying events are not altered.
    const summary = (await wfQuery(`SELECT Status, COUNT(*) AS n FROM wf.OutboxEvent GROUP BY Status`)).recordset || [];
    const recent = (await wfQuery(`SELECT TOP 30 Id, EventType, AggregateId, Status, RetryCount, LastError, CreatedAt, ProcessedAt
                                   FROM wf.OutboxEvent WHERE CreatedAt >= @globalStartUtc ORDER BY Id DESC`,
      { globalStartUtc: { type: sql.DateTime2, value: window.utcInstant } })).recordset || [];
    res.json({ summary, recent });
  } catch (e) { res.status(500).json({ message: e.message }); }
});

// GET /api/ops/user-activity?date= — สถิติการใช้งานและ concurrency ราย 15 นาที
router.get('/user-activity', async (req, res) => {
  let window;
  try { window = await readGlobalDataWindow(); }
  catch { return res.status(503).json({ code: 'DATA_WINDOW_UNAVAILABLE', message: 'ไม่สามารถตรวจวันเริ่มข้อมูลได้' }); }
  try {
    const date = req.query.date == null ? getBangkokDateString() : String(req.query.date);
    if (!isValidStartDate(date)) return res.status(400).json({ code: 'INVALID_ACTIVITY_DATE' });
    if (date < window.businessDate) return res.status(400).json({ code: 'BEFORE_DATA_START' });
    const activity = await obs.getUserActivity(date);
    if (canViewDeviceAudit(req.user) && Array.isArray(activity?.users) && activity.users.length > 0) {
      const summaryMap = await deviceAudit.getUserDeviceSummaryMap(activity.users.map(u => u.userId)).catch(() => new Map());
      activity.users = activity.users.map(u => ({
        ...u,
        deviceSummary: summaryMap.get(Number(u.userId)) || {
          totalDevices: 0,
          sharedAlertCount: 0,
          hasSharedAlert: false,
          primaryDeviceLabel: null,
        },
      }));
    }
    res.json(activity);
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

// POST /api/ops/errors/clear — เคลียร์ประวัติ Error Log (ADMIN)
router.post('/errors/clear', requireRole('ADMIN'), async (req, res) => {
  try {
    const r = await obs.clearErrors(req.user, req.ip);
    res.json(r);
  } catch (e) {
    res.status(e.status || 500).json({ message: 'ล้าง Error Log ไม่สำเร็จ กรุณาตรวจสอบกับผู้ดูแล' });
  }
});

// POST /api/ops/sync-users — ซิงค์ผู้ใช้และบทบาทไปยังฐานข้อมูลปลายทาง (ADMIN)
router.post('/sync-users', requireRole('ADMIN'), async (req, res) => {
  try {
    const { syncUsersToTarget } = require('../services/user-sync');
    const result = await syncUsersToTarget(req.body?.targetDb, {
      actorPrimaryId: req.user.actorSub ?? req.user.sub,
      effectivePrimaryId: req.user.sub,
    });
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message });
  }
});

// POST /api/ops/test-alert — ทดสอบ webhook LINE OA (ADMIN)
router.post('/test-alert', requireRole('ADMIN'), async (req, res) => {
  if (!process.env.ALERT_WEBHOOK_URL)
    return res.status(400).json({ ok: false, message: 'ยังไม่ได้ตั้ง ALERT_WEBHOOK_URL สำหรับ LINE OA' });
  // bypass rate-limit ด้วย key ไม่ซ้ำ
  await obs.alert(`ทดสอบการแจ้งเตือน LINE OA โดย ${req.user.displayName || req.user.username}`, `test:${Date.now()}`, 'info');
  res.json({ ok: true, message: 'ส่งการแจ้งเตือนทดสอบไปยัง LINE OA แล้ว' });
});

// ── Device Audit Trail & Shared-Device Detection (PDPA: ADMIN + C_LEVEL read, ADMIN write) ──

// GET /api/ops/devices/overview
router.get('/devices/overview', requireRole('ADMIN', 'C_LEVEL'), async (req, res) => {
  try {
    const days = req.query.days !== undefined ? Number(req.query.days) : 30;
    const search = req.query.search ? String(req.query.search) : '';
    const onlyShared = String(req.query.onlyShared || '').toLowerCase() === 'true';
    const onlyOpenAlerts = String(req.query.onlyOpenAlerts || '').toLowerCase() === 'true';
    const data = await deviceAudit.getDeviceAuditOverview({
      days,
      search,
      onlyShared,
      onlyOpenAlerts,
      canManage: canManageDeviceAudit(req.user),
    });
    res.json(data);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถโหลดข้อมูลอุปกรณ์ได้' });
  }
});

// GET /api/ops/devices/settings
router.get('/devices/settings', requireRole('ADMIN'), async (req, res) => {
  try {
    const linePushEnabled = await deviceAudit.getDeviceAlertLinePushEnabled();
    res.json({ linePushEnabled });
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถโหลดตั้งค่าแจ้งเตือนอุปกรณ์ได้' });
  }
});

// PUT /api/ops/devices/settings
router.put('/devices/settings', requireRole('ADMIN'), async (req, res) => {
  try {
    const enabled = Boolean(req.body?.linePushEnabled);
    const adminUserId = Number(req.user?.actorSub || req.user?.sub);
    const result = await deviceAudit.setDeviceAlertLinePushEnabled(enabled, adminUserId, req.ip || null);
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถบันทึกตั้งค่าแจ้งเตือนอุปกรณ์ได้' });
  }
});

// POST /api/ops/devices/alerts/:alertId/resolve
router.post('/devices/alerts/:alertId/resolve', requireRole('ADMIN'), async (req, res) => {
  try {
    const adminUserId = Number(req.user?.actorSub || req.user?.sub);
    const result = await deviceAudit.resolveDeviceAlert(
      req.params.alertId,
      {
        status: req.body?.status,
        note: req.body?.note,
        markAllowedShared: Boolean(req.body?.markAllowedShared),
      },
      adminUserId,
      req.ip || null,
    );
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถอัปเดตสถานะการแจ้งเตือนได้' });
  }
});

// GET /api/ops/devices/:deviceId/detail
router.get('/devices/:deviceId/detail', requireRole('ADMIN', 'C_LEVEL'), async (req, res) => {
  try {
    const days = req.query.days !== undefined ? Number(req.query.days) : 30;
    const userId = req.query.userId !== undefined && req.query.userId !== '' ? Number(req.query.userId) : null;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : 200;
    const detail = await deviceAudit.getDeviceForensicDetail(req.params.deviceId, { days, userId, limit });
    res.json(detail);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถโหลดรายละเอียดอุปกรณ์ได้' });
  }
});

// PUT /api/ops/devices/:deviceId
router.put('/devices/:deviceId', requireRole('ADMIN'), async (req, res) => {
  try {
    const adminUserId = Number(req.user?.actorSub || req.user?.sub);
    const result = await deviceAudit.updateDeviceRegistry(
      req.params.deviceId,
      req.body || {},
      adminUserId,
      req.ip || null,
    );
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถบันทึกทะเบียนอุปกรณ์ได้' });
  }
});

// ── Unified Approval Center Badge Counts (GET /api/approvals/counts) ──
// Collapses 7 concurrent shell badge APIs into 1 SWR-cached parallel readerPool query.
const approvalsRouter = express.Router();
approvalsRouter.use(requireAuth);

const UNLOCK_REVIEW_ROLES = ['APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'];
const EDIT_APPROVAL_VIEW_ROLES = ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'APPROVER', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'];

async function computeApprovalCounts(user) {
  const managerPlus = isManagerOrAbove(user);
  const canReviewUnlocks = hasRoleAcrossPerspectives(user, ...UNLOCK_REVIEW_ROLES);
  const canApproveGiveaways = managerPlus;
  const canViewEditApprovals = hasRole(user, ...EDIT_APPROVAL_VIEW_ROLES);
  const canApprovePrices = managerPlus;
  const canApproveTrips = managerPlus;
  const canApproveNativeCredit = managerPlus
    && hasPermission(user, 'credit.approve-native')
    && featureEnabled('native-documents-v3');
  const canViewPendingRebatePricing = managerPlus
    && process.env.REBATE_POOL_103_ENABLED === 'true'
    && hasPermission(user, 'rebate.approve-over-limit')
    && canViewRebateAmounts(user);

  if (!canReviewUnlocks && !canApproveGiveaways && !canViewEditApprovals && !canApprovePrices && !canApproveTrips && !canApproveNativeCredit && !canViewPendingRebatePricing) {
    return {
      unlockRequests: 0,
      pendingGiveaways: 0,
      editRequests: 0,
      priceApprovals: 0,
      tripApprovals: 0,
      nativeCreditRequests: 0,
      rebateBookingPricing: 0,
      total: 0,
    };
  }

  let dataWindow;
  try {
    dataWindow = await readGlobalDataWindow();
  } catch {
    throw Object.assign(new Error('DATA_WINDOW_UNAVAILABLE'), { status: 503, code: 'DATA_WINDOW_UNAVAILABLE' });
  }

  const scope = await getVisibleScope(user);
  const actor = actorPerspective(user);
  const actorScope = actor === user ? scope : await getVisibleScope(actor);

  const countScalar = async (sqlText, inputs) => {
    try {
      const r = await readQuery(sqlText, inputs);
      return Number(r?.recordset?.[0]?.Cnt || 0);
    } catch {
      return 0;
    }
  };

  const loadUnlocks = () => {
    if (!canReviewUnlocks) return Promise.resolve(0);
    const conds = ["r.Status = 'PENDING'", 'r.RequestedAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'r.RequesterId', prefix: 'ur' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    if (actor !== user && !actorScope.all) {
      const f = scopeFilter(actorScope, { userCol: 'r.RequesterId', prefix: 'aur' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    return countScalar(`SELECT COUNT(*) AS Cnt FROM wf.UnlockRequest r WITH (NOLOCK) WHERE ${conds.join(' AND ')}`, inputs);
  };

  const loadGiveaways = () => {
    if (!canApproveGiveaways) return Promise.resolve(0);
    const sf = scopeFilter(scope, { userCol: 's.SalesUserId', prefix: 'gp' });
    return countScalar(`
      SELECT COUNT(*) AS Cnt
      FROM wf.SalesOrderLine l WITH (NOLOCK)
      INNER JOIN wf.SalesOrder s WITH (NOLOCK) ON s.Id = l.SoId
      WHERE l.IsGiveaway = 1
        AND ISNULL(l.GiveawayApprovalStatus, 'PENDING') = 'PENDING'
        AND s.Status = 'DRAFT'
        AND s.CreatedAt >= @globalStartUtc
        AND ${sf.sql}
    `, { ...sf.inputs, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } });
  };

  const loadEditRequests = () => {
    if (!canViewEditApprovals) return Promise.resolve(0);
    const conds = ["r.Status = 'PENDING'", 'r.RequestedAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    let joinSohd = '';
    if (!scope.all) {
      joinSohd = `
        LEFT JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = CASE
          WHEN r.SOID IS NOT NULL AND LTRIM(RTRIM(r.SOID)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(r.SOID))) BETWEEN 1 AND 9
          THEN CAST(LTRIM(RTRIM(r.SOID)) AS INT) END AND s.DocuType IN (103, 104)`;
      const f = scopeFilter(scope, { userCol: 'r.RequestedBy', empCol: 's.EmpID', prefix: 'er' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    return countScalar(`SELECT COUNT(*) AS Cnt FROM wf.EditRequest r WITH (NOLOCK) ${joinSohd} WHERE ${conds.join(' AND ')}`, inputs);
  };

  const loadPriceApprovals = () => {
    if (!canApprovePrices) return Promise.resolve(0);
    const conds = ["pa.Status = 'PENDING'", 'pa.CreatedAt >= @globalStartUtc', 'so.CreatedAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    for (const [current, suffix] of [[scope, 'eff'], [actorScope, 'act']]) {
      if (current.all) continue;
      const byReq = scopeFilter(current, { userCol: 'pa.RequestedBy', prefix: `pr_${suffix}` });
      const byBill = scopeFilter(current, { userCol: 'so.SalesUserId', prefix: `pb_${suffix}` });
      conds.push(`(${byReq.sql} OR ${byBill.sql})`);
      Object.assign(inputs, byReq.inputs, byBill.inputs);
    }
    return countScalar(`
      SELECT COUNT(*) AS Cnt
      FROM wf.PriceApproval pa WITH (NOLOCK)
      INNER JOIN wf.SalesOrder so WITH (NOLOCK) ON so.Id = pa.SoId
      WHERE ${conds.join(' AND ')}
    `, inputs);
  };

  const loadTripApprovals = () => {
    if (!canApproveTrips) return Promise.resolve(0);
    const conds = ["a.Status = 'PENDING'", 'a.CreatedAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    for (const [current, suffix] of [[scope, 'eff'], [actorScope, 'act']]) {
      if (current.all) continue;
      const byReq = scopeFilter(current, { userCol: 'a.RequestedBy', prefix: `tar_${suffix}` });
      const byCreator = scopeFilter(current, { userCol: 'st.CreatedBy', prefix: `tac_${suffix}` });
      const byMember = scopeFilter(current, { userCol: 'm.SalesUserId', prefix: `tam_${suffix}` });
      conds.push(`(${byReq.sql} OR ${byCreator.sql} OR EXISTS (SELECT 1 FROM wf.v_TripMember m WITH (NOLOCK) WHERE m.TripId = a.TripId AND ${byMember.sql}))`);
      conds.push(`NOT EXISTS (SELECT 1 FROM wf.v_TripMember m WITH (NOLOCK) WHERE m.TripId = a.TripId AND CASE WHEN ${byMember.sql} THEN 0 ELSE 1 END = 1)`);
      Object.assign(inputs, byReq.inputs, byCreator.inputs, byMember.inputs);
    }
    return countScalar(`
      SELECT COUNT(*) AS Cnt
      FROM wf.TripMultiCustomerApproval a WITH (NOLOCK)
      LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = a.TripId
      WHERE ${conds.join(' AND ')}
    `, inputs);
  };

  const loadNativeCreditRequests = () => {
    if (!canApproveNativeCredit) return Promise.resolve(0);
    const conds = [
      'r.DocuType = 104',
      "r.SourceKind = 'SO'",
      "r.Status = 'PENDING'",
      'r.ExpiresAtUtc > GETUTCDATE()',
      'h.DocuDate >= @globalStartDate',
    ];
    const inputs = { globalStartDate: { type: sql.Date, value: dataWindow.businessDate } };
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'nc' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    return countScalar(`
      SELECT COUNT(*) AS Cnt
      FROM wf.NativeDocumentRequest r WITH (NOLOCK)
      INNER JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = r.SourceId AND h.DocuType = 103
      LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
      WHERE ${conds.join(' AND ')}
    `, inputs);
  };

  const loadRebatePricing = async () => {
    if (!canViewPendingRebatePricing) return 0;
    try {
      const { defaultRebateQuery } = require('../services/rebate-sql');
      const { listPendingBookingPricing } = require('../services/rebate-booking-approval');
      const rows = await listPendingBookingPricing(defaultRebateQuery, {
        user,
        windowStartUtc: dataWindow.utcInstant,
      });
      return Array.isArray(rows) ? rows.length : 0;
    } catch {
      return 0;
    }
  };

  const [
    unlockRequests,
    pendingGiveaways,
    editRequests,
    priceApprovals,
    tripApprovals,
    nativeCreditRequests,
    rebateBookingPricing,
  ] = await Promise.all([
    loadUnlocks(),
    loadGiveaways(),
    loadEditRequests(),
    loadPriceApprovals(),
    loadTripApprovals(),
    loadNativeCreditRequests(),
    loadRebatePricing(),
  ]);

  const total = unlockRequests + pendingGiveaways + editRequests + priceApprovals + tripApprovals + nativeCreditRequests + rebateBookingPricing;
  return {
    unlockRequests,
    pendingGiveaways,
    editRequests,
    priceApprovals,
    tripApprovals,
    nativeCreditRequests,
    rebateBookingPricing,
    total,
  };
}

approvalsRouter.get('/counts', async (req, res) => {
  try {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes('--test');
    const useCache = !isTest || process.env.WF_ENABLE_APPROVAL_CACHE_IN_TEST === 'true';
    if (!useCache) {
      return res.json(await computeApprovalCounts(req.user));
    }
    const target = typeof db.getTarget === 'function' ? db.getTarget() : '';
    const dbName = typeof db.getDbName === 'function' ? (db.getDbName() || '') : '';
    const scope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    const managerPlus = isManagerOrAbove(req.user);
    const roleMask = [
      hasRoleAcrossPerspectives(req.user, ...UNLOCK_REVIEW_ROLES) ? 1 : 0,
      managerPlus ? 1 : 0,
      hasRole(req.user, ...EDIT_APPROVAL_VIEW_ROLES) ? 1 : 0,
      managerPlus && hasPermission(req.user, 'credit.approve-native') && featureEnabled('native-documents-v3') ? 1 : 0,
      managerPlus && process.env.REBATE_POOL_103_ENABLED === 'true' && hasPermission(req.user, 'rebate.approve-over-limit') && canViewRebateAmounts(req.user) ? 1 : 0,
    ].join('');
    const key = `approvals:counts:${scopedReadKey(target, dbName, scope)}:${scopedReadKey(target, dbName, actorScope)}:${roleMask}`;
    const result = await approvalCountsCache.get(key, () => computeApprovalCounts(req.user), {
      ttl: 10000,
      staleMs: 20000,
      force: req.query.refresh === '1',
    });
    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code, message: e.message || 'ไม่สามารถโหลดจำนวนรายการรออนุมัติได้' });
  }
});

module.exports = router;
module.exports.approvalsRouter = approvalsRouter;
module.exports.invalidateApprovalCountsCache = invalidateApprovalCountsCache;
