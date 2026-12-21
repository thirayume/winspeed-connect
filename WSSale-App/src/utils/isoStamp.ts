import { useEffect, useState } from 'react';
import { fetchReportIsoStamps, type ReportIsoStamp } from '../services/api';
import { formatIsoEffectiveDateBE, formatIsoStampLabel } from './isoStampFormat';

export { formatIsoEffectiveDateBE, formatIsoStampLabel };

const ISO_STAMP_CACHE_TTL_MS = 60_000;

type IsoStampMap = Record<string, ReportIsoStamp | null>;

let cachedMap: IsoStampMap | null = null;
let cachedAt = 0;
let inflightRequest: Promise<IsoStampMap> | null = null;
const cacheListeners = new Set<() => void>();

function isCacheFresh(): boolean {
  return cachedMap !== null && Date.now() - cachedAt < ISO_STAMP_CACHE_TTL_MS;
}

/**
 * Clears the cached ISO stamp map (e.g. immediately after Admin saves Report Catalog)
 * and notifies active `useDocumentIsoStamp` hooks to refresh.
 */
export function clearIsoStampCache(): void {
  cachedMap = null;
  cachedAt = 0;
  inflightRequest = null;
  cacheListeners.forEach(listener => {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  });
}

/**
 * Loads the live ISO stamp map from `GET /api/reports/iso-stamps`.
 * Coalesces concurrent in-flight requests, caches for 60s, and fails open to `{}`.
 */
export async function loadIsoStampsMap(): Promise<IsoStampMap> {
  if (isCacheFresh() && cachedMap) {
    return cachedMap;
  }
  if (inflightRequest) {
    return inflightRequest;
  }

  const reqPromise = fetchReportIsoStamps()
    .then(map => {
      const normalized: IsoStampMap = map && typeof map === 'object' ? map : {};
      cachedMap = normalized;
      cachedAt = Date.now();
      return normalized;
    })
    .catch(() => ({} as IsoStampMap))
    .finally(() => {
      if (inflightRequest === reqPromise) {
        inflightRequest = null;
      }
    });

  inflightRequest = reqPromise;
  return reqPromise;
}

/**
 * React hook returning the formatted ISO document stamp string for a catalog key.
 * Returns `""` while loading, when unset/`null`, or if the request fails.
 * Safe to call unconditionally at the top of any print modal component.
 */
export function useDocumentIsoStamp(catalogKey: string): string {
  const [label, setLabel] = useState<string>(() =>
    isCacheFresh() && cachedMap ? formatIsoStampLabel(cachedMap[catalogKey]) : '',
  );

  useEffect(() => {
    let alive = true;

    const refresh = () => {
      if (isCacheFresh() && cachedMap) {
        if (alive) setLabel(formatIsoStampLabel(cachedMap[catalogKey]));
        return;
      }
      loadIsoStampsMap().then(map => {
        if (alive) {
          setLabel(formatIsoStampLabel(map?.[catalogKey]));
        }
      });
    };

    refresh();
    cacheListeners.add(refresh);
    return () => {
      alive = false;
      cacheListeners.delete(refresh);
    };
  }, [catalogKey]);

  return label;
}
