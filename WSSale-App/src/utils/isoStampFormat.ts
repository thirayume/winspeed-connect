export interface IsoStampValue {
  code?: string | null;
  revision?: string | null;
  effectiveDate?: string | null;
}

/**
 * Wall-clock safe ISO date (`YYYY-MM-DD`) to Thai Buddhist Era short date (`d/m/พ.ศ.`).
 * Avoids `new Date()` timezone shifts by parsing numeric date parts directly.
 */
export function formatIsoEffectiveDateBE(isoDate?: string | null): string {
  const raw = String(isoDate ?? '').trim();
  if (!raw) return '';
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return '';
  const yearNum = Number(match[1]);
  const monthNum = Number(match[2]);
  const dayNum = Number(match[3]);
  if (!Number.isFinite(yearNum) || !Number.isFinite(monthNum) || !Number.isFinite(dayNum)) {
    return '';
  }
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) {
    return '';
  }
  const beYear = yearNum >= 2400 ? yearNum : yearNum + 543;
  return `${dayNum}/${monthNum}/${beYear}`;
}

/**
 * Formats an ISO document control stamp into a standard printable footer label,
 * e.g. `FM-WH-018 Rev.00 (8/10/2569)`.
 * Returns `""` when code is missing/blank and prevents double `Rev.Rev.` prefixes.
 */
export function formatIsoStampLabel(stamp?: IsoStampValue | null): string {
  if (!stamp) return '';
  const code = String(stamp.code ?? '').trim();
  if (!code) return '';

  const parts: string[] = [code];

  const rawRev = String(stamp.revision ?? '').trim();
  if (rawRev) {
    const cleanRev = rawRev.replace(/^rev\.?\s*/i, '').trim();
    if (cleanRev) {
      parts.push(`Rev.${cleanRev}`);
    }
  }

  const effDate = formatIsoEffectiveDateBE(stamp.effectiveDate);
  if (effDate) {
    parts.push(`(${effDate})`);
  }

  return parts.join(' ');
}
