'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/route-harness.cjs');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const readSql = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');

const sql309 = readSql(migrationsDir, '309_packed_booking_description_and_draft_sync.sql');
const sql309Down = readSql(downDir, '309_packed_booking_description_and_draft_sync.down.sql');
const sql165 = readSql(migrationsDir, '165_giveaway_stays_out_of_winspeed.sql');
const sql306 = readSql(migrationsDir, '306_relax_compartment_weight_rule.sql');

const extractProc = (sqlText, procName) => {
  const batches = splitBatches(sqlText);
  const re = new RegExp(`^ALTER\\s+PROCEDURE\\s+wf\\.${procName}\\b`, 'im');
  const found = batches.filter(b => re.test(b));
  assert.equal(found.length, 1, `Expected 1 ALTER PROCEDURE wf.${procName}`);
  return found[0].slice(found[0].search(re)).trim();
};

const INCOMPAT_RE = /\bCREATE\s+OR\s+ALTER\b|\bTHROW\b|\bIIF\s*\(|TRY_CONVERT|TRY_CAST|\bCONCAT\s*\(|\bOFFSET\b|\bSTRING_AGG\s*\(|\bFETCH\s+NEXT\s+\d+\s+ROWS\b|dbwins_worldfert/i;

// ─────────────────────────────────────────────────────────────────────────────
// 1. Migration 309 + Down 309 SQL Server 2008 R2 Compat 80 & Structure Tests
// ─────────────────────────────────────────────────────────────────────────────

test('migration 309 and down/309 are transactional, SQL 2008 R2 compat 80, and have no dbo DDL or cross-DB writes', () => {
  for (const [label, text] of [['309', sql309], ['down/309', sql309Down]]) {
    assert.match(text, /^-- @transaction/m, `${label} must start with -- @transaction`);
    assert.doesNotMatch(text, /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i, `${label} must not alter dbo.*`);
    const clean = text.replace(/--.*$/gm, '');
    assert.doesNotMatch(clean, INCOMPAT_RE, `${label} must remain SQL 2008 R2 compat 80`);
    for (const batch of splitBatches(text)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must pass cross-DB write check`);
    }
  }
});

test('migration 309 sp_SyncDraftNative103 preserves 306 body and invokes wf.usp_WriteBookingDescription', () => {
  const proc309 = extractProc(sql309, 'sp_SyncDraftNative103');
  const proc306 = extractProc(sql306, 'sp_SyncDraftNative103');

  const addedSnippet = [
    '        DECLARE @ReservedSoidStr VARCHAR(50);',
    '        SET @ReservedSoidStr = CONVERT(VARCHAR(50), @ReservedSoid);',
    '        EXEC wf.usp_WriteBookingDescription @ReservedSoidStr, @SoId;',
  ].join('\n');

  assert.ok(proc309.includes(addedSnippet), 'sp_SyncDraftNative103 must call wf.usp_WriteBookingDescription');
  const stripped = proc309.replace('\n\n' + addedSnippet + '\n', '\n');
  assert.equal(stripped, proc306, 'apart from calling usp_WriteBookingDescription, 309 sp_SyncDraftNative103 must match 306');
});

test('down/309 restores exact baseline wf.usp_WriteBookingDescription (165) and wf.sp_SyncDraftNative103 (306)', () => {
  assert.equal(
    extractProc(sql309Down, 'usp_WriteBookingDescription'),
    extractProc(sql165, 'usp_WriteBookingDescription'),
    'down/309 must restore exact 165 usp_WriteBookingDescription'
  );
  assert.equal(
    extractProc(sql309Down, 'sp_SyncDraftNative103'),
    extractProc(sql306, 'sp_SyncDraftNative103'),
    'down/309 must restore exact 306 sp_SyncDraftNative103'
  );
});

test('migration 309 usp_WriteBookingDescription implements confirmed & draft lookup, packed groups, giveaway exclusion, and standalone control ticket', () => {
  const proc = extractProc(sql309, 'usp_WriteBookingDescription');

  // Confirmed + Draft fallback + clean return before DELETE dbo.SOHDRemark
  assert.match(proc, /FROM dbo\.SOHD h\s+JOIN wf\.SalesOrderExt e ON e\.SOID = CONVERT\(VARCHAR\(50\), h\.SOID\)/i);
  assert.match(proc, /SELECT TOP 1 @ResolvedDraftId = Id\s+FROM wf\.SalesOrder\s+WHERE ReservedSOID = CONVERT\(INT, @SOID\)\s+ORDER BY Id DESC/i);
  assert.match(proc, /IF @FoundConfirmed = 0 AND @FoundDraft = 0\s+RETURN;/i);
  assert.ok(proc.indexOf('IF @FoundConfirmed = 0 AND @FoundDraft = 0') < proc.indexOf('DELETE dbo.SOHDRemark WHERE SOID = @SOID'));

  // Per-bill flags only (no wf.SalesTrip.PreSlingRequired)
  assert.doesNotMatch(proc, /PreSlingRequired/i);
  assert.match(proc, /e\.PSling = 1[\s\S]*e\.IsOwnTruck = 1[\s\S]*e\.NoTruckRequired = 1/);
  assert.match(proc, /o\.PSling = 1[\s\S]*o\.IsOwnTruck = 1[\s\S]*o\.NoTruckRequired = 1/);

  // Group 1: plate + flags combined on same line
  assert.match(proc, /@Plate \+ N' ' \+ @Flags/);

  // Group 2: sale lines only (ISNULL(IsGiveaway, 0) = 0 AND LoadSequence IS NOT NULL) + fn_ExtractFormulaName
  assert.match(proc, /ISNULL\(e\.IsGiveaway, 0\) = 0 AND e\.LoadSequence IS NOT NULL/);
  assert.match(proc, /ISNULL\(sol\.IsGiveaway, 0\) = 0 AND sol\.LoadSequence IS NOT NULL/);
  assert.match(proc, /wf\.fn_ExtractFormulaName/);

  // Group 3: deduplicated remarks joined with ' / '
  assert.match(proc, /N' \/ '/);

  // Standalone Control Ticket line
  assert.match(proc, /EXEC wf\.usp_WriteControlTicketRemark @SOID, @ResolvedDraftId, @Ticket;/);

  // Group 4: greedy <=100 char giveaway packing
  assert.match(proc, /N'ของแถม: ' \+ @Token/);
  assert.match(proc, /LEN\(@GiftBuf\) \+ 2 \+ LEN\(@Token\) <= 100/);
  assert.match(proc, /@GiftBuf \+ N', ' \+ @Token/);

  // Group 5: rebate summary
  assert.match(proc, /N'หักรีเบท = '/);
});

test('greedy 100-char giveaway packing logic packs multiple items up to 100 chars and wraps cleanly to next line', () => {
  function packGiveaways(tokens) {
    const out = [];
    let buf = '';
    for (const raw of tokens) {
      const token = String(raw || '').trim();
      if (!token) continue;
      if (!buf) {
        buf = `ของแถม: ${token}`;
      } else if (buf.length + 2 + token.length <= 100) {
        buf = `${buf}, ${token}`;
      } else {
        out.push(buf);
        buf = `ของแถม: ${token}`;
      }
    }
    if (buf) out.push(buf);
    return out;
  }

  const lines1 = packGiveaways(['เสื้อ 5 ชิ้น', 'หมวก 2 ชิ้น']);
  assert.deepEqual(lines1, ['ของแถม: เสื้อ 5 ชิ้น, หมวก 2 ชิ้น']);
  assert.ok(lines1[0].length <= 100);

  // Boundary: "ของแถม: " (8) + 45 = 53; + ", " (2) + 45 = 100 (fits on 1 line); + ", " + "ก 1 ชิ้น" (exceeds 100 -> new line)
  const tokA = 'ป'.repeat(43) + ' 1'; // 45
  const tokB = 'ข'.repeat(43) + ' 2'; // 45
  const tokC = 'ค 3 ชิ้น';
  const lines2 = packGiveaways([tokA, tokB, tokC]);
  assert.equal(lines2.length, 2);
  assert.equal(lines2[0].length, 100);
  assert.equal(lines2[1], `ของแถม: ${tokC}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. booking-description.js Service Unit Tests
// ─────────────────────────────────────────────────────────────────────────────

test('booking-description service uses .query() only (compatible with .query-only test mocks) and refreshes unlocked confirmed + draft 103s', async () => {
  const queries = [];
  const queryOnlyTx = {
    request() {
      const inputs = {};
      return {
        input(name, type, value) { inputs[name] = value; return this; },
        async query(text) {
          queries.push({ text, inputs: { ...inputs } });
          if (/FROM wf\.SalesOrderExt e/i.test(text)) {
            return { recordset: [{ SOID: '50103' }, { SOID: '50104' }] };
          }
          if (/FROM wf\.SalesOrder WITH \(NOLOCK\)/i.test(text)) {
            return { recordset: [{ DraftId: 10, ReservedSOID: 70010 }, { DraftId: 11, ReservedSOID: 70011 }] };
          }
          return { recordset: [] };
        },
      };
    },
  };

  const { refreshBookingDescription, refreshUnlockedTripDescriptions } = require('../services/booking-description');

  // Verify SQL 2008 compat in service queries (no TRY_CAST)
  const res = await refreshUnlockedTripDescriptions(queryOnlyTx, 88, { skipDraftIds: [10] });
  assert.deepEqual(res.refreshed, [
    { soid: '50103', draftId: null },
    { soid: '50104', draftId: null },
    { soid: '70011', draftId: 11 },
  ]);

  const execCalls = queries.filter(q => /EXEC wf\.usp_WriteBookingDescription/i.test(q.text));
  assert.equal(execCalls.length, 3);
  assert.deepEqual(execCalls.map(c => c.inputs), [
    { soid: '50103', draftId: null },
    { soid: '50104', draftId: null },
    { soid: '70011', draftId: 11 },
  ]);
  for (const q of queries) {
    assert.doesNotMatch(q.text, /\bTRY_CAST\b|\bTRY_CONVERT\b|\bIIF\s*\(|\bCONCAT\s*\(/i);
  }

  assert.equal(await refreshBookingDescription(queryOnlyTx, null, null), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. so.js & trips.js Route Behavior Tests (Stubbed DB, Zero Real Pool)
// ─────────────────────────────────────────────────────────────────────────────

const state = {
  soMode: 'CONFIRMED',
  draftRow: {
    Id: 7001, WfRef: 'I69-07001', SoPrefix: 'I', CustId: '1086', CustName: 'ร้านทดสอบ',
    Status: 'DRAFT', SalesUserId: 43, RebateDiscountAmt: 0, TripId: 15, TruckPlate: '70-1234',
    DocumentRevision: 1, PricingFingerprint: 'fp-1', RequiresPriceApproval: 0, PriceApprovalStatus: 'NONE',
    ReservedSOID: 77001,
  },
  confirmedRow: {
    Id: '289031', WfRef: 'I69-05288', SoPrefix: 'I', CustId: '1086', CustName: 'ร้านทดสอบ',
    Status: 'CONFIRMED', SalesUserId: 43, ImportedDocuNo: 'I69-05288', TripId: 15, TruckPlate: '70-1234',
  },
  beforeLines: [
    { SoId: '289031', LineNum: 1, GoodId: 1118, QtyTon: 1, QtyBag: 20, PricePerTon: 18200, IsGiveaway: false },
  ],
  siblingSoids: ['289032'],
  draftLineInserts: [],
  lineExtInserts: [],
  descExecs: [],
};

const db = h.installDbStub(({ kind, text, inputs }) => {
  const q = String(text || '');
  if (/EXEC wf\.usp_WriteBookingDescription/i.test(q)) {
    state.descExecs.push({ ...inputs });
    return [];
  }
  if (/AS LockResult/i.test(q)) return [{ LockResult: 0 }];
  if (/WHERE CustID=@scopeCustomerId/i.test(q)) return [{ CustID: 1086, CustCode: 'C-1086' }];
  if (/WHERE c\.CustID=@visibilityCustId/i.test(q)) return [{ ok: 1 }];
  if (/FROM wf\.GiveawayItemMapping/i.test(q)) return [{ Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว' }];
  if (/FROM wf\.v_GiveawayBudgetStatus/i.test(q)) {
    return [{ Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว', BudgetQty: 5000, WithdrawnQty: 0, RemainingQty: 5000 }];
  }
  if (/FROM dbo\.EMCust/i.test(q)) return [{ CustID: 1086, CustCode: 'C-1086', CustName: 'ร้านทดสอบ' }];
  if (/FROM dbo\.EMSetPriceHD/i.test(q)) return [{ SetPriceID: 1, ListNo: 1, AnnouncedPrice: 18200, PriceSource: 'EMSetPrice' }];
  if (/AS TotalOutstanding/i.test(q)) return [{ TotalOutstanding: 0 }];
  if (/INSERT INTO wf\.SalesTrip/i.test(q) && /OUTPUT inserted\.TripId/i.test(q)) return [{ TripId: 15 }];
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/i.test(q)) {
    return [state.soMode === 'CONFIRMED' ? state.confirmedRow : state.draftRow];
  }
  if (/FROM wf\.v_AllSalesOrderLines WHERE/i.test(q)) return state.beforeLines;
  if (/SELECT TOP 1 DocuType, DocuStatus FROM dbo\.SOHD/i.test(q)) return [{ DocuType: 103, DocuStatus: 'N' }];
  if (/SELECT SOID FROM dbo\.SOHD\s+WITH\(UPDLOCK,HOLDLOCK\)\s+WHERE SOID=@id AND DocuType=103/i.test(q)) return [{ SOID: 289031 }];
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)/i.test(q)) {
    if (/WHERE TripId = @id/i.test(q)) return [];
    return [{ ...state.draftRow }];
  }
  if (/INSERT INTO wf\.SalesOrder\s*\(/i.test(q) && /OUTPUT/i.test(q)) return [{ Id: 7002 }];
  if (/INSERT INTO wf\.SalesOrderLine\b/i.test(q)) {
    state.draftLineInserts.push({ ...inputs });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.SalesOrderLineExt/i.test(q)) {
    state.lineExtInserts.push({ ...inputs });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT e\.SOID\s+FROM wf\.SalesOrderExt e WITH \(UPDLOCK, HOLDLOCK\)/i.test(q) && /e\.SOID <> @excl/i.test(q)) {
    return state.siblingSoids.map(s => ({ SOID: s }));
  }
  if (/SELECT TripId, Status, TransRegistration FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\)/i.test(q)) {
    return [{ TripId: 15, Status: 'CONFIRMED', TransRegistration: '70-0001' }];
  }
  if (/SELECT TripId, Status FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\) WHERE TripId = @tripLockId/i.test(q)) {
    return [{ TripId: 15, Status: 'DRAFT' }];
  }
  if (/SELECT 1 AS ok FROM wf\.SalesTrip/i.test(q)) return [{ ok: 1 }];
  if (/SELECT \* FROM wf\.SalesTrip WITH \(UPDLOCK,HOLDLOCK\) WHERE TripId=@id/i.test(q)) {
    return [{ TripId: 15, TripCode: 'T-15', Status: 'CONFIRMED', DocumentRevision: 1, CreatedBy: 43, TransRegistration: '70-1234', TruckTypeId: '10w', TruckCapacityTon: 15, LoadPlanStatus: 'DRAFT', LoadPlanRevision: 1 }];
  }
  if (/SELECT \* FROM wf\.SalesTrip WITH \(UPDLOCK, ROWLOCK\) WHERE TripId = @tripId/i.test(q)) {
    return [{ TripId: 15, TripCode: 'T-15', Status: 'CONFIRMED', DocumentRevision: 1, CreatedBy: 43, TransRegistration: '70-1234', TruckTypeId: '10w', TruckCapacityTon: 15, LoadPlanStatus: 'DRAFT', LoadPlanRevision: 1 }];
  }
  if (/FROM wf\.SalesTrip t/i.test(q)) {
    return [{ TripId: 15, TripCode: 'T-15', Status: 'CONFIRMED', DocumentRevision: 1, CreatedBy: 43, TransRegistration: '70-1234', TruckTypeId: '10w', TruckCapacityTon: 15, LoadPlanStatus: 'DRAFT', LoadPlanRevision: 1 }];
  }
  if (/FROM wf\.SalesOrderExt e WITH \(UPDLOCK, HOLDLOCK\)/i.test(q)) {
    return [{ SOID: '289031', NoTruckRequired: 0, SoPrefix: 'I', DocuType: 103, DocuStatus: 'N', TruckPlate: '70-1234' }];
  }
  if (/FROM wf\.SalesOrderExt e WITH \(NOLOCK\)/i.test(q) && /NOT EXISTS/i.test(q)) {
    return [{ SOID: '289031' }];
  }
  if (/SELECT Id AS DraftId, ReservedSOID\s+FROM wf\.SalesOrder WITH \(NOLOCK\)/i.test(q)) {
    return [{ DraftId: 7001, ReservedSOID: 77001 }];
  }
  if (/SELECT \(SELECT COUNT\(\*\) FROM wf\.SalesOrder/i.test(q)) {
    if (Number(inputs.id) === 7001) return [{ DraftCount: 1, NativeCount: 0 }];
    return [{ DraftCount: 0, NativeCount: 1 }];
  }
  if (/UPDATE o SET TripId=@tripId/i.test(q)) return { recordset: [], rowsAffected: [1] };
  if (/UPDATE e SET TripId=@tripId/i.test(q)) return { recordset: [], rowsAffected: [1] };
  if (/FROM wf\.TruckType/i.test(q)) return [{ Id: '10w', Name: '10 ล้อ', MaxWeightMain: 15, MaxWeightTrailer: null, IsActive: 1 }];
  if (/FROM wf\.v_TripMember/i.test(q)) {
    return [
      { TripId: 15, MemberKind: 'CONFIRMED', MemberId: '289031', SOID: 289031, DocuNo: 'I69-05288', Status: 'CONFIRMED' },
      { TripId: 15, MemberKind: 'DRAFT', MemberId: '7001', SOID: null, DocuNo: 'I69-07001', Status: 'DRAFT' },
    ];
  }
  if (/FROM wf\.SalesOrderLine l/i.test(q)) {
    return [{ MemberKind: 'DRAFT', MemberId: '7001', LineNum: 1, QtyTon: 5 }];
  }
  if (/FROM wf\.SalesOrderExt e/i.test(q) && /JOIN dbo\.SODT d/i.test(q)) {
    return [{ MemberKind: 'CONFIRMED', MemberId: '289031', LineNum: 1, QtyTon: 5 }];
  }
  if (/SELECT CAST\(b\.SOID AS VARCHAR\(50\)\) AS BookingSOID/i.test(q)) {
    return [{ BookingSOID: '289031', PkgStatus: 'N', AiNo: null, IsLoaded: 0, DeliverySOID: null, DeliveryNo: null }];
  }
  if (/HasProcs/i.test(q)) return [{ HasProcs: 0 }];
  return [];
}, { activeUserIds: h.TEST_USERS });

// Mock price-authority + credit + draft-native-103 to keep tests focused and deterministic
const pricePath = require.resolve('../services/price-authority');
const origPrice = require(pricePath);
require.cache[pricePath].exports = {
  ...origPrice,
  evaluateLinePrice: async (l) => ({
    requiresApproval: false,
    announcedPrice: Number(l?.pricePerTon) || 18200,
    requestedPrice: Number(l?.pricePerTon) || 18200,
    deviationPerTon: 0,
    totalDeviation: 0,
    priceSource: 'EMSetPrice',
  }),
  resolveAuthoritativePrice: async () => ({ hasAnnouncedPrice: true, announcedPrice: 18200 }),
  readDiscountLimits: async () => ({ stepPerTon: 100, maxDiscountPerTon: 500 }),
  priceRuleError: () => null,
};

let app;
test.before(async () => {
  app = await h.startApp([['/api/so', '../../routes/so'], ['/api/trips', '../../routes/trips']]);
});
test.after(async () => {
  if (app) await app.close();
});

test.beforeEach(() => {
  db.calls.length = 0;
  state.draftLineInserts.length = 0;
  state.lineExtInserts.length = 0;
  state.descExecs.length = 0;
  state.soMode = 'CONFIRMED';
});

const sales = { sub: 43, role: 'SALES' };
const admin = { sub: 1, role: 'ADMIN' };
const warehouse = { sub: 2, role: 'WAREHOUSE' };

const mixedLines = [
  { goodId: '28000', goodName: 'shirt', qtyTon: 2, pieceQty: 2, pricePerTon: 0, isGiveaway: true, giveawayApprovalStatus: 'APPROVED', loadSequence: 99 },
  { goodId: '1118', goodName: '15-15-15', qtyTon: 2, pricePerTon: 18200, isGiveaway: false },
  { goodId: '1119', goodName: '0-0-60', qtyTon: 3, pricePerTon: 18200, isGiveaway: false },
];

test('POST /api/so excludes giveaways from LoadSequence and numbers sale lines 1..N when loadInOrder=true; clears all when loadInOrder=false', async () => {
  const rTrue = await app.call('POST', '/api/so', {
    user: sales,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-1234', loadInOrder: true, lines: mixedLines,
    },
  });
  assert.equal(rTrue.status, 200, JSON.stringify(rTrue.body));
  assert.deepEqual(
    state.draftLineInserts.map(x => ({ lineNum: x.lineNum, isGiveaway: x.isGiveaway, loadSequence: x.loadSequence })),
    [
      { lineNum: 1, isGiveaway: 1, loadSequence: null },
      { lineNum: 2, isGiveaway: 0, loadSequence: 1 },
      { lineNum: 3, isGiveaway: 0, loadSequence: 2 },
    ]
  );

  state.draftLineInserts.length = 0;
  const rFalse = await app.call('POST', '/api/so', {
    user: sales,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-1234', loadInOrder: false,
      lines: [
        { goodId: '1118', goodName: '15-15-15', qtyTon: 2, pricePerTon: 18200, isGiveaway: false, loadSequence: 5 },
      ],
    },
  });
  assert.equal(rFalse.status, 200, JSON.stringify(rFalse.body));
  assert.equal(state.draftLineInserts[0].loadSequence, null);
});

test('PUT /api/so/:id (DRAFT) excludes giveaways from LoadSequence and clears LoadSequence when loadInOrder=false', async () => {
  state.soMode = 'DRAFT';
  const r = await app.call('PUT', '/api/so/7001', {
    user: sales,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-1234', loadInOrder: true, lines: mixedLines,
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    state.draftLineInserts.map(x => ({ lineNum: x.lineNum, isGiveaway: x.isGiveaway, loadSequence: x.loadSequence })),
    [
      { lineNum: 1, isGiveaway: 1, loadSequence: null },
      { lineNum: 2, isGiveaway: 0, loadSequence: 1 },
      { lineNum: 3, isGiveaway: 0, loadSequence: 2 },
    ]
  );

  state.draftLineInserts.length = 0;
  const rOff = await app.call('PUT', '/api/so/7001', {
    user: sales,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-1234', loadInOrder: false,
      lines: [{ goodId: '1118', goodName: '15-15-15', qtyTon: 2, pricePerTon: 18200, isGiveaway: false, loadSequence: 7 }],
    },
  });
  assert.equal(rOff.status, 200, JSON.stringify(rOff.body));
  assert.equal(state.draftLineInserts[0].loadSequence, null);
});

test('PUT /api/so/:id (CONFIRMED) excludes giveaways, honors loadInOrder, preserves loadSequence when undefined, and refreshes sibling descriptions', async () => {
  state.soMode = 'CONFIRMED';
  const r = await app.call('PUT', '/api/so/289031', {
    user: admin,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-9999', loadInOrder: true, lines: mixedLines,
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    state.lineExtInserts.map(x => ({ isGiveaway: x.isGiveaway, loadSequence: x.loadSequence })),
    [
      { isGiveaway: 1, loadSequence: null },
      { isGiveaway: 0, loadSequence: 1 },
      { isGiveaway: 0, loadSequence: 2 },
    ]
  );
  // Sibling SO 289032 description was refreshed via EXEC wf.usp_WriteBookingDescription
  assert.ok(state.descExecs.some(d => d.soid === '289032' && d.draftId === null), 'sibling 289032 must be refreshed');

  // Backwards compat when loadInOrder === undefined
  state.lineExtInserts.length = 0;
  const rCompat = await app.call('PUT', '/api/so/289031', {
    user: admin,
    body: {
      soPrefix: 'I', custId: '1086', custName: 'ร้านทดสอบ', deliveryDate: '2026-12-01',
      truckPlate: '70-9999',
      lines: [
        { goodId: '28000', goodName: 'shirt', qtyTon: 1, pieceQty: 1, pricePerTon: 0, isGiveaway: true, giveawayApprovalStatus: 'APPROVED', loadSequence: 8 },
        { goodId: '1118', goodName: '15-15-15', qtyTon: 2, pricePerTon: 18200, isGiveaway: false, loadSequence: 4 },
      ],
    },
  });
  assert.equal(rCompat.status, 200, JSON.stringify(rCompat.body));
  assert.deepEqual(
    state.lineExtInserts.map(x => ({ isGiveaway: x.isGiveaway, loadSequence: x.loadSequence })),
    [
      { isGiveaway: 1, loadSequence: null },
      { isGiveaway: 0, loadSequence: 4 },
    ]
  );
});

test('trips.js routes refresh unlocked booking descriptions on POST /trips, PUT /trips/:id, PUT /load-plan, and warehouse-confirm', async () => {
  // 1. POST /api/trips (with no plate so draft did not trigger syncDraftNative103)
  const rCreate = await app.call('POST', '/api/trips', {
    user: admin,
    body: { orderIds: [7001, 289031], remark: 'ทริปทดสอบ' },
  });
  assert.equal(rCreate.status, 200, JSON.stringify(rCreate.body));
  assert.ok(state.descExecs.some(d => d.soid === '289031'), 'POST /api/trips refreshes confirmed 103');
  assert.ok(state.descExecs.some(d => d.soid === '77001' && d.draftId === 7001), 'POST /api/trips refreshes non-synced reserved draft');

  // 2. PUT /api/trips/:id
  state.descExecs.length = 0;
  const rPut = await app.call('PUT', '/api/trips/15', {
    user: admin,
    body: { expectedRevision: 1, transRegistration: '70-8888', pSling: true, loadInOrder: true },
  });
  assert.equal(rPut.status, 200, JSON.stringify(rPut.body));
  assert.ok(state.descExecs.some(d => d.soid === '289031'), 'PUT /api/trips/:id refreshes confirmed 103');

  // 3. PUT /api/trips/:id/load-plan
  state.descExecs.length = 0;
  const rLoadPlan = await app.call('PUT', '/api/trips/15/load-plan', {
    user: sales,
    body: {
      expectedRevision: 1,
      lines: [
        { memberKind: 'CONFIRMED', memberId: '289031', lineNum: 1, loadSequence: 1, masterQty: 5, childQty: 0 },
        { memberKind: 'DRAFT', memberId: '7001', lineNum: 1, loadSequence: 2, masterQty: 5, childQty: 0 },
      ],
    },
  });
  assert.equal(rLoadPlan.status, 200, JSON.stringify(rLoadPlan.body));
  assert.ok(state.descExecs.some(d => d.soid === '289031'));
  assert.ok(state.descExecs.some(d => d.soid === '77001' && d.draftId === 7001));

  // 4. POST /api/trips/:id/load-plan/warehouse-confirm
  state.descExecs.length = 0;
  const rWh = await app.call('POST', '/api/trips/15/load-plan/warehouse-confirm', {
    user: warehouse,
    body: {
      truckTypeId: '10w',
      sequences: [
        { memberKind: 'CONFIRMED', memberId: '289031', lineNum: 1, loadSequence: 2, masterQty: 5, childQty: 0 },
      ],
    },
  });
  assert.equal(rWh.status, 200, JSON.stringify(rWh.body));
  assert.ok(state.descExecs.some(d => d.soid === '289031'));
});
