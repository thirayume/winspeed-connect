'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyAutoVerifyCandidate, runAutoVerifySweep } = require('../services/incident-auto-verify');
const {
  getCurrentBangkokIsoWeekBounds,
  evaluateWeeklyIncidentAlert,
  getWeeklyIncidentAlertStatus,
} = require('../services/incident-weekly-alert');
const h = require('./helpers/route-harness.cjs');

test('classifyAutoVerifyCandidate enforces all hard guards and only closes provably complete rows', () => {
  // Bucket B: SHIP_BEFORE_AI with 116 posted to 107 -> AUTO-VERIFY
  const b = classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 1, HasAny116: 1, HasAny104: 0, HasPosted107: 0 });
  assert.equal(b?.rule, 'SHIP_BEFORE_AI_POSTED_107');

  // Approved AI + 104/116 issued -> AUTO-VERIFY
  const ap = classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', AppvFlag: 'Y', HasPosted116: 0, HasAny116: 0, HasAny104: 1, HasPosted107: 0 });
  assert.equal(ap?.rule, 'SHIP_BEFORE_AI_APPROVED_FOLLOWED');

  // HARD GUARD: Cancelled 103 (Bucket A I69-05851) -> NEVER auto-close
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'C', AppvFlag: 'N', HasPosted116: 1, HasAny116: 1, HasAny104: 1, HasPosted107: 1 }), null);

  // HARD GUARD: Unapproved commercial 103 (Buckets D/E/F) -> NEVER auto-close
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 0, HasAny116: 1, HasAny104: 0, HasPosted107: 0 }), null);

  // HARD GUARD: BOOKING_CHANGED_IN_WINSPEED -> NEVER auto-close
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'BOOKING_CHANGED_IN_WINSPEED', DocuStatus: 'N', AppvFlag: 'Y', HasPosted116: 1, HasAny116: 1, HasAny104: 1, HasPosted107: 1 }), null);

  // Scale/Plate/Weight closed after 107 PostGL='Y' or 116 PostInv='Y'
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'SCALE_TONS_MISMATCH', DocuStatus: 'N', AppvFlag: 'Y', HasPosted116: 0, HasAny116: 0, HasAny104: 1, HasPosted107: 1 })?.rule, 'SCALE_OR_PLATE_POSTED_ACCOUNTING');
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'PLATE_MISMATCH', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 1, HasAny116: 1, HasAny104: 0, HasPosted107: 0 })?.rule, 'SCALE_OR_PLATE_POSTED_ACCOUNTING');
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'PLATE_MISMATCH', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 0, HasAny116: 1, HasAny104: 0, HasPosted107: 0 }), null);
});

test('runAutoVerifySweep updates eligible rows, skips when disabled, and logs ChangeEvent', async () => {
  const events = [];
  const updated = [];
  const sql = { Int: 'int', NVarChar: n => `nvarchar(${n})`, ISOLATION_LEVEL: { SERIALIZABLE: 'ser' } };
  const rows = [
    { Id: 10, IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 1, HasAny116: 1, HasAny104: 0, HasPosted107: 0 },
    { Id: 11, IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'C', AppvFlag: 'N', HasPosted116: 0, HasAny116: 0, HasAny104: 0, HasPosted107: 0 },
    { Id: 12, IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', AppvFlag: 'W', HasPosted116: 0, HasAny116: 0, HasAny104: 0, HasPosted107: 0 },
  ];
  const tx = {
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          assert.match(text, /AckBy = NULL/);
          assert.match(text, /BOOKING_CHANGED_IN_WINSPEED/);
          updated.push(inputs);
          return { recordset: [{ Affected: 1 }] };
        },
      };
    },
  };

  const disabledRes = await runAutoVerifySweep({ isEnabled: async () => false });
  assert.equal(disabledRes.skipped, true);

  const res = await runAutoVerifySweep({
    sql,
    isEnabled: async () => true,
    wfQuery: async () => ({ recordset: rows }),
    wfTransaction: async fn => fn(tx),
    logChangeEvent: async (_tx, evt) => events.push(evt),
  });
  assert.equal(res.closedCount, 1);
  assert.deepEqual(res.closedIds, [10]);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'AUTO_ACK');
  assert.equal(events[0].reasonCode, 'INCIDENT_AUTO_VERIFY');
  assert.equal(events[0].userId, 'SYSTEM');
});

