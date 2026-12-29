export interface GiveawayLineLike {
  isGiveaway?: boolean | number | null;
  IsGiveaway?: boolean | number | null;
  isBagGiveaway?: boolean | number | null;
  isFertilizerGiveaway?: boolean | null;
  goodGroupId?: number | string | null;
  GoodGroupID?: number | string | null;
  unitName?: string | null;
  UnitName?: string | null;
  giveawayUnit?: string | null;
  qtyTon?: number | string | null;
  QtyTon?: number | string | null;
  qtyBag?: number | string | null;
  QtyBag?: number | string | null;
  qtyPiece?: number | string | null;
  pieceQty?: number | string | null;
}

/** Pieces on a piece/bag giveaway line: a saved line keeps them in qtyBag (qtyTon 0); the bill editor keeps them in qtyTon. */
export function giveawayPieces(line: { qtyBag?: number | string | null; qtyTon?: number | string | null; qtyPiece?: number | string | null; pieceQty?: number | string | null }) {
  return Number(line.qtyPiece) || Number(line.pieceQty) || Number(line.qtyBag) || Number(line.qtyTon) || 0;
}

/** Bag giveaway (GoodGroupID 1000, unit 'ใบ'). */
export function isBagGiveawayLine(line?: GiveawayLineLike | null): boolean {
  if (!line) return false;
  const isGw = Boolean(line.isGiveaway ?? line.IsGiveaway);
  if (!isGw) return false;
  if (line.isBagGiveaway) return true;
  const groupId = Number(line.goodGroupId ?? line.GoodGroupID ?? 0);
  if (groupId === 1000) return true;
  const unit = String(line.giveawayUnit ?? line.unitName ?? line.UnitName ?? '').trim();
  return unit === 'ใบ';
}

/**
 * Ton-based fertilizer giveaway (GoodGroupID 1003/1004 or unit 'ตัน').
 * Distinguishes physical fertilizer giveaways (which accept decimal tons like 0.05 = 1 bag and count toward truck weight)
 * from integer piece/bag promotional giveaways (GoodGroupID 1005 / 1000).
 */
export function isFertilizerGiveaway(line?: GiveawayLineLike | null): boolean {
  if (!line) return false;
  const isGw = Boolean(line.isGiveaway ?? line.IsGiveaway);
  if (!isGw) return false;
  if (line.isFertilizerGiveaway === true) return true;
  if (line.isFertilizerGiveaway === false) return false;
  if (isBagGiveawayLine(line)) return false;
  const groupId = Number(line.goodGroupId ?? line.GoodGroupID ?? 0);
  if (groupId === 1003 || groupId === 1004) return true;
  if (groupId === 1005 || groupId === 1000) return false;
  const unit = String(line.giveawayUnit ?? line.unitName ?? line.UnitName ?? '').trim();
  if (unit === 'ตัน') return true;
  if (unit === 'ชิ้น' || unit === 'ใบ') return false;
  // Fallback when metadata fields are absent on a saved row:
  // saved promo/bag giveaways store QtyTon = 0; fractional QtyTon (e.g. 0.05) or QtyTon > 0 with differing QtyBag (e.g. 1t vs 20 bags) is ton-based fertilizer.
  const qtyTon = Number(line.qtyTon ?? line.QtyTon ?? 0);
  const qtyBag = Number(line.qtyBag ?? line.QtyBag ?? 0);
  if (qtyTon > 0 && (!Number.isInteger(qtyTon) || (qtyBag > 0 && qtyBag !== qtyTon))) {
    return true;
  }
  return false;
}

/** Returns whether a line represents physical fertilizer cargo (normal sale/ticket line OR fertilizer giveaway). */
export function isPhysicalCargoLine(line?: GiveawayLineLike | null): boolean {
  if (!line) return false;
  const isGw = Boolean(line.isGiveaway ?? line.IsGiveaway);
  if (!isGw) return true;
  return isFertilizerGiveaway(line);
}

/** Display unit for a giveaway line: 'ตัน' (fertilizer), 'ใบ' (bag), or 'ชิ้น' (promotional). */
export function giveawayUnitLabel(line?: GiveawayLineLike | null): 'ตัน' | 'ใบ' | 'ชิ้น' {
  if (isFertilizerGiveaway(line)) return 'ตัน';
  if (isBagGiveawayLine(line)) return 'ใบ';
  return 'ชิ้น';
}

/** Formats ton quantity up to 3 decimals, trimming trailing zeros (0.050 -> '0.05', 1.500 -> '1.5', 2.000 -> '2'). */
export function formatTonTrimmed(val: number | string | null | undefined): string {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 1000) / 1000;
  return rounded.toFixed(3).replace(/\.?0+$/, '');
}

/** Formats a giveaway line's quantity + unit: e.g. '0.05 ตัน', '10 ใบ', '5 ชิ้น'. */
export function formatGiveawayQty(line?: GiveawayLineLike | null): string {
  if (!line) return '0 ชิ้น';
  if (isFertilizerGiveaway(line)) {
    const ton = Number(line.qtyTon ?? line.QtyTon ?? 0);
    return `${formatTonTrimmed(ton)} ตัน`;
  }
  const pcs = giveawayPieces(line);
  const unit = isBagGiveawayLine(line) ? 'ใบ' : 'ชิ้น';
  return `${Math.round(pcs).toLocaleString('th-TH')} ${unit}`;
}

