'use strict';

/**
 * incident-executive-report.js — รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร (Executive Rule Incidents)
 *
 * - Single source of truth for Thai labels & severities: backend/services/rule-incidents.js (INCIDENT_TYPES).
 * - Separates AuditCategory from AckNote prefixes ([FALSE_POSITIVE], [CUTOVER_LEGACY], [COMPLETED_HISTORY], else OPERATIONAL).
 * - Supports executive KPIs, 6 grouping dimensions (type | salesperson | region | customer | month | week),
 *   noise filtering toggle, org-scope enforcement, and 3-sheet Excel workbook export with live formulas.
 * - Strictly READ-ONLY on dbo.* and wf.*; SQL Server 2008 R2 compatibility level 80 safe.
 */

const XLSX = require('xlsx');
const db = require('../db');
const { INCIDENT_TYPES } = require('./rule-incidents');
const { hasColumn } = require('./request-context');
const { predicate: buildScopePredicate } = require('./report-organization-scope');
const { isValidStartDate, boundaries } = require('./data-window');
const { formatThaiBeDate, bangkokDateIso } = require('./thai-format');
const {
  addr,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
} = require('./excel-formula-utils');

const REPORT_TYPE = 'rule-incidents';
const REPORT_NAME = 'รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร (Executive Rule Incidents)';
const DEFAULT_DAYS = 30;

