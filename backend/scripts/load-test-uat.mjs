#!/usr/bin/env node
/**
 * load-test-uat.mjs — Zero-dependency UAT load test harness for WorldFert Sale-App (Node 20+ native fetch).
 *
 * SAFETY: Hard-blocks production targets (worldfert.duckdns.org, 172.16.30.169 without :8444).
 * ONLY allows wfuat.duckdns.org, 172.16.30.169:8444, localhost, and 127.0.0.1.
 *
 * Usage:
 *   node backend/scripts/load-test-uat.mjs \
 *     --base-url https://wfuat.duckdns.org \
 *     --username <user> --password <pass> \
 *     --vus 30 --duration 30 --mode mixed --out /tmp/uat-baseline.json
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * HARD PROD GUARD — refuses any non-UAT / non-localhost target.
 * Exported so unit tests can assert safety deterministically.
 */
export function assertSafeLoadTestTarget(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw Object.assign(new Error('LOADTEST_TARGET_REQUIRED: --base-url is required'), {
      code: 'LOADTEST_TARGET_REQUIRED',
    });
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw Object.assign(new Error(`LOADTEST_INVALID_URL: "${rawUrl}" is not a valid URL`), {
      code: 'LOADTEST_INVALID_URL',
    });
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw Object.assign(new Error(`LOADTEST_INVALID_PROTOCOL: "${parsed.protocol}" is not allowed`), {
      code: 'LOADTEST_INVALID_PROTOCOL',
    });
  }

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '';

  // Explicit hard block on PROD domain & PROD LAN host without UAT port 8444
  if (host === 'worldfert.duckdns.org' || host.endsWith('.worldfert.duckdns.org')) {
    throw Object.assign(
      new Error(`PROD_TARGET_BLOCKED: Refusing to run load test against PRODUCTION host "${host}"`),
      { code: 'PROD_TARGET_BLOCKED' }
    );
  }

  if (host === '172.16.30.169') {
    if (port !== '8444') {
      throw Object.assign(
        new Error(
          `PROD_TARGET_BLOCKED: Refusing 172.16.30.169 without UAT port :8444 (got "${parsed.origin}")`
        ),
        { code: 'PROD_TARGET_BLOCKED' }
      );
    }
    return parsed.origin;
  }

  if (host === 'wfuat.duckdns.org' || ALLOWED_LOCAL_HOSTS.has(host)) {
    return parsed.origin;
  }

  throw Object.assign(
    new Error(
      `PROD_TARGET_BLOCKED: Host "${host}" is not on the UAT/local allowlist (allowed: wfuat.duckdns.org, 172.16.30.169:8444, localhost, 127.0.0.1)`
    ),
    { code: 'PROD_TARGET_BLOCKED' }
  );
}

export function parseCliArgs(argv = []) {
  const args = {
    baseUrl: process.env.LOADTEST_BASE_URL || 'http://127.0.0.1:3001',
    username: process.env.LOADTEST_USER || '',
    password: process.env.LOADTEST_PASS || '',
    vus: 30,
    duration: 30,
    mode: 'mixed',
    out: '',
    insecure: false,
    baselineFallback: false,
    timeoutMs: 15000,
    thinkMinMs: 150,
    thinkMaxMs: 400,
    slaP95Ms: 1500,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[++i];
    };
    if (flag === '--base-url') args.baseUrl = next();
    else if (flag === '--username') args.username = next();
    else if (flag === '--password') args.password = next();
    else if (flag === '--vus') args.vus = Math.max(1, Number.parseInt(next(), 10) || 30);
    else if (flag === '--duration') args.duration = Math.max(1, Number.parseInt(next(), 10) || 30);
    else if (flag === '--mode') args.mode = String(next()).toLowerCase();
    else if (flag === '--out') args.out = next();
    else if (flag === '--insecure') args.insecure = true;
    else if (flag === '--baseline-fallback') args.baselineFallback = true;
    else if (flag === '--timeout-ms') args.timeoutMs = Math.max(1000, Number.parseInt(next(), 10) || 15000);
    else if (flag === '--think-min-ms') args.thinkMinMs = Math.max(0, Number.parseInt(next(), 10) || 0);
    else if (flag === '--think-max-ms') args.thinkMaxMs = Math.max(0, Number.parseInt(next(), 10) || 0);
    else if (flag === '--sla-p95-ms') args.slaP95Ms = Math.max(100, Number.parseInt(next(), 10) || 1500);
    else if (flag === '--help' || flag === '-h') args.help = true;
  }

  if (!['mixed', 'read'].includes(args.mode)) {
    throw new Error(`Invalid --mode "${args.mode}" (expected "mixed" or "read")`);
  }
  if (args.thinkMaxMs < args.thinkMinMs) args.thinkMaxMs = args.thinkMinMs;
  return args;
}

