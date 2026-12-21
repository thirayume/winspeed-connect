'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let currentNativeHeaderRow = null;
let currentChild104Rows = [];
let currentWghdRow = null;
let currentDraftRow = null;
let currentDraftLines = [];
let currentTripRow = null;
let currentWeighSlipIds = [];
let executedProcs = [];

const dbHarness = h.installDbStub(({ kind, text, proc }) => {
  if (kind === 'proc' && proc) {
    executedProcs.push(proc);
    return { recordset: [], output: {} };
  }

  // Column checks (do NOT hijack role-profiles PolicySchemaMissing probe or SELECT FROM wf.SalesOrder)
  if (!text.includes('PolicySchemaMissing') && !/FROM wf\.SalesOrder\b/i.test(text) && (/COL_LENGTH\s*\(/i.test(text) || /sys\.columns/i.test(text))) {
    return [{ HasCol: 1, cnt: 1, ColExists: 1, col_len: 4, hasCol: 1 }];
  }
  if (/OBJECT_ID\s*\(\s*'wf\.sp_SyncDraftNative103'/i.test(text)) {
    return [{ HasProcs: 1 }];
  }
  if (/sp_getapplock/i.test(text)) {
    return [{ LockResult: 0 }];
  }

  // inspectReservedNativeState Query 1: PK seek on dbo.SOHD (DocuType = 103)
  if (/FROM dbo\.SOHD h WITH \(NOLOCK\)[\s\S]*WHERE h\.SOID = @soid[\s\S]*h\.DocuType = 103/i.test(text)) {
    return currentNativeHeaderRow ? [currentNativeHeaderRow] : [];
  }
  // inspectReservedNativeState Query 2: child 104 lookup
  if (/FROM dbo\.SODT dt WITH \(NOLOCK\)[\s\S]*dt\.RefSOID = @soid/i.test(text)) {
    return currentChild104Rows;
  }
  // inspectReservedNativeState Query 3: WGHD / WGDT lookup
  if (/SELECT TOP 1 wg\.Id, wg\.Status, wg\.MoveBill/i.test(text)) {
    return currentWghdRow ? [currentWghdRow] : [];
  }

  // countTripWeighSlips Step 1 (member SOIDs) & Step 2 (distinct WGHD IDs)
  if (/SELECT DISTINCT soid\.SOID/i.test(text)) {
    return currentDraftRow?.ReservedSOID ? [{ SOID: currentDraftRow.ReservedSOID }] : [];
  }
  if (/SELECT DISTINCT wg\.Id[\s\S]*FROM dbo\.WGHD w WITH \(NOLOCK\)/i.test(text)) {
    return currentWeighSlipIds.map(id => ({ Id: id }));
  }

  // draft-confirmation check on SOHD
  if (/FROM dbo\.SOHD WITH \(UPDLOCK, HOLDLOCK\)[\s\S]*WHERE SOID = @rsoid/i.test(text)) {
    return currentNativeHeaderRow
      ? [{ SOID: currentNativeHeaderRow.SOID, DocuNo: currentNativeHeaderRow.DocuNo, DocuStatus: currentNativeHeaderRow.DocuStatus }]
      : [];
  }

  // wf.SalesOrder lookups
  if (/SELECT TOP 1 ReservedSOID FROM wf\.SalesOrder/i.test(text)) {
    return currentDraftRow ? [{ ReservedSOID: currentDraftRow.ReservedSOID }] : [];
  }
  if (/FROM wf\.SalesOrder[\s\S]*WHERE\s+Id\s*=\s*@id/i.test(text) && !/UNION ALL/i.test(text)) {
    return currentDraftRow ? [currentDraftRow] : [];
  }
  if (/FROM wf\.v_AllSalesOrders/i.test(text) || /SO_FAST_DRAFT_SELECT/i.test(text)) {
    return currentDraftRow ? [{
      ...currentDraftRow,
      Id: String(currentDraftRow.Id),
      ImportedDocuNo: null,
    }] : [];
  }
  if (/FROM wf\.SalesOrderLine\b[\s\S]*WHERE\s+SoId\s*=\s*@id/i.test(text)) {
    return currentDraftLines;
  }

  // Approval / quotation / credit checks for confirmDraft
  if (/FROM wf\.PriceApproval/i.test(text)) return [];
  if (/FROM wf\.QuotationSourceSO/i.test(text)) return [];
  if (/FROM wf\.CreditMaster/i.test(text)) return [{ CreditHold: 0 }];
  if (/FROM wf\.EditReason/i.test(text)) {
    return [{ Code: 'OTHER', Name: 'อื่นๆ', Category: 'SO_CANCEL', RequireDetail: 0, IsActive: 1 }];
  }

  // GET /api/trips/:id, requireTripInScope, & PUT /api/trips/:id
  if (/FROM wf\.SalesTrip\b/i.test(text)) {
    return currentTripRow ? [currentTripRow] : [];
  }
  if (/FROM wf\.SalesOrder o[\s\S]*UNION ALL[\s\S]*FROM wf\.SalesOrderExt soe/i.test(text)) {
    if (!currentDraftRow) return [];
    return [{
      Id: currentDraftRow.Id,
      WfRef: currentDraftRow.WfRef,
      SoPrefix: currentDraftRow.SoPrefix,
      CustId: currentDraftRow.CustId,
      CustCode: 'C001',
      CustName: currentDraftRow.CustName,
      TruckPlate: currentDraftRow.TruckPlate,
      Status: currentDraftRow.Status,
      CreatedAt: currentDraftRow.CreatedAt,
      UpdatedAt: currentDraftRow.UpdatedAt,
      NoTruckRequired: 0,
      PSling: 0,
      DeliveryDate: currentDraftRow.DeliveryDate,
      RequestedAt: null,
      PickupDueDate: currentDraftRow.PickupDueDate,
      TripId: currentDraftRow.TripId,
      SplitSpecified: 0,
      IsPromoZeroControlTicket: 0,
      ReservedSoid: currentDraftRow.ReservedSOID,
      DocuDate: null,
      DocuType: null,
      ImportedDocuNo: null,
      SalesUserId: currentDraftRow.SalesUserId,
    }];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)[\s\S]*WHERE TripId = @id/i.test(text)) {
    return currentDraftRow ? [currentDraftRow] : [];
  }
  if (/FROM wf\.AppUser WITH \(NOLOCK\) WHERE Role = 'ADMIN'/i.test(text)) {
    return [{ Id: 1 }];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const db = dbHarness.stub;
db.wfTransaction = async (fn) => fn(dbHarness.tx);

/**
 * Wraps a transaction object to strictly enforce tedious single-flight semantics:
 * throws EREQINPROG if a second request starts before the active request settles.
 */
function wrapSingleFlightTx(innerTx) {
  let inFlight = false;
  return {
    request() {
      const innerReq = innerTx.request();
      const wrapAsync = (fn) => async (...args) => {
        if (inFlight) {
          throw Object.assign(
            new Error('Requests can only be made in the LoggedIn state, not the SentClientRequest state'),
            { code: 'EREQINPROG' }
          );
        }
        inFlight = true;
        try {
          // Yield a microtask so any concurrent Promise.all caller immediately collides
          await Promise.resolve();
          return await fn.apply(innerReq, args);
        } finally {
          inFlight = false;
        }
      };
      return {
        input(k, t, v) { innerReq.input(k, t, v); return this; },
        output(k, t, v) { innerReq.output(k, t, v); return this; },
        query: wrapAsync(innerReq.query),
        execute: wrapAsync(innerReq.execute),
      };
    },
  };
}

const {
  inspectReservedNativeState,
  promoteDriftedDraftInTx,
  sweepDriftedDrafts,
  DRAFT_DRIFTED_ERROR_CODE,
} = require('../services/draft-auto-promote');
const { createDraftAutoPromoteWorker, clampIntervalMs } = require('../services/draft-auto-promote-worker');
const { confirmDraft } = require('../services/draft-confirmation');

let app;

test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
  ]);
});

