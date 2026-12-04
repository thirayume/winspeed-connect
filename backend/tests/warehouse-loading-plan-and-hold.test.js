'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let state;

function resetState() {
  state = {
    trip: {
      TripId: 77,
      TripCode: 'T6912-0077',
      TransRegistration: 'กพ70-5732/70-5733',
      TruckTypeId: null,
      TruckCapacityTon: null,
      LoadPlanStatus: 'SALE_CONFIRMED',
      LoadPlanRevision: 1,
      PreSlingRequired: 1,
      Status: 'CONFIRMED',
      CreatedBy: 43,
    },
    members: [
      {
        TripId: 77,
        MemberKind: 'CONFIRMED',
        MemberId: '50103',
        SOID: 50103,
        DocuNo: 'I69-05501',
        SoPrefix: 'I',
        CustId: '12002',
        CustName: 'สหกรณ์ทดสอบ',
        Status: 'CONFIRMED',
        DocuType: 103,
        PkgStatus: 'Y',
        AiNo: 'AI69-05501',
        DeliverySOID: 50104,
        DeliveryNo: 'C69-01001',
        IsLoaded: 0,
      },
    ],
    lines: [
      {
        MemberKind: 'CONFIRMED',
        MemberId: '50103',
        ListNo: 1,
        GoodCode: '16-16-8',
        GoodName: '16-16-8 ปุ๋ยเทพ',
        QtyTon: 20,
        QtyBag: 400,
        IsGiveaway: 0,
        LoadSequence: 1,
        MasterQty: 12,
        ChildQty: 8,
        RefControlTicketNo: null,
        PSling: 1,
        TruckRemark: null,
        Remark: null,
        SoPrefix: 'I',
        TruckPlate: 'กพ70-5732/70-5733',
        NoTruckRequired: 0,
      },
    ],
    wghd: [
      {
        Id: 9001,
        SPID: 50104,
        CarNo: 'กพ70-5732',
        Status: '2',
        WGType: 'SO',
        WeightIn: 14500,
        WeightOut: 0,
        WeightNet: 0,
        TONNet: 0,
        DocuNo: 'W69-001',
        MoveBill: 'M001',
      },
    ],
    editRequests: [],
    incidents: [],
    lineExtUpdates: [],
    soExtLoaded: 0,
    soAudits: [],
    tripAudits: [],
    broadcasts: [],
  };
}

