export type BudgetParticipant = { name: string; role: string; dept: string };
export type BudgetCustomer = { custCode: string; custName: string; note: string };
export type BudgetProject = {
  key: string;
  title: string;
  category: string;
  refDoc: string;
  region: string;
  budgetAmount: string;
  validFrom: string;
  validTo: string;
  objective: string;
  goodCodePattern: string;
  returnType: string;
  netPrice: string;
  note: string;
  internalParticipants: BudgetParticipant[];
  externalParticipants: BudgetCustomer[];
};
export type BudgetLine = {
  projectKey: string;
  region: string;
  category: string;
  itemName: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  note: string;
};

export type AnnualBudgetSigner = {
  roleLabel: string;
  name: string;
  title: string;
};

export type AnnualBudgetSectionKey =
  | 'promo_gifts'
  | 'central_media'
  | 'inspector_coord'
  | 'inspector_hospitality'
  | 'local_police'
  | 'calendar_newyear'
  | 'factory_visit'
  | 'urgent_entertain';

export type AnnualBudgetSection = {
  sectionNo: number;
  key: AnnualBudgetSectionKey | string;
  title: string;
  supervisor: string;
  amount: string;
  monthlyLimit?: string | null;
  months?: number | null;
  prevYearAmount?: string | null;
  note: string;
};

export type AnnualBudgetConfig = {
  signers: {
    requester: AnnualBudgetSigner;
    approver: AnnualBudgetSigner;
    acknowledger: AnnualBudgetSigner;
  };
  sections: AnnualBudgetSection[];
};

export type BudgetOrgManager = {
  Id: number;
  Username: string;
  DisplayName: string;
  Role: string;
  PositionCode: string;
  PositionName: string;
  Tier: number;
  OrgUnit?: string;
};

export type BudgetOrgPosition = {
  PositionCode: string;
  PositionName: string;
  ReportsTo: string | null;
  Tier: number;
  OrgUnit?: string;
  holders?: { id: number; username: string; displayName: string; empId?: number | null; empCode?: string | null }[];
};

export type ResolvedBudgetSigner = {
  positionCode: string;
  positionName: string;
  requestedPositionCode: string;
  requestedPositionName: string;
  holderUserId: number | null;
  holderName: string;
  holderUsername: string;
  usedFallback: boolean;
  resolvedReason?: 'primary' | 'configured_fallback' | 'auto_descendant' | 'vacant';
};

export function formatResolvedPositionTitle(
  signer?: Partial<ResolvedBudgetSigner> | null,
  fallbackDefaultTitle = '',
): string {
  const posName = String(signer?.positionName || '').trim();
  const reqName = String(signer?.requestedPositionName || '').trim();
  if (signer?.usedFallback && posName && reqName) {
    return `${posName} (แทน${reqName})`;
  }
  return posName || fallbackDefaultTitle;
}

export type BudgetOrgDirectory = {
  managers: BudgetOrgManager[];
  positions: BudgetOrgPosition[];
  signerPositions: {
    requester: string;
    requesterFallback?: string;
    approver: string;
    approverFallback?: string;
    acknowledger: string;
    acknowledgerFallback: string;
  };
  resolvedSigners: {
    requester: ResolvedBudgetSigner;
    approver: ResolvedBudgetSigner;
    acknowledger: ResolvedBudgetSigner;
  };
};

export type BudgetSettingsDefaults = {
  inspectorMonthlyLimit: number;
  localPoliceDefault: number;
  signerRequester: string;
  signerApprover: string;
  signerAcknowledger: string;
  supervisors: Record<string, string>;
  signerPositions?: BudgetOrgDirectory['signerPositions'];
  resolvedSigners?: BudgetOrgDirectory['resolvedSigners'];
};

export type PromoBreakdownBagItem = {
  id: string;
  goodId: number | null;
  goodCode: string;
  brand: string;
  label: string;
  isCustom: boolean;
  qtyByRegion: Record<string, number>;
};

export type PromoBreakdownEventItem = {
  id: string;
  region: string;
  custId: number | null;
  custCode: string;
  custName: string;
  amount: number;
  note: string;
};

