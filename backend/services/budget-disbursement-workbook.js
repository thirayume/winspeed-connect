'use strict';

const XLSX = require('xlsx');
const {
  addr,
  colLetter,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
} = require('./excel-formula-utils');
const { formatIsoFormCode } = require('./iso-stamp-format');

function appendIsoFooterRow(sheet, isoLabel) {
  if (!isoLabel) return;
  XLSX.utils.sheet_add_aoa(sheet, [[], [isoLabel]], { origin: -1 });
}

const { sortRegions } = (() => {
  const PROMO_REGION_ORDER = [
    'ภาคเหนือ',
    'ภาคกลาง',
    'ภาคตะวันออก',
    'ภาคอีสานบน',
    'ภาคอีสานกลาง',
    'ภาคอีสานล่าง',
    'ภาคใต้',
    'โรงงานน้ำตาล',
    'ปุ๋ยเทพ (1)',
    'ปุ๋ยเทพ (2)',
  ];
  const rank = new Map(PROMO_REGION_ORDER.map((r, i) => [r, i]));
  return {
    sortRegions(allocations = []) {
      return [...allocations].sort((a, b) => {
        const ra = rank.has(a.Region) ? rank.get(a.Region) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.Region) ? rank.get(b.Region) : Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return String(a.Region || '').localeCompare(String(b.Region || ''));
      });
    },
  };
})();

const THAI_MONTHS_SHORT = [
  'ม.ค.',
  'ก.พ.',
  'มี.ค.',
  'เม.ย.',
  'พ.ค.',
  'มิ.ย.',
  'ก.ค.',
  'ส.ค.',
  'ก.ย.',
  'ต.ค.',
  'พ.ย.',
  'ธ.ค.',
];

const SCOPE_LABELS = {
  ANNUAL_SECTION: 'งบรายปี 1–8',
  PROMO_CATEGORY: 'งบแตกยอด 1.1–3',
  PROMO_BAG_ITEM: 'งบย่อยกระเป๋า (1.1)',
  PROMO_CUSTOMER: 'งบย่อยลูกค้า (1.3)',
};

const PROMO_CAT_TITLES = [
  ['promo_bag', '1.1 กระเป๋ากระสอบ'],
  ['promo_shirt', '1.2 เสื้อยืดแขนยาว'],
  ['promo_event', '1.3 จัดงานขายฯ'],
  ['promo_radio', '2. โฆษณา/วิทยุ'],
  ['promo_other', '3. อื่นๆ'],
];

const n2 = (v) => {
  const num = Number(v || 0);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
};

const satang = (v) => Math.round(Number(v || 0) * 100);
const fromSatang = (s) => Math.round(s) / 100;

function computeSummaryData(plan, disbursements = []) {
  const doc = plan?.document || {};
  const annualSections = Array.isArray(doc?.annualBudget?.sections) ? doc.annualBudget.sections : [];
  const sortedAllocs = sortRegions(plan?.allocations || []);
  const regions = sortedAllocs.map((a) => String(a.Region));
  const pb = doc?.promoBreakdown || {
    bagAmountByRegion: {},
    shirtAmountByRegion: {},
    bagItems: [],
    salesEvents: [],
    radioByRegion: {},
    otherByRegion: {},
  };

  const annualSpentSatang = new Map();
  const promoCatSpentSatang = new Map(); // `${region}::${catKey}` -> satang
  const addMap = (m, k, val) => m.set(k, (m.get(k) || 0) + val);

  for (const d of disbursements) {
    const scope = String(d.scopeType || '');
    for (const it of d.items || []) {
      const amtS = satang(it.amount);
      const r = String(it.region || d.region || '');
      if (scope === 'ANNUAL_SECTION') {
        addMap(annualSpentSatang, String(it.targetKey), amtS);
      } else if (scope === 'PROMO_CATEGORY') {
        addMap(annualSpentSatang, 'promo_gifts', amtS);
        addMap(promoCatSpentSatang, `${r}::${String(it.targetKey)}`, amtS);
      } else if (scope === 'PROMO_BAG_ITEM') {
        addMap(annualSpentSatang, 'promo_gifts', amtS);
        addMap(promoCatSpentSatang, `${r}::promo_bag`, amtS);
      } else if (scope === 'PROMO_CUSTOMER') {
        addMap(annualSpentSatang, 'promo_gifts', amtS);
        addMap(promoCatSpentSatang, `${r}::promo_event`, amtS);
      }
    }
  }

  return { annualSections, sortedAllocs, regions, pb, annualSpentSatang, promoCatSpentSatang };
}

