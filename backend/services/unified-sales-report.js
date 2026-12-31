'use strict';

/**
 * unified-sales-report.js — รายงานสรุปยอดขายและเทียบเป้าหมายตามผังองค์กร (Unified Sales Performance & Target)
 *
 * Combines:
 *  - Posted Net Sales from dbo.SOInvHD + dbo.SOInvDT (DocuType 107, 108, 109, 110; DocuStatus <> 'C'; Revflag <> 'Y')
 *    matching invoice-register-report.js sign / ton / excl-VAT amount rules 100%.
 *  - SO Bookings from dbo.SOHD + dbo.SODT (DocuType 103; DocuStatus <> 'C').
 *  - WinSpeed Sales Targets from dbo.EMSalePeriod + dbo.EMSaleTarget with Exact Full-Period vs Pro-rata overlapping-day support.
 *  - Dynamic Org-Chart grouping and visibility scoping driven strictly by wf.OrgPosition + wf.AppUser.
 *
 * Strictly READ-ONLY on dbo.* and wf.*; SQL Server 2008 R2 compatibility level 80 safe;
 * sequential awaits only (never Promise.all on queryFn).
 */

const db = require('../db');
const {
  getBangkokDateString,
  addBangkokCalendarDays,
  isValidDateString,
} = require('./so-pickup-policy');
const { formatThaiBeDate } = require('./thai-format');
const { businessIds } = require('./business-identity');

const REPORT_TYPE = 'sales-performance';
const REPORT_NAME = 'รายงานสรุปยอดขายและเทียบเป้าหมายตามผังองค์กร (Sales Performance & Target)';
const DEFAULT_DAYS = 30;
const SALES_ROOT_POSITION = 'AMD-MKT';
const COUNTER_HEAD_POSITION = 'COUNTER-HEAD';
const SALES_ORG_UNIT = 'ขาย-การตลาด';
const UNASSIGNED_SALES_NOTE = 'รายการคีย์ตรงใน WinSpeed โดยไม่ระบุพนักงานขาย (เช่น ค่าผ่านท่า / รายได้อื่น / ซากปุ๋ย)';