export type PromoBreakdownConfig = {
  bagSectionSubtitle: string;
  bagUnitPrice: number;
  bagUnitPriceLabel: string;
  bagAmountByRegion: Record<string, number>;
  shirtUnitPrice: number;
  shirtUnitPriceLabel: string;
  shirtQtyByRegion: Record<string, number>;
  shirtAmountByRegion: Record<string, number>;
  bagItems: PromoBreakdownBagItem[];
  salesEvents: PromoBreakdownEventItem[];
  radioByRegion: Record<string, number>;
  otherByRegion: Record<string, number>;
  remark: string;
};

export type BudgetForm = {
  periodYear: number;
  channel: string;
  branchPositionCode?: string;
  title: string;
  note: string;
  assignedReviewerId: string;
  assignedApproverId: string;
  allocations: { region: string; amount: string }[];
  document: {
    version: 1;
    projects: BudgetProject[];
    annualBudget?: AnnualBudgetConfig;
    promoBreakdown?: PromoBreakdownConfig;
  };
  lines: BudgetLine[];
};

export const budgetCategories = [
  'งบจัดเลี้ยงรับรองลูกค้าประจำเขตการขาย',
  'งบท่องเที่ยว/ดูงานต่างประเทศสำหรับพนักงาน',
  'งบท่องเที่ยว/สัมมนาลูกค้า VIP ประจำปี',
  'งบกิจกรรมส่งเสริมการขาย/สัมมนาตัวแทนจำหน่าย',
  'งบสนับสนุนการขายและส่วนลดส่งเสริมการขาย',
  'งบศึกษาดูงานและอบรมพัฒนาทีมงาน',
  'อื่นๆ',
];

export const DEFAULT_PROMO_REGIONS = [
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
] as const;

const PROMO_REGION_ORDER = new Map<string, number>(
  DEFAULT_PROMO_REGIONS.map((region, idx) => [region, idx]),
);

/**
 * Sort promotion regional allocation rows in official corporate order,
 * appending any custom regions after standard regions in their relative order.
 */
export function sortPromoAllocations<T extends { region?: string; Region?: string }>(items: T[]): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const nameA = String(a.item.region ?? a.item.Region ?? '').trim();
      const nameB = String(b.item.region ?? b.item.Region ?? '').trim();
      const rankA = PROMO_REGION_ORDER.has(nameA) ? PROMO_REGION_ORDER.get(nameA)! : Number.MAX_SAFE_INTEGER;
      const rankB = PROMO_REGION_ORDER.has(nameB) ? PROMO_REGION_ORDER.get(nameB)! : Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return a.idx - b.idx;
    })
    .map(entry => entry.item);
}

export const ANNUAL_BUDGET_SECTION_DEFS: {
  sectionNo: number;
  key: AnnualBudgetSectionKey;
  title: string;
  helper?: string;
}[] = [
  {
    sectionNo: 1,
    key: 'promo_gifts',
    title: 'งบทำของแจกของแถมแก่เกษตรกรผ่านร้านค้า/วิทยุ/งานสนับสนุนหน้าร้านต่างๆ',
    helper: 'รวมยอดจากวงเงินรายปีแยกภาค / หน่วยงาน (กำหนดไว้ตามหน่วยงานประจำ และเพิ่ม/ลดได้โดยต้องเหลืออย่างน้อย 1 แถว)',
  },
  {
    sectionNo: 2,
    key: 'central_media',
    title: 'งบส่วนกลางจัดทำสื่อส่วนกลางต่างๆ',
  },
  {
    sectionNo: 3,
    key: 'inspector_coord',
    title: 'งบค่าใช้จ่าย ประสานงาน สารวัตรเกษตร เขตต่างๆ',
    helper: 'ปกติขอใช้เท่ากับปีก่อนหน้าได้ · กรณีเพิ่มเติมขออนุมัติเป็นกรณีไป',
  },
  {
    sectionNo: 4,
    key: 'inspector_hospitality',
    title: 'งานรับรองดูแลสารวัตรประจำเขตต่างๆ',
    helper: 'วงเงินมาตรฐานต่อเดือนตั้งค่าได้ใน App Settings → งบประมาณ',
  },
  {
    sectionNo: 5,
    key: 'local_police',
    title: 'เงินดูแลตำรวจในท้องที่ **',
    helper: '** ตัวเลขปรับเปลี่ยนได้ และตั้งค่าเริ่มต้นได้ที่ App Settings → งบประมาณ',
  },
  {
    sectionNo: 6,
    key: 'calendar_newyear',
    title: 'งบปฏิทินและของขวัญปีใหม่',
  },
  {
    sectionNo: 7,
    key: 'factory_visit',
    title: 'งบสนับสนุนการเยี่ยมชมโรงงาน',
  },
  {
    sectionNo: 8,
    key: 'urgent_entertain',
    title: 'งบอื่นๆ กรณีเร่งด่วน หรือ ดูแลเอนเตอร์เทนลูกค้า',
  },
];

