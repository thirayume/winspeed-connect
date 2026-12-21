/**
 * giveaway-quota.js — server-side giveaway quota check (R11 U-7 / U-8)
 *
 * A giveaway line asks for pieces of one budget line: region (the bill's sales
 * user) × brand × item. The same matcher decides the budget line for the quota
 * display, this check and the withdrawal written at confirm (giveaway-matcher.js).
 *
 * available = RemainingQty (budget − withdrawn) − pieces already on the user's
 * other open drafts for the same budget line. Withdrawals are written only at
 * confirm, so open drafts must be counted or two drafts could both pass.
 */
const { sql } = require('../db');
const { matchGiveawayItem, findMatchingQuota } = require('./giveaway-matcher');
const { recordIncidentTx } = require('./rule-incidents');

function currentBuddhistYear(date = new Date()) {
  const y = date.getFullYear();
  return y < 2500 ? y + 543 : y;
}

/**
 * Pieces on a giveaway line, one rule for every caller (U-5):
 *  - an explicit pieceQty wins;
 *  - the bill editor and pre-U-5 rows keep the piece count in the ton field;
 *  - rows saved since U-5 keep QtyTon = 0 and the pieces in QtyBag.
 */
function linePieces(line = {}) {
  const explicit = Number(line.pieceQty ?? line.QtyPiece ?? line.qtyPiece);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const ton = Number(line.qtyTon ?? line.QtyTon);
  if (Number.isFinite(ton) && ton > 0) return ton;
  const bag = Number(line.qtyBag ?? line.QtyBag);
  return Number.isFinite(bag) && bag > 0 ? bag : 0;
}

/** Brand/item mapping rows for a good (same filter as draft-confirmation). */
async function loadMapping(queryFn, goodId) {
  if (!goodId) return null;
  try {
    const rows = (await queryFn(`
      SELECT Brand, ItemName FROM wf.GiveawayItemMapping
      WHERE GoodID = @g AND ISNUMERIC(Brand) = 0 AND ItemName NOT IN (N'รถเกษตร', N'ปุ๋ยเทพ')
      ORDER BY Id ASC
    `, { g: { type: sql.VarChar(50), value: String(goodId) } }))?.recordset || [];
    return rows[0] || null;
  } catch {
    return null;
  }
}

async function describeLine(queryFn, line) {
  const goodId = line.goodId ?? line.GoodId;
  const goodName = line.goodName ?? line.GoodName;
  const map = await loadMapping(queryFn, goodId);
  return {
    goodId,
    goodName,
    brand: map?.Brand || null,
    itemName: map?.ItemName || null,
  };
}

/** Quota rows (budget lines) of a sales user for a year. */
async function loadQuotaRows(queryFn, salesUserId, periodYear = null) {
  if (!salesUserId) return [];
  return (await queryFn(`
    SELECT *
    FROM wf.v_GiveawayBudgetStatus
    WHERE SalesUserId = @su AND PeriodYear = @y
  `, { su: { type: sql.Int, value: Number(salesUserId) }, y: { type: sql.Int, value: periodYear || currentBuddhistYear() } }))?.recordset || [];
}

const quotaKey = (q) => `${q.Region}|${q.Brand}|${q.ItemName}${q.GoodId ? `|${q.GoodId}` : ''}${q.SalesUserId ? `@${q.SalesUserId}` : ''}`;

