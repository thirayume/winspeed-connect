'use strict';

/**
 * Rule incidents: the list, one incident with everyone involved from the first document to the last, and its review.
 */
const router = require('express').Router();
const { sql, wfQuery } = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getVisibleScope, inScope, scopeFilter } = require('../services/visible-scope');
const { actorPerspective } = require('../services/business-identity');
const { INCIDENT_TYPES, TRIAGE_TIERS, getIncidentTriageTier, localToUtc } = require('../services/rule-incidents');
const { MENUS } = require('../services/role-capabilities');
const { isValidStartDate, boundaries } = require('../services/data-window');
const { hasColumn } = require('../services/request-context');
const { WEEKLY_ALERT_ROLES } = require('../services/incident-weekly-alert');
const { broadcast } = require('../services/socket');

router.use(requireAuth);

const VIEW_ROLES = MENUS.incidents;
const REVIEW_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];

// Screens WinSpeed writes to SMAudit, in plain words for the timeline.
const WS_SCREENS = Object.freeze({
  2098003048: 'ใบสั่งจอง (103)',
  2098003080: 'อนุมัติใบสั่งจอง (AI)',
  2098003049: 'ใบสั่งขาย (104)',
  2098003052: 'ตัดตั๋วปุ๋ย (116)',
  2098003054: 'ใบส่งของ (107)',
  558: 'Post GL',
});
const WS_ACTIONS = Object.freeze({ I: 'บันทึก', U: 'แก้ไข/อนุมัติ', D: 'ลบ', P: 'พิมพ์' });
const APP_ACTIONS = Object.freeze({
  CREATED: 'สร้างบิล', UPDATED: 'แก้ไขบิล', VERIFIED: 'ตรวจบิล', CONFIRMED: 'ยืนยันบิล เกิดใบสั่งจอง (103)',
  PICKING: 'คลังเริ่มรอรับสินค้า', LOADED: 'คลังโหลดสินค้า', SHIPPED: 'ส่งออกจากตาชั่ง', CANCELLED: 'ยกเลิกบิล',
  UNLOCKED: 'ปลดล็อกบิล', EDIT_UNLOCKED: 'อนุมัติให้แก้ไขบิล', GIVEAWAY_APPROVED: 'อนุมัติของแถม',
});

const typeLabel = t => INCIDENT_TYPES[t]?.label || t;
const hideSource = row => ({ ...row, IncidentKey: null, SOID: null, DocuNo: null, WghdId: null,
  Detail: null, AckNote: null, SourceHidden: true });

router.get('/types', requireRole(...VIEW_ROLES), (_req, res) => {
  res.json(Object.entries(INCIDENT_TYPES).map(([type, v]) => ({ type, ...v })));
});

