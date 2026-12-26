const { validateBookingNotes } = require('../services/booking-notes');
const router = require('express').Router();
const db = require('../db');
const { sql, wfQuery, wfTransaction } = db;
const { retryOnDeadlock } = require('../services/db-retry');
const { createReadCache } = require('../services/read-cache');
const {
  wghdStatusBySoSql,
  enrichNativeOrdersWithBookingPlateAndWghd,
  reconcileStatusWithWghd,
} = require('../services/native-plate-and-wghd');
const { resolveGiveawayDisplayMeta } = require('../services/giveaway-quota');
const { fetchWeighSlipsBySoIds } = require('../services/weigh-slip-service');

const giveawayQtyTonColumnCache = new Map();
async function hasGiveawayQtyTonColumn() {
  try {
    const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
    if (giveawayQtyTonColumnCache.has(key)) return giveawayQtyTonColumnCache.get(key);
    const r = await wfQuery(`
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM sys.columns c
        JOIN sys.tables t ON t.object_id = c.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'wf' AND t.name = N'SalesOrderLineExt' AND c.name = N'GiveawayQtyTon'
      ) THEN 1 ELSE 0 END AS HasColumns
    `);
    const present = Number(r.recordset?.[0]?.HasColumns || 0) === 1;
    if (present) giveawayQtyTonColumnCache.set(key, true);
    return present;
  } catch {
    return false;
  }
}

const isStubbedDb = () =>
  typeof db.wfQuery !== 'function' ||
  !String(db.wfQuery).includes('ownerPool') ||
  typeof db.pools !== 'function' ||
  String(db.pools).includes('route-harness');
const baseReadQuery = (...args) => (!isStubbedDb() && typeof db.wfReadQuery === 'function' ? db.wfReadQuery(...args) : db.wfQuery(...args));
// The board only reads, so a read that loses a deadlock to a writer can simply run again
const readQuery = (text, inputs) => retryOnDeadlock(() => baseReadQuery(text, inputs));

const tripsBoardCache = createReadCache(64);
const TRIPS_BOARD_TTL_MS = 15000;
const TRIPS_BOARD_STALE_MS = 25000;
function invalidateBoardCache() {
  tripsBoardCache.clear();
  try { require('./papertrail').invalidateBoardCache?.(); } catch { /* ignore */ }
}

const safeIntFromVarchar = (expr) =>
  `CASE WHEN ${expr} IS NOT NULL AND LTRIM(RTRIM(${expr})) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(${expr}))) BETWEEN 1 AND 9 THEN CAST(LTRIM(RTRIM(${expr})) AS INT) END`;
const { requireAuth, requireRole, requireCapability, canViewAllRebateAmounts } = require('../middleware/auth');
const { hasRole, canConfirmWithoutCounterVerify } = require('../services/role-capabilities');
const { broadcast: rawBroadcast } = require('../services/socket');
function broadcast(event, payload) {
  if (event === 'trip_updated' || event === 'so_updated') invalidateBoardCache();
  return rawBroadcast(event, payload);
}
const {
  getBaseCustCode,
  getCustomerGroupKey,
  computeTripCustomerSnapshot,
  getMinCustomersThreshold,
  buildMultiCustTripSummary,
  fetchTripMultiCustStatus,
  assertTripMultiCustApprovedForConfirm,
} = require('../services/trip-multi-cust-approval');

router.use(requireAuth);
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateBoardCache();
    });
  }
  next();
});

// R12 O-4: a trip is visible when its creator or any of its bills belongs to the user's own + team scope
const { getVisibleScope, scopeFilter } = require('../services/visible-scope');
const { actorPerspective, businessIds } = require('../services/business-identity');
const { readGlobalDataWindow } = require('../services/global-data-window-store');
const {tripScopeSql,assertTripScopeInTransaction}=require('../services/trip-record-scope');
const { hasColumn } = require('../services/request-context');
const {
  resolveActorIfDifferent,
  resolveTraceStamp,
  dedupeSaleOwners,
  extractTraceFields,
} = require('../services/record-trace');
const { hasAttributionColumns } = require('../services/sales-attribution');
const { isControlTicketPlate, isPlaceholderPlate, stripCutTicketSuffix, formatCutTicketPlate, notControlTicketPlateSql } = require('../services/plate-utils');

const excludedCutTicketColumnsCache = new Map();
async function hasExcludedCutTicketColumns() {
  try {
    const db = require('../db');
    const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
    if (excludedCutTicketColumnsCache.has(key)) return excludedCutTicketColumnsCache.get(key);
    const r = await wfQuery(`
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM sys.columns c
        JOIN sys.tables t ON t.object_id = c.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'wf' AND t.name = N'SalesOrderLineExt' AND c.name = N'ExcludedGoodId'
      ) THEN 1 ELSE 0 END AS HasColumns
    `);
    const present = Number(r.recordset?.[0]?.HasColumns || 0) === 1;
    if (present) excludedCutTicketColumnsCache.set(key, true);
    return present;
  } catch {
    return false;
  }
}
const {
  normalizePlateKey,
  findTruckPlateProfile,
  findTruckPlateProfilesByPlates,
  upsertTruckPlateProfile,
} = require('../services/truck-plate-profile');
const {
  refreshBookingDescription,
  refreshUnlockedTripDescriptions,
} = require('../services/booking-description');

function resolveBoardTruckMeta(tripTruckTypeId, plate, warehouseAckAt, plateProfileMap, truckTypeMap) {
  const plateKey = normalizePlateKey(plate);
  const profile = plateKey ? plateProfileMap.get(plateKey) : null;
  const resolvedTypeId = tripTruckTypeId || profile?.truckTypeId || null;
  const tt = resolvedTypeId ? truckTypeMap.get(String(resolvedTypeId)) : null;
  const truckTypeName = tt?.Name || (profile && profile.truckTypeId === resolvedTypeId ? profile.truckTypeName : null) || null;
  const maxWeightMain = tt?.MaxWeightMain != null
    ? Number(tt.MaxWeightMain)
    : (profile && profile.truckTypeId === resolvedTypeId ? profile.maxWeightMain : null);
  const maxWeightTrailer = tt?.MaxWeightTrailer != null
    ? Number(tt.MaxWeightTrailer)
    : (profile && profile.truckTypeId === resolvedTypeId ? profile.maxWeightTrailer : null);
  const isTrailerTruck = Number(maxWeightTrailer || 0) > 0;
  const truckTypeVerifiedByWarehouse = Boolean(
    warehouseAckAt ||
    (profile?.warehouseVerifiedAt && (!tripTruckTypeId || String(tripTruckTypeId) === String(profile.truckTypeId)))
  );
  return {
    truckTypeId: resolvedTypeId,
    truckTypeName,
    maxWeightMain,
    maxWeightTrailer,
    isTrailerTruck,
    truckTypeVerifiedByWarehouse,
  };
}

async function enrichBoardCards(cards, qFn = readQuery) {
  if (!cards || cards.length === 0) return cards;
  const allPlates = cards.map(c => c.transRegistration).filter(Boolean);
  const [plateProfileMap, truckTypesRes] = await Promise.all([
    findTruckPlateProfilesByPlates(allPlates, qFn),
    qFn(`SELECT Id, Name, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (NOLOCK) WHERE IsActive = 1`).catch(() => ({ recordset: [] })),
  ]);
  const truckTypeMap = new Map((truckTypesRes.recordset || []).map(tt => [String(tt.Id), tt]));
  for (const card of cards) {
    const truckMeta = resolveBoardTruckMeta(
      card.truckTypeId || null,
      card.transRegistration,
      card.warehouseAckAt || null,
      plateProfileMap,
      truckTypeMap,
    );
    card.truckTypeId = truckMeta.truckTypeId;
    card.truckTypeName = truckMeta.truckTypeName;
    card.maxWeightMain = truckMeta.maxWeightMain;
    card.maxWeightTrailer = truckMeta.maxWeightTrailer;
    card.isTrailerTruck = truckMeta.isTrailerTruck;
    card.truckTypeVerifiedByWarehouse = truckMeta.truckTypeVerifiedByWarehouse;
    card.warehouseAckAt = card.warehouseAckAt || null;

    let anySplitSpecified = false;
    for (const cust of card.customers || []) {
      for (const b of cust.bookings || []) {
        b.splitSpecified = Boolean(b.splitSpecified);
        b.truckTypeId = truckMeta.truckTypeId;
        b.truckTypeName = truckMeta.truckTypeName;
        b.isTrailerTruck = truckMeta.isTrailerTruck;
        if (b.splitSpecified) anySplitSpecified = true;
      }
    }
    card.anySplitSpecified = anySplitSpecified;
  }
  return cards;
}

// Actions by trip id obey the same scope as the detail view (out of scope → 404)
async function requireTripInScope(req, res, next) {
  try {
    const ts = await tripScopeSql(req.user);
    const r = await wfQuery(`SELECT 1 AS ok FROM wf.SalesTrip t WHERE t.TripId = @tid AND ${ts.sql}`,
      { tid: { type: sql.Int, value: Number(req.params.id) || 0 }, ...ts.inputs });
    if (!r.recordset?.[0]) return res.status(404).json({ message: 'ไม่พบ Trip นี้' });
    next();
  } catch (e) { res.status(500).json({ message: e.message }); }
}

const camel = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const camelizeRow = (row) => {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v;
  return out;
};
const camelizeRows = (rows) => (rows || []).map(camelizeRow);

const activeTripVisibilitySql = (alias = 't') => `${alias}.Status NOT IN ('DELETED', 'CANCELLED') AND (
  EXISTS (
    SELECT 1 FROM wf.SalesOrder so_act WITH (NOLOCK)
    WHERE so_act.TripId = ${alias}.TripId AND so_act.Status NOT IN ('CANCELLED', 'DELETED')
  )
  OR EXISTS (
    SELECT 1 FROM wf.SalesOrderExt ext_act WITH (NOLOCK)
    JOIN dbo.SOHD hd_act WITH (NOLOCK) ON hd_act.SOID = ${safeIntFromVarchar('ext_act.SOID')}
    WHERE ext_act.TripId = ${alias}.TripId
      AND ISNULL(ext_act.IsDeleted, 0) = 0
      AND NOT (hd_act.DocuType = 103 AND ISNULL(hd_act.DocuStatus, '') = 'C')
  )
  OR (
    ${alias}.Status = 'DRAFT'
    AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder so_any WITH (NOLOCK) WHERE so_any.TripId = ${alias}.TripId)
    AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderExt ext_any WITH (NOLOCK) WHERE ext_any.TripId = ${alias}.TripId)
  )
)`;

