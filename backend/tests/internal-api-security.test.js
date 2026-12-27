'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const guard = require('../middleware/internal-api-guard');
const { extractSessionToken, requireAuth, SECRET } = require('../middleware/auth');

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    append(k, v) {
      const key = k.toLowerCase();
      if (!headers[key]) headers[key] = [v];
      else if (Array.isArray(headers[key])) headers[key].push(v);
      else headers[key] = [headers[key], v];
    },
    getHeader(k) { return headers[k.toLowerCase()]; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('parseCookies decodes standard cookie headers safely', () => {
  const cookies = guard.parseCookies({
    headers: { cookie: 'wf_did=dev-1; wf_session=abc%2Edef%2Eghi; wf_csrf="tok123"' },
  });
  assert.equal(cookies.wf_did, 'dev-1');
  assert.equal(cookies.wf_session, 'abc.def.ghi');
  assert.equal(cookies.wf_csrf, 'tok123');
});

test('getAllowedOrigins fails closed by stripping wildcard in production', () => {
  withEnv({ NODE_ENV: 'production', CORS_ORIGIN: '*,https://worldfert.duckdns.org' }, () => {
    assert.deepEqual(guard.getAllowedOrigins(), ['https://worldfert.duckdns.org']);
  });
  withEnv({ NODE_ENV: 'production', CORS_ORIGIN: '*' }, () => {
    assert.deepEqual(guard.getAllowedOrigins(), []);
  });
});

test('setSessionCookies sets HttpOnly SameSite=Strict Secure cookies without clobbering existing Set-Cookie', () => {
  withEnv({ NODE_ENV: 'production', JWT_EXPIRES_IN: '8h' }, () => {
    const res = makeRes();
    res.append('Set-Cookie', 'wf_did=existing; HttpOnly; SameSite=Lax; Path=/');
    const out = guard.setSessionCookies(res, 'signed.jwt.value', { headers: {} });
    assert.ok(out.csrfToken.length === 64);
    assert.ok(out.expiresAtMs > Date.now());
    const cookies = res.getHeader('Set-Cookie');
    assert.equal(cookies.length, 3);
    assert.match(cookies[0], /^wf_did=existing/);
    assert.match(cookies[1], /^wf_session=signed\.jwt\.value; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800; Secure$/);
    assert.match(cookies[2], /^wf_csrf=[a-f0-9]{64}; SameSite=Strict; Path=\/; Max-Age=28800; Secure$/);

    guard.clearSessionCookies(res, { headers: {} });
    const afterClear = res.getHeader('Set-Cookie');
    assert.match(afterClear[3], /^wf_session=; HttpOnly; SameSite=Strict; Path=\/; Max-Age=0/);
    assert.match(afterClear[4], /^wf_csrf=; SameSite=Strict; Path=\/; Max-Age=0/);
  });
});

test('gatewaySecretMiddleware blocks direct backend access, allows loopback health and /api/v1/external', () => {
  withEnv({ INTERNAL_GATEWAY_SECRET: 'super-secret-hop-value' }, () => {
    // Missing secret -> 403 GATEWAY_REQUIRED
    let nextCalled = false;
    let res = makeRes();
    guard.gatewaySecretMiddleware(
      { method: 'GET', path: '/api/so', headers: {}, socket: { remoteAddress: '172.16.30.10' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'GATEWAY_REQUIRED');

    // Wrong secret -> 403
    res = makeRes();
    guard.gatewaySecretMiddleware(
      { method: 'GET', path: '/api/so', headers: { 'x-wf-gateway-secret': 'wrong' }, socket: { remoteAddress: '172.16.30.10' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);

    // Matching secret -> allowed
    res = makeRes();
    guard.gatewaySecretMiddleware(
      { method: 'GET', path: '/api/so', headers: { 'x-wf-gateway-secret': 'super-secret-hop-value' }, socket: { remoteAddress: '172.16.30.10' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);

    // Loopback Docker healthcheck -> allowed without secret
    nextCalled = false;
    res = makeRes();
    guard.gatewaySecretMiddleware(
      { method: 'GET', path: '/api/health', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);

    // External API v1 -> allowed (protected by its own X-API-Key guard)
    nextCalled = false;
    res = makeRes();
    guard.gatewaySecretMiddleware(
      { method: 'GET', path: '/api/v1/external/orders', headers: {}, socket: { remoteAddress: '203.0.113.5' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);
  });
});

test('internalApiBrowserGuard blocks script login, cross-site fetches, and missing/invalid CSRF tokens', () => {
  withEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://worldfert.duckdns.org' }, () => {
    // 1. Direct script POST /api/auth/login without Origin -> 403 BROWSER_ORIGIN_REQUIRED
    let nextCalled = false;
    let res = makeRes();
    guard.internalApiBrowserGuard({ method: 'POST', path: '/api/auth/login', headers: {} }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'BROWSER_ORIGIN_REQUIRED');

    // 2. Spoofed wrong Origin -> 403
    res = makeRes();
    guard.internalApiBrowserGuard(
      { method: 'POST', path: '/api/auth/login', headers: { origin: 'https://evil.example' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'BROWSER_ORIGIN_REQUIRED');

    // 3. Cross-site Sec-Fetch-Site -> 403
    res = makeRes();
    guard.internalApiBrowserGuard(
      { method: 'GET', path: '/api/so', headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'CROSS_SITE_REQUEST_BLOCKED');

    // 4. Legitimate browser login from allowed origin -> allowed
    nextCalled = false;
    res = makeRes();
    guard.internalApiBrowserGuard(
      { method: 'POST', path: '/api/auth/login', headers: { origin: 'https://worldfert.duckdns.org', 'sec-fetch-site': 'same-origin' } },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);

    // 5. Authenticated POST with cookie but missing X-CSRF-Token -> 403 CSRF_TOKEN_INVALID
    nextCalled = false;
    res = makeRes();
    guard.internalApiBrowserGuard(
      {
        method: 'POST',
        path: '/api/so',
        headers: {
          origin: 'https://worldfert.duckdns.org',
          'sec-fetch-site': 'same-origin',
          cookie: 'wf_session=abc; wf_csrf=csrf123',
        },
      },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'CSRF_TOKEN_INVALID');

    // 6. Authenticated POST with matching CSRF token -> allowed
    nextCalled = false;
    res = makeRes();
    guard.internalApiBrowserGuard(
      {
        method: 'POST',
        path: '/api/so',
        headers: {
          origin: 'https://worldfert.duckdns.org',
          'sec-fetch-site': 'same-origin',
          cookie: 'wf_session=abc; wf_csrf=csrf123',
          'x-csrf-token': 'csrf123',
        },
      },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);

    // 7. External API v1 exempt from browser origin/CSRF guard
    nextCalled = false;
    res = makeRes();
    guard.internalApiBrowserGuard(
      { method: 'GET', path: '/api/v1/external/orders', headers: {} },
      res,
      () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);
  });
});

test('extractSessionToken and requireAuth reject Bearer tokens in production and accept wf_session cookie', () => {
  const token = jwt.sign({ sub: 1, role: 'ADMIN' }, SECRET, { expiresIn: '1h' });

  withEnv({ NODE_ENV: 'production', DISABLE_BEARER_AUTH: 'true' }, () => {
    const blocked = extractSessionToken({ headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(blocked, { token: null, source: 'bearer_blocked' });

    const res = makeRes();
    let nextCalled = false;
    requireAuth({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'BEARER_AUTH_DISABLED');

    const cookieHit = extractSessionToken({ headers: { cookie: `wf_session=${encodeURIComponent(token)}` } });
    assert.deepEqual(cookieHit, { token, source: 'cookie' });
  });

  withEnv({ NODE_ENV: 'test', DISABLE_BEARER_AUTH: 'false' }, () => {
    const allowed = extractSessionToken({ headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(allowed, { token, source: 'bearer' });
  });
});

test('end-to-end express chain enforces gateway secret and browser guard on protected routes', async () => {
  await withEnv({
    NODE_ENV: 'production',
    CORS_ORIGIN: 'https://worldfert.duckdns.org',
    INTERNAL_GATEWAY_SECRET: 'hop-secret-999',
    DISABLE_BEARER_AUTH: 'true',
  }, async () => {
    const app = express();
    app.use(guard.gatewaySecretMiddleware);
    app.use(guard.internalApiBrowserGuard);
    app.get('/api/health', (_req, res) => res.json({ ok: true }));
    app.get('/api/v1/external/orders', (_req, res) => res.json({ items: [] }));
    app.get('/api/secret-data', requireAuth, (_req, res) => res.json({ ok: true }));

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      // Loopback healthcheck passes
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(health.status, 200);

      // Direct hit to internal route without gateway secret -> 403
      const noGw = await fetch(`http://127.0.0.1:${port}/api/secret-data`);
      assert.equal(noGw.status, 403);

      // External API v1 passes gateway layer without gateway secret
      const ext = await fetch(`http://127.0.0.1:${port}/api/v1/external/orders`);
      assert.equal(ext.status, 200);

      // Hit with gateway secret + Bearer token -> 401 BEARER_AUTH_DISABLED
      const bearerRes = await fetch(`http://127.0.0.1:${port}/api/secret-data`, {
        headers: {
          'x-wf-gateway-secret': 'hop-secret-999',
          authorization: 'Bearer fake.jwt.token',
        },
      });
      assert.equal(bearerRes.status, 401);
      const body = await bearerRes.json();
      assert.equal(body.code, 'BEARER_AUTH_DISABLED');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

test('capabilitiesFor includes enabled feature flags for cookie-mode login payloads', () => {
  const { capabilitiesFor } = require('../services/role-capabilities');
  withEnv({ EXTERNAL_API_ENABLED: 'true' }, () => {
    const adminCaps = capabilitiesFor('ADMIN');
    assert.ok(Array.isArray(adminCaps.features));
    assert.ok(adminCaps.features.includes('external-api-v1'));
    assert.ok(adminCaps.actions.includes('api-keys.manage'));
    assert.deepEqual(capabilitiesFor('SEPARATION').features, []);
  });
  withEnv({ EXTERNAL_API_ENABLED: 'false' }, () => {
    const adminCaps = capabilitiesFor('ADMIN');
    assert.ok(Array.isArray(adminCaps.features));
    assert.equal(adminCaps.features.includes('external-api-v1'), false);
    assert.equal(adminCaps.actions.includes('api-keys.manage'), false);
  });
});
