/**
 * papertrail.js — Paper Trail v2
 *  - Kanban board (SO 4 สถานะ) — อ่านจาก wf.v_AllSalesOrders
 *  - เอกสาร 4 สี + QR (FR-004): print สร้าง wf.PaperCopy ต่อสี + QR nonce
 *  - Scan tracking (FR-012/013): /scan เลื่อนสถานะกระดาษ + log wf.PaperScan + alert ใบหาย
 * ⚠ เขียนเฉพาะ wf — SO status เปลี่ยนผ่าน so.js เท่านั้น
 */
const router = require('express').Router();
const crypto = require('crypto');
const db = require('../db');
const { sql, wfQuery, wfTransaction } = db;
const isStubbedDb = () =>
  typeof db.wfQuery !== 'function' ||
  !String(db.wfQuery).includes('ownerPool') ||
  typeof db.pools !== 'function' ||
  String(db.pools).includes('route-harness');
const readQuery = (...args) => (!isStubbedDb() && typeof db.wfReadQuery === 'function' ? db.wfReadQuery(...args) : db.wfQuery(...args));
const { requireAuth, requireRole } = require('../middleware/auth');
const { getVisibleScope, scopeFilter, inScope } = require('../services/visible-scope');
const { legacyCutoffInput, legacyCutoffSql } = require('../services/legacy-cutoff');
const { readGlobalDataWindow } = require('../services/global-data-window-store');
const { nativeDedupSql } = require('../services/native-status');
const { broadcast } = require('../services/socket');
const { createReadCache } = require('../services/read-cache');
const boardCache = createReadCache(64);
const BOARD_TTL_MS = 15000;
const BOARD_STALE_MS = 30000;
function invalidateBoardCache() {
  boardCache.clear();
}
const { approvalIdentity, bothHaveRole } = require('../services/approval-identity');
const { businessIds, actorPerspective } = require('../services/business-identity');
const { hasColumn } = require('../services/request-context');
const { getSettingValue } = require('../services/policy-contract');

async function isPaperCopyQrTrackingEnabled() {
  try {
    const val = await getSettingValue('PAPER_COPY_QR_TRACKING_ENABLED', { maxAgeMs: 5000 });
    return val === true || String(val || '').trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

router.use(requireAuth);

// Roles that handle the paper set (the Paper Trail menu). SALES prints its own bills from the trip window.
const PAPER_ROLES = ['COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'];

async function paperScopes(user) {
  const actor = actorPerspective(user);
  const effectiveScope = await getVisibleScope(user);
  const actorScope = actor === user ? effectiveScope : await getVisibleScope(actor);
  return { effectiveScope, actorScope };
}

function paperScopeFilter(scopes, columns, prefix) {
  const effective = scopeFilter(scopes.effectiveScope, { ...columns, prefix: `${prefix}Effective` });
  const actor = scopeFilter(scopes.actorScope, { ...columns, prefix: `${prefix}Actor` });
  return { sql: `(${effective.sql}) AND (${actor.sql})`, inputs: { ...effective.inputs, ...actor.inputs } };
}

function paperAuditNote(message, user) {
  const effective = Number(user.sub ?? user.id);
  const actor = Number(user.actorSub ?? user.actorId ?? effective);
  if (![effective, actor].every(id => Number.isSafeInteger(id) && id > 0))
    throw Object.assign(new Error('IDENTITY_BINDING_INVALID'), { status: 409 });
  return `${message}; primaryActor=${actor}; primaryEffective=${effective}`;
}

// R12 O-4 (UAT batch 5, SHP-04): the paper set of a bill is visible only inside the user's own + team scope
async function paperInScope(user, soId) {
  const scopes = await paperScopes(user);
  const dataWindow = await readGlobalDataWindow();
  const candidates = (await wfQuery(`
    SELECT TOP 2 so.SalesUserId, CAST(h.EmpID AS VARCHAR(20)) AS EmpID,
      CASE WHEN (NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NULL AND so.CreatedAt >= @globalStartUtc)
        OR (NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NOT NULL AND h.DocuDate >= @globalStartDate)
        THEN 1 ELSE 0 END AS InWindow
    FROM wf.v_AllSalesOrders so
    LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON CAST(h.SOID AS VARCHAR(50)) = CAST(so.Id AS VARCHAR(50))
      AND NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NOT NULL AND h.DocuNo=so.ImportedDocuNo
    WHERE so.Id = @id`, {
    id: { type: sql.VarChar(50), value: String(soId) },
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
    globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
  })).recordset || [];
  // wf draft IDs and WinSpeed SOIDs are independent; never resolve an
  // untyped collision by picking whichever row happens to come first.
  if (candidates.length !== 1 || Number(candidates[0].InWindow) !== 1) return false;
  const row = candidates[0];
  const owner = { userId: row.SalesUserId, empId: row.EmpID };
  return inScope(scopes.effectiveScope, owner) && inScope(scopes.actorScope, owner);
}
async function requirePaperInScope(req, res, next) {
  try {
    if (!(await paperInScope(req.user, req.params.soId))) return res.status(404).json({ message: 'ไม่พบ SO' });
    next();
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
}

const {
  wghdStatusBySoSql,
  enrichNativeOrdersWithBookingPlateAndWghd,
  reconcileStatusWithWghd,
} = require('../services/native-plate-and-wghd');
const STAGES = ['DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED'];

function reconcilePaperBoardStatus(card) {
  const baseStatus = card?.status === 'PENDING_APPROVAL' ? 'CONFIRMED' : card?.status;
  return reconcileStatusWithWghd(baseStatus, card?.docStage, card?.wghd);
}

function parsePaperTimestampCandidate(raw, { isBangkokWall = false, dateOnlyHint = false, inferMidnightDateOnly = false } = {}) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const ms = Date.parse(`${s}T00:00:00+07:00`);
      return Number.isFinite(ms) ? { ms, value: s, hasTime: false, bkkDay: s } : null;
    }
    if (isBangkokWall) {
      const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
      if (m) {
        const hhmm = m[2].length === 5 ? `${m[2]}:00` : m[2];
        const ms = Date.parse(`${m[1]}T${hhmm}+07:00`);
        if (!Number.isFinite(ms)) return null;
        const hasTime = !/^00:00(?::00)?$/.test(m[2]);
        return {
          ms,
          value: hasTime ? new Date(ms).toISOString() : m[1],
          hasTime,
          bkkDay: m[1],
        };
      }
    }
    const isoMidnight = s.match(/^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})?$/);
    if (isoMidnight && (dateOnlyHint || inferMidnightDateOnly)) {
      const ms = Date.parse(`${isoMidnight[1]}T00:00:00+07:00`);
      return Number.isFinite(ms) ? { ms, value: isoMidnight[1], hasTime: false, bkkDay: isoMidnight[1] } : null;
    }
  }
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(d.getTime())) return null;
  const isUtcMidnight =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0;
  if (dateOnlyHint || (inferMidnightDateOnly && isUtcMidnight)) {
    const ymd = d.toISOString().slice(0, 10);
    const ms = Date.parse(`${ymd}T00:00:00+07:00`);
    return Number.isFinite(ms) ? { ms, value: ymd, hasTime: false, bkkDay: ymd } : null;
  }
  const bkkDay = new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
  return { ms: d.getTime(), value: d.toISOString(), hasTime: true, bkkDay };
}