router.get('/weekly-alert', requireRole(...WEEKLY_ALERT_ROLES), async (_req, res) => {
  try {
    const { getWeeklyIncidentAlertStatus } = require('../services/incident-weekly-alert');
    const status = await getWeeklyIncidentAlertStatus();
    return res.json(status);
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/my-action-items', requireRole('SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL'), async (req, res) => {
  try {
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const role = String(req.user?.role || '').toUpperCase();
    const isSalesOnly = role === 'SALES';
    const userId = Number(req.user?.sub || 0);
    const empId = req.user?.empId && /^\d+$/.test(String(req.user.empId).trim()) ? Number(String(req.user.empId).trim()) : null;

    const scope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    const effFilter = scopeFilter(scope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'maiEff' });
    const actFilter = scopeFilter(actorScope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'maiAct' });

    const inputs = {
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
      meUserId: { type: sql.Int, value: Number.isSafeInteger(userId) ? userId : 0 },
      meEmpId: { type: sql.Int, value: empId },
      ...effFilter.inputs,
      ...actFilter.inputs,
    };

    const ownerExpr = `(e.SalesUserId = @meUserId OR st.CreatedBy = @meUserId OR (@meEmpId IS NOT NULL AND h.EmpID = @meEmpId))`;
    const scopeClause = isSalesOnly
      ? ownerExpr
      : `(i.SOID IS NULL OR st.CreatedBy = @meUserId OR (${effFilter.sql} AND ${actFilter.sql}))`;

    const rows = (await wfQuery(`
      SELECT i.Id AS IncidentId,
             i.SOID,
             RTRIM(ISNULL(i.DocuNo, '')) AS DocuNo,
             RTRIM(ISNULL(h.CustName, '')) AS CustName,
             ext_trip.TripId,
             RTRIM(ISNULL(st.TripCode, '')) AS TripCode,
             NULLIF(RTRIM(ISNULL(st.TransRegistration, '')), '') AS TruckPlate,
             st.ConfirmedAt,
             CASE WHEN ${ownerExpr} THEN 1 ELSE 0 END AS IsMine
      FROM wf.RuleIncident i WITH (NOLOCK)
      LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
      LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
      OUTER APPLY (
        SELECT COALESCE(
          e.TripId,
          CASE WHEN i.IncidentKey LIKE 'CONFIRM_WITHOUT_PICKUP_DATE:TRIP:%:%'
                AND CHARINDEX(':', i.IncidentKey, 34) > 34
                AND SUBSTRING(i.IncidentKey, 34, CHARINDEX(':', i.IncidentKey, 34) - 34) NOT LIKE '%[^0-9]%'
               THEN CAST(SUBSTRING(i.IncidentKey, 34, CHARINDEX(':', i.IncidentKey, 34) - 34) AS INT)
               ELSE NULL END
        ) AS TripId
      ) ext_trip
      LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = ext_trip.TripId
      WHERE i.Status = 'OPEN'
        AND i.IncidentType = 'CONFIRM_WITHOUT_PICKUP_DATE'
        AND i.OccurredAt >= @globalStartUtc
        AND ISNULL(h.DocuStatus, 'N') <> 'C'
        AND (ext_trip.TripId IS NULL OR (ISNULL(st.Status, '') IN ('DRAFT', 'CONFIRMED') AND st.PickupDueDate IS NULL))
        AND (i.SOID IS NULL OR NOT EXISTS (
          SELECT 1 FROM dbo.WGHD wg WITH (NOLOCK)
          WHERE wg.WGType = 'SO'
            AND RTRIM(ISNULL(wg.Status, '')) IN ('1', '2', '3')
            AND wg.SPID = i.SOID
        ))
        AND ${scopeClause}
      ORDER BY st.ConfirmedAt DESC, i.Id DESC
    `, inputs)).recordset || [];

    const byTrip = new Map();
    for (const r of rows) {
      const tripId = r.TripId != null ? Number(r.TripId) : null;
      if (!tripId) continue;
      if (!byTrip.has(tripId)) {
        byTrip.set(tripId, {
          tripId,
          tripCode: r.TripCode || `TRIP-${tripId}`,
          truckPlate: r.TruckPlate || null,
          soSet: new Set(),
          docuNos: new Set(),
          custNames: new Set(),
          confirmedAt: r.ConfirmedAt || null,
          incidentIds: [],
          isMine: false,
        });
      }
      const grp = byTrip.get(tripId);
      if (r.SOID != null) grp.soSet.add(Number(r.SOID));
      if (r.DocuNo) grp.docuNos.add(r.DocuNo);
      if (r.CustName) grp.custNames.add(r.CustName);
      grp.incidentIds.push(Number(r.IncidentId));
      if (Number(r.IsMine) === 1) grp.isMine = true;
    }

    const items = [...byTrip.values()].map(g => ({
      tripId: g.tripId,
      tripCode: g.tripCode,
      truckPlate: g.truckPlate,
      soCount: Math.max(g.soSet.size, g.docuNos.size),
      docuNos: [...g.docuNos],
      custNames: [...g.custNames],
      confirmedAt: g.confirmedAt,
      incidentIds: g.incidentIds,
      isMine: g.isMine,
    }));

    return res.json({ items });
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ message: e.message });
  }
});