/**
 * Shared builder for live-formula Disbursement Matrix sheets (Customer, Bag Item, Promo Category).
 * Matches the landscape paper form:
 *   Row 0: Document Title
 *   Row 1: Subtitle / ตัดคุมงบ/ตัดใช้
 *   Row 2: ['รายการ', groupHeader, ...blank, 'หมายเหตุ'] (merged header)
 *   Row 3: ['', 'รวม', ...colHeaders, '']
 *   Row 4: [budgetRowLabel, totalBudgetFormula, ...colBudgets, 'งบตั้งต้น']
 *   Month groups + tx rows + 3 editable blank rows (with live SUM col B)
 *   Summary row: รวมค่าใช้จ่าย (=SUM over data range)
 *   Remaining row: สุทธิคงเหลืองบประมาณ (=baseline - spent)
 *   Footnote
 */
function buildMatrixSheet({ title, subtitle, groupHeader, budgetRowLabel, cols, matchedRows, spentSatangByCol, beYear }) {
  const hasCols = cols.length > 0;
  const totalBudget = fromSatang(cols.reduce((s, c) => s + (c.hasColumnBudget === false ? 0 : satang(c.budget)), 0));
  const totalSpent = fromSatang(spentSatangByCol.reduce((s, v) => s + v, 0));
  const totalRemaining = n2(totalBudget - totalSpent);
  const lastDataCol = 1 + cols.length;
  const remarkCol = 2 + cols.length;

  const sheetRows = [];
  const pushRow = (arr) => {
    const idx = sheetRows.length;
    sheetRows.push(arr);
    return idx;
  };

  pushRow([title]);
  pushRow([subtitle]);
  const hdrTopIdx = pushRow(['รายการ', groupHeader, ...cols.map(() => ''), 'หมายเหตุ']);
  const hdrSubIdx = pushRow(['', 'รวม', ...cols.map((c) => c.label), '']);
  const baselineIdx = pushRow([
    budgetRowLabel,
    totalBudget,
    ...cols.map((c) => (c.hasColumnBudget === false ? '' : n2(c.budget))),
    'งบตั้งต้น',
  ]);

  const firstDataRowIdx = sheetRows.length;
  const txRowIndices = [];
  const monthsPresent = [...new Set(matchedRows.map((r) => r.month))].sort((a, b) => a - b);
  for (const m of monthsPresent) {
    pushRow([`เดือน ${THAI_MONTHS_SHORT[m - 1] || m}`, '', ...cols.map(() => ''), '']);
    for (const r of matchedRows.filter((x) => x.month === m)) {
      const rowSum = fromSatang(r.amounts.reduce((s, v) => s + satang(v), 0));
      const rIdx = pushRow([
        r.description,
        rowSum > 0 ? rowSum : '',
        ...r.amounts.map((v) => (v > 0 ? v : '')),
        r.remarkText,
      ]);
      txRowIndices.push({ rIdx, rowSum });
    }
  }

  // Add 3 editable blank rows so users can append PV lines in Excel and auto-sum
  const blankRowIndices = [];
  for (let b = 0; b < 3; b++) {
    blankRowIndices.push(pushRow(['', '', ...cols.map(() => ''), '']));
  }
  const lastDataRowIdx = sheetRows.length - 1;

  const spentRowIdx = pushRow(['รวมค่าใช้จ่าย', totalSpent, ...spentSatangByCol.map(fromSatang), '']);
  const remainRowIdx = pushRow([
    'สุทธิคงเหลืองบประมาณ',
    totalRemaining,
    ...cols.map((c, idx) =>
      c.hasColumnBudget === false ? '' : n2(c.budget - fromSatang(spentSatangByCol[idx]))
    ),
    '',
  ]);
  pushRow([]);
  pushRow(['สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย']);

  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  ws['!merges'] = [
    { s: { r: hdrTopIdx, c: 0 }, e: { r: hdrSubIdx, c: 0 } },
    { s: { r: hdrTopIdx, c: 1 }, e: { r: hdrTopIdx, c: lastDataCol } },
    { s: { r: hdrTopIdx, c: remarkCol }, e: { r: hdrSubIdx, c: remarkCol } },
  ];
  ws['!cols'] = [{ wch: 28 }, { wch: 14 }, ...cols.map(() => ({ wch: 16 })), { wch: 18 }];

  // Baseline formats & col B sum
  for (let cIdx = 0; cIdx < cols.length; cIdx++) {
    if (cols[cIdx].hasColumnBudget !== false) {
      setNumberFormat(ws, baselineIdx, 2 + cIdx, '#,##0.00');
    }
  }
  if (hasCols) {
    setFormula(
      ws,
      baselineIdx,
      1,
      `SUM(${addr(baselineIdx, 2)}:${addr(baselineIdx, lastDataCol)})`,
      totalBudget,
      '#,##0.00',
    );
  }

  // Transaction & blank row SUM(C..last) into col B
  const rowSumExpr = (rIdx) =>
    hasCols ? `IF(COUNT(${addr(rIdx, 2)}:${addr(rIdx, lastDataCol)})>0,SUM(${addr(rIdx, 2)}:${addr(rIdx, lastDataCol)}),"")` : '0';

  for (const { rIdx, rowSum } of txRowIndices) {
    for (let cIdx = 0; cIdx < cols.length; cIdx++) {
      setNumberFormat(ws, rIdx, 2 + cIdx, '#,##0.00');
    }
    setFormula(ws, rIdx, 1, rowSumExpr(rIdx), rowSum > 0 ? rowSum : '', '#,##0.00');
  }
  for (const rIdx of blankRowIndices) {
    setFormula(ws, rIdx, 1, rowSumExpr(rIdx), '', '#,##0.00');
  }

  // Total spent & Remaining rows across col B and every column
  for (let col = 1; col <= lastDataCol; col++) {
    const colL = colLetter(col);
    const spentVal = col === 1 ? totalSpent : fromSatang(spentSatangByCol[col - 2] || 0);
    setFormula(
      ws,
      spentRowIdx,
      col,
      `SUM(${colL}${firstDataRowIdx + 1}:${colL}${lastDataRowIdx + 1})`,
      spentVal,
      '#,##0.00',
    );

    const isBudgetedCol = col === 1 || cols[col - 2]?.hasColumnBudget !== false;
    if (isBudgetedCol) {
      const remVal = col === 1
        ? totalRemaining
        : n2(cols[col - 2].budget - fromSatang(spentSatangByCol[col - 2] || 0));
      setFormula(
        ws,
        remainRowIdx,
        col,
        `${colL}${baselineIdx + 1}-${colL}${spentRowIdx + 1}`,
        remVal,
        '#,##0.00',
      );
    }
  }

  setLandscapePageSetup(ws);
  return ws;
}

