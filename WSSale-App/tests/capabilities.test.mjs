import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAPABILITIES_PATH = path.resolve(__dirname, '../src/utils/capabilities.ts');
const GIVEAWAY_PAGE_PATH = path.resolve(__dirname, '../src/components/giveaway/GiveawayPage.tsx');

test('useFeature and useCan memoize their returned functions with useCallback(..., [user])', () => {
  const src = fs.readFileSync(CAPABILITIES_PATH, 'utf8');
  assert.match(src, /import\s*\{\s*useCallback\s*\}\s*from\s*['"]react['"]/);
  assert.match(
    src,
    /export function useFeature\(\)\s*\{[\s\S]*?return useCallback\(\(feature:\s*string\)\s*=>\s*hasFeature\(user,\s*feature\),\s*\[user\]\);/
  );
  assert.match(
    src,
    /export function useCan\(\)\s*\{[\s\S]*?return useCallback\(\(action:\s*string\)\s*=>\s*canDo\(user,\s*action\),\s*\[user\]\);/
  );
});

test('GiveawayPage avoids putting can in hook deps, guards stale loads with loadRequestRef, and clears loading in finally', () => {
  const src = fs.readFileSync(GIVEAWAY_PAGE_PATH, 'utf8');

  // Must derive boolean canBorrow and depend on it instead of raw `can`
  assert.match(src, /const\s+canBorrow\s*=\s*can\(['"]giveaway\.borrow['"]\);/);
  assert.match(src, /const\s+loadRequestRef\s*=\s*useRef\(0\);/);
  assert.match(src, /const\s+reqId\s*=\s*\+\+loadRequestRef\.current;/);
  assert.match(src, /finally\s*\{\s*if\s*\(reqId\s*===\s*loadRequestRef\.current\)\s*\{\s*setLoading\(false\);\s*\}\s*\}/);

  // Must NOT include bare `can` in any useCallback / useEffect dependency array
  const depArrays = [...src.matchAll(/\}\s*,\s*\[([^\]]*)\]\s*\)/g)].map(m => m[1]);
  assert.ok(depArrays.length > 0, 'Expected at least one hook dependency array in GiveawayPage.tsx');
  for (const deps of depArrays) {
    const tokens = deps.split(',').map(s => s.trim()).filter(Boolean);
    assert.equal(tokens.includes('can'), false, `Found unstable \`can\` in dependency array: [${deps}]`);
  }

  // Reconcile table should use compact padding and 2-line headers
  assert.match(src, /<table className="w-full text-\[11px\] leading-tight">/);
  assert.match(src, /สต็อคกลาง<br\s*\/>สุทธิ/);
  assert.match(src, /ผลต่าง<br\s*\/>\(คลัง-โควตา\)/);
});