function resolveStatusUpdatedAt(card) {
  const candidates = [
    parsePaperTimestampCandidate(card?.updatedAt),
    parsePaperTimestampCandidate(card?.tripUpdatedAt),
    parsePaperTimestampCandidate(card?.holdRequestedAt),
    parsePaperTimestampCandidate(card?.verifiedAt),
    parsePaperTimestampCandidate(card?.wghdLastAt, { isBangkokWall: true }),
    parsePaperTimestampCandidate(card?.wsAuditAt, { isBangkokWall: true }),
    parsePaperTimestampCandidate(card?.createdAt, { inferMidnightDateOnly: true }),
    parsePaperTimestampCandidate(card?.docuDate, { dateOnlyHint: true }),
  ].filter(Boolean);
  if (candidates.length === 0) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    if (cur.bkkDay === best.bkkDay) {
      if (cur.hasTime && !best.hasTime) {
        best = cur;
      } else if (cur.hasTime === best.hasTime && cur.ms > best.ms) {
        best = cur;
      }
    } else if (cur.bkkDay > best.bkkDay) {
      best = cur;
    }
  }
  return best.value;
}

// ใบจ่ายของ (ISSUE) 4 สี ตามเอกสารจริง
const ISSUE_COPIES = [
  { color: 'WHITE',  label: 'ต้นฉบับ (บัญชี)' },
  { color: 'BLUE',   label: 'สำเนา (เก็บ)' },
  { color: 'PINK',   label: 'ลูกค้า' },
  { color: 'GREEN',  label: 'รปภ. (ประตู)' },
];