/** Pieces already promised on the user's open drafts, per budget line (key = region|brand|item). */
async function committedOnOpenDrafts(queryFn, salesUserId, quotaRows, excludeSoId = null) {
  const committed = new Map();
  if (!salesUserId || !quotaRows.length) return committed;
  const others = (await queryFn(`
    SELECT CAST(s.Id AS VARCHAR(50)) AS SoId, l.GoodId, l.GoodName, l.QtyTon, l.QtyBag
    FROM wf.SalesOrderLine l
    JOIN wf.SalesOrder s ON s.Id = l.SoId
    WHERE s.Status = 'DRAFT' AND s.SalesUserId = @su AND l.IsGiveaway = 1
      AND (@ex IS NULL OR CAST(s.Id AS VARCHAR(50)) <> @ex)
  `, {
    su: { type: sql.Int, value: Number(salesUserId) },
    ex: { type: sql.VarChar(50), value: excludeSoId != null ? String(excludeSoId) : null },
  }))?.recordset || [];
  for (const o of others) {
    const q = findMatchingQuota(await describeLine(queryFn, o), quotaRows);
    if (!q) continue;
    committed.set(quotaKey(q), (committed.get(quotaKey(q)) || 0) + linePieces(o));
  }
  return committed;
}

async function isNegativeQuotaAllowed(queryFn) {
  try {
    const r = await queryFn(`SELECT SettingValue FROM wf.SystemSetting WITH (NOLOCK) WHERE SettingKey = 'GIVEAWAY_ALLOW_NEGATIVE_QUOTA'`);
    const val = r?.recordset?.[0]?.SettingValue;
    if (val !== undefined && val !== null) {
      return String(val).toLowerCase() === 'true';
    }
  } catch {}
  return false; // Require explicit setting in wf.SystemSetting (seeded to 'true' by Migration 182)
}

/**
 * Determine whether a product belongs to the giveaway catalog (GoodGroupID 1005 /
 * 'ส่งเสริมการขาย' / 'ของแถม', wf.GiveawayItemMapping, or wf.GiveawayGoodAlias),
 * is a bag giveaway (GoodGroupID 1000 — exempt from regional quota & uncatalogued incidents),
 * or is a regular fertilizer product (GoodGroupID 1003 / 1004).
 * Returns { found: false, isCatalogGiveaway: true, isBagGiveaway: false, isFertilizerGood: false, goodGroupId: null, good: null }
 * when dbo.EMGood is not present (e.g., partial unit-test stubs that only mock giveaway tables) so existing tests stay unaffected.
 */
async function classifyGiveawayCatalogGood(queryFn, goodId) {
  if (!goodId) {
    return { found: false, isCatalogGiveaway: true, isBagGiveaway: false, isFertilizerGood: false, goodGroupId: null, good: null };
  }
  try {
    const r = await queryFn(`
      SELECT TOP 1
        CONVERT(VARCHAR(50), g.GoodID) AS GoodID,
        RTRIM(g.GoodCode) AS GoodCode,
        RTRIM(g.GoodName1) AS GoodName,
        g.GoodGroupID,
        RTRIM(gg.GoodGroupName) AS GoodGroupName,
        CASE
          WHEN g.GoodGroupID = 1005
            OR gg.GoodGroupName IN (N'ส่งเสริมการขาย', N'ของแถม')
            OR EXISTS (
              SELECT 1 FROM wf.GiveawayItemMapping m WITH (NOLOCK)
              WHERE m.GoodID = g.GoodID AND ISNUMERIC(m.Brand) = 0 AND m.ItemName NOT IN (N'รถเกษตร', N'ปุ๋ยเทพ')
            )
            OR EXISTS (
              SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
              WHERE ga.OldGoodId = CONVERT(VARCHAR(50), g.GoodID) OR ga.NewGoodId = CONVERT(VARCHAR(50), g.GoodID)
            )
          THEN 1 ELSE 0
        END AS IsCatalogGiveaway
      FROM dbo.EMGood g WITH (NOLOCK)
      LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON g.GoodGroupID = gg.GoodGroupID
      WHERE CONVERT(VARCHAR(50), g.GoodID) = @goodId
    `, { goodId: { type: sql.VarChar(50), value: String(goodId) } });
    const row = r?.recordset?.[0] || null;
    if (!row || row.IsCatalogGiveaway === undefined || row.IsCatalogGiveaway === null) {
      return { found: false, isCatalogGiveaway: true, isBagGiveaway: false, isFertilizerGood: false, goodGroupId: null, good: null };
    }
    const goodGroupId = row.GoodGroupID != null ? Number(row.GoodGroupID) : null;
    const isBagGiveaway = goodGroupId === 1000;
    const isFertilizerGood = goodGroupId === 1003 || goodGroupId === 1004;
    return {
      found: true,
      isCatalogGiveaway: Number(row.IsCatalogGiveaway) === 1,
      isBagGiveaway,
      isFertilizerGood,
      goodGroupId,
      good: row,
    };
  } catch {
    return { found: false, isCatalogGiveaway: true, isBagGiveaway: false, isFertilizerGood: false, goodGroupId: null, good: null };
  }
}

