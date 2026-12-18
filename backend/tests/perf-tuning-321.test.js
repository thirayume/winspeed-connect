'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers/route-harness.cjs');

const ENV = {
  ONPREM_DB_SERVER: '10.0.0.10',
  ONPREM_DB_PORT: '1433',
  ONPREM_DB_NAME: 'dbwins_worldfert9_test',
  ONPREM_EXPECTED_SERVERNAME: 'OFFICE-SQL\\SQL2008',
  ONPREM_PRODUCT_VERSION_PREFIX: '10.50.',
  ONPREM_DB_USER: 'wf_app',
  ONPREM_DB_PASSWORD: 'app-secret',
  ONPREM_MIGRATOR_USER: 'wf_migrator',
  ONPREM_MIGRATOR_PASSWORD: 'mig-secret',
};

const { onpremConnectionConfig } = require('../onprem-target');

test('onpremConnectionConfig sizes runtime owner=20, reader=25, env-configurable, and migrator=4', () => {
  const ownerDef = onpremConnectionConfig(ENV, 'runtime', false);
  assert.equal(ownerDef.pool.max, 20);

  const readerDef = onpremConnectionConfig(ENV, 'runtime', false, null, 'reader');
  assert.equal(readerDef.pool.max, 25);

  const readerWin = onpremConnectionConfig(ENV, 'runtime', true, null, 'reader');
  assert.equal(readerWin.pool.max, 25);
  assert.equal(readerWin.requestTimeout, 30000);

  const customEnv = { ...ENV, ONPREM_OWNER_POOL_MAX: '18', ONPREM_READER_POOL_MAX: '32' };
  assert.equal(onpremConnectionConfig(customEnv, 'runtime', false, null, 'owner').pool.max, 18);
  assert.equal(onpremConnectionConfig(customEnv, 'runtime', false, null, 'reader').pool.max, 32);

  // Migration always caps at 4 regardless of runtime env overrides
  assert.equal(onpremConnectionConfig(customEnv, 'migration', false, null, 'owner').pool.max, 4);
  assert.equal(onpremConnectionConfig(customEnv, 'migration', false, null, 'reader').pool.max, 4);

  // Explicit poolMaxOverride takes precedence
  assert.equal(onpremConnectionConfig(customEnv, 'runtime', false, null, 'owner', 6).pool.max, 6);
});

test('server.js configures HTTP keepAliveTimeout (65s) and headersTimeout (66s) for Caddy proxy stability', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(src, /server\.keepAliveTimeout\s*=\s*65000/);
  assert.match(src, /server\.headersTimeout\s*=\s*66000/);
});

test('wfReadQuery routes to readerPool on onprem and falls back cleanly to wfQuery in local/stub modes', async () => {
  const dbPath = require.resolve('../db');
  const savedExport = require.cache[dbPath];
  delete require.cache[dbPath];
  const realDb = require('../db');

  let readerCalls = 0;
  let ownerFallbackCalls = 0;
  const origPools = realDb.pools;
  const origGetTarget = realDb.getTarget;
  const origWfQuery = realDb.wfQuery;

  try {
    // 1) onprem with readerPool -> executes on readerPool (not wfQuery)
    realDb.getTarget = () => 'onprem';
    realDb.pools = () => ({
      ready: Promise.resolve(),
      readerPool: {
        request: () => ({
          input() { return this; },
          query: async (sqlText) => {
            readerCalls++;
            return { recordset: [{ ok: 1, sqlText }] };
          },
        }),
      },
    });
    const r1 = await realDb.wfReadQuery('SELECT 1 AS ok');
    assert.equal(readerCalls, 1);
    assert.equal(r1.recordset[0].ok, 1);

    // 2) local mode -> falls back to wfQuery
    realDb.getTarget = () => 'local';
    realDb.wfQuery = async () => {
      ownerFallbackCalls++;
      return { recordset: [{ fallback: 1 }] };
    };
    const r2 = await realDb.wfReadQuery('SELECT 1 AS fallback');
    assert.equal(ownerFallbackCalls, 1);
    assert.equal(r2.recordset[0].fallback, 1);
  } finally {
    realDb.pools = origPools;
    realDb.getTarget = origGetTarget;
    realDb.wfQuery = origWfQuery;
    if (savedExport) require.cache[dbPath] = savedExport;
  }
});

