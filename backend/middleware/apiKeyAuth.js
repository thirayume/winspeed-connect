'use strict';

const rateLimit = require('express-rate-limit');
const db = require('../db');
const {
  isExternalApiEnabled,
  authenticateRawApiKey,
  isIpAllowed,
  checkAndConsumeRateLimit,
  checkAndConsumeDailyQuota,
  acquireConcurrencySlot,
  touchKeyUsage,
  recordExternalAudit,
} = require('../services/api-key-service');

function requireExternalApiEnabled(req, res, next) {
  if (!isExternalApiEnabled()) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Not found' });
  }
  return next();
}

function blockNonGetMethods(req, res, next) {
  if (req.method === 'GET') return next();
  res.set('Allow', 'GET');
  res.locals.deniedReason = 'METHOD_NOT_ALLOWED';
  return res.status(405).json({
    code: 'METHOD_NOT_ALLOWED',
    message: 'External API is read-only (GET only)',
  });
}

function createPreAuthIpLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        code: 'IP_RATE_LIMIT_EXCEEDED',
        message: 'Too many invalid authentication attempts from this IP',
      });
    },
  });
}

const preAuthIpLimiter = createPreAuthIpLimiter();

function extractApiKey(req) {
  if (req.query && (req.query.apiKey !== undefined || req.query.api_key !== undefined || req.query.key !== undefined)) {
    return { error: { status: 400, code: 'API_KEY_IN_QUERY_FORBIDDEN', message: 'Send API key in X-API-Key header, never in query string' } };
  }
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return { rawKey: headerKey.trim() };
  }
  const authHeader = String(req.headers['authorization'] || '').trim();
  if (authHeader.toLowerCase().startsWith('apikey ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { rawKey: token };
  }
  return { rawKey: null };
}

