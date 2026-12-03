'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { capabilitiesFor, enabledFeatures, ACTIONS } = require('../services/role-capabilities');
const apiKeySvc = require('../services/api-key-service');
const { createRequireApiKey } = require('../middleware/apiKeyAuth');
const { buildExternalV1Router } = require('../routes/external-v1');
const { buildAdminApiKeysRouter } = require('../routes/admin-api-keys');

function startTestServer(mountPath, router) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  return new Promise(resolve => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(res => server.close(res)),
      });
    });
  });
}

test('Feature flag OFF hides capability, feature, and returns 404 on external & admin routes', async () => {
  const prev = process.env.EXTERNAL_API_ENABLED;
  try {
    process.env.EXTERNAL_API_ENABLED = 'false';
    assert.ok(ACTIONS['api-keys.manage'].includes('ADMIN'));
    assert.equal(capabilitiesFor('ADMIN').actions.includes('api-keys.manage'), false);
    assert.equal(enabledFeatures(process.env).includes('external-api-v1'), false);

    const extSrv = await startTestServer('/api/v1/external', buildExternalV1Router());
    const admSrv = await startTestServer(
      '/api/admin/api-keys',
      buildAdminApiKeysRouter({ requireAuth: (_req, _res, next) => next(), requireCapability: (_req, _res, next) => next() })
    );
    try {
      const r1 = await fetch(`${extSrv.baseUrl}/api/v1/external/me`);
      const r2 = await fetch(`${admSrv.baseUrl}/api/admin/api-keys`);
      assert.equal(r1.status, 404);
      assert.equal(r2.status, 404);
    } finally {
      await extSrv.close();
      await admSrv.close();
    }
  } finally {
    if (prev === undefined) delete process.env.EXTERNAL_API_ENABLED;
    else process.env.EXTERNAL_API_ENABLED = prev;
  }
});

test('Feature flag ON exposes api-keys.manage for ADMIN only and external-api-v1 feature', () => {
  const prev = process.env.EXTERNAL_API_ENABLED;
  try {
    process.env.EXTERNAL_API_ENABLED = 'true';
    assert.equal(capabilitiesFor('ADMIN').actions.includes('api-keys.manage'), true);
    assert.equal(capabilitiesFor('MANAGER').actions.includes('api-keys.manage'), false);
    assert.equal(capabilitiesFor('SALES').actions.includes('api-keys.manage'), false);
    assert.equal(enabledFeatures(process.env).includes('external-api-v1'), true);
  } finally {
    if (prev === undefined) delete process.env.EXTERNAL_API_ENABLED;
    else process.env.EXTERNAL_API_ENABLED = prev;
  }
});

test('Key generation, prefix parsing, HMAC-SHA256 verification, and IP/CIDR allowlist', () => {
  const uatPair = apiKeySvc.generateApiKeyPair({ ONPREM_TARGET_KIND: 'uat', EXTERNAL_API_KEY_PEPPER: 'pep-1' });
  assert.match(uatPair.keyPrefix, /^wf_uat_[0-9a-f]{8}$/);
  assert.equal(apiKeySvc.parseKeyPrefix(uatPair.plainTextKey), uatPair.keyPrefix);
  assert.equal(apiKeySvc.verifyApiKeyHash(uatPair.plainTextKey, uatPair.keyHash, 'pep-1'), true);
  assert.equal(apiKeySvc.verifyApiKeyHash(uatPair.plainTextKey, uatPair.keyHash, 'wrong-pep'), false);
  assert.equal(apiKeySvc.verifyApiKeyHash(`${uatPair.plainTextKey}x`, uatPair.keyHash, 'pep-1'), false);

  const livePair = apiKeySvc.generateApiKeyPair({ ONPREM_TARGET_KIND: 'production', EXTERNAL_API_KEY_PEPPER: 'pep-2' });
  assert.match(livePair.keyPrefix, /^wf_live_[0-9a-f]{8}$/);
  assert.equal(apiKeySvc.parseKeyPrefix('bad_key'), null);

  assert.equal(apiKeySvc.isIpAllowed('10.20.30.40', null), true);
  assert.equal(apiKeySvc.isIpAllowed('::ffff:203.0.113.5', '203.0.113.5'), true);
  assert.equal(apiKeySvc.isIpAllowed('172.16.30.99', '172.16.30.0/24'), true);
  assert.equal(apiKeySvc.isIpAllowed('172.16.31.99', '172.16.30.0/24'), false);
  assert.throws(() => apiKeySvc.validateAllowedIps('999.999.1.1'), /Invalid IP/);
});

