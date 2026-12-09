'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let state;

function resetState() {
  state = {
    so: {
      Id: '900103',
      WfRef: 'I69-09999',
      Status: 'CONFIRMED',
      SalesUserId: 43,
      CustId: '12002',
      ImportedDocuNo: 'I69-09999',
      CreatedAt: '2026-11-28T01:00:00Z',
      PickupDueDate: '2026-12-05',
    },
    credit: {
      creditHold: false,
      blocked: false,
      isCreditLimitExceeded: false,
      creditExcessAmount: 0,
      blockReasons: [],
    },
    hasApprovedCreditOverride: false,
    pendingPriceApproval: false,
    existing104: null,
    bookingApproved: true,
    wghdMaxStatus: null,
    editRequests: [],
    broadcasts: [],
    salesOrderExtUnlocked: 0,
  };
}

const db = h.installDbStub(({ kind, text, inputs }) => {
  if (text.includes('WHERE CustID=@scopeCustomerId') && inputs.scopeCustomerCode === '12002') {
    return [{ CustID: 12002, CustCode: 'C12002' }];
  }
  if (text.includes('WHERE c.CustID=@visibilityCustId') && Number(inputs.visibilityCustId) === 12002) {
    return [{ ok: 1 }];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/.test(text)) {
    return [{ ...state.so }];
  }
  if (/SELECT SettingKey, SettingValue FROM wf\.SystemSetting/.test(text)) {
    return [];
  }
  if (/sp_getapplock/.test(text)) return [{ Result: 0 }];
  if (/FROM dbo\.SOHD h WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) {
    return [{
      soid: 900103,
      docNo: 'I69-09999',
      docType: 103,
      docStatus: state.existing104 ? 'Y' : 'N',
      onHold: 'N',
      clearSo: 'N',
      appvFlag: state.bookingApproved ? 'Y' : 'W',
      aiNo: state.bookingApproved ? 'AI69-09777' : null,
      custId: 12002,
      brchId: 1,
      gross: '180000.0000',
      discount: '0.0000',
      taxBase: '180000.0000',
      tax: '0.0000',
      net: '180000.0000',
      vatRate: '0.0000',
      vatType: '3',
      sourceDraftId: 777,
    }];
  }
  if (/JOIN dbo\.SOHD d WITH \(NOLOCK\) ON d\.DocuType = 104/.test(text)) {
    return state.existing104 ? [{ ...state.existing104 }] : [];
  }
  if (/FROM wf\.PriceApproval WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) {
    return state.pendingPriceApproval ? [{ Id: 55 }] : [];
  }
  if (/FROM wf\.NativeDocumentRequest WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) {
    return state.hasApprovedCreditOverride ? [{ ok: 1 }] : [];
  }
  if (/FROM dbo\.SODT d WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) {
    return [{
      lineNo: 1,
      goodId: 1118,
      goodName: 'ปุ๋ยสูตร 16-16-8',
      quantity: '10.0000',
      remaining: '10.0000',
      price: '18000.0000',
      amount: '180000.0000',
      packKg: '50.0000',
      rebateTicketVerified: false,
    }];
  }
  if (/SELECT CONVERT\(nvarchar\(max\),CONVERT\(xml,@plan\)\)/.test(text)) {
    return [{ CanonicalPlan: String(inputs.plan || '<plan/>') }];
  }
  if (/EXEC wf\.usp_WarehouseStartPickingIssue104/.test(text)) {
    assert.equal(kind, 'tx');
    state.existing104 = { SOID: 901104, DocuNo: 'I69-09888', AiNo: 'AI69-09777' };
    return [{
      BookingSOID: 900103,
      AiNo: 'AI69-09777',
      DeliverySOID: 901104,
      DeliveryNo: 'I69-09888',
      FinanceSOInvID: 880202,
      AlreadyIssued: false,
    }];
  }
  if (/FROM\s+dbo\.SOHD s[\s\S]*WHERE\s+s\.SOID = @soid AND s\.DocuType IN \(103, 104\)/.test(text)) {
    return [{
      SOID: '900103',
      DocuNo: 'I69-09999',
      DocuType: 103,
      PkgStatus: 'Y',
      AiNo: 'AI69-09777',
      TruckPlate: '80-1234',
      IsLoaded: 0,
      CustId: '12002',
      CustName: 'ร้านทดสอบ',
      EmpId: '4301',
      SalesUserId: 43,
      TripId: 10,
      TripCode: 'T6911-0001',
      TransRegistration: '80-1234',
    }];
  }
  if (/FROM dbo\.SOInvDT WITH \(NOLOCK\)[\s\S]*Docutype = 107/.test(text)) return [];
  if (/FROM dbo\.WGHD w/.test(text)) {
    if (state.wghdMaxStatus == null) return [{ MaxStatus: null, Rows: 0 }];
    return [{ MaxStatus: state.wghdMaxStatus, Rows: 1 }];
  }
  if (/FROM wf\.EditReason WHERE ReasonCode = @code/.test(text)) {
    if (inputs.code === 'STOCK_SHORT') {
      return [{ ReasonCode: 'STOCK_SHORT', ReasonText: 'สินค้าไม่พอ ต้องปรับรายการ', AppliesTo: 'REGISTERED,LOADING', RequiresHold: true }];
    }
    if (inputs.code === 'TRUCK_CHANGE') {
      return [{ ReasonCode: 'TRUCK_CHANGE', ReasonText: 'เปลี่ยนรถ / เปลี่ยนทะเบียน', AppliesTo: 'CONFIRMED,REGISTERED', RequiresHold: false }];
    }
    if (inputs.code === 'SO_CANCELLED') {
      return [{ ReasonCode: 'SO_CANCELLED', ReasonText: 'ลูกค้ายกเลิกคำสั่งซื้อ', AppliesTo: 'CONFIRMED,REGISTERED,LOADING,SO_CANCEL,SO_DELETE', RequiresHold: true }];
    }
    return [];
  }
  if (/FROM wf\.EditReason WITH \(UPDLOCK,HOLDLOCK\) WHERE ReasonCode=@code/.test(text)) {
    if (inputs.code === 'STOCK_SHORT') {
      return [{ ReasonCode: 'STOCK_SHORT', AppliesTo: 'REGISTERED,LOADING', RequiresHold: true, IsActive: true }];
    }
    if (inputs.code === 'TRUCK_CHANGE') {
      return [{ ReasonCode: 'TRUCK_CHANGE', AppliesTo: 'CONFIRMED,REGISTERED', RequiresHold: false, IsActive: true }];
    }
    if (inputs.code === 'SO_CANCELLED') {
      return [{ ReasonCode: 'SO_CANCELLED', AppliesTo: 'CONFIRMED,REGISTERED,LOADING,SO_CANCEL,SO_DELETE', RequiresHold: true, IsActive: true }];
    }
    return [];
  }
  if (/SELECT TOP 1 Id FROM wf\.EditRequest WITH \(UPDLOCK,HOLDLOCK\)/.test(text)) {
    const p = state.editRequests.find(r => r.SOID === String(inputs.soid) && r.Status === 'PENDING');
    return p ? [{ Id: p.Id }] : [];
  }
  if (/INSERT INTO wf\.EditRequest/.test(text)) {
    assert.equal(kind, 'tx');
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
      RequestedAt: new Date().toISOString(),
    });
    return [{ Id: id }];
  }
  if (/SELECT 1 AS ok FROM wf\.EditRequest WHERE Id = @id/.test(text)) return [{ ok: 1 }];
  if (/SELECT r\.RequestedBy, CAST\(s\.EmpID AS VARCHAR\(20\)\) AS EmpID/.test(text)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ RequestedBy: row.RequestedBy, EmpID: '4301' }] : [];
  }
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser WHERE Id = @id/.test(text)) {
    if (Number(inputs.id) === 2) return [{ Id: 2, EmpId: '2001', PositionCode: 'DIR-SALE' }];
    if (Number(inputs.id) === 99) return [{ Id: 99, EmpId: '9901', PositionCode: 'OTHER-MGR' }];
    return [{ Id: Number(inputs.id), EmpId: '4301', PositionCode: 'SALE-ISAN' }];
  }
  if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/.test(text)) {
    if (inputs.pos === 'DIR-SALE') return [{ PositionCode: 'DIR-SALE', ReportsTo: null, RecordScope: 'ORG', IsActive: true }];
    if (inputs.pos === 'OTHER-MGR') return [{ PositionCode: 'OTHER-MGR', ReportsTo: null, RecordScope: 'ORG', IsActive: true }];
    return [{ PositionCode: 'SALE-ISAN', ReportsTo: 'DIR-SALE', RecordScope: 'ORG', IsActive: true }];
  }
  if (/FROM wf\.AppUser u/.test(text) && /tree AS/.test(text)) {
    if (inputs.pos === 'DIR-SALE') return [{ Id: 43, EmpId: '4301' }];
    return [{ Id: Number(inputs.id), EmpId: '9901' }];
  }
  if (/SELECT \* FROM wf\.EditRequest WHERE Id = @id/.test(text)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ ...row }] : [];
  }
  if (/SELECT \* FROM wf\.EditRequest WITH \(UPDLOCK,HOLDLOCK\) WHERE Id=@id/.test(text)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    return row ? [{ ...row }] : [];
  }
  if (/UPDATE wf\.EditRequest SET Status='APPROVED'/.test(text)) {
    const row = state.editRequests.find(r => r.Id === Number(inputs.id));
    if (!row || row.Status !== 'PENDING') return { rowsAffected: [0] };
    row.Status = 'APPROVED';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesOrderExt SET IsUnlocked=1/.test(text)) {
    state.salesOrderExtUnlocked += 1;
    return { rowsAffected: [1] };
  }
  if (/COL_LENGTH\('wf\.EditRequest',\s*'RequestType'\)/i.test(text)) {
    return [{ HasCol: 1 }];
  }
  if (/SELECT r\.\*, ISNULL\(r\.RequestType/.test(text)) {
    return state.editRequests.map(r => ({
      ...r,
      ReasonText: r.ReasonCode === 'STOCK_SHORT' ? 'สินค้าไม่พอ ต้องปรับรายการ' : 'ลูกค้ายกเลิกคำสั่งซื้อ',
      ReasonRequiresHold: r.HoldTruck,
      RequestedByName: 'Sale Test',
      DocuNo: 'I69-09999',
      CustName: 'ร้านทดสอบ',
      TripCode: 'T6911-0001',
      TransRegistration: '80-1234',
      TruckPlate: '80-1234',
      IssuedDeliveryNo: state.existing104 ? state.existing104.DocuNo : null,
    }));
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

// Stub socket & native-document-source creditSummary & winspeed-audit cleanly
const sockPath = require.resolve('../services/socket');
require.cache[sockPath] = {
  id: sockPath,
  filename: sockPath,
  loaded: true,
  exports: {
    broadcast: (event, payload) => {
      state?.broadcasts?.push({ event, payload });
    },
  },
};

const sourceMod = require('../services/native-document-source');
const origCreditSummary = sourceMod.creditSummary;
sourceMod.creditSummary = async () => ({ ...state.credit });

const auditPath = require.resolve('../services/winspeed-audit');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: {
    SCREEN: { SO_CONFIRM: 990000001, SO_PICKING: 990000002, SO_UNLOCK: 990000003, SO_SHIP: 990000004 },
    auditUser: u => `wf:${u?.username || u?.sub || 'test'}`,
    writeAudit: async () => 1001,
  },
};

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/edit-requests', '../../routes/edit-requests'],
  ]);
});
test.after(async () => {
  sourceMod.creditSummary = origCreditSummary;
  await app.close();
});
test.beforeEach(resetState);

