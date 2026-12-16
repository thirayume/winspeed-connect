import type { SaleOwnerSummary } from '../types';

export type SaleOwnerLike = {
  userId?: number | null;
  empId?: number | null;
  empCode?: string | null;
  displayName?: string | null;
  salesUserId?: number | null;
  salesName?: string | null;
  salesEmpCode?: string | null;
};

export type FallbackCreatorInput = {
  userId?: number | null;
  empId?: number | null;
  empCode?: string | null;
  displayName?: string | null;
} | null;

export type SaleOwnersSummaryResult = {
  text: string | null;
  isMultiple: boolean;
  count: number;
  names: string[];
};

export type MeaningfulUpdateInput = {
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  createdByUserId?: number | null;
  updatedByUserId?: number | null;
  createdByName?: string | null;
  updatedByName?: string | null;
};

function cleanName(value: string | null | undefined): string {
  return String(value ?? '').trim();
}

function normalizePositiveId(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function ownerDedupKey(item: SaleOwnerSummary): string {
  const uid = normalizePositiveId(item.userId);
  if (uid !== null) return `u:${uid}`;
  const eid = normalizePositiveId(item.empId);
  if (eid !== null) return `e:${eid}`;
  return `n:${item.displayName.toLowerCase()}`;
}

/**
 * Deduplicate sale owners from either pre-built SaleOwnerSummary[] or bill/order objects,
 * preserving first-seen order and falling back to fallbackCreator only when no owner exists.
 */
export function deriveSaleOwners(
  ordersOrOwners: ReadonlyArray<SaleOwnerLike | null | undefined> | null | undefined,
  fallbackCreator?: FallbackCreatorInput,
): SaleOwnerSummary[] {
  const seen = new Set<string>();
  const result: SaleOwnerSummary[] = [];

  for (const raw of ordersOrOwners || []) {
    if (!raw) continue;
    const displayName = cleanName(raw.displayName ?? raw.salesName);
    if (!displayName) continue;
    const normalized: SaleOwnerSummary = {
      userId: normalizePositiveId(raw.userId ?? raw.salesUserId),
      empId: normalizePositiveId(raw.empId),
      empCode: cleanName(raw.empCode ?? raw.salesEmpCode) || null,
      displayName,
    };
    const key = ownerDedupKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }

  if (result.length === 0 && fallbackCreator) {
    const fallbackName = cleanName(fallbackCreator.displayName);
    if (fallbackName) {
      result.push({
        userId: normalizePositiveId(fallbackCreator.userId),
        empId: normalizePositiveId(fallbackCreator.empId),
        empCode: cleanName(fallbackCreator.empCode) || null,
        displayName: fallbackName,
      });
    }
  }

  return result;
}

/**
 * Format deduplicated sale owners into a concise label:
 * - 0 owners -> { text: null, isMultiple: false, count: 0, names: [] }
 * - 1 owner  -> { text: "<name>", isMultiple: false, count: 1, names: ["<name>"] }
 * - N owners -> { text: "หลายผู้ขาย (N)", isMultiple: true, count: N, names: [...] }
 */
export function formatSaleOwnersSummary(
  owners: ReadonlyArray<SaleOwnerSummary | null | undefined> | null | undefined,
): SaleOwnersSummaryResult {
  const deduped = deriveSaleOwners(owners);
  const names = deduped.map(o => o.displayName);
  if (names.length === 0) {
    return { text: null, isMultiple: false, count: 0, names: [] };
  }
  if (names.length === 1) {
    return { text: names[0], isMultiple: false, count: 1, names };
  }
  return {
    text: `หลายผู้ขาย (${names.length})`,
    isMultiple: true,
    count: names.length,
    names,
  };
}

/**
 * Returns true when the record creator differs from the designated sale owner
 * (i.e. created on behalf of a salesperson / "สร้างแทน").
 */
export function isCreatedOnBehalf(
  salesUserId?: number | null,
  createdByUserId?: number | null,
  salesName?: string | null,
  createdByName?: string | null,
): boolean {
  const sId = normalizePositiveId(salesUserId);
  const cId = normalizePositiveId(createdByUserId);
  if (sId !== null && cId !== null) {
    return sId !== cId;
  }
  const sName = cleanName(salesName).toLowerCase();
  const cName = cleanName(createdByName).toLowerCase();
  if (sName && cName) {
    return sName !== cName;
  }
  return false;
}

function toEpochMs(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Suppresses redundant "แก้ไขล่าสุด" rows when no update happened after initial creation:
 * - false when updatedByName or updatedAt is missing
 * - false when the updater is the same user as the creator and |updatedAt - createdAt| <= 2000ms
 */
export function hasMeaningfulUpdate(input: MeaningfulUpdateInput): boolean {
  const updName = cleanName(input.updatedByName);
  if (!updName || !input.updatedAt) return false;

  const updMs = toEpochMs(input.updatedAt);
  if (updMs === null) return false;

  const creMs = toEpochMs(input.createdAt);
  if (creMs === null) return true;

  const creId = normalizePositiveId(input.createdByUserId);
  const updId = normalizePositiveId(input.updatedByUserId);
  const creName = cleanName(input.createdByName).toLowerCase();

  const sameUser =
    creId !== null && updId !== null
      ? creId === updId
      : Boolean(creName) && creName === updName.toLowerCase();

  if (sameUser && Math.abs(updMs - creMs) <= 2000) {
    return false;
  }
  return true;
}

/**
 * Formats a primary user display name with an optional Access-As actor attribution:
 * "<name>" or "<name> (โดย <actorName>)" when actorName differs from name.
 */
export function formatTraceActorLabel(
  name?: string | null,
  actorName?: string | null,
): string {
  const primary = cleanName(name);
  const actor = cleanName(actorName);
  if (!primary) return actor || '';
  if (!actor || actor.toLowerCase() === primary.toLowerCase()) {
    return primary;
  }
  return `${primary} (โดย ${actor})`;
}

const EMP_SOURCE_LABELS: Record<string, string> = {
  CUSTOMER_PRIMARY_OVER_ACCESS_AS: 'ประจำลูกค้า (แทน Access As)',
  CUSTOMER_PRIMARY_FALLBACK: 'ประจำลูกค้า',
  ACCESS_AS_SALES: 'ผู้ขาย Access As',
  ON_BEHALF_SALES: 'สร้างแทนผู้ขายประจำลูกค้า',
  ACCESS_AS_SALES_FALLBACK: 'ผู้ขาย Access As',
  ON_BEHALF_SALES_FALLBACK: 'ผู้ขายที่ระบุแทน',
  UNRESOLVED: 'ไม่พบใน EMSales',
};

export function formatEmpIdSourceLabel(source?: string | null): string | null {
  const key = cleanName(source).toUpperCase();
  if (!key || key === 'SELF_SALES') return null;
  return EMP_SOURCE_LABELS[key] || null;
}