export const beYear = (n: number) => (n < 2400 ? n + 543 : n);

export function formatThaiMoney(n: number | string | null | undefined): string {
  if (n === '' || n === null || n === undefined) return '0.00';
  const num = Number(n);
  if (!Number.isFinite(num)) return '0.00';
  return num.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function parseBudgetSettingsDefaults(raw: Record<string, any> = {}): BudgetSettingsDefaults {
  const limit = Number(raw.BUDGET_INSPECTOR_MONTHLY_LIMIT ?? 30000);
  const police = Number(raw.BUDGET_LOCAL_POLICE_DEFAULT ?? 10000);
  let supervisors: Record<string, string> = {};
  try {
    const parsed = JSON.parse(String(raw.BUDGET_SECTION_SUPERVISORS_JSON || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      supervisors = Object.fromEntries(
        Object.entries(parsed).map(([k, v]) => [k, String(v || '').trim()])
      );
    }
  } catch {
    supervisors = {};
  }
  return {
    inspectorMonthlyLimit: Number.isFinite(limit) && limit >= 0 ? limit : 30000,
    localPoliceDefault: Number.isFinite(police) && police >= 0 ? police : 10000,
    signerRequester: String(raw.BUDGET_DEFAULT_SIGNER_REQUESTER || '').trim(),
    signerApprover: String(raw.BUDGET_DEFAULT_SIGNER_APPROVER || '').trim(),
    signerAcknowledger: String(raw.BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER || '').trim(),
    supervisors,
  };
}

export function createDefaultAnnualBudget(
  year: number,
  defaults?: BudgetSettingsDefaults,
): AnnualBudgetConfig {
  const be = beYear(year);
  const monthlyLimit = defaults?.inspectorMonthlyLimit ?? 30000;
  const localPoliceDefault = defaults?.localPoliceDefault ?? 10000;
  const sups = defaults?.supervisors || {};
  const rs = defaults?.resolvedSigners;

  return {
    signers: {
      requester: {
        roleLabel: 'ผู้ขอพิจารณาอนุมัติ',
        name: rs?.requester?.holderName || defaults?.signerRequester || '',
        title: formatResolvedPositionTitle(rs?.requester, 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด'),
      },
      approver: {
        roleLabel: 'ผู้อนุมัติ',
        name: rs?.approver?.holderName || defaults?.signerApprover || '',
        title: formatResolvedPositionTitle(rs?.approver, 'กรรมการบริหาร ฝ่ายขายและการตลาด'),
      },
      acknowledger: {
        roleLabel: 'รับทราบ',
        name: rs?.acknowledger?.holderName || defaults?.signerAcknowledger || '',
        title: formatResolvedPositionTitle(rs?.acknowledger, 'กรรมการบริหาร'),
      },
    },
    sections: ANNUAL_BUDGET_SECTION_DEFS.map(def => {
      if (def.key === 'inspector_hospitality') {
        const annual = (monthlyLimit * 12).toFixed(2);
        return {
          sectionNo: def.sectionNo,
          key: def.key,
          title: def.title,
          supervisor: sups[def.key] || '',
          amount: annual,
          monthlyLimit: monthlyLimit.toFixed(2),
          months: 12,
          prevYearAmount: null,
          note: '',
        };
      }
      if (def.key === 'local_police') {
        return {
          sectionNo: def.sectionNo,
          key: def.key,
          title: def.title,
          supervisor: sups[def.key] || '',
          amount: localPoliceDefault.toFixed(2),
          monthlyLimit: null,
          months: null,
          prevYearAmount: null,
          note: '',
        };
      }
      if (def.key === 'calendar_newyear') {
        return {
          sectionNo: def.sectionNo,
          key: def.key,
          title: `${def.title} (ประจำปี พ.ศ. ${be + 1})`,
          supervisor: sups[def.key] || '',
          amount: '0.00',
          monthlyLimit: null,
          months: null,
          prevYearAmount: null,
          note: '',
        };
      }
      return {
        sectionNo: def.sectionNo,
        key: def.key,
        title: def.title,
        supervisor: sups[def.key] || '',
        amount: '0.00',
        monthlyLimit: null,
        months: null,
        prevYearAmount: null,
        note: '',
      };
    }),
  };
}

export const newProject = (year: number, key = 'P1'): BudgetProject => ({
  key,
  title: '',
  category: budgetCategories[0],
  refDoc: '',
  region: 'ALL',
  budgetAmount: '',
  validFrom: `${beYear(year) - 543}-01-01`,
  validTo: `${beYear(year) - 543}-12-31`,
  objective: '',
  goodCodePattern: '',
  returnType: 'NONE',
  netPrice: '',
  note: '',
  internalParticipants: [],
  externalParticipants: [],
});

export const budgetForm = (year: number, defaults?: BudgetSettingsDefaults): BudgetForm => {
  const be = beYear(year);
  return {
    periodYear: be,
    channel: 'ทั่วไป',
    title: `แผนงบประมาณประจำปี พ.ศ. ${be}`,
    note: '',
    assignedReviewerId: '',
    assignedApproverId: '',
    allocations: DEFAULT_PROMO_REGIONS.map(region => ({ region, amount: '0.00' })),
    document: {
      version: 1,
      projects: [],
      annualBudget: createDefaultAnnualBudget(be, defaults),
    },
    lines: [],
  };
};

export function readBudgetForm(p: any, defaults?: BudgetSettingsDefaults): BudgetForm {
  const source = p.document || (p.DocumentJson ? JSON.parse(p.DocumentJson) : { version: 1, projects: [] });
  const allocations = sortPromoAllocations<{ region: string; amount: string }>(
    (p.allocations || []).map((a: any) => ({
      region: String(a.Region || ''),
      amount: a.Amount == null ? '0.00' : Number(a.Amount).toFixed(2),
    })),
  );
  const periodBe = beYear(Number(p.PeriodYear));
  const defaultAb = createDefaultAnnualBudget(periodBe, defaults);
  const savedAb = source.annualBudget;
  let mergedAb: AnnualBudgetConfig = defaultAb;
  if (savedAb && typeof savedAb === 'object') {
    const savedByKey = new Map<string, any>((savedAb.sections || []).map((s: any) => [String(s.key), s]));
    const sections = defaultAb.sections.map(defSec => {
      const hit = savedByKey.get(String(defSec.key));
      if (!hit) return defSec;
      return {
        ...defSec,
        ...hit,
        amount: hit.amount == null ? '0.00' : Number(hit.amount).toFixed(2),
        monthlyLimit: hit.monthlyLimit == null ? null : Number(hit.monthlyLimit).toFixed(2),
        prevYearAmount: hit.prevYearAmount == null ? null : Number(hit.prevYearAmount).toFixed(2),
        months: hit.months ?? defSec.months ?? null,
        supervisor: String(hit.supervisor ?? defSec.supervisor ?? ''),
        note: String(hit.note ?? ''),
      };
    });
    mergedAb = {
      signers: {
        requester: { ...defaultAb.signers.requester, ...(savedAb.signers?.requester || {}) },
        approver: { ...defaultAb.signers.approver, ...(savedAb.signers?.approver || {}) },
        acknowledger: { ...defaultAb.signers.acknowledger, ...(savedAb.signers?.acknowledger || {}) },
      },
      sections,
    };
  }

  const projects = (source.projects || []).map((v: any) => ({
    ...v,
    budgetAmount: String(v.budgetAmount ?? ''),
    netPrice: v.netPrice == null ? '' : String(v.netPrice),
  }));

  return {
    periodYear: periodBe,
    channel: p.Channel || 'ทั่วไป',
    branchPositionCode: p.BranchPositionCode || '',
    title: p.Title || `แผนงบประมาณประจำปี พ.ศ. ${periodBe}`,
    note: p.Note || '',
    assignedReviewerId: String(p.AssignedReviewerId || ''),
    assignedApproverId: String(p.AssignedApproverId || ''),
    allocations: allocations.length > 0 ? allocations : DEFAULT_PROMO_REGIONS.map(region => ({ region, amount: '0.00' })),
    document: {
      version: 1,
      projects,
      annualBudget: mergedAb,
      ...(source.promoBreakdown ? { promoBreakdown: source.promoBreakdown } : {}),
    },
    lines: (p.lines || []).map((l: any) => ({
      projectKey: l.ProjectKey || '',
      region: l.Region,
      category: l.Category,
      itemName: l.ItemName,
      quantity: l.Quantity == null ? '' : String(l.Quantity),
      unitPrice: l.UnitPrice == null ? '' : String(l.UnitPrice),
      amount: String(l.Amount),
      note: l.Note || '',
    })),
  };
}

export function formatReportNumber(value: number | null | undefined, zeroDisplay = '-'): string {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || Math.abs(num) < 0.00005) return zeroDisplay;
  const hasFraction = Math.abs(num - Math.round(num)) >= 0.005;
  return num.toLocaleString('th-TH', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  });
}

export function formatBagMasterLabel(item: { GoodName?: string; ItemName?: string; Brand?: string }): string {
  const raw = String(item.ItemName || item.GoodName || '').trim();
  if (!raw) return '';
  let label = raw
    .replace(/^กระเป๋า(?:\s*กระสอบ)?\s*/i, '')
    .replace(/^สูตร\s*/i, '')
    .trim();
  const brand = String(item.Brand || '').trim();
  if (/ตราปุ๋ยเทพ|ปุ๋ยเทพ/.test(label)) {
    label = label.replace(/ตราปุ๋ยเทพ|ปุ๋ยเทพ/g, '').replace(/\s+/g, ' ').trim();
    if (label && !label.includes('เทพ')) label = `${label} เทพ`;
  } else if (/ตรารถเกษตร|รถเกษตร/.test(label)) {
    label = label.replace(/ตรารถเกษตร|รถเกษตร/g, '').replace(/\s+/g, ' ').trim();
  } else if (brand === 'ตราปุ๋ยเทพ' && label && !label.includes('เทพ')) {
    label = `${label} เทพ`;
  }
  return label || raw;
}

export function parsePromoUnitPrice(
  rawPrice: unknown,
  legacyLabel: unknown,
  fallback: number,
): number {
  if (rawPrice !== undefined && rawPrice !== null && rawPrice !== '') {
    const n = typeof rawPrice === 'number' ? rawPrice : Number(String(rawPrice).replace(/,/g, '').trim());
    if (Number.isFinite(n) && n >= 0) {
      return Math.round(n * 100) / 100;
    }
  }
  if (typeof legacyLabel === 'string' && legacyLabel.trim()) {
    const m = legacyLabel.replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n >= 0) {
        return Math.round(n * 100) / 100;
      }
    }
  }
  return fallback;
}