function isLineBagGiveaway(cat, line = {}) {
  if (cat?.found) return Boolean(cat.isBagGiveaway);
  return Boolean(line.isBagGiveaway || Number(line.goodGroupId ?? line.GoodGroupId) === 1000);
}

async function findUncataloguedGiveawayLines(queryFn, lines = []) {
  const uncataloguedLines = [];
  for (let idx = 0; idx < (lines || []).length; idx++) {
    const l = lines[idx];
    if (!Boolean(l.isGiveaway ?? l.IsGiveaway)) continue;
    const cat = await classifyGiveawayCatalogGood(queryFn, l.goodId ?? l.GoodId);
    if (isLineBagGiveaway(cat, l)) continue;
    if (cat.found && !cat.isCatalogGiveaway) {
      uncataloguedLines.push({
        lineNum: idx + 1,
        goodId: String(l.goodId ?? l.GoodId),
        goodCode: cat.good?.GoodCode || l.goodCode || l.GoodCode || '',
        goodName: cat.good?.GoodName || l.goodName || l.GoodName || '',
        qty: linePieces(l),
      });
    }
  }
  return uncataloguedLines;
}

async function recordUncataloguedGiveawayIncidentsTx(tx, { soid = null, docuNo = null, uncataloguedLines = [] }) {
  for (const item of uncataloguedLines || []) {
    const key = `GIVEAWAY_UNCATALOGUED:${docuNo || soid || 'UNKNOWN'}:${item.goodId}`;
    const detail = `สินค้า ${item.goodCode ? `[${item.goodCode}] ` : ''}${item.goodName || item.goodId} (GoodID ${item.goodId}) จำนวน ${item.qty} — ไม่มีรหัสในหมวดของแถม (อนุโลมเป็นของแถมเพื่อตรวจสอบ)`;
    await recordIncidentTx(tx, {
      key,
      type: 'GIVEAWAY_UNCATALOGUED_ITEM',
      soid,
      docuNo,
      detail,
    });
  }
}

/**
 * Check giveaway lines against the sales user's quota.
 * @param {object} p
 * @param {Function} p.queryFn  (sqlText, inputs) => { recordset } — use the open transaction
 * @param {number}   p.salesUserId  bill owner whose region budget applies
 * @param {Array}    p.lines        bill lines (only isGiveaway lines are checked)
 * @param {string}   [p.excludeSoId] draft being edited/approved (its own lines are not "other drafts")
 * @param {number}   [p.periodYear]
 * @returns {{ ok: boolean, checked: Array, problems: Array, allowNegative: boolean, hasOverdraft: boolean, uncataloguedLines: Array }}
 */