export function percentile(sortedValues, p) {
  if (!sortedValues || sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return Math.round(sortedValues[idx] * 100) / 100;
}

export function summarizeMetricBucket(bucket) {
  const sorted = [...bucket.latencies].sort((a, b) => a - b);
  return {
    calls: bucket.calls,
    ok: bucket.ok,
    status4xx: bucket.status4xx,
    status5xx: bucket.status5xx,
    timeouts: bucket.timeouts,
    networkErrors: bucket.networkErrors,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
  };
}

function bangkokDateIso(daysAgo = 0) {
  const nowBkk = Date.now() + 7 * 3600 * 1000 - daysAgo * 86400000;
  return new Date(nowBkk).toISOString().slice(0, 10);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  if (max <= min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
}

function pickWeighted(items) {
  const total = items.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item;
  }
  return items[items.length - 1];
}

async function timedFetch(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    const durationMs = performance.now() - start;
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, durationMs, json, text, timeout: false, networkError: null };
  } catch (err) {
    const durationMs = performance.now() - start;
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      durationMs,
      json: null,
      text: '',
      timeout: isTimeout,
      networkError: isTimeout ? null : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

function createCollector() {
  const buckets = new Map();
  const ensure = (name) => {
    if (!buckets.has(name)) {
      buckets.set(name, {
        calls: 0,
        ok: 0,
        status4xx: 0,
        status5xx: 0,
        timeouts: 0,
        networkErrors: 0,
        latencies: [],
      });
    }
    return buckets.get(name);
  };

  const record = (name, result, { treat404AsBaseline = false } = {}) => {
    const b = ensure(name);
    b.calls += 1;
    b.latencies.push(result.durationMs);
    if (result.timeout) {
      b.timeouts += 1;
    } else if (result.networkError) {
      b.networkErrors += 1;
    } else if (result.status >= 200 && result.status < 300) {
      b.ok += 1;
    } else if (treat404AsBaseline && result.status === 404) {
      b.status4xx += 1;
    } else if (result.status >= 400 && result.status < 500) {
      b.status4xx += 1;
    } else {
      b.status5xx += 1;
    }
  };

  return { buckets, record };
}

function padRight(str, len) {
  const s = String(str);
  return s.length >= len ? s : s + ' '.repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str);
  return s.length >= len ? s : ' '.repeat(len - s.length) + s;
}

