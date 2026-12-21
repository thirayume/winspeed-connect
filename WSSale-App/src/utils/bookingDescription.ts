import { isControlTicketPlate } from './plate.ts';
import { isFertilizerGiveaway, isBagGiveawayLine, formatTonTrimmed } from './giveaway.ts';

export type OrderableBillLine = {
  tempId: string;
  lineNo: number;
  isGiveaway?: boolean;
  isFertilizerGiveaway?: boolean;
  isBagGiveaway?: boolean;
  goodGroupId?: number | null;
  unitName?: string | null;
  giveawayUnit?: string | null;
  qtyTon?: number | null;
  qtyBag?: number | null;
  loadSequence?: number;
};

export type BookingDescriptionPreviewLine = {
  goodName?: string | null;
  goodCode?: string | null;
  isGiveaway?: boolean;
  isFertilizerGiveaway?: boolean;
  isBagGiveaway?: boolean;
  goodGroupId?: number | null;
  unitName?: string | null;
  giveawayUnit?: string | null;
  loadSequence?: number | null;
  qtyTon?: number | null;
  qtyBag?: number | null;
  pieceQty?: number | null;
  pricePerTon?: number | null;
  isControlTicketDrawn?: boolean;
  refControlTicketNo?: string | null;
  isCouponDrawn?: boolean;
  couponReservationId?: number | null;
  refCouponDocuNo?: string | null;
  refCouponSourceDocuNo?: string | null;
};

function isOrderableCargoLine(line: {
  isGiveaway?: boolean;
  isFertilizerGiveaway?: boolean;
  isBagGiveaway?: boolean;
  goodGroupId?: number | null;
  unitName?: string | null;
  giveawayUnit?: string | null;
  qtyTon?: number | null;
  qtyBag?: number | null;
}): boolean {
  return !line.isGiveaway || isFertilizerGiveaway(line);
}

export type BookingDescriptionPreviewInput = {
  truckPlate?: string | null;
  isControlTicket?: boolean;
  pSling?: boolean;
  isOwnTruck?: boolean;
  noTruckRequired?: boolean;
  loadInOrder?: boolean;
  lines: BookingDescriptionPreviewLine[];
  billRemark?: string | null;
  tripRemark?: string | null;
  truckRemark?: string | null;
  billLegacyRemark?: string | null;
  controlTicketNo?: string | null;
  refControlTicketNos?: Array<string | null | undefined>;
  rebateDiscountAmt?: number | null;
  netAmount?: number | null;
};

export const BOOKING_DESC_MAX_LINE_LEN = 120;
export const BOOKING_DESC_PRINT_LINE_LIMIT = 3;
const MAX_LINE_LEN = BOOKING_DESC_MAX_LINE_LEN;
const FORMULA_MAX_LEN = 100;
const SHORT_CUT_TICKET_STRIPS = [
  'ปุ๋ยเคมีเชิงผสม',
  'ปุ๋ยเคมี',
  'เชิงผสม',
  'เชิงประกอบ',
  'สูตร ',
  'ตรา',
] as const;
const UNASSIGNED_PLATES = new Set([
  'ยังไม่ระบุรถ',
  'ไม่ระบุทะเบียนรถ',
  'ไม่ต้องระบุรถ',
  'ตั๋วคุม',
]);

/**
 * Exact mirror of SQL wf.fn_ExtractFormulaName (backend/migrations/138_loading_order_formula_name.sql).
 */
export function extractFormulaName(goodName: string): string {
  const name = String(goodName ?? '').trim();
  if (!name) return '';

  const tokens = name.split(/\s+/);
  for (const token of tokens) {
    if (/^[0-9]+-[0-9]+-[0-9]+[0-9-]*$/.test(token)) {
      return token.slice(0, FORMULA_MAX_LEN);
    }
  }

  const fallbackMatch = name.match(/[0-9]+-[0-9]+-[0-9]+\S*/);
  if (fallbackMatch && fallbackMatch[0]) {
    return fallbackMatch[0].slice(0, FORMULA_MAX_LEN);
  }

  return name.slice(0, FORMULA_MAX_LEN);
}