const warehouse = { sub: 11, role: 'WAREHOUSE' };
const sales = { sub: 43, role: 'SALES' };
const manager = { sub: 2, role: 'MANAGER' };

test('Warehouse picking issues 104 only after the existing 103 approval AI is present', async () => {
  const r = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'PICKING');
  assert.equal(r.body.aiNo, 'AI69-09777');
  assert.equal(r.body.deliveryNo, 'I69-09888');
  assert.equal(r.body.deliverySoid, 901104);
  assert.equal(r.body.alreadyIssued, false);
  assert.ok(state.broadcasts.some(b => b.event === 'so_updated' && b.payload.action === 'picking_issued_104'));

  // Idempotent replay
  const r2 = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.alreadyIssued, true);
  assert.equal(r2.body.deliveryNo, 'I69-09888');
});

test('Warehouse picking auto-approves legacy 103 without AI and issues 104', async () => {
  state.so.Status = 'PENDING_APPROVAL';
  state.bookingApproved = false;
  const r = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'PICKING');
  assert.equal(r.body.aiNo, 'AI69-09777');
  assert.equal(r.body.deliveryNo, 'I69-09888');
  assert.equal(r.body.deliverySoid, 901104);
});

test('Warehouse picking blocks with 409 PICKING_CREDIT_HOLD when customer credit is blocked unless override exists', async () => {
  state.credit = {
    creditHold: true,
    blocked: true,
    isCreditLimitExceeded: true,
    creditExcessAmount: 50000,
    blockReasons: ['เกินวงเงิน 50,000 บาท'],
  };
  const blocked = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'PICKING_CREDIT_HOLD');

  state.hasApprovedCreditOverride = true;
  const unblocked = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(unblocked.status, 200, JSON.stringify(unblocked.body));
  assert.equal(unblocked.body.deliveryNo, 'I69-09888');
});