test('getCurrentBangkokIsoWeekBounds starts Monday 00:00 Bangkok (Sunday 17:00 UTC)', () => {
  const b = getCurrentBangkokIsoWeekBounds(new Date('2026-12-22T15:00:00Z')); // Tue 22 Dec 22:00 ICT
  assert.equal(b.weekStartBkkDate, '2026-12-21');
  assert.equal(b.weekStartUtc.toISOString(), '2026-12-20T17:00:00.000Z');
  assert.equal(b.todayBkk, '2026-12-22');
  assert.match(b.weekKey, /^2026-W52$/);
});

test('evaluateWeeklyIncidentAlert respects threshold <= 30, sends 3 channels when > 30, and enforces daily cooldown', async () => {
  const now = new Date('2026-12-22T15:00:00Z');
  const sql = { DateTime2: 'dt2', NVarChar: n => `nvarchar(${n})`, ISOLATION_LEVEL: { SERIALIZABLE: 'ser' } };

  const makeDeps = ({ weeklyCnt, stateJson = '{}' }) => {
    const broadcasts = [];
    const lineCalls = [];
    const obsCalls = [];
    const events = [];
    const savedState = {};
    const tx = {
      request() {
        const inputs = {};
        return {
          input(k, _t, v) { inputs[k] = v; return this; },
          async query(text) {
            if (/wf\.SystemSetting/.test(text)) savedState.val = inputs.val;
            return { recordset: [] };
          },
        };
      },
    };
    const deps = {
      now,
      sql,
      readGlobalDataWindow: async () => ({ businessDate: '2026-01-01', utcInstant: new Date('2025-12-31T17:00:00Z') }),
      wfQuery: async (text) => {
        if (/FROM wf\.SystemSetting/.test(text)) {
          return {
            recordset: [
              { SettingKey: 'INCIDENT_WEEKLY_ALERT_THRESHOLD', SettingValue: '30' },
              { SettingKey: 'INCIDENT_WEEKLY_ALERT_LINE_ENABLED', SettingValue: 'true' },
              { SettingKey: 'INCIDENT_WEEKLY_ALERT_STATE', SettingValue: stateJson },
            ],
          };
        }
        if (/i\.OccurredAt >= @weekStartUtc/.test(text) && /GROUP BY i\.IncidentType/.test(text)) {
          assert.ok(text.includes("LEFT(ISNULL(i.AckNote, N''), 16) <> N'[FALSE_POSITIVE]'"), 'Must use literal LEFT() prefix check for FALSE_POSITIVE');
          assert.ok(text.includes("LEFT(ISNULL(i.AckNote, N''), 16) <> N'[CUTOVER_LEGACY]'"), 'Must use literal LEFT() prefix check for CUTOVER_LEGACY');
          assert.ok(text.includes("LEFT(ISNULL(i.AckNote, N''), 23) <> N'[RESOLVED_BEFORE_WEIGH]'"), 'Must use literal LEFT() prefix check for RESOLVED_BEFORE_WEIGH');
          assert.ok(text.includes("LEFT(ISNULL(i.AckNote, N''), 15) <> N'[CANCELLED_DOC]'"), 'Must use literal LEFT() prefix check for CANCELLED_DOC');
          assert.ok(!text.includes("LIKE N'[FALSE_POSITIVE]%'"), 'Must not use T-SQL LIKE bracket wildcard');
          assert.ok(!text.includes("LIKE N'[CUTOVER_LEGACY]%'"), 'Must not use T-SQL LIKE bracket wildcard');
          return { recordset: [{ IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Status: 'OPEN', AckNote: null, Cnt: weeklyCnt }] };
        }
        if (/i\.Status = 'OPEN'/.test(text) && /GROUP BY i\.IncidentType/.test(text)) {
          return { recordset: [{ IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Cnt: weeklyCnt }] };
        }
        if (/FROM wf\.AppUser u/.test(text)) {
          assert.match(text, /COUNTER_SALES/);
          assert.match(text, /ACCOUNTING/);
          assert.match(text, /MANAGER/);
          assert.match(text, /ADMIN/);
          assert.match(text, /C_LEVEL/);
          return { recordset: [{ LineUserId: 'U1' }, { LineUserId: 'U2' }] };
        }
        return { recordset: [] };
      },
      wfTransaction: async fn => fn(tx),
      logChangeEvent: async (_tx, evt) => events.push(evt),
      broadcast: (name, payload) => broadcasts.push({ name, payload }),
      pushLineFn: async (to, text) => lineCalls.push({ to, text }),
      obsModule: { alert: (msg, key, level) => obsCalls.push({ msg, key, level }) },
    };
    return { deps, broadcasts, lineCalls, obsCalls, events, savedState };
  };

  // <= 30: no alert
  const below = makeDeps({ weeklyCnt: 30 });
  const r1 = await evaluateWeeklyIncidentAlert(below.deps);
  assert.equal(r1.alerted, false);
  assert.equal(r1.reason, 'BELOW_THRESHOLD');
  assert.equal(below.lineCalls.length, 0);

  // > 30: alert fires across Bell Socket.IO, LINE OA Push, Webhook, ChangeEvent, persistent state
  const above = makeDeps({ weeklyCnt: 31 });
  const r2 = await evaluateWeeklyIncidentAlert(above.deps);
  assert.equal(r2.alerted, true);
  assert.equal(r2.lineSent, 2);
  assert.equal(above.broadcasts.length, 1);
  assert.equal(above.broadcasts[0].name, 'incident_weekly_alert');
  assert.equal(above.obsCalls.length, 1);
  assert.equal(above.events.length, 1);
  assert.ok(above.savedState.val);

  // Same-day repeat: COOLDOWN_TODAY
  const repeat = makeDeps({ weeklyCnt: 35, stateJson: above.savedState.val });
  const r3 = await evaluateWeeklyIncidentAlert(repeat.deps);
  assert.equal(r3.alerted, false);
  assert.equal(r3.reason, 'COOLDOWN_TODAY');
  assert.equal(repeat.lineCalls.length, 0);

  // Read-only status endpoint helper
  const status = await getWeeklyIncidentAlertStatus(above.deps);
  assert.equal(status.triggered, true);
  assert.equal(status.weeklyNetCount, 31);
});

