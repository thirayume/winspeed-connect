'use strict';

/**
 * internal-api-guard.js — Defense-in-Depth protection for Internal Sale-App API (/api/*).
 *
 * Ensures that even if an external system learns a valid username & password,
 * it cannot call the internal UI API via scripts or Bearer tokens.
 * External machine-to-machine access MUST go through /api/v1/external/* (API Keys).
 *
 * Layers enforced:
 *  1. Gateway Secret (X-WF-Gateway-Secret) — isolates backend host in single-host & split-host setups.
 *  2. Browser-Only Origin / Sec-Fetch-Site guard — blocks direct script/cross-site calls.
 *  3. HttpOnly; SameSite=Strict; Secure session cookie (wf_session) — JWT never stored in localStorage.
 *  4. Double-Submit CSRF token (wf_csrf cookie vs X-CSRF-Token header) on state-changing methods.
 *  5. Bearer token rejection on internal /api/* in production (DISABLE_BEARER_AUTH).
 */

const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'wf_session';
const CSRF_COOKIE_NAME = 'wf_csrf';
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function parseCookies(req) {
  const raw = req?.headers?.cookie;
  if (!raw || typeof raw !== 'string') return {};
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    let val = part.slice(idx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isProduction() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
}

function isSecureRequest(req) {
  if (isProduction()) return true;
  if (req?.secure) return true;
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return xfProto === 'https';
}

function isBearerAuthDisabled() {
  const raw = String(process.env.DISABLE_BEARER_AUTH || '').trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return isProduction();
}

function isBrowserOnlyEnforced() {
  const raw = String(process.env.INTERNAL_API_BROWSER_ONLY || '').trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return isProduction();
}

function parseJwtMaxAgeSeconds() {
  const raw = String(process.env.JWT_EXPIRES_IN || '8h').trim();
  const match = raw.match(/^(\d+)\s*([smhd]?)$/i);
  if (!match) return 8 * 3600;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return 8 * 3600;
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'd') return num * 86400;
  if (unit === 'h') return num * 3600;
  if (unit === 'm') return num * 60;
  return num;
}

function normalizeOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function getAllowedOrigins() {
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if (!raw) return [];
  const entries = raw.split(',').map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const entry of entries) {
    if (entry === '*') {
      // Fail-closed in production: wildcard is never allowed
      if (!isProduction()) out.push('*');
      continue;
    }
    const norm = normalizeOrigin(entry);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function appendSetCookie(res, cookieLine) {
  if (typeof res?.append === 'function') {
    res.append('Set-Cookie', cookieLine);
    return;
  }
  if (typeof res?.getHeader === 'function' && typeof res?.setHeader === 'function') {
    const prev = res.getHeader('Set-Cookie');
    if (!prev) res.setHeader('Set-Cookie', [cookieLine]);
    else if (Array.isArray(prev)) res.setHeader('Set-Cookie', [...prev, cookieLine]);
    else res.setHeader('Set-Cookie', [String(prev), cookieLine]);
  }
}

function setSessionCookies(res, token, req) {
  const maxAge = parseJwtMaxAgeSeconds();
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  appendSetCookie(
    res,
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureFlag}`
  );
  appendSetCookie(
    res,
    `${CSRF_COOKIE_NAME}=${csrfToken}; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureFlag}`
  );
  return {
    csrfToken,
    expiresAtMs: Date.now() + maxAge * 1000,
  };
}

function clearSessionCookies(res, req) {
  const secureFlag = isSecureRequest(req) ? '; Secure' : '';
  const expired = 'Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
  appendSetCookie(
    res,
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; ${expired}${secureFlag}`
  );
  appendSetCookie(
    res,
    `${CSRF_COOKIE_NAME}=; SameSite=Strict; Path=/; ${expired}${secureFlag}`
  );
}

function isLoopbackAddress(req) {
  const ip = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || req?.ip || '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isExemptFromBrowserGuard(reqPath) {
  const p = String(reqPath || '');
  return (
    p === '/api/health' ||
    p.startsWith('/api/v1/external') ||
    p === '/api/line/webhook' ||
    p === '/api/auth/line/start' ||
    p === '/api/auth/line/callback'
  );
}

