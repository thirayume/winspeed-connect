import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldInvalidateMasterCache,
  shouldSkipSocketReload,
  computeJitterDelayMs,
  createSharedSocketEventDispatcher,
} from '../src/utils/perfClientGuard.ts';

test('shouldInvalidateMasterCache invalidates only master/admin/settings/pricing mutations and preserves cache on operational writes', () => {
  // MUST invalidate
  assert.equal(shouldInvalidateMasterCache('/master/customers/123'), true);
  assert.equal(shouldInvalidateMasterCache('/master/goods?force=1'), true);
  assert.equal(shouldInvalidateMasterCache('/settings/costlist-access'), true);
  assert.equal(shouldInvalidateMasterCache('/admin/reports/templates'), true);
  assert.equal(shouldInvalidateMasterCache('/admin-management/roles'), true);
  assert.equal(shouldInvalidateMasterCache('/roles/SALES'), true);
  assert.equal(shouldInvalidateMasterCache('/pricebook/5/activate'), true);
  assert.equal(shouldInvalidateMasterCache('/costbook/3/lines'), true);
  assert.equal(shouldInvalidateMasterCache('/credit/123'), true);
  assert.equal(shouldInvalidateMasterCache('/auth/org-positions/SMGR-ISAN'), true);
  assert.equal(shouldInvalidateMasterCache('/auth/users/42'), true);

  // MUST NOT invalidate (high-frequency operational writes)
  assert.equal(shouldInvalidateMasterCache('/so'), false);
  assert.equal(shouldInvalidateMasterCache('/so/10455/confirm'), false);
  assert.equal(shouldInvalidateMasterCache('/trips/12/confirm'), false);
  assert.equal(shouldInvalidateMasterCache('/papertrail/scan'), false);
  assert.equal(shouldInvalidateMasterCache('/papertrail/10455/print'), false);
  assert.equal(shouldInvalidateMasterCache('/auth/logout'), false);
  assert.equal(shouldInvalidateMasterCache('/auth/login'), false);
  assert.equal(shouldInvalidateMasterCache('/edit-requests/9/approve'), false);
  assert.equal(shouldInvalidateMasterCache('/rebate/claim'), false);
  assert.equal(shouldInvalidateMasterCache('/ops/devices/alerts/1/resolve'), false);
});

test('shouldSkipSocketReload suppresses redundant socket reloads within 2000ms of local reload', () => {
  assert.equal(shouldSkipSocketReload(0, 5000), false);
  assert.equal(shouldSkipSocketReload(10000, 10500, 2000), true);
  assert.equal(shouldSkipSocketReload(10000, 11999, 2000), true);
  assert.equal(shouldSkipSocketReload(10000, 12000, 2000), false);
  assert.equal(shouldSkipSocketReload(10000, 15000, 2000), false);
});

test('createSharedSocketEventDispatcher coalesces bursts across multiple socket events into 1 jittered call', async () => {
  const scheduled = [];
  let timerSeq = 0;
  let cleared = 0;
  let runCount = 0;
  let releaseInFlight = null;

  const dispatcher = createSharedSocketEventDispatcher(
    () => {
      runCount += 1;
      return new Promise(resolve => {
        releaseInFlight = resolve;
      });
    },
    {
      minJitterMs: 1500,
      maxJitterMs: 4000,
      randomFn: () => 0.5,
      scheduleFn: (fn, delayMs) => {
        const id = ++timerSeq;
        scheduled.push({ id, fn, delayMs, active: true });
        return id;
      },
      clearFn: id => {
        cleared += 1;
        const hit = scheduled.find(t => t.id === id);
        if (hit) hit.active = false;
      },
    },
  );

  // Burst of 4 distinct socket events (so_updated, edit_request, price_approval, trip_multi_cust_approval)
  dispatcher.request();
  dispatcher.request();
  dispatcher.request();
  dispatcher.request();

  // Only 1 timer armed, with jitter delay within [1500, 4000]
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delayMs, computeJitterDelayMs(1500, 4000, () => 0.5));
  assert.equal(runCount, 0);

  // Fire timer -> runs once
  scheduled[0].fn();
  assert.equal(runCount, 1);

  // Events arriving while in-flight coalesce to 1 follow-up run after completion
  dispatcher.request();
  dispatcher.request();
  assert.equal(scheduled.length, 1);

  releaseInFlight();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(scheduled.length, 2);

  // Pausing while timer armed cancels timer, resuming re-arms once
  dispatcher.pause(true);
  assert.equal(cleared, 1);
  dispatcher.pause(false);
  assert.equal(scheduled.length, 3);

  // Stopping cancels pending timer cleanly
  dispatcher.stop();
  assert.equal(cleared, 2);
});