const db = h.installDbStub(({ kind, text, inputs }) => {
  const q = String(text || '');
  if (q.includes('SELECT 1 AS ok FROM wf.SalesTrip')) return [{ ok: 1 }];
  if (q.includes('SELECT 1 AS ok FROM wf.EditRequest WHERE Id = @id')) return [{ ok: 1 }];
  if (/FROM wf\.SalesTrip t/.test(q)) return [{ ...state.trip }];
  if (/SELECT \* FROM wf\.SalesTrip WITH \(UPDLOCK, ROWLOCK\)/.test(q)) return [{ ...state.trip }];
  if (/SELECT TOP 1 TripId, LoadPlanStatus/.test(q)) return [{ ...state.trip }];
  if (/FROM wf\.TruckType/.test(q)) {
    if (inputs.id === 'trailer') {
      return [{ Id: 'trailer', Name: 'รถพ่วง (แม่ 18t + ลูก 18t)', MaxWeightMain: 18, MaxWeightTrailer: 18, IsActive: 1 }];
    }
    return [];
  }
  if (/FROM wf\.v_TripMember/.test(q)) return state.members.map(m => ({ ...m }));
  if (/FROM wf\.SalesOrderLine l/.test(q)) return [];
  if (/FROM wf\.SalesOrderExt e/.test(q) && /JOIN dbo\.SODT d/.test(q)) return state.lines.map(l => ({ ...l }));
  if (/SELECT CAST\(b\.SOID AS VARCHAR\(50\)\) AS BookingSOID/.test(q)) {
    return state.members.map(m => ({
      BookingSOID: String(m.SOID),
      PkgStatus: m.PkgStatus,
      AiNo: m.AiNo,
      IsLoaded: state.soExtLoaded || m.IsLoaded,
      DeliverySOID: m.DeliverySOID,
      DeliveryNo: m.DeliveryNo,
    }));
  }
  if (/FROM dbo\.WGHD w WITH \(NOLOCK\)/.test(q) && /SELECT w\.Id/.test(q)) {
    return state.wghd.map(w => ({ ...w }));
  }
  if (/FROM dbo\.WGHD w/.test(q)) {
    return state.wghd.length ? [{ MaxStatus: state.wghd[0].Status, Rows: state.wghd.length }] : [{ MaxStatus: null, Rows: 0 }];
  }
  if (/FROM\s+dbo\.SOHD s[\s\S]*WHERE\s+s\.SOID = @soid AND s\.DocuType IN \(103, 104\)/.test(q)) {
    return [{
      SOID: '50103',
      DocuNo: 'I69-05501',
      DocuType: 103,
      PkgStatus: 'Y',
      AiNo: 'AI69-05501',
      TruckPlate: state.trip.TransRegistration,
      IsLoaded: 0,
      CustId: '12002',
      CustName: 'สหกรณ์ทดสอบ',
      EmpId: '4301',
      SalesUserId: 43,
      TripId: 77,
      TripCode: 'T6912-0077',
      TransRegistration: state.trip.TransRegistration,
    }];
  }
  if (/SELECT r\.RequestedBy, CAST\(s\.EmpID AS VARCHAR\(20\)\) AS EmpID/.test(q)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ RequestedBy: row.RequestedBy, EmpID: '4301' }] : [];
  }
  if (/FROM dbo\.SOHD d WITH \(NOLOCK\)[\s\S]*d\.DocuType = 104/.test(q)) {
    return [{ SOID: 50104, DocuNo: 'C69-01001', AiNo: 'AI69-05501' }];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/.test(q)) {
    return [{
      Id: '50103',
      WfRef: 'I69-05501',
      Status: 'PICKING',
      SalesUserId: 43,
      CustId: '12002',
      TripId: 77,
      TruckPlate: state.trip.TransRegistration,
      ImportedDocuNo: 'I69-05501',
      CreatedAt: '2026-12-04T01:00:00Z',
    }];
  }
  if (/SELECT TOP 1 TripId FROM wf\.SalesOrderExt WHERE SOID=@id/.test(q)) return [{ TripId: 77 }];
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser WHERE Id = @id/.test(q)) {
    return [{ Id: Number(inputs.id), EmpId: '4301', PositionCode: 'SALE-ISAN' }];
  }
  if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/.test(q)) {
    return [{ PositionCode: 'SALE-ISAN', ReportsTo: 'DIR-SALE', RecordScope: 'SELF', IsActive: true }];
  }
  if (/FROM wf\.EditReason WHERE ReasonCode = @code/.test(q)) {
    return [{ ReasonCode: 'STOCK_SHORT', ReasonText: 'สินค้าไม่พอต้องแก้ไขฉุกเฉิน', AppliesTo: 'REGISTERED,LOADING', RequiresHold: 1 }];
  }
  if (/FROM wf\.EditReason WITH \(UPDLOCK,HOLDLOCK\) WHERE ReasonCode=@code/.test(q)) {
    return [{ ReasonCode: 'STOCK_SHORT', AppliesTo: 'REGISTERED,LOADING', RequiresHold: 1, IsActive: 1 }];
  }
  if (/SELECT TOP 1 Id FROM wf\.EditRequest WITH \(UPDLOCK,HOLDLOCK\)/.test(q)) {
    const p = state.editRequests.find(r => r.Status === 'PENDING');
    return p ? [{ Id: p.Id }] : [];
  }
  if (/SELECT TOP 1 Id FROM wf\.EditRequest[\s\S]*HoldTruck = 1/.test(q)) {
    const p = state.editRequests.find(r => r.Status === 'PENDING' && r.HoldTruck);
    return p ? [{ Id: p.Id }] : [];
  }
  if (/FROM wf\.EditRequest r/.test(q) && /r\.Status = 'PENDING' AND r\.HoldTruck = 1/.test(q)) {
    return state.editRequests.filter(r => r.Status === 'PENDING' && r.HoldTruck).map(r => ({ ...r }));
  }
  if (/FROM wf\.EditRequest r/.test(q) && /r\.Status IN \('APPROVED', 'REJECTED', 'CANCELLED'\)/.test(q)) {
    return state.editRequests.filter(r => r.Status !== 'PENDING' && r.HoldTruck).map(r => ({ ...r }));
  }
  if (/INSERT INTO wf\.EditRequest/.test(q)) {
    const id = state.editRequests.length + 1;
    state.editRequests.push({
      Id: id,
      SOID: String(inputs.soid),
      TripId: inputs.tripId,
      StageAtRequest: inputs.stage,
      ReasonCode: inputs.code,
      ReasonDetail: inputs.detail,
      HoldTruck: Number(Boolean(inputs.hold)),
      RequestType: inputs.reqType,
      Status: 'PENDING',
      RequestedBy: Number(inputs.by),
      ReasonText: 'สินค้าไม่พอต้องแก้ไขฉุกเฉิน',
      RequestedByName: 'Sale Test',
    });
    return [{ Id: id }];
  }
  if (/INSERT INTO wf\.RuleIncident/.test(q)) {
    state.incidents.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesTrip SET LoadPlanStatus = 'HOLD'/.test(q)) {
    state.trip.LoadPlanStatus = 'HOLD';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesTrip[\s\S]*SET LoadPlanStatus = @nextStatus/.test(q)) {
    state.trip.LoadPlanStatus = inputs.nextStatus;
    state.trip.TruckTypeId = inputs.truckTypeId;
    state.trip.TruckCapacityTon = inputs.cap;
    state.trip.LoadPlanRevision = inputs.revision;
    state.trip.WarehouseAckAt = new Date().toISOString();
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesTrip[\s\S]*CASE[\s\S]*LoadPlanStatus = 'HOLD'/.test(q)) {
    state.trip.LoadPlanStatus = 'WAREHOUSE_ACK';
    if (inputs.truckTypeId) state.trip.TruckTypeId = inputs.truckTypeId;
    return { rowsAffected: [1] };
  }
  if (/wf\.SalesOrderLineExt/.test(q)) {
    state.lineExtUpdates.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesOrderExt SET IsLoaded/.test(q)) {
    state.soExtLoaded = 1;
    return { rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.SalesOrderAudit/.test(q)) {
    state.soAudits.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  if (/SELECT \* FROM wf\.EditRequest WHERE Id = @id/.test(q)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ ...row }] : [];
  }
  if (/SELECT \* FROM wf\.EditRequest WITH \(UPDLOCK,HOLDLOCK\) WHERE Id=@id/.test(q)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ ...row }] : [];
  }
  if (/UPDATE wf\.EditRequest SET Status='APPROVED'/.test(q)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    if (!row) return { rowsAffected: [0] };
    row.Status = 'APPROVED';
    return { rowsAffected: [1] };
  }
  if (/COL_LENGTH\('wf\.ChangeEvent'/.test(q)) return [{ HasCol: 1 }];
  if (/INSERT INTO wf\.ChangeEvent/.test(q)) return { rowsAffected: [1] };
  if (/INSERT INTO wf\.TripAuditLog/.test(q)) {
    state.tripAudits.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  return [];
}, { activeUserIds: [...h.TEST_USERS, 47] });

