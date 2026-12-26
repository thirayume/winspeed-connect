/** Express API. Native dbo writes are limited to implemented, authorized workflows; weighing tables remain read-only. */
require('dotenv').config({ path: require('path').resolve(__dirname, '.env') });
// Snapshot active connection profiles before any worker or pool starts. Drafts are never live.
require('./services/database-connection-store').activeProfiles(process.env);
const express = require('express');
const cors    = require('cors');
const helmet  = require('helmet');
const rateLimit = require('express-rate-limit');
const http = require('http');

// ── Global error guards — exit so Docker can restart cleanly ─
function fatal(kind, info) {
  console.error(`[FATAL] ${kind}:`, info);
  try { require('./services/observability').alert(`💥 ${kind}: ${info?.message || info}`, 'fatal', 'error'); } catch { /* ignore */ }
  setTimeout(() => process.exit(1), 600);  // ให้ alert มีเวลายิงก่อน restart
}
process.on('uncaughtException',  (err)    => fatal('uncaughtException', err));
process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));

const app = express();
const proxyHops = require('./services/trust-proxy').trustProxyHops(process.env.TRUST_PROXY);
if (proxyHops) app.set('trust proxy', proxyHops);
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
const { initSocket } = require('./services/socket');
const { startPolling } = require('./services/polling');

const backgroundWorkersDisabled = String(process.env.DISABLE_BACKGROUND_WORKERS || '')
  .toLowerCase() === 'true';

// Initialize Socket.IO
initSocket(server);

if (backgroundWorkersDisabled) {
  // Test/UAT clones must not process copied outbox rows or run production-like
  // synchronisation jobs. Interactive API requests still work against the
  // isolated test databases.
  console.log('[workers] background polling, outbox and TruckScale sync are disabled');
} else {
  // Start Database Polling
  startPolling();

  // FR-029 — start integration outbox worker
  require('./services/outbox').startWorker();

}
// reads the scale, WinSpeed and this database only, so it also runs on UAT
require('./services/scale-ship-sync').start();
// Opt-in only; independently disabled by DISABLE_BACKGROUND_WORKERS.
require('./services/rebate-evidence-discovery-worker').createWorker().start();
// Owner, 22 Nov 2026: Rebate ticket lines become final at their 116, or go back when the 103 is cancelled in WinSpeed.
require('./services/rebate-ticket-settlement-worker').createWorker().start();
// Authoritative WGHD-backed coupon reservation auto-settlement + stale draft/cancelled-103 cleanup.
const couponSettlementWorker = require('./services/coupon-settlement-worker').createCouponSettlementWorker();
couponSettlementWorker.start();
// Auto-promote drifted Sale-App DRAFT bills already weighed/processed in WinSpeed (wf.* only, zero dbo.* writes).
const draftAutoPromoteWorker = require('./services/draft-auto-promote-worker').createDraftAutoPromoteWorker();
draftAutoPromoteWorker.start();
// Reconciled Hybrid WinSpeed IC (703/704) giveaway sync (wf.* only, zero dbo.* writes).
const giveawayIcSyncWorker = require('./services/giveaway-ic-sync-worker').createGiveawayIcSyncWorker();
giveawayIcSyncWorker.start();
// Strict Incident Auto-Verify + Weekly (>30) Threshold Alert (wf.* only, zero dbo.* writes).
const incidentMonitorWorker = require('./services/incident-monitor-worker').createIncidentMonitorWorker();
incidentMonitorWorker.start();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    try { couponSettlementWorker.stop(); } catch { /* ignore */ }
    try { draftAutoPromoteWorker.stop(); } catch { /* ignore */ }
    try { giveawayIcSyncWorker.stop(); } catch { /* ignore */ }
    try { incidentMonitorWorker.stop(); } catch { /* ignore */ }
  });
}

// CORS — supports comma-separated origins; fails closed (no wildcard) in production
// Set CORS_ORIGIN in env, e.g.: https://app.example.com,http://localhost:5173
const {
  getAllowedOrigins,
  gatewaySecretMiddleware,
  internalApiBrowserGuard,
} = require('./middleware/internal-api-guard');
const { requireAuth } = require('./middleware/auth');
const isProdEnv = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
const allowedOrigins = getAllowedOrigins();
const isWildcard = !isProdEnv && (allowedOrigins.length === 0 || allowedOrigins.includes('*'));

const corsOptions = {
  origin: isWildcard ? true : allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-DB-Target', 'X-Org-Branch', 'X-Device-Id', 'X-Device-Meta'],
  credentials: true,
  optionsSuccessStatus: 200, // some legacy browsers choke on 204
};
app.use(cors(corsOptions));

// ── Security headers (P1) ─────────────────────────────────────
// API ล้วน ไม่ serve HTML → ปิด CSP/COEP ที่ไม่จำเป็น เพื่อไม่บล็อก cross-origin frontend
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Gateway hop secret (single-host & split-host isolation)
app.use(gatewaySecretMiddleware);