test.after(async () => {
  if (app) await app.close();
});

test.beforeEach(() => {
  dbHarness.calls.length = 0;
  executedProcs = [];
  currentWeighSlipIds = [];
  currentNativeHeaderRow = null;
  currentChild104Rows = [];
  currentWghdRow = null;
  currentDraftRow = {
    Id: 181,
    WfRef: 'K69-03742',
    SoPrefix: 'K',
    CustId: '1141',
    CustName: 'ร้านทดสอบ',
    TruckPlate: '70-1234',
    Status: 'DRAFT',
    SalesUserId: 34,
    EnteredByUserId: 34,
    EnteredActorUserId: 34,
    UpdatedBy: 34,
    UpdatedActorUserId: 34,
    TripId: 173,
    ReservedSOID: 292179,
    DeliveryDate: new Date('2026-12-21'),
    PickupDueDate: new Date('2026-12-22'),
    PickupDueType: 'STANDARD',
    DocumentRevision: 1,
    CreatedAt: new Date('2026-12-21T07:26:01Z'),
    UpdatedAt: new Date('2026-12-21T07:26:01Z'),
    VerifiedAt: new Date('2026-12-21T07:30:00Z'),
    RebateDiscountAmt: 0,
    CreditDays: 7,
    SplitSpecified: 1,
    IsPromoZeroControlTicket: 0,
  };
  currentDraftLines = [
    {
      SoId: 181, LineNum: 1, GoodId: '1118', GoodCode: '16-20-0', GoodName: '16-20-0 ตรารถเกษตร',
      QtyTon: 10, QtyBag: 200, MasterQty: 6, ChildQty: 4, PricePerTon: 17500, NetPricePerTon: 17500,
      IsGiveaway: 0, RebateBooked: 0, IsCouponDrawn: 0, IsControlTicketDrawn: 0, LoadSequence: 1,
    },
    {
      SoId: 181, LineNum: 2, GoodId: '1119', GoodCode: '15-15-15', GoodName: '15-15-15 ตัดตั๋ว',
      QtyTon: 5, QtyBag: 100, MasterQty: 5, ChildQty: 0, PricePerTon: 0, NetPricePerTon: 0,
      IsGiveaway: 0, RebateBooked: 0, IsCouponDrawn: 1, CouponReservationId: 77, RefCouponDocuNo: 'C6908592',
      IsControlTicketDrawn: 0, LoadSequence: 2,
    },
    {
      SoId: 181, LineNum: 3, GoodId: '5001', GoodCode: '14-4-24', GoodName: '14-4-24 (แถมปุ๋ย)',
      QtyTon: 0.15, QtyBag: 3, MasterQty: 0.15, ChildQty: 0, PricePerTon: 0, NetPricePerTon: 0,
      IsGiveaway: 1, RebateBooked: 0, IsCouponDrawn: 0, IsControlTicketDrawn: 0,
      GiveawayApprovalStatus: 'APPROVED', LoadSequence: 3,
    },
  ];
  currentTripRow = {
    TripId: 173,
    TripCode: 'T6912-0173',
    TransRegistration: '70-1234',
    Status: 'DRAFT',
    DocumentRevision: 1,
    CreatedBy: 34,
    CreatedAt: new Date('2026-12-21T14:26:01Z'),
    UpdatedAt: new Date('2026-12-21T14:26:01Z'),
    TruckCapacityTon: 30,
  };
});