test('Warehouse picking blocks with 409 PRICE_APPROVAL_PENDING when price approval is pending', async () => {
  state.pendingPriceApproval = true;
  const r = await app.call('PATCH', '/api/so/900103/picking', { user: warehouse, body: {} });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PRICE_APPROVAL_PENDING');
});

test('After 104 is issued, Sales submits Edit/Cancel request with Hold/No-Hold alert and Supervisor approves without mutating WinSpeed 104', async () => {
  state.existing104 = { SOID: 901104, DocuNo: 'I69-09888', AiNo: 'AI69-09777' };

  // 1) Reason with RequiresHold=true triggers HOLD alert for Warehouse
  const createHold = await app.call('POST', '/api/edit-requests', {
    user: sales,
    body: { soid: '900103', reasonCode: 'STOCK_SHORT', reasonDetail: 'เปลี่ยนสูตร 2 ตัน', requestType: 'EDIT' },
  });
  assert.equal(createHold.status, 200, JSON.stringify(createHold.body));
  assert.equal(createHold.body.holdTruck, true);
  assert.equal(createHold.body.stage, 'REGISTERED');
  assert.equal(createHold.body.issuedDeliveryNo, 'I69-09888');
  assert.ok(state.broadcasts.some(b => b.event === 'edit_request' && b.payload.hold === true && b.payload.reasonText === 'สินค้าไม่พอ ต้องปรับรายการ'));

  // 2) Warehouse lists pending alerts and sees requestType, issuedDeliveryNo, holdTruck & reason
  const whList = await app.call('GET', '/api/edit-requests?status=PENDING', { user: warehouse });
  assert.equal(whList.status, 200, JSON.stringify(whList.body));
  assert.equal(whList.body.data.length, 1);
  assert.equal(whList.body.data[0].holdTruck, 1);
  assert.equal(whList.body.data[0].issuedDeliveryNo, 'I69-09888');
  assert.equal(whList.body.data[0].requestType, 'EDIT');

  // 2.5) Out-of-scope manager on a different org branch cannot approve (404)
  const otherMgr = await app.call('PATCH', '/api/edit-requests/1/approve', {
    user: { sub: 99, role: 'MANAGER' },
    body: { note: 'out of scope' },
  });
  assert.equal(otherMgr.status, 404);

  // 2.6) Non-Manager role (APPROVER / ACCOUNTING) cannot approve once 104 is issued (403)
  const nonMgrApprove = await app.call('PATCH', '/api/edit-requests/1/approve', {
    user: { sub: 2, role: 'APPROVER' },
    body: { note: 'non-manager try' },
  });
  assert.equal(nonMgrApprove.status, 403);

  // 3) Manager in chain of command approves -> approved WITHOUT setting IsUnlocked=1 or touching WinSpeed 104
  const beforeCalls = db.calls.length;
  const approve = await app.call('PATCH', '/api/edit-requests/1/approve', { user: manager, body: { note: 'อนุมัติแก้ไข 104 ใน WinSpeed' } });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  assert.equal(approve.body.status, 'APPROVED');
  assert.equal(approve.body.unlocked, false);
  assert.equal(approve.body.winspeedActionRequired, true);
  assert.equal(approve.body.deliveryNo, 'I69-09888');
  assert.equal(state.salesOrderExtUnlocked, 0);
  assert.ok(!db.calls.slice(beforeCalls).some(c => /UPDATE dbo\.SOHD|DELETE FROM dbo\.SO/.test(c.text)));

  // 4) From 104 onward, even edit reasons with RequiresHold=false (e.g. TRUCK_CHANGE) MUST hold the truck
  state.editRequests = [];
  const mustHoldOn104 = await app.call('POST', '/api/edit-requests', {
    user: sales,
    body: { soid: '900103', reasonCode: 'TRUCK_CHANGE', reasonDetail: 'เปลี่ยนทะเบียน 80-9999', requestType: 'EDIT' },
  });
  assert.equal(mustHoldOn104.status, 200, JSON.stringify(mustHoldOn104.body));
  assert.equal(mustHoldOn104.body.holdTruck, true);
});

test('Warehouse picking maps ND_AI_APPROVER_* and PICKING_PURE_CUT_TICKET_NO_104 to HTTP 409 Thai messages', () => {
  const { pickingErrorToHttp } = require('../services/warehouse-picking-104');
  for (const code of [
    'ND_AI_APPROVER_UNCONFIGURED',
    'ND_AI_APPROVER_UNRESOLVED',
    'ND_AI_APPROVER_AMBIGUOUS',
    'PICKING_PURE_CUT_TICKET_NO_104',
  ]) {
    const mapped = pickingErrorToHttp(new Error(`SQL error: ${code}`));
    assert.equal(mapped.status, 409, `${code} must map to HTTP 409`);
    assert.equal(mapped.code, code);
    assert.ok(mapped.message.includes(code));
  }
});