const UNIFIED_SALES_COLUMNS = Object.freeze([
  { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
  { key: 'PositionName', label: 'ตำแหน่ง', type: 'text' },
  { key: 'InvoiceCount', label: 'บิลขาย', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
  { key: 'ActualTon', label: 'ขายจริง (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
  { key: 'ActualBag', label: 'กระสอบ', type: 'integer', unit: 'กระสอบ', aggregation: 'sum' },
  { key: 'ActualAmt', label: 'ยอดขายสุทธิ (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
  { key: 'SoCount', label: 'จำนวน SO', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
  { key: 'SoTon', label: 'ยอดจอง SO (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
  { key: 'SoAmt', label: 'มูลค่า SO (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
  { key: 'TargetAmt', label: 'เป้ายอดขาย (บาท)', type: 'money', precision: 2, unit: 'บาท' },
  { key: 'AchievedPct', label: 'บรรลุเป้า (%)', type: 'percent', precision: 2, unit: '%' },
  { key: 'TargetState', label: 'สถานะเป้า', type: 'text' },
]);

const UNIFIED_SALES_COLUMN_LABELS = Object.freeze(
  Object.fromEntries(UNIFIED_SALES_COLUMNS.map((c) => [c.key, c.label]))
);

const GROUP_PRIORITY = Object.freeze({
  'SMGR-NCES': 1,
  'SMGR-ISAN': 2,
  'DIR-SALE-GOV': 3,
  COUNTER: 90,
  UNASSIGNED: 99,
});

function fail(message, status = 400, code = 'REPORT_FILTER_INVALID') {
  return Object.assign(new Error(message), { status, code });
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function round2(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function round4(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10000) / 10000;
}

function toBags(tons) {
  const num = Number(tons || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 20);
}

function calcAchievedPct(actualAmt, targetAmt) {
  if (targetAmt == null || !Number.isFinite(Number(targetAmt)) || Number(targetAmt) <= 0) {
    return null;
  }
  const actual = Number(actualAmt || 0);
  if (!Number.isFinite(actual)) return null;
  return Math.round((actual / Number(targetAmt)) * 10000) / 100;
}

function normalizeEmpId(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const num = Number(s);
    if (Number.isSafeInteger(num)) return String(num);
  }
  return s;
}

function toNumericEmpIdOrRaw(empKey) {
  if (!empKey || empKey === 'UNASSIGNED') return null;
  if (/^\d+$/.test(empKey)) {
    const n = Number(empKey);
    if (Number.isSafeInteger(n)) return n;
  }
  return empKey;
}

function utcDayMs(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function inclusiveDays(startYmd, endYmd) {
  if (!isValidDateString(startYmd) || !isValidDateString(endYmd)) return 0;
  if (endYmd < startYmd) return 0;
  return Math.floor((utcDayMs(endYmd) - utcDayMs(startYmd)) / 86400000) + 1;
}

function validateDay(value, fallback) {
  const raw = cleanText(value) || fallback;
  if (!isValidDateString(raw)) {
    throw fail('วันที่ไม่ถูกต้อง');
  }
  return raw;
}

function parseDateRange(params = {}, now = new Date()) {
  const today = getBangkokDateString(now);
  const rawTo = cleanText(params.to);
  const rawFrom = cleanText(params.from);

  const to = validateDay(rawTo, today);
  const defaultFrom = addBangkokCalendarDays(rawTo ? to : today, -(DEFAULT_DAYS - 1));
  const from = validateDay(rawFrom, defaultFrom);

  if (from > to) {
    throw fail('วันเริ่มต้องไม่เกินวันสิ้นสุด');
  }

  return { from, to };
}

function parseFilters(params = {}, now = new Date()) {
  const { from, to } = parseDateRange(params, now);
  const textLimit = (key) => {
    const s = cleanText(params[key]);
    if (s.length > 100) throw fail('ตัวกรองยาวเกินกำหนด');
    return s;
  };
  return {
    from,
    to,
    orgGroup: textLimit('orgGroup'),
    empCode: textLimit('empCode'),
    salesEmpId: textLimit('salesEmpId'),
    customerSearch: textLimit('customerSearch'),
  };
}

function groupSortRank(groupKey) {
  if (Object.prototype.hasOwnProperty.call(GROUP_PRIORITY, groupKey)) {
    return GROUP_PRIORITY[groupKey];
  }
  return 10;
}

function compareGroups(a, b) {
  const keyA = a.groupKey ?? a.code ?? '';
  const keyB = b.groupKey ?? b.code ?? '';
  const rankA = groupSortRank(keyA);
  const rankB = groupSortRank(keyB);
  if (rankA !== rankB) return rankA - rankB;
  return keyA.localeCompare(keyB);
}

/**
 * Builds a cycle-safe, dynamic Organization Chart index from wf.OrgPosition & wf.AppUser.
 */
function buildOrgHierarchyIndex(positions = [], users = []) {
  const posByCode = new Map();
  const childrenByParent = new Map();

  for (const raw of Array.isArray(positions) ? positions : []) {
    if (!raw) continue;
    const isActive = raw.IsActive === undefined || raw.IsActive === null
      ? true
      : Boolean(raw.IsActive && raw.IsActive !== 0);
    if (!isActive) continue;

    const code = cleanText(raw.PositionCode);
    if (!code) continue;

    const reportsTo = cleanText(raw.ReportsTo) || null;
    const tierNum = Number(raw.Tier);
    const pos = {
      PositionCode: code,
      PositionName: cleanText(raw.PositionName) || code,
      ReportsTo: reportsTo,
      OrgUnit: cleanText(raw.OrgUnit),
      Tier: Number.isFinite(tierNum) ? tierNum : 99,
      DefaultRole: cleanText(raw.DefaultRole).toUpperCase() || null,
      IsActive: true,
    };
    posByCode.set(code, pos);
  }

  for (const pos of posByCode.values()) {
    if (pos.ReportsTo && pos.ReportsTo !== pos.PositionCode && posByCode.has(pos.ReportsTo)) {
      if (!childrenByParent.has(pos.ReportsTo)) {
        childrenByParent.set(pos.ReportsTo, []);
      }
      childrenByParent.get(pos.ReportsTo).push(pos);
    }
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => (a.Tier - b.Tier) || a.PositionCode.localeCompare(b.PositionCode));
  }

  const userById = new Map();
  const userByEmpId = new Map();
  const usersByPosition = new Map();
  const allUsers = [];

  for (const raw of Array.isArray(users) ? users : []) {
    if (!raw) continue;
    const id = Number(raw.Id ?? raw.id);
    const isActive = raw.IsActive === undefined || raw.IsActive === null
      ? true
      : Boolean(raw.IsActive && raw.IsActive !== 0);
    const empIdNorm = normalizeEmpId(raw.EmpId ?? raw.empId);
    const posCode = cleanText(raw.PositionCode ?? raw.positionCode) || null;
    const role = cleanText(raw.Role ?? raw.role).toUpperCase() || null;
    const displayName = cleanText(raw.DisplayName ?? raw.displayName) || cleanText(raw.Username ?? raw.username);

    const user = {
      Id: Number.isFinite(id) && id > 0 ? id : null,
      Username: cleanText(raw.Username ?? raw.username),
      DisplayName: displayName,
      EmpId: empIdNorm,
      EmpCode: cleanText(raw.EmpCode ?? raw.empCode),
      PositionCode: posCode,
      Role: role,
      IsActive: isActive,
    };
    allUsers.push(user);

    if (user.Id != null) {
      userById.set(user.Id, user);
    }
    if (empIdNorm) {
      const prev = userByEmpId.get(empIdNorm);
      if (!prev || (!prev.IsActive && user.IsActive)) {
        userByEmpId.set(empIdNorm, user);
      }
    }
    if (posCode && user.IsActive) {
      if (!usersByPosition.has(posCode)) usersByPosition.set(posCode, []);
      usersByPosition.get(posCode).push(user);
    }
  }

  function ancestorsOf(positionCode) {
    const start = cleanText(positionCode);
    if (!start || !posByCode.has(start)) return [];
    const chain = [];
    const visited = new Set();
    let cur = start;
    while (cur && posByCode.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      const node = posByCode.get(cur);
      chain.push(node);
      cur = node.ReportsTo;
    }
    return chain;
  }

  function descendantsOf(positionCode) {
    const start = cleanText(positionCode);
    if (!start || !posByCode.has(start)) return [];
    const result = [];
    const visited = new Set([start]);
    const queue = [...(childrenByParent.get(start) || [])];
    while (queue.length > 0) {
      const node = queue.shift();
      if (!node || visited.has(node.PositionCode)) continue;
      visited.add(node.PositionCode);
      result.push(node.PositionCode);
      for (const child of childrenByParent.get(node.PositionCode) || []) {
        if (!visited.has(child.PositionCode)) queue.push(child);
      }
    }
    return result;
  }

  function isAncestorOf(candidateAncestorCode, targetCode) {
    const cand = cleanText(candidateAncestorCode);
    const target = cleanText(targetCode);
    if (!cand || !target) return false;
    const chain = ancestorsOf(target);
    return chain.some((n) => n.PositionCode === cand);
  }

  const counterHeadPos = posByCode.get(COUNTER_HEAD_POSITION) || null;
  const UNASSIGNED_GROUP = Object.freeze({
    groupKey: 'UNASSIGNED',
    groupName: 'อื่นๆ / นอกผังองค์กร',
    headPositionCode: null,
    tier: 99,
  });
  const COUNTER_GROUP = Object.freeze({
    groupKey: 'COUNTER',
    groupName: 'เคาน์เตอร์เซลล์ (Counter Sales)',
    headPositionCode: COUNTER_HEAD_POSITION,
    tier: counterHeadPos ? counterHeadPos.Tier : 4,
  });

  function resolveOrgGroup(positionCode) {
    const code = cleanText(positionCode);
    if (!code || !posByCode.has(code)) {
      return { ...UNASSIGNED_GROUP };
    }
    const pos = posByCode.get(code);
    if (code === SALES_ROOT_POSITION || pos.Tier <= 2) {
      return { ...UNASSIGNED_GROUP };
    }

    const chain = ancestorsOf(code);
    // 1. COUNTER-HEAD and any descendants belong to COUNTER group
    if (chain.some((n) => n.PositionCode === COUNTER_HEAD_POSITION)) {
      return { ...COUNTER_GROUP };
    }

    // 2. Find direct child under AMD-MKT (branch head)
    const amdIdx = chain.findIndex((n) => n.PositionCode === SALES_ROOT_POSITION);
    if (amdIdx > 0) {
      const head = chain[amdIdx - 1];
      const hasKids = (childrenByParent.get(head.PositionCode) || []).length > 0;
      if (head.Tier === 3 || hasKids) {
        return {
          groupKey: head.PositionCode,
          groupName: head.PositionName,
          headPositionCode: head.PositionCode,
          tier: head.Tier,
        };
      }
    }

    // 3. Fallback: everything else (Tier <= 2, non-sales dept, leaf directly under AMD-MKT)
    return { ...UNASSIGNED_GROUP };
  }

  function listCanonicalOrgGroups() {
    const map = new Map();
    const amdChildren = childrenByParent.get(SALES_ROOT_POSITION) || [];
    for (const child of amdChildren) {
      const g = resolveOrgGroup(child.PositionCode);
      if (g.groupKey !== 'UNASSIGNED' && !map.has(g.groupKey)) {
        map.set(g.groupKey, g);
      }
    }
    if (counterHeadPos && !map.has('COUNTER')) {
      map.set('COUNTER', { ...COUNTER_GROUP });
    }
    return [...map.values()].sort(compareGroups);
  }

  return {
    posByCode,
    childrenByParent,
    userById,
    userByEmpId,
    usersByPosition,
    allUsers,
    ancestorsOf,
    descendantsOf,
    isAncestorOf,
    resolveOrgGroup,
    listCanonicalOrgGroups,
    UNASSIGNED_GROUP,
    COUNTER_GROUP,
  };
}

/**
 * Resolves the viewer's dynamic visibility scope based on role, wf.OrgPosition hierarchy,
 * and optional X-Org-Branch narrowed scopes.
 */
function resolveViewerSalesScope(viewer, orgIndex, options = {}) {
  const scopesList = Array.isArray(options.scopes)
    ? options.scopes.filter(Boolean)
    : (options.scopes ? [options.scopes] : []);

  const roles = new Set();
  if (viewer) {
    if (Array.isArray(viewer.roles)) {
      for (const r of viewer.roles) {
        const norm = cleanText(r).toUpperCase();
        if (norm) roles.add(norm);
      }
    }
    const singleRole = cleanText(viewer.role ?? viewer.Role).toUpperCase();
    if (singleRole) roles.add(singleRole);
  }

  let effectiveViewerId = null;
  if (viewer) {
    try {
      effectiveViewerId = businessIds(viewer).effective;
    } catch (err) {
      if (err?.code === 'IDENTITY_BINDING_INVALID') throw err;
      effectiveViewerId = null;
    }
  }
  const viewerIdNum = Number(effectiveViewerId ?? viewer?.id ?? viewer?.userId ?? viewer?.Id);
  const dbUser = Number.isFinite(viewerIdNum) && viewerIdNum > 0
    ? orgIndex.userById.get(viewerIdNum) || null
    : null;

  if (dbUser?.Role) roles.add(dbUser.Role);

  const viewerPositionCode =
    cleanText(viewer?.positionCode ?? viewer?.PositionCode) ||
    dbUser?.PositionCode ||
    null;
  const viewerPos = viewerPositionCode ? orgIndex.posByCode.get(viewerPositionCode) || null : null;
  const viewerPositionName = viewerPos?.PositionName || viewerPositionCode || null;
  const viewerEmpId = normalizeEmpId(viewer?.empId ?? viewer?.EmpId ?? dbUser?.EmpId);

  const descendants = viewerPositionCode ? orgIndex.descendantsOf(viewerPositionCode) : [];
  const isLeafSalesRep = Boolean(
    viewerPos &&
    viewerPos.OrgUnit === SALES_ORG_UNIT &&
    descendants.length === 0
  ) || (!viewerPos && roles.has('SALES'));

  const isExecutiveOrGlobalRole =
    roles.has('ADMIN') || roles.has('C_LEVEL') || roles.has('ACCOUNTING');

  const isAmdOrAbove = Boolean(
    viewerPositionCode && (
      viewerPositionCode === SALES_ROOT_POSITION ||
      (viewerPos && viewerPos.Tier <= 2) ||
      orgIndex.isAncestorOf(viewerPositionCode, SALES_ROOT_POSITION)
    )
  );

  const isNonSalesDeptGranted = Boolean(
    viewerPos &&
    viewerPos.OrgUnit &&
    viewerPos.OrgUnit !== SALES_ORG_UNIT &&
    !isLeafSalesRep &&
    !roles.has('SALES')
  );

  const isSystemNoViewer = !viewer && (scopesList.length === 0 || scopesList.every((s) => s.all === true));

  let seesAll = Boolean(
    isSystemNoViewer ||
    isExecutiveOrGlobalRole ||
    isAmdOrAbove ||
    isNonSalesDeptGranted
  );

  let allowedPositionCodes = null;
  let allowedEmpIds = null;
  let scopeLabel = 'ทั้งหมด (ตั้งแต่ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาดขึ้นไป)';

  if (!seesAll) {
    if (viewerPositionCode && descendants.length > 0) {
      allowedPositionCodes = [viewerPositionCode, ...descendants];
      const posSet = new Set(allowedPositionCodes);
      const empSet = new Set();
      for (const u of orgIndex.allUsers) {
        if (u.PositionCode && posSet.has(u.PositionCode) && u.EmpId) {
          empSet.add(u.EmpId);
        }
      }
      if (viewerEmpId) empSet.add(viewerEmpId);
      allowedEmpIds = [...empSet];
      scopeLabel = `สายงาน: ${viewerPositionName || viewerPositionCode}`;
    } else {
      allowedPositionCodes = viewerPositionCode ? [viewerPositionCode] : [];
      allowedEmpIds = viewerEmpId ? [viewerEmpId] : [];
      scopeLabel = viewerPositionName
        ? `เฉพาะยอดขายของตนเอง (${viewerPositionName})`
        : 'เฉพาะยอดขายของตนเอง';
    }
  }

  // Intersect with global X-Org-Branch narrowed scopes (if provided and !scope.all).
  // When viewer already has seesAll === true, skip plain basis='ORG' entries so global
  // roles/positions (e.g. AMD-MKT, EXEC-SALE, EXEC, EXEC-FIN-HR, MGR-FIN) retain seesAll
  // when no explicit X-Org-Branch was chosen, while still intersecting BRANCH, ERROR, etc.
  let isBranchNarrowed = false;
  const rawNarrowedScopes = scopesList.filter((s) => s && s.all !== true);
  const effectiveNarrowedScopes = seesAll
    ? rawNarrowedScopes.filter((s) => String(s.basis || '').trim().toUpperCase() !== 'ORG')
    : rawNarrowedScopes;
  if (effectiveNarrowedScopes.length > 0) {
    isBranchNarrowed = true;
    for (const sc of effectiveNarrowedScopes) {
      const scEmpSet = new Set();
      for (const rawEmp of Array.isArray(sc.empIds) ? sc.empIds : []) {
        const norm = normalizeEmpId(rawEmp);
        if (norm) scEmpSet.add(norm);
      }
      for (const rawUid of Array.isArray(sc.userIds) ? sc.userIds : []) {
        const u = orgIndex.userById.get(Number(rawUid));
        if (u?.EmpId) scEmpSet.add(u.EmpId);
      }
      if (seesAll) {
        seesAll = false;
        allowedEmpIds = [...scEmpSet];
      } else {
        allowedEmpIds = (allowedEmpIds || []).filter((id) => scEmpSet.has(id));
      }
    }
    // Derive narrowed allowed positions from surviving EmpIDs
    const narrowedPosSet = new Set();
    for (const empId of allowedEmpIds || []) {
      const u = orgIndex.userByEmpId.get(empId);
      if (u?.PositionCode) narrowedPosSet.add(u.PositionCode);
    }
    allowedPositionCodes = [...narrowedPosSet];
    if (effectiveNarrowedScopes.some((s) => s.basis === 'BRANCH')) {
      scopeLabel = 'ขอบเขตสายงานที่เลือก (Org Branch)';
    }
  }

  let allowedGroupKeys = null;
  if (!seesAll) {
    const groupSet = new Set();
    for (const code of allowedPositionCodes || []) {
      groupSet.add(orgIndex.resolveOrgGroup(code).groupKey);
    }
    for (const empId of allowedEmpIds || []) {
      const u = orgIndex.userByEmpId.get(empId);
      if (u?.PositionCode) {
        groupSet.add(orgIndex.resolveOrgGroup(u.PositionCode).groupKey);
      }
    }
    allowedGroupKeys = [...groupSet];
  }

  const isSelfOnly = Boolean(
    !seesAll &&
    viewerEmpId &&
    Array.isArray(allowedEmpIds) &&
    allowedEmpIds.length === 1 &&
    allowedEmpIds[0] === viewerEmpId &&
    (!viewerPositionCode || descendants.length === 0)
  );

  return {
    seesAll,
    isSelfOnly,
    viewerEmpId,
    allowedPositionCodes,
    allowedEmpIds,
    allowedEmpSet: allowedEmpIds ? new Set(allowedEmpIds) : null,
    allowedGroupKeys,
    scopeLabel,
    viewerPositionCode,
    viewerPositionName,
    isBranchNarrowed,
  };
}

/**
 * Computes exact full-period vs pro-rata overlapping-day sales targets from WinSpeed periods & targets.
 */
function computeTargetForRange(periods = [], targets = [], from, to) {
  const totalDays = inclusiveDays(from, to);
  if (totalDays <= 0) {
    return {
      summary: {
        mode: 'NO_TARGET',
        label: 'ยังไม่กำหนดงวดเป้า',
        coveredDays: 0,
        totalDays: 0,
        periodCount: 0,
      },
      byEmp: new Map(),
      periodDetails: [],
    };
  }

  const overlapping = [];
  for (const p of Array.isArray(periods) ? periods : []) {
    if (!p) continue;
    const begin = cleanText(p.BeginDate).slice(0, 10);
    const end = cleanText(p.EndDate).slice(0, 10);
    if (!isValidDateString(begin) || !isValidDateString(end) || begin > end) continue;
    if (end < from || begin > to) continue;

    const periodDays = inclusiveDays(begin, end);
    const overlapStart = begin > from ? begin : from;
    const overlapEnd = end < to ? end : to;
    const overlapDays = inclusiveDays(overlapStart, overlapEnd);
    if (periodDays <= 0 || overlapDays <= 0) continue;

    overlapping.push({
      PeriodID: p.PeriodID,
      BeginDate: begin,
      EndDate: end,
      periodDays,
      overlapStart,
      overlapEnd,
      overlapDays,
      ratio: overlapDays / periodDays,
    });
  }

  overlapping.sort((a, b) => a.BeginDate.localeCompare(b.BeginDate) || Number(a.PeriodID) - Number(b.PeriodID));

  if (overlapping.length === 0) {
    return {
      summary: {
        mode: 'NO_TARGET',
        label: 'ยังไม่กำหนดงวดเป้า',
        coveredDays: 0,
        totalDays,
        periodCount: 0,
      },
      byEmp: new Map(),
      periodDetails: [],
    };
  }

  // Merge clipped overlap intervals to compute exact unique covered calendar days
  const intervals = overlapping
    .map((p) => [p.overlapStart, p.overlapEnd])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

  const merged = [];
  let hasPeriodOverlap = false;
  for (const [start, end] of intervals) {
    if (merged.length === 0) {
      merged.push([start, end]);
    } else {
      const prev = merged[merged.length - 1];
      const nextDayAfterPrev = addBangkokCalendarDays(prev[1], 1);
      if (start <= prev[1]) {
        hasPeriodOverlap = true;
        if (end > prev[1]) prev[1] = end;
      } else if (start === nextDayAfterPrev) {
        prev[1] = end;
      } else {
        merged.push([start, end]);
      }
    }
  }

  const coveredDays = merged.reduce((sum, [s, e]) => sum + inclusiveDays(s, e), 0);
  const periodMap = new Map(overlapping.map((p) => [String(p.PeriodID), p]));

  const byEmp = new Map();
  let validTargetCount = 0;

  for (const t of Array.isArray(targets) ? targets : []) {
    if (!t) continue;
    const period = periodMap.get(String(t.PeriodID));
    if (!period) continue;
    const rawAmt = Number(t.TargetAmt ?? t.PeriodTarget);
    if (!Number.isFinite(rawAmt) || rawAmt < 0) continue;

    const empKey = normalizeEmpId(t.EmpID);
    if (!empKey) continue;

    const proratedAmt = rawAmt * period.ratio;
    validTargetCount += 1;

    if (!byEmp.has(empKey)) {
      byEmp.set(empKey, {
        empKey,
        EmpID: t.EmpID,
        EmpCode: cleanText(t.EmpCode),
        EmpName: cleanText(t.EmpName ?? t.SalesName),
        proratedAmt: 0,
        rawPeriodAmt: 0,
        matchedPeriods: 0,
      });
    }
    const entry = byEmp.get(empKey);
    entry.proratedAmt += proratedAmt;
    entry.rawPeriodAmt += rawAmt;
    entry.matchedPeriods += 1;
    if (!entry.EmpCode && t.EmpCode) entry.EmpCode = cleanText(t.EmpCode);
    if (!entry.EmpName && (t.EmpName || t.SalesName)) entry.EmpName = cleanText(t.EmpName ?? t.SalesName);
  }

  for (const entry of byEmp.values()) {
    entry.proratedAmt = round2(entry.proratedAmt);
    entry.rawPeriodAmt = round2(entry.rawPeriodAmt);
  }

  if (validTargetCount === 0) {
    return {
      summary: {
        mode: 'NO_TARGET',
        label: 'ยังไม่กำหนดงวดเป้า',
        coveredDays: 0,
        totalDays,
        periodCount: 0,
      },
      byEmp: new Map(),
      periodDetails: overlapping,
    };
  }

  const allExact =
    !hasPeriodOverlap &&
    coveredDays === totalDays &&
    overlapping.every((p) => p.overlapDays === p.periodDays);

  const mode = allExact ? 'EXACT_PERIOD' : 'PRORATED';
  const label = allExact
    ? 'เป้างวดเต็ม'
    : `เป้าเฉลี่ยตามวัน (Pro-rata ${coveredDays}/${totalDays} วัน)`;

  return {
    summary: {
      mode,
      label,
      coveredDays,
      totalDays,
      periodCount: overlapping.length,
    },
    byEmp,
    periodDetails: overlapping,
  };
}

function emptyTotals() {
  return {
    InvoiceCount: 0,
    ActualTon: 0,
    ActualBag: 0,
    ActualAmt: 0,
    SoCount: 0,
    SoTon: 0,
    SoBag: 0,
    SoAmt: 0,
    TargetAmt: null,
    AchievedPct: null,
  };
}

function computeTotalsFromItems(items) {
  let InvoiceCount = 0;
  let ActualTon = 0;
  let ActualAmt = 0;
  let SoCount = 0;
  let SoTon = 0;
  let SoAmt = 0;
  let targetSum = 0;
  let hasTarget = false;

  for (const it of items) {
    InvoiceCount += Number(it.InvoiceCount || 0);
    ActualTon += Number(it.ActualTon || 0);
    ActualAmt += Number(it.ActualAmt || 0);
    SoCount += Number(it.SoCount || 0);
    SoTon += Number(it.SoTon || 0);
    SoAmt += Number(it.SoAmt || 0);
    if (it.TargetAmt != null && Number.isFinite(Number(it.TargetAmt))) {
      targetSum += Number(it.TargetAmt);
      hasTarget = true;
    }
  }

  const cleanActualTon = round4(ActualTon);
  const cleanActualAmt = round2(ActualAmt);
  const cleanSoTon = round4(SoTon);
  const cleanSoAmt = round2(SoAmt);
  const cleanTargetAmt = hasTarget ? round2(targetSum) : null;

  return {
    InvoiceCount,
    ActualTon: cleanActualTon,
    ActualBag: toBags(cleanActualTon),
    ActualAmt: cleanActualAmt,
    SoCount,
    SoTon: cleanSoTon,
    SoBag: toBags(cleanSoTon),
    SoAmt: cleanSoAmt,
    TargetAmt: cleanTargetAmt,
    AchievedPct: calcAchievedPct(cleanActualAmt, cleanTargetAmt),
  };
}

/**
 * Pure deterministic report assembly: applies viewer scope, builds filter options,
 * applies in-report filters, aggregates customer & salesperson summaries, groups by Org Chart,
 * and returns the exact Unified Sales Report contract.
 */
function assembleUnifiedSalesReport({
  from,
  to,
  effectiveFrom = from,
  globalStartDate = null,
  orgIndex,
  viewerScope,
  invoiceRows = [],
  soRows = [],
  targetResult = null,
  filters = {},
  skipSelfZeroRow = false,
}) {
  const safeTarget = targetResult || {
    summary: {
      mode: 'NO_TARGET',
      label: 'ยังไม่กำหนดงวดเป้า',
      coveredDays: 0,
      totalDays: inclusiveDays(effectiveFrom, to),
      periodCount: 0,
    },
    byEmp: new Map(),
  };

  const isEmpAllowed = (empKey) => {
    if (viewerScope.seesAll === true) return true;
    if (!empKey || empKey === 'UNASSIGNED') return false;
    return Boolean(viewerScope.allowedEmpSet && viewerScope.allowedEmpSet.has(empKey));
  };

  const empInfoCache = new Map();
  const resolveEmpMeta = (empKey, rawEmpCode = '', rawEmpName = '') => {
    const existing = empInfoCache.get(empKey);
    if (existing) {
      if (!existing.empCode && rawEmpCode) existing.empCode = cleanText(rawEmpCode);
      if ((!existing.salesName || existing.salesName.startsWith('พนักงานรหัส ')) && rawEmpName) {
        const appUser = empKey !== 'UNASSIGNED' ? orgIndex.userByEmpId.get(empKey) : null;
        existing.salesName = cleanText(appUser?.DisplayName) || cleanText(rawEmpName) || existing.salesName;
      }
      return existing;
    }

    const appUser = empKey !== 'UNASSIGNED' ? orgIndex.userByEmpId.get(empKey) : null;
    const positionCode = appUser?.PositionCode || null;
    const pos = positionCode ? orgIndex.posByCode.get(positionCode) || null : null;
    const group = orgIndex.resolveOrgGroup(positionCode);
    const empCode = cleanText(rawEmpCode) || cleanText(appUser?.EmpCode) || (empKey === 'UNASSIGNED' ? '' : empKey);
    const salesName =
      cleanText(appUser?.DisplayName) ||
      cleanText(rawEmpName) ||
      (empKey === 'UNASSIGNED' ? 'ไม่ระบุพนักงานขาย' : `พนักงานรหัส ${empCode}`);

    const info = {
      empKey,
      empId: toNumericEmpIdOrRaw(empKey),
      empCode,
      salesName,
      positionCode,
      positionName: pos ? pos.PositionName : (positionCode || 'ไม่ระบุตำแหน่ง'),
      group,
    };
    empInfoCache.set(empKey, info);
    return info;
  };

  // 1. Scope raw inputs strictly to viewer's allowed boundary FIRST
  const scopedInvoices = [];
  for (const r of Array.isArray(invoiceRows) ? invoiceRows : []) {
    if (!r) continue;
    const empKey = normalizeEmpId(r.EmpID) || 'UNASSIGNED';
    if (!isEmpAllowed(empKey)) continue;
    resolveEmpMeta(empKey, r.EmpCode, r.EmpName ?? r.SalesName);
    scopedInvoices.push({ ...r, _empKey: empKey });
  }

  const scopedSos = [];
  for (const r of Array.isArray(soRows) ? soRows : []) {
    if (!r) continue;
    const empKey = normalizeEmpId(r.EmpID) || 'UNASSIGNED';
    if (!isEmpAllowed(empKey)) continue;
    resolveEmpMeta(empKey, r.EmpCode, r.EmpName ?? r.SalesName);
    scopedSos.push({ ...r, _empKey: empKey });
  }

  const scopedTargetEntries = [];
  for (const [empKey, t] of safeTarget.byEmp.entries()) {
    if (!isEmpAllowed(empKey)) continue;
    resolveEmpMeta(empKey, t.EmpCode, t.EmpName);
    scopedTargetEntries.push([empKey, t]);
  }

  // 2. Build filterOptions from viewer's ALLOWED scope (before in-report filtering)
  const optionGroupMap = new Map();
  if (viewerScope.seesAll) {
    for (const g of orgIndex.listCanonicalOrgGroups()) {
      optionGroupMap.set(g.groupKey, { code: g.groupKey, name: g.groupName, tier: g.tier });
    }
  } else {
    for (const code of viewerScope.allowedPositionCodes || []) {
      const g = orgIndex.resolveOrgGroup(code);
      if (!optionGroupMap.has(g.groupKey)) {
        optionGroupMap.set(g.groupKey, { code: g.groupKey, name: g.groupName, tier: g.tier });
      }
    }
  }
  for (const info of empInfoCache.values()) {
    if (!optionGroupMap.has(info.group.groupKey)) {
      optionGroupMap.set(info.group.groupKey, {
        code: info.group.groupKey,
        name: info.group.groupName,
        tier: info.group.tier,
      });
    }
  }
  const filterOrgGroups = [...optionGroupMap.values()].sort(compareGroups);

  const optionSalesMap = new Map();
  // Include active sales-org users within viewer's allowed scope
  for (const u of orgIndex.allUsers) {
    if (!u.IsActive || !u.EmpId) continue;
    if (!isEmpAllowed(u.EmpId)) continue;
    const pos = u.PositionCode ? orgIndex.posByCode.get(u.PositionCode) : null;
    const isSalesOrg = pos && pos.OrgUnit === SALES_ORG_UNIT;
    if (!isSalesOrg && !empInfoCache.has(u.EmpId)) continue;
    const info = resolveEmpMeta(u.EmpId, '', u.DisplayName);
    if (!optionSalesMap.has(info.empKey)) {
      optionSalesMap.set(info.empKey, {
        empId: info.empId,
        empCode: info.empCode,
        salesName: info.salesName,
        orgGroupCode: info.group.groupKey,
        positionCode: info.positionCode,
        positionName: info.positionName,
      });
    }
  }
  // Include any scoped salesperson appearing in actuals / SOs / targets
  for (const info of empInfoCache.values()) {
    if (info.empKey === 'UNASSIGNED') continue;
    if (!optionSalesMap.has(info.empKey)) {
      optionSalesMap.set(info.empKey, {
        empId: info.empId,
        empCode: info.empCode,
        salesName: info.salesName,
        orgGroupCode: info.group.groupKey,
        positionCode: info.positionCode,
        positionName: info.positionName,
      });
    }
  }
  const filterSalespeople = [...optionSalesMap.values()].sort((a, b) => {
    const rankDiff = groupSortRank(a.orgGroupCode) - groupSortRank(b.orgGroupCode);
    if (rankDiff !== 0) return rankDiff;
    const grpDiff = a.orgGroupCode.localeCompare(b.orgGroupCode);
    if (grpDiff !== 0) return grpDiff;
    return a.salesName.localeCompare(b.salesName, 'th');
  });

  // 3. Apply in-report filters (orgGroup, empCode / salesEmpId, customerSearch)
  const orgGroupFilter = cleanText(filters.orgGroup);
  const empFilterRaw = cleanText(filters.salesEmpId || filters.empCode);
  const empFilterNorm = normalizeEmpId(empFilterRaw);
  const empFilterLower = empFilterRaw.toLowerCase();
  const custSearchRaw = cleanText(filters.customerSearch);
  const custSearchLower = custSearchRaw.toLowerCase();

  const matchesEmpAndOrgFilter = (info) => {
    if (orgGroupFilter && info.group.groupKey !== orgGroupFilter) return false;
    if (empFilterRaw) {
      const byId = empFilterNorm && info.empKey === empFilterNorm;
      const byCode = info.empCode && info.empCode.toLowerCase() === empFilterLower;
      const byName = info.salesName.toLowerCase().includes(empFilterLower);
      if (!byId && !byCode && !byName) return false;
    }
    return true;
  };

  const matchesCustomerFilter = (r) => {
    if (!custSearchLower) return true;
    const code = cleanText(r.CustCode).toLowerCase();
    const name = cleanText(r.CustName).toLowerCase();
    return code.includes(custSearchLower) || name.includes(custSearchLower);
  };

  // 4. Aggregate per (salesperson, customer)
  const salesMap = new Map();
  const ensureSalesBucket = (empKey) => {
    if (!salesMap.has(empKey)) {
      salesMap.set(empKey, {
        info: resolveEmpMeta(empKey),
        customers: new Map(),
      });
    }
    return salesMap.get(empKey);
  };

  const ensureCustomerBucket = (spBucket, row) => {
    const custIdNum = row.CustID != null && Number.isFinite(Number(row.CustID)) ? Number(row.CustID) : null;
    const custCode = cleanText(row.CustCode);
    const custName = cleanText(row.CustName) || 'ไม่ระบุลูกค้า';
    const custKey = custIdNum != null ? `ID:${custIdNum}` : `TXT:${custCode}:${custName}`;
    if (!spBucket.customers.has(custKey)) {
      spBucket.customers.set(custKey, {
        CustId: custIdNum,
        CustCode: custCode,
        CustName: custName,
        InvoiceCount: 0,
        ActualTon: 0,
        ActualBag: 0,
        ActualAmt: 0,
        SoCount: 0,
        SoTon: 0,
        SoBag: 0,
        SoAmt: 0,
      });
    }
    return spBucket.customers.get(custKey);
  };

  for (const r of scopedInvoices) {
    const info = resolveEmpMeta(r._empKey, r.EmpCode, r.EmpName ?? r.SalesName);
    if (!matchesEmpAndOrgFilter(info)) continue;
    if (!matchesCustomerFilter(r)) continue;
    const spBucket = ensureSalesBucket(r._empKey);
    const cust = ensureCustomerBucket(spBucket, r);
    cust.InvoiceCount += Number(r.InvoiceCount || 0);
    cust.ActualTon += Number(r.ActualTon || 0);
    cust.ActualAmt += Number(r.ActualAmt || 0);
  }

  for (const r of scopedSos) {
    const info = resolveEmpMeta(r._empKey, r.EmpCode, r.EmpName ?? r.SalesName);
    if (!matchesEmpAndOrgFilter(info)) continue;
    if (!matchesCustomerFilter(r)) continue;
    const spBucket = ensureSalesBucket(r._empKey);
    const cust = ensureCustomerBucket(spBucket, r);
    cust.SoCount += Number(r.SoCount || 0);
    cust.SoTon += Number(r.SoTon || 0);
    cust.SoAmt += Number(r.SoAmt || 0);
  }

  // Include target-only salespeople when no customerSearch filter is active
  if (!custSearchLower) {
    for (const [empKey, t] of scopedTargetEntries) {
      const info = resolveEmpMeta(empKey, t.EmpCode, t.EmpName);
      if (!matchesEmpAndOrgFilter(info)) continue;
      ensureSalesBucket(empKey);
    }
  }

  // Zero-activity self-only row: ensure a leaf self-only viewer sees their own 0-metric row
  if (
    !skipSelfZeroRow &&
    viewerScope.isSelfOnly &&
    viewerScope.viewerEmpId &&
    !custSearchLower &&
    isEmpAllowed(viewerScope.viewerEmpId)
  ) {
    const selfInfo = resolveEmpMeta(viewerScope.viewerEmpId);
    if (matchesEmpAndOrgFilter(selfInfo) && !salesMap.has(viewerScope.viewerEmpId)) {
      ensureSalesBucket(viewerScope.viewerEmpId);
    }
  }

  // 5. Finalize per-salesperson summaries & group into Org Teams
  const groupBuckets = new Map();

  for (const [empKey, spBucket] of salesMap.entries()) {
    const info = spBucket.info;
    const customers = [...spBucket.customers.values()].map((c) => {
      const actualTon = round4(c.ActualTon);
      const soTon = round4(c.SoTon);
      return {
        CustId: c.CustId,
        CustCode: c.CustCode,
        CustName: c.CustName,
        InvoiceCount: c.InvoiceCount,
        ActualTon: actualTon,
        ActualBag: toBags(actualTon),
        ActualAmt: round2(c.ActualAmt),
        SoCount: c.SoCount,
        SoTon: soTon,
        SoBag: toBags(soTon),
        SoAmt: round2(c.SoAmt),
      };
    });
    customers.sort(
      (a, b) =>
        (b.ActualAmt - a.ActualAmt) ||
        (b.SoAmt - a.SoAmt) ||
        a.CustName.localeCompare(b.CustName, 'th')
    );

    let InvoiceCount = 0;
    let ActualTon = 0;
    let ActualAmt = 0;
    let SoCount = 0;
    let SoTon = 0;
    let SoAmt = 0;
    for (const c of customers) {
      InvoiceCount += c.InvoiceCount;
      ActualTon += c.ActualTon;
      ActualAmt += c.ActualAmt;
      SoCount += c.SoCount;
      SoTon += c.SoTon;
      SoAmt += c.SoAmt;
    }

    const cleanActualTon = round4(ActualTon);
    const cleanActualAmt = round2(ActualAmt);
    const cleanSoTon = round4(SoTon);
    const cleanSoAmt = round2(SoAmt);

    let TargetAmt = null;
    let AchievedPct = null;
    let TargetState = safeTarget.summary.label;

    if (safeTarget.summary.mode === 'NO_TARGET') {
      TargetAmt = null;
      AchievedPct = null;
      TargetState = 'ยังไม่กำหนดงวดเป้า';
    } else {
      const empTarget = safeTarget.byEmp.get(empKey);
      if (empTarget && Number.isFinite(Number(empTarget.proratedAmt))) {
        TargetAmt = round2(empTarget.proratedAmt);
        AchievedPct = calcAchievedPct(cleanActualAmt, TargetAmt);
        TargetState = safeTarget.summary.label;
      } else {
        TargetAmt = null;
        AchievedPct = null;
        TargetState = 'ยังไม่กำหนดเป้ารายเซลล์';
      }
    }

    const summary = {
      InvoiceCount,
      ActualTon: cleanActualTon,
      ActualBag: toBags(cleanActualTon),
      ActualAmt: cleanActualAmt,
      SoCount,
      SoTon: cleanSoTon,
      SoBag: toBags(cleanSoTon),
      SoAmt: cleanSoAmt,
      TargetAmt,
      AchievedPct,
      TargetState,
    };

    const g = info.group;
    if (!groupBuckets.has(g.groupKey)) {
      groupBuckets.set(g.groupKey, {
        groupKey: g.groupKey,
        groupName: g.groupName,
        headPositionCode: g.headPositionCode,
        tier: g.tier,
        members: [],
      });
    }
    groupBuckets.get(g.groupKey).members.push({ info, summary, customers });
  }

  const sortedGroupBuckets = [...groupBuckets.values()].sort(compareGroups);

  const rows = [];
  const groups = [];
  const salespersonPages = [];

  for (const gb of sortedGroupBuckets) {
    gb.members.sort(
      (a, b) =>
        (b.summary.ActualAmt - a.summary.ActualAmt) ||
        (b.summary.SoAmt - a.summary.SoAmt) ||
        a.info.salesName.localeCompare(b.info.salesName, 'th')
    );

    const groupRows = [];
    for (const m of gb.members) {
      const isUnassigned = m.info.empKey === 'UNASSIGNED';
      const unassignedNote = isUnassigned ? UNASSIGNED_SALES_NOTE : null;
      const row = {
        _groupKey: gb.groupKey,
        OrgGroupName: gb.groupName,
        PositionCode: m.info.positionCode,
        PositionName: m.info.positionName,
        EmpId: m.info.empId,
        EmpCode: m.info.empCode,
        SalesName: m.info.salesName,
        isUnassigned,
        unassignedNote,
        ...m.summary,
      };
      groupRows.push(row);
      rows.push(row);

      salespersonPages.push({
        empId: m.info.empId,
        empCode: m.info.empCode,
        salesName: m.info.salesName,
        orgGroupKey: gb.groupKey,
        orgGroupName: gb.groupName,
        positionCode: m.info.positionCode,
        positionName: m.info.positionName,
        isUnassigned,
        unassignedNote,
        summary: { ...m.summary },
        customers: m.customers,
      });
    }

    groups.push({
      groupKey: gb.groupKey,
      groupName: gb.groupName,
      headPositionCode: gb.headPositionCode,
      tier: gb.tier,
      rowCount: groupRows.length,
      salespersonCount: groupRows.filter((r) => !r.isUnassigned).length,
      hasUnassigned: groupRows.some((r) => r.isUnassigned),
      subtotal: computeTotalsFromItems(groupRows),
    });
  }

  const grandTotal = rows.length > 0 ? computeTotalsFromItems(rows) : emptyTotals();
  const salespersonCount = rows.filter((r) => !r.isUnassigned).length;
  const unassignedRowCount = rows.filter((r) => r.isUnassigned).length;

  const notes = [
    'ยอดขายสุทธิจริงคำนวณจาก 107/108 หักลดหนี้/รับคืน 109 และบวกเพิ่มหนี้ 110 (ไม่รวม VAT) ตรงกับรายงานยอดขายสุทธิ',
    'ยอดจอง SO คำนวณจากใบสั่งจอง 103 ที่ยังไม่ถูกยกเลิก ในช่วงวันที่เดียวกัน',
    `สถานะเป้าหมาย: ${safeTarget.summary.label}`,
  ];
  if (globalStartDate && from < globalStartDate) {
    notes.push(`ระบบจำกัดข้อมูลตั้งแต่ ${formatThaiBeDate(globalStartDate, false) || globalStartDate} เป็นต้นไป`);
  }
  if (custSearchRaw) {
    notes.push(`กำลังกรองเฉพาะลูกค้าที่ตรงกับ "${custSearchRaw}" (ยอดรวมและรายละเอียดถูกคำนวณใหม่ตามลูกค้าที่กรอง)`);
  }
  if (unassignedRowCount > 0) {
    notes.push('หมายเหตุ: แถว "ไม่ระบุพนักงานขาย" คือรายการที่คีย์ตรงใน WinSpeed โดยเว้นช่องพนักงานขายว่าง (เช่น ค่าผ่านท่า / รายได้อื่น / ซากปุ๋ย) และไม่นับรวมในจำนวนพนักงานขาย');
  }

  return {
    type: REPORT_TYPE,
    name: REPORT_NAME,
    title: REPORT_NAME,
    columns: UNIFIED_SALES_COLUMNS,
    columnLabels: UNIFIED_SALES_COLUMN_LABELS,
    rows,
    total: grandTotal,
    meta: {
      from,
      to,
      defaultDays: DEFAULT_DAYS,
      orientation: 'landscape',
      dateBasis: 'DOCUMENT_DATE',
      amountBasis: 'EXCLUDING_VAT',
      customerFilterActive: Boolean(custSearchRaw),
      filters: {
        from,
        to,
        ...(orgGroupFilter ? { orgGroup: orgGroupFilter } : {}),
        ...(empFilterRaw ? { empCode: empFilterRaw } : {}),
        ...(custSearchRaw ? { customerSearch: custSearchRaw } : {}),
      },
      targetSummary: safeTarget.summary,
      scope: {
        seesAll: viewerScope.seesAll,
        isSelfOnly: Boolean(viewerScope.isSelfOnly),
        scopeLabel: viewerScope.scopeLabel,
        viewerPositionCode: viewerScope.viewerPositionCode,
        viewerPositionName: viewerScope.viewerPositionName,
      },
      salespersonCount,
      unassignedRowCount,
      filterOptions: {
        orgGroups: filterOrgGroups,
        salespeople: filterSalespeople,
      },
      groups,
      grandTotal,
      salespersonPages,
      notes,
    },
  };
}

function buildEmpScopeSql(columnExpr, allowedEmpIds, prefix) {
  if (!Array.isArray(allowedEmpIds) || allowedEmpIds.length === 0) {
    return { sqlClause: '', inputs: {} };
  }
  const inputs = {};
  const placeholders = allowedEmpIds.map((empId, idx) => {
    const paramName = `${prefix}E${idx}`;
    inputs[paramName] = { type: db.sql.VarChar(20), value: String(empId) };
    return `@${paramName}`;
  });
  return {
    sqlClause: ` AND CAST(${columnExpr} AS VARCHAR(20)) IN (${placeholders.join(', ')})`,
    inputs,
  };
}

/**
 * Main entry point: runs the Unified Sales Performance & Target report using read-only SQL Server queries.
 * Supports both runUnifiedSalesReport(queryFn, options) and graceful fallback when queryFn is omitted.
 */
async function runUnifiedSalesReport(queryFn, options = {}) {
  let q = queryFn;
  let opts = options || {};

  if (typeof queryFn !== 'function' && queryFn != null && typeof queryFn === 'object') {
    // Graceful support if called as (params, options)
    opts = { ...queryFn, ...(options || {}) };
    q = opts.queryFn || db.wfQuery;
  } else if (typeof q !== 'function') {
    q = opts.queryFn || db.wfQuery;
  }

  const mergedParams = {
    ...(opts.params || {}),
    ...opts,
  };
  const filters = parseFilters(mergedParams, opts.now || new Date());
  const readDataWindow =
    opts.readGlobalDataWindow ||
    require('./global-data-window-store').readGlobalDataWindow;
  const { businessDate } = await readDataWindow();

  // Sequential queries ONLY (never Promise.all on queryFn)
  const posRes = await q(
    `/* UNIFIED_SALES_ORG_POSITIONS */
     SELECT PositionCode, PositionName, ReportsTo, OrgUnit, Tier, DefaultRole, IsActive
     FROM wf.OrgPosition WITH (NOLOCK)
     WHERE IsActive = 1`
  );
  const positions = posRes?.recordset || [];

  const usersRes = await q(
    `/* UNIFIED_SALES_APP_USERS */
     SELECT u.Id, u.Username, u.DisplayName, u.EmpId, RTRIM(ISNULL(e.EmpCode, N'')) AS EmpCode, u.PositionCode, u.Role, u.IsActive
     FROM wf.AppUser u WITH (NOLOCK)
     LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId`
  );
  const users = usersRes?.recordset || [];

  const orgIndex = buildOrgHierarchyIndex(positions, users);
  const viewerScope = resolveViewerSalesScope(opts.user || null, orgIndex, {
    scopes: opts.scopes,
  });

  const effectiveFrom = filters.from < businessDate ? businessDate : filters.from;
  const isBeforeGlobalStart = effectiveFrom > filters.to;
  const hasEmptyScope = !viewerScope.seesAll && (!viewerScope.allowedEmpIds || viewerScope.allowedEmpIds.length === 0);

  if (isBeforeGlobalStart || hasEmptyScope) {
    const emptyReport = assembleUnifiedSalesReport({
      from: filters.from,
      to: filters.to,
      effectiveFrom: isBeforeGlobalStart ? filters.from : effectiveFrom,
      globalStartDate: businessDate,
      orgIndex,
      viewerScope,
      invoiceRows: [],
      soRows: [],
      targetResult: computeTargetForRange([], [], effectiveFrom, filters.to),
      filters,
      skipSelfZeroRow: isBeforeGlobalStart,
    });
    if (isBeforeGlobalStart) {
      emptyReport.meta.notes.push(
        `ช่วงวันที่ที่เลือกอยู่ก่อนวันเริ่มข้อมูล ${formatThaiBeDate(businessDate, false) || businessDate}`
      );
    }
    return emptyReport;
  }

  const invScope = viewerScope.seesAll
    ? { sqlClause: '', inputs: {} }
    : buildEmpScopeSql('h.EmpID', viewerScope.allowedEmpIds, 'usInv');

  const invRes = await q(
    `/* UNIFIED_SALES_NET_INVOICES */
     WITH inv_headers AS (
       SELECT
         h.SOInvID,
         h.EmpID,
         h.CustID,
         h.DocuType,
         h.ReturnType,
         ISNULL(h.StockEffc, 'N') AS StockEffc,
         h.CustName AS HeaderCustName,
         CASE WHEN h.DocuType = 109 THEN -1 ELSE 1 END AS DocSign,
         CAST(ISNULL(h.NetAmnt, 0) - ISNULL(h.VATAmnt, 0) AS DECIMAL(18, 2)) AS ExclVatAmt
       FROM dbo.SOInvHD h WITH (NOLOCK)
       WHERE h.DocuType IN (107, 108, 109, 110)
         AND ISNULL(h.DocuStatus, 'N') <> 'C'
         AND ISNULL(h.Revflag, 'N') <> 'Y'
         AND h.DocuDate >= @from
         AND h.DocuDate < DATEADD(day, 1, @to)
         AND h.DocuDate >= @globalStartDate${invScope.sqlClause}
     ),
     inv_lines AS (
       SELECT
         d.SOInvID,
         CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18, 4)) AS GoodQty2,
         CASE WHEN ISNULL(d.GoodPrice2, 0) = 0 AND ISNULL(d.GoodAmnt, 0) = 0 AND g.GoodGroupID IN (1003, 1004)
           AND EXISTS (
             SELECT 1 FROM dbo.SODT d104 WITH (NOLOCK)
             JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = CONVERT(VARCHAR(50), d104.RefSOID) AND le.ListNo = d104.RefListNo
             LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON soe.SOID = CONVERT(VARCHAR(50), d104.RefSOID)
             WHERE d104.SOID = d.RefID AND d104.ListNo = d.RefListNo AND d104.DocuType = 104
               AND ISNULL(le.IsGiveaway, 0) = 1 AND ISNULL(soe.IsPromoZeroControlTicket, 0) = 0
           ) THEN 1 ELSE 0 END AS IsFreeGiveaway
       FROM dbo.SOInvDT d WITH (NOLOCK)
       LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
       WHERE d.SOInvID IN (SELECT SOInvID FROM inv_headers)
     ),
     inv_qty AS (
       SELECT
         l.SOInvID,
         SUM(l.GoodQty2) AS SumQtyTon,
         SUM(CASE WHEN l.IsFreeGiveaway = 1 THEN l.GoodQty2 ELSE CAST(0 AS DECIMAL(18, 4)) END) AS FreeGiveawayTon
       FROM inv_lines l
       GROUP BY l.SOInvID
     )
     SELECT
       h.EmpID,
       RTRIM(ISNULL(e.EmpCode, N'')) AS EmpCode,
       LTRIM(RTRIM(ISNULL(e.EmpName, N''))) AS EmpName,
       h.CustID,
       RTRIM(ISNULL(c.CustCode, N'')) AS CustCode,
       COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), NULLIF(LTRIM(RTRIM(h.HeaderCustName)), N''), N'ไม่ระบุลูกค้า') AS CustName,
       COUNT(DISTINCT h.SOInvID) AS InvoiceCount,
       CAST(SUM(
         CASE
           WHEN h.DocuType = 110 THEN CAST(0 AS DECIMAL(18, 4))
           WHEN h.DocuType = 109 AND NOT (ISNULL(h.ReturnType, '') = 'G' AND ISNULL(h.StockEffc, 'N') = 'Y') THEN CAST(0 AS DECIMAL(18, 4))
           ELSE ISNULL(q.SumQtyTon, CAST(0 AS DECIMAL(18, 4))) * h.DocSign
         END
       ) AS DECIMAL(18, 4)) AS ActualTon,
       CAST(SUM(CASE WHEN h.DocuType = 107 THEN ISNULL(q.FreeGiveawayTon, CAST(0 AS DECIMAL(18, 4))) ELSE CAST(0 AS DECIMAL(18, 4)) END) AS DECIMAL(18, 4)) AS FreeGiveawayTon,
       CAST(SUM(h.ExclVatAmt * h.DocSign) AS DECIMAL(18, 2)) AS ActualAmt
     FROM inv_headers h
     LEFT JOIN inv_qty q ON q.SOInvID = h.SOInvID
     LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = h.EmpID
     LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = h.CustID
     GROUP BY
       h.EmpID,
       RTRIM(ISNULL(e.EmpCode, N'')),
       LTRIM(RTRIM(ISNULL(e.EmpName, N''))),
       h.CustID,
       RTRIM(ISNULL(c.CustCode, N'')),
       COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), NULLIF(LTRIM(RTRIM(h.HeaderCustName)), N''), N'ไม่ระบุลูกค้า')`,
    {
      from: { type: db.sql.Date, value: filters.from },
      to: { type: db.sql.Date, value: filters.to },
      globalStartDate: { type: db.sql.Date, value: businessDate },
      ...invScope.inputs,
    }
  );
  const invoiceRows = invRes?.recordset || [];

  const soScope = viewerScope.seesAll
    ? { sqlClause: '', inputs: {} }
    : buildEmpScopeSql('h.EmpID', viewerScope.allowedEmpIds, 'usSo');

  const soRes = await q(
    `/* UNIFIED_SALES_SO_BOOKINGS */
     WITH so_headers AS (
       SELECT
         h.SOID,
         h.EmpID,
         h.CustID,
         h.CustName AS HeaderCustName
       FROM dbo.SOHD h WITH (NOLOCK)
       WHERE h.DocuType = 103
         AND ISNULL(h.DocuStatus, 'N') <> 'C'
         AND h.DocuDate >= @from
         AND h.DocuDate < DATEADD(day, 1, @to)
         AND h.DocuDate >= @globalStartDate${soScope.sqlClause}
     ),
     so_lines AS (
       SELECT
         d.SOID,
         SUM(CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18, 4))) AS SumQtyTon,
         SUM(CAST(ISNULL(d.GoodAmnt, 0) AS DECIMAL(18, 2))) AS SumAmt
       FROM dbo.SODT d WITH (NOLOCK)
       WHERE d.SOID IN (SELECT SOID FROM so_headers)
       GROUP BY d.SOID
     )
     SELECT
       h.EmpID,
       RTRIM(ISNULL(e.EmpCode, N'')) AS EmpCode,
       LTRIM(RTRIM(ISNULL(e.EmpName, N''))) AS EmpName,
       h.CustID,
       RTRIM(ISNULL(c.CustCode, N'')) AS CustCode,
       COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), NULLIF(LTRIM(RTRIM(h.HeaderCustName)), N''), N'ไม่ระบุลูกค้า') AS CustName,
       COUNT(DISTINCT h.SOID) AS SoCount,
       CAST(SUM(ISNULL(l.SumQtyTon, CAST(0 AS DECIMAL(18, 4)))) AS DECIMAL(18, 4)) AS SoTon,
       CAST(SUM(ISNULL(l.SumAmt, CAST(0 AS DECIMAL(18, 2)))) AS DECIMAL(18, 2)) AS SoAmt
     FROM so_headers h
     LEFT JOIN so_lines l ON l.SOID = h.SOID
     LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = h.EmpID
     LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = h.CustID
     GROUP BY
       h.EmpID,
       RTRIM(ISNULL(e.EmpCode, N'')),
       LTRIM(RTRIM(ISNULL(e.EmpName, N''))),
       h.CustID,
       RTRIM(ISNULL(c.CustCode, N'')),
       COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), NULLIF(LTRIM(RTRIM(h.HeaderCustName)), N''), N'ไม่ระบุลูกค้า')`,
    {
      from: { type: db.sql.Date, value: filters.from },
      to: { type: db.sql.Date, value: filters.to },
      globalStartDate: { type: db.sql.Date, value: businessDate },
      ...soScope.inputs,
    }
  );
  const soRows = soRes?.recordset || [];

  const periodRes = await q(
    `/* UNIFIED_SALES_TARGET_PERIODS */
     SELECT
       PeriodID,
       CONVERT(varchar(10), BeginDate, 120) AS BeginDate,
       CONVERT(varchar(10), EndDate, 120) AS EndDate
     FROM dbo.EMSalePeriod WITH (NOLOCK)
     WHERE EndDate >= @effectiveFrom
       AND BeginDate <= @to
     ORDER BY BeginDate ASC, PeriodID ASC`,
    {
      effectiveFrom: { type: db.sql.Date, value: effectiveFrom },
      to: { type: db.sql.Date, value: filters.to },
    }
  );
  const periods = periodRes?.recordset || [];

  let targets = [];
  if (periods.length > 0) {
    const tgtScope = viewerScope.seesAll
      ? { sqlClause: '', inputs: {} }
      : buildEmpScopeSql('t.EmpID', viewerScope.allowedEmpIds, 'usTgt');

    const tgtRes = await q(
      `/* UNIFIED_SALES_TARGET_ROWS */
       SELECT
         t.PeriodID,
         t.EmpID,
         RTRIM(ISNULL(e.EmpCode, N'')) AS EmpCode,
         LTRIM(RTRIM(ISNULL(e.EmpName, N''))) AS EmpName,
         COUNT(*) AS TargetRows,
         CAST(SUM(CAST(ISNULL(t.PeriodTarget, 0) AS DECIMAL(18, 2))) AS DECIMAL(18, 2)) AS TargetAmt
       FROM dbo.EMSaleTarget t WITH (NOLOCK)
       JOIN dbo.EMSalePeriod p WITH (NOLOCK) ON p.PeriodID = t.PeriodID
       LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = t.EmpID
       WHERE p.EndDate >= @effectiveFrom
         AND p.BeginDate <= @to${tgtScope.sqlClause}
       GROUP BY t.PeriodID, t.EmpID, RTRIM(ISNULL(e.EmpCode, N'')), LTRIM(RTRIM(ISNULL(e.EmpName, N'')))`,
      {
        effectiveFrom: { type: db.sql.Date, value: effectiveFrom },
        to: { type: db.sql.Date, value: filters.to },
        ...tgtScope.inputs,
      }
    );
    targets = tgtRes?.recordset || [];
  }

  const targetResult = computeTargetForRange(periods, targets, effectiveFrom, filters.to);

  return assembleUnifiedSalesReport({
    from: filters.from,
    to: filters.to,
    effectiveFrom,
    globalStartDate: businessDate,
    orgIndex,
    viewerScope,
    invoiceRows,
    soRows,
    targetResult,
    filters,
  });
}

async function run(params = {}, options = {}) {
  return runUnifiedSalesReport(options.queryFn || db.wfQuery, { ...params, ...options });
}

module.exports = {
  REPORT_TYPE,
  REPORT_NAME,
  DEFAULT_DAYS,
  UNASSIGNED_SALES_NOTE,
  columns: UNIFIED_SALES_COLUMNS,
  columnLabels: UNIFIED_SALES_COLUMN_LABELS,
  runUnifiedSalesReport,
  run,
  parseDateRange,
  parseFilters,
  inclusiveDays,
  computeTargetForRange,
  buildOrgHierarchyIndex,
  resolveViewerSalesScope,
  assembleUnifiedSalesReport,
};