// ── GET /api/papertrail/board ──────────────────────────────────
router.get('/board', async (req, res) => {
  try {
    const rawPickupFrom = req.query?.pickupFrom ? String(req.query.pickupFrom).trim() : '';
    const rawPickupTo = req.query?.pickupTo ? String(req.query.pickupTo).trim() : '';
    const rawDocDateFrom = req.query?.docDateFrom ? String(req.query.docDateFrom).trim() : '';
    if (rawPickupFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawPickupFrom)) {
      return res.status(400).json({ message: 'pickupFrom ต้องเป็น YYYY-MM-DD' });
    }
    if (rawPickupTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawPickupTo)) {
      return res.status(400).json({ message: 'pickupTo ต้องเป็น YYYY-MM-DD' });
    }
    if (rawDocDateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawDocDateFrom)) {
      return res.status(400).json({ message: 'docDateFrom ต้องเป็น YYYY-MM-DD' });
    }
    // R12 O-4: SALES/MANAGER see their own + team bills; operational roles and ADMIN/C_LEVEL/ACCOUNTING see all
    const sf = paperScopeFilter(await paperScopes(req.user), { userCol: 'SalesUserId', empCol: 'OwnerEmpId' }, 'pt');
    const dataWindow = await readGlobalDataWindow();
    // 20 Nov 2026 load test + Perf Tuning 321: share identical board reads with SWR (15s TTL + 30s stale).
    const boardKey = JSON.stringify([db.getTarget(), db.getDbName(), sf.sql, sf.inputs, dataWindow.businessDate, rawPickupFrom, rawPickupTo, rawDocDateFrom]);
    const payload = await boardCache.get(boardKey, async () => {
    const pickupFilterSql = [
      rawPickupFrom ? 'st_f.PickupDueDate >= @pickupFrom' : '',
      rawPickupTo ? 'st_f.PickupDueDate <= @pickupTo' : '',
    ].filter(Boolean).join(' AND ');
    const hasReservedSoid = await hasColumn(readQuery, 'wf.SalesOrder', 'ReservedSOID');
    const reservedFilterSql = hasReservedSoid ? ' AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)' : '';
    const hasEditReqType = await hasColumn(readQuery, 'wf.EditRequest', 'RequestType');
    const hasTripUpdatedAt = await hasColumn(readQuery, 'wf.SalesTrip', 'UpdatedAt');
    const editReqTypeCol = hasEditReqType ? "ISNULL(er.RequestType, 'EDIT')" : "'EDIT'";
    const r = await readQuery(`
      SET NOCOUNT ON;
      IF OBJECT_ID('tempdb..#ActiveSO') IS NOT NULL DROP TABLE #ActiveSO;
      IF OBJECT_ID('tempdb..#WS') IS NOT NULL DROP TABLE #WS;

      SELECT ws_src.SPID, ws_src.IsOut, ws_src.IsIn
      INTO #WS
      FROM ${wghdStatusBySoSql('@globalStartDate')} ws_src;
      CREATE CLUSTERED INDEX IX_tmp_WS ON #WS (SPID);

      WITH Orders AS (
        SELECT
          CAST(so.Id AS VARCHAR(50)) AS Id,
          so.WfRef,
          CAST(so.CustId AS VARCHAR(20)) AS CustId,
          so.CustName,
          so.Status,
          so.TruckPlate,
          so.ControlTicketNo,
          so.ImportedDocuNo,
          so.CreatedAt,CAST(NULL AS DATETIME) AS DocuDate,
          ISNULL(so.UpdatedAt, so.CreatedAt) AS UpdatedAt,
          so.DeliveryDate,
          so.SalesUserId,
          CAST('DRAFT' AS VARCHAR(20)) AS SourceType,
          CAST(NULL AS INT) AS DocuType,
          so.TripId,
          so.SoPrefix,
          so.NoTruckRequired,
          CAST(NULL AS VARCHAR(20)) AS OwnerEmpId,
          CAST(ISNULL(so.PSling, 0) AS BIT) AS PSling,
          CAST(NULL AS INT) AS NativeSoid,
          CAST(NULL AS INT) AS CustIdInt,
          CAST(NULL AS INT) AS BrchId,
          CAST(NULL AS VARCHAR(50)) AS RefNo
        FROM wf.SalesOrder so WITH (NOLOCK)
        WHERE so.Status IN ('DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED')
          AND so.CreatedAt >= @globalStartUtc

        UNION ALL

        SELECT
          CAST(w.SOID AS VARCHAR(50)) AS Id,
          ISNULL(w.WfRef, w.DocuNo) AS WfRef,
          w.CustId,
          w.CustName,
          w.Status,
          w.TruckPlate,
          w.ControlTicketNo,
          w.ImportedDocuNo,
          w.CreatedAt,w.DocuDate,
          w.UpdatedAt,
          w.DeliveryDate,
          w.SalesUserId,
          CAST('WINSPEED' AS VARCHAR(20)) AS SourceType,
          w.DocuType,
          w.TripId,
          w.SoPrefix,
          w.NoTruckRequired,
          w.OwnerEmpId,
          w.PSling,
          w.SOID AS NativeSoid,
          w.CustIdInt,
          w.BrchId,
          w.RefNo
        FROM (
          SELECT
            hd.SOID,
            hd.DocuNo,
            ext.WfRef,
            CAST(hd.CustID AS VARCHAR(20)) AS CustId,
            hd.CustID AS CustIdInt,
            hd.BrchID AS BrchId,
            hd.RefNo,
            hd.CustName,
            hd.TransRegistration AS TruckPlate,
            ext.ControlTicketNo,
            hd.DocuNo AS ImportedDocuNo,
            ISNULL(ext.CreatedAt, hd.DocuDate) AS CreatedAt,hd.DocuDate,
            ext.UpdatedAt,
            ext.DeliveryDate,
            ext.SalesUserId,
            ext.TripId,
            ext.SoPrefix,
            ext.NoTruckRequired,
            CAST(hd.EmpID AS VARCHAR(20)) AS OwnerEmpId,
            CAST(ISNULL(ext.PSling, 0) AS BIT) AS PSling,
            CASE
              WHEN hd.DocuStatus = 'C' THEN 'CANCELLED'
              WHEN ext.WeighOutWeight IS NOT NULL OR hd.clearflag = 'Y' OR ISNULL(ws.IsOut, 0) = 1 THEN 'SHIPPED'
              WHEN ext.IsLoaded = 1 OR ISNULL(ws.IsIn, 0) = 1 THEN 'LOADED'
              WHEN hd.PkgStatus = 'Y' OR hd.DocuType = 104 THEN 'PICKING'
              WHEN ext.IsUnlocked = 1 THEN 'DRAFT'
              ELSE 'CONFIRMED'
            END AS Status,
            hd.DocuType,
            -- a booking gives way to its own 104 (linked by RefNo), never to a 104 that only shares the number
            ROW_NUMBER() OVER(PARTITION BY hd.DocuNo, hd.DocuType ORDER BY hd.SOID DESC) AS DedupRN
          FROM dbo.SOHD hd WITH (NOLOCK)
          LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
            ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
          LEFT JOIN #WS ws ON ws.SPID = hd.SOID
          WHERE hd.DocuType IN (103, 104) AND hd.DocuDate >= @globalStartDate${rawDocDateFrom ? ' AND hd.DocuDate >= @docDateFrom' : ''} AND ${legacyCutoffSql('hd')} AND ${nativeDedupSql('hd', {boundedByStartDate:true})} AND ISNULL(ext.IsDeleted, 0) = 0 AND NOT (hd.DocuType = 103 AND ISNULL(hd.DocuStatus, '') = 'C')${reservedFilterSql}
        ) w
        WHERE w.DedupRN = 1
          AND (w.Status IN ('DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'LOADED')
               OR (w.Status IN ('SHIPPED', 'IMPORTED') AND w.CreatedAt >= DATEADD(day, -7, GETDATE())))
      ),
      RankedSO AS (
        SELECT Orders.*, ROW_NUMBER() OVER(PARTITION BY Orders.Status ORDER BY Orders.CreatedAt DESC, Orders.Id DESC) as RN
        FROM Orders
        ${pickupFilterSql ? 'LEFT JOIN wf.SalesTrip st_f WITH (NOLOCK) ON st_f.TripId = Orders.TripId' : ''}
        WHERE ${sf.sql}${pickupFilterSql ? ` AND ${pickupFilterSql}` : ''}
      )
      SELECT r.*,
             CASE WHEN r.Id NOT LIKE '%[^0-9]%' AND LEN(r.Id) BETWEEN 1 AND 9 THEN CAST(r.Id AS INT) ELSE NULL END AS SoIdInt,
             CASE
               WHEN r.SourceType <> 'WINSPEED' THEN NULL
               WHEN r.DocuType = 103 THEN r.NativeSoid
               ELSE COALESCE(
                 (SELECT TOP 1 d.RefSOID FROM dbo.SODT d WITH (NOLOCK) WHERE d.SOID = r.NativeSoid AND d.RefSOID IS NOT NULL),
                 (SELECT TOP 1 b.SOID FROM dbo.SOHD b WITH (NOLOCK)
                   WHERE b.DocuType = 103 AND b.CustID = r.CustIdInt AND b.BrchID = r.BrchId
                     AND ISNULL(b.DocuStatus, '') <> 'C'
                     AND COALESCE(NULLIF(RTRIM(b.AppvDocuNo), ''), RTRIM(b.DocuNo)) = RTRIM(r.RefNo)
                   ORDER BY b.SOID DESC)
               )
             END AS BookingSoid
      INTO #ActiveSO
      FROM RankedSO r
      WHERE r.RN <= 100
      -- 18 Nov 2026: plan for the actual dates and scope; 21 Dec 2026: materialize #WS + #ActiveSO once
      OPTION (RECOMPILE);

      WITH PaperCopyAgg AS (
        SELECT pc.SoId,
               COUNT(*) AS CopyCnt,
               SUM(CASE WHEN pc.Status = 'LOST' THEN 1 ELSE 0 END) AS LostCnt
        FROM wf.PaperCopy pc WITH (NOLOCK)
        WHERE pc.SoId IN (SELECT Id FROM #ActiveSO)
        GROUP BY pc.SoId
      ),
      CouponMatches AS (
        SELECT a.Id AS ActiveId, cr.Id AS ResId, cr.CouponNo, cr.BeneficiaryCustId, cr.OwnerCustId
        FROM #ActiveSO a
        JOIN wf.CouponReservation cr WITH (NOLOCK) ON CAST(cr.CarrierSoId AS VARCHAR(50)) = a.Id
        UNION ALL
        SELECT a.Id AS ActiveId, cr.Id AS ResId, cr.CouponNo, cr.BeneficiaryCustId, cr.OwnerCustId
        FROM #ActiveSO a
        JOIN wf.CouponReservation cr WITH (NOLOCK) ON a.WfRef IS NOT NULL AND cr.CarrierDocuNo = a.WfRef
        UNION ALL
        SELECT a.Id AS ActiveId, cr.Id AS ResId, cr.CouponNo, cr.BeneficiaryCustId, cr.OwnerCustId
        FROM #ActiveSO a
        JOIN wf.CouponReservation cr WITH (NOLOCK) ON a.ImportedDocuNo IS NOT NULL AND cr.CarrierDocuNo = a.ImportedDocuNo
      ),
      CouponRanked AS (
        SELECT cm.ActiveId, cm.ResId, cm.CouponNo, cm.BeneficiaryCustId, cm.OwnerCustId,
               ROW_NUMBER() OVER (PARTITION BY cm.ActiveId ORDER BY cm.ResId ASC) AS crn
        FROM CouponMatches cm
      ),
      CouponAgg AS (
        SELECT cr.ActiveId,
               cr.CouponNo,
               b.BeneficiaryCustName,
               ISNULL(ownc.CustCode, cr.OwnerCustId) AS OwnerCustCode
        FROM CouponRanked cr
        LEFT JOIN wf.CouponBeneficiary b WITH (NOLOCK) ON b.BeneficiaryCustId = cr.BeneficiaryCustId
        LEFT JOIN dbo.EMCust ownc WITH (NOLOCK)
          ON ownc.CustID = CASE
            WHEN cr.OwnerCustId IS NOT NULL
             AND LTRIM(RTRIM(cr.OwnerCustId)) NOT LIKE '%[^0-9]%'
             AND LEN(LTRIM(RTRIM(cr.OwnerCustId))) BETWEEN 1 AND 9
            THEN CAST(LTRIM(RTRIM(cr.OwnerCustId)) AS INT)
          END
        WHERE cr.crn = 1
      )
      SELECT so.Id, so.WfRef, so.CustId, RTRIM(cu.CustCode) AS CustCode, so.CustName, so.Status, so.TruckPlate, so.ControlTicketNo,
             so.ImportedDocuNo, so.CreatedAt,so.DocuDate, so.UpdatedAt,
             ${hasTripUpdatedAt ? 'st.UpdatedAt' : 'CAST(NULL AS DATETIME)'} AS TripUpdatedAt,
             so.DeliveryDate, u.DisplayName AS SalesName,
             so.DocuType, so.TripId, st.TripCode, st.PickupDueDate AS TripPickupDueDate, RTRIM(ISNULL(st.TransRegistration, '')) AS TripPlate, so.SoPrefix, so.NoTruckRequired, so.BookingSoid,
             CAST(CASE WHEN ISNULL(so.PSling, 0) = 1 OR ISNULL(st.PreSlingRequired, 0) = 1 THEN 1 ELSE 0 END AS BIT) AS PSling,
             CAST(MAX(CASE WHEN (so.SourceType = 'DRAFT' AND sol.LoadSequence IS NOT NULL) OR (so.SourceType = 'WINSPEED' AND sle.LoadSequence IS NOT NULL) THEN 1 ELSE 0 END) AS BIT) AS LoadInOrder,
             SUM(CASE
                   WHEN so.SourceType = 'DRAFT' AND ISNULL(sol.IsGiveaway, 0) = 0 THEN ISNULL(sol.QtyTon, 0)
                   WHEN so.SourceType = 'WINSPEED' AND ISNULL(sle.IsGiveaway, CASE WHEN dt.FreeFlag = 'Y' THEN 1 ELSE 0 END) = 0 THEN ISNULL(dt.GoodQty2, 0)
                   ELSE 0
                 END) AS TotalQtyTon,
             -- only a control ticket is drawn against; bounded by @globalStartDate to prevent historic SOHD scans
             CASE WHEN so.ImportedDocuNo IS NOT NULL
                   AND (so.SoPrefix = 'AI' OR LTRIM(RTRIM(ISNULL(so.TruckPlate, N''))) LIKE N'ตั๋วคุม%' OR so.NoTruckRequired = 1) THEN (
                SELECT SUM(d2.GoodQty2)
                FROM dbo.SOHD h2 WITH (NOLOCK)
                JOIN dbo.SODT d2 WITH (NOLOCK) ON h2.SOID = d2.SOID
                WHERE h2.DocuType IN (103, 104) AND h2.DocuStatus <> 'C'
                  AND h2.DocuDate >= @globalStartDate
                  AND (h2.RefNo = so.ImportedDocuNo OR h2.AppvDocuNo = so.ImportedDocuNo OR h2.Remark LIKE '%' + so.ImportedDocuNo + '%')
             ) END AS DrawnQtyTon,
             COUNT(CASE WHEN so.SourceType = 'DRAFT' THEN sol.SoId ELSE dt.SOID END) AS LineCnt,
             ISNULL(pca.CopyCnt, 0) AS CopyCnt,
             ISNULL(pca.LostCnt, 0) AS LostCnt,
             COALESCE(dso.VerifiedAt, vx.VerifiedAt) AS VerifiedAt,
             ca.CouponNo,
             ca.BeneficiaryCustName,
             ca.OwnerCustCode,
             CASE WHEN so.DocuType = 104 OR so.Status IN ('PICKING', 'LOADED') THEN (
               SELECT TOP 1 ${editReqTypeCol}
               FROM wf.EditRequest er WITH (NOLOCK)
               WHERE er.Status = 'APPROVED'
                 AND (er.SOID = so.Id OR (so.BookingSoid IS NOT NULL AND er.SOID = CONVERT(VARCHAR(50), so.BookingSoid)))
               ORDER BY er.ReviewedAt DESC, er.Id DESC
             ) END AS Approved104EditAction
      FROM #ActiveSO so
      LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = so.SalesUserId
      LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = so.TripId
      LEFT JOIN dbo.EMCust cu WITH (NOLOCK)
        ON cu.CustID = CASE WHEN LTRIM(RTRIM(so.CustId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(so.CustId))) BETWEEN 1 AND 9 THEN CAST(LTRIM(RTRIM(so.CustId)) AS INT) END
      LEFT JOIN wf.SalesOrderLine sol WITH (NOLOCK)
        ON so.SourceType = 'DRAFT' AND sol.SoId = so.SoIdInt
      LEFT JOIN dbo.SODT dt WITH (NOLOCK)
        ON so.SourceType = 'WINSPEED' AND dt.SOID = so.SoIdInt
      LEFT JOIN wf.SalesOrderLineExt sle WITH (NOLOCK)
        ON so.SourceType = 'WINSPEED' AND sle.SOID = so.Id AND sle.ListNo = dt.ListNo
      LEFT JOIN wf.SalesOrder dso WITH (NOLOCK)
        ON so.SourceType = 'DRAFT' AND dso.Id = so.SoIdInt
      LEFT JOIN wf.SalesOrderExt vx WITH (NOLOCK)
        ON so.SourceType = 'WINSPEED' AND vx.SOID = so.Id AND vx.IsUnlocked = 1
      LEFT JOIN PaperCopyAgg pca ON pca.SoId = so.Id
      LEFT JOIN CouponAgg ca ON ca.ActiveId = so.Id
      GROUP BY so.Id, so.WfRef, so.CustId, cu.CustCode, so.CustName, so.Status, so.TruckPlate, so.ControlTicketNo,
               so.ImportedDocuNo, so.CreatedAt,so.DocuDate, so.UpdatedAt, ${hasTripUpdatedAt ? 'st.UpdatedAt, ' : ''}so.DeliveryDate, u.DisplayName, so.DocuType,
               so.TripId, st.TripCode, st.PickupDueDate, st.TransRegistration, so.SoPrefix, so.NoTruckRequired, so.BookingSoid, so.PSling, st.PreSlingRequired,
               pca.CopyCnt, pca.LostCnt, dso.VerifiedAt, vx.VerifiedAt, ca.CouponNo, ca.BeneficiaryCustName, ca.OwnerCustCode
      ORDER BY so.CreatedAt DESC;

      DROP TABLE #ActiveSO;
      DROP TABLE #WS;
    `, { ...sf.inputs, ...(await legacyCutoffInput()),
      ...(rawPickupFrom ? { pickupFrom: { type: sql.Date, value: rawPickupFrom } } : {}),
      ...(rawPickupTo ? { pickupTo: { type: sql.Date, value: rawPickupTo } } : {}),
      ...(rawDocDateFrom ? { docDateFrom: { type: sql.Date, value: rawDocDateFrom } } : {}),
      globalStartDate:{type:sql.Date,value:dataWindow.businessDate},
      globalStartUtc:{type:sql.DateTime2,value:dataWindow.utcInstant} });
    const cards = [];
    for (const row of r.recordset || []) {
      const card = {
        id: row.Id, wfRef: row.WfRef, custId: row.CustId || null, custCode: row.CustCode || null, custName: row.CustName, status: row.Status,
        truckPlate: row.TruckPlate, tripPlate: row.TripPlate || null, controlTicketNo: row.ControlTicketNo,
        importedDocuNo: row.ImportedDocuNo, createdAt: row.CreatedAt,
        updatedAt: row.UpdatedAt || null,
        tripUpdatedAt: row.TripUpdatedAt || null,
        deliveryDate: row.DeliveryDate, tripPickupDueDate: row.TripPickupDueDate || null, tripCode: row.TripCode || null,
        salesName: row.SalesName, docuType: row.DocuType,docuDate:row.DocuDate,
        tripId: row.TripId, soPrefix: row.SoPrefix, noTruckRequired: row.NoTruckRequired, bookingSoid: row.BookingSoid || null,
        pSling: Boolean(row.PSling),
        loadInOrder: Boolean(row.LoadInOrder),
        totalQtyTon: row.TotalQtyTon, drawnQtyTon: row.DrawnQtyTon,
        qtyTon: Math.max(0, (row.TotalQtyTon || 0) - (row.DrawnQtyTon || 0)),
        lineCnt: row.LineCnt, copyCnt: row.CopyCnt, lostCnt: row.LostCnt, verifiedAt: row.VerifiedAt,
        daysOpen: row.CreatedAt ? Math.floor((Date.now() - new Date(row.CreatedAt).getTime()) / 86400000) : 0,
        couponNo: row.CouponNo || null,
        beneficiaryCustName: row.BeneficiaryCustName || null,
        ownerCustCode: row.OwnerCustCode || null,
        approved104EditAction: row.Approved104EditAction || null,
        isOnHold: false,
        holdReason: null,
        holdRequestedAt: null,
        holdRequestedBy: null,
        holdRequestType: null,
        holdCount: 0,
      };
      cards.push(card);
    }
    // Run the 4 independent board enrichments in parallel on the read pool
    const auditDocNos = [...new Set(
      cards.map(c => String(c.importedDocuNo || '').trim()).filter(Boolean)
    )];
    await Promise.all([
      (async () => {
        try { await require('../services/document-stage').attachDocumentStages(cards, { query: readQuery, sql, dataWindow }); }
        catch (stageError) { console.warn('[paper-board] document stage unavailable:', stageError.code || '', stageError.message); }
      })(),
      (async () => {
        try {
          await enrichNativeOrdersWithBookingPlateAndWghd(cards, {
            query: readQuery, sql, dataWindow, allowWghdPlateFallback: true,
          });
        } catch (wghdErr) {
          console.warn('[paper-board] wghd/plate enrichment unavailable:', wghdErr.code || '', wghdErr.message);
        }
      })(),
      (async () => {
        if (auditDocNos.length === 0) return;
        try {
          const auditMap = new Map();
          const chunkSize = 100;
          for (let start = 0; start < auditDocNos.length; start += chunkSize) {
            const chunk = auditDocNos.slice(start, start + chunkSize);
            const inputs = {
              globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
            };
            const placeholders = chunk.map((docNo, idx) => {
              inputs[`ad${idx}`] = { type: sql.NVarChar(50), value: docNo };
              return `@ad${idx}`;
            }).join(',');
            const audRes = await readQuery(`
              SELECT RTRIM(a.audit_docuno) AS DocuNo,
                     CONVERT(varchar(19), MAX(a.audit_datetime), 120) AS LastAuditAt
              FROM dbo.SMAudit a WITH (NOLOCK)
              WHERE a.audit_datetime >= @globalStartDate
                AND a.audit_action IN ('I', 'U')
                AND a.audit_docuno IN (${placeholders})
              GROUP BY RTRIM(a.audit_docuno)
            `, inputs);
            for (const ar of audRes.recordset || []) {
              const dn = String(ar.DocuNo || '').trim();
              if (dn && ar.LastAuditAt) auditMap.set(dn, String(ar.LastAuditAt).trim());
            }
          }
          for (const card of cards) {
            const dn = String(card.importedDocuNo || '').trim();
            if (dn && auditMap.has(dn)) {
              card.wsAuditAt = auditMap.get(dn);
            }
          }
        } catch (auditErr) {
          console.warn('[paper-board] smaudit timestamp lookup unavailable:', auditErr.code || '', auditErr.message);
        }
      })(),
      (async () => {
        if (cards.length === 0) return;
        try {
          const holdRows = (await readQuery(`
            SELECT er.Id, er.SOID, er.TripId, ${editReqTypeCol} AS RequestType,
                   er.ReasonCode, er.ReasonDetail, er.RequestedAt,
                   rs.ReasonText, u.DisplayName AS RequestedByName
            FROM wf.EditRequest er WITH (NOLOCK)
            LEFT JOIN wf.EditReason rs WITH (NOLOCK) ON rs.ReasonCode = er.ReasonCode
            LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = er.RequestedBy
            WHERE er.Status = 'PENDING'
              AND ISNULL(er.HoldTruck, 0) = 1
              AND er.RequestedAt >= @globalStartUtc
            ORDER BY er.RequestedAt DESC, er.Id DESC
          `, {
            globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
          })).recordset || [];
          if (holdRows.length > 0) {
            // O(1) Map lookup by SOID and TripId instead of O(N x M) filter scan
            const holdsBySoid = new Map();
            const holdsByTripId = new Map();
            for (let idx = 0; idx < holdRows.length; idx++) {
              const hr = holdRows[idx];
              const tagged = { hr, idx };
              if (hr.SOID != null) {
                const k = String(hr.SOID);
                if (!holdsBySoid.has(k)) holdsBySoid.set(k, []);
                holdsBySoid.get(k).push(tagged);
              }
              if (hr.TripId != null) {
                const tk = Number(hr.TripId);
                if (!holdsByTripId.has(tk)) holdsByTripId.set(tk, []);
                holdsByTripId.get(tk).push(tagged);
              }
            }
            for (const card of cards) {
              const matchedMap = new Map();
              const collect = (list) => {
                if (!list) return;
                for (const item of list) {
                  if (!matchedMap.has(item.idx)) matchedMap.set(item.idx, item.hr);
                }
              };
              collect(holdsBySoid.get(String(card.id)));
              if (card.bookingSoid != null) collect(holdsBySoid.get(String(card.bookingSoid)));
              if (card.tripId != null) collect(holdsByTripId.get(Number(card.tripId)));
              if (matchedMap.size > 0) {
                const sortedIdx = [...matchedMap.keys()].sort((a, b) => a - b);
                const latest = matchedMap.get(sortedIdx[0]);
                const reasonLabel = [latest.ReasonText || latest.ReasonCode, latest.ReasonDetail]
                  .map(v => (v == null ? '' : String(v).trim()))
                  .filter(Boolean)
                  .join(' — ');
                card.isOnHold = true;
                card.holdCount = matchedMap.size;
                card.holdRequestType = latest.RequestType || 'EDIT';
                card.holdReason = reasonLabel || 'แจ้งระงับรถ (On-Hold)';
                card.holdRequestedAt = latest.RequestedAt || null;
                card.holdRequestedBy = latest.RequestedByName || null;
              }
            }
          }
        } catch (holdErr) {
          console.warn('[paper-board] hold status lookup unavailable:', holdErr.code || '', holdErr.message);
        }
      })(),
    ]);
    for (const card of cards) {
      card.status = reconcilePaperBoardStatus(card);
      card.statusUpdatedAt = resolveStatusUpdatedAt(card);
    }
    const board = {};
    for (const st of STAGES) board[st] = [];
    for (const card of cards) {
      if (board[card.status]) board[card.status].push(card);
    }
    return { stages: STAGES, board };
    }, { ttl: BOARD_TTL_MS, staleMs: BOARD_STALE_MS, force: req.query.fresh === '1' });
    const qrTrackingEnabled = await isPaperCopyQrTrackingEnabled();
    res.json({ ...payload, paperCopyQrTrackingEnabled: qrTrackingEnabled });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// ── GET /api/papertrail/document/:soId — ข้อมูลสำหรับพิมพ์เอกสาร ──