async function checkGiveawayQuota({ queryFn, salesUserId, lines = [], excludeSoId = null, periodYear = null }) {
  const gwLines = (lines || [])
    .map((l, idx) => ({ l, idx }))
    .filter(({ l }) => Boolean(l.isGiveaway ?? l.IsGiveaway));
  if (gwLines.length === 0) return { ok: true, checked: [], problems: [], allowNegative: true, hasOverdraft: false, uncataloguedLines: [] };

  const allowNegative = await isNegativeQuotaAllowed(queryFn);
  const quotaRows = await loadQuotaRows(queryFn, salesUserId, periodYear);
  // Pieces already promised on the user's other open drafts, per budget line
  const committed = await committedOnOpenDrafts(queryFn, salesUserId, quotaRows, excludeSoId);

  // Sum this bill's requests per budget line, then compare
  const requested = new Map();
  const checked = [];
  const problems = [];
  const uncataloguedLines = [];
  for (const { l, idx } of gwLines) {
    const cat = await classifyGiveawayCatalogGood(queryFn, l.goodId ?? l.GoodId);
    if (isLineBagGiveaway(cat, l)) {
      // GoodGroupID = 1000 ("กระสอบ (แถม)") is exempt from regional giveaway quota and uncatalogued incidents.
      continue;
    }
    if (cat.found && !cat.isCatalogGiveaway) {
      uncataloguedLines.push({
        lineNum: idx + 1,
        goodId: String(l.goodId ?? l.GoodId),
        goodCode: cat.good?.GoodCode || l.goodCode || l.GoodCode || '',
        goodName: cat.good?.GoodName || l.goodName || l.GoodName || '',
        qty: linePieces(l),
      });
      continue;
    }
    const d = await describeLine(queryFn, l);
    const matched = matchGiveawayItem(d);
    const pieces = linePieces(l);
    const q = findMatchingQuota(d, quotaRows);
    if (!q) {
      problems.push({
        lineNum: idx + 1, goodName: d.goodName, brand: matched.brand, itemName: matched.itemName,
        requested: pieces, available: 0, reason: 'NO_BUDGET_LINE',
      });
      continue;
    }
    const key = quotaKey(q);
    const entry = requested.get(key) || { q, pieces: 0, lineNums: [], goodName: d.goodName };
    entry.pieces += pieces;
    entry.lineNums.push(idx + 1);
    requested.set(key, entry);
  }
  for (const [key, e] of requested) {
    const available = Number(e.q.RemainingQty || 0) - (committed.get(key) || 0);
    const row = {
      lineNums: e.lineNums, goodName: e.goodName, region: e.q.Region, brand: e.q.Brand, itemName: e.q.ItemName,
      requested: e.pieces, remaining: Number(e.q.RemainingQty || 0), committedOnOtherDrafts: committed.get(key) || 0, available,
      isOverQuota: e.pieces > available,
      overdraftPieces: Math.max(0, e.pieces - available),
    };
    checked.push(row);
    if (e.pieces > available) problems.push({ ...row, lineNum: e.lineNums[0], reason: 'OVER_QUOTA' });
  }
  // When allowNegative is true, we allow negative overdraft (ok: true), but problems list is preserved for notice/audit
  const ok = allowNegative ? true : problems.length === 0;
  return { ok, checked, problems, allowNegative, hasOverdraft: problems.length > 0, uncataloguedLines };
}

/** Thai message for a failed check, pointing to the borrow path. */
function quotaErrorMessage(problems = []) {
  const parts = problems.map(p => p.reason === 'NO_BUDGET_LINE'
    ? `รายการที่ ${p.lineNum} ${p.goodName || ''} (${p.brand} ${p.itemName}) ไม่มีงบของแถมในภาคของผู้ขาย`
    : `${p.brand} ${p.itemName}: ขอ ${p.requested} ชิ้น เหลือใช้ได้ ${Math.max(0, p.available)} ชิ้น`);
  return `โควต้าของแถมไม่พอ — ${parts.join(' · ')} กรุณากด "ขอยืม" โควต้าจากภาคอื่นก่อน`;
}

function isFertilizerGiveawayGroup(goodGroupId) {
  const g = Number(goodGroupId);
  return g === 1003 || g === 1004;
}

/**
 * Resolve stored quantities for a giveaway line:
 * - Fertilizer giveaways (GoodGroupID 1003 / 1004): keep decimal tonnage (up to 3 decimals)
 *   in QtyTon and computed bag count in QtyBag (`isTonGiveaway = true`).
 * - Catalog promo (1005) / bag (1000) / other piece giveaways: keep QtyTon = 0 and integer
 *   piece count in QtyBag (`isTonGiveaway = false`).
 */
