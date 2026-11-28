import {
  beYear,
  normalizePromoBreakdown,
  sortPromoAllocations,
} from './budgetPlan';

export type DisbursementScopeType =
  | 'ANNUAL_SECTION'
  | 'PROMO_CATEGORY'
  | 'PROMO_BAG_ITEM'
  | 'PROMO_CUSTOMER';

export type PromoCategoryKey =
  | 'promo_bag'
  | 'promo_shirt'
  | 'promo_event'
  | 'promo_radio'
  | 'promo_other';

export interface BudgetDisbursementItem {
  itemId?: number;
  disbursementId?: number;
  sortOrder?: number;
  targetKey: string;
  targetLabel: string;
  region?: string;
  custId?: number | null;
  custCode?: string;
  goodId?: number | null;
  quantity?: number | null;
  amount: number;
  note?: string;
}

export interface BudgetDisbursement {
  disbursementId: number;
  planId: number;
  disburseMonth: number;
  disburseDate: string;
  pvNumber: string;
  scopeType: DisbursementScopeType;
  sectionKey: string;
  region: string;
  description: string;
  remark: string;
  totalAmount: number;
  createdBy?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  items: BudgetDisbursementItem[];
}

export interface MatrixColumn {
  key: string;
  label: string;
  subLabel?: string;
  budget: number;
  hasColumnBudget: boolean;
  isOther?: boolean;
}

export interface MatrixTransactionRow {
  disbursementId: number;
  disburseMonth: number;
  disburseDate: string;
  description: string;
  pvNumber: string;
  remark: string;
  totalAmount: number;
  amountsByCol: Record<string, number>;
  qtyByCol?: Record<string, number>;
}

export interface MatrixMonthGroup {
  month: number;
  monthLabel: string;
  rows: MatrixTransactionRow[];
}

export interface DisbursementMatrixModel {
  title: string;
  badgeText: string;
  groupHeader: string;
  budgetRowLabel: string;
  columns: MatrixColumn[];
  months: MatrixMonthGroup[];
  totalBudget: number;
  spentByCol: Record<string, number>;
  totalSpent: number;
  remainingByCol: Record<string, number | null>;
  totalRemaining: number;
  footnote: string;
}

export interface DisbursementRollupSummary {
  totalAnnualBudget: number;
  totalAnnualSpent: number;
  totalAnnualRemaining: number;
  voucherCount: number;
  bySection: Record<
    string,
    { sectionNo: number; key: string; title: string; budget: number; spent: number; remaining: number; pct: number }
  >;
  byRegion: Record<string, { region: string; budget: number; spent: number; remaining: number }>;
  byRegionCategory: Record<
    string,
    { region: string; catKey: PromoCategoryKey; title: string; plannedBudget: number; spent: number; remaining: number }
  >;
  byBagItem: Record<string, { spentAmount: number; spentQty: number }>;
  byCustomer: Record<string, { plannedBudget: number; spent: number; remaining: number }>;
}

export const THAI_MONTHS_SHORT = [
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
] as const;

export const THAI_MONTHS_FULL = [
  'มกราคม',
  'กุมภาพันธ์',
  'มีนาคม',
  'เมษายน',
  'พฤษภาคม',
  'มิถุนายน',
  'กรกฎาคม',
  'สิงหาคม',
  'กันยายน',
  'ตุลาคม',
  'พฤศจิกายน',
  'ธันวาคม',
] as const;

export const PROMO_CATEGORY_DEFS: { key: PromoCategoryKey; title: string; shortTitle: string }[] = [
  { key: 'promo_bag', title: '1.1 กระเป๋ากระสอบ', shortTitle: '1.1 กระเป๋า' },
  { key: 'promo_shirt', title: '1.2 เสื้อยืดแขนยาว', shortTitle: '1.2 เสื้อยืด' },
  { key: 'promo_event', title: '1.3 จัดงานขายฯ', shortTitle: '1.3 จัดงานขายฯ' },
  { key: 'promo_radio', title: '2. โฆษณา/วิทยุ', shortTitle: '2. วิทยุ' },
  { key: 'promo_other', title: '3. อื่นๆ', shortTitle: '3. อื่นๆ' },
];