const sockPath = require.resolve('../services/socket');
require.cache[sockPath] = {
  id: sockPath,
  filename: sockPath,
  loaded: true,
  exports: {
    broadcast: (event, payload) => state?.broadcasts?.push({ event, payload }),
  },
};

const profilePath = require.resolve('../services/truck-plate-profile');
require.cache[profilePath] = {
  id: profilePath,
  filename: profilePath,
  loaded: true,
  exports: {
    findTruckPlateProfile: async () => null,
    upsertTruckPlateProfile: async () => {},
  },
};

const tripAuditPath = require.resolve('../services/trip-transaction-audit');
require.cache[tripAuditPath] = {
  id: tripAuditPath,
  filename: tripAuditPath,
  loaded: true,
  exports: {
    requireTripAuditIdentity: async () => ({ effective: 47, actor: 47 }),
    logTripChange: async (_tx, entry) => { state?.tripAudits?.push(entry); },
  },
};

const scopePath = require.resolve('../services/trip-record-scope');
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: {
    tripScopeSql: async () => ({ sql: '1=1', inputs: {} }),
    assertTripScopeInTransaction: async () => {},
  },
};

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/trips', '../../routes/trips'],
    ['/api/edit-requests', '../../routes/edit-requests'],
    ['/api/so', '../../routes/so'],
  ]);
});
test.after(async () => app.close());
test.beforeEach(() => resetState());