test('Middleware enforces GET-only (405), header-only key (400), status/IP (401/403), endpoint allowlist (403), and rate limits (429)', async () => {
  const prevEnabled = process.env.EXTERNAL_API_ENABLED;
  const prevPepper = process.env.EXTERNAL_API_KEY_PEPPER;
  apiKeySvc.resetRuntimeStateForTest();
  process.env.EXTERNAL_API_ENABLED = 'true';
  process.env.EXTERNAL_API_KEY_PEPPER = 'test-pepper-123';

  const pair = apiKeySvc.generateApiKeyPair({ ONPREM_TARGET_KIND: 'uat', EXTERNAL_API_KEY_PEPPER: 'test-pepper-123' });
  const keyState = {
    id: 10,
    keyPrefix: pair.keyPrefix,
    keyHash: pair.keyHash,
    clientName: 'Test Partner',
    allowedEndpoints: ['me.read', 'bookings.list'],
    scopes: ['orders:103:read'],
    boundDatabase: 'dbwins_worldfert9_uat',
    allowedIps: '127.0.0.1',
    rateLimitPerMin: 2,
    dailyQuota: 5,
    maxConcurrency: 1,
    maxPageSize: 100,
    maxDateRangeDays: 90,
    isActive: true,
    revokedAt: null,
    expiresAt: null,
  };

  const audits = [];
  const authMw = createRequireApiKey({
    authenticateRawApiKey: async raw => {
      if (!apiKeySvc.verifyApiKeyHash(raw, keyState.keyHash, 'test-pepper-123')) {
        return { ok: false, status: 401, code: 'API_KEY_INVALID', message: 'Invalid API key' };
      }
      if (keyState.revokedAt) return { ok: false, status: 401, code: 'API_KEY_REVOKED', message: 'Revoked', record: keyState };
      if (!keyState.isActive) return { ok: false, status: 401, code: 'API_KEY_DISABLED', message: 'Disabled', record: keyState };
      if (keyState.expiresAt && new Date(keyState.expiresAt) <= new Date()) {
        return { ok: false, status: 401, code: 'API_KEY_EXPIRED', message: 'Expired', record: keyState };
      }
      return { ok: true, record: keyState };
    },
    recordExternalAudit: entry => audits.push(entry),
    touchKeyUsage: () => {},
  });

  const router = buildExternalV1Router({
    requireApiKey: authMw,
    ordersService: {
      listOrders: async () => ({ data: [{ soId: 1, docuType: 103 }], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } }),
      getOrderBySoid: async () => ({ soId: 1 }),
      getOrderByDocuNo: async () => ({ soId: 1 }),
    },
  });

  const srv = await startTestServer('/api/v1/external', router);
  try {
    // 1. Non-GET blocked with 405
    const postRes = await fetch(`${srv.baseUrl}/api/v1/external/orders`, {
      method: 'POST',
      headers: { 'X-API-Key': pair.plainTextKey },
    });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET');

    // 2. Query string key forbidden (400)
    const qsRes = await fetch(`${srv.baseUrl}/api/v1/external/me?apiKey=${pair.plainTextKey}`);
    assert.equal(qsRes.status, 400);
    assert.equal((await qsRes.json()).code, 'API_KEY_IN_QUERY_FORBIDDEN');

    // 3. Missing key -> 401
    const noKeyRes = await fetch(`${srv.baseUrl}/api/v1/external/me`);
    assert.equal(noKeyRes.status, 401);

    // 4. Endpoint not in allowedEndpoints -> 403 ENDPOINT_NOT_ALLOWED (consumes 1st of 2 rpm)
    const deniedEpRes = await fetch(`${srv.baseUrl}/api/v1/external/sales-orders`, {
      headers: { 'X-API-Key': pair.plainTextKey },
    });
    assert.equal(deniedEpRes.status, 403);
    assert.equal((await deniedEpRes.json()).code, 'ENDPOINT_NOT_ALLOWED');

    // 5. Allowed endpoint -> 200 (consumes 2nd of 2 rpm)
    const okRes = await fetch(`${srv.baseUrl}/api/v1/external/bookings`, {
      headers: { 'X-API-Key': pair.plainTextKey },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('ratelimit-limit'), '2');
    assert.equal(okRes.headers.get('ratelimit-remaining'), '0');

    // 6. 3rd request in same minute -> 429 RATE_LIMIT_EXCEEDED
    const rlRes = await fetch(`${srv.baseUrl}/api/v1/external/me`, {
      headers: { 'X-API-Key': pair.plainTextKey },
    });
    assert.equal(rlRes.status, 429);
    assert.equal((await rlRes.json()).code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);

    // 7. Reset limits and verify IP allowlist denial, disabled, expired, revoked
    apiKeySvc.resetRuntimeStateForTest();
    keyState.allowedIps = '203.0.113.99';
    const ipRes = await fetch(`${srv.baseUrl}/api/v1/external/me`, { headers: { 'X-API-Key': pair.plainTextKey } });
    assert.equal(ipRes.status, 403);
    assert.equal((await ipRes.json()).code, 'IP_NOT_ALLOWED');

    keyState.allowedIps = '127.0.0.1';
    keyState.isActive = false;
    assert.equal((await fetch(`${srv.baseUrl}/api/v1/external/me`, { headers: { 'X-API-Key': pair.plainTextKey } })).status, 401);

    keyState.isActive = true;
    keyState.expiresAt = new Date(Date.now() - 60000).toISOString();
    const expRes = await fetch(`${srv.baseUrl}/api/v1/external/me`, { headers: { 'X-API-Key': pair.plainTextKey } });
    assert.equal(expRes.status, 401);
    assert.equal((await expRes.json()).code, 'API_KEY_EXPIRED');

    keyState.expiresAt = null;
    keyState.revokedAt = new Date().toISOString();
    const revRes = await fetch(`${srv.baseUrl}/api/v1/external/me`, { headers: { 'X-API-Key': pair.plainTextKey } });
    assert.equal(revRes.status, 401);
    assert.equal((await revRes.json()).code, 'API_KEY_REVOKED');

    assert.ok(audits.length >= 5);
  } finally {
    await srv.close();
    apiKeySvc.resetRuntimeStateForTest();
    if (prevEnabled === undefined) delete process.env.EXTERNAL_API_ENABLED;
    else process.env.EXTERNAL_API_ENABLED = prevEnabled;
    if (prevPepper === undefined) delete process.env.EXTERNAL_API_KEY_PEPPER;
    else process.env.EXTERNAL_API_KEY_PEPPER = prevPepper;
  }
});

