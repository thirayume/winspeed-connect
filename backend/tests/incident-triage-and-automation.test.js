'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const h = require('./helpers/route-harness.cjs');

// Install DB stub BEFORE requiring any service/route so nothing ever binds the real mssql pool.
let currentDbHandler = () => [];
const sharedDb = h.installDbStub((req) => currentDbHandler(req), { activeUserIds: h.TEST_USERS });

const { POLICY_DEFINITIONS, validateSetting } = require('../services/policy-contract');
const {
  INCIDENT_TYPES,
  TRIAGE_TIERS,
  RESOLUTION_CODES,
  ORIGIN_SOURCES,
  STAT_ONLY_AUTO_NOTE,
  getIncidentTriageTier,
  detectScaleIncidents,
  BOOKING_LINES_SQL,
  bookingLineIncidents,
  recordIncidentTx,
} = require('../services/rule-incidents');
const {
  evaluateDraftPriceCompliance,
  promoteDriftedDraftInTx,
} = require('../services/draft-auto-promote');
const {
  AUTO_NOTES,
  classifyAutoVerifyCandidate,
  runHistoricalReconciliationSweep,
} = require('../services/incident-auto-verify');
const {
  WEEKLY_ALERT_ROLES,
  getWeeklyIncidentAlertStatus,
} = require('../services/incident-weekly-alert');
const { createBulkIncidentAcknowledger } = require('../services/incident-ack');
const {
  classifyAuditCategory,
  runIncidentExecutiveReport,
  buildIncidentExecutiveWorkbook,
} = require('../services/incident-executive-report');

test('POLICY_DEFINITIONS includes AUTO_AI_ON_DRAFT_PROMOTE_ENABLED boolean default true', () => {
  const def = POLICY_DEFINITIONS.AUTO_AI_ON_DRAFT_PROMOTE_ENABLED;
  assert.ok(def);
  assert.equal(def.type, 'BOOLEAN');
  assert.equal(def.default, 'true');
  assert.equal(validateSetting('AUTO_AI_ON_DRAFT_PROMOTE_ENABLED', 'false').formattedValue, 'false');
  assert.equal(validateSetting('AUTO_AI_ON_DRAFT_PROMOTE_ENABLED', true).formattedValue, 'true');
  assert.equal(validateSetting('AUTO_AI_ON_DRAFT_PROMOTE_ENABLED', 'maybe').valid, false);
});

test('All 29 INCIDENT_TYPES carry exact triageTier (19 MANUAL_REVIEW / 5 AUTO_VERIFY / 5 STAT_ONLY)', () => {
  const entries = Object.entries(INCIDENT_TYPES);
  assert.equal(entries.length, 29);
  const manual = entries.filter(([, v]) => v.triageTier === TRIAGE_TIERS.MANUAL_REVIEW).map(([k]) => k);
  const autoV = entries.filter(([, v]) => v.triageTier === TRIAGE_TIERS.AUTO_VERIFY).map(([k]) => k);
  const statOnly = entries.filter(([, v]) => v.triageTier === TRIAGE_TIERS.STAT_ONLY).map(([k]) => k);
  assert.equal(manual.length, 19, `manual=${manual.join(',')}`);
  assert.equal(INCIDENT_TYPES.GIVEAWAY_IC_WRONG_GROUP_CRITICAL.severity, 'CRITICAL');
  assert.equal(INCIDENT_TYPES.GIVEAWAY_IC_WRONG_GROUP_CRITICAL.triageTier, TRIAGE_TIERS.MANUAL_REVIEW);
  assert.equal(autoV.length, 5, `autoV=${autoV.join(',')}`);
  assert.equal(statOnly.length, 5, `statOnly=${statOnly.join(',')}`);
  assert.deepEqual(new Set(autoV), new Set([
    'SHIP_BEFORE_AI', 'CONFIRM_WITHOUT_PICKUP_DATE', 'WEIGHT_OUT_OF_TOLERANCE', 'PLATE_MISMATCH', 'SCALE_TONS_MISMATCH',
  ]));
  assert.deepEqual(new Set(statOnly), new Set([
    'BOOKING_SHORT_LEAD_TIME', 'BOOKING_AFTER_TRUCK_ARRIVAL', 'COUPON_SHORT_OR_SWAPPED_AT_SHIP', 'INVOICE_107_REPLACED', 'SHIP_BEFORE_LOAD_ACK',
  ]));
  assert.equal(getIncidentTriageTier('SHIP_BEFORE_AI'), TRIAGE_TIERS.AUTO_VERIFY);
  assert.equal(getIncidentTriageTier('BOOKING_SHORT_LEAD_TIME'), TRIAGE_TIERS.STAT_ONLY);
  assert.equal(getIncidentTriageTier('UNKNOWN_TYPE'), TRIAGE_TIERS.MANUAL_REVIEW);
  assert.equal(RESOLUTION_CODES.RESOLVED_BEFORE_WEIGH, 'RESOLVED_BEFORE_WEIGH');
  assert.equal(ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT, 'SALE_APP_UNCONFIRMED_DRAFT');
});

