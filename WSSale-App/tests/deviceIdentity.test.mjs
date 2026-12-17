import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseUserAgentSummary,
  encodeDeviceMetaHeader,
  getDeviceTypeLabel,
} from '../src/utils/deviceIdentity.ts';

test('parseUserAgentSummary detects Android tablets (SM-X216B, I12_Power), phones, and LINE IAB', () => {
  const galaxyTab = parseUserAgentSummary(
    'Mozilla/5.0 (Linux; Android 14; SM-X216B Build/UP1A.231005.007) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Safari/537.36'
  );
  assert.equal(galaxyTab.deviceType, 'TABLET');
  assert.equal(galaxyTab.deviceModel, 'SM-X216B');
  assert.equal(galaxyTab.osName, 'Android 14');
  assert.equal(galaxyTab.browserName, 'Chrome 126');

  const i12Power = parseUserAgentSummary(
    'Mozilla/5.0 (Linux; Android 13; I12_Power Build/TP1A.220624.014) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
  );
  assert.equal(i12Power.deviceType, 'TABLET');
  assert.equal(i12Power.deviceModel, 'I12_Power');
  assert.equal(i12Power.osName, 'Android 13');

  const lineIab = parseUserAgentSummary(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 Line/14.9.1/IAB'
  );
  assert.equal(lineIab.deviceType, 'MOBILE');
  assert.equal(lineIab.deviceModel, 'Pixel 8');
  assert.equal(lineIab.browserName, 'LINE IAB 14');
});

test('parseUserAgentSummary detects iPad, iPhone, Windows Edge/Chrome, and macOS Safari', () => {
  const ipad = parseUserAgentSummary(
    'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  );
  assert.equal(ipad.deviceType, 'TABLET');
  assert.equal(ipad.deviceModel, 'iPad');
  assert.equal(ipad.osName, 'iPadOS 17.5');
  assert.equal(ipad.browserName, 'Safari 17');

  const iphone = parseUserAgentSummary(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1'
  );
  assert.equal(iphone.deviceType, 'MOBILE');
  assert.equal(iphone.deviceModel, 'iPhone');
  assert.equal(iphone.osName, 'iOS 18.0');
  assert.equal(iphone.browserName, 'Chrome 128');

  const winEdge = parseUserAgentSummary(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36 Edg/127.0.2651.74'
  );
  assert.equal(winEdge.deviceType, 'DESKTOP');
  assert.equal(winEdge.osName, 'Windows 10/11');
  assert.equal(winEdge.browserName, 'Edge 127');

  const macSafari = parseUserAgentSummary(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15'
  );
  assert.equal(macSafari.deviceType, 'DESKTOP');
  assert.equal(macSafari.deviceModel, 'Mac');
  assert.equal(macSafari.osName, 'macOS 10.15.7');
  assert.equal(macSafari.browserName, 'Safari 17');

  const empty = parseUserAgentSummary('');
  assert.deepEqual(empty, { deviceType: 'UNKNOWN', deviceModel: null, osName: null, browserName: null });
});

test('encodeDeviceMetaHeader produces ASCII URL-safe Base64 <= 1500 chars and decodes UTF-8 cleanly', () => {
  const encoded = encodeDeviceMetaHeader({
    deviceType: 'TABLET',
    deviceModel: 'SM-X216B',
    osName: 'Android 14',
    browserName: 'Chrome 126',
    gpuRenderer: 'ANGLE (Qualcomm, Adreno (TM) 610, OpenGL ES 3.2)',
    screenSpec: '1920x1200@2',
    timezone: 'Asia/Bangkok',
    language: 'th-TH',
  });

  assert.ok(encoded.length > 0 && encoded.length <= 1500);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);

  const decoded = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  assert.equal(decoded.deviceType, 'TABLET');
  assert.equal(decoded.deviceModel, 'SM-X216B');
  assert.equal(decoded.timezone, 'Asia/Bangkok');

  // Stress test with huge string -> still capped <= 1500 ASCII chars
  const huge = encodeDeviceMetaHeader({
    deviceType: 'DESKTOP',
    deviceModel: 'A'.repeat(2000),
    gpuRenderer: 'G'.repeat(2000),
    osName: 'Windows 11',
  });
  assert.ok(huge.length <= 1500);
  assert.match(huge, /^[A-Za-z0-9_-]+$/);
});

test('getDeviceTypeLabel returns Thai labels for every DeviceType', () => {
  assert.equal(getDeviceTypeLabel('DESKTOP'), 'เดสก์ท็อป');
  assert.equal(getDeviceTypeLabel('TABLET'), 'แท็บเล็ต');
  assert.equal(getDeviceTypeLabel('MOBILE'), 'มือถือ');
  assert.equal(getDeviceTypeLabel('UNKNOWN'), 'ไม่ระบุ');
  assert.equal(getDeviceTypeLabel(null), 'ไม่ระบุ');
});
