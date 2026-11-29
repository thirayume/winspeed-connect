'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let currentTarget = false;
let historicalInvoiceFixture = false;
let delivery104Fixture = false;
const db = h.installDbStub(({ text }) => {
  if (/SELECT SOID FROM dbo\.SOHD WHERE SOID = @soId/.test(text)) return currentTarget ? [{ SOID: 2 }] : [];
  if (historicalInvoiceFixture && /SELECT TOP 500 CAST\(hd\.SOID/.test(text)) return [{ SoId: '2', WfRef: 'NEW-SO', ShipDate: '2026-01-01' }];
  if (historicalInvoiceFixture && /FROM dbo\.SOInvDT d/.test(text)) return [{ SoId: '2', SOInvID: 7, DocuNo: 'OLD-INVOICE', DocuDate: new Date('2025-12-31T00:00:00Z'), DocuType: 107, PostID: 77 }];
  if (delivery104Fixture && /SELECT TOP 500 CAST\(hd\.SOID/.test(text)) return [{ SoId: '10', Delivery104Id: 20, WfRef: 'I69-05515', ShipDate: '2026-11-29' }];
  if (delivery104Fixture && /FROM dbo\.SOInvDT d/.test(text)) return [{ SoId: '20', SOInvID: 30, DocuNo: 'J69-0001', DocuDate: new Date('2026-11-29T00:00:00Z'), DocuType: 107, PostID: 99 }];
  return [];
}, { activeUserIds: h.TEST_USERS });
let app;
test.before(async () => { app = await h.startApp([['/api/recon', '../../routes/recon']]); });
test.after(async () => { await app.close(); });

test('reconciliation cases, summary and mismatches use the shared business-date boundary', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  for (const [path, predicate] of [
    ['/api/recon/cases?days=400', /hd\.DocuDate >= @globalStartDate/],
    ['/api/recon/summary?days=400&fresh=1', /hd\.DocuDate >= @globalStartDate/],
    ['/api/recon/account-mismatches?days=400', /h\.DocuDate >= @globalStartDate/],
  ]) {
    const before = db.calls.length;
    const result = await app.call('GET', path, { user });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const query = db.calls.slice(before).find(call => predicate.test(call.text));
    assert.ok(query, path);
    assert.equal(query.inputs.globalStartDate, '2026-01-01');
  }
});

test('resolving an old or invalid SO does not write a reconciliation record', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  const before = db.calls.length;
  assert.equal((await app.call('POST', '/api/recon/1/resolve', { user, body: { checkType: 'INVOICE' } })).status, 404);
  assert.equal((await app.call('POST', '/api/recon/not-a-number/resolve', { user, body: { checkType: 'INVOICE' } })).status, 400);
  assert.ok(!db.calls.slice(before).some(call => /MERGE wf\.ReconResolution/.test(call.text)));
});

test('resolving a current SO can proceed', async () => {
  currentTarget = true;
  try {
    const result = await app.call('POST', '/api/recon/2/resolve', { user: { sub: 12, role: 'ACCOUNTING' }, body: { checkType: 'INVOICE' } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(db.calls.some(call => /MERGE wf\.ReconResolution/.test(call.text)));
  } finally { currentTarget = false; }
});

test('historical linked invoice is hidden while posted and GL states remain correct', async () => {
  historicalInvoiceFixture = true;
  try {
    const user = { sub: 12, role: 'ACCOUNTING' };
    const cases = await app.call('GET', '/api/recon/cases', { user });
    assert.equal(cases.status, 200);
    assert.equal(cases.body[0].postInvoiceStatus, 'POSTED');
    assert.equal(cases.body[0].readyForPostInvoice, false);
    assert.equal(cases.body[0].wsInvoiceNo, null);
    assert.equal(cases.body[0].invoiceBeforeWindow, true);
    assert.doesNotMatch(JSON.stringify(cases.body), /OLD-INVOICE/);
    const summary = await app.call('GET', '/api/recon/summary', { user });
    assert.equal(summary.body.postedInvoice, 1);
    assert.equal(summary.body.glVerified, 1);
  } finally { historicalInvoiceFixture = false; }
});

test('the WinSpeed side of the cases is shared for a minute; fresh=1 reads it again; resolutions stay live', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  const count = re => db.calls.filter(call => re.test(call.text)).length;
  const so = /SELECT TOP 500 CAST\(hd\.SOID/, res = /FROM wf\.ReconResolution/;
  await app.call('GET', '/api/recon/summary?days=31&fresh=1', { user });
  const [so0, res0] = [count(so), count(res)];
  await app.call('GET', '/api/recon/summary?days=31', { user });
  await app.call('GET', '/api/recon/cases?days=31', { user });
  assert.equal(count(so), so0, 'served from the shared minute');
  assert.equal(count(res), res0 + 2, 'resolutions read on every request');
  await app.call('GET', '/api/recon/cases?days=31&fresh=1', { user });
  assert.equal(count(so), so0 + 1);
});

test('recon deduplicates 103/104, excludes control tickets, and resolves invoice via Delivery104Id', async () => {
  delivery104Fixture = true;
  try {
    const user = { sub: 12, role: 'ACCOUNTING' };
    const before = db.calls.length;
    const cases = await app.call('GET', '/api/recon/cases?days=14&fresh=1', { user });
    assert.equal(cases.status, 200, JSON.stringify(cases.body));
    const soQuery = db.calls.slice(before).find(c => /SELECT TOP 500 CAST\(hd\.SOID/.test(c.text));
    assert.ok(soQuery);
    assert.match(soQuery.text, /hd\.DocuType IN \(103, 104\)/);
    assert.match(soQuery.text, /hd\.SOID NOT IN \(/);
    assert.match(soQuery.text, /NOT LIKE N'ตั๋วคุม%'/);
    assert.equal(cases.body[0].postInvoiceStatus, 'POSTED');
    assert.equal(cases.body[0].wsInvoiceNo, 'J69-0001');
  } finally { delivery104Fixture = false; }
});