router.post('/auto-verify/run', requireRole('ADMIN', 'MANAGER'), async (req, res) => {
  try {
    const dryRun = Boolean(req.body?.dryRun);
    const { runHistoricalReconciliationSweep } = require('../services/incident-auto-verify');
    const summary = await runHistoricalReconciliationSweep({
      dryRun,
      userId: req.user?.sub,
      ipAddress: req.ip,
    });
    const changed = Number(summary.repairedNullSoid || 0)
      + Number(summary.dedupedDuplicates || 0)
      + Number(summary.reclassifiedFalsePositive990000005 || 0)
      + Number(summary.backfilledOriginSource || 0)
      + Number(summary.autoVerify?.closedCount || 0);
    if (!dryRun && changed > 0) {
      try { broadcast('incident_updated', { source: 'auto_verify_run', changed }); } catch { /* non-fatal */ }
      try {
        const { getWeeklyIncidentAlertStatus } = require('../services/incident-weekly-alert');
        const alertStatus = await getWeeklyIncidentAlertStatus();
        broadcast('incident_weekly_alert', alertStatus);
      } catch { /* non-fatal */ }
    }
    return res.json(summary);
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/', requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const { status, type, severity, sales, from, to, search, paged, page: rawPage, limit: rawLimit, tier, resolutionCode, originSource } = req.query;
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const hasResCol = await hasColumn(wfQuery, 'wf.RuleIncident', 'ResolutionCode');
    const hasOriginCol = await hasColumn(wfQuery, 'wf.RuleIncident', 'OriginSource');
    const resColSelect = hasResCol ? 'i.ResolutionCode,' : 'CAST(NULL AS VARCHAR(40)) AS ResolutionCode,';
    const originColSelect = hasOriginCol ? 'i.OriginSource,' : 'CAST(NULL AS VARCHAR(30)) AS OriginSource,';

    const where = ['i.OccurredAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate } };
    const sourceVisible = "((i.SOID IS NULL AND i.DocuNo IS NULL AND i.WghdId IS NULL) OR (i.IncidentType IN ('GIVEAWAY_IC_OVER_QUOTA', 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL') AND i.OccurredAt >= @globalStartUtc) OR (i.SOID IS NOT NULL AND h.SOID IS NOT NULL AND h.DocuDate >= @globalStartDate))";

    // Push org/actor scope directly into SQL so TOP/pagination never drops visible rows.
    const scope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    const effFilter = scopeFilter(scope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'incEff' });
    const actFilter = scopeFilter(actorScope, { userCol: 'e.SalesUserId', empCol: 'h.EmpID', prefix: 'incAct' });
    Object.assign(inputs, effFilter.inputs, actFilter.inputs);
    const scopeSql = `(i.SOID IS NULL OR (${effFilter.sql} AND ${actFilter.sql}))`;

    const baseWhere = [...where, scopeSql];
    if (severity && ['CRITICAL', 'HIGH', 'WARN', 'INFO'].includes(String(severity).toUpperCase())) {
      baseWhere.push('i.Severity = @severity');
      inputs.severity = { type: sql.VarChar(10), value: String(severity).toUpperCase() };
    }
    if (sales && /^\d+$/.test(String(sales).trim())) {
      baseWhere.push('h.EmpID = @salesEmpId');
      inputs.salesEmpId = { type: sql.Int, value: Number(String(sales).trim()) };
    }
    if (isValidStartDate(from)) { baseWhere.push('i.OccurredAt >= @from'); inputs.from = { type: sql.DateTime2, value: boundaries(from).utcInstant }; }
    if (isValidStartDate(to)) { baseWhere.push('i.OccurredAt < @toExclusive'); inputs.toExclusive = { type: sql.DateTime2, value: new Date(boundaries(to).utcInstant.getTime() + 86400000) }; }
    if (search) { baseWhere.push(`((${sourceVisible} AND (i.DocuNo LIKE @search OR i.Detail LIKE @search)) OR h.CustName LIKE @search OR emp.EmpName LIKE @search)`); inputs.search = { type: sql.NVarChar(80), value: `%${String(search).slice(0, 60)}%` }; }
    if (resolutionCode && hasResCol) {
      baseWhere.push('i.ResolutionCode = @resolutionCode');
      inputs.resolutionCode = { type: sql.VarChar(40), value: String(resolutionCode).trim().toUpperCase() };
    }
    if (originSource && hasOriginCol) {
      baseWhere.push('i.OriginSource = @originSource');
      inputs.originSource = { type: sql.VarChar(30), value: String(originSource).trim().toUpperCase() };
    }

    const tierFilteredWhere = [...baseWhere];
    const cleanTier = String(tier || '').trim().toUpperCase();
    if (cleanTier && Object.prototype.hasOwnProperty.call(TRIAGE_TIERS, cleanTier)) {
      const matchingTypes = Object.entries(INCIDENT_TYPES)
        .filter(([, v]) => v.triageTier === cleanTier)
        .map(([k]) => k);
      if (matchingTypes.length) {
        const tierParams = matchingTypes.map((tName, idx) => {
          const pKey = `tt${idx}`;
          inputs[pKey] = { type: sql.VarChar(40), value: tName };
          return `@${pKey}`;
        });
        tierFilteredWhere.push(`i.IncidentType IN (${tierParams.join(', ')})`);
      }
    }

    const typeFilteredWhere = [...tierFilteredWhere];
    if (type && INCIDENT_TYPES[type]) { typeFilteredWhere.push('i.IncidentType = @type'); inputs.type = { type: sql.VarChar(40), value: type }; }

    const filteredWhere = [...typeFilteredWhere];
    if (status && ['OPEN', 'ACK'].includes(status)) { filteredWhere.push('i.Status = @status'); inputs.status = { type: sql.VarChar(12), value: status }; }

    const isPaged = String(paged || '') === '1';
    if (isPaged) {
      const page = Math.max(1, parseInt(rawPage, 10) || 1);
      const limit = Math.min(1000, Math.max(1, parseInt(rawLimit, 10) || 200));
      const startRow = (page - 1) * limit + 1;
      const endRow = page * limit;
      inputs.startRow = { type: sql.Int, value: startRow };
      inputs.endRow = { type: sql.Int, value: endRow };

      const rows = (await wfQuery(`
        ;WITH RankedIncidents AS (
          SELECT i.Id, i.IncidentType, i.Severity, i.SOID, i.DocuNo, i.WghdId, i.Detail, i.OccurredAt, i.Status,
                 i.AckAt, i.AckNote, ${resColSelect} ${originColSelect} ack.DisplayName AS AckByName,
                 RTRIM(h.CustName) AS CustName, RTRIM(emp.EmpName) AS SalesName, h.EmpID, e.SalesUserId,
                 CASE WHEN ${sourceVisible} THEN 1 ELSE 0 END AS SourceVisible,
                 ROW_NUMBER() OVER (ORDER BY i.OccurredAt DESC, i.Id DESC) AS rn
          FROM wf.RuleIncident i WITH (NOLOCK)
          LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
          LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = h.EmpID
          LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
          LEFT JOIN wf.AppUser ack WITH (NOLOCK) ON ack.Id = i.AckBy
          WHERE ${filteredWhere.join(' AND ')}
        )
        SELECT * FROM RankedIncidents
        WHERE rn BETWEEN @startRow AND @endRow
        ORDER BY rn
      `, inputs)).recordset || [];

      const countsRow = (await wfQuery(`
        SELECT COUNT(*) AS TotalCount,
               SUM(CASE WHEN i.Status = 'OPEN' THEN 1 ELSE 0 END) AS OpenCount,
               SUM(CASE WHEN i.Status = 'ACK' THEN 1 ELSE 0 END) AS AckCount
        FROM wf.RuleIncident i WITH (NOLOCK)
        LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
        LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = h.EmpID
        LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
        WHERE ${typeFilteredWhere.join(' AND ')}
      `, inputs)).recordset?.[0] || {};

      const groupRows = (await wfQuery(`
        SELECT i.IncidentType,
               COUNT(*) AS TotalCount,
               SUM(CASE WHEN i.Status = 'OPEN' THEN 1 ELSE 0 END) AS OpenCount
        FROM wf.RuleIncident i WITH (NOLOCK)
        LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
        LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = h.EmpID
        LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
        WHERE ${baseWhere.join(' AND ')}
        GROUP BY i.IncidentType
      `, inputs)).recordset || [];

      let manualOpen = 0;
      let autoOpen = 0;
      let statTotal = 0;
      let allOpen = 0;
      const groupSummary = [];
      for (const g of groupRows) {
        const gTier = getIncidentTriageTier(g.IncidentType);
        const gOpen = Number(g.OpenCount || 0);
        const gTotal = Number(g.TotalCount || 0);
        allOpen += gOpen;
        if (gTier === TRIAGE_TIERS.MANUAL_REVIEW) manualOpen += gOpen;
        else if (gTier === TRIAGE_TIERS.AUTO_VERIFY) autoOpen += gOpen;
        else if (gTier === TRIAGE_TIERS.STAT_ONLY) statTotal += gTotal;
        groupSummary.push({
          type: g.IncidentType,
          label: typeLabel(g.IncidentType),
          triageTier: gTier,
          openCount: gOpen,
          totalCount: gTotal,
        });
      }
      groupSummary.sort((a, b) => b.openCount - a.openCount || b.totalCount - a.totalCount || a.label.localeCompare(b.label, 'th'));

      const openCount = Number(countsRow.OpenCount || 0);
      const ackCount = Number(countsRow.AckCount || 0);
      const allCount = Number(countsRow.TotalCount || 0);
      const totalCount = status === 'OPEN' ? openCount : status === 'ACK' ? ackCount : allCount;

      return res.json({
        rows: rows.map(({ EmpID, SalesUserId, SourceVisible, rn, ...r }) => ({
          ...(Number(SourceVisible) === 1 ? r : hideSource(r)),
          TypeLabel: typeLabel(r.IncidentType),
          TriageTier: getIncidentTriageTier(r.IncidentType),
        })),
        totalCount,
        page,
        limit,
        countsByStatus: { open: openCount, ack: ackCount, total: allCount },
        countsByTier: { manualOpen, autoOpen, statTotal, allOpen },
        groupSummary,
      });
    }

    const rows = (await wfQuery(`
      SELECT TOP 2000 i.Id, i.IncidentType, i.Severity, i.SOID, i.DocuNo, i.WghdId, i.Detail, i.OccurredAt, i.Status,
             i.AckAt, i.AckNote, ${resColSelect} ${originColSelect} ack.DisplayName AS AckByName,
             RTRIM(h.CustName) AS CustName, RTRIM(emp.EmpName) AS SalesName, h.EmpID, e.SalesUserId,
             CASE WHEN ${sourceVisible} THEN 1 ELSE 0 END AS SourceVisible
      FROM wf.RuleIncident i WITH (NOLOCK)
      LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
      LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = h.EmpID
      LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
      LEFT JOIN wf.AppUser ack WITH (NOLOCK) ON ack.Id = i.AckBy
      WHERE ${filteredWhere.join(' AND ')}
      ORDER BY i.OccurredAt DESC, i.Id DESC
    `, inputs)).recordset || [];
    const visible = rows.filter(r => r.SOID == null ||
      (inScope(scope, { userId: r.SalesUserId, empId: r.EmpID }) && inScope(actorScope, { userId: r.SalesUserId, empId: r.EmpID })));
    res.json(visible.map(({ EmpID, SalesUserId, SourceVisible, ...r }) => ({
      ...(Number(SourceVisible) === 1 ? r : hideSource(r)),
      TypeLabel: typeLabel(r.IncidentType),
      TriageTier: getIncidentTriageTier(r.IncidentType),
    })));
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

router.post('/bulk-ack', requireRole(...REVIEW_ROLES), async (req, res) => {
  try {
    const rawIds = req.body?.ids;
    const note = String(req.body?.note || '').trim();
    const resolutionCode = req.body?.resolutionCode || null;
    const selectAllByType = Boolean(req.body?.selectAllByType);
    const incidentType = req.body?.incidentType ? String(req.body.incidentType).trim() : null;
    if (!selectAllByType && (!Array.isArray(rawIds) || !rawIds.length)) {
      return res.status(400).json({ message: 'กรุณาเลือกรายการเหตุการณ์ที่ต้องการตรวจรับอย่างน้อย 1 รายการ' });
    }
    if (selectAllByType && !incidentType) {
      return res.status(400).json({ message: 'กรุณาระบุประเภทเหตุการณ์เมื่อเลือกทั้งกลุ่ม' });
    }
    if (note.length < 5) {
      return res.status(400).json({ message: 'กรุณาระบุผลการตรวจสอบอย่างน้อย 5 ตัวอักษร' });
    }
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const { acknowledgeIncidentsBulk } = require('../services/incident-ack');
    const result = await acknowledgeIncidentsBulk({
      ids: rawIds,
      note,
      resolutionCode,
      selectAllByType,
      incidentType,
      user: req.user,
      startUtc: dataWindow.utcInstant,
      ipAddress: req.ip,
    });
    if (result.ackedCount === 0 && result.skippedReconcileRequired > 0) {
      return res.status(400).json({
        code: 'RECONCILE_REQUIRED',
        message: 'ไม่สามารถตรวจรับแบบกลุ่มสำหรับเรื่อง "ใบสั่งจองถูกแก้ไขใน WinSpeed" ได้ กรุณากดเปิดรายละเอียดแล้วใช้ปุ่ม "ซิงค์/ตรึง Snapshot จาก WinSpeed" แทน',
        ...result,
      });
    }
    if (result.ackedCount > 0) {
      try { broadcast('incident_updated', { source: 'bulk_ack', count: result.ackedCount }); } catch { /* non-fatal */ }
    }
    return res.json({ ok: true, ...result });
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ code: e.code, message: e.message });
  }
});

async function loadIncident(id, dataWindow) {
  return (await wfQuery(`SELECT * FROM wf.RuleIncident WITH (NOLOCK) WHERE Id = @id AND OccurredAt >= @globalStartUtc`,
    { id: { type: sql.Int, value: Number(id) }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } })).recordset?.[0] || null;
}

