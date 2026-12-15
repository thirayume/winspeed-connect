'use strict';

const NON_CONTROL_PLACEHOLDERS = new Set([
  'ยังไม่ระบุรถ',
  'ไม่ระบุทะเบียนรถ',
  'ไม่ต้องระบุรถ',
]);

const PROMO_CONTROL_TICKET_PRESETS = Object.freeze([
  'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
  'ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)',
  'ตั๋วคุม (ส่งเสริมการขาย)',
  'ตั๋วคุม (ปุ๋ยสนับสนุน)',
]);

const PROMO_CONTROL_TICKET_PATTERN = /ส่งเสริมการขาย|สนับสนุน|รางวัล|คืนเป็นตั๋วปุ๋ย|แปลงทดลอง|ค่าเดินทาง/;

/**
 * Returns true if the plate string represents a promotional zero-price control ticket.
 */
function isPromoControlTicketPlate(plate) {
  return isControlTicketPlate(plate) && PROMO_CONTROL_TICKET_PATTERN.test(String(plate || ''));
}

/**
 * Server-side validation and normalization for promotional zero-price control-ticket bookings.
 * Never trusts client flags alone: validates book K, 0-baht non-giveaway lines, no cut-ticket mixing,
 * and a valid `ตั๋วคุม...` plate up to 100 chars.
 */
function resolvePromoZeroControlTicket({ isPromoZeroControlTicket, soPrefix, truckPlate, lines } = {}) {
  const lineList = Array.isArray(lines) ? lines : [];
  const nonGiveaway = lineList.filter((l) => l && !(l.isGiveaway || l.IsGiveaway));
  const hasDrawnOrTicket = nonGiveaway.some((l) =>
    isCutTicketLine(l) || Boolean(l.isRebateTicket || l.IsRebateTicket)
  );
  const allNonGiveawayZero =
    nonGiveaway.length > 0 &&
    nonGiveaway.every((l) => Number(l.pricePerTon ?? l.PricePerTon ?? 0) === 0);

  const activated =
    Boolean(isPromoZeroControlTicket) ||
    (isPromoControlTicketPlate(truckPlate) && allNonGiveawayZero && !hasDrawnOrTicket);

  if (!activated) {
    return {
      isPromoZeroControlTicket: false,
      truckPlate: String(truckPlate || '').trim() || null,
    };
  }

  if (String(soPrefix || '').trim().toUpperCase() !== 'K') {
    throw Object.assign(
      new Error('ตั๋วคุมส่งเสริมการขาย (0 บาท) ต้องออกภายใต้เล่ม K เท่านั้น'),
      { status: 400, code: 'PROMO_CONTROL_TICKET_BOOK_K_REQUIRED' }
    );
  }

  if (!nonGiveaway.length || !allNonGiveawayZero || hasDrawnOrTicket) {
    throw Object.assign(
      new Error('ตั๋วคุมส่งเสริมการขาย (0 บาท) ต้องมีรายการสินค้าปกติราคา 0 บาท/ตัน และไม่ปนรายการตัดตั๋ว'),
      { status: 400, code: 'PROMO_CONTROL_TICKET_ZERO_PRICE_REQUIRED' }
    );
  }

  let normalizedPlate = String(truckPlate || '').trim();
  if (!normalizedPlate) {
    normalizedPlate = PROMO_CONTROL_TICKET_PRESETS[0];
  }
  if (!isControlTicketPlate(normalizedPlate)) {
    throw Object.assign(
      new Error('ตั๋วคุมส่งเสริมการขายต้องระบุชื่อขึ้นต้นด้วย "ตั๋วคุม"'),
      { status: 400, code: 'PROMO_CONTROL_TICKET_PLATE_REQUIRED' }
    );
  }
  if (normalizedPlate.length > 100) {
    throw Object.assign(
      new Error('ข้อความตั๋วคุมต้องไม่เกิน 100 ตัวอักษร'),
      { status: 400, code: 'PROMO_CONTROL_TICKET_PLATE_TOO_LONG' }
    );
  }

  return {
    isPromoZeroControlTicket: true,
    truckPlate: normalizedPlate,
  };
}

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
  PROMO_CONTROL_TICKET_PRESETS,
  isControlTicketPlate,
  isPromoControlTicketPlate,
  resolvePromoZeroControlTicket,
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