function isExemptFromCsrf(reqPath) {
  const p = String(reqPath || '');
  return (
    p === '/api/auth/login' ||
    p === '/api/auth/logout' ||
    p === '/api/auth/line/link'
  );
}

function gatewaySecretMiddleware(req, res, next) {
  const expected = String(process.env.INTERNAL_GATEWAY_SECRET || '').trim();
  if (!expected) return next();

  const reqPath = String(req.path || '');
  // Docker container healthcheck hits loopback GET /api/health directly.
  if (req.method === 'GET' && reqPath === '/api/health' && isLoopbackAddress(req)) {
    return next();
  }
  // External Partner API v1 enforces its own API Key + pepper + IP allowlist + quota.
  if (reqPath === '/api/v1/external' || reqPath.startsWith('/api/v1/external/')) {
    return next();
  }

  const provided = String(req.headers?.['x-wf-gateway-secret'] || '').trim();
  if (!timingSafeEqualStr(provided, expected)) {
    return res.status(403).json({
      code: 'GATEWAY_REQUIRED',
      message: 'Direct backend access is forbidden; requests must pass through the authorized gateway',
    });
  }
  return next();
}

function extractRequestOrigin(req) {
  const originHeader = normalizeOrigin(req.headers?.origin);
  if (originHeader) return originHeader;
  const refererHeader = String(req.headers?.referer || '').trim();
  if (refererHeader) return normalizeOrigin(refererHeader);
  return null;
}

function isOriginPermitted(req, reqOrigin) {
  if (!reqOrigin) return false;
  const allowed = getAllowedOrigins();
  if (allowed.includes('*')) return true;
  if (allowed.includes(reqOrigin)) return true;
  // Also accept exact match with gateway-forwarded Host when TLS is terminated upstream.
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (host) {
    try {
      const originHost = new URL(reqOrigin).host.toLowerCase();
      if (allowed.length === 0 && originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function internalApiBrowserGuard(req, res, next) {
  if (!isBrowserOnlyEnforced()) return next();
  if (req.method === 'OPTIONS') return next();
  const reqPath = String(req.path || '');
  if (isExemptFromBrowserGuard(reqPath)) return next();

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    const reqOrigin = extractRequestOrigin(req);
    if (!(secFetchSite === 'same-site' && isOriginPermitted(req, reqOrigin))) {
      return res.status(403).json({
        code: 'CROSS_SITE_REQUEST_BLOCKED',
        message: 'ไม่อนุญาตให้เรียก API ข้ามเว็บไซต์',
      });
    }
  }

  const isStateChanging = STATE_CHANGING_METHODS.has(String(req.method || '').toUpperCase());
  const isLogin = reqPath === '/api/auth/login';
  if (isStateChanging || isLogin) {
    const reqOrigin = extractRequestOrigin(req);
    if (!isOriginPermitted(req, reqOrigin)) {
      return res.status(403).json({
        code: 'BROWSER_ORIGIN_REQUIRED',
        message:
          'ไม่อนุญาตให้เชื่อมต่อ Internal API โดยตรงจากระบบภายนอก — กรุณาใช้งานผ่านหน้าเว็บหรือ External API Keys (/api/v1/external)',
      });
    }
  }

  if (isStateChanging && !isExemptFromCsrf(reqPath)) {
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE_NAME]) {
      const csrfCookie = String(cookies[CSRF_COOKIE_NAME] || '').trim();
      const csrfHeader = String(req.headers?.['x-csrf-token'] || '').trim();
      if (!timingSafeEqualStr(csrfCookie, csrfHeader)) {
        return res.status(403).json({
          code: 'CSRF_TOKEN_INVALID',
          message: 'CSRF token ไม่ถูกต้อง กรุณารีเฟรชหน้าเว็บแล้วลองใหม่',
        });
      }
    }
  }

  return next();
}

module.exports = {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  parseCookies,
  isSecureRequest,
  isBearerAuthDisabled,
  isBrowserOnlyEnforced,
  parseJwtMaxAgeSeconds,
  getAllowedOrigins,
  timingSafeEqualStr,
  setSessionCookies,
  clearSessionCookies,
  gatewaySecretMiddleware,
  internalApiBrowserGuard,
};
