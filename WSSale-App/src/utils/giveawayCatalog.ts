import type { EMGood } from '../types';

const GIVEAWAY_LABEL_PATTERN = /(?:\(|\[)?\s*(?:ของแถม|แถมฟรี|ฟรี)\s*(?:\)|\])?/g;

export function normalizeGoodText(value?: string | null): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function stripGiveawayLabel(value?: string | null): string {
  return normalizeGoodText(
    String(value ?? '')
      .replace(GIVEAWAY_LABEL_PATTERN, ' ')
      .replace(/[-–—·/]+/g, ' ')
  );
}

export function isGiveawayCatalogGood(
  goodId: string | number | null | undefined,
  giveawayGoods: ReadonlyArray<Pick<EMGood, 'GoodID'>>
): boolean {
  if (goodId == null || goodId === '') return false;
  const target = String(goodId);
  return giveawayGoods.some(g => String(g.GoodID) === target);
}

export function findGiveawayCatalogMatch<
  T extends Pick<EMGood, 'GoodID' | 'GoodCode' | 'GoodName'> & { ItemName?: string | null }
>(
  line: { goodId: string; goodCode?: string | null; goodName?: string | null },
  giveawayGoods: ReadonlyArray<T>
): T | null {
  if (!giveawayGoods.length) return null;

  // 1. Exact GoodID match
  const lineId = String(line.goodId ?? '').trim();
  if (lineId) {
    const byId = giveawayGoods.find(g => String(g.GoodID) === lineId);
    if (byId) return byId;
  }

  // 2. Normalized exact GoodCode match
  const lineCode = normalizeGoodText(line.goodCode);
  if (lineCode) {
    const byCode = giveawayGoods.find(g => {
      const code = normalizeGoodText(g.GoodCode);
      return Boolean(code && code === lineCode);
    });
    if (byCode) return byCode;
  }

  // 3. Normalized exact GoodName / ItemName match (with optional giveaway tag stripped)
  const lineName = normalizeGoodText(line.goodName);
  const lineStripped = stripGiveawayLabel(line.goodName);
  if (!lineName && !lineStripped) return null;

  for (const g of giveawayGoods) {
    const candidates = [g.GoodName, g.ItemName].filter((v): v is string => Boolean(v && String(v).trim()));
    for (const candidate of candidates) {
      const cNorm = normalizeGoodText(candidate);
      if (lineName && cNorm && cNorm === lineName) return g;
      const cStripped = stripGiveawayLabel(candidate);
      if (lineStripped && cStripped && cStripped === lineStripped) return g;
    }
  }

  return null;
}