// Route & cache tests using route-harness DB stub
let profileReads = 0;
let scopeReads = 0;
let currentRoleRow = { Role: 'MANAGER', RoleCode: 'MANAGER', AuthVersion: 1, MustChangePassword: 0, IsActive: 1, PositionCode: 'SMGR-N', PositionName: 'Sales Manager N', PositionTier: 2, OrgUnit: 'SALES' };
const approvalDbCalls = [];
const goodExtraImages = new Map();

const dbStub = h.installDbStub(({ text, inputs }) => {
  if (/SELECT TOP 1 ImageUrl FROM wf\.GoodExtra/i.test(text)) {
    const val = goodExtraImages.get(String(inputs.id));
    return val !== undefined ? [{ ImageUrl: val }] : [];
  }
  if (/FROM dbo\.EMGood g WITH \(NOLOCK\)/i.test(text)) {
    return [{ GoodID: 1111, GoodCode: 'F16168', GoodName: '16-16-8', ImageUrl: '/api/master/goods/1111/image' }];
  }
  if (/COL_LENGTH\('wf\.AppUser','AuthVersion'\)\s+AS\s+HasAuthVersion/i.test(text)) {
    return [{ HasAuthVersion: 4, HasPositionCode: 30, HasOrgPosition: 100 }];
  }
  if (/FROM wf\.AppUser au WITH \(NOLOCK\)/i.test(text)) {
    profileReads++;
    return [currentRoleRow];
  }
  if (/FROM wf\.vUserRole u/i.test(text)) {
    return [{ Code: currentRoleRow.RoleCode, BaseRole: currentRoleRow.Role, PermissionCode: 'so.create' }];
  }
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser WHERE Id = @id/i.test(text)) {
    scopeReads++;
    return [{ Id: 10, EmpId: '1010', PositionCode: 'SMGR-N' }];
  }
  if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/i.test(text)) {
    return [{ PositionCode: 'SMGR-N', ReportsTo: 'EXEC-SALE', RecordScope: 'ORG', IsActive: 1 }];
  }
  if (/;WITH tree AS/i.test(text)) {
    return [{ Id: 10, EmpId: '1010' }, { Id: 11, EmpId: '1011' }];
  }
  // Unified approval counts queries
  if (/FROM wf\.UnlockRequest/i.test(text)) { approvalDbCalls.push('unlock'); return [{ Cnt: 2 }]; }
  if (/FROM wf\.SalesOrderLine l WITH \(NOLOCK\)/i.test(text)) { approvalDbCalls.push('giveaway'); return [{ Cnt: 3 }]; }
  if (/FROM wf\.EditRequest/i.test(text)) { approvalDbCalls.push('edit'); return [{ Cnt: 4 }]; }
  if (/FROM wf\.PriceApproval/i.test(text)) { approvalDbCalls.push('price'); return [{ Cnt: 1 }]; }
  if (/FROM wf\.TripMultiCustomerApproval/i.test(text)) { approvalDbCalls.push('trip'); return [{ Cnt: 5 }]; }
  if (/FROM wf\.NativeDocumentRequest/i.test(text)) { approvalDbCalls.push('credit'); return [{ Cnt: 2 }]; }
  return [];
}, { activeUserIds: [1, 10, 20] });

const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath].exports.readGlobalDataWindow = async () =>
  require('../services/data-window').boundaries('2026-01-01');

const roleProfiles = require('../services/role-profiles');
const visibleScope = require('../services/visible-scope');

