export type OrderableBillLine = {
  tempId: string;
  lineNo: number;
  isGiveaway?: boolean;
  loadSequence?: number;
};

export type BookingDescriptionPreviewLine = {
  goodName?: string | null;
  goodCode?: string | null;
  isGiveaway?: boolean;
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
};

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

const MAX_LINE_LEN = 100;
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
      return token.slice(0, MAX_LINE_LEN);
    }
  }

  const fallbackMatch = name.match(/[0-9]+-[0-9]+-[0-9]+\S*/);
  if (fallbackMatch && fallbackMatch[0]) {
    return fallbackMatch[0].slice(0, MAX_LINE_LEN);
  }

  return name.slice(0, MAX_LINE_LEN);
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
 * Exact mirror of SQL wf.usp_WriteBookingDescription (Migration 312).
 */
export function buildBookingDescriptionPreview(input: BookingDescriptionPreviewInput): string[] {
  const out: string[] = [];
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const nonGiveaway = lines.filter((l) => !l.isGiveaway);
  const cutTicketLines = nonGiveaway.filter(isCutTicketPreviewLine);
  const isMixedCutTicket = cutTicketLines.length > 0 && cutTicketLines.length < nonGiveaway.length;
  const isPureCutTicket = cutTicketLines.length > 0 && cutTicketLines.length === nonGiveaway.length;

  // Group 1: Truck plate + per-bill flags on one line
  const rawPlate = String(input.truckPlate ?? '').trim();
  const strippedPlate = rawPlate.replace(/\s*\(\s*ตัดตั๋ว\s*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const cleanPlate =
    input.isControlTicket || UNASSIGNED_PLATES.has(rawPlate) || UNASSIGNED_PLATES.has(strippedPlate)
      ? ''
      : isPureCutTicket
        ? rawPlate.includes('ตัดตั๋ว')
          ? rawPlate
          : `${strippedPlate} (ตัดตั๋ว)`.trim()
        : strippedPlate;
  const group1 = [
    cleanPlate,
    input.pSling ? 'ขึ้นพีสลิง' : '',
    input.isOwnTruck ? 'ลูกค้าติดรถมาเอง' : '',
    input.noTruckRequired ? 'ไม่ใช้รถบรรทุก' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (group1) {
    out.push(...wrapBookingText(group1, MAX_LINE_LEN));
  }

  // Group 1b: Mixed purchase + cut-ticket lines (mirrors WinSpeed 'รับพร้อม <สินค้า> <จำนวน> ตัน ตัดตั๋ว')
  if (isMixedCutTicket) {
    for (const ct of cutTicketLines) {
      const goodName = String(ct.goodName ?? ct.goodCode ?? '').trim();
      if (!goodName) continue;
      const lineText = `รับพร้อม ${goodName} ${formatCleanTon(ct.qtyTon)} ตัน ตัดตั๋ว`;
      out.push(...wrapBookingText(lineText, MAX_LINE_LEN));
    }
  }

  // Group 2: Loading order (sale lines only, sorted by loadSequence then original index)
  if (input.loadInOrder) {
    const orderedSaleLines = lines
      .map((line, originalIndex) => ({ line, originalIndex }))
      .filter(({ line }) => !line.isGiveaway && Number(line.loadSequence) > 0)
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
      out.push(...wrapBookingText(`ขึ้นของตามลำดับ ${seqBody}`, MAX_LINE_LEN));
    }
  }

  // Group 3: Deduplicated non-empty remarks joined by ' / '
  const seenRemarks = new Set<string>();
  const uniqueRemarks: string[] = [];
  for (const rawNote of [
    input.billRemark,
    input.tripRemark,
    input.truckRemark,
    input.billLegacyRemark,
  ]) {
    const trimmed = String(rawNote ?? '').trim();
    if (trimmed && !seenRemarks.has(trimmed)) {
      seenRemarks.add(trimmed);
      uniqueRemarks.push(trimmed);
    }
  }
  if (uniqueRemarks.length > 0) {
    out.push(...wrapBookingText(uniqueRemarks.join(' / '), MAX_LINE_LEN));
  }

  // Control ticket (standalone line, never merged with remarks)
  const headerTicket = String(input.controlTicketNo ?? '').trim();
  if (headerTicket) {
    out.push(...wrapBookingText(`ตั๋วคุม ${headerTicket}`, MAX_LINE_LEN));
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
      out.push(...wrapBookingText(`ตั๋วคุม ${sortedTickets.join(', ')}`, MAX_LINE_LEN));
    }
  }

  // Group 4: Giveaways greedily packed into <= 100-char lines
  const giftTokens: string[] = [];
  for (const line of lines) {
    if (!line.isGiveaway) continue;
    const name = String(line.goodName ?? '').trim();
    const rawPieces = Number(line.pieceQty ?? line.qtyTon ?? line.qtyBag ?? 0);
    const pieces = Number.isFinite(rawPieces) && rawPieces > 0 ? rawPieces : 0;
    const token = `${name}${pieces > 0 ? ` ${pieces} ชิ้น` : ''}`.trim();
    if (token) giftTokens.push(token);
  }
  if (giftTokens.length > 0) {
    let giftBuf = '';
    for (const token of giftTokens) {
      if (!giftBuf) {
        giftBuf = `ของแถม: ${token}`;
      } else if (giftBuf.length + 2 + token.length <= MAX_LINE_LEN) {
        giftBuf = `${giftBuf}, ${token}`;
      } else {
        out.push(...wrapBookingText(giftBuf, MAX_LINE_LEN));
        giftBuf = `ของแถม: ${token}`;
      }
    }
    if (giftBuf) {
      out.push(...wrapBookingText(giftBuf, MAX_LINE_LEN));
    }
  }

  // Group 5: Rebate summary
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
    const rebateLine = `หักรีเบท = ${formatMoney2(rebate)} บาท  คงเหลือชำระ = ${formatMoney2(remaining)} บาท`;
    out.push(...wrapBookingText(rebateLine, MAX_LINE_LEN));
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
    loadSequence: !line.isGiveaway && loadInOrder ? ++saleSeq : undefined,
  }));
}

