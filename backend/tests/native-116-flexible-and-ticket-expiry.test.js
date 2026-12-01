'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  POLICY_DEFINITIONS,
  validateSetting,
} = require('../services/policy-contract');
const {
  DEFAULT_LIFE_DAYS,
  DEFAULT_WARNING_DAYS,
  couponExpiry,
  readCouponExpirySettings,
} = require('../services/coupon-expiry-policy');
const { resolveTicketPolicy, evaluateTicketExpiry } = require('../services/ticket-policy');
const { INCIDENT_TYPES } = require('../services/rule-incidents');
const { DEFAULT_VALIDITY_DAYS } = require('../services/rebate-ticket-service');

test('policy defaults and bounds support configurable 180-day ticket life and 30-day alert lead', () => {
  assert.equal(DEFAULT_LIFE_DAYS, 180);
  assert.equal(DEFAULT_WARNING_DAYS, 30);
  assert.equal(DEFAULT_VALIDITY_DAYS, 180);

  assert.equal(POLICY_DEFINITIONS.TICKET_EXPIRY_DEFAULT_DAYS.default, 180);
  assert.equal(POLICY_DEFINITIONS.TICKET_EXPIRY_DEFAULT_DAYS.min, 1);
  assert.equal(POLICY_DEFINITIONS.TICKET_EXPIRY_DEFAULT_DAYS.max, 3650);
  assert.equal(POLICY_DEFINITIONS.CONTROL_TICKET_ALERT_DAYS.default, 30);
  assert.equal(POLICY_DEFINITIONS.CONTROL_TICKET_ALERT_DAYS.max, 365);

  assert.equal(validateSetting('TICKET_EXPIRY_DEFAULT_DAYS', 180).valid, true);
  assert.equal(validateSetting('TICKET_EXPIRY_DEFAULT_DAYS', 365).valid, true);
  assert.equal(validateSetting('TICKET_EXPIRY_DEFAULT_DAYS', 0).valid, false);
  assert.equal(validateSetting('CONTROL_TICKET_ALERT_DAYS', 30).valid, true);
  assert.equal(validateSetting('CONTROL_TICKET_ALERT_DAYS', 120).valid, true);
});

test('readCouponExpirySettings prefers CONTROL_TICKET_ALERT_DAYS when updated and falls back cleanly', async () => {
  const fromControlAlert = await readCouponExpirySettings(async () => ({
    recordset: [
      { SettingKey: 'TICKET_EXPIRY_DEFAULT_DAYS', SettingValue: '210' },
      { SettingKey: 'TICKET_EXPIRY_WARNING_LEAD_DAYS', SettingValue: '15' },
      { SettingKey: 'CONTROL_TICKET_ALERT_DAYS', SettingValue: '45' },
    ],
  }));
  assert.deepEqual(fromControlAlert, { lifeDays: 210, warningDays: 45 });

  const defaults = await readCouponExpirySettings(async () => ({ recordset: [] }));
  assert.deepEqual(defaults, { lifeDays: 180, warningDays: 30 });
  assert.equal(couponExpiry({ issueDate: '2026-01-01' }, '2026-06-30').expiryDate, '2026-06-30');
  assert.equal(evaluateTicketExpiry('2026-07-30', new Date('2026-07-01T00:00:00Z')).status, 'NEAR_EXPIRY');
  assert.equal(typeof resolveTicketPolicy, 'function');
});

test('all 5 flexible WinSpeed 116 RuleIncident types are registered as WARN', () => {
  const keys = [
    'NATIVE_116_BACKDATED_BEFORE_104',
    'NATIVE_116_FUTURE_DATED',
    'NATIVE_116_MISSING_OR_INACTIVE_RECORDER',
    'NATIVE_116_UNMAPPED_OPERATOR',
    'NATIVE_116_OUTSIDE_ORG_SCOPE',
  ];
  for (const key of keys) {
    assert.ok(INCIDENT_TYPES[key], `missing incident type ${key}`);
    assert.equal(INCIDENT_TYPES[key].severity, 'WARN', key);
    assert.ok(INCIDENT_TYPES[key].label && INCIDENT_TYPES[key].label.length > 5, key);
  }
});

test('Migration 302 enforces flexible WinSpeed 116 admission, 2026-12-01 incident cutoff, and SQL Server 2008 safety', () => {
  const up = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '302_native_116_flexible_admission_and_ticket_expiry_policy.sql'),
    'utf8'
  );
  const down = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', 'down', '302_native_116_flexible_admission_and_ticket_expiry_policy.down.sql'),
    'utf8'
  );

  // SQL 2008 compat & transaction markers
  assert.match(up, /^-- @transaction/);
  assert.match(down, /^-- @transaction/);
  assert.doesNotMatch(up, /\bMERGE\b/i);
  assert.doesNotMatch(down, /\bMERGE\b/i);

  // Flexible WinSpeed PFC permission + best-effort operator resolution
  assert.match(up, /IF @priority IS NULL RETURN 1;/);
  assert.match(up, /SET @user=0;SET @emp=0;/);

  // Relaxed 104 <= 116 date check, relaxed future-date & org-scope blocks, preserved reservation floor & 104 <> 'C'
  assert.doesNotMatch(up, /h\.DocuDate<=@date/);
  assert.doesNotMatch(up, /RAISERROR\('NATIVE_116_OPERATOR_OUTSIDE_ORGANIZATION'/);
  assert.match(up, /RAISERROR\('NATIVE_116_RESERVED_BALANCE_BLOCKED'/);
  assert.match(up, /h\.DocuStatus<>'C'/);

  // RuleIncident cutoff 2026-12-01 + all incident types + 180/30 settings
  assert.match(up, /CONVERT\(date,'2026-12-01',120\)/);
  assert.match(up, /NATIVE_116_BACKDATED_BEFORE_104/);
  assert.match(up, /NATIVE_116_FUTURE_DATED/);
  assert.match(up, /NATIVE_116_MISSING_OR_INACTIVE_RECORDER/);
  assert.match(up, /NATIVE_116_UNMAPPED_OPERATOR/);
  assert.match(up, /NATIVE_116_OUTSIDE_ORG_SCOPE/);
  assert.match(up, /TICKET_USED_EXPIRED/);
  assert.match(up, /TICKET_EXPIRY_DEFAULT_DAYS[\s\S]*N'180'/);
  assert.match(up, /CONTROL_TICKET_ALERT_DAYS[\s\S]*N'30'/);
});