test('recordIncidentTx inserts STAT_ONLY directly as ACK and includes duplicate BOOKING_AFTER_TRUCK_ARRIVAL guard', async () => {
  const captured = [];
  const tx = {
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          captured.push({ text, inputs });
          if (/COL_LENGTH/i.test(text)) return { recordset: [{ HasCol: 1 }] };
          return { recordset: [] };
        },
      };
    },
  };
  await recordIncidentTx(tx, {
    key: 'BOOKING_AFTER_TRUCK_ARRIVAL:TEST:1',
    type: 'BOOKING_AFTER_TRUCK_ARRIVAL',
    soid: 292500,
    docuNo: 'I69-90001',
    wghdId: 9001,
    originSource: ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT,
    detail: 'test arrival',
  });
  const insertCall = captured.find(c => /INSERT INTO wf\.RuleIncident/i.test(c.text));
  assert.ok(insertCall);
  assert.match(insertCall.text, /'ACK'/);
  assert.match(insertCall.text, /IncidentType = 'BOOKING_AFTER_TRUCK_ARRIVAL'/);
  assert.match(insertCall.text, /SOID = @soid/);
  assert.match(insertCall.text, /WghdId = @wghdId/);
  assert.equal(insertCall.inputs.ackNote, STAT_ONLY_AUTO_NOTE);
});

test('detectScaleIncidents checks screen 990000005 APPROVE and tags originSource with Thai prefix', async () => {
  let capturedSql = '';
  const recorded = [];
  const rows = [
    {
      WghdId: 1, SPID: 1001, DocuNo: 'I69-01', CarNo: '70-1111', BillPlate: '70-1111',
      DateReg: new Date('2026-12-20T09:00:00Z'), DateIn: new Date('2026-12-20T09:05:00Z'), DateOut: new Date('2026-12-20T10:00:00Z'),
      WeightNet: 10000, TotalTon: 10, AppvFlag: 'W', AppvDocuNo: null, ApprovedAt: null,
      ExtSOID: '1001', PickupDueType: 'AUTO_WINSPEED', SourceDraftId: 10, HasSnapshot: 0, HasNativeOrigin: 0,
    },
    {
      WghdId: 2, SPID: 1002, DocuNo: 'I69-02', CarNo: '70-2222', BillPlate: '70-2222',
      DateReg: new Date('2026-12-20T09:00:00Z'), DateIn: new Date('2026-12-20T09:05:00Z'), DateOut: new Date('2026-12-20T10:00:00Z'),
      WeightNet: 10000, TotalTon: 10, AppvFlag: 'W', AppvDocuNo: null, ApprovedAt: null,
      ExtSOID: null, PickupDueType: null, SourceDraftId: null, HasSnapshot: 0, HasNativeOrigin: 0,
    },
  ];
  await detectScaleIncidents('2026-11-01', { minPct: -2, maxPct: 2 }, {
    query: async (sqlText) => { capturedSql = sqlText; return { recordset: rows }; },
    record: async (inc) => recorded.push(inc),
    readMinLeadMinutes: async () => 15,
  });
  assert.match(capturedSql, /990000005/);
  assert.match(capturedSql, /APPROVE/);
  assert.match(capturedSql, /wf\.NativeBookingOrigin/);
  assert.equal(recorded[0].originSource, ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT);
  assert.match(recorded[0].detail, /^\[ร่าง Sale-App ไม่กดยืนยัน\] /);
  assert.equal(recorded[1].originSource, ORIGIN_SOURCES.WINSPEED_DIRECT);
  assert.match(recorded[1].detail, /^\[ใบสั่งจองจาก WinSpeed\] /);
});

