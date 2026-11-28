'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let targetStatus = 'PENDING';
let requestedBy = 10; // MANAGER user 10

const db = h.installDbStub(({ text, inputs }) => {
  if (/SELECT COUNT\(\*\) AS Cnt FROM wf\.PriceApproval/i.test(text)) {
    return [{ Cnt: 0 }];
  }
  if (/FROM wf\.PriceApproval\b/i.test(text)) {
    return [{
      Id: 55,
      SoId: 900,
      GoodId: '1118',
      GoodName: '13-3-23',
      QtyTon: 5,
      RequestedPrice: 15000,
      AnnouncedPrice: 15400,
      DocumentRevision: 1,
      Status: targetStatus,
      RequestedBy: requestedBy,
      SalesUserId: requestedBy,
    }];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) {
    return [{ DocumentRevision: 1, Status: 'DRAFT', DeliveryDate: new Date('2026-11-28T00:00:00Z'), RebateDiscountAmt: 0 }];
  }
  if (/FROM wf\.SalesOrderLine WITH \(HOLDLOCK\)/i.test(text)) {
    return [{ GoodId: '1118', GoodCode: '7-130323', GoodName: '13-3-23', QtyTon: 5, PricePerTon: 15000, IsGiveaway: 0 }];
  }
  if (/FROM wf\.TripMultiCustomerApproval\b/i.test(text)) {
    return [{
      Id: 77,
      TripId: 20,
      TotalAmount: 50000,
      Status: targetStatus,
      RequestedBy: requestedBy,
      SalesUserId: requestedBy,
      CustomerIdsJson: JSON.stringify(['CODE:0340001', 'CODE:0340002']),
    }];
  }
  if (/FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) {
    return [{ TripId: 20, Status: 'DRAFT', DocumentRevision: 1 }];
  }
  if (/FROM wf\.v_TripMember WHERE TripId = @tid/i.test(text)) {
    return [
      { MemberKind: 'DRAFT', MemberId: '900', DocuNo: 'I69-001', CustId: '3001', CustCode: '0340001', CustName: 'A', Status: 'DRAFT' },
      { MemberKind: 'DRAFT', MemberId: '901', DocuNo: 'I69-002', CustId: '3002', CustCode: '0340002', CustName: 'B', Status: 'DRAFT' },
    ];
  }
  if (/FROM wf\.SystemSetting/i.test(text)) {
    return [];
  }
  if (/FROM wf\.EditRequest\b/i.test(text)) {
    return [{ ok: 1, Id: 88, SOID: null, Status: targetStatus, RequestedBy: requestedBy, EmpID: null, HoldTruck: 0 }];
  }
  if (/UPDATE wf\./i.test(text)) {
    return { recordset: [], rowsAffected: [1] };
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const { approvalIdentity, managerApprovesOwn } = require('../services/approval-identity');

let app;
test.before(async () => {
  app = await h.startApp([['/api/edit-requests', '../../routes/edit-requests']]);
});
test.after(async () => {
  if (app) await app.close();
});

test.beforeEach(() => {
  targetStatus = 'PENDING';
  requestedBy = 10;
  db.calls.length = 0;
});

test('managerApprovesOwn allows MANAGER, C_LEVEL, ADMIN and blocks lower roles / lower Access As actors', () => {
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 10, role: 'MANAGER' })), true);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 11, role: 'C_LEVEL' })), true);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 1, role: 'ADMIN' })), true);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 10, role: 'MANAGER', actorSub: 1, actorRole: 'ADMIN', actorRoles: ['ADMIN'], isImpersonating: true })), true);

  assert.equal(managerApprovesOwn(approvalIdentity({ id: 12, role: 'APPROVER' })), false);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 12, role: 'ACCOUNTING' })), false);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 12, role: 'SALES' })), false);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 12, role: 'APPROVER', actorSub: 1, actorRole: 'ADMIN', actorRoles: ['ADMIN'], isImpersonating: true })), false);
  assert.equal(managerApprovesOwn(approvalIdentity({ id: 10, role: 'MANAGER', actorSub: 12, actorRole: 'APPROVER', actorRoles: ['APPROVER'], isImpersonating: true })), false);
});

test('MANAGER can approve and reject own price approval; APPROVER cannot', async () => {
  const manager = { sub: 10, role: 'MANAGER' };
  const appOk = await app.call('PATCH', '/api/edit-requests/price-approvals/55/approve', {
    body: { note: 'ok self' },
    user: manager,
  });
  assert.equal(appOk.status, 200, JSON.stringify(appOk.body));

  const rejOk = await app.call('PATCH', '/api/edit-requests/price-approvals/55/reject', {
    body: { note: 'reject own price test' },
    user: manager,
  });
  assert.equal(rejOk.status, 200, JSON.stringify(rejOk.body));

  requestedBy = 12;
  const approver = { sub: 12, role: 'APPROVER' };
  const appBlocked = await app.call('PATCH', '/api/edit-requests/price-approvals/55/approve', {
    body: { note: 'blocked self' },
    user: approver,
  });
  assert.equal(appBlocked.status, 403);
});

test('MANAGER can approve and reject own multi-cust trip approval; APPROVER cannot', async () => {
  const manager = { sub: 10, role: 'MANAGER' };
  const appOk = await app.call('PATCH', '/api/edit-requests/trip-approvals/77/approve', {
    body: { note: 'ok trip self' },
    user: manager,
  });
  assert.equal(appOk.status, 200, JSON.stringify(appOk.body));

  const rejOk = await app.call('PATCH', '/api/edit-requests/trip-approvals/77/reject', {
    body: { note: 'reject own trip test' },
    user: manager,
  });
  assert.equal(rejOk.status, 200, JSON.stringify(rejOk.body));

  requestedBy = 12;
  const approver = { sub: 12, role: 'APPROVER' };
  const appBlocked = await app.call('PATCH', '/api/edit-requests/trip-approvals/77/approve', {
    body: { note: 'blocked self' },
    user: approver,
  });
  assert.equal(appBlocked.status, 403);
});

test('MANAGER can approve own edit request; APPROVER cannot', async () => {
  const manager = { sub: 10, role: 'MANAGER' };
  const ok = await app.call('PATCH', '/api/edit-requests/88/approve', {
    body: { note: 'self approve edit' },
    user: manager,
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  requestedBy = 12;
  const approver = { sub: 12, role: 'APPROVER' };
  const blocked = await app.call('PATCH', '/api/edit-requests/88/approve', {
    body: { note: 'blocked' },
    user: approver,
  });
  assert.equal(blocked.status, 403);
});