test('sessionProfile caches schema + profile for 20s and respects invalidateSessionProfileCache', async () => {
  const prevFlag = process.env.WF_ENABLE_PROFILE_CACHE_IN_TEST;
  process.env.WF_ENABLE_PROFILE_CACHE_IN_TEST = 'true';
  roleProfiles.invalidateSessionProfileCache();
  roleProfiles.clearProfileSchemaCache();
  profileReads = 0;

  try {
    const p1 = await roleProfiles.sessionProfile({ id: 10, sub: 10, role: 'MANAGER' }, { authVersion: 1 });
    assert.equal(p1.positionCode, 'SMGR-N');
    assert.equal(profileReads, 1);

    // Second call within 20s TTL must hit cache (0 DB reads)
    const p2 = await roleProfiles.sessionProfile({ id: 10, sub: 10, role: 'MANAGER' }, { authVersion: 1 });
    assert.equal(p2.positionCode, 'SMGR-N');
    assert.equal(profileReads, 1);

    // Targeted invalidation forces immediate fresh read
    roleProfiles.invalidateSessionProfileCache(10);
    const p3 = await roleProfiles.sessionProfile({ id: 10, sub: 10, role: 'MANAGER' }, { authVersion: 1 });
    assert.equal(p3.positionCode, 'SMGR-N');
    assert.equal(profileReads, 2);
  } finally {
    roleProfiles.invalidateSessionProfileCache();
    if (prevFlag === undefined) delete process.env.WF_ENABLE_PROFILE_CACHE_IN_TEST;
    else process.env.WF_ENABLE_PROFILE_CACHE_IN_TEST = prevFlag;
  }
});

test('getVisibleScope caches org-tree scope for 20s, protects against mutation, and respects invalidateVisibleScopeCache', async () => {
  const prevFlag = process.env.WF_ENABLE_SCOPE_CACHE_IN_TEST;
  process.env.WF_ENABLE_SCOPE_CACHE_IN_TEST = 'true';
  visibleScope.invalidateVisibleScopeCache();
  scopeReads = 0;

  try {
    const u = { sub: 10, id: 10, role: 'MANAGER', positionCode: 'SMGR-N' };
    const s1 = await visibleScope.getVisibleScope(u);
    assert.deepEqual(s1.userIds, [10, 11]);
    assert.equal(scopeReads, 1);

    // Mutate returned array -> must NOT pollute cached scope
    s1.userIds.push(999);

    const s2 = await visibleScope.getVisibleScope(u);
    assert.deepEqual(s2.userIds, [10, 11]);
    assert.equal(scopeReads, 1, 'second call must hit 20s scope cache');

    visibleScope.invalidateVisibleScopeCache();
    const s3 = await visibleScope.getVisibleScope(u);
    assert.deepEqual(s3.userIds, [10, 11]);
    assert.equal(scopeReads, 2, 'invalidated cache must reload from DB');
  } finally {
    visibleScope.invalidateVisibleScopeCache();
    if (prevFlag === undefined) delete process.env.WF_ENABLE_SCOPE_CACHE_IN_TEST;
    else process.env.WF_ENABLE_SCOPE_CACHE_IN_TEST = prevFlag;
  }
});