function buildCustomerMatrixSheet(plan, disbursements, region, beYear) {
  const pb = plan?.document?.promoBreakdown || {};
  const events = (pb.salesEvents || []).filter((e) => e.region === region);

  const cols = [];
  let hasExplicitOther = false;
  for (const ev of events) {
    const isOther = String(ev.custName || '').trim() === 'อื่นๆ';
    if (isOther && hasExplicitOther) continue;
    if (isOther) hasExplicitOther = true;
    cols.push({
      key: isOther ? 'OTHER' : String(ev.id),
      altKey: String(ev.id),
      custId: ev.custId == null ? null : Number(ev.custId),
      label: String(ev.custName || ''),
      budget: n2(ev.amount),
      hasColumnBudget: true,
      isOther,
    });
  }
  if (!hasExplicitOther) {
    cols.push({
      key: 'OTHER',
      altKey: 'OTHER',
      custId: null,
      label: 'อื่นๆ',
      budget: 0,
      hasColumnBudget: true,
      isOther: true,
    });
  }

  const findColIdx = (it) => {
    const tk = String(it.targetKey || '');
    if (tk === 'OTHER') return cols.findIndex((c) => c.isOther);
    let idx = cols.findIndex((c) => c.key === tk || c.altKey === tk);
    if (idx >= 0) return idx;
    if (it.custId != null) {
      idx = cols.findIndex((c) => c.custId != null && Number(c.custId) === Number(it.custId));
      if (idx >= 0) return idx;
    }
    return cols.findIndex((c) => c.isOther);
  };

  const matchedRows = [];
  const spentSatangByCol = cols.map(() => 0);

  for (const d of disbursements) {
    const relevantItems = (d.items || []).filter((it) => {
      const r = String(it.region || d.region || '');
      if (r !== region) return false;
      if (d.scopeType === 'PROMO_CUSTOMER') return true;
      if (d.scopeType === 'PROMO_CATEGORY' && String(it.targetKey) === 'promo_event') return true;
      return false;
    });
    if (relevantItems.length === 0) continue;

    const rowAmounts = cols.map(() => 0);
    for (const it of relevantItems) {
      const colIdx = d.scopeType === 'PROMO_CATEGORY' ? cols.findIndex((c) => c.isOther) : findColIdx(it);
      if (colIdx >= 0) {
        const s = satang(it.amount);
        rowAmounts[colIdx] += s;
        spentSatangByCol[colIdx] += s;
      }
    }
    const remarkParts = [];
    if (d.pvNumber) remarkParts.push(d.pvNumber);
    if (d.remark) remarkParts.push(d.remark);
    matchedRows.push({
      month: Number(d.disburseMonth),
      description: String(d.description || ''),
      amounts: rowAmounts.map(fromSatang),
      remarkText: remarkParts.join(' · '),
    });
  }

  return buildMatrixSheet({
    title: `ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ปี ${beYear} ที่เบิกใช้แล้ว`,
    subtitle: `ตัดคุมงบ/ตัดใช้ · ${region}`,
    groupHeader: region,
    budgetRowLabel: `งบฯจัดงานขายฯ ${beYear}`,
    cols,
    matchedRows,
    spentSatangByCol,
    beYear,
  });
}

