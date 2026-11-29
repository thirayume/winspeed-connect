'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatThaiBeDate,
  formatThaiBeMonthYear,
  formatThaiBeYearMonth,
  formatThaiMoney,
  formatThaiNumber,
  bangkokDateIso,
} = require('../services/thai-format');

test('formatThaiBeDate handles ISO dates, UTC datetimes, plain wall-clock timestamps, and BE strings', () => {
  assert.equal(formatThaiBeDate(null), '');
  assert.equal(formatThaiBeDate(''), '');
  assert.equal(formatThaiBeDate('2026-11-29'), '29/11/2569');
  assert.equal(formatThaiBeDate('2026-01-05T00:00:00.000Z'), '05/01/2569');
  // UTC timestamp -> Asia/Bangkok (+07:00), 24-hour clock
  assert.equal(formatThaiBeDate('2026-11-29T16:45:00Z', true), '29/11/2569 23:45');
  assert.equal(formatThaiBeDate('2026-11-29T17:30:00Z', true), '30/11/2569 00:30');
  // Plain SQL CONVERT(..., 120) Bangkok wall-clock string must NOT double-shift +7h
  assert.equal(formatThaiBeDate('2026-11-29 14:30', true), '29/11/2569 14:30');
  assert.equal(formatThaiBeDate('2026-11-29 21:05:12', true), '29/11/2569 21:05');
  // Already Buddhist Era string (including 2-digit BB weighbridge format) must NOT +543 twice
  assert.equal(formatThaiBeDate('5/1/2569'), '05/01/2569');
  assert.equal(formatThaiBeDate('29/11/69'), '29/11/2569');
  assert.equal(formatThaiBeDate('29/11/2569 19:08', true), '29/11/2569 19:08');
});

test('formatThaiBeMonthYear & formatThaiBeYearMonth convert CE month strings to BE MM/BBBB', () => {
  assert.equal(formatThaiBeMonthYear(2026, 3), '03/2569');
  assert.equal(formatThaiBeMonthYear(2569, 11), '11/2569');
  assert.equal(formatThaiBeYearMonth('2026-11'), '11/2569');
  assert.equal(formatThaiBeYearMonth('11/2569'), '11/2569');
  assert.equal(formatThaiBeYearMonth(''), '');
});

test('formatThaiMoney & formatThaiNumber include thousand separators and proper decimal precision', () => {
  assert.equal(formatThaiMoney(0), '0.00');
  assert.equal(formatThaiMoney(15600), '15,600.00');
  assert.equal(formatThaiMoney(1234567.8), '1,234,567.80');
  assert.equal(formatThaiNumber(15600, 0), '15,600');
  assert.equal(formatThaiNumber(1234.5, 3), '1,234.500');
  assert.match(bangkokDateIso(0), /^\d{4}-\d{2}-\d{2}$/);
});