function resolveGiveawayQuantities(line = {}, goodMeta = null) {
  const metaFound = Boolean(goodMeta && goodMeta.found);
  const metaGroupId = goodMeta?.goodGroupId ?? goodMeta?.GoodGroupID ?? null;
  const lineGroupId = line._serverGoodGroupId ?? line.goodGroupId ?? line.GoodGroupId ?? line.GoodGroupID ?? null;
  const isTonGiveaway = metaFound
    ? Boolean(goodMeta.isFertilizerGood || isFertilizerGiveawayGroup(metaGroupId))
    : (line._isFertilizerGiveaway !== undefined
      ? Boolean(line._isFertilizerGiveaway)
      : (Boolean(line.isFertilizerGiveaway) || isFertilizerGiveawayGroup(lineGroupId)));

  if (isTonGiveaway) {
    const rawTon = Number(line.qtyTon ?? line.QtyTon ?? line.pieceQty ?? line.QtyPiece ?? line.qtyPiece ?? 0);
    const qtyTon = Number.isFinite(rawTon) && rawTon > 0 ? Number(rawTon.toFixed(3)) : 0;
    const bagPerTon = Number(goodMeta?.bagPerTon ?? line.bagPerTon ?? line.BagPerTon) || 20;
    const rawBag = Number(line.qtyBag ?? line.QtyBag);
    const qtyBag = Number.isFinite(rawBag) && rawBag > 0
      ? Math.round(rawBag)
      : (qtyTon > 0 ? Math.max(1, Math.round(qtyTon * bagPerTon)) : 0);
    return { qtyTon, qtyBag, isTonGiveaway: true };
  }

  const rawPieces = linePieces(line);
  const qtyBag = Number.isFinite(rawPieces) && rawPieces > 0 ? Math.max(1, Math.round(rawPieces)) : 0;
  return { qtyTon: 0, qtyBag, isTonGiveaway: false };
}

function resolveGiveawayDisplayMeta(line = {}) {
  const isGw = Boolean(line.isGiveaway ?? line.IsGiveaway);
  const rawGid = line._serverGoodGroupId ?? line.goodGroupId ?? line.GoodGroupId ?? line.GoodGroupID;
  const goodGroupId = rawGid != null && rawGid !== '' && Number.isFinite(Number(rawGid)) ? Number(rawGid) : null;
  const qtyTon = Number(line.qtyTon ?? line.QtyTon ?? 0);
  const hasExplicitPieceQty = line.pieceQty != null || line.QtyPiece != null || line.qtyPiece != null;
  const isBagGw = isGw && (Boolean(line._isBagGiveaway || line.isBagGiveaway) || goodGroupId === 1000);
  const isFertGw = isGw && !isBagGw && (
    Boolean(line._isFertilizerGiveaway || line.isFertilizerGiveaway) ||
    isFertilizerGiveawayGroup(goodGroupId) ||
    (!hasExplicitPieceQty && qtyTon > 0 && goodGroupId !== 1005 && goodGroupId !== 1000)
  );
  const giveawayUnit = !isGw ? null : (isFertGw ? 'ตัน' : (isBagGw ? 'ใบ' : 'ชิ้น'));
  return { goodGroupId, isFertilizerGiveaway: isFertGw, isBagGiveaway: isBagGw, giveawayUnit };
}

module.exports = {
  checkGiveawayQuota, quotaErrorMessage, linePieces, currentBuddhistYear,
  loadQuotaRows, committedOnOpenDrafts, quotaKey,
  classifyGiveawayCatalogGood, findUncataloguedGiveawayLines, recordUncataloguedGiveawayIncidentsTx,
  isFertilizerGiveawayGroup, resolveGiveawayQuantities, resolveGiveawayDisplayMeta,
};
