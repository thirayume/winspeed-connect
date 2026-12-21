import { beYear, sortPromoAllocations } from './budgetPlan.ts';
import { DEFAULT_HEADER_CONFIG, type DocHeaderConfig } from './docHeaderSettings.ts';

export interface AnnualBudgetMemoBullet {
  region: string;
  amount: number;
  amountText: string;
  line: string;
}

export interface AnnualBudgetMemoItem {
  no: number;
  key: string;
  text: string;
  bullets?: AnnualBudgetMemoBullet[];
}

export interface AnnualBudgetMemoSigner {
  heading: string;
  nameLine: string;
  titleLine: string;
  companyLine?: string;
}

export interface AnnualBudgetMemoModel {
  planYearBE: number;
  prevYearBE: number;
  prevYearShort: string;
  nextYearBE: number;
  companyNameTh: string;
  companyNameEn: string;
  logoUrl: string;
  footerLineTh: string;
  footerLineEn: string;
  isoStampLabel?: string;
  openingParagraph: string;
  items: AnnualBudgetMemoItem[];
  signers: {
    requester: AnnualBudgetMemoSigner;
    approver: AnnualBudgetMemoSigner;
    acknowledger: AnnualBudgetMemoSigner;
  };
  grandTotal: number;
}

/**
 * Formats Baht values for the official annual approval memo:
 * exact integer amounts omit `.00` (`5,340,000`), fractional amounts keep 2 decimals (`5,340,000.50`).
 */
export function formatMemoAmount(value: number | string | null | undefined): string {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  if (Math.abs(rounded - Math.trunc(rounded)) < 0.005) {
    return Math.trunc(rounded).toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    });
  }
  return rounded.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const THAI_HONORIFIC_PREFIX_RE = /^(?:คุณ|นาย|นางสาว|นาง|ดร\.|ผศ\.|รศ\.|ศ\.)/;

/**
 * Formats slash-delimited supervisor names for the official approval memo,
 * prefixing each name with `คุณ` unless an honorific prefix is already present.
 */
export function formatSupervisorForMemo(raw: string | null | undefined): string {
  const parts = String(raw || '')
    .split('/')
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  return parts
    .map(name => (THAI_HONORIFIC_PREFIX_RE.test(name) ? name : `คุณ${name}`))
    .join(' / ');
}

