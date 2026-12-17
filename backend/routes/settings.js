'use strict';

/**
 * settings.js — Admin system-level access & policy configuration endpoints.
 *
 * Mounted at `/api/settings` in `server.js`:
 *  - GET /api/settings/costlist-access  (ADMIN only)
 *  - PUT /api/settings/costlist-access  (ADMIN only)
 */

const router = require('express').Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { businessIds } = require('../services/business-identity');
const {
  getCostlistAccessDirectory,
  saveCostlistAllowedPositions,
} = require('../services/costlist-access');

router.use(requireAuth);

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