/**
 * Normalizes hydrated Edit SO / Quotation lines so that when loadInOrder is true,
 * sale lines respect any existing loadSequence order and become contiguous 1..saleCount,
 * while giveaway lines always have loadSequence = undefined.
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
    .filter(({ line }) => !line.isGiveaway)
    .sort((a, b) => {
      const aSeq = Number(a.line.loadSequence);
      const bSeq = Number(b.line.loadSequence);
      const aKey = Number.isFinite(aSeq) && aSeq > 0 ? aSeq : Number.MAX_SAFE_INTEGER;
      const bKey = Number.isFinite(bSeq) && bSeq > 0 ? bSeq : Number.MAX_SAFE_INTEGER;
      return aKey !== bKey ? aKey - bKey : a.originalIndex - b.originalIndex;
    })
    .map(({ line }) => line);

  let saleCursor = 0;
  const reordered = lines.map(line => (line.isGiveaway ? line : sortedSaleLines[saleCursor++]));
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
 * Moves a sale line (identified by tempId) to the slot of the targetSeq-th sale line
 * (clamped 1..saleCount) and re-syncs lineNo and loadSequence.
 */
export function moveSaleLineToLoadSequence<T extends OrderableBillLine>(
  lines: T[],
  tempId: string,
  targetSeq: number,
  loadInOrder: boolean
): T[] {
  const fromIndex = lines.findIndex(l => l.tempId === tempId);
  if (fromIndex < 0 || lines[fromIndex].isGiveaway) {
    return syncBillLineOrder(lines, loadInOrder);
  }
  const saleIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].isGiveaway) saleIndices.push(i);
  }
  if (saleIndices.length <= 1) {
    return syncBillLineOrder(lines, loadInOrder);
  }
  const clampedSeq = Math.max(1, Math.min(saleIndices.length, Math.trunc(targetSeq) || 1));
  const targetIndex = saleIndices[clampedSeq - 1];
  return moveBillLine(lines, fromIndex, targetIndex, loadInOrder);
}