// LINE webhook ต้องใช้ raw body (verify signature) — ต้องมาก่อน express.json
app.use('/api/line/webhook', express.raw({ type: '*/*' }));
app.use(express.json({ limit: '2mb' }));

// Browser-only origin, Sec-Fetch-Site & Double-Submit CSRF guard for internal /api/*
app.use(internalApiBrowserGuard);

// Uploaded files (incl. staff signatures) require authenticated session
app.use('/uploads', requireAuth, express.static(require('path').join(__dirname, 'uploads')));

// ── Observability (FR-030) — นับ request/error + telemetry ─────
const obs = require('./services/observability');
app.use(obs.requestTimer);

// ── Rate limiting (P1) ────────────────────────────────────────
const loginRateLimitMax = Math.max(5, Number(process.env.LOGIN_RATE_LIMIT_MAX || 30));
app.use('/api/auth/login', rateLimit({
  windowMs: 15 * 60 * 1000, max: loginRateLimitMax,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'พยายามเข้าสู่ระบบบ่อยเกินไป กรุณารอสักครู่' },
}));
app.use('/api/auth/line/link', rateLimit({
  windowMs: 15 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'พยายามผูก LINE บ่อยเกินไป กรุณารอสักครู่' },
}));

// ── DB target switch (per-request) ────────────────────────────
// frontend (ADMIN) ส่ง header X-DB-Target: local|remote|remote_b → เลือก pool
const { runWithTarget, getTarget, getDbName, DEFAULT_TARGET } = require('./db');
const { requestTarget } = require('./db-target-policy');
const activeDb = require('./services/active-database');
app.use((req, res, next) => {
  let target;
  try {
    target = requestTarget(req.headers['x-db-target'], DEFAULT_TARGET, process.env.NODE_ENV === 'production');
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  // onprem starts each request on the admin-set system default database; requireAuth may then
  // switch it to the signed-in user's chosen database. Other targets keep their single database.
  if (target !== 'onprem') return runWithTarget(target, next);
  // Authentication, user administration, and external API key lookups always belong
  // to the identity database, even when the system's business database has been switched.
  if (/^\/api\/(?:auth|admin-management|admin\/api-keys|v1\/external)(?:\/|$)/.test(req.path)) {
    const primary = activeDb.primaryDatabase();
    if (!primary) return res.status(503).json({ code: 'PRIMARY_DATABASE_REQUIRED', message: 'ไม่สามารถตรวจสอบฐานข้อมูลผู้ใช้งานได้' });
    return runWithTarget(target, next, primary);
  }
  activeDb.systemActiveDatabase()
    .then(db => runWithTarget(target, next, db))
    .catch(() => runWithTarget(target, next, activeDb.primaryDatabase()));
});
app.get('/api/dbinfo', requireAuth, (req, res) => res.json({ target: getTarget(), default: DEFAULT_TARGET, database: getDbName() || activeDb.primaryDatabase() }));
const deviceAudit = require('./services/device-audit');
deviceAudit.startFlushWorker();
app.use(deviceAudit.deviceContextMiddleware);
app.use(require('./middleware/apiAudit')());
const APPROVAL_MUTATION_PREFIXES = [
  '/api/so',
  '/api/edit-requests',
  '/api/price-approvals',
  '/api/trips',
  '/api/giveaway',
  '/api/unlock',
  '/api/credit',
  '/api/native-documents',
  '/api/rebate',
];
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const p = req.path || '';
    if (APPROVAL_MUTATION_PREFIXES.some(prefix => p === prefix || p.startsWith(`${prefix}/`))) {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          try {
            const ops = require('./routes/ops');
            if (typeof ops.invalidateApprovalCountsCache === 'function') ops.invalidateApprovalCountsCache();
          } catch { /* ignore */ }
        }
      });
    }
  }
  next();
});

// ── Global Param Validator ────────────────────────────────────
app.use((req, res, next) => {
  const hasInvalidPath = req.path.includes('/undefined') || req.path.includes('/NaN') || req.path.includes('/null');
  const hasInvalidQuery = Object.values(req.query).some(v => v === 'undefined' || v === 'null' || v === 'NaN');
  
  if (hasInvalidPath || hasInvalidQuery) {
    console.warn(`[Blocked] Invalid parameters: ${req.method} ${req.originalUrl}`);
    return res.status(400).json({ message: 'Invalid URL parameter or query (undefined/NaN/null)' });
  }
  next();
});

// ── Routes ────────────────────────────────────────────────────
app.use('/api/auth',   require('./routes/auth'));
app.use('/api/database-connections', require('./routes/database-connections'));
app.use('/api/admin-management', require('./routes/admin-management'));
app.use('/api/menu-switches', require('./routes/menu-switches'));
app.use('/api/master/native-approvers', require('./routes/native-approvers'));
app.use('/api/master', require('./routes/master'));
  app.use('/api/readiness-signoff', require('./routes/readiness-signoff'));
