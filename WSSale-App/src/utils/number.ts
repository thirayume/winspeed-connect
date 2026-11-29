/**
 * Shared Thai number, currency (2 fixed decimals), and BE month/year formatters.
 * Uses 'th-TH' locale for consistent thousand separators everywhere.
 */

export function formatNumber(
  value: number | string | null | undefined,
  decimals: number = 0,
  fallback: string = '-',
): string {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 0;
  return n.toLocaleString('th-TH', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
}

export function formatMoney(
  value: number | string | null | undefined,
  fallback: string = '0.00',
): string {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n.toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatBaht(
  value: number | string | null | undefined,
  fallback: string = '฿0.00',
): string {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return `฿${formatMoney(n)}`;
}

export function formatQty(
  value: number | string | null | undefined,
  decimals: number = 2,
  fallback: string = '0.00',
): string {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 2;
  return n.toLocaleString('th-TH', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
}

export function formatYearMonthBe(ym: string | null | undefined): string {
  if (!ym) return '-';
  const s = String(ym).trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})$/);
  if (iso) {
    const y = Number(iso[1]);
    const be = y >= 2400 ? y : y + 543;
    return `${String(Number(iso[2])).padStart(2, '0')}/${be}`;
  }
  const slash = s.match(/^(\d{1,2})\/(\d{4})$/);
  if (slash) {
    const y = Number(slash[2]);
    const be = y >= 2400 ? y : y + 543;
    return `${String(Number(slash[1])).padStart(2, '0')}/${be}`;
  }
  return s;
}