// GET /api/trips
router.get('/', requireCapability('trip.view'), async (req, res) => {
  try {
    const { status, search } = req.query;
    let where = `WHERE ${activeTripVisibilitySql('t')}`;
    const inputs = {};
    if (status) {
      where += ' AND t.Status = @status';
      inputs.status = { type: sql.VarChar(50), value: status };
    }
    if (search) {
      where += ' AND (t.TripCode LIKE @search OR t.TransRegistration LIKE @search OR t.DriverName LIKE @search)';
      inputs.search = { type: sql.NVarChar(100), value: `%${search}%` };
    }

    const ts = await tripScopeSql(req.user);
    where += ` AND ${ts.sql}`;
    Object.assign(inputs, ts.inputs);
    const result = await wfQuery(`
      SELECT t.*, u.DisplayName AS CreatedByName,
             DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc,
             uCreAct.DisplayName AS CreatedByActorName,
             uUpd.DisplayName AS UpdatedByName,
             uUpdAct.DisplayName AS UpdatedByActorName,
             (
               (SELECT COUNT(*) FROM wf.SalesOrder so_cnt WITH (NOLOCK) WHERE so_cnt.TripId = t.TripId AND so_cnt.Status NOT IN ('CANCELLED', 'DELETED'))
               + (SELECT COUNT(*) FROM wf.SalesOrderExt ext_cnt WITH (NOLOCK)
                  LEFT JOIN dbo.SOHD hd_cnt WITH (NOLOCK) ON hd_cnt.SOID = ${safeIntFromVarchar('ext_cnt.SOID')} AND hd_cnt.DocuType = 103
                  WHERE ext_cnt.TripId = t.TripId AND ISNULL(ext_cnt.IsDeleted, 0) = 0 AND ISNULL(hd_cnt.DocuStatus, '') <> 'C')
             ) AS OrderCount
      FROM wf.SalesTrip t
      LEFT JOIN wf.AppUser u ON u.Id = t.CreatedBy
      LEFT JOIN wf.AppUser uCreAct ON uCreAct.Id = t.CreatedActorUserId
      LEFT JOIN wf.AppUser uUpd ON uUpd.Id = t.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct ON uUpdAct.Id = t.UpdatedActorUserId
      ${where}
      ORDER BY t.CreatedAt DESC
    `, inputs);

    const rows = camelizeRows(result.recordset || []);
    const tripIdList = rows.map(r => Number(r.tripId)).filter(Number.isInteger).join(',');
    const ownersByTrip = new Map();
    if (tripIdList) {
      const ownerRes = await wfQuery(`
        SELECT m.TripId, m.SalesUserId,
               COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
               RTRIM(eSale.EmpCode) AS SalesEmpCode,
               COALESCE(eSale.EmpID, hd.EmpID) AS SalesEmpId
        FROM wf.v_TripMember m
        LEFT JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = m.SOID AND m.MemberKind = 'CONFIRMED' AND hd.DocuType = 103
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = m.MemberId AND m.MemberKind = 'CONFIRMED'
        LEFT JOIN wf.SalesOrder draft WITH (NOLOCK) ON CONVERT(VARCHAR(50), draft.Id) = m.MemberId AND m.MemberKind = 'DRAFT'
        LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = m.SalesUserId
        LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
          CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
               THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
          hd.EmpID
        )
        WHERE m.TripId IN (${tripIdList})
          AND ISNULL(m.Status, '') NOT IN ('CANCELLED', 'DELETED')
          AND NOT (m.MemberKind = 'DRAFT' AND ISNULL(draft.Status, '') IN ('CANCELLED', 'DELETED'))
          AND NOT (m.MemberKind = 'CONFIRMED' AND (ISNULL(ext.IsDeleted, 0) = 1 OR ISNULL(hd.DocuStatus, '') = 'C'))
      `).catch(() => ({ recordset: [] }));
      for (const o of ownerRes.recordset || []) {
        const k = String(o.TripId);
        if (!ownersByTrip.has(k)) ownersByTrip.set(k, []);
        ownersByTrip.get(k).push({
          userId: o.SalesUserId,
          empId: o.SalesEmpId,
          empCode: o.SalesEmpCode,
          displayName: o.SalesName,
        });
      }
    }

    const data = rows.map(r => {
      const trace = extractTraceFields(r, { isTrip: true });
      const { createdAtUtc, ...rest } = r;
      return {
        ...rest,
        ...trace,
        createdBy: trace.createdByUserId,
        updatedBy: trace.updatedByUserId,
        saleOwners: dedupeSaleOwners(
          ownersByTrip.get(String(r.tripId)) || [],
          trace.createdByName ? { userId: trace.createdByUserId, displayName: trace.createdByName } : null
        ),
      };
    });

    res.json({ data });
  } catch (error) {
    console.error('[trips]', error);
    res.status(error.status || 500).json({ message: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/trips/board  — กระดาน Sale Trip (เฟส 4)
//
// ต้องประกาศ **ก่อน** /:id ไม่งั้น Express จะจับคำว่า board เป็น id
//
// คืนลำดับชั้นตามที่ตกลงกันไว้
//   เที่ยวรถ → ลูกค้า → ใบจอง (เล่ม I / K) → รายการสินค้า
//
// สมาชิกของเที่ยวอ่านจาก wf.v_TripMember ซึ่งรวมทั้งใบร่างและใบที่ยืนยันแล้ว
// (หลังยืนยัน แถวใน wf.SalesOrder ถูกลบทิ้ง ตัวที่เหลือคือ wf.SalesOrderExt)
//
// อ่านอย่างเดียว ไม่เขียน dbo ทั้ง WGHD/WGDT และ SOHD/SODT
router.get('/board', requireCapability('trip.view'), async (req, res) => {
  try {
    const { status, search, dateFrom, dateTo, docDateFrom } = req.query;
    const warehouseQueue = req.query.warehouseQueue === '1' || req.query.warehouseQueue === 'true';
    const includeStandalone103 = warehouseQueue || req.query.includeStandalone103 === '1' || req.query.includeStandalone103 === 'true';
    const [hasReservedSoid, hasRequestType, hasPromoZeroDraft, hasPromoZeroExt] = await Promise.all([
      hasColumn(readQuery, 'wf.SalesOrder', 'ReservedSOID'),
      hasColumn(readQuery, 'wf.EditRequest', 'RequestType'),
      hasColumn(readQuery, 'wf.SalesOrder', 'IsPromoZeroControlTicket'),
      hasColumn(readQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'),
    ]);
    const reqTypeExpr = hasRequestType ? "ISNULL(r.RequestType, 'EDIT')" : "'EDIT'";
    const rawDateFrom = dateFrom ? String(dateFrom).trim() : '';
    const rawDateTo = dateTo ? String(dateTo).trim() : '';
    const rawDocDateFrom = docDateFrom ? String(docDateFrom).trim() : '';
    if (rawDateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawDateFrom)) {
      return res.status(400).json({ message: 'dateFrom ต้องเป็น YYYY-MM-DD' });
    }
    if (rawDateTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawDateTo)) {
      return res.status(400).json({ message: 'dateTo ต้องเป็น YYYY-MM-DD' });
    }
    if (rawDocDateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawDocDateFrom)) {
      return res.status(400).json({ message: 'docDateFrom ต้องเป็น YYYY-MM-DD' });
    }
    const inputs = {};
    let where = `WHERE ${activeTripVisibilitySql('t')}`;
    if (warehouseQueue) where += ` AND t.Status <> 'DRAFT' AND ${notControlTicketPlateSql('t.TransRegistration')}`;
    if (status) { where += ' AND t.Status = @status'; inputs.status = { type: sql.VarChar(50), value: status }; }
    if (rawDateFrom) {
      where += ' AND t.PickupDueDate >= @dateFrom';
      inputs.dateFrom = { type: sql.Date, value: rawDateFrom };
    }
    if (rawDateTo) {
      where += ' AND t.PickupDueDate <= @dateTo';
      inputs.dateTo = { type: sql.Date, value: rawDateTo };
    }
    if (rawDocDateFrom) {
      where += ' AND (t.PickupDueDate >= @docDateFrom OR (t.PickupDueDate IS NULL AND t.CreatedAt >= @docDateFrom))';
      inputs.docDateFrom = { type: sql.Date, value: rawDocDateFrom };
    }
    if (search) {
      where += ` AND (
        t.TripCode LIKE @search
        OR t.TransRegistration LIKE @search
        OR t.DriverName LIKE @search
        OR EXISTS (
          SELECT 1 FROM wf.v_TripMember m
          LEFT JOIN wf.SalesOrder dr_s WITH (NOLOCK) ON CONVERT(VARCHAR(50), dr_s.Id) = m.MemberId AND m.MemberKind = 'DRAFT'
          LEFT JOIN wf.SalesOrderExt ext_s WITH (NOLOCK) ON ext_s.SOID = m.MemberId AND m.MemberKind = 'CONFIRMED'
          LEFT JOIN dbo.SOHD doc_s WITH (NOLOCK) ON doc_s.SOID = m.SOID AND m.MemberKind = 'CONFIRMED' AND doc_s.DocuType = 103
          LEFT JOIN dbo.EMCust c WITH (NOLOCK)
            ON c.CustID = CASE WHEN LTRIM(RTRIM(m.CustId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(m.CustId))) BETWEEN 1 AND 9 THEN CAST(LTRIM(RTRIM(m.CustId)) AS INT) END
          WHERE m.TripId = t.TripId
            AND ISNULL(m.Status, '') NOT IN ('CANCELLED', 'DELETED')
            AND NOT (m.MemberKind = 'DRAFT' AND ISNULL(dr_s.Status, '') IN ('CANCELLED', 'DELETED'))
            AND NOT (m.MemberKind = 'CONFIRMED' AND (ISNULL(ext_s.IsDeleted, 0) = 1 OR ISNULL(doc_s.DocuStatus, '') = 'C'))
            AND (m.DocuNo LIKE @search OR m.CustName LIKE @search OR c.CustCode LIKE @search)
        )
      )`;
      inputs.search = { type: sql.NVarChar(100), value: `%${search}%` };
    }

    const bs = await tripScopeSql(req.user);
    where += ` AND ${bs.sql}`;
    Object.assign(inputs, bs.inputs);

    const bypassBoardCache =
      req.query.fresh === '1' ||
      (isStubbedDb() && process.env.WF_ENABLE_TRIPS_BOARD_CACHE_IN_TEST !== 'true');
    const boardBusinessDate = bs.inputs?.tripStartDate?.value || (await readGlobalDataWindow()).businessDate;
    const boardCacheKey = JSON.stringify([
      db.getTarget?.() || '',
      db.getDbName?.() || '',
      boardBusinessDate,
      bs.sql,
      bs.inputs,
      status || '',
      search || '',
      rawDateFrom,
      rawDateTo,
      rawDocDateFrom,
      warehouseQueue,
      includeStandalone103,
    ]);

    const boardPayload = await tripsBoardCache.get(boardCacheKey, async () => {
    const tripsRes = await readQuery(`
      SELECT t.*, u.DisplayName AS CreatedByName,
             DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc,
             uCreAct.DisplayName AS CreatedByActorName,
             uUpd.DisplayName AS UpdatedByName,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.SalesTrip t WITH (NOLOCK)
      LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = t.CreatedBy
      LEFT JOIN wf.AppUser uCreAct WITH (NOLOCK) ON uCreAct.Id = t.CreatedActorUserId
      LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = t.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = t.UpdatedActorUserId
      ${where}
      ORDER BY ISNULL(t.PickupDueDate, '9999-12-31'), t.CreatedAt DESC
    `, inputs);

    const trips = camelizeRows(tripsRes.recordset || []);
    if (trips.length === 0 && !includeStandalone103) return { data: [] };

    // int ล้วนที่อ่านกลับมาจาก DB เอง ไม่ใช่ค่าจากผู้ใช้ จึงต่อสตริงได้
    // กรอง Number.isInteger ไว้อีกชั้นกันพลาด
    const idList = trips.map(t => Number(t.tripId)).filter(Number.isInteger).join(',');

    let membersRes = { recordset: [] };
    let draftLinesRes = { recordset: [] };
    let confLinesRes = { recordset: [] };
    let weighRes = { recordset: [] };
    let holdRes = { recordset: [] };
    let tripApprovalsRes = { recordset: [] };
    let minCustThreshold = 2;

    if (trips.length > 0 && idList) {
      const open103MemberClause = warehouseQueue
        ? `
          AND m.MemberKind = 'CONFIRMED'
          AND ISNULL(document.clearflag, '') <> 'Y'
          AND ext.WeighOutWeight IS NULL
          AND ${notControlTicketPlateSql('document.TransRegistration')}
          AND ISNULL(ws_out.IsOut, 0) = 0
          AND (ISNULL(document.DocuStatus, '') <> 'Y' OR ISNULL(document.PkgStatus, '') = 'Y' OR ISNULL(ext.IsLoaded, 0) = 1)`
        : includeStandalone103
          ? `
            AND ISNULL(document.DocuStatus, '') <> 'Y'
            AND NOT (m.MemberKind = 'CONFIRMED' AND EXISTS (
              SELECT 1 FROM dbo.SOHD s104 WITH (NOLOCK)
              WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
                AND s104.RefNo = ISNULL(document.AppvDocuNo, document.DocuNo)
            ))`
          : '';

      const memberExtraCols = warehouseQueue
        ? `, document.PkgStatus, NULLIF(RTRIM(ISNULL(document.AppvDocuNo, '')), '') AS AiNo,
            ISNULL(ext.IsLoaded, 0) AS IsLoaded,
            del104.DeliverySOID, del104.DeliveryNo`
        : '';
      const memberExtraApply = warehouseQueue
        ? `
          OUTER APPLY (
            SELECT TOP 1 s104.SOID AS DeliverySOID, RTRIM(s104.DocuNo) AS DeliveryNo
            FROM dbo.SOHD s104 WITH (NOLOCK)
            WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
              AND s104.CustID = document.CustID AND s104.BrchID = document.BrchID
              AND s104.RefNo = COALESCE(NULLIF(RTRIM(document.AppvDocuNo), ''), document.DocuNo)
            ORDER BY s104.SOID DESC
          ) del104
          LEFT JOIN ${wghdStatusBySoSql('@tripStartDate')} ws_out ON ws_out.SPID = document.SOID`
        : '';

      const weighSql = warehouseQueue
        ? `
          SELECT e.TripId, CAST(h.SOID AS VARCHAR(50)) AS MemberId,
                 w.Id, w.CarNo, w.DateReg, w.Status, w.WGType,
                 CASE WHEN w.WGType = 'SO' AND w.DateReg >= @tripStartDate THEN 1 ELSE 0 END AS WindowEligible,
                 w.WeightIn, w.WeightOut, w.WeightNet, w.TONNet, w.DocuNo, w.MoveBill
          FROM wf.SalesOrderExt e WITH (NOLOCK)
          JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('e.SOID')} AND h.DocuType = 103
          OUTER APPLY (
            SELECT TOP 1 s104.SOID AS DeliverySOID
            FROM dbo.SOHD s104 WITH (NOLOCK)
            WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
              AND s104.CustID = h.CustID AND s104.BrchID = h.BrchID
              AND s104.RefNo = COALESCE(NULLIF(RTRIM(h.AppvDocuNo), ''), h.DocuNo)
            ORDER BY s104.SOID DESC
          ) del104
          JOIN dbo.WGHD w WITH (NOLOCK) ON (w.SPID = h.SOID OR (del104.DeliverySOID IS NOT NULL AND w.SPID = del104.DeliverySOID))
          WHERE e.TripId IN (${idList}) AND ISNULL(e.IsDeleted, 0) = 0 AND ISNULL(h.DocuStatus, '') <> 'C'
            AND (w.WGType = 'SO' OR w.WGType IS NULL OR LTRIM(RTRIM(w.WGType)) = '')`
        : `
          SELECT e.TripId, CAST(w.SPID AS VARCHAR(50)) AS MemberId,
                 w.Id, w.CarNo, w.DateReg, w.Status, w.WGType,
                 CASE WHEN w.WGType = 'SO' AND w.DateReg >= @tripStartDate THEN 1 ELSE 0 END AS WindowEligible,
                 w.WeightIn, w.WeightOut, w.WeightNet, w.TONNet, w.DocuNo, w.MoveBill
          FROM wf.SalesOrderExt e WITH (NOLOCK)
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('e.SOID')} AND h.DocuType = 103
          JOIN dbo.WGHD w WITH (NOLOCK) ON w.SPID = (
            CASE 
              WHEN e.SOID IS NOT NULL 
               AND LTRIM(RTRIM(e.SOID)) NOT LIKE '%[^0-9]%' 
               AND LTRIM(RTRIM(e.SOID)) <> '' 
               AND (
                 LEN(LTRIM(RTRIM(e.SOID))) <= 9 
                 OR (LEN(LTRIM(RTRIM(e.SOID))) = 10 AND CAST(LTRIM(RTRIM(e.SOID)) AS BIGINT) <= 2147483647)
               )
              THEN CAST(LTRIM(RTRIM(e.SOID)) AS INT) 
              ELSE NULL 
            END
          )
          WHERE e.TripId IN (${idList}) AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C') AND (w.WGType = 'SO' OR w.WGType IS NULL OR LTRIM(RTRIM(w.WGType)) = '')`;

      const holdSql = warehouseQueue
        ? `
          SELECT r.Id, COALESCE(e_r.SOID, r.SOID) AS MemberId, COALESCE(e_r.TripId, r.TripId) AS TripId,
                 r.StageAtRequest, ${reqTypeExpr} AS RequestType, r.ReasonCode,
                 r.ReasonDetail, r.HoldTruck, r.RequestedAt,
                 CASE WHEN r.RequestedAt >= @tripStartUtc THEN 1 ELSE 0 END AS WindowEligible,
                 rs.ReasonText, u.DisplayName AS RequestedByName
          FROM wf.EditRequest r WITH (NOLOCK)
          LEFT JOIN wf.EditReason rs WITH (NOLOCK) ON rs.ReasonCode = r.ReasonCode
          LEFT JOIN wf.AppUser  u WITH (NOLOCK)  ON u.Id = r.RequestedBy
          LEFT JOIN wf.SalesOrderExt e_r WITH (NOLOCK) ON e_r.TripId IN (${idList}) AND ISNULL(e_r.IsDeleted, 0) = 0
            AND EXISTS (
              SELECT 1 FROM dbo.SOHD b_r WITH (NOLOCK)
              JOIN dbo.SOHD s104_r WITH (NOLOCK) ON s104_r.DocuType = 104 AND ISNULL(s104_r.DocuStatus, '') <> 'C'
                AND s104_r.CustID = b_r.CustID AND s104_r.BrchID = b_r.BrchID
                AND s104_r.RefNo = COALESCE(NULLIF(RTRIM(b_r.AppvDocuNo), ''), b_r.DocuNo)
              WHERE b_r.SOID = ${safeIntFromVarchar('e_r.SOID')} AND b_r.DocuType = 103
                AND s104_r.SOID = ${safeIntFromVarchar('r.SOID')}
            )
          WHERE r.Status = 'PENDING' AND (r.TripId IN (${idList}) OR e_r.SOID IS NOT NULL)`
        : `
          SELECT r.Id, r.SOID AS MemberId, r.TripId, r.StageAtRequest, ${reqTypeExpr} AS RequestType, r.ReasonCode,
                 r.ReasonDetail, r.HoldTruck, r.RequestedAt,
                 CASE WHEN r.RequestedAt >= @tripStartUtc THEN 1 ELSE 0 END AS WindowEligible,
                 rs.ReasonText, u.DisplayName AS RequestedByName
          FROM wf.EditRequest r WITH (NOLOCK)
          LEFT JOIN wf.EditReason rs WITH (NOLOCK) ON rs.ReasonCode = r.ReasonCode
          LEFT JOIN wf.AppUser  u WITH (NOLOCK)  ON u.Id = r.RequestedBy
          WHERE r.Status = 'PENDING' AND r.TripId IN (${idList})`;

      const [includeExcludedCutTicketLines, includeGiveawayQtyTon] = await Promise.all([
        hasExcludedCutTicketColumns(),
        hasGiveawayQtyTonColumn(),
      ]);
      const [hasAttrBoardDraft, hasAttrBoardExt] = await Promise.all([
        hasAttributionColumns(readQuery, 'wf.SalesOrder'),
        hasAttributionColumns(readQuery, 'wf.SalesOrderExt'),
      ]);
      [membersRes, draftLinesRes, confLinesRes, weighRes, holdRes, tripApprovalsRes, minCustThreshold] = await Promise.all([
        readQuery(`SELECT m.*, document.DocuDate,
            CASE WHEN m.MemberKind = 'DRAFT' THEN 0 ELSE document.DocuType END AS DocuType,
            COALESCE(draft.CreatedAt, ext.CreatedAt, CAST(document.DocuDate AS DATETIME2)) AS CreatedAt,
            COALESCE(draft.UpdatedAt, ext.UpdatedAt) AS UpdatedAt,
            COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
            RTRIM(eSale.EmpCode) AS SalesEmpCode,
            COALESCE(eSale.EmpID, document.EmpID) AS SalesEmpId,
            COALESCE(${hasAttrBoardDraft ? 'draft.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrBoardExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}) AS CustomerPrimaryEmpId,
            COALESCE(${hasAttrBoardDraft ? 'draft.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}, ${hasAttrBoardExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}) AS CustomerPrimarySalesUserId,
            COALESCE(NULLIF(LTRIM(RTRIM(uPrim.DisplayName)), N''), NULLIF(LTRIM(RTRIM(ePrim.EmpName)), N'')) AS CustomerPrimarySalesName,
            COALESCE(${hasAttrBoardDraft ? 'draft.ResolvedEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrBoardExt ? 'ext.ResolvedEmpId' : 'CAST(NULL AS INT)'}, document.EmpID) AS ResolvedEmpId,
            COALESCE(${hasAttrBoardDraft ? 'draft.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'}, ${hasAttrBoardExt ? 'ext.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'}) AS EmpIdSource,
            COALESCE(draft.EnteredByUserId, ext.EnteredByUserId) AS EnteredByUserId,
            uEnt.DisplayName AS CreatedByName,
            COALESCE(draft.EnteredActorUserId, ext.EnteredActorUserId) AS EnteredActorUserId,
            uEntAct.DisplayName AS CreatedByActorName,
            COALESCE(draft.UpdatedBy, ext.UpdatedBy) AS UpdatedBy,
            uUpd.DisplayName AS UpdatedByName,
            COALESCE(draft.UpdatedActorUserId, ext.UpdatedActorUserId) AS UpdatedActorUserId,
            uUpdAct.DisplayName AS UpdatedByActorName,
            ISNULL(draft.SplitSpecified, 0) AS DraftSplitSpecified,
            ISNULL(ext.SplitSpecified, 0) AS ExtSplitSpecified,
            ${hasPromoZeroDraft ? 'ISNULL(draft.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS DraftPromoZero,
            ${hasPromoZeroExt ? 'ISNULL(ext.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS ExtPromoZero${memberExtraCols}
          FROM wf.v_TripMember m
          LEFT JOIN dbo.SOHD document WITH (NOLOCK) ON document.SOID = m.SOID
            AND m.MemberKind = 'CONFIRMED' AND document.DocuType = 103
          LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = m.MemberId
            AND m.MemberKind = 'CONFIRMED'
          LEFT JOIN wf.SalesOrder draft WITH (NOLOCK) ON draft.Id = ${safeIntFromVarchar('m.MemberId')}
            AND m.MemberKind = 'DRAFT'
          LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = m.SalesUserId
          LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
            CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
                 THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
            document.EmpID
          )
          LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = COALESCE(draft.EnteredByUserId, ext.EnteredByUserId)
          LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = COALESCE(draft.EnteredActorUserId, ext.EnteredActorUserId)
          LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = COALESCE(draft.UpdatedBy, ext.UpdatedBy)
          LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = COALESCE(draft.UpdatedActorUserId, ext.UpdatedActorUserId)
          LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = COALESCE(${hasAttrBoardDraft ? 'draft.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}, ${hasAttrBoardExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'})
          LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = COALESCE(${hasAttrBoardDraft ? 'draft.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrBoardExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'})${memberExtraApply}
          WHERE m.TripId IN (${idList})
            AND ISNULL(m.Status, '') NOT IN ('CANCELLED', 'DELETED')
            AND NOT (m.MemberKind = 'DRAFT' AND ISNULL(draft.Status, '') IN ('CANCELLED', 'DELETED'))
            AND NOT (m.MemberKind = 'CONFIRMED' AND (ISNULL(ext.IsDeleted, 0) = 1 OR ISNULL(document.DocuStatus, '') = 'C'))${open103MemberClause}`,
          warehouseQueue ? { tripStartDate: bs.inputs.tripStartDate } : undefined),

        readQuery(`
          SELECT o.TripId, 'DRAFT' AS MemberKind, CAST(l.SoId AS VARCHAR(50)) AS MemberId,
                 l.LineNum AS ListNo, l.GoodId, l.GoodCode, l.GoodName,
                 l.QtyTon, l.QtyBag, l.PricePerTon, l.NetPricePerTon, l.LineAmount,
                 l.IsGiveaway, l.LoadSequence, l.MasterQty, l.ChildQty,
                 CAST(NULL AS DECIMAL(12,3)) AS SalesMasterQty,
                 CAST(NULL AS DECIMAL(12,3)) AS SalesChildQty,
                 l.RefControlTicketNo, l.IsControlTicketDrawn, l.GiveawayApprovalStatus,
                 (SELECT TOP 1 g0.GoodGroupID FROM dbo.EMGood g0 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g0.GoodID) = l.GoodId) AS GoodGroupId
          FROM wf.SalesOrderLine l
          JOIN wf.SalesOrder o WITH (NOLOCK) ON o.Id = l.SoId
          WHERE o.TripId IN (${idList}) AND o.Status NOT IN ('CANCELLED', 'DELETED')`),

        // ฝั่งที่ยืนยันแล้ว ตัวเลขจริงอยู่ที่ dbo.SODT ส่วนสิ่งที่ WINSpeed ไม่มี
        // (ลำดับขึ้นของ · ตั๋วคุมที่อ้างถึง · สถานะอนุมัติของแถม) อยู่ที่ wf.SalesOrderLineExt
        readQuery(`
          SELECT e.TripId, 'CONFIRMED' AS MemberKind, CAST(d.SOID AS VARCHAR(50)) AS MemberId,
                 d.ListNo, d.GoodID AS GoodId, RTRIM(g.GoodCode) AS GoodCode, RTRIM(d.GoodName) AS GoodName,
                 CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3)) AS QtyTon,
                 CAST(ISNULL(d.GoodQty1, 0) AS DECIMAL(18,0)) AS QtyBag,
                 CAST(ISNULL(d.GoodPrice2, 0) AS DECIMAL(18,2)) AS PricePerTon,
                 le.NetPricePerTon,
                 CAST(ISNULL(d.GoodAmnt, 0) AS DECIMAL(18,2)) AS LineAmount,
                 ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
                 le.LoadSequence,
                 ISNULL(le.MasterQty, d.MasterQty) AS MasterQty,
                 ISNULL(le.ChildQty,  d.ChildQty)  AS ChildQty,
                 le.SalesMasterQty,
                 le.SalesChildQty,
                 le.RefControlTicketNo, le.IsControlTicketDrawn, le.GiveawayApprovalStatus,
                 g.GoodGroupID AS GoodGroupId
          FROM wf.SalesOrderExt e
          JOIN dbo.SODT d WITH (NOLOCK) ON d.SOID = (
            CASE 
              WHEN e.SOID IS NOT NULL 
               AND LTRIM(RTRIM(e.SOID)) NOT LIKE '%[^0-9]%' 
               AND LTRIM(RTRIM(e.SOID)) <> '' 
               AND (
                 LEN(LTRIM(RTRIM(e.SOID))) <= 9 
                 OR (LEN(LTRIM(RTRIM(e.SOID))) = 10 AND CAST(LTRIM(RTRIM(e.SOID)) AS BIGINT) <= 2147483647)
               )
              THEN CAST(LTRIM(RTRIM(e.SOID)) AS INT) 
              ELSE NULL 
            END
          ) AND d.DocuType = 103
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = d.SOID AND h.DocuType = 103
          LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
          LEFT JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = e.SOID AND le.ListNo = d.ListNo
          WHERE e.TripId IN (${idList}) AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')
          UNION ALL
          SELECT e.TripId, 'CONFIRMED', CAST(le.SOID AS VARCHAR(50)), le.ListNo, le.GiveawayGoodId, le.GiveawayGoodCode, le.GiveawayGoodName,
                 ${includeGiveawayQtyTon ? 'ISNULL(le.GiveawayQtyTon, CAST(0 AS DECIMAL(18,3)))' : 'CAST(0 AS DECIMAL(18,3))'}, CAST(le.GiveawayPieces AS DECIMAL(18,0)), CAST(0 AS DECIMAL(18,2)), le.NetPricePerTon,
                 CAST(0 AS DECIMAL(18,2)), le.IsGiveaway, le.LoadSequence, le.MasterQty, le.ChildQty,
                 le.SalesMasterQty,
                 le.SalesChildQty,
                 le.RefControlTicketNo, le.IsControlTicketDrawn, le.GiveawayApprovalStatus,
                 (SELECT TOP 1 g2.GoodGroupID FROM dbo.EMGood g2 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g2.GoodID) = le.GiveawayGoodId) AS GoodGroupId
          FROM wf.SalesOrderExt e WITH (NOLOCK)
          JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = e.SOID AND le.IsGiveaway = 1 AND le.GiveawayGoodId IS NOT NULL
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('e.SOID')} AND h.DocuType = 103
          WHERE e.TripId IN (${idList}) AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')${includeExcludedCutTicketLines ? `
          UNION ALL
          SELECT e.TripId, 'CONFIRMED', CAST(ct.SOID AS VARCHAR(50)), ct.ListNo, ct.ExcludedGoodId, ct.ExcludedGoodCode, ct.ExcludedGoodName,
                 ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(18,3))),
                 ISNULL(ct.ExcludedQtyBag, CAST(ROUND(ISNULL(ct.ExcludedQtyTon, 0) * 20, 0) AS DECIMAL(18,0))),
                 CAST(0 AS DECIMAL(18,2)), ct.NetPricePerTon,
                 CAST(0 AS DECIMAL(18,2)), CAST(0 AS BIT), ct.LoadSequence,
                 ISNULL(ct.MasterQty, ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))),
                 ISNULL(ct.ChildQty, CAST(0 AS DECIMAL(12,3))),
                 ct.SalesMasterQty, ct.SalesChildQty,
                 ct.RefControlTicketNo, ct.IsControlTicketDrawn, ct.GiveawayApprovalStatus,
                 (SELECT TOP 1 g3.GoodGroupID FROM dbo.EMGood g3 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g3.GoodID) = ct.ExcludedGoodId) AS GoodGroupId
          FROM wf.SalesOrderExt e WITH (NOLOCK)
          JOIN wf.SalesOrderLineExt ct WITH (NOLOCK) ON ct.SOID = e.SOID
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('e.SOID')} AND h.DocuType = 103
          WHERE e.TripId IN (${idList}) AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')
            AND ISNULL(ct.IsGiveaway, 0) = 0
            AND (ISNULL(ct.IsCouponDrawn, 0) = 1 OR ISNULL(ct.IsControlTicketDrawn, 0) = 1)
            AND ct.ExcludedGoodId IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM dbo.SODT d2 WITH (NOLOCK)
              WHERE d2.SOID = ${safeIntFromVarchar('ct.SOID')} AND d2.ListNo = ct.ListNo AND d2.DocuType = 103
            )` : ''}`),

        // สถานะรถจาก WGHD — 1 ลงทะเบียน · 2 กำลังโหลด · 3 ชั่งออกแล้ว
        readQuery(weighSql, { tripStartDate: bs.inputs.tripStartDate }),

        // คำขอแก้ไขที่ยังรออนุมัติ (เฟส 5) — ตัวที่ Hold รถต้องเด่นบนกระดาน
        // คนคุมลานต้องเห็นก่อนสั่งขึ้นของ ไม่ใช่ไปรู้เอาตอนรถจอดรอ
        readQuery(holdSql, { tripStartUtc: bs.inputs.tripStartUtc }),

        readQuery(`
          SELECT a.*, ru.DisplayName AS RequestedByName, au.DisplayName AS ApprovedByName,
                 CASE WHEN a.CreatedAt >= @tripStartUtc THEN 1 ELSE 0 END AS WindowEligible
          FROM wf.TripMultiCustomerApproval a
          LEFT JOIN wf.AppUser ru ON ru.Id = a.RequestedBy
          LEFT JOIN wf.AppUser au ON au.Id = a.ApprovedBy
          WHERE a.Status <> 'CANCELLED' AND a.TripId IN (${idList})
          ORDER BY a.Id DESC
        `, { tripStartUtc: bs.inputs.tripStartUtc }),

        getMinCustomersThreshold()
      ]);

      // An old or undated child may still determine whether a truck is held,
      // approved or weighed. Silently removing it would produce a false state;
      // returning it would expose history outside the configured window. Fail
      // closed until the affected trip has been reviewed instead.
      for (const rows of [weighRes.recordset, holdRes.recordset, tripApprovalsRes.recordset]) {
        if ((rows || []).some(row => Number(row.WindowEligible) !== 1)) {
          throw Object.assign(
            new Error('ไม่สามารถแสดงกระดานเที่ยวได้ เนื่องจากข้อมูลชั่ง คำขอ หรือการอนุมัติอยู่นอกช่วงข้อมูลหรือมีข้อมูลไม่ครบ กรุณาติดต่อผู้ดูแลเพื่อตรวจสอบ'),
            { status: 409, code: 'TRIP_HISTORY_OUTSIDE_DATA_WINDOW' }
          );
        }
        for (const row of rows || []) delete row.WindowEligible;
      }
    }

    const appRowsByTrip = new Map();
    for (const row of (tripApprovalsRes.recordset || [])) {
      const k = String(row.TripId);
      if (!appRowsByTrip.has(k)) appRowsByTrip.set(k, []);
      appRowsByTrip.get(k).push(row);
    }

    const members   = camelizeRows(membersRes.recordset || []);
    const allLines  = camelizeRows([...(draftLinesRes.recordset || []), ...(confLinesRes.recordset || [])]);
    // the NET floor gives the rebate per ton away (price − NET); owner 2026-10-09: salespeople see a colour only
    if (!canViewAllRebateAmounts(req.user)) for (const l of allLines) l.netPricePerTon = null;
    const weighRows = camelizeRows(weighRes.recordset || []);

    const key = (kind, id) => kind + '#' + String(id);
    const computeLineAmt = (l) => {
      if (l.isGiveaway) return 0;
      const amt = Number(l.lineAmount);
      if (Number.isFinite(amt) && amt > 0) return amt;
      return Number(l.qtyTon || 0) * Number(l.pricePerTon || 0);
    };

    const linesBy = new Map();
    for (const l of allLines) {
      const gwMeta = resolveGiveawayDisplayMeta(l);
      l.goodGroupId = gwMeta.goodGroupId;
      l.isFertilizerGiveaway = gwMeta.isFertilizerGiveaway;
      l.giveawayUnit = gwMeta.giveawayUnit;
      const k = key(l.memberKind, l.memberId);
      if (!linesBy.has(k)) linesBy.set(k, []);
      linesBy.get(k).push(l);
    }
    const weighBy = new Map();
    for (const w of weighRows) {
      const k = key('CONFIRMED', w.memberId);
      if (!weighBy.has(k)) weighBy.set(k, []);
      weighBy.get(k).push(w);
    }
    // ⚠ ห้ามใช้ค่าดิบจาก driver เป็นคีย์ Map
    //
    // บน Windows แอปต่อ SQL Server ด้วย msnodesqlv8 ซึ่งคืน wf.SalesTrip.TripId
    // มาเป็น **สตริง** ส่วนบน Linux (Docker) ใช้ tedious ซึ่งคืนมาเป็น
    // **ตัวเลข** ทั้งที่คอลัมน์เป็น int เหมือนกัน ถ้าเอาค่าดิบมาเป็นคีย์
    // กระดานจะว่างเปล่าบนแพลตฟอร์มหนึ่งแต่ปกติดีอีกแพลตฟอร์มหนึ่ง
    // แปลงเป็นสตริงทั้งสองฝั่งเสมอ
    const tripKey = (v) => String(v);
    // คำขอค้างจับคู่กับใบจองด้วย SOID (สตริงทั้งคู่)
    const reqBy = new Map();
    for (const q of camelizeRows(holdRes.recordset || [])) {
      const k = key('CONFIRMED', q.memberId);
      if (!reqBy.has(k)) reqBy.set(k, []);
      reqBy.get(k).push(q);
    }

    const membersByTrip = new Map();
    for (const m of members) {
      const k = tripKey(m.tripId);
      if (!membersByTrip.has(k)) membersByTrip.set(k, []);
      membersByTrip.get(k).push(m);
    }

    // เฟสของทั้งเที่ยว = ขั้นที่ช้าที่สุดในบรรดาใบทั้งหมด
    // รถคันเดียวมีหลาย SO เที่ยวจะยังไม่ถือว่าออก จนกว่าจะชั่งออกครบทุกใบ
    // Status กลับมาเป็นสตริง ต้อง Number() ก่อนเทียบเสมอ
    const tripPhase = (rows, memberCount) => {
      if (rows.length === 0) return { phase: 'PLANNED', label: 'ยังไม่เข้าชั่ง' };
      const st = rows.map(r => Number(r.status));
      if (st.every(s => s === 3) && rows.length >= memberCount) return { phase: 'SHIPPED', label: 'ชั่งออกครบทุกใบ' };
      if (st.some(s => s === 2)) return { phase: 'LOADING', label: 'กำลังโหลดสินค้า' };
      if (st.some(s => s === 1)) return { phase: 'REGISTERED', label: 'รถลงทะเบียนแล้ว' };
      return { phase: 'PARTIAL', label: 'ชั่งออกบางส่วน' };
    };

    const bookingWorkflowMeta = (m, fallbackTruckTypeId = null) => {
      const deliveryNo = m.deliveryNo || null;
      const deliverySoid = m.deliverySOID != null ? Number(m.deliverySOID) : null;
      const aiNo = m.aiNo || null;
      const pkgStatus = m.pkgStatus || null;
      const isLoaded = Boolean(m.isLoaded);
      const workflowStatus = isLoaded
        ? 'LOADED'
        : (pkgStatus === 'Y' || Boolean(deliveryNo))
          ? 'PICKING'
          : (m.status === 'PENDING_APPROVAL' || !aiNo)
            ? 'PENDING_APPROVAL'
            : 'CONFIRMED';
      return {
        pkgStatus,
        isLoaded,
        aiNo,
        deliveryNo,
        deliverySoid,
        truckTypeId: m.truckTypeId || fallbackTruckTypeId || null,
        workflowStatus,
      };
    };

    const tripCards = trips.map(t => {
      const mem = membersByTrip.get(tripKey(t.tripId)) || [];
      if (includeStandalone103 && mem.length === 0) {
        return null;
      }
      const tripWeigh = [];
      const tripReqs = [];
      const byCust = new Map();
      let plannedTon = 0;
      let giveawayTon = 0;
      let plannedAmt = 0;

      for (const m of mem) {
        const lines = (linesBy.get(key(m.memberKind, m.memberId)) || [])
          .sort((a, b) => (a.loadSequence ?? 9999) - (b.loadSequence ?? 9999) || a.listNo - b.listNo);
        const w = weighBy.get(key(m.memberKind, m.memberId)) || [];
        tripWeigh.push(...w);
        const reqs = reqBy.get(key(m.memberKind, m.memberId)) || [];
        tripReqs.push(...reqs);

        const bookingTon = lines.reduce((s, l) => s + Number(l.qtyTon || 0), 0);
        const bookingAmt = lines.reduce((s, l) => s + computeLineAmt(l), 0);
        plannedTon  += bookingTon;
        plannedAmt  += bookingAmt;
        giveawayTon += lines.filter(l => l.isGiveaway).reduce((s, l) => s + Number(l.qtyTon || 0), 0);

        const ck = getCustomerGroupKey(m) || '-';
        const baseCustCode = getBaseCustCode(m.custCode);
        const rawCustCode = String(m.custCode || '').trim().toUpperCase();
        const isPrimaryBranch = !!baseCustCode && rawCustCode === baseCustCode;
        if (!byCust.has(ck)) {
          byCust.set(ck, {
            custId: baseCustCode || m.custId,
            custCode: baseCustCode || m.custCode || null,
            custName: m.custName,
            _hasPrimaryName: isPrimaryBranch && !!m.custName,
            bookings: [],
          });
        } else if (isPrimaryBranch && m.custName && !byCust.get(ck)._hasPrimaryName) {
          byCust.get(ck).custName = m.custName;
          byCust.get(ck)._hasPrimaryName = true;
        }
        const bookingSplitSpecified = Boolean(m.draftSplitSpecified || m.extSplitSpecified || m.splitSpecified);
        if (m.memberKind === 'DRAFT') {
          for (const l of lines) {
            const physical = !l.isGiveaway || Boolean(l.isFertilizerGiveaway);
            l.salesMasterQty = (bookingSplitSpecified && physical) ? (l.masterQty ?? null) : null;
            l.salesChildQty = (bookingSplitSpecified && physical) ? (l.childQty ?? null) : null;
          }
        }
        const wfMeta = bookingWorkflowMeta(m, t.truckTypeId || null);
        const bookingTrace = extractTraceFields(m);
        byCust.get(ck).bookings.push({
          memberKind: m.memberKind,
          memberId: m.memberId,
          custId: m.custId || null,
          custCode: m.custCode || null,
          custName: m.custName || null,
          docuNo: m.docuNo,
          docuDate: m.docuDate || null,
          docuType: m.docuType ?? null,
          soPrefix: m.soPrefix,
          status: m.status,
          soid: m.soid,
          deliveryDate: m.deliveryDate,
          splitSpecified: bookingSplitSpecified,
          isPromoZeroControlTicket: Boolean(m.draftPromoZero || m.extPromoZero),
          ...bookingTrace,
          ...wfMeta,
          totalTon: Number(bookingTon.toFixed(3)),
          totalAmt: Number(bookingAmt.toFixed(2)),
          weighing: w,
          pendingRequests: reqs,
          lines
        });
      }

      const weighingSummary = { ...tripPhase(tripWeigh, mem.length), rows: tripWeigh };
      if (warehouseQueue && weighingSummary.phase === 'SHIPPED') {
        return null;
      }

      const capacityTon  = Number(t.truckCapacityTon || 0);
      const tolerancePct = Number(t.tolerancePct ?? 5);
      const maxTon = capacityTon > 0 ? capacityTon : 0;

      const multiCustApproval = buildMultiCustTripSummary({
        members: mem,
        approvalRows: appRowsByTrip.get(tripKey(t.tripId)) || [],
        minCustomers: minCustThreshold,
      });

      const tripTrace = extractTraceFields(t, { isTrip: true });
      const { createdAtUtc: _tripCreatedAtUtc, ...tripBase } = t;
      const saleOwners = dedupeSaleOwners(
        mem.map(m => ({
          userId: m.salesUserId,
          empId: m.salesEmpId,
          empCode: m.salesEmpCode,
          displayName: m.salesName,
        })),
        tripTrace.createdByName
          ? { userId: tripTrace.createdByUserId, displayName: tripTrace.createdByName }
          : null
      );

      return {
        ...tripBase,
        ...tripTrace,
        createdBy: tripTrace.createdByUserId,
        updatedBy: tripTrace.updatedByUserId,
        saleOwners,
        isStandalone: false,
        totalAmt: Number(plannedAmt.toFixed(2)),
        capacity: {
          capacityTon,
          tolerancePct,
          maxTon: Number(maxTon.toFixed(3)),
          plannedTon: Number(plannedTon.toFixed(3)),
          giveawayTon: Number(giveawayTon.toFixed(3)),
          remainingTon: maxTon > 0 ? Number((maxTon - plannedTon).toFixed(3)) : null,
          usedPct: maxTon > 0 ? Number(((plannedTon / maxTon) * 100).toFixed(1)) : null,
          over: maxTon > 0 && plannedTon > maxTon
        },
        weighing: weighingSummary,
        // Hold เป็นจริงระหว่างที่คำขอยัง PENDING เท่านั้น
        // อนุมัติ/ปฏิเสธ/ถอน = จบการรอ รถไปต่อได้
        hold: {
          held: tripReqs.some(q => q.holdTruck),
          pendingCount: tripReqs.length,
          requests: tripReqs,
        },
        multiCustApproval,
        orderCount: mem.length,
        customers: Array.from(byCust.values()).map(({ _hasPrimaryName, ...c }) => c)
      };
    }).filter(Boolean);

    if (!includeStandalone103) {
      await enrichBoardCards(tripCards);
      return { data: tripCards };
    }

    const { legacyCutoffInput, legacyCutoffSql } = require('../services/legacy-cutoff');
    const effectiveScope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? effectiveScope : await getVisibleScope(actor);

    const standaloneDraftInputs = {
      tripStartUtc: bs.inputs.tripStartUtc,
      ...(rawDateFrom ? { stDateFrom: { type: sql.Date, value: rawDateFrom } } : {}),
      ...(rawDateTo ? { stDateTo: { type: sql.Date, value: rawDateTo } } : {}),
      ...(search ? { stSearch: { type: sql.NVarChar(100), value: `%${search}%` } } : {}),
    };
    const standaloneNativeInputs = {
      tripStartDate: bs.inputs.tripStartDate,
      ...(await legacyCutoffInput()),
      ...(rawDateFrom ? { stDateFrom: { type: sql.Date, value: rawDateFrom } } : {}),
      ...(rawDateTo ? { stDateTo: { type: sql.Date, value: rawDateTo } } : {}),
      ...(rawDocDateFrom ? { stDocDateFrom: { type: sql.Date, value: rawDocDateFrom } } : {}),
      ...(search ? { stSearch: { type: sql.NVarChar(100), value: `%${search}%` } } : {}),
    };

    const stDrEff = scopeFilter(effectiveScope, { userCol: 'so.SalesUserId', prefix: 'stDrEff' });
    const stDrAct = actor === req.user ? { sql: '1=1', inputs: {} } : scopeFilter(actorScope, { userCol: 'so.SalesUserId', prefix: 'stDrAct' });
    Object.assign(standaloneDraftInputs, stDrEff.inputs, stDrAct.inputs);

    const stNtEff = scopeFilter(effectiveScope, { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID', prefix: 'stNtEff' });
    const stNtAct = actor === req.user ? { sql: '1=1', inputs: {} } : scopeFilter(actorScope, { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID', prefix: 'stNtAct' });
    Object.assign(standaloneNativeInputs, stNtEff.inputs, stNtAct.inputs);

    const stNativeExtraCols = warehouseQueue
      ? `, hd.PkgStatus, NULLIF(RTRIM(ISNULL(hd.AppvDocuNo, '')), '') AS AiNo,
          ISNULL(ext.IsLoaded, 0) AS IsLoaded,
          del104.DeliverySOID, del104.DeliveryNo`
      : '';
    const stNativeApply = warehouseQueue
      ? `
        OUTER APPLY (
          SELECT TOP 1 s104.SOID AS DeliverySOID, RTRIM(s104.DocuNo) AS DeliveryNo
          FROM dbo.SOHD s104 WITH (NOLOCK)
          WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
            AND s104.CustID = hd.CustID AND s104.BrchID = hd.BrchID
            AND s104.RefNo = COALESCE(NULLIF(RTRIM(hd.AppvDocuNo), ''), hd.DocuNo)
          ORDER BY s104.SOID DESC
        ) del104
        LEFT JOIN ${wghdStatusBySoSql('@tripStartDate')} ws_out ON ws_out.SPID = hd.SOID`
      : '';
    const stNativeStatusFilter = warehouseQueue
      ? `
          AND ISNULL(hd.DocuStatus, '') <> 'C'
          AND ISNULL(hd.clearflag, '') <> 'Y'
          AND ext.WeighOutWeight IS NULL
          AND ${notControlTicketPlateSql('hd.TransRegistration')}
          AND ISNULL(ws_out.IsOut, 0) = 0
          AND (ISNULL(hd.DocuStatus, '') <> 'Y' OR ISNULL(hd.PkgStatus, '') = 'Y' OR ISNULL(ext.IsLoaded, 0) = 1)`
      : `
          AND ISNULL(hd.DocuStatus, '') NOT IN ('C', 'Y')
          AND NOT EXISTS (
            SELECT 1 FROM dbo.SOHD s104 WITH (NOLOCK)
            WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
              AND s104.RefNo = ISNULL(hd.AppvDocuNo, hd.DocuNo)
          )`;

    const [stDraftRes, stNativeRes] = await Promise.all([
      (!warehouseQueue && (!status || status === 'DRAFT')) ? readQuery(`
        SELECT CAST(so.Id AS VARCHAR(50)) AS MemberId, 'DRAFT' AS MemberKind,
               so.WfRef AS DocuNo, CAST(NULL AS DATETIME) AS DocuDate, 0 AS DocuType,
               so.CreatedAt, so.UpdatedAt, so.SoPrefix, so.CustId, RTRIM(cu.CustCode) AS CustCode, so.CustName,
               'DRAFT' AS Status, so.DeliveryDate, so.PickupDueDate, RTRIM(so.TruckPlate) AS TruckPlate,
               ISNULL(so.PSling, 0) AS PreSlingRequired, ISNULL(so.NoTruckRequired, 0) AS NoTruckRequired,
               ISNULL(so.SplitSpecified, 0) AS SplitSpecified,
               ${hasPromoZeroDraft ? 'ISNULL(so.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
               so.SalesUserId,
               COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
               RTRIM(eSale.EmpCode) AS SalesEmpCode,
               eSale.EmpID AS SalesEmpId,
               so.EnteredByUserId,
               uEnt.DisplayName AS CreatedByName,
               so.EnteredActorUserId,
               uEntAct.DisplayName AS CreatedByActorName,
               so.UpdatedBy,
               uUpd.DisplayName AS UpdatedByName,
               so.UpdatedActorUserId,
               uUpdAct.DisplayName AS UpdatedByActorName,
               CAST(NULL AS INT) AS SOID
        FROM wf.SalesOrder so WITH (NOLOCK)
        LEFT JOIN dbo.EMCust cu WITH (NOLOCK) ON cu.CustID = CASE
          WHEN so.CustId IS NOT NULL AND LTRIM(RTRIM(so.CustId)) <> '' AND LTRIM(RTRIM(so.CustId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(so.CustId))) <= 9
          THEN CAST(LTRIM(RTRIM(so.CustId)) AS INT) ELSE NULL END
        LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = so.SalesUserId
        LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = CASE
          WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
          THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END
        LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = so.EnteredByUserId
        LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = so.EnteredActorUserId
        LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = so.UpdatedBy
        LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = so.UpdatedActorUserId
        WHERE so.TripId IS NULL
          AND so.Status NOT IN ('CANCELLED', 'DELETED')
          AND so.CreatedAt >= @tripStartUtc
          AND ${stDrEff.sql} AND ${stDrAct.sql}
          ${rawDateFrom ? 'AND so.PickupDueDate >= @stDateFrom' : ''}
          ${rawDateTo ? 'AND so.PickupDueDate <= @stDateTo' : ''}
          ${search ? 'AND (so.WfRef LIKE @stSearch OR so.CustName LIKE @stSearch OR cu.CustCode LIKE @stSearch OR so.TruckPlate LIKE @stSearch)' : ''}
        ORDER BY ISNULL(so.PickupDueDate, '9999-12-31'), so.CreatedAt DESC
      `, standaloneDraftInputs) : Promise.resolve({ recordset: [] }),

      (!status || status === 'CONFIRMED') ? readQuery(`
        SELECT TOP ${warehouseQueue ? 500 : 200}
               CAST(hd.SOID AS VARCHAR(50)) AS MemberId, 'CONFIRMED' AS MemberKind,
               RTRIM(hd.DocuNo) AS DocuNo, hd.DocuDate, hd.DocuType,
               ISNULL(ext.CreatedAt, CAST(hd.DocuDate AS DATETIME2)) AS CreatedAt,
               ext.UpdatedAt,
               ISNULL(ext.SoPrefix, CASE WHEN LEFT(hd.DocuNo, 2) = 'AI' THEN 'AI' WHEN LEFT(hd.DocuNo, 1) IN ('I', 'K') THEN LEFT(hd.DocuNo, 1) ELSE 'W' END) AS SoPrefix,
               CAST(hd.CustID AS VARCHAR(20)) AS CustId, RTRIM(cu.CustCode) AS CustCode, RTRIM(hd.CustName) AS CustName,
               'CONFIRMED' AS Status, ext.DeliveryDate, ext.PickupDueDate, RTRIM(hd.TransRegistration) AS TruckPlate,
               ISNULL(ext.PSling, 0) AS PreSlingRequired, ISNULL(ext.NoTruckRequired, 0) AS NoTruckRequired,
               ISNULL(ext.SplitSpecified, 0) AS SplitSpecified,
               ${hasPromoZeroExt ? 'ISNULL(ext.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
               ext.SalesUserId,
               COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
               RTRIM(eSale.EmpCode) AS SalesEmpCode,
               COALESCE(eSale.EmpID, hd.EmpID) AS SalesEmpId,
               ext.EnteredByUserId,
               uEnt.DisplayName AS CreatedByName,
               ext.EnteredActorUserId,
               uEntAct.DisplayName AS CreatedByActorName,
               ext.UpdatedBy,
               uUpd.DisplayName AS UpdatedByName,
               ext.UpdatedActorUserId,
               uUpdAct.DisplayName AS UpdatedByActorName,
               hd.SOID${stNativeExtraCols}
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
        LEFT JOIN dbo.EMCust cu WITH (NOLOCK) ON cu.CustID = hd.CustID
        LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = ext.SalesUserId
        LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
          CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
               THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
          hd.EmpID
        )
        LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = ext.EnteredByUserId
        LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = ext.EnteredActorUserId
        LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = ext.UpdatedBy
        LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = ext.UpdatedActorUserId${stNativeApply}
        WHERE hd.DocuType = 103
          AND hd.DocuDate >= @tripStartDate
          AND ${legacyCutoffSql('hd')}
          AND ISNULL(ext.IsDeleted, 0) = 0
          AND ext.TripId IS NULL
          ${hasReservedSoid ? 'AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)' : ''}${stNativeStatusFilter}
          AND ${stNtEff.sql} AND ${stNtAct.sql}
          ${rawDateFrom ? 'AND ext.PickupDueDate >= @stDateFrom' : ''}
          ${rawDateTo ? 'AND ext.PickupDueDate <= @stDateTo' : ''}
          ${rawDocDateFrom ? 'AND hd.DocuDate >= @stDocDateFrom' : ''}
          ${search ? 'AND (hd.DocuNo LIKE @stSearch OR hd.CustName LIKE @stSearch OR cu.CustCode LIKE @stSearch OR hd.TransRegistration LIKE @stSearch)' : ''}
        ORDER BY ISNULL(ext.PickupDueDate, '9999-12-31'), hd.DocuDate DESC, hd.SOID DESC
      `, standaloneNativeInputs) : Promise.resolve({ recordset: [] }),
    ]);

    const stDraftRows = camelizeRows(stDraftRes.recordset || []);
    const stNativeRows = camelizeRows(stNativeRes.recordset || []);
    const stDraftIds = stDraftRows.map(r => Number(r.memberId)).filter(Number.isInteger);
    const stNativeIds = stNativeRows.map(r => Number(r.soid || r.memberId)).filter(Number.isInteger);
    const stDeliveryToBooking = new Map();
    const stWeighCheckIds = [...new Set([
      ...stNativeIds,
      ...stNativeRows.map(r => {
        const dlv = Number(r.deliverySOID);
        if (Number.isInteger(dlv) && dlv > 0) {
          stDeliveryToBooking.set(String(dlv), String(r.memberId));
          return dlv;
        }
        return null;
      }).filter(Boolean),
    ])];
    const stHoldSoidStrs = [...new Set([
      ...stNativeIds.map(id => `'${id}'`),
      ...Array.from(stDeliveryToBooking.keys()).map(id => `'${id}'`),
    ])];

    const [includeExcludedStandaloneLines, includeGiveawayQtyTonStandalone] = stNativeIds.length
      ? await Promise.all([hasExcludedCutTicketColumns(), hasGiveawayQtyTonColumn()])
      : [false, false];
    const [stDraftLinesRes, stNativeLinesRes, stWeighRes, stHoldRes] = await Promise.all([
      stDraftIds.length ? readQuery(`
        SELECT 'DRAFT' AS MemberKind, CAST(l.SoId AS VARCHAR(50)) AS MemberId,
               l.LineNum AS ListNo, l.GoodId, l.GoodCode, l.GoodName,
               l.QtyTon, l.QtyBag, l.PricePerTon, l.NetPricePerTon, l.LineAmount,
               l.IsGiveaway, l.LoadSequence, l.MasterQty, l.ChildQty,
               CAST(NULL AS DECIMAL(12,3)) AS SalesMasterQty,
               CAST(NULL AS DECIMAL(12,3)) AS SalesChildQty,
               l.RefControlTicketNo, l.IsControlTicketDrawn, l.GiveawayApprovalStatus,
               (SELECT TOP 1 g0.GoodGroupID FROM dbo.EMGood g0 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g0.GoodID) = l.GoodId) AS GoodGroupId
        FROM wf.SalesOrderLine l WITH (NOLOCK)
        WHERE l.SoId IN (${stDraftIds.join(',')})
      `) : Promise.resolve({ recordset: [] }),

      stNativeIds.length ? readQuery(`
        SELECT 'CONFIRMED' AS MemberKind, CAST(d.SOID AS VARCHAR(50)) AS MemberId,
               d.ListNo, d.GoodID AS GoodId, RTRIM(g.GoodCode) AS GoodCode, RTRIM(d.GoodName) AS GoodName,
               CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3)) AS QtyTon,
               CAST(ISNULL(d.GoodQty1, 0) AS DECIMAL(18,0)) AS QtyBag,
               CAST(ISNULL(d.GoodPrice2, 0) AS DECIMAL(18,2)) AS PricePerTon,
               le.NetPricePerTon,
               CAST(ISNULL(d.GoodAmnt, 0) AS DECIMAL(18,2)) AS LineAmount,
               ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
               le.LoadSequence,
               ISNULL(le.MasterQty, d.MasterQty) AS MasterQty,
               ISNULL(le.ChildQty, d.ChildQty) AS ChildQty,
               le.SalesMasterQty,
               le.SalesChildQty,
               le.RefControlTicketNo, le.IsControlTicketDrawn, le.GiveawayApprovalStatus,
               g.GoodGroupID AS GoodGroupId
        FROM dbo.SODT d WITH (NOLOCK)
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
        LEFT JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = CONVERT(VARCHAR(50), d.SOID) AND le.ListNo = d.ListNo
        WHERE d.DocuType = 103 AND d.SOID IN (${stNativeIds.join(',')})
        UNION ALL
        SELECT 'CONFIRMED', CAST(le.SOID AS VARCHAR(50)), le.ListNo, le.GiveawayGoodId, le.GiveawayGoodCode, le.GiveawayGoodName,
               ${includeGiveawayQtyTonStandalone ? 'ISNULL(le.GiveawayQtyTon, CAST(0 AS DECIMAL(18,3)))' : 'CAST(0 AS DECIMAL(18,3))'}, CAST(le.GiveawayPieces AS DECIMAL(18,0)), CAST(0 AS DECIMAL(18,2)), le.NetPricePerTon,
               CAST(0 AS DECIMAL(18,2)), le.IsGiveaway, le.LoadSequence, le.MasterQty, le.ChildQty,
               le.SalesMasterQty,
               le.SalesChildQty,
               le.RefControlTicketNo, le.IsControlTicketDrawn, le.GiveawayApprovalStatus,
               (SELECT TOP 1 g2.GoodGroupID FROM dbo.EMGood g2 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g2.GoodID) = le.GiveawayGoodId) AS GoodGroupId
        FROM wf.SalesOrderLineExt le WITH (NOLOCK)
        WHERE le.IsGiveaway = 1 AND le.GiveawayGoodId IS NOT NULL AND le.SOID IN (${stNativeIds.map(id => `'${id}'`).join(',')})${includeExcludedStandaloneLines ? `
        UNION ALL
        SELECT 'CONFIRMED', CAST(ct.SOID AS VARCHAR(50)), ct.ListNo, ct.ExcludedGoodId, ct.ExcludedGoodCode, ct.ExcludedGoodName,
               ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(18,3))),
               ISNULL(ct.ExcludedQtyBag, CAST(ROUND(ISNULL(ct.ExcludedQtyTon, 0) * 20, 0) AS DECIMAL(18,0))),
               CAST(0 AS DECIMAL(18,2)), ct.NetPricePerTon,
               CAST(0 AS DECIMAL(18,2)), CAST(0 AS BIT), ct.LoadSequence,
               ISNULL(ct.MasterQty, ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))),
               ISNULL(ct.ChildQty, CAST(0 AS DECIMAL(12,3))),
               ct.SalesMasterQty, ct.SalesChildQty,
               ct.RefControlTicketNo, ct.IsControlTicketDrawn, ct.GiveawayApprovalStatus,
               (SELECT TOP 1 g3.GoodGroupID FROM dbo.EMGood g3 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g3.GoodID) = ct.ExcludedGoodId) AS GoodGroupId
        FROM wf.SalesOrderLineExt ct WITH (NOLOCK)
        WHERE ISNULL(ct.IsGiveaway, 0) = 0
          AND (ISNULL(ct.IsCouponDrawn, 0) = 1 OR ISNULL(ct.IsControlTicketDrawn, 0) = 1)
          AND ct.ExcludedGoodId IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM dbo.SODT d2 WITH (NOLOCK)
            WHERE CONVERT(VARCHAR(50), d2.SOID) = ct.SOID AND d2.ListNo = ct.ListNo AND d2.DocuType = 103
          )
          AND ct.SOID IN (${stNativeIds.map(id => `'${id}'`).join(',')})` : ''}
      `) : Promise.resolve({ recordset: [] }),

      stWeighCheckIds.length ? readQuery(`
        SELECT CAST(w.SPID AS VARCHAR(50)) AS MemberId,
               w.Id, w.CarNo, w.DateReg, w.Status, w.WGType,
               w.WeightIn, w.WeightOut, w.WeightNet, w.TONNet, w.DocuNo, w.MoveBill
        FROM dbo.WGHD w WITH (NOLOCK)
        WHERE w.SPID IN (${stWeighCheckIds.join(',')})
          AND w.DateReg >= @tripStartDate
          AND (w.WGType = 'SO' OR w.WGType IS NULL OR LTRIM(RTRIM(w.WGType)) = '')
      `, { tripStartDate: bs.inputs.tripStartDate }) : Promise.resolve({ recordset: [] }),

      stHoldSoidStrs.length ? readQuery(`
        SELECT r.Id, r.SOID AS MemberId, r.TripId, r.StageAtRequest, ${reqTypeExpr} AS RequestType, r.ReasonCode,
               r.ReasonDetail, r.HoldTruck, r.RequestedAt,
               rs.ReasonText, u.DisplayName AS RequestedByName
        FROM wf.EditRequest r WITH (NOLOCK)
        LEFT JOIN wf.EditReason rs WITH (NOLOCK) ON rs.ReasonCode = r.ReasonCode
        LEFT JOIN wf.AppUser  u  WITH (NOLOCK) ON u.Id = r.RequestedBy
        WHERE r.Status = 'PENDING' AND r.SOID IN (${stHoldSoidStrs.join(',')})
      `) : Promise.resolve({ recordset: [] }),
    ]);

    const stLines = camelizeRows([...(stDraftLinesRes.recordset || []), ...(stNativeLinesRes.recordset || [])]);
    if (!canViewAllRebateAmounts(req.user)) for (const l of stLines) l.netPricePerTon = null;
    const stLinesBy = new Map();
    for (const l of stLines) {
      const gwMeta = resolveGiveawayDisplayMeta(l);
      l.goodGroupId = gwMeta.goodGroupId;
      l.isFertilizerGiveaway = gwMeta.isFertilizerGiveaway;
      l.giveawayUnit = gwMeta.giveawayUnit;
      const k = key(l.memberKind, l.memberId);
      if (!stLinesBy.has(k)) stLinesBy.set(k, []);
      stLinesBy.get(k).push(l);
    }
    const stWeighBy = new Map();
    for (const w of camelizeRows(stWeighRes.recordset || [])) {
      const bookingId = stDeliveryToBooking.get(String(w.memberId)) || String(w.memberId);
      const k = key('CONFIRMED', bookingId);
      if (!stWeighBy.has(k)) stWeighBy.set(k, []);
      stWeighBy.get(k).push(w);
    }
    const stReqBy = new Map();
    for (const q of camelizeRows(stHoldRes.recordset || [])) {
      const bookingId = stDeliveryToBooking.get(String(q.memberId)) || String(q.memberId);
      const k = key('CONFIRMED', bookingId);
      if (!stReqBy.has(k)) stReqBy.set(k, []);
      stReqBy.get(k).push(q);
    }

    const stGroups = new Map();
    for (const row of [...stDraftRows, ...stNativeRows]) {
      const rawPlate = String(row.truckPlate || '').trim();
      const cleanPlate = !rawPlate || ['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ'].includes(rawPlate) ? null : rawPlate;
      const dueStr = row.pickupDueDate ? new Date(row.pickupDueDate).toISOString().slice(0, 10) : '';
      const docStr = row.docuDate ? new Date(row.docuDate).toISOString().slice(0, 10) : '';
      const gKey = (cleanPlate && !isControlTicketPlate(cleanPlate))
        ? `${row.status}::PLATE::${cleanPlate}::${dueStr || docStr}`
        : `${row.status}::BILL::${row.memberKind}:${row.memberId}`;
      if (!stGroups.has(gKey)) {
        stGroups.set(gKey, {
          gKey,
          status: row.status,
          transRegistration: cleanPlate,
          pickupDueDate: dueStr || null,
          createdAt: row.createdAt || row.docuDate || null,
          preSlingRequired: Boolean(row.preSlingRequired),
          rows: [],
        });
      }
      const g = stGroups.get(gKey);
      g.rows.push(row);
      if (row.preSlingRequired) g.preSlingRequired = true;
      if (row.createdAt && (!g.createdAt || new Date(row.createdAt) > new Date(g.createdAt))) g.createdAt = row.createdAt;
    }

    const standaloneCards = Array.from(stGroups.values()).map(g => {
      const byCust = new Map();
      const tripWeigh = [];
      const groupReqs = [];
      let plannedTon = 0;
      let giveawayTon = 0;
      let plannedAmt = 0;

      for (const m of g.rows) {
        const lines = (stLinesBy.get(key(m.memberKind, m.memberId)) || [])
          .sort((a, b) => (a.loadSequence ?? 9999) - (b.loadSequence ?? 9999) || a.listNo - b.listNo);
        const w = m.memberKind === 'CONFIRMED' ? (stWeighBy.get(key('CONFIRMED', m.memberId)) || []) : [];
        tripWeigh.push(...w);
        const reqs = m.memberKind === 'CONFIRMED' ? (stReqBy.get(key('CONFIRMED', m.memberId)) || []) : [];
        groupReqs.push(...reqs);

        const bookingTon = lines.reduce((s, l) => s + Number(l.qtyTon || 0), 0);
        const bookingAmt = lines.reduce((s, l) => s + computeLineAmt(l), 0);
        plannedTon += bookingTon;
        plannedAmt += bookingAmt;
        giveawayTon += lines.filter(l => l.isGiveaway).reduce((s, l) => s + Number(l.qtyTon || 0), 0);

        const ck = getCustomerGroupKey(m) || '-';
        const baseCustCode = getBaseCustCode(m.custCode);
        const rawCustCode = String(m.custCode || '').trim().toUpperCase();
        const isPrimaryBranch = !!baseCustCode && rawCustCode === baseCustCode;
        if (!byCust.has(ck)) {
          byCust.set(ck, {
            custId: baseCustCode || m.custId,
            custCode: baseCustCode || m.custCode || null,
            custName: m.custName,
            _hasPrimaryName: isPrimaryBranch && !!m.custName,
            bookings: [],
          });
        } else if (isPrimaryBranch && m.custName && !byCust.get(ck)._hasPrimaryName) {
          byCust.get(ck).custName = m.custName;
          byCust.get(ck)._hasPrimaryName = true;
        }
        const bookingSplitSpecified = Boolean(m.splitSpecified);
        if (m.memberKind === 'DRAFT') {
          for (const l of lines) {
            const physical = !l.isGiveaway || Boolean(l.isFertilizerGiveaway);
            l.salesMasterQty = (bookingSplitSpecified && physical) ? (l.masterQty ?? null) : null;
            l.salesChildQty = (bookingSplitSpecified && physical) ? (l.childQty ?? null) : null;
          }
        }
        const wfMeta = bookingWorkflowMeta(m);
        const stTrace = extractTraceFields(m);
        byCust.get(ck).bookings.push({
          memberKind: m.memberKind,
          memberId: m.memberId,
          custId: m.custId || null,
          custCode: m.custCode || null,
          custName: m.custName || null,
          docuNo: m.docuNo,
          docuDate: m.docuDate || null,
          docuType: m.docuType ?? null,
          soPrefix: m.soPrefix,
          status: m.status,
          soid: m.soid,
          deliveryDate: m.deliveryDate,
          splitSpecified: bookingSplitSpecified,
          isPromoZeroControlTicket: Boolean(m.isPromoZeroControlTicket),
          ...stTrace,
          ...wfMeta,
          totalTon: Number(bookingTon.toFixed(3)),
          totalAmt: Number(bookingAmt.toFixed(2)),
          weighing: w,
          pendingRequests: reqs,
          lines,
        });
      }

      const weighingSummary = { ...tripPhase(tripWeigh, g.rows.length), rows: tripWeigh };
      if (warehouseQueue && weighingSummary.phase === 'SHIPPED') {
        return null;
      }

      const stTraces = g.rows.map(m => extractTraceFields(m));
      const primaryCreatedTrace = stTraces.find(tr => tr.createdByName || tr.createdAt) || stTraces[0] || extractTraceFields(null);
      const latestUpdatedTrace = stTraces
        .filter(tr => tr.updatedByName && tr.updatedAt)
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())[0] || null;
      const stSaleOwners = dedupeSaleOwners(
        g.rows.map(m => ({
          userId: m.salesUserId,
          empId: m.salesEmpId,
          empCode: m.salesEmpCode,
          displayName: m.salesName,
        }))
      );

      return {
        tripId: `STANDALONE:${g.gKey}`,
        tripCode: '',
        transRegistration: g.transRegistration,
        driverName: null,
        status: g.status,
        pickupDueDate: g.pickupDueDate,
        preSlingRequired: g.preSlingRequired,
        tripRemark: null,
        createdBy: primaryCreatedTrace.createdByUserId,
        createdByUserId: primaryCreatedTrace.createdByUserId,
        createdByName: primaryCreatedTrace.createdByName,
        createdByActorUserId: primaryCreatedTrace.createdByActorUserId,
        createdByActorName: primaryCreatedTrace.createdByActorName,
        createdAt: primaryCreatedTrace.createdAt || g.createdAt,
        updatedBy: latestUpdatedTrace?.updatedByUserId ?? null,
        updatedByUserId: latestUpdatedTrace?.updatedByUserId ?? null,
        updatedByName: latestUpdatedTrace?.updatedByName ?? null,
        updatedByActorUserId: latestUpdatedTrace?.updatedByActorUserId ?? null,
        updatedByActorName: latestUpdatedTrace?.updatedByActorName ?? null,
        updatedAt: latestUpdatedTrace?.updatedAt ?? null,
        saleOwners: stSaleOwners,
        isStandalone: true,
        totalAmt: Number(plannedAmt.toFixed(2)),
        capacity: {
          capacityTon: 0,
          tolerancePct: 5,
          maxTon: 0,
          plannedTon: Number(plannedTon.toFixed(3)),
          giveawayTon: Number(giveawayTon.toFixed(3)),
          remainingTon: null,
          usedPct: null,
          over: false,
        },
        weighing: weighingSummary,
        hold: {
          held: groupReqs.some(q => q.holdTruck),
          pendingCount: groupReqs.length,
          requests: groupReqs,
        },
        orderCount: g.rows.length,
        customers: Array.from(byCust.values()).map(({ _hasPrimaryName, ...c }) => c),
      };
    }).filter(Boolean);

    const toIsoDateKey = (v) => {
      if (!v) return '9999-12-31';
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? '9999-12-31' : v.toISOString().slice(0, 10);
      const s = String(v).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
      const parsed = new Date(s);
      return Number.isNaN(parsed.getTime()) ? '9999-12-31' : parsed.toISOString().slice(0, 10);
    };
    const sortKeyDue = (row) => toIsoDateKey(row.pickupDueDate);
    const sortKeyCreated = (row) => {
      if (row.createdAt) return new Date(row.createdAt).getTime() || 0;
      const dates = (row.customers || []).flatMap(c => (c.bookings || []).map(b => b.createdAt || b.docuDate)).filter(Boolean);
      return dates.length ? Math.max(...dates.map(d => new Date(d).getTime() || 0)) : 0;
    };

    const combined = [...tripCards, ...standaloneCards].sort((a, b) => {
      const da = sortKeyDue(a);
      const db = sortKeyDue(b);
      if (da !== db) return da.localeCompare(db);
      return sortKeyCreated(b) - sortKeyCreated(a);
    });
    await enrichBoardCards(combined);

    return { data: combined };
    }, { ttl: TRIPS_BOARD_TTL_MS, staleMs: TRIPS_BOARD_STALE_MS, force: bypassBoardCache });

    res.json(boardPayload);
  } catch (error) {
    if (error?.status === 409 && error?.code) {
      return res.status(409).json({ code: error.code, message: error.message });
    }
    console.error('[trips/board]', error);
    res.status(500).json({ message: error.message });
  }
});

