'use strict';

const XLSX = require('xlsx');

function colLetter(c) {
  return XLSX.utils.encode_col(c);
}

function addr(r, c) {
  return XLSX.utils.encode_cell({ r, c });
}

function range(r1, c1, r2, c2) {
  return `${addr(r1, c1)}:${addr(r2, c2)}`;
}

function quoteSheet(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function approxEqual(a, b, tol = 0.02) {
  return isFiniteNum(a) && isFiniteNum(b) && Math.abs(a - b) <= tol;
}

function expandRef(ws, r, c) {
  const cur = ws['!ref']
    ? XLSX.utils.decode_range(ws['!ref'])
    : { s: { r, c }, e: { r, c } };
  if (r < cur.s.r) cur.s.r = r;
  if (c < cur.s.c) cur.s.c = c;
  if (r > cur.e.r) cur.e.r = r;
  if (c > cur.e.c) cur.e.c = c;
  ws['!ref'] = XLSX.utils.encode_range(cur);
}

/**
 * Write an Excel formula into cell (r, c) while keeping the cached value `v`
 * so readers without Excel calculation (including CSV export / sheet_to_json)
 * still receive exact numbers.
 */
function setFormula(ws, r, c, formula, cachedValue, numFmt) {
  if (!ws || !formula) return;
  const clean = String(formula).replace(/^=/, '');
  const ref = addr(r, c);
  if (cachedValue === '' || cachedValue == null) {
    ws[ref] = { t: 's', f: clean, v: '' };
  } else {
    const num = Number(cachedValue);
    ws[ref] = {
      t: 'n',
      f: clean,
      v: Number.isFinite(num) ? num : 0,
      ...(numFmt ? { z: numFmt } : {}),
    };
  }
  expandRef(ws, r, c);
}

function setNumberFormat(ws, r, c, numFmt) {
  if (!ws || !numFmt) return;
  const cell = ws[addr(r, c)];
  if (cell && cell.t === 'n') {
    cell.z = numFmt;
  }
}

function setLandscapePageSetup(ws) {
  if (!ws) return;
  ws['!pageSetup'] = {
    orientation: 'landscape',
    paperSize: 9, // A4
    fitToWidth: 1,
    fitToHeight: 0,
  };
  ws['!margins'] = {
    left: 0.35,
    right: 0.35,
    top: 0.5,
    bottom: 0.5,
    header: 0.25,
    footer: 0.25,
  };
}

function setPortraitPageSetup(ws) {
  if (!ws) return;
  ws['!pageSetup'] = {
    orientation: 'portrait',
    paperSize: 9, // A4
    fitToWidth: 1,
    fitToHeight: 0,
  };
  ws['!margins'] = {
    left: 0.35,
    right: 0.35,
    top: 0.5,
    bottom: 0.5,
    header: 0.25,
    footer: 0.25,
  };
}

module.exports = {
  colLetter,
  addr,
  range,
  quoteSheet,
  isFiniteNum,
  approxEqual,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
  setPortraitPageSetup,
};
