const MASTER_INVALIDATION_PREFIXES = [
  '/master/',
  '/settings/',
  '/admin/',
  '/admin-management/',
  '/roles',
  '/pricebook',
  '/costbook',
  '/credit',
  '/auth/org-positions',
  '/auth/users',
  '/auth/databases',
  '/database-connections',
];

/**
 * Returns true only when a write mutation modifies master/reference/settings/auth
 * data that could stale cached reference lookups (goods, customers, employees,
 * truck types, company info, databases). Operational writes (SO, trips, scans,
 * papertrail, logout, etc.) must NOT wipe masterCache.
 */
export function shouldInvalidateMasterCache(path: string): boolean {
  const normalized = String(path || '').split('?')[0].trim().toLowerCase();
  if (!normalized) return false;
  return MASTER_INVALIDATION_PREFIXES.some(
    prefix => normalized === prefix || normalized.startsWith(prefix)
  );
}

/**
 * Suppresses redundant socket-triggered reloads immediately after a local mutation
 * already reloaded the same view.
 */
export function shouldSkipSocketReload(
  lastLocalReloadAt: number,
  now: number,
  suppressWindowMs: number = 2000,
): boolean {
  if (!Number.isFinite(lastLocalReloadAt) || lastLocalReloadAt <= 0) return false;
  return now - lastLocalReloadAt >= 0 && now - lastLocalReloadAt < suppressWindowMs;
}

export function computeJitterDelayMs(
  minJitterMs: number = 500,
  maxJitterMs: number = 1000,
  randomFn: () => number = Math.random,
): number {
  const min = Math.max(0, Math.floor(minJitterMs));
  const max = Math.max(min, Math.floor(maxJitterMs));
  if (max === min) return min;
  const r = Math.min(0.999999, Math.max(0, randomFn()));
  return min + Math.floor(r * (max - min));
}

export interface SharedSocketDispatcherOptions {
  minJitterMs?: number;
  maxJitterMs?: number;
  scheduleFn?: (fn: () => void, delayMs: number) => unknown;
  clearFn?: (timerId: unknown) => void;
  randomFn?: () => number;
  isHidden?: () => boolean;
}

/**
 * Coalesces bursts across one or more Socket.IO events into a single jittered
 * refresh call (preventing multi-event storms like `so_updated` + `edit_request`
 * firing duplicate reloads in the same tick).
 */
export function createSharedSocketEventDispatcher(
  run: () => unknown | Promise<unknown>,
  options: SharedSocketDispatcherOptions = {},
) {
  const minJitterMs = options.minJitterMs ?? 500;
  const maxJitterMs = options.maxJitterMs ?? 1000;
  const scheduleFn = options.scheduleFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearFn = options.clearFn ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const randomFn = options.randomFn ?? Math.random;
  const isHidden = options.isHidden ?? (() => false);

  let timer: unknown = null;
  let inFlight = false;
  let pending = false;
  let paused = isHidden();
  let stopped = false;

  const arm = () => {
    if (stopped || paused || inFlight || timer !== null) return;
    const delay = computeJitterDelayMs(minJitterMs, maxJitterMs, randomFn);
    timer = scheduleFn(() => {
      timer = null;
      if (stopped || paused) {
        pending = true;
        return;
      }
      pending = false;
      inFlight = true;
      let outcome: unknown;
      try {
        outcome = run();
      } catch {
        outcome = undefined;
      }
      Promise.resolve(outcome)
        .catch(() => {})
        .finally(() => {
          inFlight = false;
          if (pending && !stopped && !paused) {
            pending = false;
            arm();
          }
        });
    }, delay);
  };

  return {
    request() {
      if (stopped) return;
      if (paused || inFlight) {
        pending = true;
        return;
      }
      arm();
    },
    pause(nextPaused: boolean) {
      paused = Boolean(nextPaused);
      if (paused) {
        if (timer !== null) {
          clearFn(timer);
          timer = null;
          pending = true;
        }
      } else if (pending && !stopped && !inFlight) {
        pending = false;
        arm();
      }
    },
    stop() {
      stopped = true;
      pending = false;
      if (timer !== null) {
        clearFn(timer);
        timer = null;
      }
    },
  };
}