test('BOOKING_LINES_SQL selects HasExt and bookingLineIncidents tags originSource & prefix', () => {
  assert.match(BOOKING_LINES_SQL, /AS HasExt/);
  const baseLine = {
    SOID: 777, DocuNo: 'I69-777', DocuDate: new Date('2026-12-20T00:00:00Z'), ListNo: 1, GoodID: 7,
    Price: 9600, Qty: 10, AppSnapshot: 0, AppBill: 0, BasePrice: 10000, Ties: 1,
  };
  const draftBypass = bookingLineIncidents({ ...baseLine, HasExt: 1 });
  assert.equal(draftBypass[0].originSource, ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT);
  assert.match(draftBypass[0].detail, /^\[ร่าง Sale-App ไม่กดยืนยัน — หลุดด่านอนุมัติราคา\] /);

  const direct = bookingLineIncidents({ ...baseLine, HasExt: 0 });
  assert.equal(direct[0].originSource, ORIGIN_SOURCES.WINSPEED_DIRECT);
  assert.match(direct[0].detail, /^\[ใบสั่งจองจาก WinSpeed\] /);
});

test('evaluateDraftPriceCompliance passes compliant/zero-price lines and flags over-max/off-step', async () => {
  const res = await evaluateDraftPriceCompliance(async () => ({
    recordset: [
      { SOID: 555, DocuNo: 'K69-555', DocuDate: new Date('2026-12-21T00:00:00Z'), ListNo: 1, GoodID: 1, Price: 9800, Qty: 10, BasePrice: 10000, CustomerPrice: 0, Ties: 1 },
      { SOID: 555, DocuNo: 'K69-555', DocuDate: new Date('2026-12-21T00:00:00Z'), ListNo: 2, GoodID: 2, Price: 9550, Qty: 5, BasePrice: 10000, CustomerPrice: 0, Ties: 1 },
    ],
  }), 555, { standard: 200, max: 300, step: 100 });
  assert.equal(res.checked, true);
  assert.equal(res.violations.length, 2);
  assert.deepEqual(res.violations.map(v => v.type), ['BOOKING_PRICE_OFF_STEP', 'BOOKING_PRICE_OVER_MAX']);
});