/**
 * Exact mirror of SQL wf.fn_ShortCutTicketGoodName (Migration 315).
 */
export function formatShortCutTicketGoodName(goodName: string): string {
  const original = String(goodName ?? '').trim();
  if (!original) return '';
  let result = original;
  for (const token of SHORT_CUT_TICKET_STRIPS) {
    result = result.split(token).join('');
  }
  result = result.replace(/\s+/g, ' ').trim();
  return result || original;
}

/**
 * Exact mirror of Migration 315 cut-ticket reference grouping (`อ้างอิง I/K (C/D, ...)`).
 */
export function buildCutTicketReferenceText(cutTicketLines: BookingDescriptionPreviewLine[]): string {
  const grouped = new Map<string, { list: string[]; seen: Set<string> }>();
  const orphanTickets: string[] = [];
  const seenOrphans = new Set<string>();

  for (const line of cutTicketLines) {
    if (!line) continue;
    const src = String(line.refCouponSourceDocuNo ?? '').trim();
    const ticket = String(line.refCouponDocuNo ?? '').trim();
    if (!src && !ticket) continue;

    if (src) {
      let entry = grouped.get(src);
      if (!entry) {
        entry = { list: [], seen: new Set<string>() };
        grouped.set(src, entry);
      }
      if (ticket && !entry.seen.has(ticket)) {
        entry.seen.add(ticket);
        entry.list.push(ticket);
      }
    } else if (ticket && !seenOrphans.has(ticket)) {
      seenOrphans.add(ticket);
      orphanTickets.push(ticket);
    }
  }

  const tokens: string[] = [];
  for (const [src, entry] of grouped.entries()) {
    tokens.push(entry.list.length > 0 ? `${src} (${entry.list.join(', ')})` : src);
  }
  for (const ticket of orphanTickets) {
    tokens.push(ticket);
  }

  return tokens.length > 0 ? `อ้างอิง ${tokens.join(', ')}` : '';
}

/**
 * Exact mirror of SQL wf.fn_BookingNoteRows (backend/migrations/137_booking_description_and_rebate.sql).
 */
export function wrapBookingText(text: string, maxLen = MAX_LINE_LEN): string[] {
  const limit = Math.max(1, Math.floor(maxLen));
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ');
  if (!normalized) return [];

  const rows: string[] = [];
  for (const rawPart of normalized.split('\n')) {
    let part = rawPart.trim();
    while (part.length > 0) {
      let cut = part.length;
      if (cut > limit) {
        const window = part.slice(0, limit + 1);
        const spaceIdx = window.lastIndexOf(' ');
        cut = spaceIdx >= 1 && spaceIdx <= limit ? spaceIdx : limit;
      }
      const line = part.slice(0, cut).trimEnd();
      if (line) rows.push(line);
      part = part.slice(cut).trimStart();
    }
  }
  return rows;
}

function formatMoney2(value: number): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function isCutTicketPreviewLine(line: BookingDescriptionPreviewLine): boolean {
  if (!line || line.isGiveaway) return false;
  return Boolean(
    line.isCouponDrawn ||
      line.couponReservationId ||
      line.refCouponDocuNo ||
      line.isControlTicketDrawn ||
      line.refControlTicketNo
  );
}

function formatCleanTon(qty: number | null | undefined): string {
  const num = Number(qty ?? 0);
  if (!Number.isFinite(num)) return '0';
  return num.toFixed(3).replace(/\.?0+$/, '');
}

/**
 * Exact mirror of SQL wf.usp_WriteBookingDescription (Migration 315).
 */