// GET /api/trips/:id
router.get('/:id', requireCapability('trip.view'), async (req, res) => {
  try {
    const ds = await tripScopeSql(req.user, 'st');
    const trip = await wfQuery(`
      SELECT st.*,
             DATEADD(hour, -7, st.CreatedAt) AS CreatedAtUtc,
             uCre.DisplayName AS CreatedByName,
             uCreAct.DisplayName AS CreatedByActorName,
             uUpd.DisplayName AS UpdatedByName,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.SalesTrip st
      LEFT JOIN wf.AppUser uCre ON uCre.Id = st.CreatedBy
      LEFT JOIN wf.AppUser uCreAct ON uCreAct.Id = st.CreatedActorUserId
      LEFT JOIN wf.AppUser uUpd ON uUpd.Id = st.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct ON uUpdAct.Id = st.UpdatedActorUserId
      WHERE st.TripId = @id AND st.Status NOT IN ('DELETED', 'CANCELLED') AND ${ds.sql}`, {
      id: { type: sql.Int, value: req.params.id }, ...ds.inputs,
    });
    if (!trip.recordset[0]) return res.status(404).json({ message: 'ไม่พบ Trip นี้' });

    const [hasPromoZeroDraftDetail, hasPromoZeroExtDetail, hasReservedSoidDetail] = await Promise.all([
      hasColumn(wfQuery, 'wf.SalesOrder', 'IsPromoZeroControlTicket'),
      hasColumn(wfQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'),
      hasColumn(wfQuery, 'wf.SalesOrder', 'ReservedSOID'),
    ]);
    const orders = await wfQuery(`
      SELECT o.Id, o.WfRef, o.SoPrefix, o.CustId, RTRIM(co.CustCode) AS CustCode, o.CustName, o.TruckPlate, o.Status,
             o.CreatedAt, o.UpdatedAt, o.NoTruckRequired, o.PSling, o.DeliveryDate, o.RequestedAt, o.PickupDueDate, o.TripId,
             ISNULL(o.SplitSpecified, 0) AS SplitSpecified,
             ${hasPromoZeroDraftDetail ? 'ISNULL(o.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
             ${hasReservedSoidDetail ? 'o.ReservedSOID' : 'CAST(NULL AS INT)'} AS ReservedSoid,
             CAST(NULL AS DATETIME) AS DocuDate, CAST(NULL AS SMALLINT) AS DocuType,
             CAST(NULL AS NVARCHAR(50)) AS ImportedDocuNo,
             o.SalesUserId,
             COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
             RTRIM(eSale.EmpCode) AS SalesEmpCode,
             eSale.EmpID AS SalesEmpId,
             o.EnteredByUserId,
             uEnt.DisplayName AS CreatedByName,
             o.EnteredActorUserId,
             uEntAct.DisplayName AS CreatedByActorName,
             o.UpdatedBy,
             uUpd.DisplayName AS UpdatedByName,
             o.UpdatedActorUserId,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.SalesOrder o
      LEFT JOIN dbo.EMCust co WITH (NOLOCK)
        ON co.CustID = CASE
          WHEN o.CustId IS NOT NULL
           AND LTRIM(RTRIM(o.CustId)) <> ''
           AND LTRIM(RTRIM(o.CustId)) NOT LIKE '%[^0-9]%'
           AND LEN(LTRIM(RTRIM(o.CustId))) <= 9
          THEN CAST(LTRIM(RTRIM(o.CustId)) AS INT)
          ELSE NULL
        END
      LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = o.SalesUserId
      LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = CASE
        WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
        THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END
      LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = o.EnteredByUserId
      LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = o.EnteredActorUserId
      LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = o.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = o.UpdatedActorUserId
      WHERE o.TripId = @id AND o.Status NOT IN ('CANCELLED', 'DELETED')
      UNION ALL
      SELECT soe.SOID AS Id, ISNULL(soe.WfRef, soh.DocuNo) AS WfRef, soe.SoPrefix, soh.CustID AS CustId, RTRIM(c.CustCode) AS CustCode, soh.CustName, soh.TransRegistration AS TruckPlate, 'CONFIRMED' AS Status,
             COALESCE(soe.CreatedAt, CAST(soh.DocuDate AS DATETIME2)) AS CreatedAt, soe.UpdatedAt, soe.NoTruckRequired, soe.PSling, soe.DeliveryDate, soe.RequestedAt, soe.PickupDueDate, soe.TripId,
             ISNULL(soe.SplitSpecified, 0) AS SplitSpecified,
             ${hasPromoZeroExtDetail ? 'ISNULL(soe.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
             CAST(NULL AS INT) AS ReservedSoid,
             soh.DocuDate, soh.DocuType, soh.DocuNo AS ImportedDocuNo,
             soe.SalesUserId,
             COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
             RTRIM(eSale.EmpCode) AS SalesEmpCode,
             COALESCE(eSale.EmpID, soh.EmpID) AS SalesEmpId,
             soe.EnteredByUserId,
             uEnt.DisplayName AS CreatedByName,
             soe.EnteredActorUserId,
             uEntAct.DisplayName AS CreatedByActorName,
             soe.UpdatedBy,
             uUpd.DisplayName AS UpdatedByName,
             soe.UpdatedActorUserId,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.SalesOrderExt soe
      JOIN dbo.SOHD soh ON soh.SOID = soe.SOID
      LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = soh.CustID
      LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = soe.SalesUserId
      LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
        CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
             THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
        soh.EmpID
      )
      LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = soe.EnteredByUserId
      LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = soe.EnteredActorUserId
      LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = soe.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = soe.UpdatedActorUserId
      WHERE soe.TripId = @id
        AND ISNULL(soe.IsDeleted, 0) = 0
        AND NOT (soh.DocuType = 103 AND ISNULL(soh.DocuStatus, '') = 'C')
    `, { id: { type: sql.Int, value: req.params.id } });

    const rawTrip = camelizeRow(trip.recordset[0]);
    const tripTrace = extractTraceFields(rawTrip, { isTrip: true });
    const { createdAtUtc: _detailCreatedAtUtc, ...tripBase } = rawTrip;
    const data = {
      ...tripBase,
      ...tripTrace,
      createdBy: tripTrace.createdByUserId,
      updatedBy: tripTrace.updatedByUserId,
    };
    data.orders = camelizeRows(orders.recordset || []).map(o => ({
      ...o,
      ...extractTraceFields(o),
    }));
    data.saleOwners = dedupeSaleOwners(
      data.orders.map(o => ({
        userId: o.salesUserId,
        empId: o.salesEmpId,
        empCode: o.salesEmpCode,
        displayName: o.salesName,
      })),
      tripTrace.createdByName
        ? { userId: tripTrace.createdByUserId, displayName: tripTrace.createdByName }
        : null
    );
    if (data.orders.some(o => o.importedDocuNo)) {
      try {
        const dataWindow = await readGlobalDataWindow();
        try {
          await require('../services/document-stage').attachDocumentStages(data.orders, { query: wfQuery, sql, dataWindow });
        } catch (stageErr) {
          console.warn('[trip-detail] document stage unavailable:', stageErr.code || '', stageErr.message);
        }
        await enrichNativeOrdersWithBookingPlateAndWghd(data.orders, {
          query: wfQuery, sql, dataWindow, allowWghdPlateFallback: false,
        });
        for (const o of data.orders) {
          o.status = reconcileStatusWithWghd(o.status, o.docStage, o.wghd);
        }
      } catch (wghdErr) {
        console.warn('[trip-detail] wghd enrichment unavailable:', wghdErr.code || '', wghdErr.message);
      }
    }
    const { countTripWeighSlips } = require('../services/weigh-slip-service');
    const { inspectReservedNativeState } = require('../services/draft-auto-promote');
    let detailWindowDate = null;
    try {
      const dw = await readGlobalDataWindow();
      detailWindowDate = dw?.businessDate || null;
    } catch { /* non-fatal */ }
    data.weighSlipCount = await countTripWeighSlips(Number(req.params.id), wfQuery, {
      globalStartDate: detailWindowDate,
    }).catch(() => 0);
    for (const o of data.orders) {
      if (o.status === 'DRAFT' && o.reservedSoid) {
        try {
          const st = await inspectReservedNativeState(wfQuery, o.reservedSoid);
          if (st?.isDrifted) {
            if (st.wghdStatus != null) o.wghdStatus = st.wghdStatus;
            if (st.wghdMoveBill) o.wghdMoveBill = st.wghdMoveBill;
            if (!o.docStage) {
              o.docStage = {
                code: st.has104 ? 'ORDER_ISSUED' : (st.appvFlag === 'Y' || st.appvDocuNo ? 'BOOKING_APPROVED' : 'BOOKING_WAITING'),
                docType: st.has104 ? 104 : 103,
                docuNo: st.docuNo || o.wfRef || null,
              };
            }
          }
        } catch { /* non-fatal */ }
      }
    }
    const [plateProfileMap, truckTypesRes] = await Promise.all([
      findTruckPlateProfilesByPlates([data.transRegistration].filter(Boolean), wfQuery),
      wfQuery(`SELECT Id, Name, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (NOLOCK) WHERE IsActive = 1`).catch(() => ({ recordset: [] })),
    ]);
    const truckTypeMap = new Map((truckTypesRes.recordset || []).map(tt => [String(tt.Id), tt]));
    const truckMeta = resolveBoardTruckMeta(
      data.truckTypeId || null,
      data.transRegistration,
      data.warehouseAckAt || null,
      plateProfileMap,
      truckTypeMap,
    );
    data.truckTypeId = truckMeta.truckTypeId;
    data.truckTypeName = truckMeta.truckTypeName;
    data.maxWeightMain = truckMeta.maxWeightMain;
    data.maxWeightTrailer = truckMeta.maxWeightTrailer;
    data.isTrailerTruck = truckMeta.isTrailerTruck;
    data.truckTypeVerifiedByWarehouse = truckMeta.truckTypeVerifiedByWarehouse;
    data.warehouseAckAt = data.warehouseAckAt || null;
    for (const o of data.orders) {
      o.splitSpecified = Boolean(o.splitSpecified);
      o.truckTypeId = truckMeta.truckTypeId;
      o.truckTypeName = truckMeta.truckTypeName;
      o.isTrailerTruck = truckMeta.isTrailerTruck;
    }
    data.anySplitSpecified = data.orders.some(o => o.splitSpecified);
    data.multiCustApproval = await fetchTripMultiCustStatus({ tripId: data.tripId, members: data.orders,
      dataWindow:{utcInstant:ds.inputs.tripStartUtc.value} });
    res.json(data);
  } catch (error) {
    console.error('[trips]', error);
    res.status(500).json({ message: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/trips/:id/weigh-slips — ใบชั่งน้ำหนัก Truckscale (FM-WH-018 Rev.00) ของเที่ยวรถ (อ่านอย่างเดียว)
// เปิดให้ทุกบทบาทที่มีสิทธิ์ trip.view ในสายงานของตน (SALES, COUNTER_SALES, WAREHOUSE, ACCOUNTING, MANAGER, C_LEVEL, ADMIN)
// ─────────────────────────────────────────────────────────────
router.get('/:id/weigh-slips', requireCapability('trip.view'), async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    if (!Number.isSafeInteger(tripId) || tripId <= 0) {
      return res.status(400).json({ message: 'tripId ไม่ถูกต้อง' });
    }
    const ds = await tripScopeSql(req.user, 'st');
    const tripRes = await readQuery(`
      SELECT st.TripId, st.TripCode, st.TransRegistration
      FROM wf.SalesTrip st WITH (NOLOCK)
      WHERE st.TripId = @id
        AND st.Status NOT IN ('DELETED', 'CANCELLED')
        AND ${ds.sql}
    `, { id: { type: sql.Int, value: tripId }, ...ds.inputs });
    const trip = tripRes.recordset?.[0];
    if (!trip) {
      return res.status(404).json({ message: 'ไม่พบ Trip นี้' });
    }

    const memberRes = await readQuery(`
      SELECT DISTINCT soid.SOID
      FROM (
        SELECT ${safeIntFromVarchar('soe.SOID')} AS SOID
        FROM wf.SalesOrderExt soe WITH (NOLOCK)
        JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('soe.SOID')}
        WHERE soe.TripId = @id
          AND ISNULL(soe.IsDeleted, 0) = 0
          AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')
        UNION
        SELECT o.ReservedSOID AS SOID
        FROM wf.SalesOrder o WITH (NOLOCK)
        WHERE o.TripId = @id
          AND o.Status NOT IN ('CANCELLED', 'DELETED')
          AND o.ReservedSOID IS NOT NULL
        UNION
        SELECT s104.SOID AS SOID
        FROM wf.SalesOrderExt soe WITH (NOLOCK)
        JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeIntFromVarchar('soe.SOID')} AND h.DocuType = 103
        JOIN dbo.SOHD s104 WITH (NOLOCK)
          ON s104.DocuType = 104
         AND ISNULL(s104.DocuStatus, '') <> 'C'
         AND s104.CustID = h.CustID
         AND s104.BrchID = h.BrchID
         AND s104.RefNo = COALESCE(NULLIF(RTRIM(h.AppvDocuNo), ''), h.DocuNo)
        WHERE soe.TripId = @id
          AND ISNULL(soe.IsDeleted, 0) = 0
          AND ISNULL(h.DocuStatus, '') <> 'C'
      ) soid
      WHERE soid.SOID IS NOT NULL
    `, { id: { type: sql.Int, value: tripId } });

    const soIds = (memberRes.recordset || []).map(r => Number(r.SOID)).filter(n => Number.isSafeInteger(n) && n > 0);
    const dataWindow = await readGlobalDataWindow();
    const slips = await fetchWeighSlipsBySoIds(soIds, {
      globalStartDate: dataWindow.businessDate,
      queryFn: readQuery,
    });

    res.json({
      ok: true,
      tripId: Number(trip.TripId),
      tripCode: trip.TripCode || null,
      truckPlate: trip.TransRegistration ? String(trip.TransRegistration).trim() : null,
      slips,
    });
  } catch (error) {
    console.error('[trips/weigh-slips]', error);
    res.status(500).json({ message: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/trips/:id/loading-plan  — ผังการจัดของอัตโนมัติ (เฟส 4)
//
// ใช้ตอน WGHD Status = 2 (รถกำลังโหลด) ตามที่กำหนดใน Document Flow
// ถ้า SO ระบุลำดับไว้ ต้องขึ้นของตามลำดับนั้นเท่านั้น
// Helper: Authoritative vehicle capacity resolution (SO-06)
async function resolveVehicleCapacity(transRegistration, truckTypeId, clientCapacity) {
  let truckType = null;
  let fromPlateProfile = false;
  const plateProfile = transRegistration && !isPlaceholderPlate(transRegistration)
    ? await findTruckPlateProfile(transRegistration)
    : null;

  if (truckTypeId) {
    const r = await wfQuery(`SELECT * FROM wf.TruckType WHERE Id = @id AND IsActive = 1`, {
      id: { type: sql.NVarChar(50), value: String(truckTypeId) }
    });
    truckType = r.recordset?.[0] || null;
  }

  if (!truckType && transRegistration) {
    if (plateProfile) {
      fromPlateProfile = true;
      const maxTrailer = Number(plateProfile.maxWeightTrailer || 0);
      return {
        status: 'VERIFIED',
        truckTypeId: plateProfile.truckTypeId,
        truckTypeName: plateProfile.truckTypeName,
        maxWeightMain: plateProfile.maxWeightMain,
        maxWeightTrailer: plateProfile.maxWeightTrailer,
        ratedCapacityTon: plateProfile.maxWeightTotal,
        isTrailerTruck: maxTrailer > 0,
        plateProfileVerified: Boolean(plateProfile.warehouseVerifiedAt),
        provenance: 'MASTER_TRUCK_PLATE_PROFILE'
      };
    }

    const plate = String(transRegistration).toLowerCase();
    const allTypes = (await wfQuery(`SELECT * FROM wf.TruckType WHERE IsActive = 1`)).recordset || [];
    for (const t of allTypes) {
      if (plate.includes(t.Id.toLowerCase()) || plate.includes(t.Name.toLowerCase())) {
        truckType = t;
        break;
      }
    }
  }

  if (truckType) {
    const mainWeight = Number(truckType.MaxWeightMain || 0);
    const trailerWeight = Number(truckType.MaxWeightTrailer || 0);
    const ratedPayload = mainWeight + trailerWeight;
    return {
      status: 'VERIFIED',
      truckTypeId: truckType.Id,
      truckTypeName: truckType.Name,
      maxWeightMain: mainWeight,
      maxWeightTrailer: trailerWeight,
      ratedCapacityTon: ratedPayload,
      isTrailerTruck: trailerWeight > 0,
      plateProfileVerified: Boolean(plateProfile?.warehouseVerifiedAt),
      provenance: fromPlateProfile ? 'MASTER_TRUCK_PLATE_PROFILE' : 'MASTER_TRUCK_TYPE'
    };
  }

  if (clientCapacity && Number(clientCapacity) > 0) {
    return {
      status: 'UNVERIFIED',
      truckTypeId: null,
      truckTypeName: null,
      maxWeightMain: null,
      maxWeightTrailer: null,
      ratedCapacityTon: Number(clientCapacity),
      isTrailerTruck: false,
      plateProfileVerified: false,
      provenance: 'CLIENT_DECLARED'
    };
  }

  return {
    status: 'UNKNOWN',
    truckTypeId: null,
    truckTypeName: null,
    maxWeightMain: null,
    maxWeightTrailer: null,
    ratedCapacityTon: 0,
    isTrailerTruck: false,
    plateProfileVerified: false,
    provenance: 'NONE'
  };
}

// Helper: live TruckScale (WGHD read-only), 104 link, and Emergency HOLD state for loading plan & warehouse confirmation
async function fetchLoadingPlanLiveState(qFn, tripId, tripLoadPlanStatus, members, { includeDetails = false, lockForUpdate = false } = {}) {
  const safeQuery = (statement, params) => Promise.resolve(qFn(statement, params)).catch(() => ({ recordset: [] }));
  const confirmedIds = [...new Set(
    (members || [])
      .filter(m => String(m.memberKind || '').toUpperCase() === 'CONFIRMED')
      .map(m => m.soid ?? m.SOID ?? m.memberId ?? m.MemberId)
      .filter(v => v != null && /^\d+$/.test(String(v).trim()))
      .map(v => Number(String(v).trim()))
      .filter(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)
  )];

  const deliveryBy103 = new Map();
  if (confirmedIds.length > 0) {
    const idInputs = {};
    const ph = confirmedIds.map((v, i) => {
      idInputs[`b${i}`] = { type: sql.Int, value: v };
      return `@b${i}`;
    }).join(',');
    const delRes = await safeQuery(`
      SELECT CAST(b.SOID AS VARCHAR(50)) AS BookingSOID,
             RTRIM(ISNULL(b.PkgStatus, '')) AS PkgStatus,
             NULLIF(RTRIM(ISNULL(b.AppvDocuNo, '')), '') AS AiNo,
             ISNULL(e.IsLoaded, 0) AS IsLoaded,
             del104.DeliverySOID,
             del104.DeliveryNo
      FROM dbo.SOHD b WITH (NOLOCK)
      LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), b.SOID)
      OUTER APPLY (
        SELECT TOP 1 s104.SOID AS DeliverySOID, RTRIM(s104.DocuNo) AS DeliveryNo
        FROM dbo.SOHD s104 WITH (NOLOCK)
        WHERE s104.DocuType = 104 AND ISNULL(s104.DocuStatus, '') <> 'C'
          AND s104.CustID = b.CustID AND s104.BrchID = b.BrchID
          AND s104.RefNo = COALESCE(NULLIF(RTRIM(b.AppvDocuNo), ''), b.DocuNo)
        ORDER BY s104.SOID DESC
      ) del104
      WHERE b.SOID IN (${ph}) AND b.DocuType = 103`, idInputs);
    for (const row of camelizeRows(delRes.recordset || [])) {
      deliveryBy103.set(String(row.bookingSOID), {
        pkgStatus: row.pkgStatus || null,
        isLoaded: Boolean(row.isLoaded),
        aiNo: row.aiNo || null,
        deliverySOID: row.deliverySOID != null ? Number(row.deliverySOID) : null,
        deliveryNo: row.deliveryNo || null,
      });
    }
  }

  const deliveryIds = [...deliveryBy103.values()].map(d => d.deliverySOID).filter(n => Number.isSafeInteger(n) && n > 0);
  const weighIds = [...new Set([...confirmedIds, ...deliveryIds])];
  const wghdMap = new Map();
  if (weighIds.length > 0) {
    const wInputs = {};
    const wPh = weighIds.map((v, i) => {
      wInputs[`w${i}`] = { type: sql.Int, value: v };
      return `@w${i}`;
    }).join(',');
    const wRes = await safeQuery(`
      SELECT w.Id, w.SPID, RTRIM(ISNULL(w.CarNo, '')) AS CarNo, RTRIM(ISNULL(w.Status, '')) AS Status,
             w.WGType, w.DateReg, w.DateIn, w.DateOut,
             w.WeightIn, w.WeightOut, w.WeightNet, w.TONNet,
             RTRIM(ISNULL(w.DocuNo, '')) AS DocuNo, RTRIM(ISNULL(w.MoveBill, '')) AS MoveBill
      FROM dbo.WGHD w WITH (NOLOCK)
      WHERE (w.WGType = 'SO' OR w.WGType IS NULL OR LTRIM(RTRIM(w.WGType)) = '')
        AND (
          w.SPID IN (${wPh})
          OR EXISTS (SELECT 1 FROM dbo.WGDT d WITH (NOLOCK) WHERE d.WGHDId = w.Id AND d.SPID IN (${wPh}))
        )
      ORDER BY w.Id DESC`, wInputs);
    for (const row of camelizeRows(wRes.recordset || [])) {
      if (!wghdMap.has(String(row.id))) wghdMap.set(String(row.id), row);
    }
  }
  const wghdRecords = Array.from(wghdMap.values());
  const st = wghdRecords.map(r => Number(r.status));
  const hasIssued104 = [...deliveryBy103.values()].some(d => Boolean(d.deliveryNo || String(d.pkgStatus || '').toUpperCase() === 'Y'));
  const hasLoaded = [...deliveryBy103.values()].some(d => Boolean(d.isLoaded));

  let weighing;
  if (wghdRecords.length === 0) {
    weighing = { phase: 'PLANNED', label: 'ยังไม่เข้าชั่ง', locked: Boolean(hasIssued104 || hasLoaded), records: [] };
  } else if (confirmedIds.length > 0 && st.every(s => s === 3) && wghdRecords.length >= confirmedIds.length) {
    weighing = { phase: 'SHIPPED', label: 'ชั่งออกแล้วครบทุกใบ', locked: true, records: wghdRecords };
  } else if (st.some(s => s === 2)) {
    weighing = { phase: 'LOADING', label: 'กำลังโหลดสินค้า (ชั่งเข้าแล้ว)', locked: true, records: wghdRecords };
  } else if (st.some(s => s === 1)) {
    weighing = { phase: 'REGISTERED', label: 'รถลงทะเบียนแล้ว (ชั่งเข้าแล้ว)', locked: Boolean(hasIssued104 || hasLoaded), records: wghdRecords };
  } else {
    weighing = { phase: 'PARTIAL', label: 'ชั่งออกบางส่วน', locked: true, records: wghdRecords };
  }

  const holdSoids = [...new Set([
    ...(members || []).map(m => String(m.soid ?? m.SOID ?? m.memberId ?? m.MemberId ?? '').trim()).filter(Boolean),
    ...deliveryIds.map(String),
  ])];
  const hInputs = { tid: { type: sql.Int, value: Number(tripId) } };
  const hPh = holdSoids.map((v, i) => {
    hInputs[`hs${i}`] = { type: sql.VarChar(50), value: v };
    return `@hs${i}`;
  }).join(',');
  const holdScopeSql = hPh ? `(r.TripId = @tid OR r.SOID IN (${hPh}))` : 'r.TripId = @tid';
  const lockHint = lockForUpdate ? 'WITH (UPDLOCK, HOLDLOCK)' : 'WITH (NOLOCK)';
  const pendingRes = await safeQuery(`
    SELECT r.Id, r.SOID, r.RequestType, r.StageAtRequest, r.ReasonCode, r.ReasonDetail,
           r.Status, r.HoldTruck, r.RequestedAt, rs.ReasonText, u.DisplayName AS RequestedByName
    FROM wf.EditRequest r ${lockHint}
    LEFT JOIN wf.EditReason rs ON rs.ReasonCode = r.ReasonCode
    LEFT JOIN wf.AppUser u ON u.Id = r.RequestedBy
    WHERE r.Status = 'PENDING' AND r.HoldTruck = 1 AND ${holdScopeSql}
    ORDER BY r.Id DESC`, hInputs);
  const pendingHoldReqs = camelizeRows(pendingRes.recordset || []);

  let holdRequests = pendingHoldReqs;
  if (includeDetails && pendingHoldReqs.length === 0 && tripLoadPlanStatus === 'HOLD') {
    const revRes = await safeQuery(`
      SELECT TOP 3 r.Id, r.SOID, r.RequestType, r.StageAtRequest, r.ReasonCode, r.ReasonDetail,
             r.Status, r.HoldTruck, r.RequestedAt, r.ReviewedAt, r.ReviewNote,
             rs.ReasonText, u.DisplayName AS RequestedByName, rv.DisplayName AS ReviewedByName
      FROM wf.EditRequest r WITH (NOLOCK)
      LEFT JOIN wf.EditReason rs ON rs.ReasonCode = r.ReasonCode
      LEFT JOIN wf.AppUser u ON u.Id = r.RequestedBy
      LEFT JOIN wf.AppUser rv ON rv.Id = r.ReviewedBy
      WHERE r.HoldTruck = 1 AND r.Status IN ('APPROVED', 'REJECTED', 'CANCELLED') AND ${holdScopeSql}
      ORDER BY r.Id DESC`, hInputs);
    holdRequests = camelizeRows(revRes.recordset || []);
  }

  const held = pendingHoldReqs.length > 0 || tripLoadPlanStatus === 'HOLD';
  const awaitingResume = pendingHoldReqs.length === 0 && tripLoadPlanStatus === 'HOLD';
  const effectiveLoadPlanStatus = held
    ? 'HOLD'
    : weighing.phase === 'SHIPPED'
      ? 'COMPLETED'
      : weighing.phase === 'LOADING'
        ? 'LOADING'
        : (tripLoadPlanStatus || 'DRAFT');

  return {
    deliveryBy103,
    weighing,
    hold: {
      held,
      pendingCount: pendingHoldReqs.length,
      awaitingResume,
      requests: holdRequests,
    },
    effectiveLoadPlanStatus,
  };
}

// และต้องเด้ง Pre-Sling / หมายเหตุ / ของแถม ให้คนคุมลานเห็นก่อนเริ่ม
//
// อ่านอย่างเดียว ไม่เขียนอะไรทั้งสิ้น
router.get('/:id/loading-plan', requireCapability('trip.view'), requireTripInScope, async (req, res) => {
  try {
    const id = { type: sql.Int, value: req.params.id };

    const tripRes = await wfQuery(`
      SELECT t.*, u.DisplayName AS CreatedByName,
             DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc,
             uCreAct.DisplayName AS CreatedByActorName,
             uUpd.DisplayName AS UpdatedByName,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.SalesTrip t
      LEFT JOIN wf.AppUser u ON u.Id = t.CreatedBy
      LEFT JOIN wf.AppUser uCreAct ON uCreAct.Id = t.CreatedActorUserId
      LEFT JOIN wf.AppUser uUpd ON uUpd.Id = t.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct ON uUpdAct.Id = t.UpdatedActorUserId
      WHERE t.TripId = @id AND t.Status NOT IN ('DELETED', 'CANCELLED')`, { id });
    if (!tripRes.recordset[0]) return res.status(404).json({ message: 'ไม่พบ Trip นี้' });
    const rawPlanTrip = camelizeRow(tripRes.recordset[0]);
    const planTripTrace = extractTraceFields(rawPlanTrip, { isTrip: true });
    const { createdAtUtc: _planCreatedAtUtc, ...planTripBase } = rawPlanTrip;
    const trip = {
      ...planTripBase,
      ...planTripTrace,
      createdBy: planTripTrace.createdByUserId,
      updatedBy: planTripTrace.updatedByUserId,
    };

    const [hasAttrDetailDraft, hasAttrDetailExt] = await Promise.all([
      hasAttributionColumns(wfQuery, 'wf.SalesOrder'),
      hasAttributionColumns(wfQuery, 'wf.SalesOrderExt'),
    ]);
    const membersRes = await wfQuery(`SELECT m.*, document.DocuDate,
        CASE WHEN m.MemberKind = 'DRAFT' THEN 0 ELSE document.DocuType END AS DocuType,
        COALESCE(draft.CreatedAt, ext.CreatedAt, CAST(document.DocuDate AS DATETIME2)) AS CreatedAt,
        COALESCE(draft.UpdatedAt, ext.UpdatedAt) AS UpdatedAt,
        COALESCE(uSale.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
        RTRIM(eSale.EmpCode) AS SalesEmpCode,
        COALESCE(eSale.EmpID, document.EmpID) AS SalesEmpId,
        COALESCE(${hasAttrDetailDraft ? 'draft.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrDetailExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}) AS CustomerPrimaryEmpId,
        COALESCE(${hasAttrDetailDraft ? 'draft.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}, ${hasAttrDetailExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}) AS CustomerPrimarySalesUserId,
        COALESCE(NULLIF(LTRIM(RTRIM(uPrim.DisplayName)), N''), NULLIF(LTRIM(RTRIM(ePrim.EmpName)), N'')) AS CustomerPrimarySalesName,
        COALESCE(${hasAttrDetailDraft ? 'draft.ResolvedEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrDetailExt ? 'ext.ResolvedEmpId' : 'CAST(NULL AS INT)'}, document.EmpID) AS ResolvedEmpId,
        COALESCE(${hasAttrDetailDraft ? 'draft.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'}, ${hasAttrDetailExt ? 'ext.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'}) AS EmpIdSource,
        COALESCE(draft.EnteredByUserId, ext.EnteredByUserId) AS EnteredByUserId,
        uEnt.DisplayName AS CreatedByName,
        COALESCE(draft.EnteredActorUserId, ext.EnteredActorUserId) AS EnteredActorUserId,
        uEntAct.DisplayName AS CreatedByActorName,
        COALESCE(draft.UpdatedBy, ext.UpdatedBy) AS UpdatedBy,
        uUpd.DisplayName AS UpdatedByName,
        COALESCE(draft.UpdatedActorUserId, ext.UpdatedActorUserId) AS UpdatedActorUserId,
        uUpdAct.DisplayName AS UpdatedByActorName
      FROM wf.v_TripMember m
      LEFT JOIN dbo.SOHD document ON document.SOID = m.SOID
        AND m.MemberKind = 'CONFIRMED' AND document.DocuType = 103
      LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = m.MemberId
        AND m.MemberKind = 'CONFIRMED'
      LEFT JOIN wf.SalesOrder draft ON CONVERT(VARCHAR(50), draft.Id) = m.MemberId
        AND m.MemberKind = 'DRAFT'
      LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = m.SalesUserId
      LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
        CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
             THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
        document.EmpID
      )
      LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = COALESCE(draft.EnteredByUserId, ext.EnteredByUserId)
      LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = COALESCE(draft.EnteredActorUserId, ext.EnteredActorUserId)
      LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = COALESCE(draft.UpdatedBy, ext.UpdatedBy)
      LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = COALESCE(draft.UpdatedActorUserId, ext.UpdatedActorUserId)
      LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = COALESCE(${hasAttrDetailDraft ? 'draft.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'}, ${hasAttrDetailExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'})
      LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = COALESCE(${hasAttrDetailDraft ? 'draft.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'}, ${hasAttrDetailExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'})
      WHERE m.TripId = @id
        AND ISNULL(m.Status, '') NOT IN ('CANCELLED', 'DELETED')
        AND NOT (m.MemberKind = 'DRAFT' AND ISNULL(draft.Status, '') IN ('CANCELLED', 'DELETED'))
        AND NOT (m.MemberKind = 'CONFIRMED' AND (ISNULL(ext.IsDeleted, 0) = 1 OR ISNULL(document.DocuStatus, '') = 'C'))`, { id });
    const members = camelizeRows(membersRes.recordset || []).map(m => ({
      ...m,
      ...extractTraceFields(m),
    }));
    trip.saleOwners = dedupeSaleOwners(
      members.map(m => ({
        userId: m.salesUserId,
        empId: m.salesEmpId,
        empCode: m.salesEmpCode,
        displayName: m.salesName,
      })),
      planTripTrace.createdByName
        ? { userId: planTripTrace.createdByUserId, displayName: planTripTrace.createdByName }
        : null
    );

    const [draftRes, confRes] = await Promise.all([
      wfQuery(`
        SELECT 'DRAFT' AS MemberKind, CAST(l.SoId AS VARCHAR(50)) AS MemberId,
               l.LineNum AS ListNo, l.GoodCode, l.GoodName, l.QtyTon, l.QtyBag,
               l.IsGiveaway, l.LoadSequence, l.MasterQty, l.ChildQty,
               CAST(NULL AS DECIMAL(12,3)) AS SalesMasterQty,
               CAST(NULL AS DECIMAL(12,3)) AS SalesChildQty,
               ISNULL(o.SplitSpecified, 0) AS SplitSpecified,
               l.RefControlTicketNo, o.PSling, o.TruckRemark, o.Remark,
               o.SoPrefix, o.TruckPlate, o.NoTruckRequired
        FROM wf.SalesOrderLine l
        JOIN wf.SalesOrder o ON o.Id = l.SoId
        WHERE o.TripId = @id AND o.Status NOT IN ('CANCELLED', 'DELETED')`, { id }),
      wfQuery(`
        SELECT 'CONFIRMED' AS MemberKind, CAST(d.SOID AS VARCHAR(50)) AS MemberId,
               d.ListNo, RTRIM(g.GoodCode) AS GoodCode, RTRIM(d.GoodName) AS GoodName,
               CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3)) AS QtyTon,
               CAST(ISNULL(d.GoodQty1, 0) AS DECIMAL(18,0)) AS QtyBag,
               ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
               le.LoadSequence,
               ISNULL(le.MasterQty, d.MasterQty) AS MasterQty,
               ISNULL(le.ChildQty,  d.ChildQty)  AS ChildQty,
               le.SalesMasterQty,
               le.SalesChildQty,
               ISNULL(e.SplitSpecified, 0) AS SplitSpecified,
               le.RefControlTicketNo, e.PSling, e.TruckRemark,
               CAST(s.Remark AS NVARCHAR(500)) AS Remark,
               e.SoPrefix, RTRIM(s.TransRegistration) AS TruckPlate, e.NoTruckRequired
        FROM wf.SalesOrderExt e
        JOIN dbo.SODT d ON d.SOID = (
          CASE 
            WHEN e.SOID IS NOT NULL 
             AND LTRIM(RTRIM(e.SOID)) NOT LIKE '%[^0-9]%' 
             AND LTRIM(RTRIM(e.SOID)) <> '' 
             AND (
               LEN(LTRIM(RTRIM(e.SOID))) <= 9 
               OR (LEN(LTRIM(RTRIM(e.SOID))) = 10 AND CAST(LTRIM(RTRIM(e.SOID)) AS BIGINT) <= 2147483647)
             )
            THEN CAST(LTRIM(RTRIM(e.SOID)) AS INT) 
            ELSE NULL 
          END
        ) AND d.DocuType = 103
        LEFT JOIN dbo.SOHD s ON s.SOID = (
          CASE 
            WHEN e.SOID IS NOT NULL 
             AND LTRIM(RTRIM(e.SOID)) NOT LIKE '%[^0-9]%' 
             AND LTRIM(RTRIM(e.SOID)) <> '' 
             AND (
               LEN(LTRIM(RTRIM(e.SOID))) <= 9 
               OR (LEN(LTRIM(RTRIM(e.SOID))) = 10 AND CAST(LTRIM(RTRIM(e.SOID)) AS BIGINT) <= 2147483647)
             )
            THEN CAST(LTRIM(RTRIM(e.SOID)) AS INT) 
            ELSE NULL 
          END
        ) AND s.DocuType = 103
        LEFT JOIN dbo.EMGood g ON g.GoodID = d.GoodID
        LEFT JOIN wf.SalesOrderLineExt le ON le.SOID = e.SOID AND le.ListNo = d.ListNo
        WHERE e.TripId = @id AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (s.DocuType = 103 AND ISNULL(s.DocuStatus, '') = 'C')
        UNION ALL
        SELECT 'CONFIRMED', CAST(le.SOID AS VARCHAR(50)), le.ListNo, le.GiveawayGoodCode, le.GiveawayGoodName,
               ${(await hasGiveawayQtyTonColumn()) ? 'ISNULL(le.GiveawayQtyTon, CAST(0 AS DECIMAL(18,3)))' : 'CAST(0 AS DECIMAL(18,3))'}, CAST(le.GiveawayPieces AS DECIMAL(18,0)), le.IsGiveaway, le.LoadSequence,
               le.MasterQty, le.ChildQty,
               le.SalesMasterQty,
               le.SalesChildQty,
               ISNULL(e.SplitSpecified, 0) AS SplitSpecified,
               le.RefControlTicketNo, e.PSling, e.TruckRemark, NULL,
               e.SoPrefix, RTRIM(s.TransRegistration), e.NoTruckRequired
        FROM wf.SalesOrderExt e
        JOIN wf.SalesOrderLineExt le ON le.SOID = e.SOID AND le.IsGiveaway = 1 AND le.GiveawayGoodId IS NOT NULL
        LEFT JOIN dbo.SOHD s WITH (NOLOCK) ON CONVERT(VARCHAR(50), s.SOID) = e.SOID AND s.DocuType = 103
        WHERE e.TripId = @id AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (s.DocuType = 103 AND ISNULL(s.DocuStatus, '') = 'C')${(await hasExcludedCutTicketColumns()) ? `
        UNION ALL
        SELECT 'CONFIRMED', CAST(ct.SOID AS VARCHAR(50)), ct.ListNo, ct.ExcludedGoodCode, ct.ExcludedGoodName,
               ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(18,3))),
               ISNULL(ct.ExcludedQtyBag, CAST(ROUND(ISNULL(ct.ExcludedQtyTon, 0) * 20, 0) AS DECIMAL(18,0))),
               CAST(0 AS BIT), ct.LoadSequence,
               ISNULL(ct.MasterQty, ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))),
               ISNULL(ct.ChildQty, CAST(0 AS DECIMAL(12,3))),
               ct.SalesMasterQty, ct.SalesChildQty,
               ISNULL(e.SplitSpecified, 0) AS SplitSpecified,
               ct.RefControlTicketNo, e.PSling, e.TruckRemark, NULL,
               e.SoPrefix, RTRIM(s.TransRegistration), e.NoTruckRequired
        FROM wf.SalesOrderExt e
        JOIN wf.SalesOrderLineExt ct ON ct.SOID = e.SOID
        LEFT JOIN dbo.SOHD s WITH (NOLOCK) ON CONVERT(VARCHAR(50), s.SOID) = e.SOID AND s.DocuType = 103
        WHERE e.TripId = @id AND ISNULL(e.IsDeleted, 0) = 0 AND NOT (s.DocuType = 103 AND ISNULL(s.DocuStatus, '') = 'C')
          AND ISNULL(ct.IsGiveaway, 0) = 0
          AND (ISNULL(ct.IsCouponDrawn, 0) = 1 OR ISNULL(ct.IsControlTicketDrawn, 0) = 1)
          AND ct.ExcludedGoodId IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM dbo.SODT d2 WITH (NOLOCK)
            WHERE CONVERT(VARCHAR(50), d2.SOID) = ct.SOID AND d2.ListNo = ct.ListNo AND d2.DocuType = 103
          )` : ''}`, { id })
    ]);

    const memberInfo = new Map(members.map(m => [m.memberKind + '#' + String(m.memberId), m]));
    const rows = camelizeRows([...(draftRes.recordset || []), ...(confRes.recordset || [])])
      .map(l => {
        const m = memberInfo.get(l.memberKind + '#' + String(l.memberId)) || {};
        const isGw = !!l.isGiveaway;
        const pieceQty = isGw ? (Number(l.qtyBag || 0) || Math.round(Number(l.qtyTon || 0) * 20) || Number(l.qtyTon || 0)) : 0;
        const splitSpecified = Boolean(l.splitSpecified);
        const masterQtyNum = isGw ? 0 : Number(l.masterQty || 0);
        const childQtyNum = isGw ? 0 : Number(l.childQty || 0);
        const isDraftLine = String(l.memberKind || '').toUpperCase() === 'DRAFT';
        const salesMasterQty = (!splitSpecified || isGw)
          ? null
          : isDraftLine
            ? masterQtyNum
            : (l.salesMasterQty != null ? Number(l.salesMasterQty) : (trip.warehouseAckAt ? null : masterQtyNum));
        const salesChildQty = (!splitSpecified || isGw)
          ? null
          : isDraftLine
            ? childQtyNum
            : (l.salesChildQty != null ? Number(l.salesChildQty) : (trip.warehouseAckAt ? null : childQtyNum));
        return {
          ...l,
          docuNo: m.docuNo,
          docuDate: m.docuDate || null,
          docuType: m.docuType ?? null,
          createdAt: m.createdAt || null,
          soPrefix: l.soPrefix || m.soPrefix,
          truckPlate: l.truckPlate || null,
          custId: m.custId,
          custName: m.custName,
          isGiveaway: isGw,
          splitSpecified,
          salesMasterQty,
          salesChildQty,
          qtyPiece: pieceQty,
          qtyTon: isGw ? 0 : Number(l.qtyTon || 0),
          preSling: !!l.pSling,
          // แยกตัวแม่/ตัวลูกเป็นรายบรรทัด ตามที่ยืนยันไว้ว่าแยกที่ระดับ line (ของแถมไม่แยกตัวแม่เป็นตัน)
          split: (!isGw && (masterQtyNum > 0 || childQtyNum > 0))
            ? { masterQty: masterQtyNum, childQty: childQtyNum }
            : null
        };
      });

    // Exclude control-ticket purchase bills (forward price reservation / no truck loading yet) from physical loading plan & cargo tonnage.
    const isControlTicketPurchaseRow = (r) => Boolean(
      String(r.soPrefix || '').trim().toUpperCase() === 'AI' ||
      String(r.truckPlate || '').trim().length > 0 && isControlTicketPlate(r.truckPlate)
    );
    const physicalRows = rows.filter(r => !isControlTicketPurchaseRow(r));
    const ticketRows = rows.filter(isControlTicketPurchaseRow);

    // เรียงตามลำดับที่ระบุใน SO เป็นหลัก บรรทัดที่ไม่ระบุไปต่อท้าย
    const sequenced   = physicalRows.filter(r => r.loadSequence != null).sort((a, b) => a.loadSequence - b.loadSequence);
    const unsequenced = physicalRows.filter(r => r.loadSequence == null)
      .sort((a, b) => String(a.docuNo || '').localeCompare(String(b.docuNo || '')) || a.listNo - b.listNo);

    const plan = [...sequenced, ...unsequenced].map((r, i) => ({ step: i + 1, ...r }));

    // U-5: น้ำหนักรวมคิดเฉพาะสินค้าที่ต้องขนขึ้นรถจริงและไม่ใช่ของแถม (ไม่รวมบิลซื้อตั๋วคุมล่วงหน้า)
    const totalTon = plan.reduce((s, r) => s + (r.isGiveaway ? 0 : Number(r.qtyTon || 0)), 0);
    const excludedControlTicketTon = Number(
      ticketRows.reduce((s, r) => s + (r.isGiveaway ? 0 : Number(r.qtyTon || 0)), 0).toFixed(3)
    );
    const excludedControlTicketBills = new Set(ticketRows.map(r => `${r.memberKind}#${r.memberId}`)).size;
    
    // Resolve authoritative vehicle capacity
    const rawCapacityInfo = await resolveVehicleCapacity(trip.transRegistration, trip.truckTypeId, trip.truckCapacityTon);
    const capacityInfo = {
      ...rawCapacityInfo,
      plateProfileVerified: Boolean(rawCapacityInfo.plateProfileVerified),
      truckTypeVerifiedByWarehouse: Boolean(trip.warehouseAckAt || rawCapacityInfo.plateProfileVerified),
      isTrailerTruck: Boolean(rawCapacityInfo.isTrailerTruck),
    };
    const capacityTon = capacityInfo.ratedCapacityTon;
    const tolerancePct = Number(trip.tolerancePct ?? 5);
    const maxTon = capacityTon > 0 ? capacityTon : 0;
    const toleranceLimit = maxTon > 0 ? Number((maxTon * (1 + tolerancePct / 100)).toFixed(3)) : 0;

    // สิ่งที่ต้องแจ้งคนคุมลานก่อนเริ่มขึ้นของ
    const alerts = [];
    if (excludedControlTicketBills > 0) {
      alerts.push({
        level: 'info',
        text: `ไม่นับรวมบิลซื้อตั๋วคุมล่วงหน้า ${excludedControlTicketBills} ใบ (${excludedControlTicketTon} ตัน) ในน้ำหนักบรรทุก/ผังขึ้นรถ`,
      });
    }
    if (plan.some(r => r.preSling)) alerts.push({ level: 'info', text: 'ใบจองในเที่ยวนี้ขอใช้ Pre-Sling' });
    if (trip.preSlingRequired)      alerts.push({ level: 'info', text: 'เที่ยวนี้ตั้งค่าให้ใช้ Pre-Sling ทั้งคัน' });
    if (unsequenced.length > 0 && sequenced.length > 0)
      alerts.push({ level: 'warn', text: `มี ${unsequenced.length} รายการที่ไม่ได้ระบุลำดับ ระบบเรียงต่อท้ายให้` });
    const giveaways = plan.filter(r => r.isGiveaway);
    if (giveaways.length > 0) {
      const totalPieces = giveaways.reduce((s, r) => s + (Number(r.qtyPiece) || Number(r.qtyBag) || 0), 0);
      alerts.push({ level: 'info', text: `มีของแถม ${giveaways.length} รายการ รวม ${totalPieces} ชิ้น` });
    }
    const tickets = [...new Set(plan.filter(r => r.refControlTicketNo).map(r => r.refControlTicketNo))];
    if (tickets.length > 0)
      alerts.push({ level: 'info', text: `เบิกจากตั๋วคุม ${tickets.join(', ')}` });
    if (capacityInfo.status === 'UNKNOWN')
      alerts.push({ level: 'warn', text: 'ไม่พบพิกัดความจุรถใน Master Data (แสดงสถานะ UNKNOWN)' });
    if (maxTon > 0 && totalTon > maxTon) {
      const { formatThaiNumber } = require('../services/thai-format');
      alerts.push({ level: 'error', text: `น้ำหนักรวม ${formatThaiNumber(totalTon, 3)} ตัน เกินพิกัดความจุสูงสุดของรถ ${formatThaiNumber(maxTon, 3)} ตัน` });
    }
    const remarks = [...new Set(plan.map(r => r.truckRemark).filter(Boolean))];
    for (const rm of remarks) alerts.push({ level: 'info', text: `หมายเหตุรถ: ${rm}` });

    const liveState = await fetchLoadingPlanLiveState(
      (qText, qInputs) => wfQuery(qText, qInputs),
      req.params.id,
      trip.loadPlanStatus || 'DRAFT',
      members,
      { includeDetails: true },
    );

    const enrichedMembers = members.map(m => {
      const mSoid = m.soid ?? (String(m.memberKind || '').toUpperCase() === 'CONFIRMED' ? m.memberId : null);
      const del = mSoid != null ? liveState.deliveryBy103.get(String(mSoid)) : null;
      const isLoaded = Boolean(del?.isLoaded);
      const deliveryNo = del?.deliveryNo || null;
      const pkgStatus = del?.pkgStatus || null;
      const workflowStatus = String(m.memberKind || '').toUpperCase() === 'DRAFT'
        ? 'DRAFT'
        : isLoaded
          ? 'LOADED'
          : (pkgStatus === 'Y' || Boolean(deliveryNo))
            ? 'PICKING'
            : (m.status === 'PENDING_APPROVAL' || !del?.aiNo)
              ? 'PENDING_APPROVAL'
              : 'CONFIRMED';
      return {
        ...m,
        soid: mSoid,
        deliveryNo,
        deliverySoid: del?.deliverySOID || null,
        isLoaded,
        workflowStatus,
      };
    });

    const enrichedPlan = plan.map(item => {
      const memMatch = enrichedMembers.find(
        m => String(m.memberKind) === String(item.memberKind) && String(m.memberId) === String(item.memberId),
      );
      return {
        ...item,
        soid: memMatch?.soid ?? null,
        deliveryNo: memMatch?.deliveryNo ?? null,
        workflowStatus: memMatch?.workflowStatus ?? null,
      };
    });

    res.json({
      trip: {
        ...trip,
        preSlingRequired: Boolean(trip.preSlingRequired),
        loadPlanStatus: trip.loadPlanStatus || 'DRAFT',
        effectiveLoadPlanStatus: liveState.effectiveLoadPlanStatus,
        loadPlanRevision: trip.loadPlanRevision || 1,
        saleConfirmedAt: trip.saleConfirmedAt || null,
        warehouseAckAt: trip.warehouseAckAt || null,
        truckTypeId: trip.truckTypeId || capacityInfo.truckTypeId,
        anySplitSpecified: enrichedPlan.some(r => Boolean(r.splitSpecified)),
      },
      capacityInfo,
      totals: {
        totalTon: Number(totalTon.toFixed(3)),
        excludedControlTicketTon,
        excludedControlTicketBills,
        capacityTon,
        tolerancePct,
        maxTon: Number(maxTon.toFixed(3)),
        toleranceLimit,
        over: maxTon > 0 && totalTon > maxTon,
        lineCount: enrichedPlan.length
      },
      weighing: liveState.weighing,
      hold: liveState.hold,
      members: enrichedMembers,
      alerts,
      plan: enrichedPlan
    });
  } catch (error) {
    console.error('[trips/loading-plan]', error);
    res.status(500).json({ message: error.message });
  }
});

// PUT /api/trips/:id/load-plan — Transactional Load Plan Confirmation (SO-07)
router.put('/:id/load-plan', requireRole('SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  const tripId = Number(req.params.id);
  if (!Number.isInteger(tripId) || tripId <= 0) {
    return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
  }

  const { expectedPlanRevision, truckTypeId, lines, reason } = req.body || {};
  if (!Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ message: 'กรุณาระบุรายการสินค้าในแผนจัดของ (lines)' });
  }

  try {
    const ids=await require('../services/trip-transaction-audit').requireTripAuditIdentity(req.user);
    const result = await wfTransaction(async (tx) => {
      // 1. Lock and read trip
      const tripRes = await tx.request()
        .input('tripId', sql.Int, tripId)
        .query(`SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @tripId`);
      
      const trip = tripRes.recordset?.[0];
      if (!trip) {
        const err = new Error('ไม่พบ Trip นี้');
        err.status = 404;
        throw err;
      }

      await assertTripScopeInTransaction(tx,req.user,tripId);
      const currentRevision = Number(trip.LoadPlanRevision || 1);
      if (expectedPlanRevision != null && Number(expectedPlanRevision) !== currentRevision) {
        const err = new Error(`เวอร์ชันแผนจัดของไม่ตรงกัน (Expected: ${expectedPlanRevision}, Current: ${currentRevision}) กรุณารีเฟรชเพื่อโหลดแผนล่าสุด`);
        err.status = 409;
        throw err;
      }

      // 2. Read active members of the trip to validate ownership
      const membersRes = await tx.request()
        .input('tripId', sql.Int, tripId)
        .query(`SELECT * FROM wf.v_TripMember WHERE TripId = @tripId`);
      const members = membersRes.recordset || [];
      const memberKeySet = new Set(members.map(m => `${m.MemberKind}#${m.MemberId}`));

      // 3. Read draft lines and confirmed lines for this trip
      const draftLinesRes = await tx.request().input('tripId', sql.Int, tripId).query(`
        SELECT CAST(l.SoId AS VARCHAR(50)) AS MemberId, l.LineNum, l.QtyTon, l.GoodName
        FROM wf.SalesOrderLine l
        JOIN wf.SalesOrder o ON o.Id = l.SoId
        WHERE o.TripId = @tripId
      `);
      const confLinesRes = await tx.request().input('tripId', sql.Int, tripId).query(`
        SELECT CAST(d.SOID AS VARCHAR(50)) AS MemberId, d.ListNo AS LineNum, 
               CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3)) AS QtyTon, d.GoodName
        FROM wf.SalesOrderExt e
        JOIN dbo.SODT d ON d.SOID = (
          CASE 
            WHEN e.SOID IS NOT NULL 
             AND LTRIM(RTRIM(e.SOID)) NOT LIKE '%[^0-9]%' 
             AND LTRIM(RTRIM(e.SOID)) <> '' 
             AND (
               LEN(LTRIM(RTRIM(e.SOID))) <= 9 
               OR (LEN(LTRIM(RTRIM(e.SOID))) = 10 AND CAST(LTRIM(RTRIM(e.SOID)) AS BIGINT) <= 2147483647)
             )
            THEN CAST(LTRIM(RTRIM(e.SOID)) AS INT) 
            ELSE NULL 
          END
        ) AND d.DocuType = 103
        WHERE e.TripId = @tripId
        UNION ALL
        SELECT CAST(le.SOID AS VARCHAR(50)), le.ListNo, ${(await hasGiveawayQtyTonColumn()) ? 'ISNULL(le.GiveawayQtyTon, CAST(0 AS DECIMAL(18,3)))' : 'CAST(0 AS DECIMAL(18,3))'}, le.GiveawayGoodName
        FROM wf.SalesOrderExt e
        JOIN wf.SalesOrderLineExt le ON le.SOID = e.SOID AND le.IsGiveaway = 1 AND le.GiveawayGoodId IS NOT NULL
        WHERE e.TripId = @tripId${(await hasExcludedCutTicketColumns()) ? `
        UNION ALL
        SELECT CAST(ct.SOID AS VARCHAR(50)), ct.ListNo, ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(18,3))), ct.ExcludedGoodName
        FROM wf.SalesOrderExt e
        JOIN wf.SalesOrderLineExt ct ON ct.SOID = e.SOID
        WHERE e.TripId = @tripId
          AND ISNULL(ct.IsGiveaway, 0) = 0
          AND (ISNULL(ct.IsCouponDrawn, 0) = 1 OR ISNULL(ct.IsControlTicketDrawn, 0) = 1)
          AND ct.ExcludedGoodId IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM dbo.SODT d2 WITH (NOLOCK)
            WHERE CONVERT(VARCHAR(50), d2.SOID) = ct.SOID AND d2.ListNo = ct.ListNo AND d2.DocuType = 103
          )` : ''}
      `);

      const lineMap = new Map();
      for (const dl of (draftLinesRes.recordset || [])) {
        lineMap.set(`DRAFT#${dl.MemberId}#${dl.LineNum}`, Number(dl.QtyTon));
      }
      for (const cl of (confLinesRes.recordset || [])) {
        lineMap.set(`CONFIRMED#${cl.MemberId}#${cl.LineNum}`, Number(cl.QtyTon));
      }

      // 4. Validate every item in lines
      for (const item of lines) {
        const { memberKind, memberId, lineNum, loadSequence, masterQty, childQty } = item;
        const key = `${memberKind}#${memberId}`;
        if (!memberKeySet.has(key)) {
          const err = new Error(`รายการบิล ${memberId} (${memberKind}) ไม่ได้อยู่ในเที่ยวรถนี้`);
          err.status = 400;
          throw err;
        }

        const lineKey = `${memberKind}#${memberId}#${lineNum}`;
        if (!lineMap.has(lineKey)) {
          const err = new Error(`ไม่พบบรรทัดสินค้าลำดับที่ ${lineNum} ในบิล ${memberId}`);
          err.status = 400;
          throw err;
        }

        const mQty = masterQty != null ? Number(masterQty) : 0;
        const cQty = childQty != null ? Number(childQty) : 0;

        if (mQty < 0 || cQty < 0) {
          const err = new Error(`จำนวนแม่/ลูก ต้องไม่ติดลบ (บิล ${memberId} บรรทัด ${lineNum})`);
          err.status = 400;
          throw err;
        }
      }

      // 5. Update each line in wf.SalesOrderLine or wf.SalesOrderLineExt
      for (const item of lines) {
        const { memberKind, memberId, lineNum, loadSequence, masterQty, childQty } = item;
        const seq = loadSequence != null ? Number(loadSequence) : null;
        const mQty = masterQty != null ? Number(masterQty) : null;
        const cQty = childQty != null ? Number(childQty) : null;

        if (memberKind === 'DRAFT') {
          await tx.request()
            .input('soId', sql.Int, Number(memberId))
            .input('lineNum', sql.Int, Number(lineNum))
            .input('seq', sql.Int, seq)
            .input('mq', sql.Decimal(12, 3), mQty)
            .input('cq', sql.Decimal(12, 3), cQty)
            .query(`
              UPDATE wf.SalesOrderLine
              SET LoadSequence = @seq, MasterQty = @mq, ChildQty = @cq
              WHERE SoId = @soId AND LineNum = @lineNum
            `);
        } else if (memberKind === 'CONFIRMED') {
          await tx.request()
            .input('soId', sql.VarChar(50), String(memberId))
            .input('lineNum', sql.Int, Number(lineNum))
            .query(`
              IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderLineExt WHERE SOID = @soId AND ListNo = @lineNum)
              BEGIN
                INSERT INTO wf.SalesOrderLineExt (SOID, ListNo) VALUES (@soId, @lineNum)
              END
            `);
          await tx.request()
            .input('soId', sql.VarChar(50), String(memberId))
            .input('lineNum', sql.Int, Number(lineNum))
            .input('seq', sql.Int, seq)
            .input('mq', sql.Decimal(12, 3), mQty)
            .input('cq', sql.Decimal(12, 3), cQty)
            .query(`
              UPDATE wf.SalesOrderLineExt
              SET LoadSequence = @seq, MasterQty = @mq, ChildQty = @cq
              WHERE SOID = @soId AND ListNo = @lineNum
            `);
        }
      }

      await refreshUnlockedTripDescriptions(tx, tripId);

      // 6. Update wf.SalesTrip state
      const nextRevision = currentRevision + 1;
      const snapshot = JSON.stringify(lines);
      const nextTruckTypeId = truckTypeId ? String(truckTypeId).trim() : (trip.TruckTypeId || null);
      let nextCapacityTon = trip.TruckCapacityTon != null ? Number(trip.TruckCapacityTon) : null;
      if (truckTypeId && String(truckTypeId).trim()) {
        const typeRow = (await tx.request()
          .input('typeId', sql.NVarChar(50), String(truckTypeId).trim())
          .query(`SELECT Id, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (HOLDLOCK) WHERE Id = @typeId AND IsActive = 1`))
          .recordset?.[0];
        if (!typeRow) {
          throw Object.assign(new Error('ชนิดรถไม่มีอยู่หรือปิดใช้งานแล้ว'), { status: 409 });
        }
        const computedCap = Number(typeRow.MaxWeightMain || 0) + Number(typeRow.MaxWeightTrailer || 0);
        if (!Number.isFinite(computedCap) || computedCap <= 0) {
          throw Object.assign(new Error('ชนิดรถยังไม่ได้กำหนดพิกัดบรรทุก'), { status: 409 });
        }
        nextCapacityTon = computedCap;
      }

      await tx.request()
        .input('tripId', sql.Int, tripId)
        .input('rev', sql.Int, nextRevision)
        .input('userId', sql.Int, ids.effective)
        .input('actorDiff', sql.Int, resolveActorIfDifferent(ids.effective, ids.actor))
        .input('snapshot', sql.NVarChar(sql.MAX), snapshot)
        .input('truckTypeId', sql.NVarChar(50), nextTruckTypeId)
        .input('truckCapacityTon', sql.Decimal(18, 2), nextCapacityTon)
        .query(`
          UPDATE wf.SalesTrip
          SET LoadPlanStatus = 'SALE_CONFIRMED',
              LoadPlanRevision = @rev,
              SaleConfirmedAt = GETUTCDATE(),
              SaleConfirmedBy = @userId,
              WarehouseAckAt = NULL,
              WarehouseAckBy = NULL,
              LoadPlanSnapshot = @snapshot,
              TruckTypeId = @truckTypeId,
              TruckCapacityTon = COALESCE(@truckCapacityTon, TruckCapacityTon),
              UpdatedBy = @userId,
              UpdatedActorUserId = @actorDiff,
              UpdatedAt = GETUTCDATE()
          WHERE TripId = @tripId
        `);

      await require('../services/trip-transaction-audit').logTripChange(tx,{tripId,action:'LOAD_PLAN_CONFIRM',
        before:{status:trip.LoadPlanStatus || null,revision:currentRevision},
        after:{status:'SALE_CONFIRMED',revision:nextRevision,linesCount:lines.length,truckTypeId:nextTruckTypeId},effectiveId:ids.effective});
      return {
        tripId,
        loadPlanStatus: 'SALE_CONFIRMED',
        loadPlanRevision: nextRevision,
        truckTypeId: nextTruckTypeId,
        truckCapacityTon: nextCapacityTon,
        linesCount: lines.length,
        message: 'บันทึกและยืนยันแผนจัดของโดยพนักงานขายสำเร็จ',
        _plate: trip.TransRegistration ? String(trip.TransRegistration).trim() : null,
        _effectiveId: ids.effective,
      };
    });

    const cleanSavedPlate = !isPlaceholderPlate(result._plate)
      ? result._plate
      : null;
    if (cleanSavedPlate && result.truckTypeId) {
      const { upsertTruckPlateProfile } = require('../services/truck-plate-profile');
      await upsertTruckPlateProfile({
        truckPlate: cleanSavedPlate,
        truckTypeId: result.truckTypeId,
        userId: result._effectiveId || null,
      }).catch(() => {});
    }

    const { _plate, _effectiveId, ...publicResult } = result;
    res.json(publicResult);
  } catch (e) {
    console.error('[trips/load-plan]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

// POST /api/trips/:id/load-plan/ack — Warehouse Load Plan Acknowledgement (SO-07)
router.post('/:id/load-plan/ack', requireRole('WAREHOUSE', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  const tripId = Number(req.params.id);
  if (!Number.isInteger(tripId) || tripId <= 0) {
    return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
  }

  const { expectedPlanRevision, truckTypeId, note } = req.body || {};
  if(truckTypeId!=null&&(typeof truckTypeId!=='string'||!truckTypeId.trim()||truckTypeId.length>50))return res.status(400).json({message:'ชนิดรถไม่ถูกต้อง'});
  if (expectedPlanRevision == null) {
    return res.status(400).json({ message: 'กรุณาระบุ expectedPlanRevision เพื่อป้องกันการรับทราบแผนที่ตกรุ่น' });
  }

  try {
    const ids=await require('../services/trip-transaction-audit').requireTripAuditIdentity(req.user);
    const result = await wfTransaction(async (tx) => {
      const tripRes = await tx.request()
        .input('tripId', sql.Int, tripId)
        .query(`SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @tripId`);
      
      const trip = tripRes.recordset?.[0];
      if (!trip) {
        const err = new Error('ไม่พบ Trip นี้');
        err.status = 404;
        throw err;
      }

      if (trip.LoadPlanStatus !== 'SALE_CONFIRMED') {
        const err = new Error(`ไม่สามารถรับทราบแผนได้: แผนต้องอยู่ในสถานะ SALE_CONFIRMED (สถานะปัจจุบัน: ${trip.LoadPlanStatus || 'DRAFT'})`);
        err.status = 400;
        throw err;
      }

      await assertTripScopeInTransaction(tx,req.user,tripId);
      const currentRevision = Number(trip.LoadPlanRevision || 1);
      if (Number(expectedPlanRevision) !== currentRevision) {
        const err = new Error(`เวอร์ชันแผนจัดของไม่ตรงกัน (Expected: ${expectedPlanRevision}, Current: ${currentRevision}) กรุณารีเฟรชเพื่อโหลดแผนล่าสุด`);
        err.status = 409;
        throw err;
      }

      const resolvedTypeId = truckTypeId ? String(truckTypeId).trim() : (trip.TruckTypeId || null);
      let resolvedCapacity = trip.TruckCapacityTon || null;
      if (!resolvedTypeId) throw Object.assign(Error('กรุณาเลือกชนิดรถและพิกัดบรรทุกก่อนรับทราบแผน'),{status:400});
      {
        const type=(await tx.request().input('id',sql.NVarChar(50),resolvedTypeId).query('SELECT Id,MaxWeightMain,MaxWeightTrailer FROM wf.TruckType WITH(HOLDLOCK) WHERE Id=@id AND IsActive=1')).recordset?.[0];
        if(!type)throw Object.assign(Error('ชนิดรถไม่มีอยู่หรือปิดใช้งานแล้ว กรุณาโหลดใหม่'),{status:409});
        resolvedCapacity=Number(type.MaxWeightMain||0)+Number(type.MaxWeightTrailer||0);
        if(!Number.isFinite(resolvedCapacity)||resolvedCapacity<=0)throw Object.assign(Error('ชนิดรถยังไม่กำหนดพิกัดบรรทุก'),{status:409});
      }
      const nextRevision=currentRevision+(String(resolvedTypeId||'')!==String(trip.TruckTypeId||'')||Number(resolvedCapacity||0)!==Number(trip.TruckCapacityTon||0)?1:0);

      await tx.request()
        .input('tripId', sql.Int, tripId)
        .input('userId', sql.Int, ids.effective)
        .input('actorDiff', sql.Int, resolveActorIfDifferent(ids.effective, ids.actor))
        .input('truckTypeId', sql.NVarChar(50), resolvedTypeId)
        .input('cap', sql.Decimal(18, 2), resolvedCapacity)
        .input('revision',sql.Int,nextRevision)
        .query(`
          UPDATE wf.SalesTrip
          SET LoadPlanStatus = 'WAREHOUSE_ACK',
              WarehouseAckAt = GETUTCDATE(),
              WarehouseAckBy = @userId,
              TruckTypeId = COALESCE(@truckTypeId, TruckTypeId),
              TruckCapacityTon = COALESCE(@cap, TruckCapacityTon),LoadPlanRevision=@revision,
              UpdatedBy = @userId,
              UpdatedActorUserId = @actorDiff,
              UpdatedAt = GETUTCDATE()
          WHERE TripId = @tripId
        `);

      await require('../services/trip-transaction-audit').logTripChange(tx,{tripId,action:'LOAD_PLAN_ACK',
        before:{status:trip.LoadPlanStatus,revision:currentRevision,truckTypeId:trip.TruckTypeId,capacityTon:trip.TruckCapacityTon},
        after:{status:'WAREHOUSE_ACK',revision:nextRevision,truckTypeId:resolvedTypeId,capacityTon:resolvedCapacity,note},effectiveId:ids.effective});
      return {
        tripId,
        loadPlanStatus: 'WAREHOUSE_ACK',
        loadPlanRevision: nextRevision,
        truckTypeId:resolvedTypeId,truckCapacityTon:resolvedCapacity,
        warehouseAckAt: new Date().toISOString(),
        warehouseAckBy: ids.effective,
        message: 'ฝ่ายคลังรับทราบแผนจัดของเรียบร้อยแล้ว',
        _plate: trip.TransRegistration || null,
      };
    });

    if (result._plate && result.truckTypeId) {
      await upsertTruckPlateProfile({
        truckPlate: result._plate,
        truckTypeId: result.truckTypeId,
        userId: req.user?.sub,
        warehouseVerified: true,
      }).catch(() => {});
    }
    const { _plate, ...publicResult } = result;
    res.json(publicResult);
  } catch (e) {
    console.error('[trips/load-plan/ack]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

// POST /api/trips/:id/load-plan/warehouse-confirm — คลังยืนยันประเภทรถ ลำดับ/ตัวแม่-ตัวลูก แผนการโหลด หรือแจ้งดำเนินการต่อหลัง HOLD
router.post('/:id/load-plan/warehouse-confirm', requireRole('WAREHOUSE', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  const tripId = Number(req.params.id);
  if (!Number.isInteger(tripId) || tripId <= 0) {
    return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
  }

  const {
    truckTypeId,
    sequences,
    overloadReason,
    resumeFromHold,
    markLoaded,
    note,
    splitOverrideAcknowledged,
    splitOverrideSummary,
  } = req.body || {};
  if (truckTypeId != null && (typeof truckTypeId !== 'string' || !truckTypeId.trim() || truckTypeId.length > 50)) {
    return res.status(400).json({ message: 'ชนิดรถไม่ถูกต้อง' });
  }

  try {
    const ids = await require('../services/trip-transaction-audit').requireTripAuditIdentity(req.user);
    const result = await wfTransaction(async (tx) => {
      const txQ = (statement, params = {}) => {
        const r = tx.request();
        for (const [k, v] of Object.entries(params)) r.input(k, v.type, v.value);
        return r.query(statement);
      };

      const tripRes = await txQ(
        `SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @tripId`,
        { tripId: { type: sql.Int, value: tripId } },
      );
      const trip = tripRes.recordset?.[0];
      if (!trip || ['DELETED', 'CANCELLED'].includes(String(trip.Status || '').toUpperCase())) {
        throw Object.assign(new Error('ไม่พบ Trip นี้'), { status: 404 });
      }

      const memRes = await txQ(`SELECT * FROM wf.v_TripMember WHERE TripId = @tripId`, {
        tripId: { type: sql.Int, value: tripId },
      });
      const members = camelizeRows(memRes.recordset || []);

      const liveState = await fetchLoadingPlanLiveState(txQ, tripId, trip.LoadPlanStatus, members, {
        lockForUpdate: true,
      });

      if (liveState.hold.pendingCount > 0) {
        throw Object.assign(
          new Error('ไม่สามารถยืนยันแผนการโหลดได้: มีคำขอแก้ไข/ยกเลิกที่สั่ง HOLD รถรออนุมัติอยู่'),
          { status: 409, code: 'TRIP_ON_HOLD' },
        );
      }

      const wasHold = trip.LoadPlanStatus === 'HOLD';
      if (wasHold && !resumeFromHold) {
        throw Object.assign(
          new Error('ทริปนี้อยู่ในสถานะพักการโหลด (HOLD) กรุณายืนยันดำเนินการต่อพร้อมตรวจสอบแผนการโหลดอีกครั้ง'),
          { status: 409, code: 'HOLD_RESUME_CONFIRM_REQUIRED' },
        );
      }

      const resolvedTypeId = truckTypeId ? String(truckTypeId).trim() : (trip.TruckTypeId || null);
      if (!resolvedTypeId) {
        throw Object.assign(new Error('กรุณาเลือกชนิดรถและพิกัดบรรทุกก่อนยืนยันแผนการโหลด'), { status: 400 });
      }
      const ttRow = (await txQ(
        `SELECT Id, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (HOLDLOCK) WHERE Id=@id AND IsActive=1`,
        { id: { type: sql.NVarChar(50), value: resolvedTypeId } },
      )).recordset?.[0];
      if (!ttRow) {
        throw Object.assign(new Error('ชนิดรถไม่มีอยู่หรือปิดใช้งานแล้ว กรุณาโหลดใหม่'), { status: 409 });
      }
      const resolvedCapacity = Number(ttRow.MaxWeightMain || 0) + Number(ttRow.MaxWeightTrailer || 0);
      if (!Number.isFinite(resolvedCapacity) || resolvedCapacity <= 0) {
        throw Object.assign(new Error('ชนิดรถยังไม่กำหนดพิกัดบรรทุก'), { status: 409 });
      }

      const seqList = Array.isArray(sequences) ? sequences : [];
      const isNonTrailer = !(Number(ttRow.MaxWeightTrailer || 0) > 0);
      const round3 = (v) => Number((Number(v || 0)).toFixed(3));
      const normalizedSeqs = [];
      for (const item of seqList) {
        const rawMq = item.masterQty != null ? Number(item.masterQty) : null;
        const rawCq = item.childQty != null ? Number(item.childQty) : null;
        if ((rawMq != null && rawMq < 0) || (rawCq != null && rawCq < 0)) {
          throw Object.assign(new Error('จำนวนตัวแม่/ตัวลูก ต้องไม่ติดลบ'), { status: 400 });
        }
        let mq = rawMq;
        let cq = rawCq;
        if (isNonTrailer && (mq != null || cq != null)) {
          mq = round3((mq || 0) + (cq || 0));
          cq = 0;
        }
        normalizedSeqs.push({ ...item, masterQty: mq, childQty: cq });
      }

      const nextStatus = liveState.weighing.phase === 'SHIPPED'
        ? 'COMPLETED'
        : liveState.weighing.phase === 'LOADING'
          ? 'LOADING'
          : 'WAREHOUSE_ACK';
      const currentRevision = Number(trip.LoadPlanRevision || 1);
      const changedType = String(resolvedTypeId) !== String(trip.TruckTypeId || '')
        || Number(resolvedCapacity) !== Number(trip.TruckCapacityTon || 0);
      const hasSequences = normalizedSeqs.length > 0;
      const nextRevision = currentRevision + (changedType || wasHold || hasSequences ? 1 : 0);
      const snapshotJson = hasSequences ? JSON.stringify(normalizedSeqs) : null;

      const whActorDiff = resolveActorIfDifferent(ids.effective, ids.actor);
      await txQ(`
        UPDATE wf.SalesTrip
        SET LoadPlanStatus = @nextStatus,
            WarehouseAckAt = GETUTCDATE(),
            WarehouseAckBy = @userId,
            TruckTypeId = @truckTypeId,
            TruckCapacityTon = @cap,
            LoadPlanRevision = @revision,
            LoadPlanSnapshot = COALESCE(@snapshot, LoadPlanSnapshot),
            UpdatedBy = @userId,
            UpdatedActorUserId = @actorDiff,
            UpdatedAt = GETUTCDATE()
        WHERE TripId = @tripId`,
        {
          tripId: { type: sql.Int, value: tripId },
          nextStatus: { type: sql.VarChar(30), value: nextStatus },
          userId: { type: sql.Int, value: ids.effective },
          actorDiff: { type: sql.Int, value: whActorDiff },
          truckTypeId: { type: sql.NVarChar(50), value: resolvedTypeId },
          cap: { type: sql.Decimal(18, 2), value: resolvedCapacity },
          revision: { type: sql.Int, value: nextRevision },
          snapshot: { type: sql.NVarChar(sql.MAX), value: snapshotJson },
        },
      );

      let updatedLines = 0;
      for (const item of normalizedSeqs) {
        const mKind = String(item.memberKind || 'CONFIRMED').toUpperCase();
        const mId = String(item.memberId ?? '').trim();
        const lineNum = Number(item.lineNum ?? item.listNo);
        if (!mId || !Number.isInteger(lineNum) || lineNum <= 0) continue;
        const seqVal = item.loadSequence ?? item.seq;
        const seqNum = seqVal != null ? Number(seqVal) : null;
        let mq = item.masterQty != null ? Number(item.masterQty) : null;
        let cq = item.childQty != null ? Number(item.childQty) : null;

        if (mKind === 'DRAFT') {
          await txQ(`
            UPDATE wf.SalesOrderLine
            SET LoadSequence = COALESCE(@seq, LoadSequence),
                MasterQty = ${isNonTrailer ? 'COALESCE(@mq, QtyTon)' : 'COALESCE(@mq, MasterQty)'},
                ChildQty = ${isNonTrailer ? '0' : 'COALESCE(@cq, ChildQty)'}
            WHERE SoId = @soId AND LineNum = @lineNum`,
            {
              soId: { type: sql.Int, value: Number(mId) },
              lineNum: { type: sql.Int, value: lineNum },
              seq: { type: sql.Int, value: seqNum },
              mq: { type: sql.Decimal(12, 3), value: mq },
              cq: { type: sql.Decimal(12, 3), value: cq },
            },
          );
        } else {
          if (isNonTrailer && mq == null && /^\d+$/.test(mId)) {
            const dtRow = (await txQ(
              `SELECT TOP 1 GoodQty2, FreeFlag FROM dbo.SODT WITH (NOLOCK) WHERE SOID = @soidInt AND DocuType = 103 AND ListNo = @listNo`,
              { soidInt: { type: sql.Int, value: Number(mId) }, listNo: { type: sql.Int, value: lineNum } },
            )).recordset?.[0];
            if (dtRow) {
              mq = String(dtRow.FreeFlag || '').toUpperCase() === 'Y' ? 0 : Number(dtRow.GoodQty2 || 0);
              cq = 0;
            }
          }
          await txQ(`
            IF EXISTS (SELECT 1 FROM wf.SalesOrderLineExt WHERE SOID = @soId AND ListNo = @lineNum)
              UPDATE wf.SalesOrderLineExt
              SET LoadSequence = COALESCE(@seq, LoadSequence),
                  MasterQty = COALESCE(@mq, MasterQty),
                  ChildQty = ${isNonTrailer ? '0' : 'COALESCE(@cq, ChildQty)'}
              WHERE SOID = @soId AND ListNo = @lineNum
            ELSE
              INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, LoadSequence, MasterQty, ChildQty)
              VALUES (@soId, @lineNum, @seq, @mq, ${isNonTrailer ? '0' : '@cq'})`,
            {
              soId: { type: sql.VarChar(50), value: mId },
              lineNum: { type: sql.Int, value: lineNum },
              seq: { type: sql.Int, value: seqNum },
              mq: { type: sql.Decimal(12, 3), value: mq },
              cq: { type: sql.Decimal(12, 3), value: cq },
            },
          );
        }
        updatedLines++;
      }

      if (updatedLines > 0) {
        await refreshUnlockedTripDescriptions(tx, tripId);
      }

      const loadedSoids = [];
      if (markLoaded) {
        for (const m of members) {
          if (String(m.memberKind || '').toUpperCase() !== 'CONFIRMED') continue;
          const soidStr = String(m.soid ?? m.memberId ?? '').trim();
          if (!soidStr) continue;
          const del = liveState.deliveryBy103.get(soidStr);
          const isPicking = Boolean(del && (del.deliveryNo || String(del.pkgStatus || '').toUpperCase() === 'Y') && !del.isLoaded);
          if (!isPicking) continue;

          if (/^\d+$/.test(soidStr)) {
            await txQ(`
              IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderExt WHERE SOID = @soIdStr)
                INSERT INTO wf.SalesOrderExt (SOID, WfRef, SoPrefix, TripId)
                SELECT CONVERT(VARCHAR(50), SOID), DocuNo,
                       CASE WHEN LEFT(DocuNo, 2) = 'AI' THEN 'AI'
                            WHEN LEFT(DocuNo, 1) IN ('I', 'K') THEN LEFT(DocuNo, 1)
                            ELSE 'W' END,
                       @tripId
                FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @soIdInt`,
              {
                soIdStr: { type: sql.VarChar(50), value: soidStr },
                soIdInt: { type: sql.Int, value: Number(soidStr) },
                tripId: { type: sql.Int, value: tripId },
              },
            );
          }
          await txQ(
            `UPDATE wf.SalesOrderExt SET IsLoaded = 1, UpdatedBy = @userId, UpdatedActorUserId = @actorDiff, UpdatedAt = GETUTCDATE() WHERE SOID = @soIdStr`,
            {
              soIdStr: { type: sql.VarChar(50), value: soidStr },
              userId: { type: sql.Int, value: ids.effective },
              actorDiff: { type: sql.Int, value: whActorDiff },
            },
          );
          const auditParts = [];
          if (wasHold) auditParts.push('แจ้งดำเนินการต่อหลัง HOLD');
          if (overloadReason) auditParts.push(`อนุญาตโหลดเกินขีดจำกัด: ${overloadReason}`);
          if (note) auditParts.push(String(note));
          await txQ(`
            INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress, ActorUserId)
            VALUES (@soId, @uid, 'LOADED', 'PICKING', 'LOADED', @note, @ip, @actorId)`,
            {
              soId: { type: sql.VarChar(50), value: soidStr },
              uid: { type: sql.Int, value: ids.effective },
              note: { type: sql.NVarChar(500), value: auditParts.length ? auditParts.join(' · ').slice(0, 500) : null },
              ip: { type: sql.NVarChar(45), value: req.ip || null },
              actorId: { type: sql.Int, value: ids.actor },
            },
          );
          loadedSoids.push(soidStr);
        }
      }

      await require('../services/trip-transaction-audit').logTripChange(tx, {
        tripId,
        action: wasHold ? 'LOAD_PLAN_RESUME_CONFIRM' : 'WAREHOUSE_CONFIRM_LOAD_PLAN',
        before: {
          status: trip.LoadPlanStatus,
          revision: currentRevision,
          truckTypeId: trip.TruckTypeId,
          capacityTon: trip.TruckCapacityTon,
        },
        after: {
          status: nextStatus,
          revision: nextRevision,
          truckTypeId: resolvedTypeId,
          capacityTon: resolvedCapacity,
          updatedLines,
          markLoaded: Boolean(markLoaded),
          overloadReason: overloadReason || null,
          note: note || null,
        },
        effectiveId: ids.effective,
      });

      if (splitOverrideAcknowledged && splitOverrideSummary) {
        await require('../services/trip-transaction-audit').logTripChange(tx, {
          tripId,
          action: 'WAREHOUSE_SPLIT_OVERRIDE',
          before: null,
          after: { summary: String(splitOverrideSummary).slice(0, 500) },
          effectiveId: ids.effective,
          reasonCode: 'WAREHOUSE_SPLIT_OVERRIDE',
        });
      }

      return {
        tripId,
        loadPlanStatus: nextStatus,
        loadPlanRevision: nextRevision,
        truckTypeId: resolvedTypeId,
        truckCapacityTon: resolvedCapacity,
        updatedLines,
        markedLoadedCount: loadedSoids.length,
        warehouseAckAt: new Date().toISOString(),
        warehouseAckBy: ids.effective,
        message: wasHold
          ? 'แจ้งดำเนินการต่อและยืนยันแผนการโหลดอีกครั้งเรียบร้อยแล้ว'
          : 'ยืนยันชนิดรถและแผนการโหลดสินค้าเรียบร้อยแล้ว',
        _plate: trip.TransRegistration || null,
        _loadedSoids: loadedSoids,
      };
    });

    if (result._plate && result.truckTypeId && !isPlaceholderPlate(result._plate)) {
      await upsertTruckPlateProfile({
        truckPlate: result._plate,
        truckTypeId: result.truckTypeId,
        userId: req.user?.sub,
        warehouseVerified: true,
      }).catch(() => {});
    }
    broadcast('trip_updated', { tripId, action: 'warehouse_load_plan_confirmed' });
    for (const soidStr of result._loadedSoids || []) {
      broadcast('so_updated', { id: soidStr, action: 'loaded' });
    }
    const { _plate, _loadedSoids, ...publicResult } = result;
    res.json(publicResult);
  } catch (e) {
    console.error('[trips/load-plan/warehouse-confirm]', e);
    res.status(e.status || 500).json({ code: e.code || undefined, message: e.message });
  }
});

// POST /api/trips
router.post('/', requireRole('SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL'), async (req, res) => {
  try {
    validateBookingNotes(req.body, ['remark']);
    const { tripCode, transRegistration, driverName, truckCapacityTon, orderIds, scheduledDate, deliveryDate } = req.body || {};
    if (orderIds != null && (!Array.isArray(orderIds) || orderIds.some(id => !/^\d+$/.test(String(id)) ||
      !Number.isSafeInteger(Number(id)) || Number(id) <= 0 || Number(id) > 2147483647) ||
      new Set(orderIds.map(Number)).size !== orderIds.length)) {
      return res.status(400).json({ message: 'รายการบิลไม่ถูกต้องหรือมีเลขซ้ำ' });
    }
    const dataWindow = await readGlobalDataWindow();
    const who = businessIds(req.user);
    if (!who.effective || !who.actor) throw Object.assign(new Error('IDENTITY_BINDING_INVALID'), { status: 409 });
    const actor = actorPerspective(req.user);
    const effectiveScope = await getVisibleScope(req.user);
    const actorScope = actor === req.user ? effectiveScope : await getVisibleScope(actor);
    const draftEffective = scopeFilter(effectiveScope, { userCol: 'o.SalesUserId', prefix: 'newDraftEff' });
    const draftActor = scopeFilter(actorScope, { userCol: 'o.SalesUserId', prefix: 'newDraftActor' });
    const nativeEffective = scopeFilter(effectiveScope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'newNativeEff' });
    const nativeActor = scopeFilter(actorScope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'newNativeActor' });
    const rawTripCode = tripCode == null ? '' : String(tripCode).trim();
    if (rawTripCode.length > 50) {
      return res.status(400).json({ message: 'รหัสเที่ยวรถยาวเกินกำหนด' });
    }
    let effectiveTripCode = rawTripCode || null;

    // Lead-time evaluation (SO-03)
    const { resolvePickupPolicy, evaluateTripLeadTime } = require('../services/so-pickup-policy');
    const policy = await resolvePickupPolicy();
    let leadTimeWarning = null;

    const targetDate = scheduledDate || deliveryDate;
    if (targetDate) {
      const leadCheck = evaluateTripLeadTime(targetDate, policy.leadTimeDays, policy.strictMode);
      if (!leadCheck.valid) {
        if (leadCheck.blocked) {
          return res.status(400).json({ message: leadCheck.error });
        }
        leadTimeWarning = leadCheck.warning;
      }
    }

    const rawPlate = String(transRegistration || '').trim();
    const cleanPlate = !isPlaceholderPlate(rawPlate) ? rawPlate : null;

    let newTripId = null;
    let resolvedTruckTypeId = req.body?.truckTypeId || null;
    await wfTransaction(async tx => {
      // SQL Server 2008 indexed views / filtered indexes require these SET
      // options for the membership updates on this transaction connection.
      await tx.request().query(`SET QUOTED_IDENTIFIER ON; SET ANSI_NULLS ON; SET ANSI_PADDING ON;
        SET ANSI_WARNINGS ON; SET CONCAT_NULL_YIELDS_NULL ON; SET NUMERIC_ROUNDABORT OFF; SET ARITHABORT ON;`);
      if (!effectiveTripCode) {
        effectiveTripCode = await require('../services/trip-code').generateNextTripCode(tx);
      }
      const tripReq = tx.request();
      tripReq.input('tripCode', sql.VarChar(50), effectiveTripCode);
      tripReq.input('transRegistration', sql.NVarChar(100), cleanPlate);
      tripReq.input('driverName', sql.VarChar(100), driverName || null);
      // Resolve capacity authoritatively from master
      const capacityInfo = await resolveVehicleCapacity(cleanPlate, req.body?.truckTypeId, truckCapacityTon);
      const masterCapacity = capacityInfo.ratedCapacityTon > 0 ? capacityInfo.ratedCapacityTon : (Number(truckCapacityTon) || null);
      resolvedTruckTypeId = capacityInfo.truckTypeId || req.body?.truckTypeId || null;

      const createActorDiff = resolveActorIfDifferent(who.effective, who.actor);
      tripReq.input('truckCapacityTon', sql.Decimal(18,2), masterCapacity || null);
      tripReq.input('truckTypeId', sql.NVarChar(50), resolvedTruckTypeId);
      tripReq.input('createdBy', sql.Int, who.effective);
      tripReq.input('createdActor', sql.Int, createActorDiff);
      tripReq.input('tripRemark',sql.NVarChar(500),req.body?.remark ?? null);
      tripReq.input('preSling',sql.Bit,!!req.body?.pSling);
      tripReq.input('pickupDueDate', sql.Date, targetDate ? new Date(targetDate) : null);

      const tripRes = await tripReq.query(`
        INSERT INTO wf.SalesTrip (TripCode, TransRegistration, DriverName, TruckCapacityTon, TruckTypeId, CreatedBy, CreatedActorUserId, PickupDueDate, DocumentRevision, TripRemark, PreSlingRequired)
        OUTPUT inserted.TripId
        VALUES (@tripCode, @transRegistration, @driverName, @truckCapacityTon, @truckTypeId, @createdBy, @createdActor, @pickupDueDate, 1, @tripRemark, @preSling)
      `);
      newTripId = tripRes.recordset[0].TripId;

      if (orderIds && orderIds.length > 0) {
        const syncedDraftIds = new Set();
        for (const orderId of orderIds) {
          // IDs from native SO and draft tables occupy different namespaces.
          // Never guess which record the caller meant when both exist.
          const exists = (await tx.request().input('id', sql.Int, Number(orderId))
            .input('textId', sql.VarChar(50), String(Number(orderId)))
            .query(`SELECT (SELECT COUNT(*) FROM wf.SalesOrder WITH(UPDLOCK,HOLDLOCK) WHERE Id=@id) AS DraftCount,
              (SELECT COUNT(*) FROM wf.SalesOrderExt e WITH(UPDLOCK,HOLDLOCK)
               JOIN dbo.SOHD h WITH(UPDLOCK,HOLDLOCK) ON h.SOID=@id AND h.DocuType=103
               WHERE e.SOID=@textId) AS NativeCount`)).recordset?.[0];
          if (!exists || Number(exists.DraftCount) + Number(exists.NativeCount) !== 1)
            throw Object.assign(new Error('ไม่พบรายการบิลที่ระบุ หรือเลขบิลกำกวม'), { status: 409 });
          const addInputs = (request, inputs) => {
            for (const [key, value] of Object.entries(inputs)) request.input(key, value.type, value.value);
            return request;
          };
          const soReq = tx.request();
          soReq.input('tripId', sql.Int, newTripId);
          soReq.input('soId', sql.Int, Number(orderId));
          soReq.input('startUtc', sql.DateTime2, dataWindow.utcInstant);
          addInputs(soReq, { ...draftEffective.inputs, ...draftActor.inputs });
          if (Number(exists.DraftCount) === 1) {
            soReq.input('plate', sql.NVarChar(100), cleanPlate);
            soReq.input('updatedBy', sql.Int, who.effective);
            soReq.input('updatedActor', sql.Int, createActorDiff);
            const linked = await soReq.query(`UPDATE o SET TripId=@tripId,
                TruckPlate=CASE WHEN @plate IS NOT NULL AND ISNULL(o.NoTruckRequired,0)=0 AND o.SoPrefix<>'AI' AND ${notControlTicketPlateSql('o.TruckPlate')} THEN @plate ELSE o.TruckPlate END,
                UpdatedBy=@updatedBy,
                UpdatedActorUserId=@updatedActor,
                UpdatedAt=GETUTCDATE()
              FROM wf.SalesOrder o
              WHERE o.Id=@soId AND o.TripId IS NULL AND o.CreatedAt>=@startUtc
                AND ${draftEffective.sql} AND ${draftActor.sql}`);
            if (Number(linked.rowsAffected?.[0]) !== 1)
              throw Object.assign(new Error('บิลอยู่นอกช่วงข้อมูล ไม่มีสิทธิ์ หรืออยู่ในเที่ยวอื่น'), { status: 409 });
            if (cleanPlate) {
              const drRow = (await tx.request().input('id', sql.Int, Number(orderId)).query(`
                SELECT Id, WfRef, DeliveryDate, CustId,
                       CASE WHEN COL_LENGTH('wf.SalesOrder','ReservedSOID') IS NOT NULL THEN ReservedSOID ELSE NULL END AS ReservedSOID
                FROM wf.SalesOrder WHERE Id=@id
              `)).recordset?.[0];
              if (drRow?.ReservedSOID) {
                const { syncDraftNative103 } = require('../services/draft-native-103');
                await syncDraftNative103(tx, {
                  soId: drRow.Id,
                  wfRef: drRow.WfRef,
                  deliveryDate: drRow.DeliveryDate,
                  custId: drRow.CustId,
                  user: req.user,
                  isCreate: false,
                });
                syncedDraftIds.add(Number(drRow.Id));
              }
            }
            continue;
          }
          // a WinSpeed bill (re-confirmed after an edit) joins through its extension; it used to be left out, so
          // the confirm that follows found an empty trip (UAT full loop 2026-10-09, FL13). Only a bill in no
          // trip yet, and a salesperson's own bill.
          const nativeReq = tx.request()
            .input('tripId', sql.Int, newTripId)
            .input('soid', sql.VarChar(50), String(Number(orderId)))
            .input('id', sql.Int, Number(orderId))
            .input('startDate', sql.Date, dataWindow.businessDate)
            .input('updatedBy', sql.Int, who.effective)
            .input('updatedActor', sql.Int, createActorDiff);
          addInputs(nativeReq, { ...nativeEffective.inputs, ...nativeActor.inputs });
          const linked = await nativeReq.query(`UPDATE e SET TripId=@tripId, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE()
            FROM wf.SalesOrderExt e JOIN dbo.SOHD h ON h.SOID=@id AND h.DocuType=103
            WHERE e.SOID=@soid AND e.TripId IS NULL AND h.DocuDate>=@startDate
              AND ${nativeEffective.sql} AND ${nativeActor.sql}`);
          if (Number(linked.rowsAffected?.[0]) !== 1)
            throw Object.assign(new Error('บิลอยู่นอกช่วงข้อมูล ไม่มีสิทธิ์ หรืออยู่ในเที่ยวอื่น'), { status: 409 });
        }
        await refreshUnlockedTripDescriptions(tx, newTripId, { skipDraftIds: syncedDraftIds });
      }
    });

    const finalPlate = cleanPlate;
    const finalTypeId = resolvedTruckTypeId;
    if (finalPlate && finalTypeId) {
      const { upsertTruckPlateProfile } = require('../services/truck-plate-profile');
      await upsertTruckPlateProfile({ truckPlate: finalPlate, truckTypeId: finalTypeId, userId: who?.effective }).catch(() => {});
    }

    res.json({ message: 'สร้าง Trip สำเร็จ', tripId: newTripId, tripCode: effectiveTripCode, warning: leadTimeWarning });
  } catch (error) {
    console.error('[trips]', error);
    res.status(error.status || 500).json({ message: error.message });
  }
});

// PUT /api/trips/:id
router.put('/:id', requireRole('SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  try {
    const body = validateBookingNotes(req.body || {}, ['remark']);
    const tripId = Number(req.params.id);
    if (!Number.isInteger(tripId) || !Number.isInteger(body.expectedRevision))
      return res.status(400).json({ message: 'ต้องระบุ TripId และ expectedRevision' });
    // Membership changes belong to the explicit assignment workflow, not metadata editing.
    if (body.orderIds !== undefined) return res.status(400).json({message:'การแก้ไขข้อมูลเที่ยวรถไม่รองรับการเปลี่ยนสมาชิก'});
    const hasExplicitPickupDue = Object.prototype.hasOwnProperty.call(body, 'pickupDueDate');
    let targetDate = null;
    if (hasExplicitPickupDue) {
      const raw = body.pickupDueDate;
      if (raw !== null && raw !== '') {
        const str = typeof raw === 'string' ? raw.trim() : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(str) || Number.isNaN(new Date(`${str}T00:00:00Z`).getTime())) {
          return res.status(400).json({ message: 'วันนัดรับสินค้าไม่ถูกต้อง (YYYY-MM-DD)' });
        }
        targetDate = str;
      }
    } else {
      const fallback = body.scheduledDate || body.deliveryDate;
      if (fallback && typeof fallback === 'string' && fallback.trim()) {
        targetDate = fallback.trim();
      }
    }
    const { resolvePickupPolicy, evaluateTripLeadTime } = require('../services/so-pickup-policy');
    const policy = await resolvePickupPolicy();
    const check = targetDate ? evaluateTripLeadTime(targetDate, policy.leadTimeDays, policy.strictMode) : null;
    if (check?.blocked) return res.status(400).json({message:check.error});
    const result = await wfTransaction(async tx => {
      const { lockConfirmationResource } = require('../services/draft-confirmation');
      await lockConfirmationResource(tx, 'ConfirmTrip_' + tripId);
      const trip = (await tx.request().input('id',sql.Int,tripId).query(
        'SELECT * FROM wf.SalesTrip WITH (UPDLOCK,HOLDLOCK) WHERE TripId=@id')).recordset[0];
      if (!trip) throw Object.assign(new Error('ไม่พบเที่ยวรถ'),{status:404});
      await assertTripScopeInTransaction(tx,req.user,tripId);
      if (!hasRole(req.user,'ADMIN','C_LEVEL','MANAGER','COUNTER_SALES') && Number(trip.CreatedBy)!==Number(req.user.sub))
        throw Object.assign(new Error('ไม่มีสิทธิ์แก้ไขเที่ยวรถของผู้อื่น'),{status:403});
      if (!['DRAFT', 'CONFIRMED'].includes(trip.Status) || Number(trip.DocumentRevision) !== body.expectedRevision)
        throw Object.assign(new Error('สถานะหรือ revision เปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่'),{status:409});
      const members = (await tx.request().input('id',sql.Int,tripId).query(`
        SELECT Id, Status, WfRef, DeliveryDate, CustId, NoTruckRequired, SoPrefix, TruckPlate,
               CASE WHEN COL_LENGTH('wf.SalesOrder', 'ReservedSOID') IS NOT NULL THEN ReservedSOID ELSE NULL END AS ReservedSOID
        FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
        WHERE TripId = @id AND Status NOT IN ('CANCELLED', 'DELETED')
        ORDER BY Id
      `)).recordset;
      if (members.some(m=>!['DRAFT','CONFIRMED'].includes(m.Status))) throw Object.assign(new Error('แก้ไขได้เฉพาะทริปที่ยังเป็นเอกสาร 103 เท่านั้น'),{status:409});
      const confirmedMembers = trip.Status === 'CONFIRMED'
        ? ((await tx.request().input('id', sql.Int, tripId).query(`
            SELECT e.SOID, e.NoTruckRequired, e.SoPrefix, h.DocuType, h.DocuStatus, RTRIM(h.TransRegistration) AS TruckPlate
            FROM wf.SalesOrderExt e WITH (UPDLOCK, HOLDLOCK)
            JOIN dbo.SOHD h WITH (NOLOCK) ON CONVERT(VARCHAR(50), h.SOID) = e.SOID
            WHERE e.TripId = @id AND ISNULL(e.IsDeleted, 0) = 0 AND ISNULL(h.DocuStatus, 'N') <> 'C'
            ORDER BY e.SOID
          `)).recordset || [])
        : [];
      if (trip.Status === 'CONFIRMED') {
        if (confirmedMembers.some(cm => Number(cm.DocuType) !== 103)) {
          throw Object.assign(new Error('แก้ไขเที่ยวรถโดยตรงได้เฉพาะเอกสาร 103 ที่ยังไม่ออกใบสั่งขาย (104) และยังไม่เข้าชั่ง'), { status: 409, code: 'NOT_EDITABLE_103' });
        }
        const { findIssuedDelivery } = require('../services/native-status');
        for (const cm of confirmedMembers) {
          const issued = await findIssuedDelivery(cm.SOID);
          if (issued) {
            throw Object.assign(new Error(`บิลในเที่ยวรถออกใบสั่งขาย ${issued} แล้ว แก้ไขโดยตรงไม่ได้`), { status: 409, code: 'WINSPEED_DELIVERY_ISSUED' });
          }
          if (/^\d+$/.test(String(cm.SOID))) {
            const scaleRow = (await tx.request().input('soid', sql.Int, Number(cm.SOID)).query(`
              SELECT TOP 1 w.Id
              FROM dbo.WGHD w WITH (NOLOCK)
              WHERE w.WGType = 'SO' AND RTRIM(w.Status) IN ('1', '2', '3')
                AND (w.SPID = @soid OR EXISTS (SELECT 1 FROM dbo.WGDT d WITH (NOLOCK) WHERE d.WGHDId = w.Id AND d.SPID = @soid))
            `)).recordset?.[0];
            if (scaleRow) {
              throw Object.assign(new Error('มีบิลในเที่ยวรถเข้าชั่งน้ำหนักแล้ว แก้ไขโดยตรงไม่ได้'), { status: 409, code: 'WINSPEED_WEIGHING_STARTED' });
            }
          }
        }
      }
      const value = body.transRegistration === undefined ? trip.TransRegistration : body.transRegistration;
      const plate = String(value || '').trim();
      const cleanPlate = !isPlaceholderPlate(plate) ? plate : null;
      const nextPickupDueDate = hasExplicitPickupDue
        ? (targetDate ? new Date(targetDate) : null)
        : (targetDate ? new Date(targetDate) : (trip.PickupDueDate || null));
      if (trip.Status === 'CONFIRMED' && hasExplicitPickupDue && !targetDate && trip.PickupDueDate != null) {
        throw Object.assign(new Error('ไม่สามารถล้างวันนัดรับสินค้าของเที่ยวรถที่ยืนยันแล้วได้'), { status: 400 });
      }
      const requestedTypeId = body.truckTypeId === undefined ? trip.TruckTypeId : (body.truckTypeId || null);
      const cap = await resolveVehicleCapacity(cleanPlate, requestedTypeId, body.truckCapacityTon ?? trip.TruckCapacityTon);
      const resolvedTypeId = body.truckTypeId === '' ? null : (cap.truckTypeId || requestedTypeId || null);
      const resolvedCap = body.truckTypeId === '' ? null : (cap.ratedCapacityTon || trip.TruckCapacityTon || null);
      const editStamp = resolveTraceStamp(req.user);
      await tx.request().input('id',sql.Int,tripId).input('plate',sql.NVarChar(100),cleanPlate)
        .input('driver',sql.NVarChar(100),body.driverName === undefined ? trip.DriverName : body.driverName)
        .input('cap',sql.Decimal(18,2),resolvedCap)
        .input('type',sql.NVarChar(50),resolvedTypeId)
        .input('pickupDueDate',sql.Date,nextPickupDueDate)
        .input('tripRemark',sql.NVarChar(500),body.remark === undefined ? trip.TripRemark : body.remark)
        .input('preSling',sql.Bit,body.pSling === undefined ? trip.PreSlingRequired : !!body.pSling)
        .input('updatedBy',sql.Int,editStamp.userId)
        .input('updatedActor',sql.Int,editStamp.actorUserId)
        .query(`UPDATE wf.SalesTrip SET TransRegistration=@plate, DriverName=@driver, PickupDueDate=@pickupDueDate, TripRemark=@tripRemark, PreSlingRequired=@preSling,
          TruckCapacityTon=@cap, TruckTypeId=@type, WarehouseAckAt=NULL, WarehouseAckBy=NULL,
          DocumentRevision=DocumentRevision+1, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE TripId=@id`);
      const { syncDraftNative103 } = require('../services/draft-native-103');
      const {
        inspectReservedNativeState,
        DRAFT_DRIFTED_ERROR_CODE,
        DRAFT_DRIFTED_MESSAGE,
      } = require('../services/draft-auto-promote');
      const txQuery = (text, inputs = {}) => {
        const r = tx.request();
        for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
        return r.query(text);
      };
      for (const member of members) {
        if (member.ReservedSOID) {
          const nativeState = await inspectReservedNativeState(txQuery, member.ReservedSOID);
          if (nativeState?.isDrifted) {
            throw Object.assign(new Error(DRAFT_DRIFTED_MESSAGE), {
              status: 409,
              code: DRAFT_DRIFTED_ERROR_CODE,
            });
          }
        }
      }
      for (const member of members) {
        const isTicket = Boolean(member.NoTruckRequired || member.SoPrefix === 'AI' || isControlTicketPlate(member.TruckPlate));
        await tx.request().input('id',sql.Int,member.Id)
          .input('plate',sql.NVarChar(100),isTicket ? member.TruckPlate : cleanPlate)
          .input('ps',sql.Bit,body.pSling === undefined ? null : !!body.pSling)
          .input('updatedBy',sql.Int,editStamp.userId)
          .input('updatedActor',sql.Int,editStamp.actorUserId)
          .query(`UPDATE wf.SalesOrder SET TruckPlate=@plate,
            PSling=COALESCE(@ps,PSling),
            UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor,
            UpdatedAt=GETUTCDATE() WHERE Id=@id`);
        if (body.loadInOrder !== undefined) await tx.request().input('id',sql.Int,member.Id)
          .input('ordered',sql.Bit,!!body.loadInOrder).query(`UPDATE wf.SalesOrderLine
            SET LoadSequence=CASE WHEN @ordered=0 OR ISNULL(IsGiveaway, 0)=1 THEN NULL ELSE COALESCE(LoadSequence,LineNum) END WHERE SoId=@id`);
        if (member.ReservedSOID) {
          await syncDraftNative103(tx, {
            soId: member.Id,
            wfRef: member.WfRef,
            deliveryDate: member.DeliveryDate,
            custId: member.CustId,
            user: req.user,
            isCreate: false,
          });
        }
      }
      for (const cm of confirmedMembers) {
        const isTicket = Boolean(cm.NoTruckRequired || cm.SoPrefix === 'AI' || isControlTicketPlate(cm.TruckPlate));
        if (!isTicket) {
          await tx.request()
            .input('soid', sql.VarChar(50), String(cm.SOID))
            .input('plate', sql.NVarChar(100), cleanPlate)
            .query(`UPDATE dbo.SOHD SET TransRegistration=@plate WHERE CONVERT(VARCHAR(50), SOID)=@soid AND DocuType=103`);
        }
        const cmReq = tx.request()
          .input('soid', sql.VarChar(50), String(cm.SOID))
          .input('ps', sql.Bit, body.pSling === undefined ? null : !!body.pSling)
          .input('updatedBy', sql.Int, editStamp.userId)
          .input('updatedActor', sql.Int, editStamp.actorUserId);
        let pickupSetSql = '';
        if (nextPickupDueDate) {
          cmReq.input('pDate', sql.Date, nextPickupDueDate);
          pickupSetSql = `, PickupDueDate=@pDate, PickupDueType='EXPLICIT'`;
        }
        await cmReq.query(`UPDATE wf.SalesOrderExt SET PSling=COALESCE(@ps,PSling)${pickupSetSql}, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE SOID=@soid`);
        if (body.loadInOrder !== undefined) {
          await tx.request()
            .input('soid', sql.VarChar(50), String(cm.SOID))
            .input('ordered', sql.Bit, !!body.loadInOrder)
            .query(`UPDATE wf.SalesOrderLineExt SET LoadSequence=CASE WHEN @ordered=0 OR ISNULL(IsGiveaway, 0)=1 THEN NULL ELSE COALESCE(LoadSequence,ListNo) END WHERE SOID=@soid`);
        }
        await refreshBookingDescription(tx, cm.SOID, null);
      }
      let resolvedIncidentCount = 0;
      if (trip.Status === 'CONFIRMED' && nextPickupDueDate) {
        const pickupDueDateStr = new Date(nextPickupDueDate).toISOString().slice(0, 10);
        const resolveNote = `[RESOLVED_BEFORE_WEIGH] กำหนดวันนัดรับสินค้า ${pickupDueDateStr} ทันก่อนรถเข้าตาชั่ง (ผ่านเกณฑ์)`;
        const hasResCol = await hasColumn((t) => tx.request().query(t), 'wf.RuleIncident', 'ResolutionCode');
        const resColSet = hasResCol ? `, ResolutionCode = 'RESOLVED_BEFORE_WEIGH'` : '';
        const memberSoids = confirmedMembers.map(cm => Number(cm.SOID)).filter(n => Number.isSafeInteger(n) && n > 0);
        const resReq = tx.request()
          .input('by', sql.Int, editStamp.userId)
          .input('note', sql.NVarChar(500), resolveNote)
          .input('keyLike', sql.NVarChar(120), `CONFIRM_WITHOUT_PICKUP_DATE:TRIP:${tripId}:%`);
        let soidClause = '';
        if (memberSoids.length > 0) {
          const spNames = memberSoids.map((sid, idx) => { const k = `rs${idx}`; resReq.input(k, sql.Int, sid); return `@${k}`; });
          soidClause = ` OR SOID IN (${spNames.join(', ')})`;
        }
        const resUpd = await resReq.query(`
          UPDATE wf.RuleIncident
          SET Status = 'ACK', AckBy = @by, AckAt = SYSUTCDATETIME(), AckNote = @note${resColSet}
          WHERE Status = 'OPEN'
            AND IncidentType = 'CONFIRM_WITHOUT_PICKUP_DATE'
            AND (IncidentKey LIKE @keyLike${soidClause});
          SELECT @@ROWCOUNT AS Affected;
        `);
        resolvedIncidentCount = Number(resUpd.recordset?.[0]?.Affected || 0);
      }
      return {
        tripId,
        tripCode: trip.TripCode,
        documentRevision: trip.DocumentRevision + 1,
        pickupDueDate: nextPickupDueDate ? new Date(nextPickupDueDate).toISOString().slice(0, 10) : null,
        resolvedIncidentCount,
        _plate: cleanPlate,
        _truckTypeId: resolvedTypeId,
      };
    });
    if (result._plate && result._truckTypeId) {
      const { upsertTruckPlateProfile } = require('../services/truck-plate-profile');
      await upsertTruckPlateProfile({
        truckPlate: result._plate,
        truckTypeId: result._truckTypeId,
        userId: req.user?.sub || null,
      }).catch(() => {});
    }
    if (result.resolvedIncidentCount > 0) {
      try { broadcast('incident_updated', { source: 'trip_pickup_date_put', tripId }); } catch { /* non-fatal */ }
    }
    const { _plate, _truckTypeId, ...publicResult } = result;
    res.json({...publicResult,warning:check?.warning || null});
  } catch (error) { res.status(error.status || 500).json({message:error.message, ...(error.code ? { code: error.code } : {})}); }
});

// PATCH /api/trips/:id/pickup-date — Dedicated lightweight pickup date setter (allowed even after 104 issued, blocked once weighing starts)
router.patch('/:id/pickup-date', requireRole('SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      return res.status(400).json({ message: 'รหัสเที่ยวรถไม่ถูกต้อง' });
    }
    const rawDate = req.body?.pickupDueDate;
    const pickupDueDateStr = typeof rawDate === 'string' ? rawDate.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDueDateStr) || Number.isNaN(new Date(`${pickupDueDateStr}T00:00:00Z`).getTime())) {
      return res.status(400).json({ message: 'กรุณาระบุวันนัดรับสินค้าในรูปแบบ YYYY-MM-DD' });
    }
    const { resolvePickupPolicy, evaluateTripLeadTime } = require('../services/so-pickup-policy');
    const policy = await resolvePickupPolicy();
    const check = evaluateTripLeadTime(pickupDueDateStr, policy.leadTimeDays, policy.strictMode);
    if (check?.blocked) return res.status(400).json({ message: check.error });

    const { hasColumn } = require('../services/request-context');
    const { resolveTraceStamp } = require('../services/record-trace');
    const { logChangeEvent } = require('../services/policy-contract');

    const result = await wfTransaction(async tx => {
      const { lockConfirmationResource } = require('../services/draft-confirmation');
      await lockConfirmationResource(tx, 'ConfirmTrip_' + tripId);
      const trip = (await tx.request().input('id', sql.Int, tripId).query(
        'SELECT * FROM wf.SalesTrip WITH (UPDLOCK, HOLDLOCK) WHERE TripId = @id'
      )).recordset?.[0];
      if (!trip) throw Object.assign(new Error('ไม่พบเที่ยวรถ'), { status: 404 });
      await assertTripScopeInTransaction(tx, req.user, tripId);

      if (!['DRAFT', 'CONFIRMED'].includes(trip.Status)) {
        throw Object.assign(new Error('สามารถกำหนดวันนัดรับได้เฉพาะเที่ยวรถสถานะ DRAFT หรือ CONFIRMED เท่านั้น'), { status: 409 });
      }

      const draftMembers = (await tx.request().input('id', sql.Int, tripId).query(`
        SELECT Id, SalesUserId,
               CASE WHEN COL_LENGTH('wf.SalesOrder', 'ReservedSOID') IS NOT NULL THEN ReservedSOID ELSE NULL END AS ReservedSOID
        FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
        WHERE TripId = @id AND Status NOT IN ('CANCELLED', 'DELETED')
      `)).recordset || [];

      const confirmedMembers = (await tx.request().input('id', sql.Int, tripId).query(`
        SELECT e.SOID, e.SalesUserId
        FROM wf.SalesOrderExt e WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON CONVERT(VARCHAR(50), h.SOID) = e.SOID
        WHERE e.TripId = @id
          AND ISNULL(e.IsDeleted, 0) = 0
          AND ISNULL(h.DocuStatus, 'N') <> 'C'
      `)).recordset || [];

      const isElevated = hasRole(req.user, 'ADMIN', 'C_LEVEL', 'MANAGER', 'COUNTER_SALES');
      if (!isElevated) {
        const meId = Number(req.user.sub);
        const ownsTrip = Number(trip.CreatedBy) === meId
          || draftMembers.some(m => Number(m.SalesUserId) === meId)
          || confirmedMembers.some(m => Number(m.SalesUserId) === meId);
        if (!ownsTrip) {
          throw Object.assign(new Error('ไม่มีสิทธิ์แก้ไขวันนัดรับสินค้าของเที่ยวรถผู้อื่น'), { status: 403 });
        }
      }

      const activeSoids = [
        ...new Set([
          ...confirmedMembers.map(cm => Number(cm.SOID)),
          ...draftMembers.map(dm => Number(dm.ReservedSOID)),
        ].filter(n => Number.isSafeInteger(n) && n > 0)),
      ];

      for (const soid of activeSoids) {
        const scaleRow = (await tx.request().input('soid', sql.Int, soid).query(`
          SELECT TOP 1 w.Id
          FROM dbo.WGHD w WITH (NOLOCK)
          WHERE w.WGType = 'SO'
            AND RTRIM(ISNULL(w.Status, '')) IN ('1', '2', '3')
            AND (
              w.SPID = @soid
              OR EXISTS (SELECT 1 FROM dbo.WGDT d WITH (NOLOCK) WHERE d.WGHDId = w.Id AND d.SPID = @soid)
            )
        `)).recordset?.[0];
        if (scaleRow) {
          throw Object.assign(new Error('มีบิลในเที่ยวรถเข้าตาชั่งแล้ว ไม่สามารถแก้ไขวันนัดรับสินค้าได้'), {
            status: 409,
            code: 'WINSPEED_WEIGHING_STARTED',
          });
        }
      }

      const editStamp = resolveTraceStamp(req.user);
      const nextDateObj = new Date(pickupDueDateStr);
      // Do NOT reset WarehouseAckAt or LoadPlanStatus when only setting pickupDueDate!
      await tx.request()
        .input('id', sql.Int, tripId)
        .input('pickupDueDate', sql.Date, nextDateObj)
        .input('updatedBy', sql.Int, editStamp.userId)
        .input('updatedActor', sql.Int, editStamp.actorUserId)
        .query(`
          UPDATE wf.SalesTrip
          SET PickupDueDate = @pickupDueDate,
              DocumentRevision = DocumentRevision + 1,
              UpdatedBy = @updatedBy,
              UpdatedActorUserId = @updatedActor,
              UpdatedAt = GETUTCDATE()
          WHERE TripId = @id
        `);

      for (const dm of draftMembers) {
        await tx.request()
          .input('id', sql.Int, Number(dm.Id))
          .input('pickupDueDate', sql.Date, nextDateObj)
          .input('updatedBy', sql.Int, editStamp.userId)
          .input('updatedActor', sql.Int, editStamp.actorUserId)
          .query(`
            UPDATE wf.SalesOrder
            SET PickupDueDate = @pickupDueDate,
                PickupDueType = 'EXPLICIT',
                UpdatedBy = @updatedBy,
                UpdatedActorUserId = @updatedActor,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @id
          `);
      }

      for (const cm of confirmedMembers) {
        await tx.request()
          .input('soid', sql.VarChar(50), String(cm.SOID))
          .input('pickupDueDate', sql.Date, nextDateObj)
          .input('updatedBy', sql.Int, editStamp.userId)
          .input('updatedActor', sql.Int, editStamp.actorUserId)
          .query(`
            UPDATE wf.SalesOrderExt
            SET PickupDueDate = @pickupDueDate,
                PickupDueType = 'EXPLICIT',
                UpdatedBy = @updatedBy,
                UpdatedActorUserId = @updatedActor,
                UpdatedAt = GETUTCDATE()
            WHERE SOID = @soid
          `);
      }

      const resolveNote = `[RESOLVED_BEFORE_WEIGH] กำหนดวันนัดรับสินค้า ${pickupDueDateStr} ทันก่อนรถเข้าตาชั่ง (ผ่านเกณฑ์)`;
      const hasResCol = await hasColumn((t) => tx.request().query(t), 'wf.RuleIncident', 'ResolutionCode');
      const resColSet = hasResCol ? `, ResolutionCode = 'RESOLVED_BEFORE_WEIGH'` : '';
      const resReq = tx.request()
        .input('by', sql.Int, editStamp.userId)
        .input('note', sql.NVarChar(500), resolveNote)
        .input('keyLike', sql.NVarChar(120), `CONFIRM_WITHOUT_PICKUP_DATE:TRIP:${tripId}:%`);
      let soidClause = '';
      if (activeSoids.length > 0) {
        const spNames = activeSoids.map((sid, idx) => { const k = `ps${idx}`; resReq.input(k, sql.Int, sid); return `@${k}`; });
        soidClause = ` OR SOID IN (${spNames.join(', ')})`;
      }
      const resUpd = await resReq.query(`
        UPDATE wf.RuleIncident
        SET Status = 'ACK', AckBy = @by, AckAt = SYSUTCDATETIME(), AckNote = @note${resColSet}
        WHERE Status = 'OPEN'
          AND IncidentType = 'CONFIRM_WITHOUT_PICKUP_DATE'
          AND (IncidentKey LIKE @keyLike${soidClause});
        SELECT @@ROWCOUNT AS Affected;
      `);
      const resolvedIncidentCount = Number(resUpd.recordset?.[0]?.Affected || 0);

      await logChangeEvent(tx, {
        entityType: 'SALES_TRIP',
        entityId: String(tripId),
        action: 'TRIP_PICKUP_DATE_SET',
        beforeJson: { pickupDueDate: trip.PickupDueDate ? new Date(trip.PickupDueDate).toISOString().slice(0, 10) : null },
        afterJson: { pickupDueDate: pickupDueDateStr, resolvedIncidentCount },
        reasonCode: 'TRIP_PICKUP_DATE_SET',
        reasonText: `Set pickup due date to ${pickupDueDateStr} (resolved ${resolvedIncidentCount} open missing-pickup incident(s))`,
        userId: String(editStamp.userId || req.user.sub),
        ipAddress: req.ip,
      });

      return { ok: true, tripId, pickupDueDate: pickupDueDateStr, resolvedIncidentCount };
    });

    invalidateBoardCache();
    try { broadcast('trip_updated', { tripId, action: 'pickup_date_set', pickupDueDate: result.pickupDueDate }); } catch { /* non-fatal */ }
    try { broadcast('incident_updated', { source: 'trip_pickup_date_set', tripId, resolvedIncidentCount: result.resolvedIncidentCount }); } catch { /* non-fatal */ }

    return res.json({ ...result, warning: check?.warning || null });
  } catch (error) {
    return res.status(error.status || 500).json({ message: error.message, ...(error.code ? { code: error.code } : {}) });
  }
});