test('inspectReservedNativeState uses 3 SARGable queries (zero nested OR EXISTS) and classifies all states accurately', async () => {
  const makeMockQuery = ({ header, child104 = [], wg = null }) => {
    const queries = [];
    const fn = async (text, inputs) => {
      queries.push({ text, inputs });
      assert.equal(/OUTER APPLY/i.test(text), false, 'must not use OUTER APPLY');
      assert.equal(/OR EXISTS/i.test(text), false, 'must not use nested OR EXISTS');
      if (/FROM dbo\.SOHD h WITH \(NOLOCK\)/i.test(text)) return { recordset: header ? [header] : [] };
      if (/FROM dbo\.SODT dt WITH \(NOLOCK\)/i.test(text)) return { recordset: child104 };
      if (/SELECT TOP 1 wg\.Id, wg\.Status, wg\.MoveBill/i.test(text)) return { recordset: wg ? [wg] : [] };
      return { recordset: [] };
    };
    return { fn, queries };
  };

  // 1. Untouched draft
  const q1 = makeMockQuery({
    header: {
      SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
      AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
    },
  });
  const untouched = await inspectReservedNativeState(q1.fn, 292179);
  assert.equal(q1.queries.length, 3);
  assert.equal(untouched.exists, true);
  assert.equal(untouched.isDrifted, false);
  assert.equal(untouched.isCancelledInWinSpeed, false);
  assert.equal(untouched.reasonCode, null);

  // 2. Group A: AppvFlag='W', no 104, WGHD Status=3
  const q2 = makeMockQuery({
    header: {
      SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
      AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
    },
    wg: { Id: 7451, Status: '3', MoveBill: '6907347' },
  });
  const groupA = await inspectReservedNativeState(q2.fn, 292179);
  assert.equal(groupA.isDrifted, true);
  assert.equal(groupA.hasWghd, true);
  assert.equal(groupA.wghdStatus, 3);
  assert.equal(groupA.wghdMoveBill, '6907347');
  assert.equal(groupA.reasonCode, 'WGHD_WEIGHED');

  // 3. Group B (104 issued, no WGHD)
  const q3 = makeMockQuery({
    header: {
      SOID: 292082, DocuNo: 'K69-03709', DocuDate: '2026-12-17', DocuStatus: 'N',
      AppvFlag: 'Y', AppvDocuNo: 'AI69-01234', PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
    },
    child104: [{ SOID: 300104 }],
  });
  const groupB104 = await inspectReservedNativeState(q3.fn, 292082);
  assert.equal(groupB104.isDrifted, true);
  assert.equal(groupB104.has104, true);
  assert.equal(groupB104.reasonCode, 'WINSPEED_104_ISSUED');
  // Verify Query 3 included both 103 SOID and child 104 SOID
  assert.equal(q3.queries[2].inputs.sp0.value, 292082);
  assert.equal(q3.queries[2].inputs.sp1.value, 300104);

  // 4. Group B (AI approved only, no 104/WGHD)
  const q4 = makeMockQuery({
    header: {
      SOID: 292083, DocuNo: 'K69-03710', DocuDate: '2026-12-17', DocuStatus: 'N',
      AppvFlag: 'Y', AppvDocuNo: 'AI69-01235', PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
    },
  });
  const groupBAI = await inspectReservedNativeState(q4.fn, 292083);
  assert.equal(groupBAI.isDrifted, true);
  assert.equal(groupBAI.reasonCode, 'WINSPEED_APPROVED_AI');

  // 5. Cancelled in WinSpeed (DocuStatus='C') -> short-circuits after Query 1
  const q5 = makeMockQuery({
    header: {
      SOID: 292084, DocuNo: 'K69-03711', DocuDate: '2026-12-17', DocuStatus: 'C',
      AppvFlag: 'N', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
    },
  });
  const cancelled = await inspectReservedNativeState(q5.fn, 292084);
  assert.equal(q5.queries.length, 1, 'cancelled 103 should short-circuit after Query 1');
  assert.equal(cancelled.isCancelledInWinSpeed, true);
  assert.equal(cancelled.isDrifted, false);
  assert.equal(cancelled.reasonCode, null);
});