app.use('/api/so',          require('./routes/so'));
app.use('/api/rebate',      require('./routes/rebate'));
app.use('/api/rebate-pool', require('./routes/rebate-pool'));
app.use('/api/giveaway',    require('./routes/giveaway'));
app.use('/api/quotation', require('./routes/quotation'));
app.use('/api/trips',     require('./routes/trips'));
app.use('/api/edit-requests', require('./routes/edit-requests'));
app.use('/api/budget',    require('./routes/budget'));
app.use('/api/papertrail', require('./routes/papertrail'));
app.use('/api/native-print', require('./routes/native-print'));
app.use('/api/native-documents', require('./routes/native-documents'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/admin/reports', require('./routes/admin-reports'));
app.use('/api/admin/api-keys', require('./routes/admin-api-keys'));
app.use('/api/admin', require('./routes/admin-reports'));
app.use('/api/v1/external', require('./routes/external-v1'));
// เอกสารชั่งเข้า/ชั่งออก อ่านจาก WINSpeed (WGHD/WGDT) — แหล่งเดียวตั้งแต่ 04/09/2569
app.use('/api/weighing', require('./routes/weighing'));
app.use('/api/recon', require('./routes/recon'));
const opsRoutes = require('./routes/ops');
app.use('/api/ops', opsRoutes);
app.use('/api/approvals', opsRoutes.approvalsRouter);
app.use('/api/policy', require('./routes/policy'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/pricebook', require('./routes/pricebook'));
app.use('/api/costbook', require('./routes/costbook'));
app.use('/api/credit', require('./routes/credit'));
app.use('/api/stock', require('./routes/stock'));
app.use('/api/incidents', require('./routes/incidents'));
app.use('/api/coupons', require('./routes/coupons'));
app.use('/api/pdpa', require('./routes/pdpa'));
app.use('/api/line', require('./routes/line').router);

// ── Health check ──────────────────────────────────────────────
// คืน 200 เสมอถ้า backend ยังตอบได้ (docker healthcheck) · แนบสถานะ DB เพื่อ monitor
app.get('/api/health', async (req, res) => {
  const st = obs.getStatus();
  const out = {
    ok: true, ts: new Date().toISOString(),
    version: st.version, env: st.env, uptimeSec: st.uptimeSec,
    requests: st.requests, errors: st.errors, lastErrorAt: st.lastErrorAt,
    db: { sqlserver: 'unknown' },
  };
  try {
    const { query } = require('./db');
    await query('SELECT 1 AS ok');
    out.db.sqlserver = 'up';
  } catch { out.db.sqlserver = 'down'; }
  // แหล่งข้อมูลการชั่งมีแหล่งเดียวแล้ว — dbo.WGHD ใน WINSpeed
  // MySQL ถูกลบออกถาวรเมื่อ 04/09/2569 จึงไม่มีคีย์ mysql ใน health อีกต่อไป
  out.db.weighing = out.db.sqlserver === 'up' ? 'winspeed:WGHD' : 'unknown';
  res.json(out);
});

// ── Migrate / setup wf schema (DEV only) ─────────────────────
// POST /api/admin/migrate  — รัน DDL สร้าง schema wf
// ⚠ ต้อง wf_owner password ถูกต้อง และต้องยืนยันจากผู้ดูแลระบบก่อนเสมอ
app.post('/api/admin/migrate', async (req, res) => {
  if (process.env.NODE_ENV === 'production')
    return res.status(403).json({ message: 'Disabled in production — run migration manually' });
  const { secret } = req.body;
  if (secret !== process.env.MIGRATE_SECRET)
    return res.status(403).json({ message: 'migrate secret ไม่ถูกต้อง' });
  try {
    const fs = require('fs');
    const path = require('path');
    const { ownerPool } = require('./db');
    const ddl = fs.readFileSync(path.join(__dirname, 'migrations', '001_wf_schema.sql'), 'utf8');
    // split by GO statements
    const batches = ddl.split(/^\s*GO\s*$/im).filter(b => b.trim());
    for (const batch of batches) {
      await ownerPool.request().query(batch);
    }
    res.json({ ok: true, batches: batches.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: e.message });
  }
});

// ── Global error handler ──────────────────────────────────────
app.use((err, req, res, _next) => {
  console.error(err);
  const status = err.status || 500;
  obs.recordError({
    level: 'ERROR', source: 'express', message: err.message || 'Internal server error',
    detail: err.stack, method: req.method, path: req.originalUrl, status, userId: req.user?.sub,
  });
  res.locals.__obsLogged = true;   // กัน requestTimer บันทึกซ้ำ
  res.status(status).json({ message: err.message || 'Internal server error' });
});

// Keepalive timer — prevents event loop from draining if all async work resolves
const _keepalive = setInterval(() => {}, 30000);
_keepalive.unref(); // don't block graceful shutdown

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 WS-Sale-App API listening on :${PORT}`);
  obs.releaseSignal();
  require('./services/employee-auto-sync').startEmployeeAutoSyncWorker();
});
