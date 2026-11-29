import type { DocStage, SalesOrderWeighingLink } from '../types';

/**
 * Company policy (27 Nov 2026):
 * Any order still at WinSpeed DocuType 103 (DRAFT, PENDING_APPROVAL, CONFIRMED)
 * before issuing a 104 delivery or posting an invoice remains directly editable
 * and cancellable without requiring an unlock approval request.
 */
export function isDirectEditable103(order: {
  status?: string | null;
  docuType?: number | null;
  isWinspeedPosted?: boolean;
  winspeedInvoices?: unknown[];
  docStage?: DocStage | null;
  wghdStatus?: number | null;
  weighingLink?: SalesOrderWeighingLink | null;
} | null | undefined): boolean {
  if (!order) return false;
  if (!['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED'].includes(String(order.status || ''))) return false;
  if (Number(order.wghdStatus || 0) >= 2) return false;
  if (order.weighingLink && ((order.weighingLink.weighedInCount || 0) > 0 || (order.weighingLink.weighedOutCount || 0) > 0)) {
    return false;
  }
  if (Number(order.docuType || 0) === 104) return false;
  if (order.docStage?.docType != null && Number(order.docStage.docType) >= 104) return false;
  if (order.docStage?.code && [
    'BOOKING_ORDERED',
    'ORDER_ISSUED',
    'TICKET_ISSUED',
    'TICKET_CLOSED_WITHOUT_CUT',
    'CUT_PARTLY',
    'CUT_WAITING_INVOICE',
    'INVOICED_PARTLY',
    'INVOICED',
  ].includes(order.docStage.code)) {
    return false;
  }
  if (order.isWinspeedPosted || (order.winspeedInvoices && order.winspeedInvoices.length > 0)) return false;
  return true;
}
