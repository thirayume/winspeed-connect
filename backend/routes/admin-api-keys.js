'use strict';

const express = require('express');
const { requireAuth, requireCapability } = require('../middleware/auth');
const { requireExternalApiEnabled } = require('../middleware/apiKeyAuth');
const {
  EXTERNAL_ENDPOINTS,
  EXTERNAL_SCOPES,
  ENDPOINT_PRESETS,
  allowedBoundDatabases,
  getEnvironmentTag,
  listApiKeys,
  getApiKeyById,
  createApiKey,
  updateApiKey,
  setApiKeyActive,
  revokeApiKey,
  rotateApiKey,
  listAuditLogs,
} = require('../services/api-key-service');
const {
  buildExternalOrdersOpenApiSpec,
  renderExternalOrdersOpenApiYaml,
} = require('../services/external-openapi-spec');

function buildAdminApiKeysRouter(deps = {}) {
  const router = express.Router();
  const authMw = deps.requireAuth || requireAuth;
  const capMw = deps.requireCapability || requireCapability('api-keys.manage');
  const svc = deps.apiKeyService || {
    listApiKeys,
    getApiKeyById,
    createApiKey,
    updateApiKey,
    setApiKeyActive,
    revokeApiKey,
    rotateApiKey,
    listAuditLogs,
  };

  router.use(requireExternalApiEnabled);
  router.use(authMw);
  router.use(capMw);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function handleError(res, err) {
    const status = Number(err?.status) || 500;
    const code = err?.code || 'INTERNAL_ERROR';
    return res.status(status).json({
      code,
      message: status >= 500 ? 'ดำเนินการจัดการ API Key ไม่สำเร็จ' : err.message,
    });
  }

  router.get('/meta', (_req, res) => {
    res.json({
      environment: getEnvironmentTag(),
      endpoints: EXTERNAL_ENDPOINTS,
      scopes: EXTERNAL_SCOPES,
      presets: ENDPOINT_PRESETS,
      boundDatabases: allowedBoundDatabases(),
    });
  });

  router.get('/openapi', (req, res) => {
    const format = String(req.query.format || 'yaml').toLowerCase();
    if (format === 'json') {
      res.set('Content-Disposition', 'attachment; filename="external-orders-v1.openapi.json"');
      return res.json(buildExternalOrdersOpenApiSpec());
    }
    res.set('Content-Type', 'application/yaml; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="external-orders-v1.openapi.yaml"');
    return res.send(renderExternalOrdersOpenApiYaml());
  });

  router.get('/audit-logs', async (req, res) => {
    try {
      const logs = await svc.listAuditLogs({
        keyId: req.query.keyId ? Number(req.query.keyId) : undefined,
        statusCode: req.query.statusCode ? Number(req.query.statusCode) : undefined,
        deniedOnly: req.query.deniedOnly === 'true',
        limit: req.query.limit ? Number(req.query.limit) : 100,
      });
      res.json({ items: logs });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/', async (_req, res) => {
    try {
      const items = await svc.listApiKeys();
      res.json({ items });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/', async (req, res) => {
    try {
      const created = await svc.createApiKey(req.body || {}, req.user?.sub);
      res.status(201).json(created);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/:id', async (req, res) => {
    try {
      const item = await svc.updateApiKey(req.params.id, req.body || {}, req.user?.sub);
      res.json({ item });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch('/:id/status', async (req, res) => {
    try {
      if (typeof req.body?.isActive !== 'boolean') {
        return res.status(400).json({ code: 'INVALID_IS_ACTIVE', message: 'isActive (boolean) is required' });
      }
      const item = await svc.setApiKeyActive(req.params.id, req.body.isActive, req.user?.sub);
      return res.json({ item });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post('/:id/rotate', async (req, res) => {
    try {
      const rotated = await svc.rotateApiKey(req.params.id, {
        graceHours: req.body?.graceHours ?? 24,
        actorUserId: req.user?.sub,
      });
      res.status(201).json(rotated);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:id/revoke', async (req, res) => {
    try {
      const item = await svc.revokeApiKey(req.params.id, req.body?.reason, req.user?.sub);
      res.json({ item });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}

module.exports = buildAdminApiKeysRouter();
module.exports.buildAdminApiKeysRouter = buildAdminApiKeysRouter;