function formatAsciiTable(summary) {
  const lines = [];
  const colWidths = {
    endpoint: Math.max(30, ...Object.keys(summary.endpoints).map((k) => k.length)),
    calls: 6,
    ok: 6,
    s4xx: 5,
    s5xx: 5,
    to: 7,
    p50: 8,
    p95: 8,
    p99: 8,
    max: 8,
  };
  const header = [
    padRight('Endpoint', colWidths.endpoint),
    padLeft('Calls', colWidths.calls),
    padLeft('OK', colWidths.ok),
    padLeft('4xx', colWidths.s4xx),
    padLeft('5xx', colWidths.s5xx),
    padLeft('Timeout', colWidths.to),
    padLeft('P50ms', colWidths.p50),
    padLeft('P95ms', colWidths.p95),
    padLeft('P99ms', colWidths.p99),
    padLeft('MaxMs', colWidths.max),
  ].join(' | ');
  const sep = '-'.repeat(header.length);
  lines.push(sep);
  lines.push(header);
  lines.push(sep);

  for (const [name, m] of Object.entries(summary.endpoints)) {
    lines.push(
      [
        padRight(name, colWidths.endpoint),
        padLeft(m.calls, colWidths.calls),
        padLeft(m.ok, colWidths.ok),
        padLeft(m.status4xx, colWidths.s4xx),
        padLeft(m.status5xx, colWidths.s5xx),
        padLeft(m.timeouts, colWidths.to),
        padLeft(m.p50Ms.toFixed(1), colWidths.p50),
        padLeft(m.p95Ms.toFixed(1), colWidths.p95),
        padLeft(m.p99Ms.toFixed(1), colWidths.p99),
        padLeft(m.maxMs.toFixed(1), colWidths.max),
      ].join(' | ')
    );
  }
  lines.push(sep);
  lines.push(
    `OVERALL: Total=${summary.overall.totalRequests} | RPS=${summary.overall.rps.toFixed(2)} | ` +
    `P50=${summary.overall.p50Ms.toFixed(1)}ms | P95=${summary.overall.p95Ms.toFixed(1)}ms | ` +
    `P99=${summary.overall.p99Ms.toFixed(1)}ms | Error%=${summary.overall.errorPct.toFixed(2)}% | ` +
    `SLA(<${summary.config.slaP95Ms}ms & 0% err)=${summary.overall.slaPass ? 'PASS' : 'FAIL'}`
  );
  if (summary.writeCycle.enabled) {
    lines.push(
      `WRITE CYCLE [LOADTEST]: Attempted=${summary.writeCycle.attempted} | Created=${summary.writeCycle.created} | ` +
      `writeCycleCleanups=${summary.writeCycleCleanups} | RemainingOrphans=${summary.writeCycle.orphanIds.length}`
    );
  } else if (summary.writeCycle.note) {
    lines.push(`WRITE CYCLE [LOADTEST]: ${summary.writeCycle.note} (writeCycleCleanups=0)`);
  }
  lines.push(sep);
  return lines.join('\n');
}

async function discoverFixtures(origin, token, timeoutMs, mode) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'X-Device-Id': 'loadtest-setup',
  };

  let sampleSoId = null;
  const soRes = await timedFetch(`${origin}/api/so?limit=5`, { headers }, timeoutMs);
  if (soRes.ok) {
    const list = Array.isArray(soRes.json) ? soRes.json : (soRes.json?.rows || soRes.json?.data || []);
    const first = list.find((r) => r && (r.id != null || r.Id != null));
    if (first) sampleSoId = String(first.id ?? first.Id);
  }

  let writeFixture = null;
  if (mode === 'mixed') {
    const custRes = await timedFetch(`${origin}/api/master/customers?limit=30`, { headers }, timeoutMs);
    const goodsRes = await timedFetch(`${origin}/api/master/goods`, { headers }, timeoutMs);
    const customers = Array.isArray(custRes.json) ? custRes.json : (custRes.json?.rows || custRes.json?.data || []);
    const goods = Array.isArray(goodsRes.json) ? goodsRes.json : (goodsRes.json?.rows || goodsRes.json?.data || []);

    const activeCust = customers.find(
      (c) => c && (c.custId ?? c.CustID ?? c.id) && !c.isBlocked && !c.creditBlocked
    ) || customers[0];

    let activePriceMap = null;
    const priceRes = await timedFetch(`${origin}/api/pricebook/active-map`, { headers }, timeoutMs);
    if (priceRes.ok && priceRes.json && typeof priceRes.json === 'object') {
      activePriceMap = priceRes.json.prices || priceRes.json.map || priceRes.json;
    }

    let pickedGood = null;
    for (const g of goods) {
      const gid = g?.goodId ?? g?.GoodID ?? g?.id;
      const gcode = String(g?.goodCode ?? g?.GoodCode ?? g?.code ?? '').trim();
      const gname = String(g?.goodName ?? g?.GoodName ?? g?.name ?? '').trim();
      if (!gid || !gcode) continue;
      const mapped = activePriceMap && (activePriceMap[gcode] ?? activePriceMap[String(gid)]);
      const priceVal = Number(
        (typeof mapped === 'object' ? (mapped?.price ?? mapped?.sellingPrice ?? mapped?.pricePerTon) : mapped) ??
        g?.pricePerTon ?? g?.unitPrice ?? g?.sellingPrice ?? 0
      );
      if (Number.isFinite(priceVal) && priceVal > 0) {
        pickedGood = { goodId: Number(gid), goodCode: gcode, goodName: gname || gcode, pricePerTon: priceVal };
        break;
      }
    }

    if (activeCust && pickedGood) {
      writeFixture = {
        custId: Number(activeCust.custId ?? activeCust.CustID ?? activeCust.id),
        custCode: String(activeCust.custCode ?? activeCust.CustCode ?? ''),
        custName: String(activeCust.custName ?? activeCust.CustName ?? 'LoadTest Customer'),
        ...pickedGood,
      };
    }
  }

  return { sampleSoId, writeFixture };
}