test('GET /api/approvals/counts returns unified counts and skips unauthorized queries by role', async () => {
  const opsRoutes = require('../routes/ops');
  const app = await h.startApp([['/api/approvals', '../../routes/ops']]);
  // Mount approvalsRouter directly in a dedicated tiny Express app for exact /api/approvals/counts parity
  const express = require('express');
  const http = require('http');
  const ex = express();
  ex.use(express.json());
  ex.use('/api/approvals', opsRoutes.approvalsRouter);
  const srv = http.createServer(ex);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const callCounts = async (user) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/approvals/counts`, {
        headers: { Authorization: `Bearer ${h.token(user)}` },
      });
      return { status: res.status, body: await res.json() };
    };

    // 1) ADMIN -> gets unlock + giveaway + edit + price + trip (+ nativeCredit if feature enabled)
    approvalDbCalls.length = 0;
    const adminRes = await callCounts({ sub: 1, role: 'ADMIN' });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.unlockRequests, 2);
    assert.equal(adminRes.body.pendingGiveaways, 3);
    assert.equal(adminRes.body.editRequests, 4);
    assert.equal(adminRes.body.priceApprovals, 1);
    assert.equal(adminRes.body.tripApprovals, 5);
    assert.equal(
      adminRes.body.total,
      adminRes.body.unlockRequests + adminRes.body.pendingGiveaways + adminRes.body.editRequests +
      adminRes.body.priceApprovals + adminRes.body.tripApprovals +
      adminRes.body.nativeCreditRequests + adminRes.body.rebateBookingPricing,
    );

    // 2) SALES -> must NOT query UnlockRequest, giveaways, price, trip, or NativeDocumentRequest
    approvalDbCalls.length = 0;
    const salesRes = await callCounts({ sub: 20, role: 'SALES' });
    assert.equal(salesRes.status, 200);
    assert.equal(salesRes.body.unlockRequests, 0);
    assert.equal(salesRes.body.pendingGiveaways, 0);
    assert.equal(salesRes.body.nativeCreditRequests, 0);
    assert.equal(salesRes.body.editRequests, 4);
    assert.equal(salesRes.body.priceApprovals, 0);
    assert.equal(salesRes.body.tripApprovals, 0);
    assert.equal(salesRes.body.total, 4);
    assert.equal(approvalDbCalls.includes('unlock'), false, 'SALES must not query wf.UnlockRequest');
    assert.equal(approvalDbCalls.includes('giveaway'), false, 'SALES must not query giveaway approvals');
    assert.equal(approvalDbCalls.includes('price'), false, 'SALES must not query price approvals');
    assert.equal(approvalDbCalls.includes('trip'), false, 'SALES must not query trip approvals');
    assert.equal(approvalDbCalls.includes('credit'), false, 'SALES must not query native credit requests');

    // 3) Socket broadcast invalidates /api/approvals/counts SWR cache immediately
    const prevCacheFlag = process.env.WF_ENABLE_APPROVAL_CACHE_IN_TEST;
    process.env.WF_ENABLE_APPROVAL_CACHE_IN_TEST = 'true';
    opsRoutes.invalidateApprovalCountsCache();
    try {
      approvalDbCalls.length = 0;
      await callCounts({ sub: 1, role: 'ADMIN' });
      const firstBatchLen = approvalDbCalls.length;
      assert.ok(firstBatchLen > 0, 'cold call must hit DB');

      // Second call within 10s TTL hits cache (0 DB calls)
      approvalDbCalls.length = 0;
      await callCounts({ sub: 1, role: 'ADMIN' });
      assert.equal(approvalDbCalls.length, 0, 'warm call must hit SWR cache');

      // Approval socket broadcast clears cache immediately -> next call queries DB fresh
      require('../services/socket').broadcast('edit_request', { id: 99 });
      approvalDbCalls.length = 0;
      await callCounts({ sub: 1, role: 'ADMIN' });
      assert.equal(approvalDbCalls.length, firstBatchLen, 'broadcast must invalidate approval counts cache');
    } finally {
      opsRoutes.invalidateApprovalCountsCache();
      if (prevCacheFlag === undefined) delete process.env.WF_ENABLE_APPROVAL_CACHE_IN_TEST;
      else process.env.WF_ENABLE_APPROVAL_CACHE_IN_TEST = prevCacheFlag;
    }
  } finally {
    await new Promise(r => srv.close(r));
    await app.close();
  }
});

test('auth.js password change invalidates sessionProfile cache and server.js invalidates approval counts before routes', () => {
  const authSrc = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  const pwdIdx = authSrc.indexOf("router.put('/profile/password'");
  assert.ok(pwdIdx > 0, 'PUT /profile/password route must exist');
  const pwdBlock = authSrc.slice(pwdIdx, pwdIdx + 1600);
  assert.match(pwdBlock, /MustChangePassword=0/);
  assert.match(pwdBlock, /invalidateSessionProfileCache\(req\.user\.sub\)/);
  assert.match(pwdBlock, /invalidateVisibleScopeCache\(req\.user\.sub\)/);

  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const hookIdx = serverSrc.indexOf('APPROVAL_MUTATION_PREFIXES');
  const routesIdx = serverSrc.indexOf("app.use('/api/so'");
  assert.ok(hookIdx > 0 && routesIdx > hookIdx, 'approval invalidation middleware must mount before /api/so routes');
  assert.match(serverSrc, /invalidateApprovalCountsCache\(\)/);
});

test('GET /api/master/goods rewrites data:% ImageUrl to proxy path and GET /goods/:id/image serves binary + 304 without auth', async () => {
  const samplePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const sampleDataUri = `data:image/png;base64,${samplePngBytes.toString('base64')}`;
  goodExtraImages.clear();
  goodExtraImages.set('1111', sampleDataUri);
  goodExtraImages.set('2222', 'https://cdn.example.com/bag.jpg');
  goodExtraImages.set('3333', '');

  const express = require('express');
  const http = require('http');
  const masterRouter = require('../routes/master');
  const ex = express();
  ex.use(express.json());
  ex.use('/api/master', masterRouter);
  const srv = http.createServer(ex);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // 1) GET /api/master/goods projects data:% -> /api/master/goods/<id>/image (no raw base64)
    dbStub.calls.length = 0;
    const goodsRes = await fetch(`http://127.0.0.1:${port}/api/master/goods`, {
      headers: { Authorization: `Bearer ${h.token({ sub: 1, role: 'ADMIN' })}` },
    });
    assert.equal(goodsRes.status, 200);
    const goodsQuery = dbStub.calls.find(c => /FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(c.text));
    assert.ok(goodsQuery, 'must execute goods SQL');
    assert.match(goodsQuery.text, /CASE WHEN gx\.ImageUrl LIKE N'data:%' THEN N'\/api\/master\/goods\/' \+ CAST\(g\.GoodID AS NVARCHAR\(20\)\) \+ N'\/image' ELSE gx\.ImageUrl END AS ImageUrl/);

    // 2) GET /api/master/goods/1111/image works WITHOUT Authorization header and returns exact binary + ETag
    const imgRes = await fetch(`http://127.0.0.1:${port}/api/master/goods/1111/image`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.equal(imgRes.headers.get('cache-control'), 'public, max-age=86400');
    const etag = imgRes.headers.get('etag');
    assert.ok(etag, 'must set ETag');
    const bodyBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(bodyBuf, samplePngBytes);

    // 3) Matching If-None-Match returns 304 Not Modified
    const cachedRes = await fetch(`http://127.0.0.1:${port}/api/master/goods/1111/image`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cachedRes.status, 304);

    // 4) https:// ImageUrl redirects 302
    const redirRes = await fetch(`http://127.0.0.1:${port}/api/master/goods/2222/image`, { redirect: 'manual' });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get('location'), 'https://cdn.example.com/bag.jpg');

    // 5) Missing/empty or invalid ID returns 404
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/master/goods/3333/image`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/master/goods/9999/image`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/master/goods/not-an-id/image`)).status, 404);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('master-goods upsertExtra preserves existing stored ImageUrl when given its own proxy URL', async () => {
  const masterGoods = require('../services/master-goods');
  dbStub.calls.length = 0;

  // Case A: self proxy URL -> @img must be null so COALESCE(@img, ImageUrl) preserves stored base64
  await masterGoods.upsertExtra(dbStub.tx, 1111, {
    BagPerTon: 25,
    WeightKgPerBag: 40,
    ImageUrl: '/api/master/goods/1111/image',
  });
  const callA = dbStub.calls.find(c => /wf\.GoodExtra/.test(c.text));
  assert.ok(callA);
  assert.equal(callA.inputs.img, null, 'proxy URL must not overwrite stored base64');
  assert.equal(callA.inputs.bpt, 25);

  // Case B: proxy URL with query string -> also treated as self proxy
  dbStub.calls.length = 0;
  await masterGoods.upsertExtra(dbStub.tx, 1111, {
    ImageUrl: '/api/master/goods/1111/image?v=2',
  });
  assert.equal(dbStub.calls[0].inputs.img, null);

  // Case C: real new data:image upload -> passed through intact
  dbStub.calls.length = 0;
  const newUpload = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  await masterGoods.upsertExtra(dbStub.tx, 1111, { ImageUrl: newUpload });
  assert.equal(dbStub.calls[0].inputs.img, newUpload);
});
