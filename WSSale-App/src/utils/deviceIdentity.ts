export type DeviceType = 'DESKTOP' | 'TABLET' | 'MOBILE' | 'UNKNOWN';

export interface ParsedUserAgentDevice {
  deviceType: DeviceType;
  deviceModel: string | null;
  osName: string | null;
  browserName: string | null;
}

export interface DeviceMetaPayload {
  deviceType: DeviceType;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  gpuRenderer?: string | null;
  screenSpec?: string | null;
  timezone?: string | null;
  language?: string | null;
  maxTouchPoints?: number | null;
  hardwareConcurrency?: number | null;
  deviceMemory?: number | null;
  pwaStandalone?: boolean;
}

export const DEVICE_ID_STORAGE_KEY = 'wf_device_id';
const DEVICE_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_ENCODED_META_LEN = 1500;

export function getDeviceTypeLabel(type: string | null | undefined): string {
  switch (String(type || '').toUpperCase()) {
    case 'DESKTOP':
      return 'เดสก์ท็อป';
    case 'TABLET':
      return 'แท็บเล็ต';
    case 'MOBILE':
      return 'มือถือ';
    default:
      return 'ไม่ระบุ';
  }
}

export function parseUserAgentSummary(uaInput: string | null | undefined): ParsedUserAgentDevice {
  const ua = String(uaInput || '').trim();
  if (!ua) {
    return { deviceType: 'UNKNOWN', deviceModel: null, osName: null, browserName: null };
  }

  // 1. Browser detection (order matters: LINE IAB / Edge / Opera / Samsung / Firefox / Chrome / Safari)
  let browserName: string | null = null;
  const lineMatch = ua.match(/\bLine\/([\d.]+)/i);
  const edgMatch = ua.match(/\b(?:Edg|EdgA|EdgiOS)\/([\d.]+)/);
  const oprMatch = ua.match(/\bOPR\/([\d.]+)/);
  const samsungMatch = ua.match(/\bSamsungBrowser\/([\d.]+)/);
  const firefoxMatch = ua.match(/\b(?:Firefox|FxiOS)\/([\d.]+)/);
  const chromeMatch = ua.match(/\b(?:Chrome|CriOS)\/([\d.]+)/);
  const safariMatch = ua.match(/\bVersion\/([\d.]+).*Safari\//);

  if (lineMatch) {
    browserName = `LINE IAB ${lineMatch[1].split('.')[0]}`;
  } else if (edgMatch) {
    browserName = `Edge ${edgMatch[1].split('.')[0]}`;
  } else if (oprMatch) {
    browserName = `Opera ${oprMatch[1].split('.')[0]}`;
  } else if (samsungMatch) {
    browserName = `Samsung Browser ${samsungMatch[1].split('.')[0]}`;
  } else if (firefoxMatch) {
    browserName = `Firefox ${firefoxMatch[1].split('.')[0]}`;
  } else if (chromeMatch) {
    browserName = `Chrome ${chromeMatch[1].split('.')[0]}`;
  } else if (safariMatch) {
    browserName = `Safari ${safariMatch[1].split('.')[0]}`;
  } else if (/Safari\//i.test(ua)) {
    browserName = 'Safari';
  }

  // 2. OS & Device Model & Device Type detection
  let osName: string | null = null;
  let deviceModel: string | null = null;
  let deviceType: DeviceType = 'UNKNOWN';

  if (/\biPad\b/i.test(ua)) {
    const iosVer = ua.match(/OS (\d+[_.\d]*)/);
    osName = iosVer ? `iPadOS ${iosVer[1].replace(/_/g, '.')}` : 'iPadOS';
    deviceModel = 'iPad';
    deviceType = 'TABLET';
  } else if (/\biPhone\b/i.test(ua)) {
    const iosVer = ua.match(/OS (\d+[_.\d]*)/);
    osName = iosVer ? `iOS ${iosVer[1].replace(/_/g, '.')}` : 'iOS';
    deviceModel = 'iPhone';
    deviceType = 'MOBILE';
  } else if (/Android/i.test(ua)) {
    const andVer = ua.match(/Android\s+([\d.]+)/i);
    osName = andVer ? `Android ${andVer[1]}` : 'Android';
    // Extract model inside (...) after Android X.Y;
    const parenMatch = ua.match(/\(([^)]*Android[^)]*)\)/i);
    if (parenMatch) {
      const parts = parenMatch[1].split(';').map(s => s.trim()).filter(Boolean);
      const androidIdx = parts.findIndex(p => /^Android\b/i.test(p));
      const candidateParts = androidIdx >= 0 ? parts.slice(androidIdx + 1) : parts;
      for (const part of candidateParts) {
        if (/^(?:wv|K|U|Mobile|Tablet|[a-z]{2}(?:-[A-Za-z]{2})?)$/i.test(part)) continue;
        const cleaned = part.replace(/\s+Build\/.*$/i, '').replace(/\s+MIUI\/.*$/i, '').trim();
        if (cleaned && cleaned.length >= 2) {
          deviceModel = cleaned.slice(0, 120);
          break;
        }
      }
    }
    const isTabletModel = Boolean(
      deviceModel && /^(?:SM-T|SM-X|SM-P|Tab|Pad|Lenovo\s+TB|Mi\s+Pad|Redmi\s+Pad|I\d+_Power)/i.test(deviceModel)
    );
    const hasMobileToken = /\bMobile\b/i.test(ua);
    deviceType = (!hasMobileToken || isTabletModel || /\bTablet\b/i.test(ua)) ? 'TABLET' : 'MOBILE';
  } else if (/Windows NT/i.test(ua)) {
    const winVer = ua.match(/Windows NT ([\d.]+)/i)?.[1];
    if (winVer === '10.0') osName = 'Windows 10/11';
    else if (winVer === '6.3') osName = 'Windows 8.1';
    else if (winVer === '6.1') osName = 'Windows 7';
    else osName = winVer ? `Windows NT ${winVer}` : 'Windows';
    deviceModel = 'Windows PC';
    deviceType = 'DESKTOP';
  } else if (/Mac OS X/i.test(ua)) {
    const macVer = ua.match(/Mac OS X (\d+[_.\d]*)/i);
    osName = macVer ? `macOS ${macVer[1].replace(/_/g, '.')}` : 'macOS';
    deviceModel = 'Mac';
    deviceType = 'DESKTOP';
  } else if (/CrOS/i.test(ua)) {
    osName = 'ChromeOS';
    deviceModel = 'Chromebook';
    deviceType = 'DESKTOP';
  } else if (/Linux/i.test(ua)) {
    osName = 'Linux';
    deviceModel = 'Linux PC';
    deviceType = 'DESKTOP';
  }

  return { deviceType, deviceModel, osName, browserName };
}