router.get('/document/:soId', requirePaperInScope, async (req, res) => {
  try {
    const soId = String(req.params.soId);
    const headers = (await wfQuery(`
      SELECT TOP 2 so.Id, so.WfRef, so.CustId, so.CustName, so.TruckPlate, so.ControlTicketNo,
             so.Status, so.DeliveryDate, so.CreatedAt, so.ImportedDocuNo, u.DisplayName AS SalesName
      FROM wf.v_AllSalesOrders so
      LEFT JOIN wf.AppUser u ON u.Id = so.SalesUserId
      WHERE so.Id = @id
    `, { id: { type: sql.VarChar(50), value: soId } })).recordset || [];
    if (headers.length !== 1) return res.status(404).json({ message: 'ไม่พบ SO' });
    const hd = headers[0];
    // the bill keeps the bare name; printed copies carry the title or billing name, as WinSpeed's own forms do
    const party = (await wfQuery(`
      SELECT LTRIM(RTRIM(CASE ISNULL(c.CustBillName,'') WHEN '' THEN ISNULL(NULLIF(RTRIM(c.CustTitle),'')+' ','')+ISNULL(c.CustName,'') ELSE c.CustBillName END)) AS CustDocName
      FROM dbo.EMCust c WITH (NOLOCK) WHERE c.CustID = @cid`, {
      cid: { type: sql.Int, value: /^\d+$/.test(String(hd.CustId || '').trim()) ? Number(hd.CustId) : null },
    })).recordset?.[0];
    const lines = (await wfQuery(`
      SELECT LineNum, GoodCode, GoodName, QtyTon, QtyBag, PricePerTon, IsGiveaway, LoadSequence, MasterQty, ChildQty
      FROM wf.v_AllSalesOrderLines WHERE SoId = @id ORDER BY LineNum
    `, { id: { type: sql.VarChar(50), value: soId } })).recordset;

    if (lines && lines.length > 0 && !isNaN(Number(soId))) {
      const couponLines = (await wfQuery(`
        SELECT 
          cl.LineNum, cl.CouponReservationId, cl.RefCouponDocuNo, cl.IsCouponDrawn,
          ben.CustName AS BeneficiaryCustName,
          own.CustCode AS OwnerCustCode, own.CustName AS OwnerCustName
        FROM wf.SalesOrderLine cl WITH (NOLOCK)
        LEFT JOIN wf.CouponReservation cr WITH (NOLOCK) ON cr.Id = cl.CouponReservationId
        LEFT JOIN dbo.EMCust ben WITH (NOLOCK) ON ben.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
        LEFT JOIN dbo.EMCust own WITH (NOLOCK) ON own.CustID = CASE WHEN ISNUMERIC(cr.OwnerCustId) = 1 THEN CAST(cr.OwnerCustId AS INT) END
        WHERE cl.SoId = @id
      `, { id: { type: sql.Int, value: Number(soId) } })).recordset || [];
      const cMap = new Map(couponLines.map(cl => [cl.LineNum, cl]));
      for (const line of lines) {
        const match = cMap.get(line.LineNum);
        if (match) {
          line.CouponReservationId = match.CouponReservationId;
          line.RefCouponDocuNo = match.RefCouponDocuNo;
          line.IsCouponDrawn = match.IsCouponDrawn;
          line.BeneficiaryCustName = match.BeneficiaryCustName;
          line.OwnerCustCode = match.OwnerCustCode;
          line.OwnerCustName = match.OwnerCustName;
        }
      }
    }

    let hdrMeta = null;
    if (!hd.ImportedDocuNo && !isNaN(Number(soId))) {
      hdrMeta = (await wfQuery(
        `SELECT TOP 1 TripId, SplitSpecified FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id`,
        { id: { type: sql.Int, value: Number(soId) } },
      ).catch(() => wfQuery(
        `SELECT TOP 1 TripId FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id`,
        { id: { type: sql.Int, value: Number(soId) } },
      )).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
    } else {
      hdrMeta = (await wfQuery(
        `SELECT TOP 1 TripId, SplitSpecified FROM wf.SalesOrderExt WITH (NOLOCK) WHERE SOID = @id`,
        { id: { type: sql.VarChar(50), value: soId } },
      ).catch(() => wfQuery(
        `SELECT TOP 1 TripId FROM wf.SalesOrderExt WITH (NOLOCK) WHERE SOID = @id`,
        { id: { type: sql.VarChar(50), value: soId } },
      )).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
    }

    const tripId = hdrMeta?.TripId ?? hd.TripId ?? null;
    let tripMeta = null;
    if (tripId) {
      tripMeta = (await wfQuery(
        `SELECT TOP 1 TripId, TruckTypeId, WarehouseAckAt FROM wf.SalesTrip WITH (NOLOCK) WHERE TripId = @tripId`,
        { tripId: { type: sql.Int, value: Number(tripId) } },
      ).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
    }

    const { findTruckPlateProfile } = require('../services/truck-plate-profile');
    const { isPlaceholderPlate } = require('../services/plate-utils');
    const plateProfile = hd.TruckPlate && !isPlaceholderPlate(hd.TruckPlate)
      ? await findTruckPlateProfile(hd.TruckPlate).catch(() => null)
      : null;

    const resolvedTruckTypeId = tripMeta?.TruckTypeId || plateProfile?.truckTypeId || null;
    let truckTypeRow = null;
    if (resolvedTruckTypeId) {
      if (plateProfile && plateProfile.truckTypeId === resolvedTruckTypeId) {
        truckTypeRow = {
          Id: plateProfile.truckTypeId,
          Name: plateProfile.truckTypeName,
          MaxWeightMain: plateProfile.maxWeightMain,
          MaxWeightTrailer: plateProfile.maxWeightTrailer,
        };
      } else {
        truckTypeRow = (await wfQuery(
          `SELECT TOP 1 Id, Name, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (NOLOCK) WHERE Id = @id`,
          { id: { type: sql.NVarChar(50), value: String(resolvedTruckTypeId) } },
        ).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
      }
    }
    const maxMain = truckTypeRow?.MaxWeightMain != null ? Number(truckTypeRow.MaxWeightMain) : null;
    const maxTrailer = truckTypeRow?.MaxWeightTrailer != null ? Number(truckTypeRow.MaxWeightTrailer) : null;
    const isTrailerTruck = Number(maxTrailer || 0) > 0;
    const warehouseConfirmed = Boolean(
      tripMeta?.WarehouseAckAt ||
      (plateProfile?.warehouseVerifiedAt && (!tripMeta?.TruckTypeId || String(tripMeta.TruckTypeId) === String(plateProfile.truckTypeId)))
    );

    res.json({
      ...hd,
      CustDocName: party?.CustDocName || null,
      SplitSpecified: Boolean(hdrMeta?.SplitSpecified ?? hd.SplitSpecified ?? false),
      TruckTypeId: resolvedTruckTypeId,
      TruckTypeName: truckTypeRow?.Name || null,
      MaxWeightMain: maxMain,
      MaxWeightTrailer: maxTrailer,
      IsTrailerTruck: isTrailerTruck,
      WarehouseConfirmed: warehouseConfirmed,
      lines,
    });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// ── GET /api/papertrail/:soId/copies — สำเนากระดาษของ SO ──────
router.get('/:soId/copies', requirePaperInScope, async (req, res) => {
  try {
    const dataWindow = await readGlobalDataWindow();
    const r = await wfQuery(`
      SELECT pc.*, u.DisplayName AS HolderName
      FROM wf.PaperCopy pc LEFT JOIN wf.AppUser u ON u.Id = pc.HolderUserId
      WHERE pc.SoId = @id AND pc.PrintedAt >= @globalStartUtc ORDER BY pc.Id
    `, { id: { type: sql.VarChar(50), value: String(req.params.soId) },
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } });
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// ── POST /api/papertrail/:soId/print — สร้างสำเนา 4 สี + QR ────
router.post('/:soId/print', requirePaperInScope, async (req, res) => {
  try {
    const business = businessIds(req.user);
    if (!business.effective || !business.actor) throw Object.assign(new Error('IDENTITY_BINDING_INVALID'), { status: 409 });
    const soId = String(req.params.soId);
    const docType = (req.body && req.body.docType) === 'RECEIVE' ? 'RECEIVE' : 'ISSUE';
    const headers = (await wfQuery(`SELECT TOP 2 WfRef FROM wf.v_AllSalesOrders WHERE Id = @id`,
      { id: { type: sql.VarChar(50), value: soId } })).recordset || [];
    if (headers.length !== 1) return res.status(404).json({ message: 'ไม่พบ SO' });
    const hd = headers[0];

    // Printing again returns the SAME set: same QR codes, scan history kept. Opening the print preview used to
    // delete the copies and their scans and issue new QR codes, so paper already handed out stopped scanning and
    // the trail was lost (UAT batch 5, SHP-04). A new set is issued only on an explicit reissue by a paper role.
    // The check and the insert hold one lock per bill and document: two previews opened together each found no
    // set and each issued one — I69-04233 got 8 copies (UAT batch 6).
    const qrTrackingEnabled = await isPaperCopyQrTrackingEnabled();
    if (!qrTrackingEnabled) {
      // Dormant feature (v3.5.0): keep print previews working without creating stale wf.PaperCopy alerts.
      return res.json({ soId, docType, trackingDisabled: true, copies: [] });
    }
    const reissue = req.body?.reissue === true;
    const dataWindow = await readGlobalDataWindow();
    const out = await wfTransaction(async (tx) => {
      const q = (text, inputs = {}) => { const r = tx.request(); for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value); return r.query(text); };
      const key = { id: { type: sql.VarChar(50), value: soId }, dt: { type: sql.NVarChar(20), value: docType },
        globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
      await q(`DECLARE @r INT; EXEC @r = sp_getapplock @Resource = @res, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
               IF @r < 0 RAISERROR('paper set is being printed, try again', 16, 1);`, { res: { type: sql.NVarChar(255), value: `PaperSet_${soId}_${docType}` } });
      const existing = (await q(`SELECT CopyColor, CopyLabel, QrNonce, CASE WHEN PrintedAt >= @globalStartUtc THEN 1 ELSE 0 END AS InWindow FROM wf.PaperCopy WHERE SoId=@id AND DocType=@dt ORDER BY Id`, key)).recordset || [];
      if (existing.some(c => Number(c.InWindow) !== 1)) {
        throw Object.assign(new Error('ชุดเอกสารเดิมอยู่ก่อนวันเริ่มข้อมูล กรุณาติดต่อผู้ดูแลเพื่อตรวจสอบ'), { status: 409 });
      }
      if (existing.length && !reissue) {
        return { reused: true, copies: existing.map(c => ({ color: c.CopyColor, label: c.CopyLabel, qrNonce: c.QrNonce })) };
      }
      if (existing.length && !bothHaveRole(approvalIdentity(req.user), PAPER_ROLES)) {
        throw Object.assign(new Error('ออกชุดเอกสารใหม่ได้เฉพาะฝ่ายที่ดูแลเอกสาร'), { status: 403 });
      }
      await q(`DELETE FROM wf.PaperScan WHERE PaperCopyId IN (SELECT Id FROM wf.PaperCopy WHERE SoId=@id AND DocType=@dt)`, key);
      await q(`DELETE FROM wf.PaperCopy WHERE SoId=@id AND DocType=@dt`, key);
      const created = [];
      for (const c of ISSUE_COPIES) {
        const nonce = `${hd.WfRef || soId}-${c.color}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        await q(`
          INSERT INTO wf.PaperCopy (SoId, WfRef, DocType, CopyColor, CopyLabel, QrNonce, Status, HolderUserId)
          VALUES (@so, @ref, @dt, @col, @lbl, @nonce, 'PRINTED', @uid)`,
          {
            so: { type: sql.NVarChar(50), value: soId },
            ref:{ type: sql.NVarChar(30), value: hd.WfRef || null },
            dt: { type: sql.NVarChar(20), value: docType },
            col:{ type: sql.NVarChar(20), value: c.color },
            lbl:{ type: sql.NVarChar(80), value: c.label },
            nonce:{ type: sql.NVarChar(64), value: nonce },
            uid:{ type: sql.Int, value: business.effective },
          });
        created.push({ color: c.color, label: c.label, qrNonce: nonce });
      }
      await q(`INSERT INTO wf.SalesOrderAudit (SoId, UserId, ActorUserId, Action, Note)
        VALUES (@so, @effective, @actor, 'PAPER_SET_ISSUED', @note)`, {
        so: { type: sql.VarChar(50), value: soId }, effective: { type: sql.Int, value: business.effective },
        actor: { type: sql.Int, value: business.actor },
        note: { type: sql.NVarChar(500), value: paperAuditNote(`Paper set ${docType}; reissue=${reissue ? 'yes' : 'no'}`, req.user) },
      });
      return { copies: created };
    });
    if (out.reused) return res.json({ soId, docType, reused: true, copies: out.copies });
    const created = out.copies;
    invalidateBoardCache();
    broadcast('paper_updated', { soId });
    res.json({ soId, docType, copies: created });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message }); }
});

// ── POST /api/papertrail/scan — สแกน QR เลื่อนสถานะกระดาษ ──────
// body: { qrNonce, action }  action: TRANSIT/SIGN/FILE/LOST/FOUND
router.post('/scan', requireRole(...PAPER_ROLES), async (req, res) => {
  try {
    const business = businessIds(req.user);
    if (!business.effective || !business.actor) throw Object.assign(new Error('IDENTITY_BINDING_INVALID'), { status: 409 });
    const { qrNonce, action, note, location } = req.body || {};
    if (!qrNonce || !action) return res.status(400).json({ message: 'qrNonce และ action จำเป็น' });
    const map = { TRANSIT: 'IN_TRANSIT', SIGN: 'SIGNED', FILE: 'FILED', LOST: 'LOST', FOUND: 'SIGNED' };
    const toStatus = map[action];
    if (!toStatus) return res.status(400).json({ message: 'action ไม่ถูกต้อง' });

    const dataWindow = await readGlobalDataWindow();
    const copy = (await wfQuery(`SELECT * FROM wf.PaperCopy WHERE QrNonce = @n AND PrintedAt >= @globalStartUtc`,
      { n: { type: sql.NVarChar(64), value: qrNonce }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } })).recordset[0];
    if (!copy) return res.status(404).json({ message: 'ไม่พบสำเนา (QR ไม่ถูกต้อง)' });
    if (!(await paperInScope(req.user, copy.SoId))) return res.status(404).json({ message: 'ไม่พบสำเนา (QR ไม่ถูกต้อง)' });

    await wfTransaction(async tx => {
      const q = (text, inputs = {}) => {
        const request = tx.request();
        for (const [name, value] of Object.entries(inputs)) request.input(name, value.type, value.value);
        return request.query(text);
      };
      // Re-read under a lock so concurrent scans cannot record a stale
      // FromStatus, and the state update cannot commit without its scan log.
      const locked = (await q(`SELECT Id, SoId, Status FROM wf.PaperCopy WITH (UPDLOCK, HOLDLOCK)
        WHERE Id=@id AND QrNonce=@nonce AND PrintedAt >= @globalStartUtc`, {
        id: { type: sql.Int, value: copy.Id }, nonce: { type: sql.NVarChar(64), value: qrNonce },
        globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
      })).recordset?.[0];
      if (!locked || String(locked.SoId) !== String(copy.SoId))
        throw Object.assign(new Error('ไม่พบสำเนา (QR ไม่ถูกต้อง)'), { status: 404 });
      const updated = await q(`UPDATE wf.PaperCopy SET Status=@st, HolderUserId=@uid, UpdatedAt=GETUTCDATE() WHERE Id=@id`,
        { st: { type: sql.NVarChar(20), value: toStatus }, uid: { type: sql.Int, value: business.effective }, id: { type: sql.Int, value: locked.Id } });
      if (Number(updated.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('PAPER_SCAN_CONFLICT'), { status: 409 });
      await q(`INSERT INTO wf.PaperScan (PaperCopyId, Action, FromStatus, ToStatus, ScannerUserId, Location, Note)
        VALUES (@cid, @act, @fr, @to, @uid, @loc, @note)`, {
        cid: { type: sql.Int, value: locked.Id }, act: { type: sql.NVarChar(30), value: action },
        fr: { type: sql.NVarChar(20), value: locked.Status }, to: { type: sql.NVarChar(20), value: toStatus },
        uid: { type: sql.Int, value: business.effective }, loc: { type: sql.NVarChar(100), value: location || null },
        note: { type: sql.NVarChar(300), value: note || null },
      });
      await q(`INSERT INTO wf.SalesOrderAudit (SoId, UserId, ActorUserId, Action, Note)
        VALUES (@so, @effective, @actor, 'PAPER_SCAN', @note)`, {
        so: { type: sql.VarChar(50), value: String(locked.SoId) },
        effective: { type: sql.Int, value: business.effective }, actor: { type: sql.Int, value: business.actor },
        note: { type: sql.NVarChar(500), value: paperAuditNote(`Paper copy ${locked.Id}; action=${action}`, req.user) },
      });
    });
    invalidateBoardCache();
    broadcast('paper_updated', { soId: copy.SoId, qrNonce, toStatus });
    res.json({ qrNonce, color: copy.CopyColor, soId: copy.SoId, status: toStatus });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message }); }
});

// ── GET /api/papertrail/scan/:qrNonce — ดูประวัติสำเนา ────────
router.get('/scan/:qrNonce', async (req, res) => {
  try {
    const dataWindow = await readGlobalDataWindow();
    const copy = (await wfQuery(`SELECT pc.*, u.DisplayName AS HolderName FROM wf.PaperCopy pc LEFT JOIN wf.AppUser u ON u.Id=pc.HolderUserId WHERE pc.QrNonce=@n AND pc.PrintedAt >= @globalStartUtc`,
      { n: { type: sql.NVarChar(64), value: req.params.qrNonce }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } })).recordset[0];
    if (!copy || !(await paperInScope(req.user, copy.SoId))) return res.status(404).json({ message: 'ไม่พบสำเนา' });
    const hist = (await wfQuery(`
      SELECT s.*, u.DisplayName AS ScannerName FROM wf.PaperScan s
      LEFT JOIN wf.AppUser u ON u.Id = s.ScannerUserId
      WHERE s.PaperCopyId=@id AND s.ScannedAt >= @globalStartUtc ORDER BY s.ScannedAt DESC`,
      { id: { type: sql.Int, value: copy.Id }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } })).recordset;
    res.json({ copy, history: hist });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// ── GET /api/papertrail/lost — ใบที่หาย/ค้างนาน (alert >3 วัน) ──
router.get('/lost', requireRole(...PAPER_ROLES), async (req, res) => {
  try {
    const qrTrackingEnabled = await isPaperCopyQrTrackingEnabled();
    if (!qrTrackingEnabled) {
      // Dormant feature (v3.5.0): return empty list matching existing PaperCopy[] array contract.
      return res.json([]);
    }
    const dataWindow = await readGlobalDataWindow();
    const sf = paperScopeFilter(await paperScopes(req.user), { userCol: 'so.SalesUserId', empCol: 'h.EmpID' }, 'lost');
    // 18 Nov 2026: the old form evaluated wf.v_AllSalesOrders (133k rows) twice per paper copy and timed out at
    // 30 s on UAT. Read the few candidate copies first, then the view once for just their orders (under 1 s).
    const r = await wfQuery(`
      IF OBJECT_ID('tempdb..#lostCand') IS NOT NULL DROP TABLE #lostCand;
      IF OBJECT_ID('tempdb..#lostSo') IS NOT NULL DROP TABLE #lostSo;
      SELECT pc.Id AS PaperId, CAST(pc.SoId AS VARCHAR(50)) AS SoKey INTO #lostCand
      FROM wf.PaperCopy pc
      WHERE pc.PrintedAt >= @globalStartUtc
        AND (pc.Status = 'LOST'
         OR (pc.Status IN ('PRINTED','IN_TRANSIT') AND pc.UpdatedAt < DATEADD(day, -3, GETUTCDATE())));
      SELECT so.Id, so.ImportedDocuNo, so.CreatedAt, so.SalesUserId INTO #lostSo
      FROM wf.v_AllSalesOrders so WHERE so.Id IN (SELECT SoKey FROM #lostCand);
      SELECT pc.*, u.DisplayName AS HolderName,
             DATEDIFF(day, pc.UpdatedAt, GETUTCDATE()) AS DaysStuck
      FROM wf.PaperCopy pc
      JOIN #lostCand c ON c.PaperId = pc.Id
      LEFT JOIN wf.AppUser u ON u.Id = pc.HolderUserId
      WHERE (SELECT COUNT(1) FROM #lostSo sourceCheck WHERE sourceCheck.Id = c.SoKey) = 1
        AND EXISTS (
          SELECT 1 FROM #lostSo so
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON CAST(h.SOID AS VARCHAR(50)) = so.Id
            AND NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NOT NULL AND h.DocuNo=so.ImportedDocuNo
          WHERE so.Id = c.SoKey AND ${sf.sql}
            AND ((NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NULL AND so.CreatedAt >= @globalStartUtc)
              OR (NULLIF(LTRIM(RTRIM(so.ImportedDocuNo)), '') IS NOT NULL AND h.DocuDate >= @globalStartDate))
        )
      ORDER BY pc.UpdatedAt ASC;
      DROP TABLE #lostSo; DROP TABLE #lostCand;`, {
      ...sf.inputs,
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    });
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

router.invalidateBoardCache = invalidateBoardCache;
module.exports = router;
// Trigger restart