export const DISBURSEMENT_SCOPE_DEFS: {
  key: DisbursementScopeType;
  label: string;
  hint: string;
}[] = [
  {
    key: 'PROMO_CUSTOMER',
    label: 'งบย่อยรายชื่อลูกค้า (1.3 จัดงานขายฯ)',
    hint: 'ตัดใช้ตามรายชื่อลูกค้าในภาค หรือลงช่อง อื่นๆ (แสดงเป็นคอลัมน์รายลูกค้าในรายงาน)',
  },
  {
    key: 'PROMO_BAG_ITEM',
    label: 'งบย่อยของแถม / กระเป๋า (1.1)',
    hint: 'ตัดใช้ตามรายการสูตรกระเป๋าของแถม พร้อมระบุจำนวนใบและยอดเงิน',
  },
  {
    key: 'PROMO_CATEGORY',
    label: 'งบแตกยอดส่งเสริม 1.1–3 (รายหมวด/ภาค)',
    hint: 'ตัดใช้หมวด 1.1 กระเป๋า, 1.2 เสื้อยืด, 1.3 จัดงานขาย, 2. โฆษณา/วิทยุ หรือ 3. อื่นๆ',
  },
  {
    key: 'ANNUAL_SECTION',
    label: 'งบตามแผนรายปี (หมวด 1–8)',
    hint: 'ตัดใช้โดยตรงจากหมวดงบประมาณประจำปีข้อ 1–8 เช่น สื่อส่วนกลาง สารวัตรเกษตร ปฏิทิน เยี่ยมชมโรงงาน',
  },
];

export const DESCRIPTION_PRESETS = [
  'จัดงานขาย',
  'ตัดงบจัดทำเสื้อและกระเป๋า',
  'จัดทำกระเป๋ากระสอบ',
  'จัดทำเสื้อยืดแขนยาว',
  'ค่าโฆษณา / วิทยุ',
  'ค่าประสานงาน / รับรองสารวัตรเกษตร',
  'งบเยี่ยมชมโรงงาน / เอนเทอร์เทน',
];

