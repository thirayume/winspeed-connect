export type TruckCapacityInput = {
  Id?: string;
  Name?: string;
  MaxWeightMain?: number | null;
  MaxWeightTrailer?: number | null;
};

export type CargoLineInput = {
  uid?: string;
  memberKind?: 'DRAFT' | 'CONFIRMED';
  memberId?: string;
  listNo?: number;
  lineNum?: number;
  lineNo?: number;
  goodId?: string | number | null;
  goodCode?: string | null;
  goodName?: string | null;
  qtyTon?: number | null;
  qtyBag?: number | null;
  qtyPiece?: number | null;
  isGiveaway?: boolean | number | null;
  loadSequence?: number | null;
  masterQty?: number | null;
  childQty?: number | null;
  split?: { masterQty: number; childQty: number } | null;
  docuNo?: string | null;
  deliveryNo?: string | null;
  custName?: string | null;
  preSling?: boolean | number | null;
  refControlTicketNo?: string | null;
};

export type VisualBedBlock = {
  uid: string;
  baseKey: string;
  memberKind: 'DRAFT' | 'CONFIRMED';
  memberId: string;
  lineNum: number;
  goodCode: string;
  goodName: string;
  qtyTon: number;
  qtyBag: number;
  billTotalTon: number;
  loadSequence: number | null;
  docuNo: string | null;
  deliveryNo: string | null;
  custName: string | null;
  preSling: boolean;
  refControlTicketNo: string | null;
  splitZone: 'MAIN' | 'TRAILER' | 'SINGLE';
};

export type AggregatedLoadSequence = {
  memberKind: 'DRAFT' | 'CONFIRMED';
  memberId: string;
  lineNum: number;
  seq: number;
  loadSequence: number;
  masterQty: number;
  childQty: number;
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function splitLinesToTruckBeds(
  lines: CargoLineInput[],
  truckType: TruckCapacityInput | null | undefined,
): { main: VisualBedBlock[]; trailer: VisualBedBlock[] } {
  const maxMain = Number(truckType?.MaxWeightMain ?? 15) || 15;
  const hasTrailer = Number(truckType?.MaxWeightTrailer ?? 0) > 0;

  const physical = (lines || []).filter(l => !l.isGiveaway);
  const main: VisualBedBlock[] = [];
  const trailer: VisualBedBlock[] = [];
  const autoFitQueue: Array<{ block: VisualBedBlock; orderKey: number }> = [];

  physical.forEach((l, idx) => {
    const memberKind: 'DRAFT' | 'CONFIRMED' = l.memberKind === 'DRAFT' ? 'DRAFT' : 'CONFIRMED';
    const memberId = String(l.memberId ?? '');
    const lineNum = Number(l.lineNum ?? l.listNo ?? l.lineNo ?? idx + 1);
    const baseKey = `${memberKind}#${memberId}#${lineNum}`;
    const baseUid = l.uid ? String(l.uid) : `${baseKey}#${idx}`;
    const totalTon = Number(l.qtyTon || 0);
    const totalBag = Number(l.qtyBag || 0);
    const mq = Number(l.split?.masterQty ?? l.masterQty ?? 0);
    const cq = Number(l.split?.childQty ?? l.childQty ?? 0);
    const loadSeq = l.loadSequence != null ? Number(l.loadSequence) : null;

    const mkBlock = (suffix: string, qtyTon: number, qtyBag: number, splitZone: 'MAIN' | 'TRAILER' | 'SINGLE'): VisualBedBlock => ({
      uid: suffix ? `${baseUid}::${suffix}` : baseUid,
      baseKey,
      memberKind,
      memberId,
      lineNum,
      goodCode: String(l.goodCode || ''),
      goodName: String(l.goodName || ''),
      qtyTon: round3(qtyTon),
      qtyBag: Math.max(0, Math.round(qtyBag)),
      billTotalTon: round3(totalTon),
      loadSequence: loadSeq,
      docuNo: l.docuNo ?? null,
      deliveryNo: l.deliveryNo ?? null,
      custName: l.custName ?? null,
      preSling: Boolean(l.preSling),
      refControlTicketNo: l.refControlTicketNo ?? null,
      splitZone,
    });

    if (mq > 0 && cq > 0) {
      const mainBag = totalTon > 0 ? Math.round((totalBag * mq) / totalTon) : 0;
      const trailerBag = Math.max(0, totalBag - mainBag);
      main.push(mkBlock('main', mq, mainBag, 'MAIN'));
      trailer.push(mkBlock('trailer', cq, trailerBag, 'TRAILER'));
      return;
    }

    if (cq > 0 && mq <= 0) {
      trailer.push(mkBlock('trailer', cq > 0 ? cq : totalTon, totalBag, 'TRAILER'));
      return;
    }

    if (mq > 0 && cq <= 0) {
      main.push(mkBlock('main', mq > 0 ? mq : totalTon, totalBag, 'MAIN'));
      return;
    }

    if (loadSeq != null && loadSeq >= 200) {
      trailer.push(mkBlock('', totalTon, totalBag, 'SINGLE'));
      return;
    }
    if (loadSeq != null && loadSeq >= 100) {
      main.push(mkBlock('', totalTon, totalBag, 'SINGLE'));
      return;
    }

    autoFitQueue.push({
      block: mkBlock('', totalTon, totalBag, 'SINGLE'),
      orderKey: loadSeq != null && loadSeq > 0 ? loadSeq : 999 + idx,
    });
  });

  autoFitQueue.sort((a, b) => a.orderKey - b.orderKey);
  for (const { block } of autoFitQueue) {
    const curMain = main.reduce((sum, b) => sum + b.qtyTon, 0);
    if (curMain + block.qtyTon <= maxMain || !hasTrailer) {
      main.push(block);
    } else {
      trailer.push(block);
    }
  }

  const bySeq = (a: VisualBedBlock, b: VisualBedBlock) => (a.loadSequence ?? 9999) - (b.loadSequence ?? 9999);
  main.sort(bySeq);
  trailer.sort(bySeq);
  return { main, trailer };
}

export function aggregateBedsToSequences(
  mainBlocks: VisualBedBlock[],
  trailerBlocks: VisualBedBlock[],
): AggregatedLoadSequence[] {
  const byLine = new Map<string, AggregatedLoadSequence>();

  const applyZone = (blocks: VisualBedBlock[], zone: 'MAIN' | 'TRAILER', offset: number) => {
    blocks.forEach((b, idx) => {
      const seq = offset + idx;
      const existing = byLine.get(b.baseKey);
      if (!existing) {
        byLine.set(b.baseKey, {
          memberKind: b.memberKind,
          memberId: b.memberId,
          lineNum: b.lineNum,
          seq,
          loadSequence: seq,
          masterQty: zone === 'MAIN' ? round3(b.qtyTon) : 0,
          childQty: zone === 'TRAILER' ? round3(b.qtyTon) : 0,
        });
      } else {
        if (zone === 'MAIN') existing.masterQty = round3(existing.masterQty + b.qtyTon);
        else existing.childQty = round3(existing.childQty + b.qtyTon);
      }
    });
  };

  applyZone(mainBlocks, 'MAIN', 101);
  applyZone(trailerBlocks, 'TRAILER', 201);

  return Array.from(byLine.values()).sort((a, b) => a.loadSequence - b.loadSequence);
}
