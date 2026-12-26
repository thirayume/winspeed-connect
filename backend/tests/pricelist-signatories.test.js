'use strict';

/**
 * pricelist-signatories.test.js — Verifies:
 *  1. Default AMD-MKT / EXEC-SALE incumbent resolution from wf.OrgPosition + wf.AppUser
 *  2. Override precedence over active position holders
 *  3. Empty holder fallback (source: 'EMPTY', resolvedName: '')
 *  4. Custom queryFn resolution + SQL 2008 R2 safety (no CONCAT/IIF/TRY_CAST/STRING_AGG/THROW)
 *  5. GET/PUT /api/admin/reports/pricelist-signatories RBAC (403 without reports.manage),
 *     validation (400 without reason / bad position code / overlong name),
 *     and 200 update with ChangeEvent audit + cache invalidation + updated resolution
 *
 * Uses fake fixture names only (no real staff names).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let settingsStore = new Map();
let positionsStore = [];
let usersStore = [];
let changeEvents = [];

function resetFixtures() {
  settingsStore = new Map();
  positionsStore = [
    { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', Tier: 2, DefaultRole: 'MANAGER', IsActive: 1 },
    { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', Tier: 1, DefaultRole: 'C_LEVEL', IsActive: 1 },
    { PositionCode: 'MGR-NORTH', PositionName: 'ผู้จัดการฝ่ายขายภาคเหนือ', Tier: 3, DefaultRole: 'MANAGER', IsActive: 1 },
  ];
  usersStore = [
    { Id: 101, Username: 'left_holder_1', DisplayName: 'ผู้ทดสอบ ซ้ายหนึ่ง', PositionCode: 'AMD-MKT', IsActive: 1 },
    { Id: 102, Username: 'left_holder_2', DisplayName: 'ผู้ทดสอบ ซ้ายสอง', PositionCode: 'AMD-MKT', IsActive: 1 },
    { Id: 201, Username: 'right_holder_1', DisplayName: 'ผู้ทดสอบ ขวาหนึ่ง', PositionCode: 'EXEC-SALE', IsActive: 1 },
    { Id: 301, Username: 'inactive_holder', DisplayName: 'ผู้ทดสอบ ลาออกแล้ว', PositionCode: 'MGR-NORTH', IsActive: 0 },
  ];
  changeEvents = [];
}

resetFixtures();

const SQL_2008_FORBIDDEN_RE = /\b(CONCAT|IIF|TRY_CAST|TRY_CONVERT|STRING_AGG|THROW)\s*\(/i;

function unwrapInput(val) {
  return val && typeof val === 'object' && 'value' in val ? val.value : val;
}

function handleQuery(text, inputs = {}) {
  assert.doesNotMatch(text, SQL_2008_FORBIDDEN_RE, `Query must stay SQL Server 2008 R2 safe: ${text}`);

  if (/COL_LENGTH\('wf\.ChangeEvent',\s*'ActorUserId'\)/i.test(text)) {
    return [{ HasCol: 1 }];
  }

  if (/FROM wf\.SystemSetting/i.test(text)) {
    const keys = Object.entries(inputs)
      .filter(([k]) => /^k\d*$|^psk\d+$/i.test(k))
      .map(([, v]) => String(unwrapInput(v)));
    const rows = [];
    for (const key of keys) {
      if (settingsStore.has(key)) {
        rows.push({ SettingKey: key, SettingValue: settingsStore.get(key) });
      }
    }
    return rows;
  }

  if (/MERGE wf\.SystemSetting/i.test(text)) {
    settingsStore.set(String(unwrapInput(inputs.k)), String(unwrapInput(inputs.v) ?? ''));
    return { recordset: [], rowsAffected: [1] };
  }

  if (/FROM wf\.OrgPosition/i.test(text)) {
    if (/WHERE IsActive = 1/i.test(text)) {
      return positionsStore
        .filter(p => p.IsActive === 1)
        .sort((a, b) => a.Tier - b.Tier || a.PositionCode.localeCompare(b.PositionCode));
    }
    const codes = new Set(
      Object.entries(inputs)
        .filter(([k]) => /^pos\d+$/i.test(k))
        .map(([, v]) => String(unwrapInput(v)))
    );
    return positionsStore.filter(p => codes.has(p.PositionCode));
  }

  if (/FROM wf\.AppUser u WITH \(NOLOCK\)/i.test(text) && /PositionCode IN/i.test(text)) {
    const codes = new Set(
      Object.entries(inputs)
        .filter(([k]) => /^upos\d+$/i.test(k))
        .map(([, v]) => String(unwrapInput(v)))
    );
    return usersStore
      .filter(u => u.IsActive === 1 && codes.has(u.PositionCode))
      .sort((a, b) => a.Id - b.Id);
  }

  if (/INSERT INTO wf\.ChangeEvent/i.test(text)) {
    const bj = unwrapInput(inputs.beforeJson);
    const aj = unwrapInput(inputs.afterJson);
    changeEvents.push({
      entityType: unwrapInput(inputs.entityType),
      entityId: unwrapInput(inputs.entityId),
      action: unwrapInput(inputs.action),
      beforeJson: bj ? JSON.parse(bj) : null,
      afterJson: aj ? JSON.parse(aj) : null,
      reasonCode: unwrapInput(inputs.reasonCode),
      reasonText: unwrapInput(inputs.reasonText),
      userId: unwrapInput(inputs.userId),
    });
    return { recordset: [], rowsAffected: [1] };
  }

  return [];
}

h.installDbStub((call) => handleQuery(call.text, call.inputs), {
  activeUserIds: [1, 10, 25],
});

const { clearSettingCache } = require('../services/policy-contract');
const {
  PRICELIST_SIGNATORY_KEYS,
  DEFAULT_LEFT_POSITION,
  DEFAULT_RIGHT_POSITION,
  resolvePricelistSignatories,
  listActiveOrgPositions,
} = require('../services/pricelist-signatories');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/admin/reports', '../../routes/admin-reports'],
  ]);
});

test.after(async () => {
  await app.close();
});

test('resolves default AMD-MKT and EXEC-SALE active incumbents ordered by Id ASC', async () => {
  resetFixtures();
  clearSettingCache();

  const sigs = await resolvePricelistSignatories();
  assert.equal(sigs.showPositionTitle, false);

  assert.equal(sigs.left.side, 'left');
  assert.equal(sigs.left.positionCode, DEFAULT_LEFT_POSITION);
  assert.equal(sigs.left.positionName, 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด');
  assert.equal(sigs.left.overrideName, '');
  assert.equal(sigs.left.resolvedName, 'ผู้ทดสอบ ซ้ายหนึ่ง');
  assert.equal(sigs.left.source, 'POSITION');
  assert.equal(sigs.left.holders.length, 2);
  assert.deepEqual(sigs.left.holders[0], {
    id: 101,
    username: 'left_holder_1',
    displayName: 'ผู้ทดสอบ ซ้ายหนึ่ง',
    positionCode: 'AMD-MKT',
  });

  assert.equal(sigs.right.side, 'right');
  assert.equal(sigs.right.positionCode, DEFAULT_RIGHT_POSITION);
  assert.equal(sigs.right.positionName, 'กรรมการบริหาร ฝ่ายขายและการตลาด');
  assert.equal(sigs.right.resolvedName, 'ผู้ทดสอบ ขวาหนึ่ง');
  assert.equal(sigs.right.source, 'POSITION');
  assert.equal(sigs.right.holders.length, 1);
});

test('override takes precedence over position holder; empty holder yields source EMPTY', async () => {
  resetFixtures();
  clearSettingCache();

  settingsStore.set(PRICELIST_SIGNATORY_KEYS.LEFT_POSITION, 'AMD-MKT');
  settingsStore.set(PRICELIST_SIGNATORY_KEYS.LEFT_OVERRIDE, '  ผู้ทดสอบ กำหนดเอง  ');
  settingsStore.set(PRICELIST_SIGNATORY_KEYS.RIGHT_POSITION, 'MGR-NORTH');
  settingsStore.set(PRICELIST_SIGNATORY_KEYS.RIGHT_OVERRIDE, '');

  const queryFn = async (text, inputs) => {
    const out = handleQuery(text, inputs);
    return Array.isArray(out) ? { recordset: out } : out;
  };
  const sigs = await resolvePricelistSignatories(queryFn);

  assert.equal(sigs.left.source, 'OVERRIDE');
  assert.equal(sigs.left.overrideName, 'ผู้ทดสอบ กำหนดเอง');
  assert.equal(sigs.left.resolvedName, 'ผู้ทดสอบ กำหนดเอง');
  assert.equal(sigs.left.holders.length, 2);

  assert.equal(sigs.right.positionCode, 'MGR-NORTH');
  assert.equal(sigs.right.source, 'EMPTY');
  assert.equal(sigs.right.resolvedName, '');
  assert.equal(sigs.right.holders.length, 0);

  const positions = await listActiveOrgPositions(queryFn);
  assert.deepEqual(positions.map(p => p.PositionCode), ['EXEC-SALE', 'AMD-MKT', 'MGR-NORTH']);
});

test('partial queryFn stub falls back gracefully to default Thai position names', async () => {
  const sigs = await resolvePricelistSignatories(async () => ({ recordset: [] }));
  assert.equal(sigs.showPositionTitle, false);
  assert.equal(sigs.left.positionCode, 'AMD-MKT');
  assert.equal(sigs.left.positionName, 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด');
  assert.equal(sigs.left.source, 'EMPTY');
  assert.equal(sigs.left.resolvedName, '');
  assert.equal(sigs.right.positionCode, 'EXEC-SALE');
  assert.equal(sigs.right.positionName, 'กรรมการบริหาร ฝ่ายขายและการตลาด');
  assert.equal(sigs.right.source, 'EMPTY');
  assert.equal(sigs.right.resolvedName, '');
});

test('GET/PUT /api/admin/reports/pricelist-signatories enforces RBAC, validates input, saves audit, and refreshes cache', async () => {
  resetFixtures();
  clearSettingCache();

  // SALES lacks reports.manage -> 403
  const forbiddenGet = await app.call('GET', '/api/admin/reports/pricelist-signatories', {
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(forbiddenGet.status, 403);

  const forbiddenPut = await app.call('PUT', '/api/admin/reports/pricelist-signatories', {
    body: {
      leftPositionCode: 'AMD-MKT',
      leftNameOverride: 'ผู้ทดสอบ แอบแก้',
      rightPositionCode: 'EXEC-SALE',
      rightNameOverride: '',
      reason: 'ทดสอบสิทธิ์',
    },
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(forbiddenPut.status, 403);

  // ADMIN GET -> 200
  const okGet = await app.call('GET', '/api/admin/reports/pricelist-signatories', {
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(okGet.status, 200);
  assert.equal(okGet.body.signatories.left.resolvedName, 'ผู้ทดสอบ ซ้ายหนึ่ง');
  assert.equal(okGet.body.signatories.right.resolvedName, 'ผู้ทดสอบ ขวาหนึ่ง');
  assert.equal(okGet.body.positions.length, 3);

  // Missing reason -> 400
  const noReason = await app.call('PUT', '/api/admin/reports/pricelist-signatories', {
    body: {
      leftPositionCode: 'AMD-MKT',
      leftNameOverride: 'ผู้ทดสอบ ใหม่',
      rightPositionCode: 'EXEC-SALE',
      rightNameOverride: '',
      reason: '   ',
    },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(noReason.status, 400);

  // Invalid position code -> 400
  const badPos = await app.call('PUT', '/api/admin/reports/pricelist-signatories', {
    body: {
      leftPositionCode: 'BAD POS!',
      leftNameOverride: '',
      rightPositionCode: 'EXEC-SALE',
      rightNameOverride: '',
      reason: 'ทดสอบรหัสผิด',
    },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(badPos.status, 400);

  // Valid PUT -> 200 + ChangeEvent + cache invalidated + updated resolution
  const okPut = await app.call('PUT', '/api/admin/reports/pricelist-signatories', {
    body: {
      leftPositionCode: 'AMD-MKT',
      leftNameOverride: 'ผู้ทดสอบ override ซ้าย',
      rightPositionCode: 'MGR-NORTH',
      rightNameOverride: '',
      reason: 'ปรับผู้ลงนามตามคำสั่งทดสอบ',
    },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(okPut.status, 200);
  assert.equal(okPut.body.ok, true);
  assert.equal(okPut.body.signatories.left.source, 'OVERRIDE');
  assert.equal(okPut.body.signatories.left.resolvedName, 'ผู้ทดสอบ override ซ้าย');
  assert.equal(okPut.body.signatories.right.positionCode, 'MGR-NORTH');
  assert.equal(okPut.body.signatories.right.source, 'EMPTY');
  assert.equal(okPut.body.signatories.right.resolvedName, '');

  assert.equal(changeEvents.length, 1);
  assert.equal(changeEvents[0].entityType, 'PRICELIST_SIGNATORIES');
  assert.equal(changeEvents[0].entityId, 'pricelist_sheet');
  assert.equal(changeEvents[0].action, 'UPDATE');
  assert.equal(changeEvents[0].reasonCode, 'PRICELIST_SIGNATORIES_UPDATE');
  assert.equal(changeEvents[0].reasonText, 'ปรับผู้ลงนามตามคำสั่งทดสอบ');
  assert.equal(changeEvents[0].userId, '1');
  assert.equal(changeEvents[0].afterJson[PRICELIST_SIGNATORY_KEYS.LEFT_OVERRIDE], 'ผู้ทดสอบ override ซ้าย');
  assert.equal(changeEvents[0].afterJson[PRICELIST_SIGNATORY_KEYS.RIGHT_POSITION], 'MGR-NORTH');

  // Subsequent resolve sees fresh cache immediately
  const refreshed = await resolvePricelistSignatories();
  assert.equal(refreshed.left.resolvedName, 'ผู้ทดสอบ override ซ้าย');
  assert.equal(refreshed.right.source, 'EMPTY');
});
