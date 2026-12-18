'use strict';

/**
 * settings.js — Admin system-level access & policy configuration endpoints.
 *
 * Mounted at `/api/settings` in `server.js`:
 *  - GET /api/settings/pos-tabs         (any authenticated user — POS tab config)
 *  - GET /api/settings/costlist-access  (ADMIN only)
 *  - PUT /api/settings/costlist-access  (ADMIN only)
 */

const router = require('express').Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { businessIds } = require('../services/business-identity');
const { getSettingValue } = require('../services/policy-contract');
const {
  getCostlistAccessDirectory,
  saveCostlistAllowedPositions,
} = require('../services/costlist-access');

router.use(requireAuth);

function isTestRuntime() {
  return process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || (Array.isArray(process.execArgv) && process.execArgv.includes('--test'));
}

// Public-to-authenticated POS tab configuration (accessible by all logged-in users)
router.get('/pos-tabs', async (_req, res) => {
  try {
    const maxAgeMs = isTestRuntime() ? 0 : 30000;
    const giveawayTabLabel = String(
      await getSettingValue('POS_GIVEAWAY_TAB_LABEL', { maxAgeMs }).catch(() => 'ของแถม')
    ).trim() || 'ของแถม';
    const bagTabEnabledRaw = await getSettingValue('POS_BAG_TAB_ENABLED', { maxAgeMs }).catch(() => true);
    const bagTabEnabled = bagTabEnabledRaw === true || String(bagTabEnabledRaw).toLowerCase() === 'true' || bagTabEnabledRaw === 1 || bagTabEnabledRaw === '1';
    const bagTabLabel = String(
      await getSettingValue('POS_BAG_TAB_LABEL', { maxAgeMs }).catch(() => 'กระสอบ (แถม)')
    ).trim() || 'กระสอบ (แถม)';
    res.json({ giveawayTabLabel, bagTabEnabled, bagTabLabel });
  } catch (e) {
    console.error('[settings/pos-tabs:get]', e);
    res.json({
      giveawayTabLabel: 'ของแถม',
      bagTabEnabled: true,
      bagTabLabel: 'กระสอบ (แถม)',
    });
  }
});

router.get('/costlist-access', requireRole('ADMIN'), async (_req, res) => {
  try {
    const data = await getCostlistAccessDirectory();
    res.json(data);
  } catch (e) {
    console.error('[settings/costlist-access:get]', e);
    res.status(e.status || 500).json({ message: e.message, code: e.code });
  }
});

router.put('/costlist-access', requireRole('ADMIN'), async (req, res) => {
  try {
    const ids = businessIds(req.user);
    const allowedPositions = await saveCostlistAllowedPositions(req.body?.allowedPositions, {
      actorUserId: ids.actor,
      effectiveUserId: ids.effective,
      ipAddress: req.ip || null,
    });
    res.json({ ok: true, allowedPositions });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[settings/costlist-access:put]', e);
    res.status(status).json({ message: e.message, code: e.code, missing: e.missing });
  }
});

module.exports = router;