// POST /api/trips/:id/confirm — Atomic Trip Confirmation and Residual Split (SO-05)
router.post('/:id/confirm', requireCapability('so.confirm'), requireTripInScope, async (req, res) => {
  const tripId = Number(req.params.id);
  if (!Number.isInteger(tripId) || tripId <= 0) {
    return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
  }

  const { confirmedOrderIds, transRegistration, driverName, pickupDueDate, allowMissingPickupDate, idempotencyKey, expectedRevision } = req.body || {};

  if (!Array.isArray(confirmedOrderIds) || confirmedOrderIds.length === 0) {
    return res.status(400).json({ message: 'กรุณาเลือกใบสั่งขาย (SO) ที่ต้องการยืนยันในเที่ยวนี้อย่างน้อย 1 รายการ' });
  }

  // R5-1 / F-06: Inspect member orders to determine if this is a control-ticket / no-truck trip
  const cleanOrderIds = confirmedOrderIds.map(id => String(id).replace(/^(DRAFT|NATIVE):/, '').trim()).filter(Boolean);
  const numericIds = cleanOrderIds.map(Number).filter(n => Number.isInteger(n) && n > 0);

  const [hasPromoZeroConfirmDraft, hasPromoZeroConfirmExt] = await Promise.all([
    hasColumn(wfQuery, 'wf.SalesOrder', 'IsPromoZeroControlTicket'),
    hasColumn(wfQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'),
  ]);
  let memberOrders = [];
  if (numericIds.length > 0) {
    const idList = numericIds.join(',');
    memberOrders = (await wfQuery(`
      SELECT Id, NoTruckRequired, TruckPlate, SoPrefix,
             ${hasPromoZeroConfirmDraft ? 'ISNULL(IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket
      FROM wf.SalesOrder WHERE Id IN (${idList})
      UNION ALL
      SELECT soe.SOID AS Id, soe.NoTruckRequired, soh.TransRegistration AS TruckPlate, soe.SoPrefix,
             ${hasPromoZeroConfirmExt ? 'ISNULL(soe.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket
      FROM wf.SalesOrderExt soe
      LEFT JOIN dbo.SOHD soh ON soh.SOID = soe.SOID
      WHERE soe.SOID IN (${idList})
    `)).recordset || [];
  }

  const isTicketBill = (b) => Boolean(
    isControlTicketPlate(b.TruckPlate) ||
    b.SoPrefix === 'AI' ||
    b.IsPromoZeroControlTicket
  );
  const isNoTruckBill = (b) => Boolean(b.NoTruckRequired === 1 || b.NoTruckRequired === true) && !isTicketBill(b);
  const isNormalTruckBill = (b) => !isTicketBill(b) && !isNoTruckBill(b);

  const ticketCount = memberOrders.filter(isTicketBill).length;
  const noTruckCount = memberOrders.filter(isNoTruckBill).length;
  const normalTruckCount = memberOrders.filter(isNormalTruckBill).length;

  const isAllControlTicket = memberOrders.length > 0 && ticketCount === memberOrders.length;
  const isAllNoTruck = memberOrders.length > 0 && noTruckCount === memberOrders.length;
  const isMixedTicketTrip = ticketCount > 0 && ticketCount < memberOrders.length;

  if (isMixedTicketTrip) {
    return res.status(400).json({
      code: 'MIXED_CONTROL_TICKET_TRIP',
      message: 'เที่ยวนี้มีทั้งตั๋วคุมและบิลประเภทอื่นปนกัน กรุณาแยกเที่ยวรถสำหรับตั๋วคุม'
    });
  }

  let cleanTruckPlate = null;
  if (isAllControlTicket) {
    const existingTicketPlate = memberOrders
      .map(b => String(b.TruckPlate || '').trim())
      .find(p => isControlTicketPlate(p));
    cleanTruckPlate = existingTicketPlate || 'ตั๋วคุม';
  } else if (isAllNoTruck) {
    const raw = String(transRegistration || '').trim();
    cleanTruckPlate = !isPlaceholderPlate(raw) ? raw : null;
  } else {
    cleanTruckPlate = String(transRegistration || '').trim() || null;
  }

  if (!isAllControlTicket && !isAllNoTruck) {
    if (!cleanTruckPlate || isPlaceholderPlate(cleanTruckPlate)) {
      return res.status(400).json({ message: 'การยืนยันเที่ยวรถจำเป็นต้องระบุทะเบียนรถ (ไม่สามารถยืนยันแบบไม่ระบุรถได้)' });
    }
  }

  // Match WinSpeed legacy convention: tag trip plate with " (ตัดตั๋ว)" ONLY when all selected bills
  // are pure cut-ticket bills; individual drafts still format their own plate inside confirmDraft.
  const baseTruckPlate = !isAllControlTicket && cleanTruckPlate
    ? stripCutTicketSuffix(cleanTruckPlate)
    : cleanTruckPlate;
  cleanTruckPlate = baseTruckPlate;
  if (!isAllControlTicket && baseTruckPlate && numericIds.length > 0) {
    const idListCut = numericIds.join(',');
    try {
      const cutCheckRes = await wfQuery(`
        SELECT
          COUNT(DISTINCT BillKey) AS BillCount,
          SUM(CASE WHEN HasCut = 1 AND HasNonCut = 0 THEN 1 ELSE 0 END) AS PureCutCount
        FROM (
          SELECT
            'D#' + CONVERT(varchar(30), SoId) AS BillKey,
            MAX(CASE WHEN ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN 1 ELSE 0 END) AS HasCut,
            MAX(CASE WHEN ISNULL(IsGiveaway, 0) = 0 AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0 THEN 1 ELSE 0 END) AS HasNonCut
          FROM wf.SalesOrderLine WITH (NOLOCK)
          WHERE SoId IN (${idListCut})
          GROUP BY SoId
          UNION ALL
          SELECT
            'E#' + CONVERT(varchar(30), SOID) AS BillKey,
            MAX(CASE WHEN ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN 1 ELSE 0 END) AS HasCut,
            MAX(CASE WHEN ISNULL(IsGiveaway, 0) = 0 AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0 THEN 1 ELSE 0 END) AS HasNonCut
          FROM wf.SalesOrderLineExt WITH (NOLOCK)
          WHERE SOID IN (${idListCut})
          GROUP BY SOID
        ) bills
      `);
      const stats = cutCheckRes.recordset?.[0];
      if (Number(stats?.BillCount || 0) > 0 && Number(stats?.PureCutCount || 0) === Number(stats?.BillCount || 0)) {
        cleanTruckPlate = formatCutTicketPlate(baseTruckPlate, true, 30);
      }
    } catch { /* fallback quietly if mock stub or legacy schema omits optional columns */ }
  }

  // P1 Finding 4: วันรับห้ามเดา (สำหรับเที่ยวปกติต้องระบุ pickupDueDate หรือหากยืนยันโดยไม่กำหนดหลังแจ้งเตือน ต้องบันทึกเป็นเหตุการณ์ผิดกฎ)
  let targetPickupDate = null;
  let missingPickupIncident = false;
  if (isAllControlTicket || isAllNoTruck) {
    targetPickupDate = (pickupDueDate && typeof pickupDueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(pickupDueDate.trim()))
      ? pickupDueDate.trim()
      : require('../services/so-pickup-policy').getBangkokDateString();
  } else {
    if (pickupDueDate && typeof pickupDueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(pickupDueDate.trim())) {
      targetPickupDate = pickupDueDate.trim();
    } else if (allowMissingPickupDate === true) {
      targetPickupDate = null;
      missingPickupIncident = true;
    } else {
      return res.status(400).json({ message: 'กรุณาระบุวันรับสินค้า (pickupDueDate ในรูปแบบ YYYY-MM-DD) ให้ชัดเจน ห้ามเว้นว่าง' });
    }
  }

  // P1 Finding 4: Validate expectedRevision when provided
  if (expectedRevision != null && (!Number.isInteger(Number(expectedRevision)) || Number(expectedRevision) <= 0)) {
    return res.status(400).json({ message: 'expectedRevision ต้องเป็นจำนวนเต็มบวก' });
  }

  // Lead-time policy check (ข้ามสำหรับตั๋วคุมและไม่ใช้รถ หรือเมื่อไม่ได้กำหนดวันนัดรับ)
  let leadCheck = null;
  if (!isAllControlTicket && !isAllNoTruck && targetPickupDate) {
    const { resolvePickupPolicy, evaluateTripLeadTime } = require('../services/so-pickup-policy');
    const policy = await resolvePickupPolicy();
    leadCheck = evaluateTripLeadTime(targetPickupDate, policy.leadTimeDays, policy.strictMode);
    if (!leadCheck.valid && leadCheck.blocked) {
      return res.status(400).json({ message: leadCheck.error, leadCheck });
    }
  }

  // Canonical payload hash calculation
  const crypto = require('crypto');
  const sortedOrderIds = confirmedOrderIds.map(String).sort();
  const canonicalPayload = JSON.stringify({
    tripId,
    confirmedOrderIds: sortedOrderIds,
    transRegistration: cleanTruckPlate,
    pickupDueDate: targetPickupDate,
  });
  const canonicalPayloadHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

  // Idempotency lookup with scoped authorization check (Finding 6)
  if (idempotencyKey) {
    const existing = (await wfQuery(`SELECT * FROM wf.SalesTrip WHERE IdempotencyKey = @key`, {
      key: { type: sql.VarChar(100), value: String(idempotencyKey) }
    })).recordset[0];
    if (existing) {
      const isElevated = ['ADMIN', 'MANAGER', 'C_LEVEL'].includes(req.user.role);
      const isCreator = existing.CreatedBy === req.user.sub;
      if (!isElevated && !isCreator) {
        return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงหรือยืนยันเที่ยวรถของผู้อื่น' });
      }

      if (Number(existing.TripId) === Number(tripId) && String(existing.PayloadHash || '').trim() === String(canonicalPayloadHash || '').trim()) {
        const residualTrip = (await wfQuery(`SELECT TripId, TripCode FROM wf.SalesTrip WHERE ParentTripId = @pid AND IsResidual = 1`, {
          pid: { type: sql.Int, value: tripId }
        })).recordset[0];
        return res.json({
          message: 'เที่ยวนี้ได้รับการยืนยันแล้ว (Idempotent)',
          trip: camelizeRow(existing),
          isIdempotent: true,
          tripId,
          residualTripId: residualTrip?.TripId || null,
          residualTripCode: residualTrip?.TripCode || null,
        });
      } else {
        return res.status(400).json({
          message: 'Idempotency key ซ้ำกับคำขออื่นที่มีข้อมูลต่างกัน',
        });
      }
    }
  }

  try {
    let residualTripId = null;
    let residualTripCode = null;
    let residualOrderCount = 0;
    let replayed = false;
    const confirmedControlTickets = [];

    await require('../services/so-rebate-transaction').withSoRebateTransaction(async tx => {
      // 1. Transaction-owned applock
      const lockReq = tx.request();
      lockReq.input('rname', sql.NVarChar(255), `ConfirmTrip_${tripId}`);
      const lockRes = await lockReq.query(`
        DECLARE @res INT;
        EXEC @res = sp_getapplock @Resource = @rname, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
        SELECT @res AS LockResult;
      `);
      const lockCode = lockRes.recordset?.[0]?.LockResult;
      if (lockCode < 0) {
        const err = new Error('ไม่สามารถขอ lock เพื่อยืนยันเที่ยวรถได้ (กำลังมีคำขออื่นดำเนินการอยู่)');
        err.status = 409;
        throw err;
      }

      // 2. Read Trip with lock
      const tripReq = tx.request();
      tripReq.input('id', sql.Int, tripId);
      const tripRow = (await tripReq.query(`SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @id`)).recordset[0];
      if (!tripRow) {
        const err = new Error('ไม่พบเที่ยวรถนี้');
        err.status = 404;
        throw err;
      }
      await assertTripScopeInTransaction(tx,req.user,tripId);
      if (tripRow.Status === 'CONFIRMED' && idempotencyKey && tripRow.IdempotencyKey === idempotencyKey && String(tripRow.PayloadHash || '').trim() === canonicalPayloadHash) {
        if (!hasRole(req.user,'ADMIN','MANAGER','C_LEVEL','COUNTER_SALES') && Number(tripRow.CreatedBy)!==Number(req.user.sub))
          throw Object.assign(new Error('ไม่มีสิทธิ์ยืนยันเที่ยวรถของผู้อื่น'),{status:403});
        const residual=(await tx.request().input('id',sql.Int,tripId).query('SELECT TripId,TripCode FROM wf.SalesTrip WHERE ParentTripId=@id AND IsResidual=1')).recordset[0];
        residualTripId=residual?.TripId || null;residualTripCode=residual?.TripCode || null;replayed=true;
        return;
      }
      // A confirmed trip takes one more confirm only to lock again WinSpeed bills unlocked for an edit. Without this
      // such a bill stays a draft for good, because a trip bill can't be confirmed on its own either.
      let relockOnly = false;
      if (tripRow.Status === 'CONFIRMED') {
        const unlocked = numericIds.length !== cleanOrderIds.length || !numericIds.length ? 0 : (await tx.request()
          .input('tripId', sql.Int, tripId)
          .query(`SELECT COUNT(*) AS n FROM wf.SalesOrderExt WITH (UPDLOCK)
                  WHERE TripId = @tripId AND IsUnlocked = 1 AND CAST(SOID AS INT) IN (${numericIds.join(',')})`)).recordset?.[0]?.n;
        relockOnly = Number(unlocked) > 0 && Number(unlocked) === new Set(numericIds).size;
        if (!relockOnly) {
          const err = new Error('เที่ยวนี้ได้รับการยืนยันไปแล้ว');
          err.status = 409;
          throw err;
        }
      }
      if (expectedRevision != null && Number(expectedRevision) !== tripRow.DocumentRevision) {
        const err = new Error('ข้อมูลเที่ยวรถถูกแก้ไขโดยผู้อื่น กรุณาโหลดข้อมูลใหม่');
        err.status = 409;
        err.currentRevision = tripRow.DocumentRevision;
        throw err;
      }

      // 3. Authorization / Ownership check
      const memReq = tx.request();
      memReq.input('tripId', sql.Int, tripId);
      const allMembers = (await memReq.query(`
        SELECT m.TripId, m.MemberKind, m.MemberId, m.DocuNo, m.SoPrefix, m.CustId, m.CustCode, m.CustName, m.Status, m.DeliveryDate, m.SalesUserId, m.SOID,
               COALESCE(draft.TruckPlate, doc.TransRegistration) AS TruckPlate,
               ${hasPromoZeroConfirmDraft ? 'ISNULL(draft.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS DraftPromoZero,
               ${hasPromoZeroConfirmExt ? 'ISNULL(ext.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS ExtPromoZero
        FROM wf.v_TripMember m
        LEFT JOIN wf.SalesOrder draft WITH (NOLOCK) ON CONVERT(VARCHAR(50), draft.Id) = m.MemberId AND m.MemberKind = 'DRAFT'
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = m.MemberId AND m.MemberKind = 'CONFIRMED'
        LEFT JOIN dbo.SOHD doc WITH (NOLOCK) ON doc.SOID = m.SOID AND m.MemberKind = 'CONFIRMED' AND doc.DocuType = 103
        WHERE m.TripId = @tripId
          AND ISNULL(m.Status, '') NOT IN ('CANCELLED', 'DELETED')
          AND NOT (m.MemberKind = 'DRAFT' AND ISNULL(draft.Status, '') IN ('CANCELLED', 'DELETED'))
          AND NOT (m.MemberKind = 'CONFIRMED' AND (ISNULL(ext.IsDeleted, 0) = 1 OR ISNULL(doc.DocuStatus, '') = 'C'))
      `)).recordset || [];

      const isElevatedRole = hasRole(req.user, 'ADMIN', 'MANAGER', 'C_LEVEL', 'COUNTER_SALES');
      const isTripCreator = Number(tripRow.CreatedBy) === Number(req.user.sub);
      if (!isElevatedRole && !isTripCreator) {
        const err = new Error('ไม่มีสิทธิ์ยืนยันเที่ยวรถของผู้อื่น');
        err.status = 403;
        throw err;
      }

      // 4. Resolve confirmed member IDs with typed identity (Finding 6)
      const typedMemberMap = new Map();
      const plainMemberMap = new Map();
      for (const m of allMembers) {
        const tKey = `${m.MemberKind}:${m.MemberId}`;
        typedMemberMap.set(tKey, m);
        const pKey = String(m.MemberId);
        if (plainMemberMap.has(pKey)) {
          plainMemberMap.set(pKey, 'AMBIGUOUS');
        } else {
          plainMemberMap.set(pKey, m);
        }
      }

      const confirmedMembers = [];
      const confirmedTypedKeySet = new Set();

      for (const rawId of confirmedOrderIds) {
        const strId = String(rawId).trim();
        let matchedMember = null;
        if (strId.startsWith('DRAFT:') || strId.startsWith('NATIVE:')) {
          matchedMember = typedMemberMap.get(strId);
        } else {
          const match = plainMemberMap.get(strId);
          if (match === 'AMBIGUOUS') {
            const err = new Error(`รหัสใบสั่งขาย #${strId} กำกวม มีทั้งแบบร่างและแบบ WINSpeed ในเที่ยวเดียวกัน กรุณาระบุประเภทให้ชัดเจน`);
            err.status = 400;
            throw err;
          }
          matchedMember = match;
        }

        if (!matchedMember) {
          const err = new Error(`ใบสั่งขาย #${strId} ไม่ได้สังกัดอยู่ในเที่ยวนี้`);
          err.status = 400;
          throw err;
        }

        const tKey = `${matchedMember.MemberKind}:${matchedMember.MemberId}`;
        if (!confirmedTypedKeySet.has(tKey)) {
          confirmedTypedKeySet.add(tKey);
          confirmedMembers.push(matchedMember);
        }
      }

      // Lock every draft member in ascending order before splitting or converting.
      const {confirmDraft,lockConfirmationResource}=require('../services/draft-confirmation');
      for(const m of allMembers.filter(m=>m.MemberKind==='DRAFT').sort((a,b)=>Number(a.MemberId)-Number(b.MemberId)))
        await lockConfirmationResource(tx,'ConfirmSO_'+m.MemberId);

      // Multi-customer Sale Trip approval gate (>= configured threshold, default 2 customers)
      const resultingMembers = relockOnly ? allMembers : confirmedMembers;
      await assertTripMultiCustApprovedForConfirm({ tx, tripId, resultingMembers });

      // 6. Handle residual unselected members
      const residualMembers = relockOnly ? [] : allMembers.filter(m => !confirmedTypedKeySet.has(`${m.MemberKind}:${m.MemberId}`));
      residualOrderCount = residualMembers.length;

      if (residualMembers.length > 0) {
        const baseCode = tripRow.TripCode.replace(/-R\d*$/, '');
        const existingResiduals = (await tx.request()
          .input('pattern', sql.VarChar(50), `${baseCode}-R%`)
          .query(`SELECT TripCode FROM wf.SalesTrip WHERE TripCode LIKE @pattern`)).recordset || [];

        const count = existingResiduals.length + 1;
        residualTripCode = `${baseCode}-R${count > 1 ? count : ''}`;

        const resStamp = resolveTraceStamp(req.user);
        const resReq = tx.request();
        resReq.input('tripCode', sql.VarChar(50), residualTripCode);
        resReq.input('truckCapacityTon', sql.Decimal(18, 2), tripRow.TruckCapacityTon || null);
        resReq.input('createdBy', sql.Int, resStamp.userId || req.user.sub);
        resReq.input('createdActor', sql.Int, resStamp.actorUserId);
        resReq.input('parentTripId', sql.Int, tripId);

        const rIns = await resReq.query(`
          INSERT INTO wf.SalesTrip (TripCode, TransRegistration, DriverName, TruckCapacityTon, CreatedBy, CreatedActorUserId, Status, ParentTripId, IsResidual, DocumentRevision)
          OUTPUT inserted.TripId
          VALUES (@tripCode, NULL, NULL, @truckCapacityTon, @createdBy, @createdActor, 'DRAFT', @parentTripId, 1, 1)
        `);
        residualTripId = rIns.recordset[0].TripId;

        // Move unselected orders to residual trip
        for (const rm of residualMembers) {
          if (rm.MemberKind === 'DRAFT') {
            await tx.request()
              .input('resTripId', sql.Int, residualTripId)
              .input('soId', sql.Int, Number(rm.MemberId))
              .input('updatedBy', sql.Int, resStamp.userId)
              .input('updatedActor', sql.Int, resStamp.actorUserId)
              .query(`UPDATE wf.SalesOrder SET TripId = @resTripId, TruckPlate = NULL, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE Id = @soId`);
          } else {
            await tx.request()
              .input('resTripId', sql.Int, residualTripId)
              .input('soid', sql.VarChar(50), String(rm.MemberId))
              .input('updatedBy', sql.Int, resStamp.userId)
              .input('updatedActor', sql.Int, resStamp.actorUserId)
              .query(`UPDATE wf.SalesOrderExt SET TripId = @resTripId, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE SOID = @soid`);
          }
        }
      }

      // 7. Process confirmed selected members
      const { recordIncidentTx } = require('../services/rule-incidents');
      for (const m of [...confirmedMembers].sort((a,b)=>Number(a.MemberId)-Number(b.MemberId))) {
        if (m.MemberKind === 'DRAFT') {
          const confirmedSo = await confirmDraft({tx,draftId:Number(m.MemberId),user:req.user,ip:req.ip,
            expectedTripId:tripId,explicitPickup:targetPickupDate,truckPlate:baseTruckPlate});
          if (confirmedSo?.isControlTicket && Number.isSafeInteger(Number(confirmedSo.id)) && Number(confirmedSo.id) > 0) {
            confirmedControlTickets.push({
              soid: Number(confirmedSo.id),
              wfRef: confirmedSo.wfRef || m.DocuNo || String(confirmedSo.id),
              createdAt: new Date(),
            });
          }
          if (missingPickupIncident) {
            await recordIncidentTx(tx, {
              key: `CONFIRM_WITHOUT_PICKUP_DATE:TRIP:${tripId}:SO:${confirmedSo.id}`,
              type: 'CONFIRM_WITHOUT_PICKUP_DATE',
              soid: Number(confirmedSo.id),
              docuNo: m.DocuNo || null,
              detail: `ยืนยันเที่ยวรถ ${tripRow.TripCode || '#' + tripId} (${cleanTruckPlate || '-'}) โดยไม่กำหนดวันนัดรับสินค้า`,
              occurredAt: new Date(),
            });
          }
        } else {
          // a WinSpeed member unlocked for an edit is locked again with the trip; SALES and above confirm directly (owner, 25 Nov 2026)
          const ext = (await tx.request().input('soid', sql.VarChar(50), String(m.MemberId))
            .query(`SELECT IsUnlocked, VerifiedAt FROM wf.SalesOrderExt WITH (UPDLOCK) WHERE SOID = @soid`)).recordset?.[0];
          if(ext&&Number(ext.IsUnlocked)&&(m.SoPrefix==='AI'||isControlTicketPlate(m.TruckPlate)||m.IsControlTicket||m.DraftPromoZero||m.ExtPromoZero)){
            const permissions=require('../services/role-capabilities');
            if(!permissions.hasPermission(req.user,'so.control-ticket')||!permissions.hasPermission(actorPerspective(req.user),'so.control-ticket'))throw Object.assign(Error('เฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้นที่จำหน่ายตั๋วปุ๋ยได้'),{status:403,code:'CONTROL_TICKET_PERMISSION_REQUIRED'});
          }
          if (ext && Number(ext.IsUnlocked) && !canConfirmWithoutCounterVerify(req.user) && !ext.VerifiedAt) {
            const err = new Error(`${m.DocuNo || m.MemberId}: ต้องตรวจซ้ำ (Counter-Sales) ก่อนยืนยัน (FR-022)`);
            err.status = 400;
            throw err;
          }
          // Already CONFIRMED native member: DO NOT overwrite original SO PickupDueDate! Only set TripId (Finding 5)
          const confMemStamp = resolveTraceStamp(req.user);
          await tx.request()
            .input('tripId', sql.Int, tripId)
            .input('soid', sql.VarChar(50), String(m.MemberId))
            .input('updatedBy', sql.Int, confMemStamp.userId)
            .input('updatedActor', sql.Int, confMemStamp.actorUserId)
            .query(`UPDATE wf.SalesOrderExt SET TripId = @tripId, UpdatedAt = GETUTCDATE(), UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor,
                      VerifiedBy = CASE WHEN IsUnlocked = 1 THEN NULL ELSE VerifiedBy END,
                      VerifiedAt = CASE WHEN IsUnlocked = 1 THEN NULL ELSE VerifiedAt END,
                      IsUnlocked = 0
                    WHERE SOID = @soid`);
          if (missingPickupIncident) {
            await recordIncidentTx(tx, {
              key: `CONFIRM_WITHOUT_PICKUP_DATE:TRIP:${tripId}:SO:${m.SOID || m.MemberId}`,
              type: 'CONFIRM_WITHOUT_PICKUP_DATE',
              soid: Number(m.SOID || m.MemberId),
              docuNo: m.DocuNo || null,
              detail: `ยืนยันเที่ยวรถ ${tripRow.TripCode || '#' + tripId} (${cleanTruckPlate || '-'}) โดยไม่กำหนดวันนัดรับสินค้า`,
              occurredAt: new Date(),
            });
          }
        }
      }

      // 8. Update Trip to CONFIRMED
      const confirmTripStamp = resolveTraceStamp(req.user);
      const confirmTripReq = tx.request();
      confirmTripReq.input('tripId', sql.Int, tripId);
      confirmTripReq.input('plate', sql.NVarChar(100), cleanTruckPlate);
      confirmTripReq.input('driver', sql.VarChar(100), driverName || null);
      confirmTripReq.input('pDate', sql.Date, targetPickupDate ? new Date(targetPickupDate) : null);
      confirmTripReq.input('idemKey', sql.VarChar(100), idempotencyKey || null);
      confirmTripReq.input('payloadHash', sql.VarChar(64), canonicalPayloadHash);
      confirmTripReq.input('userId', sql.Int, confirmTripStamp.userId);
      confirmTripReq.input('actorDiff', sql.Int, confirmTripStamp.actorUserId);

      await confirmTripReq.query(`
        UPDATE wf.SalesTrip
        SET Status = 'CONFIRMED',
            TransRegistration = @plate,
            DriverName = @driver,
            PickupDueDate = @pDate,
            ConfirmedAt = CASE WHEN Status = 'CONFIRMED' THEN ConfirmedAt ELSE SYSUTCDATETIME() END,
            IdempotencyKey = @idemKey,
            PayloadHash = @payloadHash,
            DocumentRevision = DocumentRevision + 1,
            LoadPlanStatus = CASE 
              WHEN LoadPlanStatus IN ('SALE_CONFIRMED', 'WAREHOUSE_ACK', 'LOADING', 'COMPLETED') THEN LoadPlanStatus 
              ELSE 'SALE_CONFIRMED' 
            END,
            LoadPlanRevision = ISNULL(LoadPlanRevision, 1),
            SaleConfirmedAt = ISNULL(SaleConfirmedAt, GETUTCDATE()),
            SaleConfirmedBy = ISNULL(SaleConfirmedBy, @userId),
            UpdatedBy = @userId,
            UpdatedActorUserId = @actorDiff,
            UpdatedAt = GETUTCDATE()
        WHERE TripId = @tripId
      `);
    });

    const issuedDeliveries = [];
    const auto104Warnings = [];
    if (confirmedControlTickets.length > 0 && !replayed) {
      const { startPickingAndIssue104, pickingErrorToHttp } = require('../services/warehouse-picking-104');
      for (const ct of confirmedControlTickets) {
        try {
          const issued = await startPickingAndIssue104({
            soid: ct.soid,
            wfRef: ct.wfRef,
            createdAt: ct.createdAt,
            user: req.user,
            ip: req.ip,
          });
          issuedDeliveries.push({
            soid: ct.soid,
            aiNo: issued.aiNo,
            deliveryNo: issued.deliveryNo,
            deliverySoid: issued.deliverySoid,
            financeSoInvId: issued.financeSoInvId,
          });
          broadcast('so_updated', {
            id: ct.soid,
            action: 'picking_issued_104',
            aiNo: issued.aiNo,
            deliveryNo: issued.deliveryNo,
            deliverySoid: issued.deliverySoid,
          });
        } catch (pickingErr) {
          const httpErr = pickingErrorToHttp(pickingErr);
          auto104Warnings.push(`${ct.wfRef}: ${httpErr.message}`);
        }
      }
    }

    broadcast('trip_updated', { tripId, action: 'confirmed', residualTripId });

    const warningParts = [];
    if (leadCheck?.warning) warningParts.push(leadCheck.warning);
    else if (missingPickupIncident) warningParts.push('ยืนยันเที่ยวรถโดยไม่กำหนดวันนัดรับสินค้า (บันทึกเป็นเหตุการณ์ผิดกฎแล้ว)');
    if (auto104Warnings.length > 0) {
      warningParts.push(`ออก 103 + AI สำเร็จ แต่ออกใบสั่งขาย (104) อัตโนมัติไม่สำเร็จ: ${auto104Warnings.join(' | ')}`);
    }

    res.json({
      message: 'ยืนยันเที่ยวรถสำเร็จ'
        + (residualTripId ? ` (ย้ายบิลที่ไม่ได้เลือกไปยังเที่ยวตกค้าง ${residualTripCode})` : '')
        + (issuedDeliveries.length > 0 ? ` · ออกใบสั่งขาย (104) + ตั๋วปุ๋ยแล้ว (${issuedDeliveries.map(d => d.deliveryNo).join(', ')})` : ''),
      tripId,
      confirmedOrderCount: sortedOrderIds.length,
      isIdempotent: replayed,
      residualTripId,
      residualTripCode,
      residualOrderCount,
      issuedDeliveries,
      warning: warningParts.length > 0 ? warningParts.join(' · ') : null,
    });
  } catch (err) {
    console.error('[trips/confirm]', err);
    res.status(err.status || 500).json({
      message: err.message,
      code: err.code,
      currentRevision: err.currentRevision,
      multiCustApproval: err.multiCustApproval,
      ...(err.draftId != null ? { draftId: err.draftId } : {}),
      ...(err.wfRef ? { wfRef: err.wfRef } : {}),
    });
  }
});

// POST /api/trips/:id/submit-plan — Submit load plan for already-confirmed trip (F-15)
router.post('/:id/submit-plan', requireRole('SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  const tripId = Number(req.params.id);
  if (!Number.isInteger(tripId) || tripId <= 0) {
    return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
  }

  try {
    const ids=await require('../services/trip-transaction-audit').requireTripAuditIdentity(req.user);
    const result = await wfTransaction(async (tx) => {
      const trip = (await tx.request()
        .input('tripId', sql.Int, tripId)
        .query(`SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @tripId`)).recordset?.[0];

      if (!trip) {
        throw Object.assign(new Error('ไม่พบ Trip นี้'), { status: 404 });
      }
      await assertTripScopeInTransaction(tx,req.user,tripId);

      // R7-5: Restrict submit-plan to trip sales owner and elevated roles
      const isElevated = require('../services/role-capabilities').hasRole(req.user,'ADMIN','MANAGER','C_LEVEL');
      if (!isElevated) {
        const userId = ids.effective;
        let isOwner = Number(trip.SaleConfirmedBy) === userId || Number(trip.CreatedBy) === userId;
        if (!isOwner) {
          // Check if user owns any order or draft in this trip
          const memberCheck = await tx.request()
            .input('tripId', sql.Int, tripId)
            .input('uid', sql.Int, userId)
            .query(`
              SELECT TOP 1 1 
              FROM wf.SalesOrder 
              WHERE TripId = @tripId 
                AND (SalesUserId = @uid OR EnteredByUserId = @uid)
            `);
          if (memberCheck.recordset?.length > 0) {
            isOwner = true;
          }
        }
        if (!isOwner) {
          throw Object.assign(
            new Error('ไม่มีสิทธิ์ส่งแผนการโหลดของเที่ยวรถนี้ (จำกัดเฉพาะเจ้าของเที่ยวรถและผู้มีสิทธิ์ระดับบริหาร)'),
            { status: 403 }
          );
        }
      }

      if (['SALE_CONFIRMED', 'WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(trip.LoadPlanStatus)) {
        return {
          tripId,
          loadPlanStatus: trip.LoadPlanStatus,
          message: `แผนการโหลดอยู่ในสถานะ ${trip.LoadPlanStatus} อยู่แล้ว`
        };
      }

      const rev = Number(trip.LoadPlanRevision || 1);
      await tx.request()
        .input('tripId', sql.Int, tripId)
        .input('rev', sql.Int, rev)
        .input('uid', sql.Int, ids.effective)
        .input('actorDiff', sql.Int, resolveActorIfDifferent(ids.effective, ids.actor))
        .query(`
          UPDATE wf.SalesTrip
          SET LoadPlanStatus = 'SALE_CONFIRMED',
              LoadPlanRevision = @rev,
              SaleConfirmedAt = ISNULL(SaleConfirmedAt, GETUTCDATE()),
              SaleConfirmedBy = ISNULL(SaleConfirmedBy, @uid),
              UpdatedBy = @uid,
              UpdatedActorUserId = @actorDiff,
              UpdatedAt = GETUTCDATE()
          WHERE TripId = @tripId
        `);

      await require('../services/trip-transaction-audit').logTripChange(tx,{tripId,action:'LOAD_PLAN_SUBMIT',
        before:{status:trip.LoadPlanStatus || null,revision:rev},
        after:{status:'SALE_CONFIRMED',revision:rev},effectiveId:ids.effective});
      return {
        tripId,
        loadPlanStatus: 'SALE_CONFIRMED',
        loadPlanRevision: rev,
        message: 'ส่งแผนการโหลดให้ฝ่ายคลังสำเร็จ'
      };
    });

    broadcast('trip_updated', { tripId, action: 'plan_submitted' });
    res.json(result);
  } catch (err) {
    console.error('[trips/submit-plan]', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

// DELETE /api/trips/:id — ลบเที่ยวรถ (มาร์ก Status = 'DELETED')
router.delete('/:id', requireRole('SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
    }
    // Check and delete under the trip membership lock, with the audit event in the same
    // transaction. A bill being attached to this trip at the same moment either finished
    // first (the trip is then not empty) or waits and is refused because the trip is gone.
    const tripAudit = require('../services/trip-transaction-audit');
    const ids = await tripAudit.requireTripAuditIdentity(req.user);
    const outcome = await wfTransaction(async tx => {
      const result = await require('../services/trip-membership-lock').deleteTripIfEmpty(tx, tripId,req.user);
      if (result.deleted) await tripAudit.logTripChange(tx, { tripId, action: 'DELETE',
        before: { status: result.previousStatus }, after: { status: 'DELETED' }, effectiveId: ids.effective });
      return result;
    });
    if (!outcome.found) {
      return res.status(404).json({ message: 'ไม่พบ Trip นี้' });
    }
    const activeCnt = outcome.activeBills;
    if (activeCnt > 0) {
      return res.status(409).json({
        message: `ไม่สามารถลบ Trip ที่ยังมีบิลใช้งานอยู่ (${activeCnt} บิล) กรุณายกเลิกหรือลบบิลในทริปก่อน`,
      });
    }
    if (!outcome.deleted) {
      return res.status(409).json({ message: 'Trip นี้เปลี่ยนสถานะระหว่างดำเนินการ กรุณาโหลดข้อมูลใหม่' });
    }
    broadcast('trip_updated', { tripId, action: 'deleted' });
    res.json({ message: 'ลบ Trip สำเร็จ', tripId });
  } catch (err) {
    console.error('DELETE /trips/:id error:', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

// ── Multi-customer Sale Trip Approval Endpoints ──────────────

// GET /api/trips/:id/multi-cust-approval — ดูสถานะและประวัติขออนุมัติทริปหลายลูกค้า
router.get('/:id/multi-cust-approval', requireCapability('trip.view'), requireTripInScope, async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
    }
    const membersRes = await wfQuery(
      `SELECT MemberKind, MemberId, DocuNo, SoPrefix, CustId, CustCode, CustName, Status, SOID
       FROM wf.v_TripMember WHERE TripId = @tripId`,
      { tripId: { type: sql.Int, value: tripId } }
    );
    const dataWindow=await readGlobalDataWindow();
    const summary = await fetchTripMultiCustStatus({ tripId, members: membersRes.recordset || [], dataWindow });
    let history = [];
    try {
      const hRes = await wfQuery(`
        SELECT a.*, ru.DisplayName AS RequestedByName, au.DisplayName AS ApprovedByName
        FROM wf.TripMultiCustomerApproval a
        LEFT JOIN wf.AppUser ru ON ru.Id = a.RequestedBy
        LEFT JOIN wf.AppUser au ON au.Id = a.ApprovedBy
        WHERE a.TripId = @tripId AND a.CreatedAt >= @globalStartUtc
        ORDER BY a.Id DESC
      `, { tripId: { type: sql.Int, value: tripId }, globalStartUtc:{type:sql.DateTime2,value:dataWindow.utcInstant} });
      history = camelizeRows(hRes.recordset || []);
    } catch (e) {
      if (!/Invalid object name/i.test(String(e.message || ''))) throw e;
    }
    res.json({ ...summary, history });
  } catch (err) {
    console.error('[trips/multi-cust-approval:get]', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

// POST /api/trips/:id/multi-cust-approval — ส่งคำขออนุมัติเมื่อมีลูกค้าหลายราย (>= เกณฑ์ใน App Settings)
router.post('/:id/multi-cust-approval', requireRole('SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      return res.status(400).json({ message: 'รหัส Trip ไม่ถูกต้อง' });
    }
    const reasonText = String(req.body?.reason || '').trim();
    if (reasonText.length > 500) {
      return res.status(400).json({ message: 'เหตุผลต้องไม่เกิน 500 ตัวอักษร' });
    }
    const requestedOrderIds = Array.isArray(req.body?.orderIds)
      ? req.body.orderIds.map(v => String(v).replace(/^(DRAFT|NATIVE|CONFIRMED):/, '').trim()).filter(Boolean)
      : null;

    const minCustThreshold = await getMinCustomersThreshold();
    const { lockConfirmationResource } = require('../services/draft-confirmation');

    const result = await wfTransaction(async tx => {
      await lockConfirmationResource(tx, `ConfirmTrip_${tripId}`);

      const tripRow = (await tx.request().input('id', sql.Int, tripId).query(
        `SELECT * FROM wf.SalesTrip WITH (UPDLOCK, HOLDLOCK) WHERE TripId = @id AND Status <> 'DELETED'`
      )).recordset?.[0];
      if (!tripRow) {
        throw Object.assign(new Error('ไม่พบ Trip นี้'), { status: 404 });
      }
      await assertTripScopeInTransaction(tx,req.user,tripId);
      if (!['ADMIN', 'MANAGER', 'C_LEVEL'].includes(req.user.role) && Number(tripRow.CreatedBy) !== Number(req.user.sub)) {
        throw Object.assign(new Error('ไม่มีสิทธิ์ส่งคำขออนุมัติสำหรับเที่ยวรถของผู้อื่น'), { status: 403 });
      }

      const allMembers = (await tx.request().input('tripId', sql.Int, tripId).query(`
        SELECT TripId, MemberKind, MemberId, DocuNo, SoPrefix, CustId, CustCode, CustName, Status, SalesUserId, SOID
        FROM wf.v_TripMember
        WHERE TripId = @tripId
      `)).recordset || [];

      const activeMembers = allMembers.filter(m => !['CANCELLED', 'DELETED'].includes(String(m.Status || '').toUpperCase()));
      const targetMembers = requestedOrderIds && requestedOrderIds.length > 0
        ? activeMembers.filter(m => requestedOrderIds.includes(String(m.MemberId)) || (m.SOID != null && requestedOrderIds.includes(String(m.SOID))))
        : activeMembers;

      const snapshot = computeTripCustomerSnapshot(targetMembers);
      if (snapshot.customerCount < minCustThreshold) {
        throw Object.assign(
          new Error(`ทริปนี้มีลูกค้า ${snapshot.customerCount} ราย ยังไม่ถึงเกณฑ์ ${minCustThreshold} รายที่ต้องขออนุมัติ`),
          { status: 400 }
        );
      }

      const draftIds = targetMembers
        .filter(m => m.MemberKind === 'DRAFT' && /^\d+$/.test(String(m.MemberId || '')))
        .map(m => Number(m.MemberId))
        .filter(n => Number.isInteger(n) && n > 0);
      const nativeIds = targetMembers
        .filter(m => m.MemberKind !== 'DRAFT' && /^\d+$/.test(String(m.SOID || m.MemberId || '')))
        .map(m => Number(m.SOID || m.MemberId))
        .filter(n => Number.isInteger(n) && n > 0);

      let totalTon = 0;
      let totalAmount = 0;
      if (draftIds.length > 0) {
        const dTot = (await tx.request().query(`
          SELECT ISNULL(SUM(CASE WHEN ISNULL(IsGiveaway, 0) = 0 THEN ISNULL(QtyTon, 0) ELSE 0 END), 0) AS TotalTon,
                 ISNULL(SUM(ISNULL(QtyTon, 0) * ISNULL(PricePerTon, 0)), 0) AS TotalAmt
          FROM wf.SalesOrderLine
          WHERE SoId IN (${draftIds.join(',')})
        `)).recordset?.[0];
        totalTon += Number(dTot?.TotalTon || 0);
        totalAmount += Number(dTot?.TotalAmt || 0);
      }
      if (nativeIds.length > 0) {
        const nTot = (await tx.request().query(`
          SELECT ISNULL(SUM(CASE WHEN ISNULL(FreeFlag, 'N') <> 'Y' THEN ISNULL(GoodQty2, 0) ELSE 0 END), 0) AS TotalTon,
                 ISNULL(SUM(ISNULL(GoodAmnt, 0)), 0) AS TotalAmt
          FROM dbo.SODT WITH (NOLOCK)
          WHERE DocuType = 103 AND SOID IN (${nativeIds.join(',')})
        `)).recordset?.[0];
        totalTon += Number(nTot?.TotalTon || 0);
        totalAmount += Number(nTot?.TotalAmt || 0);
      }

      const latest = (await tx.request().input('tripId', sql.Int, tripId).query(`
        SELECT TOP 1 *
        FROM wf.TripMultiCustomerApproval WITH (UPDLOCK, HOLDLOCK)
        WHERE TripId = @tripId AND Status <> 'CANCELLED'
        ORDER BY Id DESC
      `)).recordset?.[0];

      if (latest && latest.Status === 'APPROVED' && String(latest.CustomerFingerprint || '').trim() === snapshot.customerFingerprint) {
        return {
          alreadyApproved: true,
          id: latest.Id,
          tripId,
          status: 'APPROVED',
          minCustomers: minCustThreshold,
          customerCount: snapshot.customerCount,
          customerIds: snapshot.customerIds,
          customerSummary: snapshot.customerSummary,
          message: 'ทริปนี้ได้รับอนุมัติสำหรับรายชื่อลูกค้าชุดนี้แล้ว',
        };
      }

      await tx.request().input('tripId', sql.Int, tripId).query(`
        UPDATE wf.TripMultiCustomerApproval
        SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME()
        WHERE TripId = @tripId AND Status = 'PENDING'
      `);

      const ins = await tx.request()
        .input('tripId', sql.Int, tripId)
        .input('tripCode', sql.VarChar(50), tripRow.TripCode || null)
        .input('tripRev', sql.Int, Number(tripRow.DocumentRevision || 1))
        .input('minCust', sql.Int, minCustThreshold)
        .input('custCnt', sql.Int, snapshot.customerCount)
        .input('custJson', sql.NVarChar(sql.MAX), JSON.stringify(snapshot.customerIds))
        .input('custSummary', sql.NVarChar(1000), snapshot.customerSummary || null)
        .input('fp', sql.VarChar(64), snapshot.customerFingerprint)
        .input('orderCnt', sql.Int, targetMembers.length)
        .input('totalTon', sql.Decimal(18, 3), Number(totalTon.toFixed(3)))
        .input('totalAmt', sql.Decimal(18, 2), Number(totalAmount.toFixed(2)))
        .input('reason', sql.NVarChar(500), reasonText || null)
        .input('reqBy', sql.Int, Number(req.user.sub))
        .query(`
          INSERT INTO wf.TripMultiCustomerApproval (
            TripId, TripCode, TripRevision, MinCustomersSetting, CustomerCount,
            CustomerIdsJson, CustomerSummary, CustomerFingerprint, OrderCount,
            TotalTon, TotalAmount, ReasonText, Status, RequestedBy
          )
          OUTPUT INSERTED.Id
          VALUES (
            @tripId, @tripCode, @tripRev, @minCust, @custCnt,
            @custJson, @custSummary, @fp, @orderCnt,
            @totalTon, @totalAmt, @reason, 'PENDING', @reqBy
          )
        `);

      return {
        alreadyApproved: false,
        id: ins.recordset[0].Id,
        tripId,
        tripCode: tripRow.TripCode,
        status: 'PENDING',
        minCustomers: minCustThreshold,
        customerCount: snapshot.customerCount,
        customerIds: snapshot.customerIds,
        customerSummary: snapshot.customerSummary,
        orderCount: targetMembers.length,
        totalTon: Number(totalTon.toFixed(3)),
        totalAmount: Number(totalAmount.toFixed(2)),
        message: 'ส่งคำขออนุมัติทริปหลายลูกค้าเรียบร้อยแล้ว',
      };
    });

    if (!result.alreadyApproved) {
      broadcast('trip_multi_cust_approval', { id: result.id, tripId, action: 'requested' });
      broadcast('trip_updated', { tripId, action: 'multi_cust_approval_requested' });
      return res.status(201).json(result);
    }
    return res.json(result);
  } catch (err) {
    console.error('[trips/multi-cust-approval:request]', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

// PATCH /api/trips/:id/multi-cust-approval/:approvalId/cancel — ยกเลิกคำขอที่รออนุมัติ
router.patch('/:id/multi-cust-approval/:approvalId/cancel', requireRole('SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'C_LEVEL'), requireTripInScope, async (req, res) => {
  try {
    const tripId = Number(req.params.id);
    const approvalId = Number(req.params.approvalId);
    if (!Number.isInteger(tripId) || !Number.isInteger(approvalId)) {
      return res.status(400).json({ message: 'รหัสคำขอไม่ถูกต้อง' });
    }
    const tripAudit=require('../services/trip-transaction-audit');
    const ids=await tripAudit.requireTripAuditIdentity(req.user);
    await wfTransaction(async tx=>{
      await require('../services/trip-membership-lock').lockTripRow(tx,tripId);
      await assertTripScopeInTransaction(tx,req.user,tripId);
      const existing=(await tx.request().input('aid',sql.Int,approvalId).input('tid',sql.Int,tripId)
        .query('SELECT Id,TripId,Status,RequestedBy FROM wf.TripMultiCustomerApproval WITH(UPDLOCK,HOLDLOCK) WHERE Id=@aid AND TripId=@tid')).recordset?.[0];
      if(!existing)throw Object.assign(Error('ไม่พบคำขออนุมัติทริปนี้'),{status:404});
      if(existing.Status!=='PENDING')throw Object.assign(Error('คำขอนี้เปลี่ยนสถานะแล้ว กรุณาโหลดข้อมูลใหม่'),{status:409});
      if(!hasRole(req.user,'ADMIN','C_LEVEL')&&Number(existing.RequestedBy)!==ids.effective)
        throw Object.assign(Error('ถอนได้เฉพาะคำขอที่คุณส่งเองเท่านั้น'),{status:403});
      const changed=await tx.request().input('aid',sql.Int,approvalId).input('tid',sql.Int,tripId)
        .query("UPDATE wf.TripMultiCustomerApproval SET Status='CANCELLED',UpdatedAt=SYSUTCDATETIME() WHERE Id=@aid AND TripId=@tid AND Status='PENDING'");
      if(Number(changed.rowsAffected?.[0])!==1)throw Object.assign(Error('คำขอนี้เปลี่ยนสถานะแล้ว กรุณาโหลดข้อมูลใหม่'),{status:409});
      await tripAudit.logTripChange(tx,{tripId,action:'MULTI_CUST_APPROVAL_CANCEL',
        before:{approvalId,status:existing.Status},after:{approvalId,status:'CANCELLED'},effectiveId:ids.effective,reasonCode:'MULTI_CUST_TRIP'});
    },{isolationLevel:sql.ISOLATION_LEVEL.SERIALIZABLE});
    broadcast('trip_multi_cust_approval', { id: approvalId, tripId, action: 'cancelled' });
    broadcast('trip_updated', { tripId, action: 'multi_cust_approval_cancelled' });
    res.json({ id: approvalId, tripId, status: 'CANCELLED', message: 'ถอนคำขออนุมัติเรียบร้อย' });
  } catch (err) {
    console.error('[trips/multi-cust-approval:cancel]', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

router.invalidateBoardCache = invalidateBoardCache;
module.exports = router;