export function formatPromoUnitPrice(price: number): string {
  const safe = Number.isFinite(price) && price >= 0 ? Math.round(price * 100) / 100 : 0;
  return safe.toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

export function formatPromoUnitPriceLabel(price: number, unit: 'ใบ' | 'ตัว'): string {
  return `ราคาต่อหน่วย (${formatPromoUnitPrice(price)} บาท/${unit})`;
}

export function syncPromoBreakdownAmounts(
  pb: PromoBreakdownConfig,
  regions: string[],
): PromoBreakdownConfig {
  const bagUnitPrice =
    Number.isFinite(Number(pb.bagUnitPrice)) && Number(pb.bagUnitPrice) >= 0
      ? Math.round(Number(pb.bagUnitPrice) * 100) / 100
      : 0;
  const shirtUnitPrice =
    Number.isFinite(Number(pb.shirtUnitPrice)) && Number(pb.shirtUnitPrice) >= 0
      ? Math.round(Number(pb.shirtUnitPrice) * 100) / 100
      : 0;

  const regionKeys = new Set<string>(regions);
  for (const it of pb.bagItems || []) {
    for (const r of Object.keys(it.qtyByRegion || {})) regionKeys.add(r);
  }
  for (const r of Object.keys(pb.shirtQtyByRegion || {})) regionKeys.add(r);
  for (const r of Object.keys(pb.bagAmountByRegion || {})) regionKeys.add(r);
  for (const r of Object.keys(pb.shirtAmountByRegion || {})) regionKeys.add(r);

  const bagAmountByRegion: Record<string, number> = {};
  const shirtAmountByRegion: Record<string, number> = {};
  for (const r of regionKeys) {
    const bagQty = (pb.bagItems || []).reduce((s, it) => s + Number(it.qtyByRegion?.[r] || 0), 0);
    const shirtQty = Number(pb.shirtQtyByRegion?.[r] || 0);
    bagAmountByRegion[r] = Math.round(bagQty * bagUnitPrice * 100) / 100;
    shirtAmountByRegion[r] = Math.round(shirtQty * shirtUnitPrice * 100) / 100;
  }

  return {
    ...pb,
    bagUnitPrice,
    bagUnitPriceLabel: formatPromoUnitPriceLabel(bagUnitPrice, 'ใบ'),
    bagAmountByRegion,
    shirtUnitPrice,
    shirtUnitPriceLabel: formatPromoUnitPriceLabel(shirtUnitPrice, 'ตัว'),
    shirtAmountByRegion,
  };
}

export function createDefaultPromoBreakdown(regions: string[]): PromoBreakdownConfig {
  const zeroMap = () => Object.fromEntries(regions.map(r => [r, 0]));
  return {
    bagSectionSubtitle: 'ขนาด 12x3x17',
    bagUnitPrice: 11,
    bagUnitPriceLabel: formatPromoUnitPriceLabel(11, 'ใบ'),
    bagAmountByRegion: zeroMap(),
    shirtUnitPrice: 37,
    shirtUnitPriceLabel: formatPromoUnitPriceLabel(37, 'ตัว'),
    shirtQtyByRegion: zeroMap(),
    shirtAmountByRegion: zeroMap(),
    bagItems: [],
    salesEvents: [],
    radioByRegion: zeroMap(),
    otherByRegion: zeroMap(),
    remark: '',
  };
}

export function normalizePromoBreakdown(
  raw: Partial<PromoBreakdownConfig> | null | undefined,
  regions: string[],
): PromoBreakdownConfig {
  const base = createDefaultPromoBreakdown(regions);
  if (!raw || typeof raw !== 'object') return base;
  const fillMap = (src?: Record<string, number>) => {
    const out: Record<string, number> = { ...base.bagAmountByRegion };
    for (const [k, v] of Object.entries(src || {})) {
      const n = Number(v || 0);
      out[k] = Number.isFinite(n) && n >= 0 ? n : 0;
    }
    return out;
  };
  const bagUnitPrice = parsePromoUnitPrice(raw.bagUnitPrice, raw.bagUnitPriceLabel, 11);
  const shirtUnitPrice = parsePromoUnitPrice(raw.shirtUnitPrice, raw.shirtUnitPriceLabel, 37);
  return syncPromoBreakdownAmounts(
    {
      bagSectionSubtitle: String(raw.bagSectionSubtitle ?? base.bagSectionSubtitle),
      bagUnitPrice,
      bagUnitPriceLabel: formatPromoUnitPriceLabel(bagUnitPrice, 'ใบ'),
      bagAmountByRegion: fillMap(raw.bagAmountByRegion),
      shirtUnitPrice,
      shirtUnitPriceLabel: formatPromoUnitPriceLabel(shirtUnitPrice, 'ตัว'),
      shirtQtyByRegion: fillMap(raw.shirtQtyByRegion),
      shirtAmountByRegion: fillMap(raw.shirtAmountByRegion),
      bagItems: Array.isArray(raw.bagItems)
        ? raw.bagItems.map(it => ({
            id: String(it.id),
            goodId: it.goodId == null ? null : Number(it.goodId),
            goodCode: String(it.goodCode || ''),
            brand: String(it.brand || ''),
            label: String(it.label || ''),
            isCustom: Boolean(it.isCustom),
            qtyByRegion: fillMap(it.qtyByRegion),
          }))
        : [],
      salesEvents: Array.isArray(raw.salesEvents)
        ? raw.salesEvents.map(ev => ({
            id: String(ev.id),
            region: String(ev.region || ''),
            custId: ev.custId == null ? null : Number(ev.custId),
            custCode: String(ev.custCode || ''),
            custName: String(ev.custName || ''),
            amount: Number.isFinite(Number(ev.amount)) ? Math.max(0, Number(ev.amount)) : 0,
            note: String(ev.note || ''),
          }))
        : [],
      radioByRegion: fillMap(raw.radioByRegion),
      otherByRegion: fillMap(raw.otherByRegion),
      remark: String(raw.remark ?? ''),
    },
    regions,
  );
}

export type PromoRegionTotals = {
  cap: number;
  bagQty: number;
  bagAmount: number;
  shirtQty: number;
  shirtAmount: number;
  eventAmount: number;
  radioAmount: number;
  otherAmount: number;
  total: number;
  remaining: number;
  isOverBudget: boolean;
};

export function computePromoBreakdownSummary(
  pb: PromoBreakdownConfig,
  allocations: { region: string; amount: number }[],
): {
  byRegion: Record<string, PromoRegionTotals>;
  grand: PromoRegionTotals;
  overBudgetRegions: string[];
  hasAnyOverBudget: boolean;
} {
  const byRegion: Record<string, PromoRegionTotals> = {};
  const satang = (n: number) => Math.round(Number(n || 0) * 100);
  const grand: PromoRegionTotals = {
    cap: 0,
    bagQty: 0,
    bagAmount: 0,
    shirtQty: 0,
    shirtAmount: 0,
    eventAmount: 0,
    radioAmount: 0,
    otherAmount: 0,
    total: 0,
    remaining: 0,
    isOverBudget: false,
  };
  const overBudgetRegions: string[] = [];

  for (const alloc of allocations) {
    const r = alloc.region;
    const cap = Number(alloc.amount || 0);
    const bagQty = pb.bagItems.reduce((s, it) => s + Number(it.qtyByRegion[r] || 0), 0);
    const bagAmount = Math.round(bagQty * Number(pb.bagUnitPrice ?? 0) * 100) / 100;
    const shirtQty = Number(pb.shirtQtyByRegion[r] || 0);
    const shirtAmount = Math.round(shirtQty * Number(pb.shirtUnitPrice ?? 0) * 100) / 100;
    const eventAmount = pb.salesEvents
      .filter(ev => ev.region === r)
      .reduce((s, ev) => s + Number(ev.amount || 0), 0);
    const radioAmount = Number(pb.radioByRegion[r] || 0);
    const otherAmount = Number(pb.otherByRegion[r] || 0);
    const totalSatang =
      satang(bagAmount) + satang(shirtAmount) + satang(eventAmount) + satang(radioAmount) + satang(otherAmount);
    const capSatang = satang(cap);
    const total = totalSatang / 100;
    const remaining = (capSatang - totalSatang) / 100;
    const isOverBudget = totalSatang > capSatang;
    if (isOverBudget) overBudgetRegions.push(r);

    byRegion[r] = {
      cap,
      bagQty,
      bagAmount,
      shirtQty,
      shirtAmount,
      eventAmount,
      radioAmount,
      otherAmount,
      total,
      remaining,
      isOverBudget,
    };

    grand.cap += cap;
    grand.bagQty += bagQty;
    grand.bagAmount += bagAmount;
    grand.shirtQty += shirtQty;
    grand.shirtAmount += shirtAmount;
    grand.eventAmount += eventAmount;
    grand.radioAmount += radioAmount;
    grand.otherAmount += otherAmount;
    grand.total = (satang(grand.total) + totalSatang) / 100;
  }

  grand.remaining = (satang(grand.cap) - satang(grand.total)) / 100;
  grand.isOverBudget = overBudgetRegions.length > 0 || satang(grand.total) > satang(grand.cap);

  return {
    byRegion,
    grand,
    overBudgetRegions,
    hasAnyOverBudget: overBudgetRegions.length > 0,
  };
}

export type PromoBagTemplateItem = {
  goodId: number | null;
  goodCode: string;
  brand: string;
  label: string;
  isCustom: boolean;
};

export type PromoCustomerTemplateItem = {
  custId: number | null;
  custCode: string;
  custName: string;
  region: string;
  defaultAmount: number;
};

export type BudgetPromoTemplate = {
  templateId: string | number;
  templateType: 'BAG_SET' | 'CUSTOMER_SET';
  name: string;
  region: string;
  note: string;
  sortOrder?: number;
  meta?: {
    bagSectionSubtitle?: string;
    bagUnitPrice?: number;
    bagUnitPriceLabel?: string;
  };
  items: PromoBagTemplateItem[] | PromoCustomerTemplateItem[];
  updatedAt?: string | null;
  isLocalFallback?: boolean;
};

function parseLeadingFormulaTuple(label: string): number[] | null {
  const m = String(label || '').trim().match(/^(\d+)-(\d+)-(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareBagFormulaLabels(a: string, b: string): number {
  const la = String(a || '').trim();
  const lb = String(b || '').trim();
  const fa = parseLeadingFormulaTuple(la);
  const fb = parseLeadingFormulaTuple(lb);
  if (fa && fb) {
    for (let i = 0; i < 3; i++) {
      if (fa[i] !== fb[i]) return fa[i] - fb[i];
    }
    return la.localeCompare(lb, 'th');
  }
  if (fa && !fb) return -1;
  if (!fa && fb) return 1;
  return la.localeCompare(lb, 'th');
}

export function reorderList<T>(list: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return list;
  }
  const copy = [...list];
  const [moved] = copy.splice(fromIndex, 1);
  copy.splice(toIndex, 0, moved);
  return copy;
}

export type BudgetReportProject = Omit<BudgetProject, 'budgetAmount' | 'netPrice'> & {
  budgetAmount: number | null;
  netPrice: number | null;
};

export function suggestClonedPlanTitle(sourceTitle: string, sourceYear: number, targetYear: number): string {
  const srcBe = String(beYear(Number(sourceYear)));
  const tgtBe = String(beYear(Number(targetYear)));
  const title = String(sourceTitle || '').trim();
  if (title && srcBe && title.includes(srcBe)) {
    return title.split(srcBe).join(tgtBe);
  }
  return `แผนงบประมาณประจำปี พ.ศ. ${tgtBe}`;
}

export function findBudgetPlanSlotConflict(
  plans: any[],
  targetBeYear: number,
  branchPositionCode: string,
  channel: string
): any | null {
  if (!Array.isArray(plans)) return null;
  const tgtBe = beYear(Number(targetBeYear));
  const tgtBranch = String(branchPositionCode || '').trim();
  const tgtChannel = String(channel || 'ทั่วไป').trim() || 'ทั่วไป';
  return (
    plans.find(p => {
      if (!p) return false;
      const pYear = Number(p.periodYear ?? p.PeriodYear);
      const pBranch = String(p.branchPositionCode ?? p.BranchPositionCode ?? '').trim();
      const pChannel = String(p.channel ?? p.Channel ?? 'ทั่วไป').trim() || 'ทั่วไป';
      return beYear(pYear) === tgtBe && pBranch === tgtBranch && pChannel === tgtChannel;
    }) || null
  );
}