const EXECUTIVE_COLUMNS = Object.freeze([
  { key: 'OccurredAt', label: 'เกิดเมื่อ', type: 'datetime' },
  { key: 'SeverityLabel', label: 'ระดับ', type: 'text' },
  { key: 'TypeLabel', label: 'เรื่อง', type: 'text' },
  { key: 'DocuNo', label: 'เอกสาร', type: 'identifier' },
  { key: 'CustName', label: 'ลูกค้า', type: 'text' },
  { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
  { key: 'RegionName', label: 'ภาค/สายงาน', type: 'text' },
  { key: 'Detail', label: 'รายละเอียด', type: 'text' },
  { key: 'StatusLabel', label: 'สถานะ', type: 'text' },
  { key: 'AuditCategoryLabel', label: 'หมวดตรวจสอบ', type: 'text' },
  { key: 'AckByName', label: 'ผู้ตรวจ', type: 'text' },
  { key: 'AckAt', label: 'ตรวจเมื่อ', type: 'datetime' },
  { key: 'AckNote', label: 'ผลการตรวจ', type: 'text' },
]);

const GROUP_BY_LABELS = Object.freeze({
  type: 'ตามประเภทเหตุการณ์',
  salesperson: 'ตามพนักงานขาย',
  region: 'ตามภาค/สายงาน',
  customer: 'ตามลูกค้า',
  month: 'รายเดือน',
  week: 'รายสัปดาห์',
});

const SEVERITY_LABELS = Object.freeze({
  HIGH: 'สูง (HIGH)',
  WARN: 'เตือน (WARN)',
  INFO: 'แจ้งทราบ (INFO)',
});

const AUDIT_CATEGORY_LABELS = Object.freeze({
  OPERATIONAL: 'ปฏิบัติการจริง',
  COMPLETED_HISTORY: 'ย้อนหลังจบงานแล้ว',
  FALSE_POSITIVE: 'False Positive',
  CUTOVER_LEGACY: 'ช่วง Cutover เดิม',
  RESOLVED_BEFORE_WEIGH: 'แก้ทันก่อนชั่ง',
  CANCELLED_DOC: 'ยกเลิกก่อนชั่ง',
  AUTO_CONFIRMED_VIOLATION: 'ยืนยันผิดกฎอัตโนมัติ',
  AUTO_RECORDED_STAT: 'บันทึกสถิติอัตโนมัติ',
  AUTO_VERIFIED_DOC_FLOW: 'เอกสารครบอัตโนมัติ',
});

const KNOWN_RESOLUTION_CATEGORIES = new Set([
  'FALSE_POSITIVE',
  'CUTOVER_LEGACY',
  'RESOLVED_BEFORE_WEIGH',
  'CANCELLED_DOC',
  'AUTO_CONFIRMED_VIOLATION',
  'AUTO_RECORDED_STAT',
  'AUTO_VERIFIED_DOC_FLOW',
  'COMPLETED_HISTORY',
]);

function classifyAuditCategory(ackNote, resolutionCode = null) {
  const code = String(resolutionCode || '').trim().toUpperCase();
  if (KNOWN_RESOLUTION_CATEGORIES.has(code)) return code;
  const s = String(ackNote || '').trim();
  if (s.startsWith('[FALSE_POSITIVE]')) return 'FALSE_POSITIVE';
  if (s.startsWith('[CUTOVER_LEGACY]')) return 'CUTOVER_LEGACY';
  if (s.startsWith('[RESOLVED_BEFORE_WEIGH]')) return 'RESOLVED_BEFORE_WEIGH';
  if (s.startsWith('[CANCELLED_DOC]')) return 'CANCELLED_DOC';
  if (s.startsWith('[AUTO_CONFIRMED_VIOLATION]')) return 'AUTO_CONFIRMED_VIOLATION';
  if (s.startsWith('[AUTO_RECORDED_STAT]')) return 'AUTO_RECORDED_STAT';
  if (s.startsWith('[AUTO-VERIFY]')) return 'AUTO_VERIFIED_DOC_FLOW';
  if (s.startsWith('[COMPLETED_HISTORY]')) return 'COMPLETED_HISTORY';
  return 'OPERATIONAL';
}

function isExcludedFromSalesViolations(cat) {
  return cat === 'FALSE_POSITIVE'
    || cat === 'CUTOVER_LEGACY'
    || cat === 'RESOLVED_BEFORE_WEIGH'
    || cat === 'CANCELLED_DOC';
}

function isNoiseCategory(cat) {
  return cat === 'FALSE_POSITIVE' || cat === 'CUTOVER_LEGACY';
}

function round1(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function round2(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function toBangkokParts(dateVal) {
  if (!dateVal) return null;
  const d = new Date(dateVal);
  if (!Number.isFinite(d.getTime())) return null;
  const bkk = new Date(d.getTime() + 7 * 3600 * 1000);
  const y = bkk.getUTCFullYear();
  const m = String(bkk.getUTCMonth() + 1).padStart(2, '0');
  const day = String(bkk.getUTCDate()).padStart(2, '0');
  const hh = String(bkk.getUTCHours()).padStart(2, '0');
  const mm = String(bkk.getUTCMinutes()).padStart(2, '0');
  return {
    bkk,
    date: `${y}-${m}-${day}`,
    dateTime: `${y}-${m}-${day} ${hh}:${mm}`,
    monthKey: `${y}-${m}`,
    monthLabel: `${m}/${y + 543}`,
  };
}

function isoWeekKey(bkkDate) {
  const d = new Date(Date.UTC(bkkDate.getUTCFullYear(), bkkDate.getUTCMonth(), bkkDate.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return {
    key: `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`,
    label: `W${String(weekNo).padStart(2, '0')}/${d.getUTCFullYear() + 543}`,
  };
}

function makeBucket(key, label, extra = {}) {
  return {
    key,
    label,
    ...extra,
    total: 0,
    open: 0,
    ack: 0,
    highTotal: 0,
    highOpen: 0,
    warnTotal: 0,
    infoTotal: 0,
    netOperationalTotal: 0,
    netOperationalOpen: 0,
    noiseTotal: 0,
    falsePositiveCount: 0,
    cutoverCount: 0,
    ackRatePct: 0,
    sharePct: 0,
  };
}

function accumulateBucket(bucket, row) {
  bucket.total += 1;
  if (row.Status === 'ACK') bucket.ack += 1;
  else bucket.open += 1;
  if (row.Severity === 'HIGH') {
    bucket.highTotal += 1;
    if (row.Status !== 'ACK') bucket.highOpen += 1;
  } else if (row.Severity === 'WARN') {
    bucket.warnTotal += 1;
  } else {
    bucket.infoTotal += 1;
  }
  if (row.IsNoise) {
    bucket.noiseTotal += 1;
    if (row.AuditCategory === 'FALSE_POSITIVE') bucket.falsePositiveCount += 1;
    if (row.AuditCategory === 'CUTOVER_LEGACY') bucket.cutoverCount += 1;
  } else {
    bucket.netOperationalTotal += 1;
    if (row.Status !== 'ACK') bucket.netOperationalOpen += 1;
  }
}

function finalizeBuckets(map, grandTotal, sortFn) {
  const list = [...map.values()].map(b => ({
    ...b,
    ackRatePct: b.total > 0 ? round1((b.ack / b.total) * 100) : 0,
    sharePct: grandTotal > 0 ? round1((b.total / grandTotal) * 100) : 0,
  }));
  list.sort(sortFn || ((a, b) => b.total - a.total || b.highOpen - a.highOpen || String(a.label).localeCompare(String(b.label), 'th')));
  return list;
}

async function runIncidentExecutiveReport(params = {}, options = {}) {
  const sql = options.sql || db.sql;
  const queryFn = options.queryFn || db.wfQuery;
  const readWindow = options.readGlobalDataWindow || require('./global-data-window-store').readGlobalDataWindow;
  const dataWindow = await readWindow();

  const allDates = String(params.allDates || '').toLowerCase() === 'true' || params.allDates === true;
  const excludeNoise = String(params.excludeNoise || '').toLowerCase() === 'true' || params.excludeNoise === true;
  const statusFilter = ['OPEN', 'ACK'].includes(String(params.status || '').toUpperCase())
    ? String(params.status).toUpperCase()
    : 'ALL';
  const typeFilter = params.incidentType && INCIDENT_TYPES[params.incidentType]
    ? String(params.incidentType)
    : '';
  const severityFilter = ['HIGH', 'WARN', 'INFO'].includes(String(params.severity || '').toUpperCase())
    ? String(params.severity).toUpperCase()
    : '';
  const empIdFilter = params.empId && /^\d+$/.test(String(params.empId).trim())
    ? Number(String(params.empId).trim())
    : null;
  const regionFilter = String(params.regionCode || '').trim();
  const groupBy = Object.prototype.hasOwnProperty.call(GROUP_BY_LABELS, params.groupBy)
    ? String(params.groupBy)
    : 'type';
  const search = String(params.search || '').trim();

  const defaultFrom = bangkokDateIso(-DEFAULT_DAYS);
  const defaultTo = bangkokDateIso(0);
  const from = allDates ? '' : (isValidStartDate(params.from) ? params.from : defaultFrom);
  const to = allDates ? '' : (isValidStartDate(params.to) ? params.to : defaultTo);

  const inputs = {
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
    globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
  };

  const where = ['i.OccurredAt >= @globalStartUtc'];
  if (from) {
    where.push('i.OccurredAt >= @fromUtc');
    inputs.fromUtc = { type: sql.DateTime2, value: boundaries(from).utcInstant };
  }
  if (to) {
    where.push('i.OccurredAt < @toExclusiveUtc');
    inputs.toExclusiveUtc = { type: sql.DateTime2, value: new Date(boundaries(to).utcInstant.getTime() + 86400000) };
  }
  if (statusFilter !== 'ALL') {
    where.push('i.Status = @statusFilter');
    inputs.statusFilter = { type: sql.VarChar(12), value: statusFilter };
  }
  if (typeFilter) {
    where.push('i.IncidentType = @typeFilter');
    inputs.typeFilter = { type: sql.VarChar(40), value: typeFilter };
  }
  if (severityFilter) {
    where.push('i.Severity = @severityFilter');
    inputs.severityFilter = { type: sql.VarChar(10), value: severityFilter };
  }
  if (empIdFilter != null) {
    where.push('h.EmpID = @empIdFilter');
    inputs.empIdFilter = { type: sql.Int, value: empIdFilter };
  }

  const scopePred = buildScopePredicate(options.scopes, { userCol: 'e.SalesUserId', empCol: 'h.EmpID' }, 'incRptScope');
  Object.assign(inputs, scopePred.inputs);
  if (options.scopes !== undefined) {
    where.push(`(i.SOID IS NULL OR (${scopePred.sql}))`);
  }

  const colCheck = options.hasColumn || hasColumn;
  const hasResCol = await colCheck(queryFn, 'wf.RuleIncident', 'ResolutionCode');
  const hasOriginCol = await colCheck(queryFn, 'wf.RuleIncident', 'OriginSource');
  const resColSelect = hasResCol ? 'i.ResolutionCode,' : 'CAST(NULL AS VARCHAR(40)) AS ResolutionCode,';
  const originColSelect = hasOriginCol ? 'i.OriginSource,' : 'CAST(NULL AS VARCHAR(30)) AS OriginSource,';

  const sourceVisible = "((i.SOID IS NULL AND i.DocuNo IS NULL AND i.WghdId IS NULL) OR (i.SOID IS NOT NULL AND h.SOID IS NOT NULL AND h.DocuDate >= @globalStartDate))";

  const sqlText = `
    SELECT TOP 10000
           i.Id, i.IncidentType, i.Severity, i.SOID, i.DocuNo, i.WghdId, i.Detail,
           i.OccurredAt, i.Status, i.AckAt, i.AckNote,
           ${resColSelect}
           ${originColSelect}
           u.DisplayName AS AckByName,
           RTRIM(h.CustName) AS CustName,
           h.EmpID,
           RTRIM(emp.EmpCode) AS EmpCode,
           RTRIM(emp.EmpName) AS SalesName,
           RTRIM(ISNULL(reg.RegionCode, '')) AS RegionCode,
           RTRIM(ISNULL(reg.RegionName, '')) AS RegionName,
           CASE WHEN ${sourceVisible} THEN 1 ELSE 0 END AS SourceVisible
    FROM wf.RuleIncident i WITH (NOLOCK)
    LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
    LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = h.EmpID
    LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
    OUTER APPLY (
      SELECT TOP 1 usa.RegionCode, sr.RegionName
      FROM wf.UserSaleArea usa WITH (NOLOCK)
      JOIN wf.SaleRegion sr WITH (NOLOCK) ON sr.RegionCode = usa.RegionCode
      WHERE usa.UserId = e.SalesUserId
         OR (e.SalesUserId IS NULL AND h.EmpID IS NOT NULL AND usa.UserId IN (
               SELECT au.Id FROM wf.AppUser au WITH (NOLOCK) WHERE au.EmpId = CAST(h.EmpID AS VARCHAR(20))
             ))
      ORDER BY ISNULL(usa.IsPrimary, 0) DESC, usa.RegionCode
    ) reg
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = i.AckBy
    WHERE ${where.join(' AND ')}
    ORDER BY i.OccurredAt DESC, i.Id DESC
  `;

  const rawRows = (await queryFn(sqlText, inputs)).recordset || [];

  const availableRegions = new Map();
  const availableSales = new Map();
  const normalizedAll = [];

  for (const r of rawRows) {
    const spec = INCIDENT_TYPES[r.IncidentType];
    const severity = String(r.Severity || spec?.severity || 'WARN').toUpperCase();
    const auditCategory = classifyAuditCategory(r.AckNote, r.ResolutionCode);
    const isNoise = isNoiseCategory(auditCategory);
    const srcVisible = r.SourceVisible === undefined ? true : Number(r.SourceVisible) === 1;
    const occParts = toBangkokParts(r.OccurredAt);
    const ackParts = toBangkokParts(r.AckAt);
    const weekInfo = occParts ? isoWeekKey(occParts.bkk) : { key: 'UNKNOWN', label: '-' };
    const regionCode = String(r.RegionCode || '').trim() || 'UNASSIGNED';
    const regionName = String(r.RegionName || '').trim() || (regionCode === 'UNASSIGNED' ? 'ไม่ระบุสายงาน/WinSpeed' : regionCode);
    const salesKey = r.EmpID != null ? String(r.EmpID) : 'NO_EMP';
    const salesName = String(r.SalesName || '').trim() || (r.EmpCode ? String(r.EmpCode).trim() : 'ไม่ระบุพนักงานขาย');
    const custName = String(r.CustName || '').trim() || 'ไม่ระบุลูกค้า';

    if (regionCode !== 'UNASSIGNED') availableRegions.set(regionCode, regionName);
    if (r.EmpID != null) availableSales.set(salesKey, { empId: Number(r.EmpID), empCode: String(r.EmpCode || '').trim(), name: salesName });

    normalizedAll.push({
      Id: r.Id,
      IncidentType: r.IncidentType,
      TypeLabel: spec?.label || r.IncidentType,
      Severity: severity,
      SeverityLabel: SEVERITY_LABELS[severity] || severity,
      SOID: srcVisible ? r.SOID : null,
      DocuNo: srcVisible ? (r.DocuNo || '-') : 'ซ่อนข้อมูลต้นทาง',
      CustName: custName,
      EmpID: r.EmpID != null ? Number(r.EmpID) : null,
      EmpCode: String(r.EmpCode || '').trim() || null,
      SalesKey: salesKey,
      SalesName: salesName,
      RegionCode: regionCode,
      RegionName: regionName,
      Detail: srcVisible ? (r.Detail || '') : '',
      OccurredAtRaw: r.OccurredAt || null,
      OccurredAt: occParts ? occParts.dateTime : (r.OccurredAt ? String(r.OccurredAt) : ''),
      MonthKey: occParts ? occParts.monthKey : 'UNKNOWN',
      MonthLabel: occParts ? occParts.monthLabel : '-',
      WeekKey: weekInfo.key,
      WeekLabel: weekInfo.label,
      Status: r.Status === 'ACK' ? 'ACK' : 'OPEN',
      StatusLabel: r.Status === 'ACK' ? 'ตรวจแล้ว' : 'รอตรวจ',
      AuditCategory: auditCategory,
      AuditCategoryLabel: AUDIT_CATEGORY_LABELS[auditCategory],
      ResolutionCode: r.ResolutionCode || null,
      OriginSource: r.OriginSource || null,
      IsNoise: isNoise,
      AckByName: r.AckByName || '',
      AckAtRaw: r.AckAt || null,
      AckAt: ackParts ? ackParts.dateTime : '',
      AckNote: srcVisible ? (r.AckNote || '') : '',
    });
  }

  const searchLower = search.toLowerCase();
  const matchedPreNoise = normalizedAll.filter(r => {
    if (regionFilter && r.RegionCode !== regionFilter) return false;
    if (searchLower) {
      const hay = `${r.DocuNo} ${r.CustName} ${r.SalesName} ${r.TypeLabel} ${r.Detail} ${r.AckNote} ${r.IncidentType}`.toLowerCase();
      if (!hay.includes(searchLower)) return false;
    }
    return true;
  });

  const rows = excludeNoise ? matchedPreNoise.filter(r => !r.IsNoise) : matchedPreNoise;

  const nowMs = (options.now instanceof Date ? options.now : new Date()).getTime();
  const dayMs = 86400000;

  let openCount = 0;
  let ackCount = 0;
  let highTotal = 0;
  let highOpen = 0;
  let warnTotal = 0;
  let infoTotal = 0;
  let netOperationalTotal = 0;
  let netOperationalOpen = 0;
  let noiseTotal = 0;
  let falsePositiveCount = 0;
  let cutoverCount = 0;
  let resolvedBeforeWeighCount = 0;
  let cancelledDocCount = 0;
  let openOver7Days = 0;
  let openOver30Days = 0;
  let ackHoursSum = 0;
  let ackHoursCnt = 0;

  const byTypeMap = new Map();
  const bySalesMap = new Map();
  const byRegionMap = new Map();
  const byCustMap = new Map();
  const byMonthMap = new Map();
  const byWeekMap = new Map();
  const bySeverityMap = new Map([
    ['HIGH', makeBucket('HIGH', SEVERITY_LABELS.HIGH)],
    ['WARN', makeBucket('WARN', SEVERITY_LABELS.WARN)],
    ['INFO', makeBucket('INFO', SEVERITY_LABELS.INFO)],
  ]);

  for (const r of rows) {
    if (r.Status === 'ACK') {
      ackCount += 1;
      if (r.OccurredAtRaw && r.AckAtRaw) {
        const diffH = (new Date(r.AckAtRaw).getTime() - new Date(r.OccurredAtRaw).getTime()) / 3600000;
        if (Number.isFinite(diffH) && diffH >= 0) {
          ackHoursSum += diffH;
          ackHoursCnt += 1;
        }
      }
    } else {
      openCount += 1;
      if (r.OccurredAtRaw) {
        const ageDays = (nowMs - new Date(r.OccurredAtRaw).getTime()) / dayMs;
        if (ageDays > 7) openOver7Days += 1;
        if (ageDays > 30) openOver30Days += 1;
      }
    }

    if (r.Severity === 'HIGH') {
      highTotal += 1;
      if (r.Status !== 'ACK') highOpen += 1;
    } else if (r.Severity === 'WARN') {
      warnTotal += 1;
    } else {
      infoTotal += 1;
    }

    if (r.AuditCategory === 'RESOLVED_BEFORE_WEIGH') resolvedBeforeWeighCount += 1;
    if (r.AuditCategory === 'CANCELLED_DOC') cancelledDocCount += 1;
    if (r.IsNoise) {
      noiseTotal += 1;
      if (r.AuditCategory === 'FALSE_POSITIVE') falsePositiveCount += 1;
      if (r.AuditCategory === 'CUTOVER_LEGACY') cutoverCount += 1;
    } else {
      netOperationalTotal += 1;
      if (r.Status !== 'ACK') netOperationalOpen += 1;
    }

    if (!byTypeMap.has(r.IncidentType)) byTypeMap.set(r.IncidentType, makeBucket(r.IncidentType, r.TypeLabel, { severity: r.Severity }));
    accumulateBucket(byTypeMap.get(r.IncidentType), r);

    if (!bySalesMap.has(r.SalesKey)) bySalesMap.set(r.SalesKey, makeBucket(r.SalesKey, r.SalesName, { empCode: r.EmpCode || '' }));
    accumulateBucket(bySalesMap.get(r.SalesKey), r);

    if (!byRegionMap.has(r.RegionCode)) byRegionMap.set(r.RegionCode, makeBucket(r.RegionCode, r.RegionName));
    accumulateBucket(byRegionMap.get(r.RegionCode), r);

    if (!byCustMap.has(r.CustName)) byCustMap.set(r.CustName, makeBucket(r.CustName, r.CustName));
    accumulateBucket(byCustMap.get(r.CustName), r);

    if (!byMonthMap.has(r.MonthKey)) byMonthMap.set(r.MonthKey, makeBucket(r.MonthKey, r.MonthLabel));
    accumulateBucket(byMonthMap.get(r.MonthKey), r);

    if (!byWeekMap.has(r.WeekKey)) byWeekMap.set(r.WeekKey, makeBucket(r.WeekKey, r.WeekLabel));
    accumulateBucket(byWeekMap.get(r.WeekKey), r);

    if (bySeverityMap.has(r.Severity)) accumulateBucket(bySeverityMap.get(r.Severity), r);
  }

  // Also count noise excluded from pre-noise set so KPI card always explains the gap
  const preNoiseCount = matchedPreNoise.filter(r => r.IsNoise).length;

  const total = rows.length;
  const byType = finalizeBuckets(byTypeMap, total);
  const bySalesperson = finalizeBuckets(bySalesMap, total);
  const byRegion = finalizeBuckets(byRegionMap, total);
  const byCustomer = finalizeBuckets(byCustMap, total);
  const byMonth = finalizeBuckets(byMonthMap, total, (a, b) => String(a.key).localeCompare(String(b.key)));
  const byWeek = finalizeBuckets(byWeekMap, total, (a, b) => String(a.key).localeCompare(String(b.key)));
  const bySeverity = finalizeBuckets(bySeverityMap, total, (a, b) => {
    const order = { HIGH: 0, WARN: 1, INFO: 2 };
    return (order[a.key] ?? 9) - (order[b.key] ?? 9);
  });

  const groupedByMap = {
    type: byType,
    salesperson: bySalesperson,
    region: byRegion,
    customer: byCustomer,
    month: byMonth,
    week: byWeek,
  };

  const kpis = {
    total,
    open: openCount,
    ack: ackCount,
    highTotal,
    highOpen,
    warnTotal,
    infoTotal,
    ackRatePct: total > 0 ? round1((ackCount / total) * 100) : 0,
    netOperationalTotal,
    netOperationalOpen,
    noiseTotal: excludeNoise ? preNoiseCount : noiseTotal,
    falsePositiveCount,
    cutoverCount,
    resolvedBeforeWeighCount,
    cancelledDocCount,
    excludedNoiseActive: excludeNoise,
    avgAckHours: ackHoursCnt > 0 ? round1(ackHoursSum / ackHoursCnt) : null,
    openOver7Days,
    openOver30Days,
  };

  // Sales Compliance Leaderboard: total non-cancelled 103 bookings per EmpID in same date range & org scope
  const bookingsByEmp = new Map();
  try {
    const bkInputs = {
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    };
    const bkWhere = ["h.DocuType = 103", "ISNULL(h.DocuStatus, 'N') <> 'C'", "h.DocuDate >= @globalStartDate"];
    if (from) {
      bkWhere.push('h.DocuDate >= @bkFrom');
      bkInputs.bkFrom = { type: sql.Date, value: from };
    }
    if (to) {
      bkWhere.push('h.DocuDate <= @bkTo');
      bkInputs.bkTo = { type: sql.Date, value: to };
    }
    if (empIdFilter != null) {
      bkWhere.push('h.EmpID = @bkEmpId');
      bkInputs.bkEmpId = { type: sql.Int, value: empIdFilter };
    }
    const bkScopePred = buildScopePredicate(options.scopes, { userCol: 'e.SalesUserId', empCol: 'h.EmpID' }, 'incBkScope');
    Object.assign(bkInputs, bkScopePred.inputs);
    if (options.scopes !== undefined) {
      bkWhere.push(`(${bkScopePred.sql})`);
    }
    const bkRes = await queryFn(`
      SELECT h.EmpID, COUNT(*) AS TotalBookings
      FROM dbo.SOHD h WITH (NOLOCK)
      LEFT JOIN wf.SalesOrderExt e WITH (NOLOCK) ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
      WHERE ${bkWhere.join(' AND ')}
        AND h.EmpID IS NOT NULL
      GROUP BY h.EmpID
    `, bkInputs);
    for (const br of (bkRes?.recordset || [])) {
      if (br.EmpID != null && br.TotalBookings != null) {
        bookingsByEmp.set(Number(br.EmpID), Number(br.TotalBookings || 0));
      }
    }
  } catch { /* non-fatal when mocked DB doesn't provide booking totals */ }

  const leaderboardMap = new Map();
  const ensureLeader = (r) => {
    const key = r.SalesKey;
    if (!leaderboardMap.has(key)) {
      leaderboardMap.set(key, {
        empId: r.EmpID,
        empCode: r.EmpCode || '',
        salesName: r.SalesName,
        regionName: r.RegionName,
        totalBookings: r.EmpID != null ? (bookingsByEmp.get(r.EmpID) || 0) : 0,
        totalViolations: 0,
        violationRatePct: 0,
        missingPickupViolationCount: 0,
        missingPickupFixedInTimeCount: 0,
        shortLeadTimeCount: 0,
        afterArrivalCount: 0,
        draftBypassCount: 0,
        priceViolationCount: 0,
        otherViolationCount: 0,
        _weekMap: new Map(),
        _monthMap: new Map(),
      });
    }
    return leaderboardMap.get(key);
  };

  for (const r of matchedPreNoise) {
    const entry = ensureLeader(r);
    if (r.IncidentType === 'CONFIRM_WITHOUT_PICKUP_DATE' && r.AuditCategory === 'RESOLVED_BEFORE_WEIGH') {
      entry.missingPickupFixedInTimeCount += 1;
      continue;
    }
    if (isExcludedFromSalesViolations(r.AuditCategory)) continue;

    entry.totalViolations += 1;
    const isDraftBypass = r.OriginSource === 'SALE_APP_UNCONFIRMED_DRAFT'
      || String(r.Detail || '').includes('[ร่าง Sale-App ไม่กดยืนยัน');
    const isPriceViolation = r.IncidentType === 'BOOKING_PRICE_OVER_MAX'
      || r.IncidentType === 'BOOKING_PRICE_NEEDS_APPROVAL'
      || r.IncidentType === 'BOOKING_PRICE_OFF_STEP';

    if (r.IncidentType === 'CONFIRM_WITHOUT_PICKUP_DATE') entry.missingPickupViolationCount += 1;
    else if (r.IncidentType === 'BOOKING_SHORT_LEAD_TIME') entry.shortLeadTimeCount += 1;
    else if (r.IncidentType === 'BOOKING_AFTER_TRUCK_ARRIVAL') entry.afterArrivalCount += 1;
    else if (isPriceViolation) entry.priceViolationCount += 1;
    else if (!isDraftBypass) entry.otherViolationCount += 1;

    if (isDraftBypass) entry.draftBypassCount += 1;

    const wk = entry._weekMap.get(r.WeekKey) || { key: r.WeekKey, label: r.WeekLabel, count: 0 };
    wk.count += 1;
    entry._weekMap.set(r.WeekKey, wk);

    const mo = entry._monthMap.get(r.MonthKey) || { key: r.MonthKey, label: r.MonthLabel, count: 0 };
    mo.count += 1;
    entry._monthMap.set(r.MonthKey, mo);
  }

  const salesComplianceLeaderboard = [...leaderboardMap.values()]
    .map(({ _weekMap, _monthMap, ...e }) => ({
      ...e,
      violationRatePct: e.totalBookings > 0 ? round2((e.totalViolations / e.totalBookings) * 100) : 0,
      byWeek: [..._weekMap.values()].sort((a, b) => String(a.key).localeCompare(String(b.key))),
      byMonth: [..._monthMap.values()].sort((a, b) => String(a.key).localeCompare(String(b.key))),
    }))
    .sort((a, b) => b.totalViolations - a.totalViolations || b.violationRatePct - a.violationRatePct || String(a.salesName).localeCompare(String(b.salesName), 'th'));

  const outputRows = rows.map(r => ({
    Id: r.Id,
    IncidentType: r.IncidentType,
    TypeLabel: r.TypeLabel,
    Severity: r.Severity,
    SeverityLabel: r.SeverityLabel,
    OccurredAt: r.OccurredAt,
    DocuNo: r.DocuNo,
    CustName: r.CustName,
    EmpID: r.EmpID,
    EmpCode: r.EmpCode,
    SalesName: r.SalesName,
    RegionName: r.RegionName,
    Detail: r.Detail,
    Status: r.Status,
    StatusLabel: r.StatusLabel,
    AuditCategory: r.AuditCategory,
    AuditCategoryLabel: r.AuditCategoryLabel,
    ResolutionCode: r.ResolutionCode,
    OriginSource: r.OriginSource,
    IsNoise: r.IsNoise,
    AckByName: r.AckByName,
    AckAt: r.AckAt,
    AckNote: r.AckNote,
  }));

  return {
    columns: EXECUTIVE_COLUMNS,
    rows: outputRows,
    salesComplianceLeaderboard,
    meta: {
      filters: {
        from: allDates ? dataWindow.businessDate : from,
        to: allDates ? bangkokDateIso(0) : to,
        allDates,
        status: statusFilter,
        incidentType: typeFilter,
        severity: severityFilter,
        empId: empIdFilter ? String(empIdFilter) : '',
        regionCode: regionFilter,
        groupBy,
        groupByLabel: GROUP_BY_LABELS[groupBy],
        excludeNoise,
        search,
      },
      executiveSummary: {
        kpis,
        byType,
        bySeverity,
        bySalesperson,
        byRegion,
        byCustomerTop10: byCustomer.slice(0, 10),
        byPeriod: {
          month: byMonth,
          week: byWeek,
        },
        salesComplianceLeaderboard,
        groupedRows: groupedByMap[groupBy] || byType,
        groupBy,
        groupByLabel: GROUP_BY_LABELS[groupBy],
        filterOptions: {
          incidentTypes: Object.entries(INCIDENT_TYPES).map(([type, spec]) => ({
            type,
            label: spec.label,
            severity: spec.severity,
          })),
          regions: [...availableRegions.entries()].map(([code, name]) => ({ code, name }))
            .sort((a, b) => a.name.localeCompare(b.name, 'th')),
          salespeople: [...availableSales.values()]
            .sort((a, b) => a.name.localeCompare(b.name, 'th')),
          groupByOptions: Object.entries(GROUP_BY_LABELS).map(([key, label]) => ({ key, label })),
        },
      },
    },
  };
}

function buildIncidentExecutiveWorkbook(data, header = {}, isoStamp = null) {
  const wb = XLSX.utils.book_new();
  const summary = data.meta?.executiveSummary || {};
  const kpis = summary.kpis || {};
  const filters = data.meta?.filters || {};
  const companyTitle = header.companyNameTh != null ? header.companyNameTh : 'บริษัท เวิลด์ เฟอท จำกัด';
  const isoLine = isoStamp ? `${isoStamp.code} Rev.${isoStamp.revision} ${formatThaiBeDate(isoStamp.effectiveDate, false) || ''}`.trim() : '';

  // ── Sheet 1: สรุปผู้บริหาร ─────────────────────────────────
  const s1 = [
    [companyTitle],
    [`${REPORT_NAME}  |  พิมพ์เมื่อ: ${formatThaiBeDate(new Date(), true)}`],
    [`ช่วงข้อมูล: ${filters.allDates ? 'ตั้งแต่เริ่มเก็บข้อมูลทั้งหมด' : `${formatThaiBeDate(filters.from, false)} - ${formatThaiBeDate(filters.to, false)}`}  |  สถานะ: ${filters.status || 'ALL'}  |  ซ่อน Noise: ${filters.excludeNoise ? 'ใช่' : 'ไม่'}`],
  ];
  if (isoLine) s1.push([isoLine]);
  s1.push([]);
  s1.push(['ตัวชี้วัดผู้บริหาร (Executive KPIs)', 'จำนวน / ค่า', 'หมายเหตุ']);
  s1.push(['เหตุการณ์ทั้งหมด', Number(kpis.total || 0), 'รายการทั้งหมดตามตัวกรอง']);
  s1.push(['รอตรวจ (OPEN)', Number(kpis.open || 0), `ระดับสูง (HIGH) ค้าง ${Number(kpis.highOpen || 0)} รายการ`]);
  s1.push(['ตรวจแล้ว (ACK)', Number(kpis.ack || 0), `อัตราปิดงาน ${Number(kpis.ackRatePct || 0)}%`]);
  s1.push(['สุทธิปฏิบัติการจริง (ไม่รวม Noise)', Number(kpis.netOperationalTotal || 0), `รอตรวจ ${Number(kpis.netOperationalOpen || 0)} รายการ`]);
  s1.push(['False Positive / Cutover (Noise)', Number(kpis.noiseTotal || 0), `FP ${Number(kpis.falsePositiveCount || 0)} · Cutover ${Number(kpis.cutoverCount || 0)}`]);
  s1.push(['ค้างเกิน 7 วัน / เกิน 30 วัน', Number(kpis.openOver7Days || 0), `เกิน 30 วัน: ${Number(kpis.openOver30Days || 0)} รายการ`]);
  s1.push(['เวลาเฉลี่ยในการปิดงาน (ชั่วโมง)', kpis.avgAckHours == null ? '-' : Number(kpis.avgAckHours), 'คำนวณเฉพาะรายการที่ ACK แล้ว']);
  s1.push([]);

  // Breakdown by IncidentType with live Excel SUM & % formulas
  s1.push(['สรุปแยกตามประเภทเหตุการณ์', 'ระดับ', 'ทั้งหมด', 'รอตรวจ', 'ตรวจแล้ว', 'ปฏิบัติการสุทธิ', 'Noise (FP/Cutover)', 'อัตราปิดงาน (%)', 'สัดส่วน (%)']);
  const typeStartIdx = s1.length;
  const byType = summary.byType || [];
  for (const b of byType) {
    s1.push([b.label, b.severity || '-', b.total, b.open, b.ack, b.netOperationalTotal, b.noiseTotal, b.ackRatePct, b.sharePct]);
  }
  const typeEndIdx = s1.length - 1;
  const typeTotalIdx = s1.length;
  if (byType.length > 0) {
    s1.push(['รวมทั้งสิ้น', '', kpis.total || 0, kpis.open || 0, kpis.ack || 0, kpis.netOperationalTotal || 0, kpis.noiseTotal || 0, kpis.ackRatePct || 0, 100]);
  }
  s1.push([]);

  // Breakdown by Salesperson (Top 20)
  s1.push(['สรุปแยกตามพนักงานขาย', 'รหัสพนักงาน', 'ทั้งหมด', 'รอตรวจ', 'ตรวจแล้ว', 'HIGH ค้าง', 'ปฏิบัติการสุทธิ', 'อัตราปิดงาน (%)']);
  for (const b of (summary.bySalesperson || []).slice(0, 20)) {
    s1.push([b.label, b.empCode || '-', b.total, b.open, b.ack, b.highOpen, b.netOperationalTotal, b.ackRatePct]);
  }
  s1.push([]);

  // Monthly trend
  s1.push(['แนวโน้มรายเดือน', 'ทั้งหมด', 'รอตรวจ', 'ตรวจแล้ว', 'HIGH', 'ปฏิบัติการสุทธิ', 'Noise']);
  for (const b of (summary.byPeriod?.month || [])) {
    s1.push([b.label, b.total, b.open, b.ack, b.highTotal, b.netOperationalTotal, b.noiseTotal]);
  }

  const ws1 = XLSX.utils.aoa_to_sheet(s1);
  if (byType.length > 0) {
    const r1 = typeStartIdx + 1;
    const r2 = typeEndIdx + 1;
    const tr = typeTotalIdx + 1;
    for (let i = 0; i < byType.length; i++) {
      const r = typeStartIdx + i;
      const b = byType[i];
      setFormula(ws1, r, 7, `IF(${addr(r, 2)}>0,ROUND((${addr(r, 4)}/${addr(r, 2)})*100,1),0)`, b.ackRatePct, '0.0');
      setFormula(ws1, r, 8, `IF(${addr(typeTotalIdx, 2)}>0,ROUND((${addr(r, 2)}/${addr(typeTotalIdx, 2)})*100,1),0)`, b.sharePct, '0.0');
    }
    setFormula(ws1, typeTotalIdx, 2, `SUM(C${r1}:C${r2})`, kpis.total || 0, '#,##0');
    setFormula(ws1, typeTotalIdx, 3, `SUM(D${r1}:D${r2})`, kpis.open || 0, '#,##0');
    setFormula(ws1, typeTotalIdx, 4, `SUM(E${r1}:E${r2})`, kpis.ack || 0, '#,##0');
    setFormula(ws1, typeTotalIdx, 5, `SUM(F${r1}:F${r2})`, kpis.netOperationalTotal || 0, '#,##0');
    setFormula(ws1, typeTotalIdx, 6, `SUM(G${r1}:G${r2})`, kpis.noiseTotal || 0, '#,##0');
    setFormula(ws1, typeTotalIdx, 7, `IF(C${tr}>0,ROUND((E${tr}/C${tr})*100,1),0)`, kpis.ackRatePct || 0, '0.0');
    setNumberFormat(ws1, typeTotalIdx, 8, '0.0');
  }
  ws1['!cols'] = [{ wch: 46 }, { wch: 14 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 15 }, { wch: 16 }, { wch: 14 }, { wch: 12 }];
  setLandscapePageSetup(ws1);
  XLSX.utils.book_append_sheet(wb, ws1, 'สรุปผู้บริหาร');

  // ── Sheet 2: สรุปตามกลุ่มที่เลือก ───────────────────────────
  const groupedRows = summary.groupedRows || [];
  const s2 = [
    [`${REPORT_NAME} — สรุป${summary.groupByLabel || GROUP_BY_LABELS.type}`],
    ...(isoLine ? [[isoLine]] : []),
    [],
    [summary.groupByLabel || 'กลุ่ม', 'ทั้งหมด', 'รอตรวจ', 'ตรวจแล้ว', 'ระดับสูง (HIGH)', 'HIGH ค้าง', 'ปฏิบัติการสุทธิ', 'Noise (FP/Cutover)', 'อัตราปิดงาน (%)', 'สัดส่วน (%)'],
  ];
  const gStartIdx = s2.length;
  for (const b of groupedRows) {
    s2.push([b.label, b.total, b.open, b.ack, b.highTotal, b.highOpen, b.netOperationalTotal, b.noiseTotal, b.ackRatePct, b.sharePct]);
  }
  const gEndIdx = s2.length - 1;
  const gTotalIdx = s2.length;
  if (groupedRows.length > 0) {
    s2.push(['รวมทั้งสิ้น', kpis.total || 0, kpis.open || 0, kpis.ack || 0, kpis.highTotal || 0, kpis.highOpen || 0, kpis.netOperationalTotal || 0, kpis.noiseTotal || 0, kpis.ackRatePct || 0, 100]);
  }
  const ws2 = XLSX.utils.aoa_to_sheet(s2);
  if (groupedRows.length > 0) {
    const r1 = gStartIdx + 1;
    const r2 = gEndIdx + 1;
    const tr = gTotalIdx + 1;
    for (let c = 1; c <= 7; c++) {
      const col = XLSX.utils.encode_col(c);
      setFormula(ws2, gTotalIdx, c, `SUM(${col}${r1}:${col}${r2})`, Number(s2[gTotalIdx][c] || 0), '#,##0');
    }
    setFormula(ws2, gTotalIdx, 8, `IF(B${tr}>0,ROUND((D${tr}/B${tr})*100,1),0)`, kpis.ackRatePct || 0, '0.0');
  }
  ws2['!cols'] = [{ wch: 46 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 14 }, { wch: 11 }, { wch: 15 }, { wch: 16 }, { wch: 14 }, { wch: 12 }];
  setLandscapePageSetup(ws2);
  XLSX.utils.book_append_sheet(wb, ws2, 'สรุปตามกลุ่มที่เลือก');

  // ── Sheet 3: รายการละเอียดทั้งหมด ───────────────────────────
  const detailCols = data.columns || EXECUTIVE_COLUMNS;
  const s3 = [
    [`${REPORT_NAME} — รายการละเอียดทั้งหมด (${(data.rows || []).length} รายการ)`],
    ...(isoLine ? [[isoLine]] : []),
    [],
    detailCols.map(c => c.label),
  ];
  for (const r of (data.rows || [])) {
    s3.push(detailCols.map(c => {
      const v = r[c.key];
      if (v === null || v === undefined) return '';
      if (c.type === 'datetime' && v) return formatThaiBeDate(v, true) || String(v);
      return String(v);
    }));
  }
  const ws3 = XLSX.utils.aoa_to_sheet(s3);
  ws3['!cols'] = [
    { wch: 18 }, { wch: 13 }, { wch: 38 }, { wch: 14 }, { wch: 28 }, { wch: 22 },
    { wch: 20 }, { wch: 46 }, { wch: 10 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 40 },
  ];
  setLandscapePageSetup(ws3);
  XLSX.utils.book_append_sheet(wb, ws3, 'รายการละเอียดทั้งหมด');

  // ── Sheet 4: จัดอันดับพนักงานขาย (<= 31 chars for Excel/SheetJS) ───────────────
  const leaderboard = data.salesComplianceLeaderboard || summary.salesComplianceLeaderboard || [];
  const s4 = [
    [`${REPORT_NAME} — จัดอันดับวินัยพนักงานขาย (Compliance)`],
    ...(isoLine ? [[isoLine]] : []),
    [],
    [
      'พนักงานขาย', 'บิลทั้งหมด (103)', 'ผิดกฎรวม', 'อัตราผิดกฎ (%)',
      'ไม่นัดรับ (ผิดกฎ)', 'ไม่นัดรับ (แก้ทันก่อนชั่ง)', 'กระชั้นชิด <15 นาที',
      'เปิดหลังเข้าชั่ง', 'ร่างไม่ยืนยัน', 'ราคาผิดเกณฑ์', 'อื่นๆ', 'ภาค/สายงาน', 'รหัสพนักงาน',
    ],
  ];
  const lbStartIdx = s4.length;
  let totBookings = 0, totViolations = 0, totMpV = 0, totMpFix = 0, totShort = 0, totAfter = 0, totBypass = 0, totPrice = 0, totOther = 0;
  for (const row of leaderboard) {
    const bk = Number(row.totalBookings || 0);
    const vl = Number(row.totalViolations || 0);
    totBookings += bk;
    totViolations += vl;
    totMpV += Number(row.missingPickupViolationCount || 0);
    totMpFix += Number(row.missingPickupFixedInTimeCount || 0);
    totShort += Number(row.shortLeadTimeCount || 0);
    totAfter += Number(row.afterArrivalCount || 0);
    totBypass += Number(row.draftBypassCount || 0);
    totPrice += Number(row.priceViolationCount || 0);
    totOther += Number(row.otherViolationCount || 0);
    s4.push([
      row.salesName, bk, vl, bk > 0 ? vl / bk : 0,
      Number(row.missingPickupViolationCount || 0),
      Number(row.missingPickupFixedInTimeCount || 0),
      Number(row.shortLeadTimeCount || 0),
      Number(row.afterArrivalCount || 0),
      Number(row.draftBypassCount || 0),
      Number(row.priceViolationCount || 0),
      Number(row.otherViolationCount || 0),
      row.regionName || '',
      row.empCode || '',
    ]);
  }
  const lbEndIdx = s4.length - 1;
  const lbTotalIdx = s4.length;
  if (leaderboard.length > 0) {
    s4.push([
      'รวมทั้งสิ้น', totBookings, totViolations, totBookings > 0 ? totViolations / totBookings : 0,
      totMpV, totMpFix, totShort, totAfter, totBypass, totPrice, totOther, '', '',
    ]);
  }
  const ws4 = XLSX.utils.aoa_to_sheet(s4);
  if (leaderboard.length > 0) {
    const r1 = lbStartIdx + 1;
    const r2 = lbEndIdx + 1;
    const tr = lbTotalIdx + 1;
    for (let i = 0; i < leaderboard.length; i++) {
      const r = lbStartIdx + i;
      const excelRow = r + 1;
      const bk = Number(leaderboard[i].totalBookings || 0);
      const vl = Number(leaderboard[i].totalViolations || 0);
      setFormula(ws4, r, 3, `IF(B${excelRow}>0,C${excelRow}/B${excelRow},0)`, bk > 0 ? vl / bk : 0, '0.0%');
    }
    for (const c of [1, 2, 4, 5, 6, 7, 8, 9, 10]) {
      const col = XLSX.utils.encode_col(c);
      setFormula(ws4, lbTotalIdx, c, `SUM(${col}${r1}:${col}${r2})`, Number(s4[lbTotalIdx][c] || 0), '#,##0');
    }
    setFormula(ws4, lbTotalIdx, 3, `IF(B${tr}>0,C${tr}/B${tr},0)`, totBookings > 0 ? totViolations / totBookings : 0, '0.0%');
  }
  ws4['!cols'] = [
    { wch: 28 }, { wch: 15 }, { wch: 12 }, { wch: 14 },
    { wch: 16 }, { wch: 20 }, { wch: 16 },
    { wch: 15 }, { wch: 14 }, { wch: 13 }, { wch: 10 }, { wch: 22 }, { wch: 14 },
  ];
  setLandscapePageSetup(ws4);
  XLSX.utils.book_append_sheet(wb, ws4, 'จัดอันดับพนักงานขาย');

  return wb;
}

module.exports = {
  REPORT_TYPE,
  REPORT_NAME,
  DEFAULT_DAYS,
  EXECUTIVE_COLUMNS,
  GROUP_BY_LABELS,
  SEVERITY_LABELS,
  AUDIT_CATEGORY_LABELS,
  classifyAuditCategory,
  isNoiseCategory,
  run: runIncidentExecutiveReport,
  runIncidentExecutiveReport,
  buildIncidentExecutiveWorkbook,
};