/** Everyone involved, from the first document to the last, oldest first. */
async function buildTimeline(soid, docuNo, dataWindow) {
  const steps = [];
  const visible = at => {
    const time = at == null ? NaN : new Date(at).getTime();
    return Number.isFinite(time) && time >= dataWindow.utcInstant.getTime();
  };
  const add = (at, step, who, doc, note) => { if (step && visible(at)) steps.push({ at, step, who: who || null, doc: doc || null, note: note || null }); };
  const q = { soid: { type: sql.Int, value: Number(soid) || 0 } };

  const booking = (await wfQuery(`
    SELECT RTRIM(h.DocuNo) AS DocuNo, RTRIM(h.AppvDocuNo) AS AppvDocuNo, h.AppvFlag, h.AppvDate, h.DocuDate,
           RTRIM(h.CustName) AS CustName, RTRIM(h.TransRegistration) AS Plate,
           RTRIM(s.EmpName) AS SalesName, RTRIM(a.EmpName) AS ApproverName
    FROM dbo.SOHD h WITH (NOLOCK)
    LEFT JOIN dbo.EMEmp s WITH (NOLOCK) ON s.EmpID = h.EmpID
    LEFT JOIN dbo.EMEmp a WITH (NOLOCK) ON a.EmpID = h.Appvid
    WHERE h.SOID = @soid`, q)).recordset?.[0] || null;

  const appEvents = (await wfQuery(`
    SELECT a.CreatedAt, a.Action, a.Note, u.DisplayName
    FROM wf.SalesOrderAudit a WITH (NOLOCK)
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = a.UserId
    WHERE a.SoId = CONVERT(VARCHAR(50), @soid)
    ORDER BY a.Id`, q)).recordset || [];
  const bookingVisible = booking && visible(localToUtc(booking.DocuDate));
  for (const a of appEvents) add(a.CreatedAt, `Sale-App: ${APP_ACTIONS[a.Action] || a.Action}`, a.DisplayName,
    bookingVisible ? booking.DocuNo : null, bookingVisible ? a.Note : null);

  const deliveries = booking?.AppvDocuNo ? ((await wfQuery(`
    SELECT RTRIM(d.DocuNo) AS DocuNo, d.SOID, d.DocuDate FROM dbo.SOHD d WITH (NOLOCK)
    WHERE d.DocuType = 104 AND d.RefNo = @ai`, { ai: { type: sql.NVarChar(30), value: booking.AppvDocuNo } })).recordset || []) : [];

  const invoices = deliveries.length ? ((await wfQuery(`
    SELECT RTRIM(i.DocuNo) AS DocuNo, i.Docutype, i.DocuDate FROM dbo.SOInvHD i WITH (NOLOCK)
    WHERE i.SONo IN (${deliveries.map((_, n) => `@d${n}`).join(',')})`,
    Object.fromEntries(deliveries.map((d, n) => [`d${n}`, { type: sql.NVarChar(30), value: d.DocuNo }])))).recordset || []) : [];

  const scales = (await wfQuery(`
    SELECT w.Id, RTRIM(w.CarNo) AS CarNo, w.DateIn, w.DateOut, w.WeightIn, w.WeightOut, w.WeightNet, RTRIM(w.MoveBill) AS MoveBill, RTRIM(w.UpdateBy) AS UpdateBy,
      CASE WHEN EXISTS (SELECT 1 FROM dbo.WFRedemtionHD rh WHERE RTRIM(rh.DocuNo)=RTRIM(w.MoveBill) AND rh.DocuDate >= @globalStartDate)
             AND NOT EXISTS (SELECT 1 FROM dbo.WFRedemtionHD rh WHERE RTRIM(rh.DocuNo)=RTRIM(w.MoveBill) AND (rh.DocuDate IS NULL OR rh.DocuDate < @globalStartDate))
        THEN 1 ELSE 0 END AS MoveBillVisible
    FROM dbo.WGHD w WITH (NOLOCK) WHERE w.WGType = 'SO' AND w.SPID = @soid ORDER BY w.Id`,
    { ...q, globalStartDate:{type:sql.Date,value:dataWindow.businessDate} })).recordset || [];
  for (const w of scales) {
    const moveBill = Number(w.MoveBillVisible) === 1 ? w.MoveBill : null;
    add(localToUtc(w.DateIn), 'ตาชั่ง: รถชั่งเข้า', w.UpdateBy, moveBill, `${w.CarNo || ''} ${w.WeightIn || 0} กก.`.trim());
    add(localToUtc(w.DateOut), 'ตาชั่ง: รถชั่งออก', w.UpdateBy, moveBill, `${w.CarNo || ''} สุทธิ ${w.WeightNet || 0} กก.`.trim());
  }

  const docNos = [...new Set([
    bookingVisible ? booking.DocuNo : null,
    booking && visible(localToUtc(booking.AppvDate)) ? booking.AppvDocuNo : null,
    docuNo,
    ...deliveries.filter(d => visible(localToUtc(d.DocuDate))).map(d => d.DocuNo),
    ...invoices.filter(i => visible(localToUtc(i.DocuDate))).map(i => i.DocuNo),
    ...scales.filter(w => Number(w.MoveBillVisible) === 1 && visible(localToUtc(w.DateOut || w.DateIn))).map(w => w.MoveBill),
  ].filter(Boolean))].slice(0, 30);
  if (docNos.length) {
    const inputs = { ...Object.fromEntries(docNos.map((d, n) => [`n${n}`, { type: sql.NVarChar(50), value: d }])),
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate } };
    const audit = (await wfQuery(`
      SELECT a.audit_datetime, a.audit_screen, a.audit_action, RTRIM(a.audit_username) AS Username, RTRIM(a.audit_docuno) AS DocuNo,
        CASE WHEN a.audit_screen=2098003052 AND a.audit_action='I' AND EXISTS (
          SELECT 1 FROM dbo.WFRedemtionHD rh
          WHERE rh.RedemtionID=a.audit_columnid AND rh.DocuType=116 AND rh.DocuDate>=@globalStartDate
            AND RTRIM(rh.DocuNo)=RTRIM(a.audit_docuno)
            AND EXISTS (SELECT 1 FROM dbo.WFRedemtionDT rd WHERE rd.RedemtionID=rh.RedemtionID)
        ) THEN 1 ELSE 0 END AS Native116Present
      FROM dbo.SMAudit a WITH (NOLOCK)
      WHERE a.audit_docuno IN (${docNos.map((_, n) => `@n${n}`).join(',')})
        AND a.audit_action IN ('I','U','D')
      ORDER BY a.audit_datetime`, inputs)).recordset || [];
    for (const a of audit) {
      const screen = WS_SCREENS[a.audit_screen];
      const action = String(a.audit_action).trim();
      // WinSpeed can write an I audit event even when the 116 transaction is
      // rolled back. Do not present that event alone as a saved document.
      const label = Number(a.audit_screen) === 2098003052 && action === 'I'
        ? (Number(a.Native116Present) === 1 ? 'บันทึก (พบใบขน)' : 'พยายามบันทึก (ยังไม่พบใบขนที่ยืนยันได้)')
        : (WS_ACTIONS[action] || action);
      if (screen) add(localToUtc(a.audit_datetime), `WinSpeed: ${label} ${screen}`, a.Username, a.DocuNo);
    }
  }

  steps.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  return {
    booking: bookingVisible ? { ...booking, AppvDocuNo: visible(localToUtc(booking.AppvDate)) ? booking.AppvDocuNo : null } : null,
    deliveries: deliveries.filter(d => visible(localToUtc(d.DocuDate))),
    invoices: invoices.filter(i => visible(localToUtc(i.DocuDate))),
    scales: scales.filter(w => visible(localToUtc(w.DateOut || w.DateIn))).map(({ MoveBillVisible, ...w }) => ({
      ...w,
      MoveBill: Number(MoveBillVisible) === 1 ? w.MoveBill : null,
      MoveBillHidden: Boolean(w.MoveBill && Number(MoveBillVisible) !== 1),
      DateIn: visible(localToUtc(w.DateIn)) ? w.DateIn : null,
      DateOut: visible(localToUtc(w.DateOut)) ? w.DateOut : null,
    })),
    steps,
  };
}

