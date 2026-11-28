/**
 * OrgPosition Hierarchical Fallback Resolver
 * ---------------------------------------------------------------------------
 * When an approval or signatory role is bound to an Org Chart position
 * (`wf.OrgPosition`) and that primary position has zero active holders,
 * this resolver walks down the hierarchy (`ReportsTo`) via BFS to locate
 * the next occupied descendant position (or honors an explicit occupied
 * configured fallback).
 */

function normalizeCode(value) {
  return String(value || '').trim();
}

function getHolderDisplayName(holder) {
  if (!holder) return '';
  return String(holder.displayName ?? holder.DisplayName ?? holder.username ?? holder.Username ?? '').trim();
}

function getHolderUsername(holder) {
  if (!holder) return '';
  return String(holder.username ?? holder.Username ?? '').trim();
}

function getHolderId(holder) {
  if (!holder) return null;
  const num = Number(holder.id ?? holder.Id);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function buildOrgGraph(positions = [], users = []) {
  const posByCode = new Map();
  const childrenByParent = new Map();
  const holdersByPos = new Map();

  for (const pos of Array.isArray(positions) ? positions : []) {
    const code = normalizeCode(pos?.PositionCode);
    if (!code) continue;
    posByCode.set(code, pos);

    if (Array.isArray(pos?.holders) && pos.holders.length > 0) {
      holdersByPos.set(code, [...pos.holders]);
    }

    const parentCode = normalizeCode(pos?.ReportsTo);
    if (parentCode) {
      if (!childrenByParent.has(parentCode)) childrenByParent.set(parentCode, []);
      childrenByParent.get(parentCode).push(pos);
    }
  }

  for (const user of Array.isArray(users) ? users : []) {
    const code = normalizeCode(user?.PositionCode);
    if (!code) continue;
    if (!holdersByPos.has(code)) holdersByPos.set(code, []);
    const existing = holdersByPos.get(code);
    const uid = getHolderId(user);
    if (uid && existing.some(h => getHolderId(h) === uid)) continue;
    existing.push(user);
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => {
      const tierA = Number.isFinite(Number(a?.Tier)) ? Number(a.Tier) : 999;
      const tierB = Number.isFinite(Number(b?.Tier)) ? Number(b.Tier) : 999;
      if (tierA !== tierB) return tierA - tierB;
      return normalizeCode(a?.PositionCode).localeCompare(normalizeCode(b?.PositionCode));
    });
  }

  return { posByCode, childrenByParent, holdersByPos };
}

/**
 * Breadth-first downward traversal from `primaryCode` returning occupied
 * descendant positions in hierarchy order (nearest tier first). Cycle-safe.
 *
 * @param {string} primaryCode
 * @param {Array<object>} positions
 * @param {Array<object>} [users]
 * @returns {Array<{positionCode: string, positionName: string, tier: number|null, position: object, holders: Array<object>}>}
 */
function findOccupiedDescendants(primaryCode, positions = [], users = []) {
  const rootCode = normalizeCode(primaryCode);
  if (!rootCode) return [];

  const { childrenByParent, holdersByPos } = buildOrgGraph(positions, users);
  const visited = new Set([rootCode]);
  const queue = [...(childrenByParent.get(rootCode) || [])];
  const occupied = [];

  while (queue.length > 0) {
    const pos = queue.shift();
    const code = normalizeCode(pos?.PositionCode);
    if (!code || visited.has(code)) continue;
    visited.add(code);

    const holders = holdersByPos.get(code) || [];
    if (holders.length > 0) {
      occupied.push({
        positionCode: code,
        positionName: String(pos?.PositionName || code),
        tier: Number.isFinite(Number(pos?.Tier)) ? Number(pos.Tier) : null,
        position: pos,
        holders,
      });
    }

    for (const child of childrenByParent.get(code) || []) {
      const childCode = normalizeCode(child?.PositionCode);
      if (childCode && !visited.has(childCode)) queue.push(child);
    }
  }

  return occupied;
}

/**
 * Resolve a primary OrgPositionCode to an actual signer/approver.
 * Precedence:
 *   1. Primary position if it has >= 1 holder (`primary`)
 *   2. Explicit configured fallback position if it has >= 1 holder (`configured_fallback`)
 *   3. First occupied descendant position down the org hierarchy (`auto_descendant`)
 *   4. Primary metadata with null holder (`vacant`)
 */
function resolvePositionWithFallback(requestedCode, configuredFallbackCode = '', positions = [], users = []) {
  const reqCode = normalizeCode(requestedCode);
  const fbCode = normalizeCode(configuredFallbackCode);
  const { posByCode, holdersByPos } = buildOrgGraph(positions, users);

  const reqPos = posByCode.get(reqCode) || null;
  const reqName = String(reqPos?.PositionName || reqCode);

  const buildResponse = (code, name, holder, usedFallback, resolvedReason) => ({
    positionCode: code,
    positionName: name,
    requestedPositionCode: reqCode,
    requestedPositionName: reqName,
    holderUserId: getHolderId(holder),
    holderName: getHolderDisplayName(holder),
    holderUsername: getHolderUsername(holder),
    usedFallback: Boolean(usedFallback),
    resolvedReason,
  });

  const primaryHolders = holdersByPos.get(reqCode) || [];
  if (primaryHolders.length > 0) {
    return buildResponse(reqCode, reqName, primaryHolders[0], false, 'primary');
  }

  if (fbCode && fbCode !== reqCode) {
    const fbHolders = holdersByPos.get(fbCode) || [];
    if (fbHolders.length > 0) {
      const fbPos = posByCode.get(fbCode) || null;
      return buildResponse(fbCode, String(fbPos?.PositionName || fbCode), fbHolders[0], true, 'configured_fallback');
    }
  }

  const descendants = findOccupiedDescendants(reqCode, positions, users);
  if (descendants.length > 0) {
    const next = descendants[0];
    return buildResponse(next.positionCode, next.positionName, next.holders[0], true, 'auto_descendant');
  }

  return buildResponse(reqCode, reqName, null, false, 'vacant');
}

module.exports = {
  findOccupiedDescendants,
  resolvePositionWithFallback,
};