function createRequireApiKey(deps = {}) {
  const authFn = deps.authenticateRawApiKey || authenticateRawApiKey;
  const auditFn = deps.recordExternalAudit || recordExternalAudit;
  const touchFn = deps.touchKeyUsage || touchKeyUsage;

  return async function requireApiKey(req, res, next) {
    const startedAt = Date.now();
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.set('X-Content-Type-Options', 'nosniff');

    const extracted = extractApiKey(req);
    if (extracted.error) {
      res.locals.deniedReason = extracted.error.code;
      return res.status(extracted.error.status).json({
        code: extracted.error.code,
        message: extracted.error.message,
      });
    }
    if (!extracted.rawKey) {
      res.locals.deniedReason = 'API_KEY_REQUIRED';
      return res.status(401).json({
        code: 'API_KEY_REQUIRED',
        message: 'Missing X-API-Key header',
      });
    }

    let authResult;
    try {
      authResult = await authFn(extracted.rawKey);
    } catch (err) {
      if (err?.code === 'API_KEY_PEPPER_NOT_CONFIGURED' || err?.code === 'PRIMARY_DATABASE_REQUIRED') {
        return res.status(503).json({ code: err.code, message: 'External API authentication temporarily unavailable' });
      }
      return res.status(503).json({ code: 'AUTH_UNAVAILABLE', message: 'Unable to verify API key' });
    }

    if (!authResult.ok) {
      const rec = authResult.record || null;
      auditFn({
        keyId: rec?.id ?? null,
        keyPrefix: rec?.keyPrefix ?? null,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: rec?.boundDatabase ?? null,
        statusCode: authResult.status,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: authResult.code,
      });
      return res.status(authResult.status).json({ code: authResult.code, message: authResult.message });
    }

    const keyRecord = authResult.record;

    if (!isIpAllowed(req.ip, keyRecord.allowedIps)) {
      auditFn({
        keyId: keyRecord.id,
        keyPrefix: keyRecord.keyPrefix,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: keyRecord.boundDatabase,
        statusCode: 403,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: 'IP_NOT_ALLOWED',
      });
      return res.status(403).json({ code: 'IP_NOT_ALLOWED', message: 'Client IP is not in allowlist' });
    }

    const rpm = checkAndConsumeRateLimit(keyRecord);
    res.set('RateLimit-Limit', String(rpm.limit));
    res.set('RateLimit-Remaining', String(rpm.remaining));
    res.set('RateLimit-Reset', String(rpm.resetSeconds));
    if (!rpm.allowed) {
      res.set('Retry-After', String(rpm.retryAfter));
      auditFn({
        keyId: keyRecord.id,
        keyPrefix: keyRecord.keyPrefix,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: keyRecord.boundDatabase,
        statusCode: 429,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: 'RATE_LIMIT_EXCEEDED',
      });
      return res.status(429).json({
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-minute rate limit exceeded',
        retryAfterSeconds: rpm.retryAfter,
      });
    }

    const daily = checkAndConsumeDailyQuota(keyRecord);
    res.set('X-Daily-Quota-Limit', String(daily.quota));
    res.set('X-Daily-Quota-Remaining', String(daily.remaining));
    if (!daily.allowed) {
      res.set('Retry-After', String(daily.retryAfter));
      auditFn({
        keyId: keyRecord.id,
        keyPrefix: keyRecord.keyPrefix,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: keyRecord.boundDatabase,
        statusCode: 429,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: 'DAILY_QUOTA_EXCEEDED',
      });
      return res.status(429).json({
        code: 'DAILY_QUOTA_EXCEEDED',
        message: 'Daily API request quota exceeded',
        retryAfterSeconds: daily.retryAfter,
      });
    }

    const slot = acquireConcurrencySlot(keyRecord);
    if (!slot.acquired) {
      res.set('Retry-After', '1');
      auditFn({
        keyId: keyRecord.id,
        keyPrefix: keyRecord.keyPrefix,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: keyRecord.boundDatabase,
        statusCode: 429,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: 'CONCURRENCY_LIMIT_EXCEEDED',
      });
      return res.status(429).json({
        code: 'CONCURRENCY_LIMIT_EXCEEDED',
        message: `Maximum concurrent requests (${slot.maxConcurrency}) exceeded`,
      });
    }

    req.apiClient = keyRecord;
    let finished = false;
    const onDone = () => {
      if (finished) return;
      finished = true;
      slot.release();
      touchFn(keyRecord.id, req.ip);
      auditFn({
        keyId: keyRecord.id,
        keyPrefix: keyRecord.keyPrefix,
        endpointCode: res.locals.endpointCode || null,
        method: req.method,
        path: req.originalUrl || req.path,
        boundDatabase: keyRecord.boundDatabase,
        statusCode: res.statusCode,
        rowCount: res.locals.externalRowCount ?? null,
        durationMs: Date.now() - startedAt,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        deniedReason: res.locals.deniedReason || null,
      });
    };
    res.on('finish', onDone);
    res.on('close', onDone);

    if (typeof db.getTarget === 'function' && db.getTarget() === 'onprem') {
      return db.runWithTarget('onprem', next, keyRecord.boundDatabase);
    }
    return next();
  };
}

const requireApiKey = createRequireApiKey();

function requireEndpoint(endpointCode) {
  return (req, res, next) => {
    res.locals.endpointCode = endpointCode;
    const allowed = Array.isArray(req.apiClient?.allowedEndpoints) ? req.apiClient.allowedEndpoints : [];
    if (!allowed.includes(endpointCode)) {
      res.locals.deniedReason = 'ENDPOINT_NOT_ALLOWED';
      return res.status(403).json({
        code: 'ENDPOINT_NOT_ALLOWED',
        message: `API key is not permitted to access endpoint "${endpointCode}"`,
      });
    }
    return next();
  };
}

function requireAnyScope(...requiredScopes) {
  return (req, res, next) => {
    const granted = Array.isArray(req.apiClient?.scopes) ? req.apiClient.scopes : [];
    const ok = requiredScopes.some(s => granted.includes(s));
    if (!ok) {
      res.locals.deniedReason = 'INSUFFICIENT_SCOPE';
      return res.status(403).json({
        code: 'INSUFFICIENT_SCOPE',
        message: `Missing required scope (${requiredScopes.join(' or ')})`,
      });
    }
    return next();
  };
}

module.exports = {
  requireExternalApiEnabled,
  blockNonGetMethods,
  createPreAuthIpLimiter,
  preAuthIpLimiter,
  extractApiKey,
  createRequireApiKey,
  requireApiKey,
  requireEndpoint,
  requireAnyScope,
};