test('promoteDriftedDraftInTx blocks Auto-AI on price violations and calls usp_AutoIssueBookingAI inside savepoint when compliant', async () => {
  const makeTx = ({ priceRows, failAi = false }) => {
    const calls = [];
    const tx = {
      request() {
        const inputs = {};
        const outputs = {};
        return {
          input(k, _t, v) { inputs[k] = v; return this; },
          output(k, _t) { outputs[k] = null; return this; },
          async query(text) {
            calls.push({ kind: 'query', text, inputs: { ...inputs } });
            if (/sp_getapplock/i.test(text)) return { recordset: [{ LockResult: 0 }] };
            if (/SELECT \* FROM wf\.SalesOrder WITH/i.test(text)) {
              return { recordset: [{ Id: 10, WfRef: 'K69-10', SoPrefix: 'K', Status: 'DRAFT', ReservedSOID: 292900, TripId: 1, CreatedAt: new Date() }] };
            }
            if (/SELECT \* FROM wf\.SalesOrderLine WITH/i.test(text)) return { recordset: [] };
            if (/FROM wf\.AppUser WITH \(NOLOCK\) WHERE Role = 'ADMIN'/i.test(text)) return { recordset: [{ Id: 1 }] };
            if (/JOIN dbo\.SODT d WITH \(NOLOCK\)/i.test(text)) return { recordset: priceRows };
            return { recordset: [] };
          },
          async execute(proc) {
            calls.push({ kind: 'exec', proc, inputs: { ...inputs } });
            if (failAi) throw new Error('ND_AI_APPROVER_UNRESOLVED');
            return { output: { AiNo: 'AI69-99999' }, recordset: [{ AiNo: 'AI69-99999' }] };
          },
        };
      },
    };
    return { tx, calls };
  };

  const baseState = {
    exists: true, soid: 292900, docuNo: 'K69-10', docuDate: new Date('2026-12-21'),
    docuStatus: 'N', appvFlag: 'W', appvDocuNo: null, isDrifted: true, reasonCode: 'WGHD_WEIGHED',
  };

  // Case 1: Price violation blocks Auto-AI & records incident + ChangeEvent
  const events1 = [];
  const rec1 = [];
  const c1 = makeTx({
    priceRows: [{ SOID: 292900, DocuNo: 'K69-10', DocuDate: new Date('2026-12-21'), ListNo: 1, GoodID: 1, Price: 9500, Qty: 10, BasePrice: 10000, CustomerPrice: 0, Ties: 1 }],
  });
  const out1 = await promoteDriftedDraftInTx({
    tx: c1.tx, draftId: 10, nativeState: baseState,
    deps: {
      hasColumn: async () => true,
      isAutoAiOnPromoteEnabled: async () => true,
      readDiscountLimits: async () => ({ standard: 200, max: 300, step: 100 }),
      isNativeTarget: async () => 1,
      recordIncidentTx: async (_tx, inc) => rec1.push(inc),
      logChangeEvent: async (_tx, evt) => events1.push(evt),
    },
  });
  assert.equal(out1.promoted, true);
  assert.equal(out1.autoAi.blocked, true);
  assert.equal(c1.calls.some(c => c.kind === 'exec' && c.proc === 'wf.usp_AutoIssueBookingAI'), false);
  assert.equal(rec1.length, 1);
  assert.equal(rec1[0].type, 'BOOKING_PRICE_OVER_MAX');
  assert.equal(rec1[0].originSource, ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT);
  assert.equal(events1.some(e => e.action === 'AUTO_AI_BLOCKED_PRICE_VIOLATION'), true);

  // Case 2: Compliant + enabled + native target -> SAVE TRANSACTION + EXEC wf.usp_AutoIssueBookingAI
  const events2 = [];
  const c2 = makeTx({
    priceRows: [{ SOID: 292900, DocuNo: 'K69-10', DocuDate: new Date('2026-12-21'), ListNo: 1, GoodID: 1, Price: 9900, Qty: 10, BasePrice: 10000, CustomerPrice: 0, Ties: 1 }],
  });
  const out2 = await promoteDriftedDraftInTx({
    tx: c2.tx, draftId: 10, nativeState: baseState,
    deps: {
      hasColumn: async () => true,
      isAutoAiOnPromoteEnabled: async () => true,
      readDiscountLimits: async () => ({ standard: 200, max: 300, step: 100 }),
      isNativeTarget: async () => 1,
      logChangeEvent: async (_tx, evt) => events2.push(evt),
    },
  });
  assert.equal(out2.promoted, true);
  assert.equal(out2.autoAi.issued, true);
  assert.equal(out2.autoAi.aiNo, 'AI69-99999');
  assert.equal(c2.calls.some(c => c.kind === 'query' && /SAVE TRANSACTION sp_auto_ai_promote/i.test(c.text)), true);
  assert.equal(c2.calls.some(c => c.kind === 'exec' && c.proc === 'wf.usp_AutoIssueBookingAI'), true);
  assert.equal(events2.some(e => e.action === 'AUTO_AI_ON_DRAFT_PROMOTE'), true);

  // Case 3: SP failure rolls back savepoint safely, draft promotion still succeeds
  const c3 = makeTx({
    priceRows: [{ SOID: 292900, DocuNo: 'K69-10', DocuDate: new Date('2026-12-21'), ListNo: 1, GoodID: 1, Price: 10000, Qty: 10, BasePrice: 10000, CustomerPrice: 0, Ties: 1 }],
    failAi: true,
  });
  const out3 = await promoteDriftedDraftInTx({
    tx: c3.tx, draftId: 10, nativeState: baseState,
    deps: {
      hasColumn: async () => true,
      isAutoAiOnPromoteEnabled: async () => true,
      readDiscountLimits: async () => ({ standard: 200, max: 300, step: 100 }),
      isNativeTarget: async () => 1,
      logChangeEvent: async () => {},
      logger: { warn: () => {}, error: () => {} },
    },
  });
  assert.equal(out3.promoted, true);
  assert.equal(out3.autoAi.issued, false);
  assert.equal(c3.calls.some(c => c.kind === 'query' && /ROLLBACK TRANSACTION sp_auto_ai_promote/i.test(c.text)), true);
});

test('classifyAutoVerifyCandidate covers 990000005 FP, price violation guard, pickup resolutions, and STAT_ONLY', () => {
  // 990000005 FP beats everything for non-cancelled SHIP_BEFORE_AI
  const fp = classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', HasSaleAppAiBeforeWeighOut: 1, HasOpenPriceViolation: 1 });
  assert.equal(fp.resolutionCode, 'FALSE_POSITIVE');
  assert.equal(fp.note, AUTO_NOTES.SHIP_BEFORE_AI_FALSE_POSITIVE_990000005);

  // Hard guard: open price violation blocks SHIP_BEFORE_AI auto-close
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'SHIP_BEFORE_AI', DocuStatus: 'N', HasOpenPriceViolation: 1, HasPosted116: 1 }), null);

  // CONFIRM_WITHOUT_PICKUP_DATE cases
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', DocuStatus: 'C', HasAnyWeigh: 0 }).resolutionCode, 'CANCELLED_DOC');
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', DocuStatus: 'N', HasAnyWeigh: 0, TripPickupDueDate: '2026-12-28' }).resolutionCode, 'RESOLVED_BEFORE_WEIGH');
  assert.equal(classifyAutoVerifyCandidate({
    IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', DocuStatus: 'N', HasAnyWeigh: 1, ExtPickupDueType: 'EXPLICIT',
    TripUpdatedAt: '2026-12-25T08:00:00Z', FirstWeighAt: '2026-12-25T09:00:00Z',
  }).resolutionCode, 'RESOLVED_BEFORE_WEIGH');
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', DocuStatus: 'N', HasAnyWeigh: 1 }).resolutionCode, 'AUTO_CONFIRMED_VIOLATION');
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', DocuStatus: 'N', HasAnyWeigh: 0 }), null);

  // STAT_ONLY
  assert.equal(classifyAutoVerifyCandidate({ IncidentType: 'BOOKING_SHORT_LEAD_TIME', DocuStatus: 'N' }).resolutionCode, 'AUTO_RECORDED_STAT');
});

