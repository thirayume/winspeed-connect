import test from 'node:test';
import assert from 'node:assert/strict';

import {
  shouldShowTripWeighSlipButton,
  isDriftedDraftOrder,
} from '../src/utils/tripWeighSlipGuard.ts';

test('shouldShowTripWeighSlipButton hides for 0 slips and control-ticket-only trips, shows when count > 0', () => {
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: false, weighSlipCount: 0 }), false);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: false, weighSlipCount: null }), false);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: false, weighSlipCount: undefined }), false);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: true, weighSlipCount: 2 }), false);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: true, weighSlipCount: 0 }), false);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: false, weighSlipCount: 1 }), true);
  assert.equal(shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip: false, weighSlipCount: 3 }), true);
});

test('isDriftedDraftOrder detects weighed / WinSpeed-progressed drafts and ignores untouched drafts & non-drafts', () => {
  // Pure untouched draft
  assert.equal(
    isDriftedDraftOrder({
      status: 'DRAFT',
      wghdStatus: null,
      wghdMoveBill: null,
      docStage: { code: 'DRAFT', docType: 0 },
    }),
    false,
  );
  // Registered at scale (status=1) without moveBill is not yet weighed-in/out
  assert.equal(
    isDriftedDraftOrder({
      status: 'DRAFT',
      wghdStatus: 1,
      wghdMoveBill: '',
      docStage: { code: 'BOOKING_WAITING_AI', docType: 103 },
    }),
    false,
  );
  // Group A: Weighed in (wghdStatus = 2) or weighed out (wghdStatus = 3)
  assert.equal(isDriftedDraftOrder({ status: 'DRAFT', wghdStatus: 2 }), true);
  assert.equal(isDriftedDraftOrder({ status: 'DRAFT', wghdStatus: 3 }), true);
  assert.equal(isDriftedDraftOrder({ status: 'DRAFT', wghdMoveBill: '6907347' }), true);
  // Group B: Approved AI or 104+ in WinSpeed
  assert.equal(
    isDriftedDraftOrder({ status: 'DRAFT', docStage: { code: 'BOOKING_APPROVED', docType: 103 } }),
    true,
  );
  assert.equal(
    isDriftedDraftOrder({ status: 'DRAFT', docStage: { code: 'ORDER_ISSUED', docType: 104 } }),
    true,
  );
  assert.equal(
    isDriftedDraftOrder({ status: 'DRAFT', docStage: { code: 'CUSTOM_STAGE', docType: 104 } }),
    true,
  );
  assert.equal(
    isDriftedDraftOrder({ status: 'DRAFT', docStage: { code: 'INVOICED', docType: 107 } }),
    true,
  );
  // Non-draft orders are never flagged as drifted drafts
  assert.equal(isDriftedDraftOrder({ status: 'CONFIRMED', wghdStatus: 3 }), false);
  assert.equal(isDriftedDraftOrder({ status: 'SHIPPED', wghdMoveBill: '6907347' }), false);
  assert.equal(isDriftedDraftOrder(null), false);
});
