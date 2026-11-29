'use strict';

/**
 * Shared Thai formatting helpers for backend reports, Excel/CSV exports,
 * and human-readable notifications.
 *
 * Conventions:
 *  - Dates: dd/mm/yyyy in Buddhist Era (พ.ศ., year + 543)
 *  - Times: 24-hour HH:mm in Asia/Bangkok (+07:00)
 *  - Money / accounting amounts: thousand separators + fixed 2 decimals (th-TH)
 *  - General numbers / quantities: thousand separators + configurable decimals
 */

const BANGKOK_OFFSET_MS = 7 * 3600 * 1000;

function extractBangkokParts(input) {
  if (input === null || input === undefined || input === '') return null;
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    const bkk = new Date(input.getTime() + BANGKOK_OFFSET_MS);
    return {
      year: bkk.getUTCFullYear(),
      month: bkk.getUTCMonth() + 1,
      day: bkk.getUTCDate(),
      hours: bkk.getUTCHours(),
      minutes: bkk.getUTCMinutes(),
    };
  }

  const trimmed = String(input).trim();
  if (!trimmed || trimmed === '0' || trimmed === '-') return null;

  // 1. Date-only ISO string: YYYY-MM-DD
  const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    return {
      year: Number(dateOnly[1]),
      month: Number(dateOnly[2]),
      day: Number(dateOnly[3]),
      hours: 0,
      minutes: 0,
    };
  }

  // 2. ISO midnight with Z or offset (treat as pure calendar date without timezone roll-back)
  const isoMidnight = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})?$/);
  if (isoMidnight) {
    return {
      year: Number(isoMidnight[1]),
      month: Number(isoMidnight[2]),
      day: Number(isoMidnight[3]),
      hours: 0,
      minutes: 0,
    };
  }

  // 3. Plain Bangkok wall-clock datetime without TZ offset (e.g. "2026-11-29 14:30" from SQL CONVERT(120))
  // Must NOT be shifted +7h again!
  const wallDt = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (wallDt) {
    return {
      year: Number(wallDt[1]),
      month: Number(wallDt[2]),
      day: Number(wallDt[3]),
      hours: Number(wallDt[4]),
      minutes: Number(wallDt[5]),
    };
  }

  // 4. Already formatted Thai BE string: D/M/BBBB [HH:mm[:ss]] or weighbridge 2-digit BB (e.g. 29/11/69)
  const beDt = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/);
  if (beDt) {
    const rawYear = Number(beDt[3]);
    const day = Number(beDt[1]);
    const month = Number(beDt[2]);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      const year = beDt[3].length === 2 ? 2500 + rawYear : rawYear;
      return {
        year,
        month,
        day,
        hours: beDt[4] != null ? Number(beDt[4]) : 0,
        minutes: beDt[5] != null ? Number(beDt[5]) : 0,
      };
    }
  }

  // 5. Fallback: timezone-aware ISO string (e.g. ...Z or +07:00) or JS Date string
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const bkk = new Date(parsed.getTime() + BANGKOK_OFFSET_MS);
  return {
    year: bkk.getUTCFullYear(),
    month: bkk.getUTCMonth() + 1,
    day: bkk.getUTCDate(),
    hours: bkk.getUTCHours(),
    minutes: bkk.getUTCMinutes(),
  };
}

/**
 * Format date (or datetime) in Thai Buddhist Era dd/mm/yyyy [HH:mm] (24-hour ICT).
 * Returns '' for empty or invalid input so spreadsheet cells stay blank cleanly.
 */
function formatThaiBeDate(input, includeTime = false) {
  const p = extractBangkokParts(input);
  if (!p) return '';
  const dd = String(p.day).padStart(2, '0');
  const mm = String(p.month).padStart(2, '0');
  const yyyy = p.year >= 2400 ? p.year : p.year + 543;
  const base = `${dd}/${mm}/${yyyy}`;
  if (!includeTime) return base;
  const hh = String(p.hours).padStart(2, '0');
  const mi = String(p.minutes).padStart(2, '0');
  return `${base} ${hh}:${mi}`;
}

/**
 * Format month & year into MM/BBBB (Buddhist Era), e.g. (2026, 11) -> "11/2569".
 */
function formatThaiBeMonthYear(year, month) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return '';
  const beYear = y >= 2400 ? Math.trunc(y) : Math.trunc(y) + 543;
  return `${String(Math.trunc(m)).padStart(2, '0')}/${beYear}`;
}

/**
 * Convert YYYY-MM into MM/BBBB (Buddhist Era), e.g. "2026-11" -> "11/2569".
 * Preserves already-BE strings like "11/2569".
 */
function formatThaiBeYearMonth(ymStr) {
  if (!ymStr) return '';
  const s = String(ymStr).trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})$/);
  if (iso) return formatThaiBeMonthYear(Number(iso[1]), Number(iso[2]));
  const slash = s.match(/^(\d{1,2})\/(\d{4})$/);
  if (slash) return formatThaiBeMonthYear(Number(slash[2]), Number(slash[1]));
  return s;
}

/**
 * Format accounting / monetary value with thousand separators and fixed 2 decimals.
 */
function formatThaiMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Format general / quantity value with thousand separators and configurable decimals.
 */
function formatThaiNumber(value, decimals = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 2;
  return n.toLocaleString('th-TH', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
}

/**
 * Return YYYY-MM-DD in Asia/Bangkok (optional daysAgo offset).
 */
function bangkokDateIso(daysAgo = 0) {
  return new Date(Date.now() + BANGKOK_OFFSET_MS - Number(daysAgo || 0) * 86400000).toISOString().slice(0, 10);
}

module.exports = {
  formatThaiBeDate,
  formatThaiBeMonthYear,
  formatThaiBeYearMonth,
  formatThaiMoney,
  formatThaiNumber,
  bangkokDateIso,
};