test('runHistoricalReconciliationSweep repairs null SOID, dedupes, reclassifies 990000005 FP, and backfills OriginSource', async () => {
  const events = [];
  const executed = [];
  const sql = { Int: 'int', VarChar: n => `varchar(${n})`, NVarChar: n => `nvarchar(${n})`, ISOLATION_LEVEL: { READ_COMMITTED: 'rc', SERIALIZABLE: 'ser' } };
  const makeTx = () => ({
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) { executed.push({ text, inputs }); return { recordset: [{ Affected: 1 }] }; },
      };
    },
  });
  const deps = {
    dryRun: false,
    sql,
    hasColumn: async () => true,
    isEnabled: async () => true,
    wfQuery: async (text, inputs = {}) => {
      if (/i\.IncidentType = 'BOOKING_AFTER_TRUCK_ARRIVAL'[\s\S]*i\.SOID IS NULL/i.test(text)) {
        return { recordset: [{ Id: 1, DocuNo: 'I69-1', WghdId: 100, MatchedSOID: 5001 }, { Id: 2, DocuNo: 'I69-2', WghdId: 200, MatchedSOID: 5002 }] };
      }
      if (/SELECT TOP 1 Id FROM wf\.RuleIncident WITH \(NOLOCK\)/i.test(text)) {
        return { recordset: inputs.soid?.value === 5002 ? [{ Id: 99 }] : [] };
      }
      if (/audit_screen = 990000005/i.test(text) && /LEFT\(ISNULL\(i\.AckNote/.test(text)) {
        return { recordset: [{ Id: 30 }] };
      }
      if (/WHERE i\.OriginSource IS NULL/i.test(text)) {
        return { recordset: [{ Id: 40, ComputedOrigin: 'SALE_APP_UNCONFIRMED_DRAFT' }] };
      }
      return { recordset: [] };
    },
    wfTransaction: async fn => fn(makeTx()),
    logChangeEvent: async (_tx, evt) => events.push(evt),
  };

  const dry = await runHistoricalReconciliationSweep({ ...deps, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.repairedNullSoid, 1);
  assert.equal(dry.dedupedDuplicates, 1);
  assert.equal(dry.reclassifiedFalsePositive990000005, 1);
  assert.equal(dry.backfilledOriginSource, 1);
  assert.equal(events.length, 0);

  const real = await runHistoricalReconciliationSweep(deps);
  assert.equal(real.repairedNullSoid, 1);
  assert.equal(real.dedupedDuplicates, 1);
  assert.equal(real.reclassifiedFalsePositive990000005, 1);
  assert.equal(real.backfilledOriginSource, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'HISTORICAL_RECONCILE');
});

test('getWeeklyIncidentAlertStatus filters weekly trigger strictly to Tier 1 MANUAL_REVIEW and includes C_LEVEL role', async () => {
  assert.ok(WEEKLY_ALERT_ROLES.includes('C_LEVEL'));
  const status = await getWeeklyIncidentAlertStatus({
    now: new Date('2026-12-22T15:00:00Z'),
    sql: { DateTime2: 'dt2' },
    readGlobalDataWindow: async () => ({ businessDate: '2026-01-01', utcInstant: new Date('2025-12-31T17:00:00Z') }),
    wfQuery: async (text) => {
      if (/FROM wf\.SystemSetting/.test(text)) return { recordset: [{ SettingKey: 'INCIDENT_WEEKLY_ALERT_THRESHOLD', SettingValue: '10' }] };
      if (/GROUP BY i\.IncidentType, i\.Severity, i\.Status, i\.AckNote/.test(text)) {
        return {
          recordset: [
            { IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Status: 'OPEN', AckNote: null, Cnt: 4 },
            { IncidentType: 'SHIP_BEFORE_AI', Severity: 'HIGH', Status: 'OPEN', AckNote: null, Cnt: 25 },
            { IncidentType: 'BOOKING_SHORT_LEAD_TIME', Severity: 'WARN', Status: 'ACK', AckNote: STAT_ONLY_AUTO_NOTE, Cnt: 12 },
          ],
        };
      }
      if (/RESOLVED_BEFORE_WEIGH/.test(text) && /SELECT COUNT/.test(text)) return { recordset: [{ Cnt: 3 }] };
      if (/GROUP BY i\.IncidentType, i\.Severity/.test(text)) {
        return {
          recordset: [
            { IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', Cnt: 4 },
            { IncidentType: 'SHIP_BEFORE_AI', Severity: 'HIGH', Cnt: 25 },
          ],
        };
      }
      return { recordset: [] };
    },
  });
  assert.equal(status.triggered, false); // Only 4 Tier 1 <= threshold 10!
  assert.equal(status.weeklyNetCount, 4);
  assert.equal(status.autoVerifiedWeeklyCount, 25);
  assert.equal(status.statOnlyWeeklyCount, 12);
  assert.equal(status.resolvedBeforeWeighWeeklyCount, 3);
  assert.equal(status.autoOpenCount, 25);
  assert.equal(status.weeklyAllOperationalCount, 41);
});

test('acknowledgeIncidentsBulk supports resolutionCode prefixing and selectAllByType', async () => {
  const updated = [];
  const sql = { Int: 'int', DateTime2: 'dt2', VarChar: n => `varchar(${n})`, NVarChar: n => `nvarchar(${n})`, ISOLATION_LEVEL: { SERIALIZABLE: 'ser' } };
  const tx = {
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          if (/SELECT TOP 500 i\.Id/i.test(text)) {
            return { recordset: [{ Id: 11, Status: 'OPEN', IncidentType: 'PLATE_MISMATCH', InScope: 1 }] };
          }
          if (/UPDATE wf\.RuleIncident/i.test(text)) { updated.push({ text, inputs }); }
          return { recordset: [] };
        },
      };
    },
  };
  const bulkAck = createBulkIncidentAcknowledger({
    sql,
    wfQuery: async () => ({}),
    wfTransaction: async fn => fn(tx),
    hasColumn: async () => true,
    currentActorId: () => 1,
    getVisibleScope: async () => ({ all: true, userIds: [], empIds: [] }),
    scopeFilter: () => ({ sql: '1=1', inputs: {} }),
    logChangeEvent: async () => {},
  });
  const res = await bulkAck({
    selectAllByType: true,
    incidentType: 'PLATE_MISMATCH',
    resolutionCode: 'FALSE_POSITIVE',
    note: 'สลับหัวลากชั่วคราว',
    user: { sub: 1, role: 'ADMIN' },
    startUtc: new Date('2025-12-31T17:00:00Z'),
  });
  assert.equal(res.ackedCount, 1);
  assert.equal(res.resolutionCode, 'FALSE_POSITIVE');
  assert.equal(updated[0].inputs.resCode, 'FALSE_POSITIVE');
  assert.match(updated[0].inputs.note, /^\[FALSE_POSITIVE\] /);
});

