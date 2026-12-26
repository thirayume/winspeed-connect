'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let qrFlagValue = 'false';
const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath] = {
  id: windowPath,
  filename: windowPath,
  loaded: true,
  exports: {
    readGlobalDataWindow: async () => ({
      businessDate: '2026-01-01',
      utcInstant: new Date('2025-12-31T17:00:00Z'),
    }),
  },
};

const db = h.installDbStub(({ text, inputs }) => {
  if (/FROM\s+wf\.SystemSetting/i.test(text)) {
    if (String(inputs?.k || '').includes('PAPER_COPY_QR_TRACKING_ENABLED') || /PAPER_COPY_QR_TRACKING_ENABLED/.test(text)) {
      return [{ SettingKey: 'PAPER_COPY_QR_TRACKING_ENABLED', SettingValue: qrFlagValue }];
    }
    return [];
  }
  if (/SELECT TOP 2 so\.SalesUserId/.test(text)) return [{ SalesUserId: 12, EmpID: null, InWindow: 1 }];
  if (/SELECT TOP 2 WfRef FROM wf\.v_AllSalesOrders/.test(text)) return [{ WfRef: 'I69-TEST' }];
  if (/FROM wf\.PaperCopy pc/i.test(text) && /DATEDIFF/.test(text)) {
    return [{ Id: 1, SoId: '900', Status: 'PRINTED', DaysStuck: 5 }];
  }
  return [];
}, { activeUserIds: [12] });

const { clearSettingCache } = require('../services/policy-contract');
const user = { sub: 12, role: 'ADMIN' };
let app;

test.before(async () => {
  app = await h.startApp([['/api/papertrail', '../../routes/papertrail']]);
});
test.after(async () => {
  if (app) await app.close();
});

test('PAPER_COPY_QR_TRACKING_ENABLED=false keeps print working without creating PaperCopy and returns empty lost list', async () => {
  qrFlagValue = 'false';
  clearSettingCache();
  const before = db.calls.length;

  const board = await app.call('GET', '/api/papertrail/board?fresh=1', { user });
  assert.equal(board.status, 200);
  assert.equal(board.body.paperCopyQrTrackingEnabled, false);

  const lost = await app.call('GET', '/api/papertrail/lost', { user });
  assert.equal(lost.status, 200);
  assert.deepEqual(lost.body, []);

  const printed = await app.call('POST', '/api/papertrail/900/print', { user, body: { docType: 'ISSUE' } });
  assert.equal(printed.status, 200);
  assert.equal(printed.body.trackingDisabled, true);
  assert.deepEqual(printed.body.copies, []);

  const afterCalls = db.calls.slice(before);
  assert.equal(afterCalls.some(c => /INSERT INTO wf\.PaperCopy/i.test(c.text)), false);
  assert.equal(afterCalls.some(c => /DATEDIFF\(day, pc\.UpdatedAt/i.test(c.text)), false);
});

test('PAPER_COPY_QR_TRACKING_ENABLED=true restores board flag and lost-paper query immediately', async () => {
  qrFlagValue = 'true';
  clearSettingCache();

  const board = await app.call('GET', '/api/papertrail/board?fresh=1', { user });
  assert.equal(board.status, 200);
  assert.equal(board.body.paperCopyQrTrackingEnabled, true);

  const lost = await app.call('GET', '/api/papertrail/lost', { user });
  assert.equal(lost.status, 200);
  assert.equal(Array.isArray(lost.body), true);
  assert.equal(lost.body.length, 1);
  assert.equal(lost.body[0].DaysStuck, 5);
});
