const NON_CONTROL_PLACEHOLDERS = new Set([
  'ยังไม่ระบุรถ',
  'ไม่ระบุทะเบียนรถ',
  'ไม่ต้องระบุรถ',
]);

export const PROMO_CONTROL_TICKET_PRESETS = [
  'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
  'ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)',
  'ตั๋วคุม (ส่งเสริมการขาย)',
  'ตั๋วคุม (ปุ๋ยสนับสนุน)',
] as const;

const PROMO_CONTROL_TICKET_PATTERN = /ส่งเสริมการขาย|สนับสนุน|รางวัล|คืนเป็นตั๋วปุ๋ย|แปลงทดลอง|ค่าเดินทาง/;

/**
 * Returns true for any control-ticket plate, including WinSpeed suffixes such as
 * "ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)" or "ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)".
 */
export function isControlTicketPlate(plate?: string | null): boolean {
  const s = String(plate || '').trim();
  return s.startsWith('ตั๋วคุม');
}

/**
 * Returns true for promotional zero-price control-ticket plates.
 */
export function isPromoControlTicketPlate(plate?: string | null): boolean {
  return isControlTicketPlate(plate) && PROMO_CONTROL_TICKET_PATTERN.test(String(plate || ''));
}

/**
 * Returns true if the string is a real vehicle registration plate (not empty, placeholder, or control ticket).
 */
export function isRealTruckPlate(plate?: string | null): boolean {
  const s = String(plate || '').trim();
  return Boolean(s && !NON_CONTROL_PLACEHOLDERS.has(s) && !isControlTicketPlate(s));
}

/**
 * Strips "(ตัดตั๋ว)" legacy annotation from a truck plate for grouping and display comparisons.
 */
export function stripCutTicketSuffix(plate?: string | null): string {
  return String(plate || '')
    .replace(/\s*\(\s*ตัดตั๋ว\s*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes a truck plate string into a canonical grouping key so bills with "70-1234"
 * and "70-1234 (ตัดตั๋ว)" stay in the same trip group.
 */
export function normalizePlateForGroup(plate?: string | null): string {
  const raw = String(plate || '').trim();
  if (!raw) return '';
  if (isControlTicketPlate(raw)) return raw;
  return stripCutTicketSuffix(raw).replace(/\s+/g, '').toLowerCase();
}