test('promoteDriftedDraftInTx enforces strict single-flight tx (zero EREQINPROG) and ZERO dbo.* writes', async () => {
  currentNativeHeaderRow = {
    SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
    AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
  };
  currentWghdRow = { Id: 7451, Status: '3', MoveBill: '6907347' };

  const strictTx = wrapSingleFlightTx(dbHarness.tx);
  const res = await promoteDriftedDraftInTx({
    tx: strictTx,
    draftId: 181,
    user: null,
    ip: null,
    // Force real async queries through queryTx to prove sequential colCheck never collides with EREQINPROG
    deps: {
      hasColumn: async (qFn, table, col) => {
        await qFn(`SELECT COL_LENGTH('${table}', '${col}') AS HasCol`);
        return true;
      },
    },
  });

  assert.equal(res.promoted, true);
  assert.equal(res.draftId, 181);
  assert.equal(res.soid, '292179');
  assert.equal(res.docuNo, 'K69-03742');
  assert.equal(res.tripId, 173);
  assert.equal(res.reasonCode, 'WGHD_WEIGHED');
  assert.equal(res.wghdMoveBill, '6907347');

  // Verify ZERO dbo.* writes anywhere in the transaction
  const dboWrites = dbHarness.calls.filter(c => /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE)\s+dbo\./i.test(c.text));
  assert.equal(dboWrites.length, 0, `unexpected dbo.* writes: ${dboWrites.map(c => c.text).join('; ')}`);

  // Verify wf.SalesOrderExt upsert
  const extCall = dbHarness.calls.find(c => /INSERT INTO wf\.SalesOrderExt/i.test(c.text));
  assert.ok(extCall, 'must upsert wf.SalesOrderExt');
  assert.equal(extCall.inputs.soid, '292179');
  assert.equal(extCall.inputs.wfRef, 'K69-03742');
  assert.equal(extCall.inputs.sourceDraftId, 181);

  // Verify 3 wf.SalesOrderLineExt inserts (normal -> mixed cut-ticket -> decimal fertilizer giveaway)
  const lineExtCalls = dbHarness.calls.filter(c => /INSERT INTO wf\.SalesOrderLineExt/i.test(c.text));
  assert.equal(lineExtCalls.length, 3);
  assert.equal(lineExtCalls[0].inputs.listNo, 1);
  assert.equal(lineExtCalls[0].inputs.masterQty, 6);
  assert.equal(lineExtCalls[0].inputs.childQty, 4);
  assert.equal(lineExtCalls[1].inputs.listNo, 2);
  assert.equal(lineExtCalls[1].inputs.couponResId, 77);
  assert.equal(lineExtCalls[1].inputs.exGoodCode, '15-15-15');
  assert.equal(lineExtCalls[2].inputs.listNo, 3);
  assert.equal(lineExtCalls[2].inputs.isGiveaway, 1);
  assert.equal(lineExtCalls[2].inputs.gwQtyTon, 0.15);
  assert.equal(lineExtCalls[2].inputs.gwPieces, 3);

  // Verify wf.CouponReservation carry-over + ExpiresAt=NULL
  const couponCarry = dbHarness.calls.find(c => /UPDATE wf\.CouponReservation[\s\S]*ExpiresAt = NULL/i.test(c.text));
  assert.ok(couponCarry, 'must carry over wf.CouponReservation with ExpiresAt=NULL');
  assert.equal(couponCarry.inputs.newSoid, '292179');
  assert.equal(couponCarry.inputs.oldSoId, '181');
  assert.equal(couponCarry.inputs.docuNo, 'K69-03742');

  // Verify wf.PaperCopy carry-over
  const paperCopy = dbHarness.calls.find(c => /UPDATE wf\.PaperCopy/i.test(c.text));
  assert.ok(paperCopy, 'must carry over wf.PaperCopy');
  assert.equal(paperCopy.inputs.newSoid, '292179');
  assert.equal(paperCopy.inputs.oldSoId, '181');

  // Verify draft deletion
  assert.ok(dbHarness.calls.some(c => /DELETE FROM wf\.SalesOrderLine WHERE SoId = @id/i.test(c.text)));
  assert.ok(dbHarness.calls.some(c => /DELETE FROM wf\.SalesOrder WHERE Id = @id/i.test(c.text)));

  // Verify parent wf.SalesTrip promoted to CONFIRMED
  const tripPromote = dbHarness.calls.find(c => /UPDATE wf\.SalesTrip[\s\S]*SET Status = 'CONFIRMED'/i.test(c.text));
  assert.ok(tripPromote, 'must promote parent wf.SalesTrip when no DRAFTs remain');

  // Verify SalesOrderAudit and ChangeEvent
  const auditCall = dbHarness.calls.find(c => /INSERT INTO wf\.SalesOrderAudit/i.test(c.text));
  assert.ok(auditCall, 'must write wf.SalesOrderAudit');
  assert.equal(auditCall.inputs.action, 'AUTO_PROMOTED_FROM_WINSPEED');
  const ceCall = dbHarness.calls.find(c => /INSERT INTO wf\.ChangeEvent/i.test(c.text));
  assert.ok(ceCall, 'must write wf.ChangeEvent');
  assert.equal(ceCall.inputs.action, 'AUTO_PROMOTED_FROM_WINSPEED');
  assert.equal(ceCall.inputs.reasonCode, 'WGHD_WEIGHED');
});