function buildBagMatrixSheet(plan, disbursements, regionOrAll, beYear) {
  const pb = plan?.document?.promoBreakdown || {};
  const { regions } = computeSummaryData(plan, disbursements);
  const isAll = !regionOrAll || regionOrAll === 'ALL';
  const targetRegions = isAll ? regions : [regionOrAll];
  const bagItems = Array.isArray(pb.bagItems) ? pb.bagItems : [];

  const plannedTotal = fromSatang(
    targetRegions.reduce((s, r) => s + satang(pb.bagAmountByRegion?.[r]), 0),
  );
  const cols = bagItems.map((it) => ({
    key: String(it.id),
    goodId: it.goodId == null ? null : Number(it.goodId),
    label: String(it.label || ''),
    budget: 0,
    hasColumnBudget: false,
    isOther: false,
  }));
  cols.push({
    key: 'UNSPECIFIED_BAG',
    goodId: null,
    label: 'อื่นๆ / รวมกระเป๋า',
    budget: plannedTotal,
    hasColumnBudget: true,
    isOther: true,
  });

  const matchedRows = [];
  const spentSatangByCol = cols.map(() => 0);

  for (const d of disbursements) {
    const relevantItems = (d.items || []).filter((it) => {
      const r = String(it.region || d.region || '');
      if (!isAll && r && r !== regionOrAll) return false;
      if (d.scopeType === 'PROMO_BAG_ITEM') return true;
      if (d.scopeType === 'PROMO_CATEGORY' && String(it.targetKey) === 'promo_bag') return true;
      return false;
    });
    if (relevantItems.length === 0) continue;
    const rowAmounts = cols.map(() => 0);
    for (const it of relevantItems) {
      let colIdx = -1;
      if (d.scopeType === 'PROMO_BAG_ITEM') {
        colIdx = cols.findIndex((c) => c.key === String(it.targetKey));
        if (colIdx < 0 && it.goodId != null) {
          colIdx = cols.findIndex((c) => c.goodId != null && c.goodId === Number(it.goodId));
        }
      }
      if (colIdx < 0) colIdx = cols.length - 1;
      const s = satang(it.amount);
      rowAmounts[colIdx] += s;
      spentSatangByCol[colIdx] += s;
    }
    matchedRows.push({
      month: Number(d.disburseMonth),
      description: String(d.description || ''),
      amounts: rowAmounts.map(fromSatang),
      remarkText: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
    });
  }

  return buildMatrixSheet({
    title: `รายงานตัดคุมงบจัดทำกระเป๋ากระสอบ (1.1) ปี พ.ศ. ${beYear} ที่เบิกใช้แล้ว`,
    subtitle: `ตัดคุมงบ/ตัดใช้ · ${isAll ? 'ทุกภาค' : regionOrAll}`,
    groupHeader: isAll ? '1.1 กระเป๋ากระสอบ · ทุกภาค' : `1.1 กระเป๋ากระสอบ · ${regionOrAll}`,
    budgetRowLabel: `งบฯ กระเป๋ากระสอบ ${beYear}`,
    cols,
    matchedRows,
    spentSatangByCol,
    beYear,
  });
}