export function buildBookingDescriptionPreview(input: BookingDescriptionPreviewInput): string[] {
  const out: string[] = [];
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const nonGiveaway = lines.filter((l) => !l.isGiveaway);
  const cutTicketLines = nonGiveaway.filter(isCutTicketPreviewLine);
  const isMixedCutTicket = cutTicketLines.length > 0 && cutTicketLines.length < nonGiveaway.length;
  const isPureCutTicket = cutTicketLines.length > 0 && cutTicketLines.length === nonGiveaway.length;

  // Group 1 (Line 1): Truck plate + per-bill flags on one line
  const rawPlate = String(input.truckPlate ?? '').trim();
  const isCtrlTicket = Boolean(input.isControlTicket || isControlTicketPlate(rawPlate));
  const strippedPlate = rawPlate.replace(/\s*\(\s*ตัดตั๋ว\s*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const isUnassigned =
    !isCtrlTicket &&
    (UNASSIGNED_PLATES.has(rawPlate) || UNASSIGNED_PLATES.has(strippedPlate));
  const cleanPlate = isCtrlTicket
    ? (rawPlate || 'ตั๋วคุม')
    : isUnassigned
      ? ''
      : isMixedCutTicket
        ? strippedPlate
        : isPureCutTicket
          ? rawPlate.includes('ตัดตั๋ว')
            ? rawPlate
            : strippedPlate
              ? `${strippedPlate} (ตัดตั๋ว)`
              : ''
          : strippedPlate;
  const group1 = [
    cleanPlate,
    input.pSling ? 'ขึ้นพีสลิง' : '',
    input.isOwnTruck ? 'ลูกค้าติดรถมาเอง' : '',
    input.noTruckRequired && !isCtrlTicket ? 'ไม่ใช้รถบรรทุก' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (group1) {
    out.push(...wrapBookingText(group1, MAX_LINE_LEN));
  }

  // Line 2: Mixed cut-ticket items (+ refText if <= 120), or Pure cut-ticket refText
  const refText = buildCutTicketReferenceText(cutTicketLines);
  let refPlaced = false;
  if (isMixedCutTicket) {
    const mixedItems = cutTicketLines
      .map((ct) => {
        const rawGood = String(ct.goodName ?? ct.goodCode ?? '').trim();
        const shortGood = formatShortCutTicketGoodName(rawGood);
        if (!shortGood) return '';
        return `${shortGood} ${formatCleanTon(ct.qtyTon)} ตัน`;
      })
      .filter(Boolean);
    if (mixedItems.length > 0) {
      const mixedText = `รับพร้อม ${mixedItems.join(', ')} ตัดตั๋ว`;
      if (refText && mixedText.length + 1 + refText.length <= MAX_LINE_LEN) {
        out.push(...wrapBookingText(`${mixedText} ${refText}`, MAX_LINE_LEN));
        refPlaced = true;
      } else {
        out.push(...wrapBookingText(mixedText, MAX_LINE_LEN));
      }
    }
  } else if (isPureCutTicket && refText) {
    out.push(...wrapBookingText(refText, MAX_LINE_LEN));
    refPlaced = true;
  }

  // Secondary Greedy Pack (<= 120 chars joined by ' / ')
  const secondaryParts: string[] = [];

  // 1. Unplaced refText
  if (refText && !refPlaced) {
    secondaryParts.push(refText);
  }

  // 2. Loading order (sale lines + fertilizer giveaway lines, sorted by loadSequence then original index)
  if (input.loadInOrder) {
    const orderedSaleLines = lines
      .map((line, originalIndex) => ({ line, originalIndex }))
      .filter(({ line }) => isOrderableCargoLine(line) && Number(line.loadSequence) > 0)
      .sort((a, b) => {
        const seqDiff = Number(a.line.loadSequence) - Number(b.line.loadSequence);
        return seqDiff !== 0 ? seqDiff : a.originalIndex - b.originalIndex;
      });
    if (orderedSaleLines.length > 0) {
      const seqBody = orderedSaleLines
        .map(({ line }) => {
          const formula = extractFormulaName(line.goodName || line.goodCode || '?') || '?';
          return `${Number(line.loadSequence)}.${formula}`;
        })
        .join(' ');
      secondaryParts.push(`ขึ้นของตามลำดับ ${seqBody}`);
    }
  }

  // 3. Giveaway chunks (chunked to <= 120 chars per chunk, each fed into secondary pack)
  const giftTokens: string[] = [];
  for (const line of lines) {
    if (!line.isGiveaway) continue;
    const name = String(line.goodName ?? '').trim();
    if (isFertilizerGiveaway(line)) {
      const rawTon = Number(line.qtyTon ?? line.pieceQty ?? 0);
      const ton = Number.isFinite(rawTon) && rawTon > 0 ? rawTon : 0;
      const token = `${name}${ton > 0 ? ` ${formatTonTrimmed(ton)} ตัน` : ''}`.trim();
      if (token) giftTokens.push(token);
    } else {
      const rawPieces = Number(line.pieceQty ?? line.qtyTon ?? line.qtyBag ?? 0);
      const pieces = Number.isFinite(rawPieces) && rawPieces > 0 ? rawPieces : 0;
      const unit = isBagGiveawayLine(line) ? 'ใบ' : 'ชิ้น';
      const token = `${name}${pieces > 0 ? ` ${pieces} ${unit}` : ''}`.trim();
      if (token) giftTokens.push(token);
    }
  }
  if (giftTokens.length > 0) {
    let giftBuf = '';
    for (const token of giftTokens) {
      if (!giftBuf) {
        giftBuf = `ของแถม: ${token}`;
      } else if (giftBuf.length + 2 + token.length <= MAX_LINE_LEN) {
        giftBuf = `${giftBuf}, ${token}`;
      } else {
        secondaryParts.push(giftBuf);
        giftBuf = `ของแถม: ${token}`;
      }
    }
    if (giftBuf) {
      secondaryParts.push(giftBuf);
    }
  }

  // 4. Each unique remark (billRemark, tripRemark, truckRemark, billLegacyRemark)
  const seenRemarks = new Set<string>();
  for (const rawNote of [
    input.billRemark,
    input.tripRemark,
    input.truckRemark,
    input.billLegacyRemark,
  ]) {
    const trimmed = String(rawNote ?? '').trim();
    if (trimmed && !seenRemarks.has(trimmed)) {
      seenRemarks.add(trimmed);
      secondaryParts.push(trimmed);
    }
  }

  // 5. Rebate summary
  const rebate = Number(input.rebateDiscountAmt ?? 0);
  if (Number.isFinite(rebate) && rebate > 0) {
    const computedNet =
      input.netAmount != null
        ? Number(input.netAmount)
        : lines.reduce(
            (sum, l) =>
              sum +
              (l.isGiveaway || l.isControlTicketDrawn || l.isCouponDrawn
                ? 0
                : (Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0)),
            0
          );
    const full = Number.isFinite(computedNet) ? computedNet : 0;
    const remaining = full - rebate;
    secondaryParts.push(
      `หักรีเบท = ${formatMoney2(rebate)} บาท  คงเหลือชำระ = ${formatMoney2(remaining)} บาท`
    );
  }

  let packBuf = '';
  for (const part of secondaryParts) {
    if (!part) continue;
    if (!packBuf) {
      packBuf = part;
    } else if (packBuf.length + 3 + part.length <= MAX_LINE_LEN) {
      packBuf = `${packBuf} / ${part}`;
    } else {
      out.push(...wrapBookingText(packBuf, MAX_LINE_LEN));
      packBuf = part;
    }
  }
  if (packBuf) {
    out.push(...wrapBookingText(packBuf, MAX_LINE_LEN));
  }

  // Standalone Control Ticket (mirrors wf.usp_WriteControlTicketRemark -> wf.usp_AppendBookingText at 100 chars)
  const headerTicket = String(input.controlTicketNo ?? '').trim();
  if (headerTicket) {
    out.push(...wrapBookingText(`ตั๋วคุม ${headerTicket}`, 100));
  } else {
    const ticketSet = new Set<string>();
    for (const ref of input.refControlTicketNos ?? []) {
      const trimmed = String(ref ?? '').trim();
      if (trimmed) ticketSet.add(trimmed);
    }
    for (const line of lines) {
      const trimmed = String(line.refControlTicketNo ?? '').trim();
      if (trimmed) ticketSet.add(trimmed);
    }
    if (ticketSet.size > 0) {
      const sortedTickets = Array.from(ticketSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      out.push(...wrapBookingText(`ตั๋วคุม ${sortedTickets.join(', ')}`, 100));
    }
  }

  return out;
}

/**
 * Renumbers lineNo = 1..N top-to-bottom.
 * When loadInOrder is true, sets loadSequence = 1..saleCount on sale lines only;
 * giveaway lines ALWAYS have loadSequence = undefined.
 */
export function syncBillLineOrder<T extends OrderableBillLine>(
  lines: T[],
  loadInOrder: boolean
): T[] {
  let saleSeq = 0;
  return lines.map((line, idx) => ({
    ...line,
    lineNo: idx + 1,
    loadSequence: isOrderableCargoLine(line) && loadInOrder ? ++saleSeq : undefined,
  }));
}

/**
 * Normalizes hydrated Edit SO / Quotation lines so that when loadInOrder is true,
 * sale lines (and ton-based fertilizer giveaways) respect any existing loadSequence order
 * and become contiguous 1..count, while piece/bag giveaway lines always have loadSequence = undefined.
 */
export function normalizeHydratedBillLines<T extends OrderableBillLine>(
  lines: T[],
  loadInOrder: boolean
): T[] {
  if (!loadInOrder) {
    return syncBillLineOrder(lines, false);
  }
  const sortedSaleLines = lines
    .map((line, originalIndex) => ({ line, originalIndex }))
    .filter(({ line }) => isOrderableCargoLine(line))
    .sort((a, b) => {
      const aSeq = Number(a.line.loadSequence);
      const bSeq = Number(b.line.loadSequence);
      const aKey = Number.isFinite(aSeq) && aSeq > 0 ? aSeq : Number.MAX_SAFE_INTEGER;
      const bKey = Number.isFinite(bSeq) && bSeq > 0 ? bSeq : Number.MAX_SAFE_INTEGER;
      return aKey !== bKey ? aKey - bKey : a.originalIndex - b.originalIndex;
    })
    .map(({ line }) => line);

  let saleCursor = 0;
  const reordered = lines.map(line => (!isOrderableCargoLine(line) ? line : sortedSaleLines[saleCursor++]));
  return syncBillLineOrder(reordered, true);
}

/**
 * Moves a bill line from fromIndex to toIndex and re-syncs lineNo and loadSequence.
 */
export function moveBillLine<T extends OrderableBillLine>(
  lines: T[],
  fromIndex: number,
  toIndex: number,
  loadInOrder: boolean
): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= lines.length ||
    toIndex < 0 ||
    toIndex >= lines.length ||
    fromIndex === toIndex
  ) {
    return syncBillLineOrder(lines, loadInOrder);
  }
  const next = [...lines];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return syncBillLineOrder(next, loadInOrder);
}

/**
 * Moves a sale line (identified by tempId) to the slot of the targetSeq-th orderable line
 * (clamped 1..saleCount) and re-syncs lineNo and loadSequence.
 */
export function moveSaleLineToLoadSequence<T extends OrderableBillLine>(
  lines: T[],
  tempId: string,
  targetSeq: number,
  loadInOrder: boolean
): T[] {
  const fromIndex = lines.findIndex(l => l.tempId === tempId);
  if (fromIndex < 0 || !isOrderableCargoLine(lines[fromIndex])) {
    return syncBillLineOrder(lines, loadInOrder);
  }
  const saleIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isOrderableCargoLine(lines[i])) saleIndices.push(i);
  }
  if (saleIndices.length <= 1) {
    return syncBillLineOrder(lines, loadInOrder);
  }
  const clampedSeq = Math.max(1, Math.min(saleIndices.length, Math.trunc(targetSeq) || 1));
  const targetIndex = saleIndices[clampedSeq - 1];
  return moveBillLine(lines, fromIndex, targetIndex, loadInOrder);
}