function parsePlanDocument(plan: any): Record<string, any> {
  if (plan?.document && typeof plan.document === 'object') return plan.document;
  if (typeof plan?.DocumentJson === 'string' && plan.DocumentJson.trim()) {
    try {
      const parsed = JSON.parse(plan.DocumentJson);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

export function buildAnnualBudgetMemoModel(
  plan: any,
  headerConfig: Partial<DocHeaderConfig> = {},
  options?: { isoStampLabel?: string | null },
): AnnualBudgetMemoModel {
  const rawPeriod = Number(plan?.PeriodYear ?? plan?.periodYear);
  const fallbackYear = beYear(new Date().getFullYear());
  const planYearBE = Number.isFinite(rawPeriod) && rawPeriod > 0 ? beYear(rawPeriod) : fallbackYear;
  const prevYearBE = planYearBE - 1;
  const prevYearShort = String(prevYearBE).slice(-2);
  const nextYearBE = planYearBE + 1;

  const doc = parsePlanDocument(plan);
  const annualBudget = doc?.annualBudget || {};
  const rawSections: any[] = Array.isArray(annualBudget?.sections) ? annualBudget.sections : [];
  const secByKey = new Map<string, any>(
    rawSections
      .filter(s => s && typeof s.key === 'string')
      .map(s => [s.key, s]),
  );

  const rawAllocs: any[] = Array.isArray(plan?.allocations) ? plan.allocations : [];
  const sortedAllocs = sortPromoAllocations(rawAllocs);
  const bullets: AnnualBudgetMemoBullet[] = sortedAllocs.map(item => {
    const region = String(item.region ?? item.Region ?? '').trim();
    const amount = Number(item.amount ?? item.Amount ?? 0) || 0;
    const amountText = `${formatMemoAmount(amount)} บาท`;
    return {
      region,
      amount,
      amountText,
      line: `${region} : ${amountText}`,
    };
  });

  const allocSum = bullets.reduce((sum, b) => sum + b.amount, 0);
  const sec1 = secByKey.get('promo_gifts');
  const sec2 = secByKey.get('central_media');
  const sec3 = secByKey.get('inspector_coord');
  const sec4 = secByKey.get('inspector_hospitality');
  const sec5 = secByKey.get('local_police');
  const sec6 = secByKey.get('calendar_newyear');
  const sec7 = secByKey.get('factory_visit');
  const sec8 = secByKey.get('urgent_entertain');

  const sec1Amount = sec1?.amount != null ? Number(sec1.amount) || 0 : allocSum;
  const sec2Amount = Number(sec2?.amount ?? 0) || 0;
  const sec3Amount = Number(sec3?.amount ?? 0) || 0;
  const sec4Amount = Number(sec4?.amount ?? 0) || 0;
  const monthlyLimit =
    Number(sec4?.monthlyLimit) > 0
      ? Number(sec4.monthlyLimit)
      : sec4Amount > 0
        ? sec4Amount / (Number(sec4?.months) || 12)
        : 30000;
  const sec5Amount = Number(sec5?.amount ?? 0) || 0;
  const sec6Amount = Number(sec6?.amount ?? 0) || 0;
  const sec7Amount = Number(sec7?.amount ?? 0) || 0;
  const sec8Amount = Number(sec8?.amount ?? 0) || 0;

  const sup2 = formatSupervisorForMemo(sec2?.supervisor);
  const sup3 = formatSupervisorForMemo(sec3?.supervisor);
  const sup4 = formatSupervisorForMemo(sec4?.supervisor);
  const sup6 = formatSupervisorForMemo(sec6?.supervisor);
  const sup7 = formatSupervisorForMemo(sec7?.supervisor);
  const sup8 = formatSupervisorForMemo(sec8?.supervisor);

  const items: AnnualBudgetMemoItem[] = [
    {
      no: 1,
      key: 'promo_gifts',
      text: `งบทำของแจกของแถมแก่ เกษตรกรผ่านร้านค้า / วิทยุ / งานสนับสนุนหน้าร้านต่างๆ : ${formatMemoAmount(sec1Amount)} บาท ***`,
      bullets,
    },
    {
      no: 2,
      key: 'central_media',
      text: `งบส่วนกลางจัดทำสื่อส่วนกลางต่างๆ : ${formatMemoAmount(sec2Amount)} บาท${sup2 ? ` - ${sup2} กำกับดูแล` : ''}`,
    },
    {
      no: 3,
      key: 'inspector_coord',
      text:
        sec3Amount > 0
          ? `งบค่าใช้จ่าย ประสานงาน สารวัตรเกษตร เขตต่างๆ : ${formatMemoAmount(sec3Amount)} บาท (อ้างอิงปี ${prevYearBE} กรณีเพิ่มเติม ขออนุมัติเป็นกรณีไป)${sup3 ? ` – ${sup3} กำกับดูแล` : ''}`
          : `งบค่าใช้จ่าย ประสานงาน สารวัตรเกษตร เขตต่างๆ : เท่ากับปี ${prevYearBE} (กรณีเพิ่มเติม ขออนุมัติเป็นกรณีไป)${sup3 ? ` – ${sup3} กำกับดูแล` : ''}`,
    },
    {
      no: 4,
      key: 'inspector_hospitality',
      text: `งานรับรองดูแลสารวัตรประจำเขตต่างๆ : ไม่เกิน ${formatMemoAmount(monthlyLimit)} บาท ต่อเดือน${sup4 ? ` - ${sup4} กำกับดูแล` : ''}`,
    },
    {
      no: 5,
      key: 'local_police',
      text: `เงินดูแลตำรวจในท้องที่ : ${formatMemoAmount(sec5Amount)} บาท **`,
    },
    {
      no: 6,
      key: 'calendar_newyear',
      text: `งบปฏิทินและของขวัญปีใหม่ ${nextYearBE} : ${formatMemoAmount(sec6Amount)} บาท${sup6 ? ` - ${sup6}` : ''}`,
    },
    {
      no: 7,
      key: 'factory_visit',
      text: `งบสนับสนุนการเยี่ยมชมโรงงาน : ${formatMemoAmount(sec7Amount)} บาท${sup7 ? ` - ${sup7}` : ''}`,
    },
    {
      no: 8,
      key: 'urgent_entertain',
      text: `งบอื่นๆ กรณีเร่งด่วน หรือ ดูแลเอนเตอร์เทนลูกค้า : ${formatMemoAmount(sec8Amount)} บาท${sup8 ? ` – ${sup8}` : ''}`,
    },
  ];

  const companyNameTh = String(headerConfig?.companyNameTh || DEFAULT_HEADER_CONFIG.companyNameTh).trim();
  const companyNameEn = String(headerConfig?.companyNameEn || DEFAULT_HEADER_CONFIG.companyNameEn).trim();
  const addressTh = String(headerConfig?.addressTh || DEFAULT_HEADER_CONFIG.addressTh).trim();
  const tel = String(headerConfig?.tel || DEFAULT_HEADER_CONFIG.tel).trim();
  const fax = String(headerConfig?.fax || DEFAULT_HEADER_CONFIG.fax).trim();
  const logoUrl = String(headerConfig?.logoUrl || DEFAULT_HEADER_CONFIG.logoUrl || '').trim();

  const footerLineTh = `${addressTh}  โทร : ${tel}  FAX : ${fax}`;
  const footerLineEn = `11th. Fl., Ruamdhanuthai Bldg. 933 Mahachai Road, Pranakorn, Bangkok 10200, Thailand  Tel : ${tel}  FAX : ${fax}`;

  const rawSigners = annualBudget?.signers || {};
  const reqName = String(rawSigners?.requester?.name || '').trim();
  const reqTitle = String(rawSigners?.requester?.title || '').trim();
  const appName = String(rawSigners?.approver?.name || '').trim();
  const appTitle = String(rawSigners?.approver?.title || '').trim();
  const ackName = String(rawSigners?.acknowledger?.name || '').trim();
  const ackTitle = String(rawSigners?.acknowledger?.title || '').trim();

  const grandTotal =
    sec1Amount +
    sec2Amount +
    sec3Amount +
    sec4Amount +
    sec5Amount +
    sec6Amount +
    sec7Amount +
    sec8Amount;

  const isoStampLabel = String(options?.isoStampLabel ?? '').trim() || undefined;

  return {
    planYearBE,
    prevYearBE,
    prevYearShort,
    nextYearBE,
    companyNameTh,
    companyNameEn,
    logoUrl,
    footerLineTh,
    footerLineEn,
    ...(isoStampLabel ? { isoStampLabel } : {}),
    openingParagraph: `ขออนุมัติงบส่งเสริมการขาย โฆษณา ประชาสัมพันธ์ งานเลี้ยง รวมถึง คดีความด้านปุ๋ย ประจำปี ${planYearBE} ( ใช้ตัวเลขเดิมของปี ${prevYearShort} ยกเว้นแต่ ** )`,
    items,
    signers: {
      requester: {
        heading: 'จึงเรียนมาเพื่อพิจารณาอนุมัติ',
        nameLine: reqName ? `( ${reqName} )` : '( ............................................ )',
        titleLine: reqTitle || 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด',
        companyLine: companyNameTh,
      },
      approver: {
        heading: 'ผู้อนุมัติ',
        nameLine: appName ? `( ${appName} )` : `( ${appTitle || 'กรรมการบริหาร'} )`,
        titleLine: appName ? appTitle || 'กรรมการบริหาร ฝ่ายขายและการตลาด' : '',
      },
      acknowledger: {
        heading: 'รับทราบ',
        nameLine: ackName ? `( ${ackName} )` : `( ${ackTitle || 'กรรมการบริหาร'} )`,
        titleLine: ackName ? ackTitle || 'กรรมการบริหาร' : '',
      },
    },
    grandTotal,
  };
}
