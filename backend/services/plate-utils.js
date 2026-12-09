'use strict';

const NON_CONTROL_PLACEHOLDERS = new Set([
  'ยังไม่ระบุรถ',
  'ไม่ระบุทะเบียนรถ',
  'ไม่ต้องระบุรถ',
]);

/**
 * Returns true if the plate string represents a control ticket (ตั๋วคุม),
 * including legacy WinSpeed suffixes such as:
 * - "ตั๋วคุม"
 * - "ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)"
 * - "ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)"
 * - "ตั๋วคุม (ชุดที่1)"
 */
function isControlTicketPlate(plate) {
  const s = String(plate || '').trim();
  return s.startsWith('ตั๋วคุม');
}

/**
 * Returns true if the plate is empty or a non-vehicle placeholder / control ticket.
 */
function isPlaceholderPlate(plate) {
  const s = String(plate || '').trim();
  return !s || NON_CONTROL_PLACEHOLDERS.has(s) || isControlTicketPlate(s);
}

/**
 * Removes trailing or embedded "(ตัดตั๋ว)" annotations used by WinSpeed legacy conventions.
 */
function stripCutTicketSuffix(plate) {
  return String(plate || '')
    .replace(/\s*\(\s*ตัดตั๋ว\s*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Appends " (ตัดตั๋ว)" to a real truck plate when the bill/trip draws coupons or tickets,
 * matching WinSpeed's native convention while respecting column length limits (default 30 chars).
 */
function formatCutTicketPlate(plate, hasCutTicket, maxLen = 30) {
  const trimmed = String(plate || '').trim();
  if (!hasCutTicket || !trimmed || isPlaceholderPlate(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes('ตัดตั๋ว')) {
    return trimmed.slice(0, maxLen);
  }
  const withSpace = `${trimmed} (ตัดตั๋ว)`;
  if (withSpace.length <= maxLen) {
    return withSpace;
  }
  const withoutSpace = `${trimmed}(ตัดตั๋ว)`;
  if (withoutSpace.length <= maxLen) {
    return withoutSpace;
  }
  return trimmed.slice(0, maxLen);
}

/**
 * Returns true if the line draws from an existing coupon or control ticket
 * (excluding giveaways and rebate-ticket promo lines).
 */
function isCutTicketLine(l) {
  if (!l || l.isGiveaway || l.IsGiveaway) return false;
  return Boolean(
    l.isCouponDrawn ||
      l.IsCouponDrawn ||
      l.couponReservationId ||
      l.CouponReservationId ||
      l.refCouponDocuNo ||
      l.RefCouponDocuNo ||
      l.isControlTicketDrawn ||
      l.IsControlTicketDrawn ||
      l.refControlTicketNo ||
      l.RefControlTicketNo
  );
}

/**
 * Checks whether any non-giveaway order line draws from a coupon, control ticket, or rebate ticket.
 */
function hasCutTicketLines(lines) {
  if (!Array.isArray(lines)) return false;
  return lines.some((l) => {
    if (!l || l.isGiveaway || l.IsGiveaway) return false;
    return isCutTicketLine(l) || Boolean(l.isRebateTicket || l.IsRebateTicket);
  });
}

/**
 * Returns true only when the bill has non-giveaway lines and EVERY non-giveaway line
 * is a cut-ticket line (pure cut-ticket bill, 0 paid purchase lines).
 * Mixed purchase + cut-ticket bills return false (they use a plain plate + remark).
 */
function isPureCutTicketLines(lines) {
  if (!Array.isArray(lines)) return false;
  const nonGiveaway = lines.filter((l) => l && !l.isGiveaway && !l.IsGiveaway);
  return nonGiveaway.length > 0 && nonGiveaway.every(isCutTicketLine);
}

/**
 * Returns true when the bill mixes at least one commercial/paid/rebate-ticket line
 * with at least one cut-ticket line.
 */
function isMixedCutTicketLines(lines) {
  if (!Array.isArray(lines)) return false;
  const nonGiveaway = lines.filter((l) => l && !l.isGiveaway && !l.IsGiveaway);
  return nonGiveaway.some(isCutTicketLine) && nonGiveaway.some((l) => !isCutTicketLine(l));
}

/**
 * Formats a truck plate according to WinSpeed convention:
 * - Pure cut-ticket bill -> "<plate> (ตัดตั๋ว)"
 * - Paid or mixed purchase + cut-ticket bill -> plain plate (strips any stale "(ตัดตั๋ว)")
 */
function formatPlateForBillLines(plate, lines, maxLen = 30) {
  const trimmed = String(plate || '').trim();
  if (!trimmed || isPlaceholderPlate(trimmed)) {
    return trimmed;
  }
  const plain = stripCutTicketSuffix(trimmed);
  if (isPureCutTicketLines(lines)) {
    return formatCutTicketPlate(plain, true, maxLen);
  }
  return plain.slice(0, maxLen);
}

/** SQL condition matching all control-ticket plate variants (`LIKE N'ตั๋วคุม%'`). */
function isControlTicketPlateSql(expr) {
  return `LTRIM(RTRIM(ISNULL(${expr}, N''))) LIKE N'ตั๋วคุม%'`;
}

/** SQL condition excluding all control-ticket plate variants (`NOT LIKE N'ตั๋วคุม%'`). */
function notControlTicketPlateSql(expr) {
  return `LTRIM(RTRIM(ISNULL(${expr}, N''))) NOT LIKE N'ตั๋วคุม%'`;
}

module.exports = {
  NON_CONTROL_PLACEHOLDERS,
  isControlTicketPlate,
  isPlaceholderPlate,
  stripCutTicketSuffix,
  formatCutTicketPlate,
  isCutTicketLine,
  hasCutTicketLines,
  isPureCutTicketLines,
  isMixedCutTicketLines,
  formatPlateForBillLines,
  isControlTicketPlateSql,
  notControlTicketPlateSql,
};