test('GET /api/trips/:id/loading-plan returns live WGHD status, locked flag, preSlingRequired, and hold state', async () => {
  const res = await app.call('GET', '/api/trips/77/loading-plan', {
    user: { sub: 47, role: 'WAREHOUSE' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.trip.preSlingRequired, true);
  assert.equal(res.body.weighing.phase, 'LOADING');
  assert.equal(res.body.weighing.locked, true);
  assert.equal(res.body.weighing.records.length, 1);
  assert.equal(res.body.hold.held, false);
  assert.equal(res.body.members[0].deliveryNo, 'C69-01001');
  assert.equal(res.body.trip.effectiveLoadPlanStatus, 'LOADING');
});

test('Emergency HOLD freezes loading plan as HOLD, logs EMERGENCY_HOLD_DURING_LOADING incident, and enforces resumeFromHold flow', async () => {
  // 1. Trigger emergency HOLD during loading (WGHD Status = 2)
  const reqRes = await app.call('POST', '/api/edit-requests', {
    user: { sub: 43, role: 'SALES' },
    body: { soid: 50103, reasonCode: 'STOCK_SHORT', reasonDetail: 'ลดยอดกระสอบชั่วคราว', requestType: 'EDIT' },
  });
  assert.equal(reqRes.status, 200);
  assert.equal(reqRes.body.holdTruck, true);
  assert.equal(state.trip.LoadPlanStatus, 'HOLD');
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].type, 'EMERGENCY_HOLD_DURING_LOADING');

  // 2. While pending, loading-plan shows held & warehouse-confirm blocks with TRIP_ON_HOLD
  const lpPending = await app.call('GET', '/api/trips/77/loading-plan', {
    user: { sub: 47, role: 'WAREHOUSE' },
  });
  assert.equal(lpPending.body.hold.held, true);
  assert.equal(lpPending.body.hold.pendingCount, 1);
  assert.equal(lpPending.body.trip.effectiveLoadPlanStatus, 'HOLD');

  const confirmWhilePending = await app.call('POST', '/api/trips/77/load-plan/warehouse-confirm', {
    user: { sub: 47, role: 'WAREHOUSE' },
    body: { truckTypeId: 'trailer', markLoaded: true },
  });
  assert.equal(confirmWhilePending.status, 409);
  assert.equal(confirmWhilePending.body.code, 'TRIP_ON_HOLD');

  // 3. Also PATCH /api/so/:id/load blocks while pending HOLD
  const soLoadWhilePending = await app.call('PATCH', '/api/so/50103/load', {
    user: { sub: 47, role: 'WAREHOUSE' },
    body: { truckTypeId: 'trailer', sequences: [{ lineNum: 1, seq: 101 }] },
  });
  assert.equal(soLoadWhilePending.status, 409);
  assert.equal(soLoadWhilePending.body.code, 'SO_ON_HOLD');

  // 4. Manager approves HOLD request -> trip remains HOLD (awaitingResume = true) until warehouse resumes
  const apvRes = await app.call('PATCH', '/api/edit-requests/1/approve', {
    user: { sub: 19, role: 'ADMIN' },
    body: { note: 'อนุมัติแล้ว ให้คลังตรวจแผนก่อนเดินต่อ' },
  });
  assert.equal(apvRes.status, 200);
  assert.equal(state.trip.LoadPlanStatus, 'HOLD');

  const lpAwaitingResume = await app.call('GET', '/api/trips/77/loading-plan', {
    user: { sub: 47, role: 'WAREHOUSE' },
  });
  assert.equal(lpAwaitingResume.body.hold.held, true);
  assert.equal(lpAwaitingResume.body.hold.pendingCount, 0);
  assert.equal(lpAwaitingResume.body.hold.awaitingResume, true);

  // Refuses without explicit resumeFromHold
  const confirmWithoutResume = await app.call('POST', '/api/trips/77/load-plan/warehouse-confirm', {
    user: { sub: 47, role: 'WAREHOUSE' },
    body: { truckTypeId: 'trailer' },
  });
  assert.equal(confirmWithoutResume.status, 409);
  assert.equal(confirmWithoutResume.body.code, 'HOLD_RESUME_CONFIRM_REQUIRED');

  // 5. Warehouse explicitly resumes & confirms truck type + split weights + markLoaded
  const resumeConfirm = await app.call('POST', '/api/trips/77/load-plan/warehouse-confirm', {
    user: { sub: 47, role: 'WAREHOUSE' },
    body: {
      truckTypeId: 'trailer',
      resumeFromHold: true,
      markLoaded: true,
      sequences: [
        { memberKind: 'CONFIRMED', memberId: '50103', lineNum: 1, loadSequence: 101, masterQty: 12, childQty: 8 },
      ],
    },
  });
  assert.equal(resumeConfirm.status, 200);
  assert.equal(resumeConfirm.body.truckTypeId, 'trailer');
  assert.equal(resumeConfirm.body.truckCapacityTon, 36);
  assert.equal(resumeConfirm.body.loadPlanStatus, 'LOADING'); // reflects active WGHD Status = 2
  assert.equal(resumeConfirm.body.markedLoadedCount, 1);
  assert.equal(state.soExtLoaded, 1);
  assert.equal(state.lineExtUpdates.length, 1);
  assert.equal(state.tripAudits.some(a => a.action === 'LOAD_PLAN_RESUME_CONFIRM'), true);
});