// ── WinSpeed Booking Snapshot Reconciliation (D4 & D6) ──
// Registered BEFORE /:id so Express never matches 'booking-reconcile' as an incident ID.
async function assertReconcileScope(user, booking, queryFn) {
  const scope = await getVisibleScope(user, queryFn);
  const actor = actorPerspective(user);
  const actorScope = actor === user ? scope : await getVisibleScope(actor, queryFn);
  const target = { userId: booking.salesUserId, empId: booking.empId };
  if (!inScope(scope, target) || !inScope(actorScope, target)) {
    throw Object.assign(new Error('ไม่พบใบสั่งจองนี้หรือไม่มีสิทธิ์เข้าถึง'), { status: 404, code: 'BOOKING_NOT_FOUND' });
  }
}

router.get('/booking-reconcile/:soId/preview', requireRole(...REVIEW_ROLES), async (req, res) => {
  try {
    const soId = Number(req.params.soId);
    if (!Number.isSafeInteger(soId) || soId <= 0) {
      return res.status(400).json({ message: 'เลขที่ภายในใบจองไม่ถูกต้อง' });
    }
    const { defaultRebateQuery } = require('../services/rebate-sql');
    const { previewBookingReconcile, toPublicPreview } = require('../services/rebate-booking-reconcile');
    const preview = await previewBookingReconcile(defaultRebateQuery, soId);
    await assertReconcileScope(req.user, preview.booking);
    return res.json(toPublicPreview(preview));
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ code: e.code, message: e.message });
  }
});