test('sweepDriftedDrafts scans drafts without cross-table OR EXISTS, skips untouched, promotes drifted sequentially', async () => {
  let broadcastCalls = 0;
  const mockQuery = async (text, inputs = {}) => {
    assert.equal(/OR EXISTS/i.test(text), false, 'sweep must never issue nested OR EXISTS');
    if (/SELECT TOP \(\d+\) o\.Id AS DraftId, o\.ReservedSOID/i.test(text)) {
      return {
        recordset: [
          { DraftId: 180, ReservedSOID: 292178 }, // untouched
          { DraftId: 181, ReservedSOID: 292179 }, // drifted (WGHD=3)
        ],
      };
    }
    if (/FROM dbo\.SOHD h WITH \(NOLOCK\)/i.test(text)) {
      const soid = inputs.soid?.value;
      if (soid === 292178) {
        return { recordset: [{ SOID: 292178, DocuNo: 'K69-03741', DocuDate: '2026-12-21', DocuStatus: 'N', AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1 }] };
      }
      return { recordset: [{ SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N', AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1 }] };
    }
    if (/SELECT TOP 1 wg\.Id, wg\.Status, wg\.MoveBill/i.test(text)) {
      if (inputs.sp0?.value === 292179) return { recordset: [{ Id: 7451, Status: '3', MoveBill: '6907347' }] };
      return { recordset: [] };
    }
    return { recordset: [] };
  };

  const out = await sweepDriftedDrafts({
    limit: 50,
    deps: {
      wfQuery: mockQuery,
      wfTransaction: async (fn) => fn(wrapSingleFlightTx(dbHarness.tx)),
      hasColumn: async () => true,
      invalidatePapertrail: () => {},
      invalidateTrips: () => {},
      broadcast: () => { broadcastCalls += 1; },
    },
  });

  assert.equal(out.scanned, 2);
  assert.equal(out.promoted, 1);
  assert.equal(out.skipped, 1);
  assert.equal(out.failed, 0);
  assert.equal(out.results[0].soid, '292179');
  assert.equal(broadcastCalls, 1);
});

test('P0 guards return 409 DRAFT_ALREADY_PROCESSED_IN_WINSPEED on PUT/PATCH/DELETE/bulk-cancel-delete and PUT /api/trips/:id', async () => {
  currentNativeHeaderRow = {
    SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
    AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
  };
  currentWghdRow = { Id: 7451, Status: '3', MoveBill: '6907347' };

  // 1. PUT /api/so/:id
  const rPut = await app.call('PUT', '/api/so/181', {
    user: { sub: 1, role: 'ADMIN' },
    body: {
      soPrefix: 'K', custId: '1141', custName: 'ร้านทดสอบ', truckPlate: '70-1234',
      deliveryDate: '2026-12-21', creditDays: 7,
      lines: [{ goodId: '1118', goodCode: '16-20-0', goodName: '16-20-0', qtyTon: 10, pricePerTon: 17500 }],
    },
  });
  assert.equal(rPut.status, 409, JSON.stringify(rPut.body));
  assert.equal(rPut.body.code, DRAFT_DRIFTED_ERROR_CODE);

  // 2. PATCH /api/so/:id/cancel
  const rCancel = await app.call('PATCH', '/api/so/181/cancel', {
    user: { sub: 1, role: 'ADMIN' },
    body: { reasonCode: 'OTHER', reason: 'ทดสอบยกเลิก' },
  });
  assert.equal(rCancel.status, 409, JSON.stringify(rCancel.body));
  assert.equal(rCancel.body.code, DRAFT_DRIFTED_ERROR_CODE);

  // 3. DELETE /api/so/:id
  const rDel = await app.call('DELETE', '/api/so/181', {
    user: { sub: 1, role: 'ADMIN' },
    body: { reasonCode: 'OTHER', reason: 'ทดสอบลบ' },
  });
  assert.equal(rDel.status, 409, JSON.stringify(rDel.body));
  assert.equal(rDel.body.code, DRAFT_DRIFTED_ERROR_CODE);

  // 4. POST /api/so/bulk-cancel-delete
  const rBulk = await app.call('POST', '/api/so/bulk-cancel-delete', {
    user: { sub: 1, role: 'ADMIN' },
    body: { soIds: [181], action: 'AUTO', reasonCode: 'OTHER', reasonText: 'ทดสอบลบกลุ่ม' },
  });
  assert.equal(rBulk.status, 409, JSON.stringify(rBulk.body));
  assert.equal(rBulk.body.code, DRAFT_DRIFTED_ERROR_CODE);

  // 5. PUT /api/trips/:id
  const rTripPut = await app.call('PUT', '/api/trips/173', {
    user: { sub: 1, role: 'ADMIN' },
    body: { expectedRevision: 1, transRegistration: '70-9999', remark: 'เปลี่ยนรถ' },
  });
  assert.equal(rTripPut.status, 409, JSON.stringify(rTripPut.body));
  assert.equal(rTripPut.body.code, DRAFT_DRIFTED_ERROR_CODE, JSON.stringify(rTripPut.body));

  assert.equal(executedProcs.includes('wf.sp_SyncDraftNative103'), false);
  assert.equal(executedProcs.includes('wf.sp_CancelDraftNative103'), false);
});

test('confirmDraft promotes drifted draft in-place without invoking sp_ConfirmSalesOrder or usp_AutoIssueBookingAI', async () => {
  currentNativeHeaderRow = {
    SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
    AppvFlag: 'Y', AppvDocuNo: 'AI69-01234', PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
  };
  currentChild104Rows = [{ SOID: 300104 }];
  currentWghdRow = { Id: 7451, Status: '3', MoveBill: '6907347' };

  const result = await confirmDraft({
    tx: wrapSingleFlightTx(dbHarness.tx),
    draftId: 181,
    user: { sub: 1, role: 'ADMIN' },
    ip: '127.0.0.1',
    expectedTripId: 173,
    expectedRevision: 1,
    truckPlate: '70-1234',
  });

  assert.equal(result.id, '292179');
  assert.equal(result.soid, '292179');
  assert.equal(result.wfRef, 'K69-03742');
  assert.equal(result.alreadyProcessedInWinSpeed, true);
  assert.equal(result.reasonCode, 'WGHD_WEIGHED');
  assert.equal(executedProcs.includes('wf.sp_ConfirmSalesOrder'), false, 'must NOT call sp_ConfirmSalesOrder');
  assert.equal(executedProcs.includes('wf.usp_AutoIssueBookingAI'), false, 'must NOT call usp_AutoIssueBookingAI');
});

test('GET /api/trips/:id returns weighSlipCount=0 for pure drafts and >=1 + drifted draft hints when WGHD exists', async () => {
  // 1. Pure untouched draft -> weighSlipCount = 0, no wghdStatus attached
  currentWeighSlipIds = [];
  currentNativeHeaderRow = {
    SOID: 292179, DocuNo: 'K69-03742', DocuDate: '2026-12-21', DocuStatus: 'N',
    AppvFlag: 'W', AppvDocuNo: null, PkgStatus: 'N', ClearFlag: 'N', CustID: 1141, BrchID: 1,
  };
  currentWghdRow = null;
  const rPure = await app.call('GET', '/api/trips/173', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rPure.status, 200, JSON.stringify(rPure.body));
  assert.equal(rPure.body.weighSlipCount, 0);
  assert.equal(rPure.body.orders[0].reservedSoid, 292179);
  assert.equal(rPure.body.orders[0].wghdStatus, undefined);

  // 2. Drifted draft with WGHD Status=3 -> weighSlipCount = 1 + wghdStatus/wghdMoveBill attached
  currentWeighSlipIds = [7451];
  currentWghdRow = { Id: 7451, Status: '3', MoveBill: '6907347' };
  const rWeighed = await app.call('GET', '/api/trips/173', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rWeighed.status, 200, JSON.stringify(rWeighed.body));
  assert.equal(rWeighed.body.weighSlipCount, 1);
  assert.equal(rWeighed.body.orders[0].wghdStatus, 3);
  assert.equal(rWeighed.body.orders[0].wghdMoveBill, '6907347');
  assert.ok(rWeighed.body.orders[0].docStage, 'must attach lightweight docStage hint');
});

test('draft-auto-promote-worker clamps interval, respects disable flags, and is single-flight guarded', async () => {
  assert.equal(clampIntervalMs('500'), 10000);
  assert.equal(clampIntervalMs('60000'), 60000);
  assert.equal(clampIntervalMs('99999999'), 3600000);
  assert.equal(clampIntervalMs('invalid'), 60000);

  const disabledWorker = createDraftAutoPromoteWorker({ env: { DRAFT_AUTO_PROMOTE_DISABLED: 'true' } });
  assert.equal(disabledWorker.isDisabled(), true);
  assert.equal(disabledWorker.start(), false);

  let releaseSweep;
  let calls = 0;
  const worker = createDraftAutoPromoteWorker({
    env: {},
    db: { DEFAULT_TARGET: 'local' },
    autoPromoteService: {
      sweepDriftedDrafts: async () => {
        calls += 1;
        await new Promise((resolve) => { releaseSweep = resolve; });
        return { scanned: 1, promoted: 1, skipped: 0, failed: 0, results: [] };
      },
    },
  });
  const first = worker.runOnce();
  const second = await worker.runOnce();
  assert.deepEqual(second, { skipped: true });
  releaseSweep();
  const firstRes = await first;
  assert.equal(firstRes.promoted, 1);
  assert.equal(calls, 1);
});