async function cleanupLoadTestDraft(origin, headers, soId, timeoutMs) {
  const delRes = await timedFetch(
    `${origin}/api/so/${encodeURIComponent(soId)}`,
    {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode: 'OTHER', reason: '[LOADTEST] automated cleanup' }),
    },
    timeoutMs
  );
  if (delRes.ok || delRes.status === 404) return { ok: true, res: delRes };

  // Fallback: cancel then retry delete
  await timedFetch(
    `${origin}/api/so/${encodeURIComponent(soId)}/cancel`,
    {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode: 'OTHER', reason: '[LOADTEST] automated cancel cleanup' }),
    },
    timeoutMs
  );
  const delRetry = await timedFetch(
    `${origin}/api/so/${encodeURIComponent(soId)}`,
    {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode: 'OTHER', reason: '[LOADTEST] automated cleanup' }),
    },
    timeoutMs
  );
  return { ok: delRetry.ok || delRetry.status === 404, res: delRetry };
}

async function runLoadTest(args) {
  const origin = assertSafeLoadTestTarget(args.baseUrl);
  if (args.insecure) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }
  if (!args.username || !args.password) {
    throw new Error('Credentials required: provide --username and --password (or LOADTEST_USER / LOADTEST_PASS)');
  }

  // 1. Login once to acquire JWT (supports accessToken or token; never prints raw JWTs)
  const loginRes = await timedFetch(
    `${origin}/api/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'loadtest-master' },
      body: JSON.stringify({ username: args.username, password: args.password }),
    },
    args.timeoutMs
  );
  const token = loginRes.json?.accessToken || loginRes.json?.token || '';
  if (!loginRes.ok || !token) {
    const safeMsg = loginRes.json?.message || loginRes.json?.code || loginRes.networkError || (loginRes.timeout ? 'TIMEOUT' : 'missing accessToken');
    throw new Error(`Login failed against ${origin}/api/auth/login (HTTP ${loginRes.status}): ${safeMsg}`);
  }

  // 2. Discover real SO ID and optional write fixtures
  const { sampleSoId, writeFixture } = await discoverFixtures(origin, token, args.timeoutMs, args.mode);
  const from30d = bangkokDateIso(29);
  const today = bangkokDateIso(0);

  // Probe /api/approvals/counts once to detect baseline 404 before endpoint exists
  const probeApprovals = await timedFetch(
    `${origin}/api/approvals/counts`,
    { headers: { Authorization: `Bearer ${token}`, 'X-Device-Id': 'loadtest-probe' } },
    args.timeoutMs
  );
  const approvalsEndpointMissing = probeApprovals.status === 404;

  const readTasks = [
    { name: 'GET /api/papertrail/board', weight: 18, path: `/api/papertrail/board?docDateFrom=${from30d}` },
    { name: 'GET /api/trips/board', weight: 16, path: `/api/trips/board?docDateFrom=${from30d}` },
    { name: 'GET /api/so?limit=50', weight: 14, path: '/api/so?limit=50' },
    ...(sampleSoId ? [{ name: 'GET /api/so/:id', weight: 12, path: `/api/so/${encodeURIComponent(sampleSoId)}` }] : []),
    { name: 'GET /api/master/goods', weight: 10, path: '/api/master/goods' },
    { name: 'GET /api/master/customers', weight: 8, path: '/api/master/customers?limit=200' },
    { name: 'GET /api/so/stats', weight: 6, path: '/api/so/stats' },
    { name: 'GET /api/master/aging', weight: 4, path: '/api/master/aging' },
    {
      name: 'GET /api/reports/sales-performance',
      weight: 4,
      path: `/api/reports/sales-performance?from=${from30d}&to=${today}&startDate=${from30d}&endDate=${today}`,
    },
    approvalsEndpointMissing && args.baselineFallback
      ? { name: 'GET /api/edit-requests [fallback]', weight: 8, path: '/api/edit-requests?status=PENDING' }
      : {
          name: approvalsEndpointMissing ? 'approvals_counts_404' : 'GET /api/approvals/counts',
          weight: 8,
          path: '/api/approvals/counts',
          isBaseline404: approvalsEndpointMissing,
        },
  ];

  const writeEnabled = args.mode === 'mixed' && Boolean(writeFixture);
  const workload = writeEnabled
    ? [...readTasks, { name: 'WRITE_CYCLE', weight: 11, isWriteCycle: true }]
    : readTasks;

  const collector = createCollector();
  const writeCycleStats = {
    enabled: writeEnabled,
    attempted: 0,
    created: 0,
    cleaned: 0,
    orphanIds: [],
    note: args.mode === 'mixed' && !writeFixture
      ? 'Skipped write cycle: could not discover active customer + priced good fixture'
      : null,
  };

  const endTime = Date.now() + args.duration * 1000;
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();

  async function runVirtualUser(vuIndex) {
    const deviceId = `loadtest-vu-${vuIndex + 1}`;
    const baseHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Device-Id': deviceId,
    };

    // Stagger VU startup slightly to avoid artificial single-millisecond thundering herd on tick 0
    await sleep(randomInt(0, Math.min(300, args.vus * 10)));

    while (Date.now() < endTime) {
      const task = pickWeighted(workload);
      if (task.isWriteCycle) {
        writeCycleStats.attempted += 1;
        const reqKey = `lt-${vuIndex}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const createPayload = {
          requestId: reqKey,
          clientRequestId: reqKey,
          soPrefix: 'I',
          custId: String(writeFixture.custId),
          custCode: writeFixture.custCode,
          custName: writeFixture.custName,
          deliveryDate: today,
          truckPlate: 'LT-0000',
          splitSpecified: false,
          remark: `[LOADTEST] vu=${vuIndex + 1} key=${reqKey}`,
          lines: [
            {
              goodId: String(writeFixture.goodId),
              goodCode: writeFixture.goodCode,
              goodName: writeFixture.goodName,
              qtyTon: 1,
              qtyBag: 20,
              pricePerTon: writeFixture.pricePerTon,
              netPricePerTon: writeFixture.pricePerTon,
              discountPerTon: 0,
              isGiveaway: false,
            },
          ],
        };

        let createdId = null;
        try {
          const createRes = await timedFetch(
            `${origin}/api/so`,
            {
              method: 'POST',
              headers: { ...baseHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify(createPayload),
            },
            args.timeoutMs
          );
          collector.record('POST /api/so [LOADTEST]', createRes);
          if (createRes.ok) {
            createdId = createRes.json?.id ?? createRes.json?.ids?.[0] ?? null;
            if (createdId != null) {
              writeCycleStats.created += 1;
              const readRes = await timedFetch(
                `${origin}/api/so/${encodeURIComponent(createdId)}`,
                { headers: baseHeaders },
                args.timeoutMs
              );
              collector.record('GET /api/so/:id [LOADTEST]', readRes);
            }
          }
        } finally {
          if (createdId != null) {
            const clean = await cleanupLoadTestDraft(origin, baseHeaders, createdId, args.timeoutMs);
            collector.record('DELETE /api/so/:id [LOADTEST]', clean.res);
            if (clean.ok) {
              writeCycleStats.cleaned += 1;
            } else {
              writeCycleStats.orphanIds.push(String(createdId));
            }
          }
        }
      } else {
        const res = await timedFetch(`${origin}${task.path}`, { headers: baseHeaders }, args.timeoutMs);
        collector.record(task.name, res, { treat404AsBaseline: Boolean(task.isBaseline404) });
      }

      if (Date.now() < endTime && args.thinkMaxMs > 0) {
        await sleep(randomInt(args.thinkMinMs, args.thinkMaxMs));
      }
    }
  }

  await Promise.all(Array.from({ length: args.vus }, (_, idx) => runVirtualUser(idx)));
  const elapsedSec = Math.max(0.001, (performance.now() - wallStart) / 1000);

  // Final sweep for any orphan [LOADTEST] drafts that failed cleanup under peak load
  if (writeCycleStats.orphanIds.length > 0) {
    const remaining = [];
    const sweepHeaders = { Authorization: `Bearer ${token}`, 'X-Device-Id': 'loadtest-cleanup' };
    for (const id of writeCycleStats.orphanIds) {
      const retry = await cleanupLoadTestDraft(origin, sweepHeaders, id, args.timeoutMs);
      if (retry.ok) writeCycleStats.cleaned += 1;
      else remaining.push(id);
    }
    writeCycleStats.orphanIds = remaining;
  }

  const endpoints = {};
  const allLatencies = [];
  let totalRequests = 0;
  let totalErrors = 0;

  for (const [name, bucket] of collector.buckets.entries()) {
    const stats = summarizeMetricBucket(bucket);
    endpoints[name] = stats;
    totalRequests += stats.calls;
    if (name !== 'approvals_counts_404') {
      totalErrors += stats.status4xx + stats.status5xx + stats.timeouts + stats.networkErrors;
    }
    allLatencies.push(...bucket.latencies);
  }

  allLatencies.sort((a, b) => a - b);
  const overallP50 = percentile(allLatencies, 50);
  const overallP95 = percentile(allLatencies, 95);
  const overallP99 = percentile(allLatencies, 99);
  const errorPct = totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;
  const slaPass = overallP95 < args.slaP95Ms && totalErrors === 0;

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    targetOrigin: origin,
    config: {
      vus: args.vus,
      durationSec: args.duration,
      elapsedSec: Math.round(elapsedSec * 100) / 100,
      mode: args.mode,
      timeoutMs: args.timeoutMs,
      slaP95Ms: args.slaP95Ms,
      baselineFallback: args.baselineFallback,
      approvalsEndpointMissing,
      sampleSoId,
    },
    overall: {
      totalRequests,
      totalErrors,
      errorPct: Math.round(errorPct * 100) / 100,
      rps: Math.round((totalRequests / elapsedSec) * 100) / 100,
      p50Ms: overallP50,
      p95Ms: overallP95,
      p99Ms: overallP99,
      maxMs: allLatencies.length ? Math.round(allLatencies[allLatencies.length - 1] * 100) / 100 : 0,
      slaPass,
    },
    writeCycleCleanups: writeCycleStats.cleaned,
    writeCycle: writeCycleStats,
    endpoints,
  };

  console.log(`\n[load-test-uat] Target: ${origin} | VUs: ${args.vus} | Duration: ${args.duration}s | Mode: ${args.mode}`);
  console.log(formatAsciiTable(summary));

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`[load-test-uat] JSON summary written to ${outPath}`);
  }

  return summary;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Usage: node backend/scripts/load-test-uat.mjs --base-url <UAT_URL> --username <user> --password <pass> [--vus 30] [--duration 30] [--mode mixed|read] [--out <jsonPath>] [--insecure] [--baseline-fallback]'
      );
      process.exit(0);
    }
    const summary = await runLoadTest(args);
    process.exit(summary.overall.slaPass ? 0 : 1);
  } catch (err) {
    console.error(`[load-test-uat] ERROR: ${err.message}`);
    process.exit(2);
  }
}