const satang = (v: unknown): number => {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

const fromSatang = (s: number): number => Math.round(s) / 100;

export function computeDisbursementRollup(
  plan: any,
  allocations: { Region?: string; Amount?: number; region?: string; amount?: number }[],
  disbursements: BudgetDisbursement[],
): DisbursementRollupSummary {
  const sortedAllocs = sortPromoAllocations(allocations || []);
  const regions = sortedAllocs.map(a => String(a.Region ?? a.region ?? '')).filter(Boolean);
  const pb = normalizePromoBreakdown(plan?.document?.promoBreakdown, regions);
  const sections: any[] = Array.isArray(plan?.document?.annualBudget?.sections)
    ? plan.document.annualBudget.sections
    : [];

  const secSpentS: Record<string, number> = {};
  const regSpentS: Record<string, number> = {};
  const regCatSpentS: Record<string, number> = {};
  const bagSpentS: Record<string, { amtS: number; qty: number }> = {};
  const custSpentS: Record<string, number> = {};

  const addSatang = (map: Record<string, number>, key: string, val: number) => {
    map[key] = (map[key] || 0) + val;
  };

  for (const d of disbursements) {
    for (const it of d.items || []) {
      const amtS = satang(it.amount);
      const r = String(it.region || d.region || '');
      if (d.scopeType === 'ANNUAL_SECTION') {
        addSatang(secSpentS, String(it.targetKey), amtS);
        if (it.targetKey === 'promo_gifts' && r) {
          addSatang(regSpentS, r, amtS);
        }
      } else if (d.scopeType === 'PROMO_CATEGORY') {
        addSatang(secSpentS, 'promo_gifts', amtS);
        if (r) {
          addSatang(regSpentS, r, amtS);
          addSatang(regCatSpentS, `${r}::${String(it.targetKey)}`, amtS);
        }
      } else if (d.scopeType === 'PROMO_BAG_ITEM') {
        addSatang(secSpentS, 'promo_gifts', amtS);
        if (r) {
          addSatang(regSpentS, r, amtS);
          addSatang(regCatSpentS, `${r}::promo_bag`, amtS);
          const bagKey = `${r}::${String(it.targetKey)}`;
          if (!bagSpentS[bagKey]) bagSpentS[bagKey] = { amtS: 0, qty: 0 };
          bagSpentS[bagKey].amtS += amtS;
          bagSpentS[bagKey].qty += Number(it.quantity || 0);
        }
      } else if (d.scopeType === 'PROMO_CUSTOMER') {
        addSatang(secSpentS, 'promo_gifts', amtS);
        if (r) {
          addSatang(regSpentS, r, amtS);
          addSatang(regCatSpentS, `${r}::promo_event`, amtS);
          addSatang(custSpentS, `${r}::${String(it.targetKey)}`, amtS);
        }
      }
    }
  }

  const bySection: DisbursementRollupSummary['bySection'] = {};
  let totalBudgetS = 0;
  let totalSpentS = 0;
  for (const sec of sections) {
    const k = String(sec.key);
    const bS = satang(sec.amount);
    const sS = secSpentS[k] || 0;
    totalBudgetS += bS;
    totalSpentS += sS;
    const b = fromSatang(bS);
    const sp = fromSatang(sS);
    bySection[k] = {
      sectionNo: Number(sec.sectionNo || 0),
      key: k,
      title: String(sec.title || k),
      budget: b,
      spent: sp,
      remaining: fromSatang(bS - sS),
      pct: b > 0 ? Math.round((sp / b) * 1000) / 10 : 0,
    };
  }

  const byRegion: DisbursementRollupSummary['byRegion'] = {};
  const byRegionCategory: DisbursementRollupSummary['byRegionCategory'] = {};
  const byCustomer: DisbursementRollupSummary['byCustomer'] = {};

  for (const a of sortedAllocs) {
    const r = String(a.Region ?? a.region ?? '');
    if (!r) continue;
    const rCapS = satang(a.Amount ?? a.amount);
    const rSpS = regSpentS[r] || 0;
    byRegion[r] = {
      region: r,
      budget: fromSatang(rCapS),
      spent: fromSatang(rSpS),
      remaining: fromSatang(rCapS - rSpS),
    };

    const regionEvents = pb.salesEvents.filter(e => e.region === r);
    const evSumS = regionEvents.reduce((s, e) => s + satang(e.amount), 0);
    const plannedByCatS: Record<PromoCategoryKey, number> = {
      promo_bag: satang(pb.bagAmountByRegion[r]),
      promo_shirt: satang(pb.shirtAmountByRegion[r]),
      promo_event: evSumS,
      promo_radio: satang(pb.radioByRegion[r]),
      promo_other: satang(pb.otherByRegion[r]),
    };
    for (const def of PROMO_CATEGORY_DEFS) {
      const ck = `${r}::${def.key}`;
      const pS = plannedByCatS[def.key];
      const spS = regCatSpentS[ck] || 0;
      byRegionCategory[ck] = {
        region: r,
        catKey: def.key,
        title: def.title,
        plannedBudget: fromSatang(pS),
        spent: fromSatang(spS),
        remaining: fromSatang(pS - spS),
      };
    }

    for (const ev of regionEvents) {
      const key = `${r}::${ev.id}`;
      const bS = satang(ev.amount);
      const spS = custSpentS[key] || 0;
      byCustomer[key] = {
        plannedBudget: fromSatang(bS),
        spent: fromSatang(spS),
        remaining: fromSatang(bS - spS),
      };
    }
    const otherSpS = custSpentS[`${r}::OTHER`] || 0;
    byCustomer[`${r}::OTHER`] = {
      plannedBudget: 0,
      spent: fromSatang(otherSpS),
      remaining: fromSatang(-otherSpS),
    };
  }

  const byBagItem: DisbursementRollupSummary['byBagItem'] = {};
  for (const [k, val] of Object.entries(bagSpentS)) {
    byBagItem[k] = {
      spentAmount: fromSatang(val.amtS),
      spentQty: Math.round(val.qty * 10000) / 10000,
    };
  }

  return {
    totalAnnualBudget: fromSatang(totalBudgetS),
    totalAnnualSpent: fromSatang(totalSpentS),
    totalAnnualRemaining: fromSatang(totalBudgetS - totalSpentS),
    voucherCount: disbursements.length,
    bySection,
    byRegion,
    byRegionCategory,
    byBagItem,
    byCustomer,
  };
}

export function buildCustomerMatrix(
  plan: any,
  region: string,
  disbursements: BudgetDisbursement[],
): DisbursementMatrixModel {
  const periodBe = beYear(Number(plan?.PeriodYear || new Date().getFullYear()));
  const pb = normalizePromoBreakdown(plan?.document?.promoBreakdown, region ? [region] : []);
  const events = pb.salesEvents.filter(e => e.region === region);

  const columns: MatrixColumn[] = [];
  const custMeta: { key: string; altKey: string; custId: number | null; isOther: boolean }[] = [];
  let explicitOtherIdx = -1;

  for (const ev of events) {
    const isOther = ev.custName.trim() === 'อื่นๆ';
    if (isOther && explicitOtherIdx >= 0) {
      columns[explicitOtherIdx].budget = fromSatang(satang(columns[explicitOtherIdx].budget) + satang(ev.amount));
      continue;
    }
    if (isOther) explicitOtherIdx = columns.length;
    const key = isOther ? 'OTHER' : ev.id;
    columns.push({
      key,
      label: ev.custName,
      budget: fromSatang(satang(ev.amount)),
      hasColumnBudget: true,
      isOther,
    });
    custMeta.push({ key, altKey: ev.id, custId: ev.custId, isOther });
  }
  if (explicitOtherIdx < 0) {
    columns.push({
      key: 'OTHER',
      label: 'อื่นๆ',
      budget: 0,
      hasColumnBudget: true,
      isOther: true,
    });
    custMeta.push({ key: 'OTHER', altKey: 'OTHER', custId: null, isOther: true });
  }

  const resolveColKey = (it: BudgetDisbursementItem): string => {
    const tk = String(it.targetKey || '');
    if (tk === 'OTHER') return 'OTHER';
    const byId = custMeta.find(m => m.key === tk || m.altKey === tk);
    if (byId) return byId.key;
    if (it.custId != null) {
      const byCust = custMeta.find(m => m.custId != null && Number(m.custId) === Number(it.custId));
      if (byCust) return byCust.key;
    }
    return 'OTHER';
  };

  const spentByColS: Record<string, number> = Object.fromEntries(columns.map(c => [c.key, 0]));
  const rows: MatrixTransactionRow[] = [];

  for (const d of disbursements) {
    const matchedItems = (d.items || []).filter(it => {
      const r = String(it.region || d.region || '');
      if (r !== region) return false;
      if (d.scopeType === 'PROMO_CUSTOMER') return true;
      if (d.scopeType === 'PROMO_CATEGORY' && it.targetKey === 'promo_event') return true;
      return false;
    });
    if (matchedItems.length === 0) continue;

    const amountsByColS: Record<string, number> = {};
    let rowSumS = 0;
    for (const it of matchedItems) {
      const colKey = d.scopeType === 'PROMO_CATEGORY' ? 'OTHER' : resolveColKey(it);
      const amtS = satang(it.amount);
      amountsByColS[colKey] = (amountsByColS[colKey] || 0) + amtS;
      spentByColS[colKey] = (spentByColS[colKey] || 0) + amtS;
      rowSumS += amtS;
    }

    rows.push({
      disbursementId: d.disbursementId,
      disburseMonth: d.disburseMonth,
      disburseDate: d.disburseDate || '',
      description: d.description,
      pvNumber: d.pvNumber || '',
      remark: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
      totalAmount: fromSatang(rowSumS),
      amountsByCol: Object.fromEntries(Object.entries(amountsByColS).map(([k, v]) => [k, fromSatang(v)])),
    });
  }

  return finalizeMatrixModel({
    title: `ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ปี ${periodBe} ที่เบิกใช้แล้ว`,
    badgeText: 'ตัดคุมงบ/ตัดใช้',
    groupHeader: region || 'จัดงานขายฯ',
    budgetRowLabel: `งบฯจัดงานขายฯ ${periodBe}`,
    columns,
    rows,
    spentByColS,
    footnote: 'สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย',
  });
}

export function buildAnnualSectionMatrix(
  plan: any,
  disbursements: BudgetDisbursement[],
): DisbursementMatrixModel {
  const periodBe = beYear(Number(plan?.PeriodYear || new Date().getFullYear()));
  const sections: any[] = Array.isArray(plan?.document?.annualBudget?.sections)
    ? plan.document.annualBudget.sections
    : [];

  const columns: MatrixColumn[] = sections.map(s => ({
    key: String(s.key),
    label: `${s.sectionNo}. ${String(s.title).slice(0, 26)}${String(s.title).length > 26 ? '…' : ''}`,
    subLabel: s.supervisor || undefined,
    budget: fromSatang(satang(s.amount)),
    hasColumnBudget: true,
  }));

  const spentByColS: Record<string, number> = Object.fromEntries(columns.map(c => [c.key, 0]));
  const rows: MatrixTransactionRow[] = [];

  for (const d of disbursements) {
    const amountsByColS: Record<string, number> = {};
    let rowSumS = 0;
    for (const it of d.items || []) {
      const colKey = d.scopeType === 'ANNUAL_SECTION' ? String(it.targetKey) : 'promo_gifts';
      if (!(colKey in spentByColS)) continue;
      const amtS = satang(it.amount);
      amountsByColS[colKey] = (amountsByColS[colKey] || 0) + amtS;
      spentByColS[colKey] += amtS;
      rowSumS += amtS;
    }
    if (rowSumS === 0) continue;
    rows.push({
      disbursementId: d.disbursementId,
      disburseMonth: d.disburseMonth,
      disburseDate: d.disburseDate || '',
      description: d.region ? `${d.description} (${d.region})` : d.description,
      pvNumber: d.pvNumber || '',
      remark: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
      totalAmount: fromSatang(rowSumS),
      amountsByCol: Object.fromEntries(Object.entries(amountsByColS).map(([k, v]) => [k, fromSatang(v)])),
    });
  }

  return finalizeMatrixModel({
    title: `รายงานตัดคุมงบประมาณรายปี หมวด 1–8 ปี พ.ศ. ${periodBe} ที่เบิกใช้แล้ว`,
    badgeText: 'ตัดคุมงบ/ตัดใช้',
    groupHeader: `งบประมาณประจำปี พ.ศ. ${periodBe} (หมวด 1–8)`,
    budgetRowLabel: `งบฯ ปี ${periodBe}`,
    columns,
    rows,
    spentByColS,
    footnote: 'สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย (หมวด 1 รวมรายการที่ตัดจากงบส่งเสริม 1.1–3 แล้ว)',
  });
}

export function buildPromoCategoryMatrix(
  plan: any,
  allocations: { Region?: string; Amount?: number; region?: string; amount?: number }[],
  regionOrAll: string,
  disbursements: BudgetDisbursement[],
): DisbursementMatrixModel {
  const periodBe = beYear(Number(plan?.PeriodYear || new Date().getFullYear()));
  const sortedAllocs = sortPromoAllocations(allocations || []);
  const regions = sortedAllocs.map(a => String(a.Region ?? a.region ?? '')).filter(Boolean);
  const pb = normalizePromoBreakdown(plan?.document?.promoBreakdown, regions);
  const isAll = !regionOrAll || regionOrAll === 'ALL';

  const columns: MatrixColumn[] = isAll
    ? sortedAllocs.map(a => {
        const r = String(a.Region ?? a.region ?? '');
        return {
          key: r,
          label: r,
          budget: fromSatang(satang(a.Amount ?? a.amount)),
          hasColumnBudget: true,
        };
      })
    : PROMO_CATEGORY_DEFS.map(def => {
        const b =
          def.key === 'promo_bag'
            ? pb.bagAmountByRegion[regionOrAll] || 0
            : def.key === 'promo_shirt'
              ? pb.shirtAmountByRegion[regionOrAll] || 0
              : def.key === 'promo_event'
                ? pb.salesEvents
                    .filter(e => e.region === regionOrAll)
                    .reduce((s, e) => s + Number(e.amount || 0), 0)
                : def.key === 'promo_radio'
                  ? pb.radioByRegion[regionOrAll] || 0
                  : pb.otherByRegion[regionOrAll] || 0;
        return {
          key: def.key,
          label: def.shortTitle,
          budget: fromSatang(satang(b)),
          hasColumnBudget: true,
        };
      });

  const spentByColS: Record<string, number> = Object.fromEntries(columns.map(c => [c.key, 0]));
  const rows: MatrixTransactionRow[] = [];

  for (const d of disbursements) {
    if (d.scopeType === 'ANNUAL_SECTION') continue;
    const amountsByColS: Record<string, number> = {};
    let rowSumS = 0;

    for (const it of d.items || []) {
      const r = String(it.region || d.region || '');
      if (!isAll && r !== regionOrAll) continue;
      const colKey = isAll
        ? r
        : d.scopeType === 'PROMO_BAG_ITEM'
          ? 'promo_bag'
          : d.scopeType === 'PROMO_CUSTOMER'
            ? 'promo_event'
            : String(it.targetKey);
      if (!(colKey in spentByColS)) continue;
      const amtS = satang(it.amount);
      amountsByColS[colKey] = (amountsByColS[colKey] || 0) + amtS;
      spentByColS[colKey] += amtS;
      rowSumS += amtS;
    }
    if (rowSumS === 0) continue;
    rows.push({
      disbursementId: d.disbursementId,
      disburseMonth: d.disburseMonth,
      disburseDate: d.disburseDate || '',
      description: d.description,
      pvNumber: d.pvNumber || '',
      remark: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
      totalAmount: fromSatang(rowSumS),
      amountsByCol: Object.fromEntries(Object.entries(amountsByColS).map(([k, v]) => [k, fromSatang(v)])),
    });
  }

  return finalizeMatrixModel({
    title: `รายงานตัดคุมงบส่งเสริมการขายและโฆษณา ปี พ.ศ. ${periodBe} ที่เบิกใช้แล้ว`,
    badgeText: 'ตัดคุมงบ/ตัดใช้',
    groupHeader: isAll ? 'ทุกภาค / หน่วยงาน (หมวด 1)' : `${regionOrAll} (หมวด 1.1–3)`,
    budgetRowLabel: isAll ? `งบฯ ปี ${periodBe} แยกภาค` : `งบแตกยอด ${regionOrAll}`,
    columns,
    rows,
    spentByColS,
    footnote: 'สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย',
  });
}

export function buildBagItemMatrix(
  plan: any,
  allocations: { Region?: string; Amount?: number; region?: string; amount?: number }[],
  regionOrAll: string,
  disbursements: BudgetDisbursement[],
): DisbursementMatrixModel {
  const periodBe = beYear(Number(plan?.PeriodYear || new Date().getFullYear()));
  const regions = sortPromoAllocations(allocations || [])
    .map(a => String(a.Region ?? a.region ?? ''))
    .filter(Boolean);
  const pb = normalizePromoBreakdown(plan?.document?.promoBreakdown, regions);
  const isAll = !regionOrAll || regionOrAll === 'ALL';

  const bagPlannedQty = (item: { qtyByRegion: Record<string, number> }) =>
    isAll
      ? Object.values(item.qtyByRegion || {}).reduce((s, q) => s + Number(q || 0), 0)
      : Number(item.qtyByRegion?.[regionOrAll] || 0);

  const columns: MatrixColumn[] = [
    ...pb.bagItems.map(it => {
      const q = bagPlannedQty(it);
      return {
        key: it.id,
        label: it.label,
        subLabel: q > 0 ? `แผน ${q.toLocaleString('th-TH')} ใบ` : undefined,
        budget: 0,
        hasColumnBudget: false,
      };
    }),
    {
      key: 'OTHER',
      label: 'อื่นๆ / รวมหมวดกระเป๋า',
      budget: 0,
      hasColumnBudget: false,
      isOther: true,
    },
  ];

  const totalBagBudgetS = isAll
    ? Object.values(pb.bagAmountByRegion || {}).reduce((s, v) => s + satang(v), 0)
    : satang(pb.bagAmountByRegion[regionOrAll]);

  const spentByColS: Record<string, number> = Object.fromEntries(columns.map(c => [c.key, 0]));
  const rows: MatrixTransactionRow[] = [];

  for (const d of disbursements) {
    if (!['PROMO_BAG_ITEM', 'PROMO_CATEGORY'].includes(d.scopeType)) continue;
    const amountsByColS: Record<string, number> = {};
    const qtyByCol: Record<string, number> = {};
    let rowSumS = 0;

    for (const it of d.items || []) {
      const r = String(it.region || d.region || '');
      if (!isAll && r !== regionOrAll) continue;
      if (d.scopeType === 'PROMO_CATEGORY' && it.targetKey !== 'promo_bag') continue;

      let colKey = 'OTHER';
      if (d.scopeType === 'PROMO_BAG_ITEM') {
        const match = pb.bagItems.find(
          b => b.id === it.targetKey || (b.goodId != null && it.goodId != null && Number(b.goodId) === Number(it.goodId)),
        );
        colKey = match ? match.id : 'OTHER';
      }
      const amtS = satang(it.amount);
      amountsByColS[colKey] = (amountsByColS[colKey] || 0) + amtS;
      spentByColS[colKey] += amtS;
      if (it.quantity != null && Number(it.quantity) > 0) {
        qtyByCol[colKey] = (qtyByCol[colKey] || 0) + Number(it.quantity);
      }
      rowSumS += amtS;
    }

    if (rowSumS === 0) continue;
    rows.push({
      disbursementId: d.disbursementId,
      disburseMonth: d.disburseMonth,
      disburseDate: d.disburseDate || '',
      description: isAll && d.region ? `${d.description} (${d.region})` : d.description,
      pvNumber: d.pvNumber || '',
      remark: [d.pvNumber, d.remark].filter(Boolean).join(' · '),
      totalAmount: fromSatang(rowSumS),
      amountsByCol: Object.fromEntries(Object.entries(amountsByColS).map(([k, v]) => [k, fromSatang(v)])),
      qtyByCol,
    });
  }

  const totalBudget = fromSatang(totalBagBudgetS);
  const totalSpentS = Object.values(spentByColS).reduce((s, v) => s + v, 0);
  const totalSpent = fromSatang(totalSpentS);

  const monthMap = new Map<number, MatrixTransactionRow[]>();
  for (const r of rows) {
    if (!monthMap.has(r.disburseMonth)) monthMap.set(r.disburseMonth, []);
    monthMap.get(r.disburseMonth)!.push(r);
  }
  const months: MatrixMonthGroup[] = [...monthMap.keys()]
    .sort((a, b) => a - b)
    .map(m => ({
      month: m,
      monthLabel: `เดือน ${THAI_MONTHS_SHORT[m - 1] || m}`,
      rows: monthMap.get(m)!,
    }));

  return {
    title: `รายงานตัดคุมงบจัดทำกระเป๋ากระสอบ (1.1) ปี พ.ศ. ${periodBe} ที่เบิกใช้แล้ว`,
    badgeText: 'ตัดคุมงบ/ตัดใช้',
    groupHeader: isAll ? '1.1 กระเป๋ากระสอบ · ทุกภาค' : `1.1 กระเป๋ากระสอบ · ${regionOrAll}`,
    budgetRowLabel: `งบฯ กระเป๋ากระสอบ ${periodBe}`,
    columns,
    months,
    totalBudget,
    spentByCol: Object.fromEntries(Object.entries(spentByColS).map(([k, v]) => [k, fromSatang(v)])),
    totalSpent,
    remainingByCol: Object.fromEntries(columns.map(c => [c.key, null])),
    totalRemaining: fromSatang(totalBagBudgetS - totalSpentS),
    footnote: 'สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย (งบกระเป๋ากระสอบตั้งวงเงินเป็นยอดรวมรายภาค)',
  };
}

function finalizeMatrixModel(params: {
  title: string;
  badgeText: string;
  groupHeader: string;
  budgetRowLabel: string;
  columns: MatrixColumn[];
  rows: MatrixTransactionRow[];
  spentByColS: Record<string, number>;
  footnote: string;
}): DisbursementMatrixModel {
  const { title, badgeText, groupHeader, budgetRowLabel, columns, rows, spentByColS, footnote } = params;
  const totalBudgetS = columns.reduce((s, c) => s + satang(c.budget), 0);
  const totalSpentS = Object.values(spentByColS).reduce((s, v) => s + v, 0);

  const monthMap = new Map<number, MatrixTransactionRow[]>();
  for (const r of rows) {
    if (!monthMap.has(r.disburseMonth)) monthMap.set(r.disburseMonth, []);
    monthMap.get(r.disburseMonth)!.push(r);
  }
  const months: MatrixMonthGroup[] = [...monthMap.keys()]
    .sort((a, b) => a - b)
    .map(m => ({
      month: m,
      monthLabel: `เดือน ${THAI_MONTHS_SHORT[m - 1] || m}`,
      rows: monthMap.get(m)!,
    }));

  return {
    title,
    badgeText,
    groupHeader,
    budgetRowLabel,
    columns,
    months,
    totalBudget: fromSatang(totalBudgetS),
    spentByCol: Object.fromEntries(Object.entries(spentByColS).map(([k, v]) => [k, fromSatang(v)])),
    totalSpent: fromSatang(totalSpentS),
    remainingByCol: Object.fromEntries(
      columns.map(c => [c.key, fromSatang(satang(c.budget) - (spentByColS[c.key] || 0))]),
    ),
    totalRemaining: fromSatang(totalBudgetS - totalSpentS),
    footnote,
  };
}