function buildPromoCategoryMatrixSheet(plan, disbursements, regionOrAll, beYear) {
  const { sortedAllocs, pb } = computeSummaryData(plan, disbursements);
  const isAll = !regionOrAll || regionOrAll === 'ALL';
  const targetRegions = isAll ? sortedAllocs.map((a) => String(a.Region)) : [regionOrAll];
  const eventSumFor = (r) =>
    fromSatang((pb.salesEvents || []).filter((e) => e.region === r).reduce((s, e) => s + satang(e.amount), 0));

  const cols = PROMO_CAT_TITLES.map(([key, title]) => {
    let b = 0;
    for (const r of targetRegions) {
      if (key === 'promo_bag') b += n2(pb.bagAmountByRegion?.[r]);
      else if (key === 'promo_shirt') b += n2(pb.shirtAmountByRegion?.[r]);
      else if (key === 'promo_event') b += eventSumFor(r);
      else if (key === 'promo_radio') b += n2(pb.radioByRegion?.[r]);
      else if (key === 'promo_other') b += n2(pb.otherByRegion?.[r]);
    }
    return { key, label: title, budget: n2(b), hasColumnBudget: true, isOther: false };
  });

  const matchedRows = [];
  const spentSatangByCol = cols.map(() => 0);
  for (const d of disbursements) {
    if (d.scopeType === 'ANNUAL_SECTION') continue;
    const relevantItems = (d.items || []).filter((it) => {
      const r = String(it.region || d.region || '');
      return isAll || !r || r === regionOrAll;
    });
    if (relevantItems.length === 0) continue;
    const rowAmounts = cols.map(() => 0);
    for (const it of relevantItems) {
      const catKey =
        d.scopeType === 'PROMO_BAG_ITEM'
          ? 'promo_bag'
          : d.scopeType === 'PROMO_CUSTOMER'
            ? 'promo_event'
            : String(it.targetKey || '');
      const colIdx = cols.findIndex((c) => c.key === catKey);
      if (colIdx >= 0) {
        const s = satang(it.amount);
        rowAmounts[colIdx] += s;
        spentSatangByCol[colIdx] += s;
      }
    }
    matchedRows.push({
      month: Number(d.disburseMonth),
      description: String(d.description || ''),
      amounts: rowAmounts.map(fromSatang),
      remarkText: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
    });
  }

  return buildMatrixSheet({
    title: `รายงานตัดคุมงบส่งเสริมการขายและโฆษณา ปี พ.ศ. ${beYear} ที่เบิกใช้แล้ว`,
    subtitle: `ตัดคุมงบ/ตัดใช้ · ${isAll ? 'ทุกภาค / หน่วยงาน' : regionOrAll}`,
    groupHeader: isAll ? 'ทุกภาค / หน่วยงาน (หมวด 1.1–3)' : `${regionOrAll} (หมวด 1.1–3)`,
    budgetRowLabel: isAll ? `งบฯ แตกยอดรวม ${beYear}` : `งบแตกยอด ${regionOrAll}`,
    cols,
    matchedRows,
    spentSatangByCol,
    beYear,
  });
}

