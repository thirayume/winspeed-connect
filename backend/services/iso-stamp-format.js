'use strict';

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function formatIsoEffectiveDateBE(isoDateStr) {
  const s = trimStr(isoDateStr);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return '';
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return '';
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${day}/${month}/${year + 543}`;
}

function formatIsoFormCode(isoStamp) {
  if (!isoStamp || typeof isoStamp !== 'object') return '';
  const code = trimStr(isoStamp.code);
  if (!code) return '';
  const rawRev = trimStr(isoStamp.revision);
  const revPart = rawRev ? (/^rev\.?\s*/i.test(rawRev) ? rawRev : `Rev.${rawRev}`) : '';
  const datePart = formatIsoEffectiveDateBE(isoStamp.effectiveDate);
  return [code, revPart, datePart ? `(${datePart})` : ''].filter(Boolean).join(' ');
}

module.exports = {
  formatIsoEffectiveDateBE,
  formatIsoFormCode,
};
