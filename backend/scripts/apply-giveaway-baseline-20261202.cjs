'use strict';

/**
 * CLI to preview or apply the 2026-12-02 giveaway baseline (10 regions, PeriodYear 2569)
 * and immediately run WinSpeed IC (703/704) sync.
 *
 * Usage:
 *   node backend/scripts/apply-giveaway-baseline-20261202.cjs --dry-run
 *   node backend/scripts/apply-giveaway-baseline-20261202.cjs --apply
 *   node backend/scripts/apply-giveaway-baseline-20261202.cjs --apply --allow-prod  (explicit owner gate)
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const db = require('../db');
const { applyGiveawayBaseline20261202 } = require('../services/giveaway-baseline-20261202');

(async () => {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const dryRun = !apply;
  const allowProd = args.has('--allow-prod');

  await db.pools().ready;
  const dbName = String((await db.wfQuery('SELECT DB_NAME() AS d'))?.recordset?.[0]?.d || '');
  console.log(`Target DB: ${dbName} | Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`);

  if (dbName.toLowerCase() === 'dbwins_worldfert2') {
    throw new Error('SAFETY_STOP: Refusing to run on dbwins_worldfert2');
  }
  if (!dryRun && dbName.toLowerCase() === 'dbwins_worldfert9' && !allowProd) {
    throw new Error('SAFETY_STOP: Refusing to APPLY on PROD dbwins_worldfert9 without --allow-prod');
  }

  const result = await applyGiveawayBaseline20261202({
    dryRun,
    actorUserId: null,
    runSyncAfter: !dryRun,
  });

  console.log('Summary:', result.summary);
  for (const a of result.actions) {
    if (a.op === 'UNCHANGED') continue;
    console.log(`  [${a.op.padEnd(6)}] ${a.empCode} (${a.region}) ${a.goodCode}: ${a.beforeQty ?? '(new)'} -> ${a.afterQty}`);
  }
  if (result.syncResult) {
    console.log('Sync Result:', result.syncResult);
  }
  await db.closeAll();
})().catch((err) => {
  console.error('BASELINE FAILED:', err);
  process.exit(1);
});