function toBase64UrlUtf8(input: string): string {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(input, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function encodeDeviceMetaHeader(meta: DeviceMetaPayload | Record<string, unknown>): string {
  const compact: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (v !== null && v !== undefined && v !== '') {
      compact[k] = typeof v === 'string' ? v.slice(0, 160) : v;
    }
  }
  let encoded = toBase64UrlUtf8(JSON.stringify(compact));
  if (encoded.length <= MAX_ENCODED_META_LEN) return encoded;

  // Drop verbose optional fields first so header never exceeds budget
  delete compact.gpuRenderer;
  encoded = toBase64UrlUtf8(JSON.stringify(compact));
  if (encoded.length <= MAX_ENCODED_META_LEN) return encoded;

  const minimal = {
    deviceType: compact.deviceType || 'UNKNOWN',
    deviceModel: typeof compact.deviceModel === 'string' ? compact.deviceModel.slice(0, 80) : undefined,
    osName: typeof compact.osName === 'string' ? compact.osName.slice(0, 60) : undefined,
    browserName: typeof compact.browserName === 'string' ? compact.browserName.slice(0, 60) : undefined,
    screenSpec: compact.screenSpec,
    timezone: compact.timezone,
  };
  return toBase64UrlUtf8(JSON.stringify(minimal)).slice(0, MAX_ENCODED_META_LEN);
}

// ── Browser Runtime Identity Persistence (localStorage + IndexedDB self-heal) ──

let cachedDeviceId: string | null = null;
let cachedDeviceMeta: DeviceMetaPayload | null = null;
let idbSyncStarted = false;
let highEntropyStarted = false;

function generateUuidV4(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fallback below
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function openDeviceIdb(): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open('wf_device_store', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readIdbDeviceId(db: IDBDatabase): Promise<string | null> {
  return new Promise(resolve => {
    try {
      const tx = db.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get('deviceId');
      req.onsuccess = () => {
        const val = typeof req.result === 'string' && DEVICE_ID_REGEX.test(req.result) ? req.result : null;
        resolve(val);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function writeIdbDeviceId(db: IDBDatabase, id: string): void {
  try {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(id, 'deviceId');
  } catch {
    // Ignore IDB quota/privacy mode errors
  }
}

function syncIdbSelfHeal(generatedId: string, hadLocalStorage: boolean): void {
  if (idbSyncStarted || typeof window === 'undefined') return;
  idbSyncStarted = true;
  void openDeviceIdb().then(async db => {
    if (!db) return;
    try {
      const existing = await readIdbDeviceId(db);
      if (!hadLocalStorage && existing) {
        // Self-heal: localStorage was cleared while IndexedDB survived
        cachedDeviceId = existing;
        try {
          localStorage.setItem(DEVICE_ID_STORAGE_KEY, existing);
        } catch {
          // Ignore storage errors
        }
      } else if (!existing || (hadLocalStorage && existing !== generatedId)) {
        writeIdbDeviceId(db, cachedDeviceId || generatedId);
      }
    } finally {
      try {
        db.close();
      } catch {
        // Ignore
      }
    }
  });
}

export function getOrCreateDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;

  let stored: string | null = null;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if (raw && DEVICE_ID_REGEX.test(raw.trim())) {
        stored = raw.trim();
      }
    }
  } catch {
    // Ignore private browsing localStorage errors
  }

  const hadLocalStorage = Boolean(stored);
  const resolved = stored || generateUuidV4();
  cachedDeviceId = resolved;

  if (!hadLocalStorage) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(DEVICE_ID_STORAGE_KEY, resolved);
      }
    } catch {
      // Ignore
    }
  }

  syncIdbSelfHeal(resolved, hadLocalStorage);
  return resolved;
}

function detectWebGlRenderer(): string | null {
  try {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl') || canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return null;
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    let renderer: string | null = null;
    if (debugInfo) {
      const raw = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL);
      if (typeof raw === 'string' && raw.trim()) {
        renderer = raw.trim().slice(0, 160);
      }
    }
    const loseCtx = gl.getExtension('WEBGL_lose_context');
    if (loseCtx) loseCtx.loseContext();
    return renderer;
  } catch {
    return null;
  }
}

export function collectDeviceMeta(): DeviceMetaPayload {
  if (cachedDeviceMeta) return cachedDeviceMeta;

  if (typeof navigator === 'undefined') {
    cachedDeviceMeta = { deviceType: 'UNKNOWN' };
    return cachedDeviceMeta;
  }

  const ua = navigator.userAgent || '';
  const parsed = parseUserAgentSummary(ua);
  const navAny = navigator as Navigator & {
    deviceMemory?: number;
    userAgentData?: {
      getHighEntropyValues?: (hints: string[]) => Promise<{
        model?: string;
        platform?: string;
        platformVersion?: string;
      }>;
    };
  };

  // Detect iPadOS desktop-class Safari (reports Macintosh with maxTouchPoints > 1)
  const maxTouchPoints = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : null;
  let deviceType = parsed.deviceType;
  let deviceModel = parsed.deviceModel;
  let osName = parsed.osName;
  if (deviceModel === 'Mac' && maxTouchPoints && maxTouchPoints > 1) {
    deviceType = 'TABLET';
    deviceModel = 'iPad';
    osName = 'iPadOS';
  }

  let screenSpec: string | null = null;
  try {
    if (typeof screen !== 'undefined' && screen.width && screen.height) {
      const dpr = typeof window !== 'undefined' && window.devicePixelRatio
        ? Number(window.devicePixelRatio.toFixed(2))
        : 1;
      screenSpec = `${screen.width}x${screen.height}@${dpr}`;
    }
  } catch {
    screenSpec = null;
  }

  let timezone: string | null = null;
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    timezone = null;
  }

  let pwaStandalone = false;
  try {
    if (typeof window !== 'undefined') {
      pwaStandalone = Boolean(
        window.matchMedia?.('(display-mode: standalone)')?.matches ||
        (navAny as unknown as { standalone?: boolean }).standalone
      );
    }
  } catch {
    pwaStandalone = false;
  }

  cachedDeviceMeta = {
    deviceType,
    deviceModel,
    osName,
    browserName: parsed.browserName,
    gpuRenderer: detectWebGlRenderer(),
    screenSpec,
    timezone,
    language: navigator.language || null,
    maxTouchPoints,
    hardwareConcurrency: typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : null,
    deviceMemory: typeof navAny.deviceMemory === 'number' ? navAny.deviceMemory : null,
    pwaStandalone,
  };

  // Async high-entropy upgrade via User-Agent Client Hints (Chromium / Edge / Android Chrome)
  if (!highEntropyStarted && typeof navAny.userAgentData?.getHighEntropyValues === 'function') {
    highEntropyStarted = true;
    void navAny.userAgentData
      .getHighEntropyValues(['model', 'platform', 'platformVersion'])
      .then(hints => {
        if (!cachedDeviceMeta || !hints) return;
        const next: DeviceMetaPayload = { ...cachedDeviceMeta };
        if (hints.model && hints.model.trim()) {
          next.deviceModel = hints.model.trim().slice(0, 120);
        }
        if (hints.platform === 'Windows' && hints.platformVersion) {
          const major = parseInt(String(hints.platformVersion).split('.')[0], 10);
          if (Number.isFinite(major)) {
            next.osName = major >= 13 ? 'Windows 11' : 'Windows 10';
          }
        } else if (hints.platform && hints.platformVersion && !next.osName) {
          next.osName = `${hints.platform} ${hints.platformVersion}`.slice(0, 80);
        }
        cachedDeviceMeta = next;
      })
      .catch(() => {});
  }

  return cachedDeviceMeta;
}

export function deviceHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const id = getOrCreateDeviceId();
  const encodedMeta = encodeDeviceMetaHeader(collectDeviceMeta());
  return {
    'X-Device-Id': id,
    ...(encodedMeta ? { 'X-Device-Meta': encodedMeta } : {}),
  };
}