test('incident routes: paged triage counts/groupSummary, my-action-items, auto-verify/run RBAC', async () => {
  sharedDb.calls.length = 0;
  currentDbHandler = ({ text }) => {
    if (/COL_LENGTH\('wf\.RuleIncident'/i.test(text)) return [{ HasCol: 1 }];
    if (/WITH RankedIncidents/i.test(text)) {
      return [{ Id: 1, IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', SOID: 101, DocuNo: 'I69-1', Status: 'OPEN', ResolutionCode: null, OriginSource: 'WINSPEED_DIRECT', SourceVisible: 1, rn: 1 }];
    }
    if (/AS TotalCount,/.test(text) && !/GROUP BY/i.test(text)) return [{ TotalCount: 1, OpenCount: 1, AckCount: 0 }];
    if (/GROUP BY i\.IncidentType/.test(text)) {
      return [
        { IncidentType: 'BOOKING_PRICE_OVER_MAX', TotalCount: 2, OpenCount: 1 },
        { IncidentType: 'SHIP_BEFORE_AI', TotalCount: 5, OpenCount: 3 },
        { IncidentType: 'BOOKING_SHORT_LEAD_TIME', TotalCount: 4, OpenCount: 0 },
      ];
    }
    if (/i\.IncidentType = 'CONFIRM_WITHOUT_PICKUP_DATE'/.test(text) && /OUTER APPLY/i.test(text)) {
      return [{ IncidentId: 77, SOID: 201, DocuNo: 'I69-201', CustName: 'ลูกค้าทดสอบ', TripId: 88, TripCode: 'T-088', TruckPlate: '70-1234', ConfirmedAt: new Date('2026-12-22T01:00:00Z'), IsMine: 1 }];
    }
    return [];
  };
  const app = await h.startApp([['/api/incidents', '../../routes/incidents']]);
  try {
    const typesRes = await app.call('GET', '/api/incidents/types', { user: { sub: 1, role: 'ADMIN' } });
    assert.equal(typesRes.status, 200);
    assert.equal(typesRes.body.find(t => t.type === 'SHIP_BEFORE_AI').triageTier, 'AUTO_VERIFY');

    const pagedRes = await app.call('GET', '/api/incidents?paged=1&tier=MANUAL_REVIEW', { user: { sub: 1, role: 'ADMIN' } });
    assert.equal(pagedRes.status, 200);
    assert.deepEqual(pagedRes.body.countsByTier, { manualOpen: 1, autoOpen: 3, statTotal: 4, allOpen: 4 });
    assert.equal(pagedRes.body.groupSummary.length, 3);
    assert.equal(pagedRes.body.rows[0].TriageTier, 'MANUAL_REVIEW');

    const actionItems = await app.call('GET', '/api/incidents/my-action-items', { user: { sub: 1, role: 'SALES' } });
    assert.equal(actionItems.status, 200);
    assert.equal(actionItems.body.items.length, 1);
    assert.equal(actionItems.body.items[0].tripId, 88);
    assert.equal(actionItems.body.items[0].isMine, true);

    const deniedVerify = await app.call('POST', '/api/incidents/auto-verify/run', { user: { sub: 1, role: 'SALES' }, body: { dryRun: true } });
    assert.equal(deniedVerify.status, 403);
    const okVerify = await app.call('POST', '/api/incidents/auto-verify/run', { user: { sub: 1, role: 'ADMIN' }, body: { dryRun: true } });
    assert.equal(okVerify.status, 200);
    assert.equal(okVerify.body.dryRun, true);
  } finally {
    await app.close();
  }
});

test('PATCH /api/trips/:id/pickup-date resolves open incident without resetting WarehouseAckAt, blocks when weighed', async () => {
  let weighed = false;
  let tripStatus = 'CONFIRMED';
  sharedDb.calls.length = 0;
  currentDbHandler = ({ text }) => {
    if (/COL_LENGTH\('wf\.RuleIncident'/i.test(text)) return [{ HasCol: 1 }];
    if (/sp_getapplock/i.test(text)) return [{ LockResult: 0 }];
    if (/FROM wf\.SalesTrip\b/i.test(text)) {
      return [{ TripId: 90, TripCode: 'T-090', Status: tripStatus, DocumentRevision: 1, CreatedBy: 1, PickupDueDate: new Date('2026-12-25') }];
    }
    if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) return [];
    if (/FROM wf\.SalesOrderExt e WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) return [{ SOID: '292500', SalesUserId: 1, DocuType: 103 }];
    if (/FROM dbo\.WGHD w WITH \(NOLOCK\)/i.test(text)) return weighed ? [{ Id: 999 }] : [];
    if (/UPDATE wf\.RuleIncident/i.test(text)) return [{ Affected: 2 }];
    return [];
  };
  const app = await h.startApp([['/api/trips', '../../routes/trips']]);
  try {
    const ok = await app.call('PATCH', '/api/trips/90/pickup-date', {
      user: { sub: 1, role: 'SALES' },
      body: { pickupDueDate: '2026-12-29' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.resolvedIncidentCount, 2);
    const updTrip = sharedDb.calls.find(c => /UPDATE wf\.SalesTrip[\s\S]*SET PickupDueDate/i.test(c.text));
    assert.ok(updTrip);
    assert.equal(/WarehouseAckAt/i.test(updTrip.text), false, 'must NOT reset WarehouseAckAt');

    // Clear on CONFIRMED via PUT /api/trips/:id -> 400
    const clearDenied = await app.call('PUT', '/api/trips/90', {
      user: { sub: 1, role: 'ADMIN' },
      body: { expectedRevision: 1, pickupDueDate: null },
    });
    assert.equal(clearDenied.status, 400);

    // Weighing started -> 409
    weighed = true;
    const blocked = await app.call('PATCH', '/api/trips/90/pickup-date', {
      user: { sub: 1, role: 'SALES' },
      body: { pickupDueDate: '2026-12-30' },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'WINSPEED_WEIGHING_STARTED');
  } finally {
    await app.close();
  }
});

test('incident-executive-report builds salesComplianceLeaderboard and 4th Excel sheet with live formulas', async () => {
  assert.equal(classifyAuditCategory('note', 'RESOLVED_BEFORE_WEIGH'), 'RESOLVED_BEFORE_WEIGH');
  assert.equal(classifyAuditCategory('[CANCELLED_DOC] void'), 'CANCELLED_DOC');
  assert.equal(classifyAuditCategory('[AUTO_CONFIRMED_VIOLATION]'), 'AUTO_CONFIRMED_VIOLATION');

  const data = await runIncidentExecutiveReport({ allDates: 'true' }, {
    hasColumn: async () => true,
    readGlobalDataWindow: async () => ({ businessDate: '2026-01-01', utcInstant: new Date('2025-12-31T17:00:00Z') }),
    queryFn: async (text) => {
      if (/AS TotalBookings/i.test(text)) {
        return { recordset: [{ EmpID: 10, TotalBookings: 20 }, { EmpID: 20, TotalBookings: 10 }] };
      }
      return {
        recordset: [
          { Id: 1, IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', Severity: 'WARN', SOID: 1, DocuNo: 'I1', OccurredAt: '2026-12-20T03:00:00Z', Status: 'ACK', ResolutionCode: 'RESOLVED_BEFORE_WEIGH', AckNote: '[RESOLVED_BEFORE_WEIGH] ok', EmpID: 10, EmpCode: 'E10', SalesName: 'Sales A', RegionName: 'North', SourceVisible: 1 },
          { Id: 2, IncidentType: 'BOOKING_PRICE_OVER_MAX', Severity: 'HIGH', SOID: 2, DocuNo: 'I2', OccurredAt: '2026-12-21T03:00:00Z', Status: 'OPEN', OriginSource: 'SALE_APP_UNCONFIRMED_DRAFT', Detail: '[ร่าง Sale-App ไม่กดยืนยัน — หลุดด่านอนุมัติราคา] x', EmpID: 10, EmpCode: 'E10', SalesName: 'Sales A', RegionName: 'North', SourceVisible: 1 },
          { Id: 3, IncidentType: 'BOOKING_SHORT_LEAD_TIME', Severity: 'WARN', SOID: 3, DocuNo: 'I3', OccurredAt: '2026-12-22T03:00:00Z', Status: 'ACK', ResolutionCode: 'AUTO_RECORDED_STAT', AckNote: STAT_ONLY_AUTO_NOTE, EmpID: 20, EmpCode: 'E20', SalesName: 'Sales B', RegionName: 'Central', SourceVisible: 1 },
          { Id: 4, IncidentType: 'CONFIRM_WITHOUT_PICKUP_DATE', Severity: 'WARN', SOID: 4, DocuNo: 'I4', OccurredAt: '2026-12-22T04:00:00Z', Status: 'ACK', ResolutionCode: 'AUTO_CONFIRMED_VIOLATION', AckNote: '[AUTO_CONFIRMED_VIOLATION] x', EmpID: 20, EmpCode: 'E20', SalesName: 'Sales B', RegionName: 'Central', SourceVisible: 1 },
        ],
      };
    },
  });

  const lb = data.salesComplianceLeaderboard;
  assert.equal(data.rows[0].EmpID, 10);
  assert.equal(data.rows[0].EmpCode, 'E10');
  assert.equal(lb.length, 2);
  assert.equal(lb[0].empId, 20); // 2 violations vs 1
  assert.equal(lb[0].totalBookings, 10);
  assert.equal(lb[0].totalViolations, 2);
  assert.equal(lb[0].violationRatePct, 20);
  assert.equal(lb[0].missingPickupViolationCount, 1);
  assert.equal(lb[0].shortLeadTimeCount, 1);
  assert.equal(lb[1].empId, 10);
  assert.equal(lb[1].totalViolations, 1); // RESOLVED_BEFORE_WEIGH excluded!
  assert.equal(lb[1].missingPickupFixedInTimeCount, 1);
  assert.equal(lb[1].draftBypassCount, 1);
  assert.equal(lb[1].priceViolationCount, 1);
  assert.equal(lb[1].violationRatePct, 5);

  const wb = buildIncidentExecutiveWorkbook(data, { companyNameTh: 'บริษัท ทดสอบ' }, null);
  assert.equal(wb.SheetNames[3], 'จัดอันดับพนักงานขาย');
  assert.ok(wb.SheetNames[3].length <= 31);
  const ws4 = wb.Sheets['จัดอันดับพนักงานขาย'];
  assert.ok(Object.values(ws4).some(c => c && typeof c === 'object' && typeof c.f === 'string' && c.f.startsWith('SUM(')));
  assert.ok(Object.values(ws4).some(c => c && typeof c === 'object' && typeof c.f === 'string' && c.f.startsWith('IF(')));
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  assert.ok(buf.length > 1000);
});