test('Migration 300 and rollback are SQL Server 2008 R2 compatible with zero dbo mutations', () => {
  const upPath = path.join(__dirname, '..', 'migrations', '300_external_api_keys.sql');
  const downPath = path.join(__dirname, '..', 'migrations', 'down', '300_external_api_keys.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  const upNoComments = upSql.replace(/--.*$/gm, '');
  const downNoComments = downSql.replace(/--.*$/gm, '');

  assert.match(upSql, /^-- @transaction/);
  assert.match(downSql, /^-- @transaction/);
  assert.match(upNoComments, /CREATE TABLE wf\.ApiClientKey/);
  assert.match(upNoComments, /CREATE TABLE wf\.ApiClientAuditLog/);
  assert.doesNotMatch(upNoComments, /\bdbo\./i);
  assert.doesNotMatch(downNoComments, /\bdbo\./i);

  for (const sqlText of [upNoComments, downNoComments]) {
    assert.doesNotMatch(sqlText, /\bDROP\s+TABLE\s+IF\s+EXISTS\b/i);
    assert.doesNotMatch(sqlText, /\bCREATE\s+OR\s+ALTER\b/i);
    assert.doesNotMatch(sqlText, /\bCONCAT\s*\(/i);
    assert.doesNotMatch(sqlText, /\bTRY_CAST\s*\(/i);
    assert.doesNotMatch(sqlText, /\bOFFSET\s+\S+\s+FETCH\b/i);
  }
});