test('GET /api/incidents/weekly-alert allows target 5 roles (incl. C_LEVEL) and rejects SALES with 403', async () => {
  const db = h.installDbStub(({ text }) => {
    if (/FROM wf\.SystemSetting/.test(text)) return [{ SettingKey: 'INCIDENT_WEEKLY_ALERT_THRESHOLD', SettingValue: '30' }];
    if (/i\.OccurredAt >= @weekStartUtc/.test(text) && /GROUP BY i\.IncidentType/.test(text)) return [{ IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Status: 'OPEN', Cnt: 5 }];
    if (/i\.Status = 'OPEN'/.test(text) && /GROUP BY i\.IncidentType/.test(text)) return [{ IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Cnt: 5 }];
    return [];
  }, { activeUserIds: h.TEST_USERS });
  const app = await h.startApp([['/api/incidents', '../../routes/incidents']]);
  try {
    for (const role of ['ADMIN', 'MANAGER', 'ACCOUNTING', 'COUNTER_SALES', 'C_LEVEL']) {
      const r = await app.call('GET', '/api/incidents/weekly-alert', { user: { sub: 12, role } });
      assert.equal(r.status, 200, `${role} should get 200`);
      assert.equal(r.body.threshold, 30);
    }
    const denied = await app.call('GET', '/api/incidents/weekly-alert', { user: { sub: 12, role: 'SALES' } });
    assert.equal(denied.status, 403);
  } finally {
    await app.close();
    assert.ok(db);
  }
});