router.post('/booking-reconcile/:soId', requireRole(...REVIEW_ROLES), async (req, res) => {
  try {
    const soId = Number(req.params.soId);
    if (!Number.isSafeInteger(soId) || soId <= 0) {
      return res.status(400).json({ message: 'เลขที่ภายในใบจองไม่ถูกต้อง' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return res.status(400).json({ message: 'กรุณาระบุเหตุผลการซิงค์/ตรึง Snapshot อย่างน้อย 3 ตัวอักษร' });
    }
    const lineOverrides = req.body?.lineOverrides && typeof req.body.lineOverrides === 'object' ? req.body.lineOverrides : {};
    const { wfTransaction } = require('../db');
    const { transactionQuery } = require('../services/rebate-sql');
    const { logChangeEvent } = require('../services/policy-contract');
    const { previewBookingReconcile, executeBookingReconcile } = require('../services/rebate-booking-reconcile');

    const result = await wfTransaction(async tx => {
      const txQuery = transactionQuery(tx, sql);
      // Verify scope for both effective user and actor inside the same transaction before modifying anything
      const initial = await previewBookingReconcile(txQuery, soId, { lock: true });
      await assertReconcileScope(req.user, initial.booking, txQuery);
      return executeBookingReconcile({
        txQuery,
        tx,
        bookingSoId: soId,
        reason,
        lineOverrides,
        user: req.user,
        ipAddress: req.ip,
        logChangeEvent,
      });
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    return res.json(result);
  } catch (e) {
    console.error(e);
    return res.status(e.status || 500).json({ code: e.code, message: e.message });
  }
});

router.get('/:id', requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const i = await loadIncident(req.params.id, dataWindow);
    if (!i) return res.status(404).json({ message: 'ไม่พบเหตุการณ์นี้' });
    let sourceVisible = (i.SOID == null && i.DocuNo == null && i.WghdId == null)
      || (i.SOID == null && ['GIVEAWAY_IC_OVER_QUOTA', 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL'].includes(String(i.IncidentType || '')));
    if (i.SOID != null) {
      const owner = (await wfQuery(`
        SELECT h.EmpID, e.SalesUserId,
          CASE WHEN h.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS SourceVisible FROM dbo.SOHD h WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
        WHERE h.SOID = @s`, { s: { type: sql.Int, value: i.SOID }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate } })).recordset?.[0];
      sourceVisible = Number(owner?.SourceVisible) === 1;
      const scope = await getVisibleScope(req.user);
      const actor = actorPerspective(req.user);
      const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
      if (!inScope(scope, { userId: owner?.SalesUserId, empId: owner?.EmpID }) ||
          !inScope(actorScope, { userId: owner?.SalesUserId, empId: owner?.EmpID })) {
        return res.status(404).json({ message: 'ไม่พบเหตุการณ์นี้' });
      }
    }
    const timeline = await buildTimeline(i.SOID, sourceVisible ? i.DocuNo : null, dataWindow);
    res.json({ ...(sourceVisible ? i : hideSource(i)), TypeLabel: typeLabel(i.IncidentType), timeline });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

router.patch('/:id/ack', requireRole(...REVIEW_ROLES), async (req, res) => {
  try {
    const note = String(req.body?.note || '').trim();
    if (note.length < 5) return res.status(400).json({ message: 'กรุณาระบุผลการตรวจสอบอย่างน้อย 5 ตัวอักษร' });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const { acknowledgeIncident } = require('../services/incident-ack');
    const updated = await acknowledgeIncident({ id: Number(req.params.id), note, user: req.user,
      startUtc: dataWindow.utcInstant, ipAddress: req.ip });
    if (!updated) return res.status(409).json({ message: 'เหตุการณ์นี้ตรวจแล้วหรือไม่พบ' });
    res.json({ id: Number(req.params.id), status: 'ACK' });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message }); }
});

module.exports = router;
