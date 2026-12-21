export interface TripWeighSlipButtonInput {
  isControlTicketOnlyTrip?: boolean | null;
  weighSlipCount?: number | null;
}

export interface DriftedDraftOrderInput {
  status?: string | null;
  wghdStatus?: number | null;
  wghdMoveBill?: string | null;
  docStage?: {
    code?: string | null;
    docType?: number | null;
  } | null;
}

const DRIFTED_DOC_STAGE_CODES = new Set([
  'BOOKING_APPROVED',
  'BOOKING_ORDERED',
  'ORDER_ISSUED',
  'TICKET_ISSUED',
  'CUT_PARTLY',
  'CUT_WAITING_INVOICE',
  'INVOICED_PARTLY',
  'INVOICED',
]);

/**
 * Show the FM-WH-018 weigh-slip button ONLY for non-control-ticket trips
 * that actually have at least one active weigh slip (`WGHD Status IN (2, 3)`).
 */
export function shouldShowTripWeighSlipButton({
  isControlTicketOnlyTrip,
  weighSlipCount,
}: TripWeighSlipButtonInput): boolean {
  if (isControlTicketOnlyTrip) return false;
  return Number(weighSlipCount || 0) > 0;
}

/**
 * Detects a Sale-App `DRAFT` order whose reserved native WinSpeed 103 (`ReservedSOID`)
 * has already been weighed in Truckscale or approved/progressed in WinSpeed.
 */
export function isDriftedDraftOrder(order?: DriftedDraftOrderInput | null): boolean {
  if (!order) return false;
  if (String(order.status || '') !== 'DRAFT') return false;
  if (Number(order.wghdStatus || 0) >= 2) return true;
  if (Boolean(order.wghdMoveBill && String(order.wghdMoveBill).trim())) return true;
  if (Number(order.docStage?.docType || 0) >= 104) return true;
  if (DRIFTED_DOC_STAGE_CODES.has(String(order.docStage?.code || ''))) return true;
  return false;
}
