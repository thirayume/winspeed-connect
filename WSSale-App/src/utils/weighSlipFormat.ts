/**
 * Pure formatting helpers for FM-WH-018 Truckscale weigh slips (dbo.WGHD / dbo.WGDT).
 *
 * IMPORTANT: dbo.WGHD DateIn / DateOut / DateReg are stored in **local Bangkok wall-clock time (Gregorian)**,
 * NOT UTC. We must NEVER pass them through new Date(...) + 7h or toISOString(), which would double-shift +7h.
 */

export const STO_CODE_LABELS: Record<string, string> = {
  'สB': 'สายพาน (B/B)',
  'คB': 'คลัง (B/B)',
  'สH': 'สายพาน (H/P)',
  'คH': 'คลัง (H/P)',
  '01': 'โกดัง 1',
  '04': 'โกดัง 4',
  'กส': 'ห้องกระสอบ',
  'ท่า': 'ท่าน้ำ',
};

/**
 * Formats a Bangkok wall-clock datetime string into Thai Buddhist Era format with seconds:
 *   '2026-12-18 13:09:43'     -> '18/12/2569 13:09:43'
 *   '2026-12-18T13:09:43'     -> '18/12/2569 13:09:43'
 *   '2026-12-18T13:09:43.000Z' -> '18/12/2569 13:09:43' (treats wall-clock digits literally, zero UTC shift!)
 *   '2026-12-18 13:09'        -> '18/12/2569 13:09:00'
 *   '2026-12-18'              -> '18/12/2569'
 *   '18/12/2569 13:09:43'     -> '18/12/2569 13:09:43'
 */
export function formatBuddhistDateTime(wallClockStr: string | null | undefined): string {
  if (!wallClockStr) return '-';
  const trimmed = String(wallClockStr).trim();
  if (!trimmed) return '-';

  // Already Thai Buddhist dd/MM/BBBB [HH:mm[:ss]]
  const beMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (beMatch && Number(beMatch[3]) >= 2400) {
    const dd = beMatch[1].padStart(2, '0');
    const mm = beMatch[2].padStart(2, '0');
    const yyyy = beMatch[3];
    if (beMatch[4] != null) {
      const hh = beMatch[4].padStart(2, '0');
      const mi = beMatch[5].padStart(2, '0');
      const ss = (beMatch[6] ?? '00').padStart(2, '0');
      return `${dd}/${mm}/${yyyy} ${hh}:${mi}:${ss}`;
    }
    return `${dd}/${mm}/${yyyy}`;
  }

  // Gregorian YYYY-MM-DD[T ]HH:mm[:ss][.fff][Z|+07:00] — read literal wall-clock fields, NEVER shift timezone
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/,
  );
  if (isoMatch) {
    const yearNum = Number(isoMatch[1]);
    const beYear = yearNum >= 2400 ? yearNum : yearNum + 543;
    const dd = isoMatch[3];
    const mm = isoMatch[2];
    if (isoMatch[4] != null) {
      const hh = isoMatch[4];
      const mi = isoMatch[5];
      const ss = isoMatch[6] ?? '00';
      return `${dd}/${mm}/${beYear} ${hh}:${mi}:${ss}`;
    }
    return `${dd}/${mm}/${beYear}`;
  }

  return trimmed;
}

/**
 * Formats a Bangkok wall-clock date/datetime string into Thai Buddhist date only: dd/MM/BBBB.
 */
export function formatBuddhistDateOnly(wallClockStr: string | null | undefined): string {
  const full = formatBuddhistDateTime(wallClockStr);
  if (full === '-') return '-';
  return full.split(' ')[0] || full;
}

export function formatStoCodeLabel(code: string | null | undefined): string {
  const c = String(code ?? '').trim();
  if (!c) return '-';
  return STO_CODE_LABELS[c] ? `${c} (${STO_CODE_LABELS[c]})` : c;
}

/**
 * Resolves line quantities on an FM-WH-018 display row regardless of whether
 * the backend emitted canonical `goodKasob`/`goodTon` or shorthand `kasob`/`ton`.
 */
export function resolveFmWh018DisplayRowQty(row: {
  goodKasob?: number | null;
  kasob?: number | null;
  goodTon?: number | null;
  ton?: number | null;
}): { kasob: number; ton: number } {
  const rawKasob = row.goodKasob ?? row.kasob ?? 0;
  const rawTon = row.goodTon ?? row.ton ?? 0;
  return {
    kasob: Number.isFinite(Number(rawKasob)) ? Number(rawKasob) : 0,
    ton: Number.isFinite(Number(rawTon)) ? Number(rawTon) : 0,
  };
}