function workbook(plan, disbursements = [], options = {}) {
  const wb = XLSX.utils.book_new();
  const isoLabel = formatIsoFormCode(options?.isoStamp);
  const beYear = Number(plan.PeriodYear) < 2400 ? Number(plan.PeriodYear) + 543 : Number(plan.PeriodYear);
  const { annualSections, sortedAllocs, pb, promoCatSpentSatang } = computeSummaryData(
    plan,
    disbursements
  );

  // Optional active-view matrix sheet as first tab
  if (options.mode === 'customer' && options.region) {
    const region = String(options.region);
    const custSheet = buildCustomerMatrixSheet(plan, disbursements, region, beYear);
    appendIsoFooterRow(custSheet, isoLabel);
    const safeTab = `ตัดงบ_${region}`.replace(/[\\/*?:\[\]]/g, '_').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, custSheet, safeTab);
  } else if (options.mode === 'bag_item') {
    const regionOrAll = options.region ? String(options.region) : 'ALL';
    const bagSheet = buildBagMatrixSheet(plan, disbursements, regionOrAll, beYear);
    appendIsoFooterRow(bagSheet, isoLabel);
    const safeTab = `ตัดงบกระเป๋า_${regionOrAll === 'ALL' ? 'ทุกภาค' : regionOrAll}`.replace(/[\\/*?:\[\]]/g, '_').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, bagSheet, safeTab);
  } else if (options.mode === 'promo_category') {
    const regionOrAll = options.region ? String(options.region) : 'ALL';
    const catSheet = buildPromoCategoryMatrixSheet(plan, disbursements, regionOrAll, beYear);
    appendIsoFooterRow(catSheet, isoLabel);
    const safeTab = `ตัดงบหมวดย่อย_${regionOrAll === 'ALL' ? 'ทุกภาค' : regionOrAll}`.replace(/[\\/*?:\[\]]/g, '_').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, catSheet, safeTab);
  }

  // Sheet: Annual Sections 1-8 Control
  const secRows = [
    [`รายงานตัดคุมงบประมาณประจำปี พ.ศ. ${beYear} (หมวด 1–8)`],
    [`แผน #${plan.PlanId} · ${plan.Title || ''}`],
    [],
    ['ลำดับ', 'หมวดงบประมาณ', ...THAI_MONTHS_SHORT, 'รวมใช้จ่าย (บาท)', 'งบประมาณตั้งไว้ (บาท)', 'สุทธิคงเหลือ (บาท)', 'ใช้ไป (%)'],
  ];
  const secStartRow = secRows.length; // 4 (0-based)
  let sumSecBudget = 0;
  let sumSecSpent = 0;
  const monthSumsSatang = Array(12).fill(0);
  const secRowData = [];

  for (const sec of annualSections) {
    const sBudget = n2(sec.amount);
    const key = String(sec.key);
    const byMonth = THAI_MONTHS_SHORT.map((_, mIdx) => {
      const m = mIdx + 1;
      let ms = 0;
      for (const d of disbursements) {
        if (Number(d.disburseMonth) !== m) continue;
        for (const it of d.items || []) {
          const isChildPromo = key === 'promo_gifts' && d.scopeType !== 'ANNUAL_SECTION';
          if ((d.scopeType === 'ANNUAL_SECTION' && String(it.targetKey) === key) || isChildPromo) {
            ms += satang(it.amount);
          }
        }
      }
      monthSumsSatang[mIdx] += ms;
      return fromSatang(ms);
    });
    const spent = fromSatang(byMonth.reduce((s, v) => s + satang(v), 0));
    const rem = n2(sBudget - spent);
    const pct = sBudget > 0 ? Math.round((spent / sBudget) * 1000) / 10 : 0;
    sumSecBudget += satang(sBudget);
    sumSecSpent += satang(spent);
    secRowData.push({ spent, sBudget, rem, pct });
    secRows.push([sec.sectionNo, sec.title, ...byMonth, spent, sBudget, rem, pct]);
  }
  const totB = fromSatang(sumSecBudget);
  const totS = fromSatang(sumSecSpent);
  const totPct = totB > 0 ? Math.round((totS / totB) * 1000) / 10 : 0;
  const secTotalRowIdx = secRows.length;
  secRows.push([
    '',
    'รวมทั้งสิ้น',
    ...monthSumsSatang.map(fromSatang),
    totS,
    totB,
    n2(totB - totS),
    totPct,
  ]);
  const wsSec = XLSX.utils.aoa_to_sheet(secRows);
  wsSec['!cols'] = [
    { wch: 8 },
    { wch: 44 },
    ...THAI_MONTHS_SHORT.map(() => ({ wch: 11 })),
    { wch: 16 },
    { wch: 18 },
    { wch: 16 },
    { wch: 11 },
  ];
  for (let i = 0; i < secRowData.length; i++) {
    const r = secStartRow + i;
    const d = secRowData[i];
    for (let m = 0; m < 12; m++) setNumberFormat(wsSec, r, 2 + m, '#,##0.00');
    setNumberFormat(wsSec, r, 15, '#,##0.00');
    setFormula(wsSec, r, 14, `SUM(C${r + 1}:N${r + 1})`, d.spent, '#,##0.00');
    setFormula(wsSec, r, 16, `P${r + 1}-O${r + 1}`, d.rem, '#,##0.00');
    setFormula(wsSec, r, 17, `IF(P${r + 1}>0,ROUND(O${r + 1}/P${r + 1}*100,1),0)`, d.pct, '0.0');
  }
  if (secRowData.length > 0) {
    const first1 = secStartRow + 1;
    const last1 = secTotalRowIdx;
    for (let m = 0; m < 12; m++) {
      const colL = colLetter(2 + m);
      setFormula(wsSec, secTotalRowIdx, 2 + m, `SUM(${colL}${first1}:${colL}${last1})`, fromSatang(monthSumsSatang[m]), '#,##0.00');
    }
    setFormula(wsSec, secTotalRowIdx, 14, `SUM(O${first1}:O${last1})`, totS, '#,##0.00');
    setFormula(wsSec, secTotalRowIdx, 15, `SUM(P${first1}:P${last1})`, totB, '#,##0.00');
    setFormula(wsSec, secTotalRowIdx, 16, `P${secTotalRowIdx + 1}-O${secTotalRowIdx + 1}`, n2(totB - totS), '#,##0.00');
    setFormula(wsSec, secTotalRowIdx, 17, `IF(P${secTotalRowIdx + 1}>0,ROUND(O${secTotalRowIdx + 1}/P${secTotalRowIdx + 1}*100,1),0)`, totPct, '0.0');
  }
  appendIsoFooterRow(wsSec, isoLabel);
  setLandscapePageSetup(wsSec);
  XLSX.utils.book_append_sheet(wb, wsSec, 'สรุปคุมงบ_1-8');

  // Sheet: Promo Breakdown 1.1-3 by Region
  const promoRows = [
    [`รายงานตัดคุมงบส่งเสริมการขายแยกภาคและหมวดย่อย (1.1–3) ปี ${beYear}`],
    [],
    ['ภาค / หน่วยงาน', 'หมวดย่อย', 'งบที่แตกไว้ (บาท)', 'ใช้จ่ายแล้ว (บาท)', 'สุทธิคงเหลือ (บาท)', 'ใช้ไป (%)'],
  ];
  const promoStartRow = promoRows.length; // 3
  let promoTotB = 0;
  let promoTotS = 0;
  const promoMeta = [];

  for (const alloc of sortedAllocs) {
    const r = String(alloc.Region);
    const eventBudget = fromSatang(
      (pb.salesEvents || []).filter((e) => e.region === r).reduce((s, e) => s + satang(e.amount), 0)
    );
    const plannedByCat = {
      promo_bag: n2(pb.bagAmountByRegion?.[r]),
      promo_shirt: n2(pb.shirtAmountByRegion?.[r]),
      promo_event: eventBudget,
      promo_radio: n2(pb.radioByRegion?.[r]),
      promo_other: n2(pb.otherByRegion?.[r]),
    };
    for (const [catKey, catTitle] of PROMO_CAT_TITLES) {
      const bAmt = plannedByCat[catKey];
      const sAmt = fromSatang(promoCatSpentSatang.get(`${r}::${catKey}`) || 0);
      const rAmt = n2(bAmt - sAmt);
      const pPct = bAmt > 0 ? Math.round((sAmt / bAmt) * 1000) / 10 : 0;
      promoTotB += satang(bAmt);
      promoTotS += satang(sAmt);
      promoMeta.push({ rAmt, pPct });
      promoRows.push([r, catTitle, bAmt, sAmt, rAmt, pPct]);
    }
  }
  const pTotB = fromSatang(promoTotB);
  const pTotS = fromSatang(promoTotS);
  const pTotPct = pTotB > 0 ? Math.round((pTotS / pTotB) * 1000) / 10 : 0;
  const promoTotRowIdx = promoRows.length;
  if (promoMeta.length > 0) {
    promoRows.push(['', 'รวมทั้งสิ้น', pTotB, pTotS, n2(pTotB - pTotS), pTotPct]);
  }
  const wsPromo = XLSX.utils.aoa_to_sheet(promoRows);
  wsPromo['!cols'] = [{ wch: 18 }, { wch: 24 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 11 }];
  for (let i = 0; i < promoMeta.length; i++) {
    const r = promoStartRow + i;
    setNumberFormat(wsPromo, r, 2, '#,##0.00');
    setNumberFormat(wsPromo, r, 3, '#,##0.00');
    setFormula(wsPromo, r, 4, `C${r + 1}-D${r + 1}`, promoMeta[i].rAmt, '#,##0.00');
    setFormula(wsPromo, r, 5, `IF(C${r + 1}>0,ROUND(D${r + 1}/C${r + 1}*100,1),0)`, promoMeta[i].pPct, '0.0');
  }
  if (promoMeta.length > 0) {
    const first1 = promoStartRow + 1;
    const last1 = promoTotRowIdx;
    setFormula(wsPromo, promoTotRowIdx, 2, `SUM(C${first1}:C${last1})`, pTotB, '#,##0.00');
    setFormula(wsPromo, promoTotRowIdx, 3, `SUM(D${first1}:D${last1})`, pTotS, '#,##0.00');
    setFormula(wsPromo, promoTotRowIdx, 4, `C${promoTotRowIdx + 1}-D${promoTotRowIdx + 1}`, n2(pTotB - pTotS), '#,##0.00');
    setFormula(wsPromo, promoTotRowIdx, 5, `IF(C${promoTotRowIdx + 1}>0,ROUND(D${promoTotRowIdx + 1}/C${promoTotRowIdx + 1}*100,1),0)`, pTotPct, '0.0');
  }
  appendIsoFooterRow(wsPromo, isoLabel);
  setLandscapePageSetup(wsPromo);
  XLSX.utils.book_append_sheet(wb, wsPromo, 'สรุปงบส่งเสริม_1-3');

  // Sheet: Flat PV Register
  const regRows = [
    [`ทะเบียนเอกสารตัดคุมงบ (PV) แผน #${plan.PlanId} ปี พ.ศ. ${beYear}`],
    [],
    ['เดือน', 'วันที่เอกสาร', 'เลข PV (หมายเหตุ)', 'ประเภทการตัดงบ', 'ภาค / หน่วยงาน', 'รายการ (หัวเอกสาร)', 'เป้าหมายที่ตัด', 'จำนวน (ชิ้น/ใบ)', 'จำนวนเงิน (บาท)', 'หมายเหตุเพิ่มเติม'],
  ];
  const regStartRow = regRows.length; // 3
  let regQtySum = 0;
  let regAmtSumSatang = 0;
  let regCount = 0;

  for (const d of disbursements) {
    const mName = THAI_MONTHS_SHORT[Number(d.disburseMonth) - 1] || String(d.disburseMonth);
    const scopeLabel = SCOPE_LABELS[d.scopeType] || d.scopeType;
    for (const it of d.items || []) {
      const qty = it.quantity == null ? '' : Number(it.quantity);
      const amt = n2(it.amount);
      if (qty !== '' && Number.isFinite(qty)) regQtySum += qty;
      regAmtSumSatang += satang(amt);
      regCount++;
      regRows.push([
        mName,
        require('./thai-format').formatThaiBeDate(d.disburseDate, false) || d.disburseDate || '',
        d.pvNumber || '',
        scopeLabel,
        it.region || d.region || '',
        d.description,
        it.targetLabel,
        qty,
        amt,
        [d.remark, it.note].filter(Boolean).join(' / '),
      ]);
    }
  }
  const regTotRowIdx = regRows.length;
  const regAmtSum = fromSatang(regAmtSumSatang);
  if (regCount > 0) {
    regRows.push(['', '', '', '', '', '', 'รวมทั้งสิ้น', regQtySum, regAmtSum, '']);
  }
  const wsReg = XLSX.utils.aoa_to_sheet(regRows);
  wsReg['!cols'] = [
    { wch: 8 },
    { wch: 12 },
    { wch: 16 },
    { wch: 22 },
    { wch: 16 },
    { wch: 28 },
    { wch: 28 },
    { wch: 14 },
    { wch: 16 },
    { wch: 26 },
  ];
  for (let i = 0; i < regCount; i++) {
    setNumberFormat(wsReg, regStartRow + i, 7, '#,##0');
    setNumberFormat(wsReg, regStartRow + i, 8, '#,##0.00');
  }
  if (regCount > 0) {
    const first1 = regStartRow + 1;
    const last1 = regTotRowIdx;
    setFormula(wsReg, regTotRowIdx, 7, `SUM(H${first1}:H${last1})`, regQtySum, '#,##0');
    setFormula(wsReg, regTotRowIdx, 8, `SUM(I${first1}:I${last1})`, regAmtSum, '#,##0.00');
  }
  appendIsoFooterRow(wsReg, isoLabel);
  setLandscapePageSetup(wsReg);
  XLSX.utils.book_append_sheet(wb, wsReg, 'ทะเบียน_PV');

  return wb;
}

module.exports = { workbook, computeSummaryData, THAI_MONTHS_SHORT };