/** Physical tonnage contributed to truck weight: QtyTon for normal lines and fertilizer giveaways, 0 for promo/bag giveaways. */
export function linePhysicalTons(line?: GiveawayLineLike | null): number {
  if (!line) return 0;
  const isGw = Boolean(line.isGiveaway ?? line.IsGiveaway);
  if (isGw && !isFertilizerGiveaway(line)) return 0;
  const ton = Number(line.qtyTon ?? line.QtyTon ?? 0);
  return Number.isFinite(ton) ? ton : 0;
}

export type GiveawayAvailabilityCheck =
  | {
      allowed: true;
      tier: 'OK';
      centralNet: number | null;
      personalNet: number;
      requestedQty: number;
      shortage: 0;
      canBorrow: false;
      message: '';
    }
  | {
      allowed: false;
      tier: 'CENTRAL_STOCK_SHORT';
      centralNet: number;
      personalNet: number;
      requestedQty: number;
      shortage: number;
      canBorrow: false;
      message: string;
    }
  | {
      allowed: false;
      tier: 'PERSONAL_QUOTA_SHORT';
      centralNet: number | null;
      personalNet: number;
      requestedQty: number;
      shortage: number;
      canBorrow: true;
      message: string;
    };

export function resolveGiveawayPersonalNet(
  row?: {
    NetAvailable?: number | null;
    RemainingQty?: number | null;
    OwnOpenDraftQty?: number | null;
  } | null
): number {
  if (!row) return 0;
  if (row.NetAvailable != null && Number.isFinite(Number(row.NetAvailable))) {
    return Number(row.NetAvailable);
  }
  const rem = Number(row.RemainingQty ?? 0);
  const ownDraft = Number(row.OwnOpenDraftQty ?? 0);
  return (Number.isFinite(rem) ? rem : 0) - (Number.isFinite(ownDraft) ? ownDraft : 0);
}

export function resolveGiveawayCentralNet(
  row?: {
    CentralNetStock?: number | null;
    WarehouseStockQty?: number | null;
    StockQty?: number | null;
    UnmatchedAppQty?: number | null;
    OpenDraftQty?: number | null;
  } | null
): number | null {
  if (!row) return null;
  if (row.CentralNetStock != null && Number.isFinite(Number(row.CentralNetStock))) {
    return Number(row.CentralNetStock);
  }
  const rawWs = row.WarehouseStockQty ?? row.StockQty;
  if (rawWs == null || !Number.isFinite(Number(rawWs))) return null;
  const unmatched = Number(row.UnmatchedAppQty ?? 0);
  const drafts = Number(row.OpenDraftQty ?? 0);
  return Number(rawWs) - (Number.isFinite(unmatched) ? unmatched : 0) - (Number.isFinite(drafts) ? drafts : 0);
}

/**
 * Two-tier strict zero-negative giveaway quota check:
 * 1. Central Net Stock (hard ceiling — borrowing CANNOT bypass physical stock shortage).
 * 2. Personal Net Available Quota (if central stock covers requestedQty, borrowing is offered).
 */
export function evaluateGiveawayAvailability(input: {
  requestedQty: number;
  personalNetAvailable: number;
  centralNetStock?: number | null;
}): GiveawayAvailabilityCheck {
  const requestedQty = Number(input.requestedQty) || 0;
  const personalNet = Number(input.personalNetAvailable) || 0;
  const hasCentral = input.centralNetStock != null && Number.isFinite(Number(input.centralNetStock));
  const centralNet = hasCentral ? Number(input.centralNetStock) : null;

  if (centralNet != null && centralNet < requestedQty) {
    const displayLeft = Math.max(0, centralNet);
    return {
      allowed: false,
      tier: 'CENTRAL_STOCK_SHORT',
      centralNet,
      personalNet,
      requestedQty,
      shortage: Math.max(0, requestedQty - displayLeft),
      canBorrow: false,
      message: `สต็อคกลางคงเหลือสุทธิไม่พอ (เหลือ ${displayLeft.toLocaleString()} ชิ้น) — ไม่สามารถเบิกหรือขอยืมได้`,
    };
  }

  if (personalNet < requestedQty) {
    const shortage = Math.max(0, requestedQty - Math.max(0, personalNet));
    return {
      allowed: false,
      tier: 'PERSONAL_QUOTA_SHORT',
      centralNet,
      personalNet,
      requestedQty,
      shortage,
      canBorrow: true,
      message: `โควต้าคงเหลือไม่พอ (เหลือ ${personalNet.toLocaleString()} ชิ้น · ขาด ${shortage.toLocaleString()} ชิ้น) — กรุณาขอยืมโควต้าก่อน`,
    };
  }

  return {
    allowed: true,
    tier: 'OK',
    centralNet,
    personalNet,
    requestedQty,
    shortage: 0,
    canBorrow: false,
    message: '',
  };
}
