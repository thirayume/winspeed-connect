'use strict';

const XLSX = require('xlsx');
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

function buildCustomerMatrixSheet(plan, disbursements, region, beYear) {
  const pb = plan?.document?.promoBreakdown || {};
  const events = (pb.salesEvents || []).filter((e) => e.region === region);

  // Deduplicate if user already created a planned event literally named "อื่นๆ"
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
      isOther,
    });
  }
  if (!hasExplicitOther) {
    cols.push({ key: 'OTHER', altKey: 'OTHER', custId: null, label: 'อื่นๆ', budget: 0, isOther: true });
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

  // Match disbursements for this region in PROMO_CUSTOMER (plus any PROMO_CATEGORY promo_event for this region -> อื่นๆ)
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

  const totalBudget = fromSatang(cols.reduce((s, c) => s + satang(c.budget), 0));
  const totalSpent = fromSatang(spentSatangByCol.reduce((s, v) => s + v, 0));
  const totalRemaining = n2(totalBudget - totalSpent);

  const sheetRows = [
    [`ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ปี ${beYear} ที่เบิกใช้แล้ว`],
    [`ตัดคุมงบ/ตัดใช้ · ${region}`],
    ['รายการ', region, ...cols.map((c) => c.label), 'หมายเหตุ'],
    ['งบฯจัดงานขายฯ ' + beYear, totalBudget, ...cols.map((c) => n2(c.budget)), ''],
  ];

  const monthsPresent = [...new Set(matchedRows.map((r) => r.month))].sort((a, b) => a - b);
  for (const m of monthsPresent) {
    sheetRows.push([`เดือน ${THAI_MONTHS_SHORT[m - 1] || m}`, '', ...cols.map(() => ''), '']);
    for (const r of matchedRows.filter((x) => x.month === m)) {
      const rowSum = fromSatang(r.amounts.reduce((s, v) => s + satang(v), 0));
      sheetRows.push([
        r.description,
        rowSum > 0 ? rowSum : '',
        ...r.amounts.map((v) => (v > 0 ? v : '')),
        r.remarkText,
      ]);
    }
  }

  sheetRows.push(
    ['รวมค่าใช้จ่าย', totalSpent, ...spentSatangByCol.map(fromSatang), ''],
    [
      'สุทธิคงเหลืองบประมาณ',
      totalRemaining,
      ...cols.map((c, idx) => n2(c.budget - fromSatang(spentSatangByCol[idx]))),
      '',
    ],
    [],
    ['สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย'],
  );

  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  ws['!cols'] = [{ wch: 28 }, { wch: 14 }, ...cols.map(() => ({ wch: 16 })), { wch: 18 }];
  return ws;
}

function workbook(plan, disbursements = [], options = {}) {
  const wb = XLSX.utils.book_new();
  const beYear = Number(plan.PeriodYear) < 2400 ? Number(plan.PeriodYear) + 543 : Number(plan.PeriodYear);
  const { annualSections, sortedAllocs, pb, annualSpentSatang, promoCatSpentSatang } = computeSummaryData(
    plan,
    disbursements
  );

  // If exporting customer matrix for a specific region, place it as the first tab
  if (options.mode === 'customer' && options.region) {
    const region = String(options.region);
    const custSheet = buildCustomerMatrixSheet(plan, disbursements, region, beYear);
    const safeTab = `ตัดงบ_${region}`.replace(/[\\/*?:\[\]]/g, '_').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, custSheet, safeTab);
  }

  // Sheet: Annual Sections 1-8 Control
  const secRows = [
    [`รายงานตัดคุมงบประมาณประจำปี พ.ศ. ${beYear} (หมวด 1–8)`],
    [`แผน #${plan.PlanId} · ${plan.Title || ''}`],
    [],
    ['ลำดับ', 'หมวดงบประมาณ', ...THAI_MONTHS_SHORT, 'รวมใช้จ่าย (บาท)', 'งบประมาณตั้งไว้ (บาท)', 'สุทธิคงเหลือ (บาท)', 'ใช้ไป (%)'],
  ];
  let sumSecBudget = 0;
  let sumSecSpent = 0;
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
      return fromSatang(ms);
    });
    const spent = fromSatang(annualSpentSatang.get(key) || 0);
    const rem = n2(sBudget - spent);
    const pct = sBudget > 0 ? Math.round((spent / sBudget) * 1000) / 10 : 0;
    sumSecBudget += satang(sBudget);
    sumSecSpent += satang(spent);
    secRows.push([sec.sectionNo, sec.title, ...byMonth, spent, sBudget, rem, pct]);
  }
  const totB = fromSatang(sumSecBudget);
  const totS = fromSatang(sumSecSpent);
  secRows.push([
    '',
    'รวมทั้งสิ้น',
    ...THAI_MONTHS_SHORT.map(() => ''),
    totS,
    totB,
    n2(totB - totS),
    totB > 0 ? Math.round((totS / totB) * 1000) / 10 : 0,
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
  XLSX.utils.book_append_sheet(wb, wsSec, 'สรุปคุมงบ_1-8');

  // Sheet: Promo Breakdown 1.1-3 by Region
  const promoRows = [
    [`รายงานตัดคุมงบส่งเสริมการขายแยกภาคและหมวดย่อย (1.1–3) ปี ${beYear}`],
    [],
    ['ภาค / หน่วยงาน', 'หมวดย่อย', 'งบที่แตกไว้ (บาท)', 'ใช้จ่ายแล้ว (บาท)', 'สุทธิคงเหลือ (บาท)', 'ใช้ไป (%)'],
  ];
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
      promoRows.push([r, catTitle, bAmt, sAmt, rAmt, bAmt > 0 ? Math.round((sAmt / bAmt) * 1000) / 10 : 0]);
    }
  }
  const wsPromo = XLSX.utils.aoa_to_sheet(promoRows);
  wsPromo['!cols'] = [{ wch: 18 }, { wch: 24 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 11 }];
  XLSX.utils.book_append_sheet(wb, wsPromo, 'สรุปงบส่งเสริม_1-3');

  // Sheet: Flat PV Register
  const regRows = [
    [`ทะเบียนเอกสารตัดคุมงบ (PV) แผน #${plan.PlanId} ปี พ.ศ. ${beYear}`],
    [],
    ['เดือน', 'วันที่เอกสาร', 'เลข PV (หมายเหตุ)', 'ประเภทการตัดงบ', 'ภาค / หน่วยงาน', 'รายการ (หัวเอกสาร)', 'เป้าหมายที่ตัด', 'จำนวน (ชิ้น/ใบ)', 'จำนวนเงิน (บาท)', 'หมายเหตุเพิ่มเติม'],
  ];
  for (const d of disbursements) {
    const mName = THAI_MONTHS_SHORT[Number(d.disburseMonth) - 1] || String(d.disburseMonth);
    const scopeLabel = SCOPE_LABELS[d.scopeType] || d.scopeType;
    for (const it of d.items || []) {
      regRows.push([
        mName,
        d.disburseDate || '',
        d.pvNumber || '',
        scopeLabel,
        it.region || d.region || '',
        d.description,
        it.targetLabel,
        it.quantity == null ? '' : Number(it.quantity),
        n2(it.amount),
        [d.remark, it.note].filter(Boolean).join(' / '),
      ]);
    }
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
  XLSX.utils.book_append_sheet(wb, wsReg, 'ทะเบียน_PV');

  return wb;
}

module.exports = { workbook, computeSummaryData, THAI_MONTHS_SHORT };
