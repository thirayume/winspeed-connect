import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Truck, X, ArrowRight, CheckCircle2, Package, Info, Weight,
  Scale, PauseOctagon, Lock, ShieldAlert, LayoutGrid, Table as TableIcon,
  Gift, AlertTriangle,
} from 'lucide-react';
import { Button, cn } from '../ui/Base';
import type { SalesOrder, TruckType } from '../../types';
import { predictTruckCategory } from '../../utils/truckAnalyzer';
import {
  fetchTruckTypes,
  fetchLoadingPlan,
  warehouseConfirmLoadPlan,
  confirmLoading,
  type LoadingPlan,
} from '../../services/api';
import { formatNumber, formatQty } from '../../utils/number';
import { appAlert, appConfirm, appPrompt } from '../ui/AppAlert';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { EditRequestModal } from '../sales/EditRequestModal';
import { useAuthStore } from '../../store/auth-store';
import {
  splitLinesToTruckBeds,
  aggregateBedsToSequences,
  reSplitLineAcrossBeds,
  detectSalesSplitDeviations,
  type CargoLineInput,
  type VisualBedBlock,
  type AggregatedLoadSequence,
} from '../../utils/visualTruckPlan';
import { formatGiveawayQty, isFertilizerGiveaway } from '../../utils/giveaway';

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const STACKING_GUIDE_IMG = '/bag_stacking_guide_1782372817658.png';

const ITEM_COLORS = [
  { bg: 'bg-amber-500', border: 'border-amber-600', text: 'text-white', mute: 'bg-amber-600/30 text-amber-100', hover: 'hover:bg-amber-600', icon: 'text-amber-100' },
  { bg: 'bg-emerald-500', border: 'border-emerald-600', text: 'text-white', mute: 'bg-emerald-600/30 text-emerald-100', hover: 'hover:bg-emerald-600', icon: 'text-emerald-100' },
  { bg: 'bg-blue-500', border: 'border-blue-600', text: 'text-white', mute: 'bg-blue-600/30 text-blue-100', hover: 'hover:bg-blue-600', icon: 'text-blue-100' },
  { bg: 'bg-violet-500', border: 'border-violet-600', text: 'text-white', mute: 'bg-violet-600/30 text-violet-100', hover: 'hover:bg-violet-600', icon: 'text-violet-100' },
  { bg: 'bg-rose-500', border: 'border-rose-600', text: 'text-white', mute: 'bg-rose-600/30 text-rose-100', hover: 'hover:bg-rose-600', icon: 'text-rose-100' },
  { bg: 'bg-cyan-600', border: 'border-cyan-700', text: 'text-white', mute: 'bg-cyan-700/30 text-cyan-100', hover: 'hover:bg-cyan-700', icon: 'text-cyan-100' },
];

const getColorForProduct = (goodCode: string) => {
  let hash = 0;
  for (let i = 0; i < goodCode.length; i++) hash = goodCode.charCodeAt(i) + ((hash << 5) - hash);
  return ITEM_COLORS[Math.abs(hash) % ITEM_COLORS.length];
};

const WGHD_PHASE_CLS: Record<string, string> = {
  PLANNED: 'bg-slate-100 text-slate-700 border-slate-200',
  REGISTERED: 'bg-sky-50 text-sky-800 border-sky-200',
  LOADING: 'bg-amber-50 text-amber-900 border-amber-300',
  PARTIAL: 'bg-orange-50 text-orange-900 border-orange-300',
  SHIPPED: 'bg-emerald-50 text-emerald-800 border-emerald-300',
};

const LOAD_STATUS_LABEL: Record<string, string> = {
  DRAFT: 'แบบร่างแผนโหลด',
  SALE_CONFIRMED: 'รอยืนยันชนิดรถ/แผนโหลด (คลัง)',
  WAREHOUSE_ACK: 'คลังยืนยันแผนแล้ว',
  LOADING: 'กำลังโหลดสินค้า',
  HOLD: 'พักการโหลด (HOLD)',
  COMPLETED: 'ชั่งออก/โหลดเสร็จสมบูรณ์',
};

export interface VisualTruckLoaderConfirmMeta {
  truckTypeId?: string;
  lines?: AggregatedLoadSequence[];
  resumeFromHold?: boolean;
  splitOverrideAcknowledged?: boolean;
  splitOverrideSummary?: string | null;
}

export interface VisualTruckLoaderProps {
  tripId?: number | string | null;
  order?: SalesOrder;
  readOnly?: boolean;
  markLoaded?: boolean;
  onConfirm?: (
    sequences: Record<number, number>,
    overloadReason?: string,
    meta?: VisualTruckLoaderConfirmMeta,
  ) => Promise<void> | void;
  onSaved?: () => void;
  onCancel: () => void;
}

export const VisualTruckLoader = ({
  tripId,
  order,
  readOnly = false,
  markLoaded = false,
  onConfirm,
  onSaved,
  onCancel,
}: VisualTruckLoaderProps) => {
  const user = useAuthStore(s => s.user);
  const role = String(user?.role || '');
  const canSubmitHold = ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'ADMIN', 'MANAGER', 'C_LEVEL'].includes(role);

  const [truckTypesList, setTruckTypesList] = useState<TruckType[]>([]);
  const [planData, setPlanData] = useState<LoadingPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [truckType, setTruckType] = useState<TruckType | null>(null);
  const [warehouseTypeConfirmed, setWarehouseTypeConfirmed] = useState<boolean>(false);

  const [unassigned, setUnassigned] = useState<VisualBedBlock[]>([]);
  const [assigned, setAssigned] = useState<{ main: VisualBedBlock[]; trailer: VisualBedBlock[] }>({
    main: [],
    trailer: [],
  });
  const [selectedBlock, setSelectedBlock] = useState<VisualBedBlock | null>(null);
  const [draggedUid, setDraggedUid] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'diagram' | 'table'>('diagram');
  const [showStackingGuide, setShowStackingGuide] = useState(false);
  const [showEmergencyModal, setShowEmergencyModal] = useState(false);
  const [splitModal, setSplitModal] = useState<{
    baseKey: string;
    goodName: string;
    totalTon: number;
    splitSpecified: boolean;
    salesMasterQty: number;
    salesChildQty: number;
  } | null>(null);
  const [splitMainInput, setSplitMainInput] = useState<number>(0);
  const [splitTrailerInput, setSplitTrailerInput] = useState<number>(0);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [typesRes, tripPlanRes] = await Promise.all([
        fetchTruckTypes(),
        tripId != null ? fetchLoadingPlan(tripId) : Promise.resolve(null),
      ]);
      const activeTypes = (typesRes || []).filter(t => t.IsActive !== false);
      setTruckTypesList(activeTypes);
      if (tripPlanRes) setPlanData(tripPlanRes);

      const plate = tripPlanRes?.trip?.transRegistration || order?.truckPlate || '';
      const explicitTypeId =
        tripPlanRes?.trip?.truckTypeId ||
        tripPlanRes?.capacityInfo?.truckTypeId ||
        (order as any)?.truckTypeId ||
        (order as any)?.TruckTypeId ||
        null;

      const category = explicitTypeId || predictTruckCategory(plate);
      const found =
        activeTypes.find(t => String(t.Id) === String(category)) ||
        activeTypes.find(t => t.Id === '10w') ||
        activeTypes[0] ||
        null;
      setTruckType(found);

      const hasVerifiedType = Boolean(
        tripPlanRes
          ? (tripPlanRes.trip?.warehouseAckAt ||
             tripPlanRes.capacityInfo?.plateProfileVerified ||
             tripPlanRes.capacityInfo?.truckTypeVerifiedByWarehouse)
          : Boolean(order?.truckTypeVerifiedByWarehouse),
      );
      setWarehouseTypeConfirmed(hasVerifiedType);
    } catch (e: any) {
      console.error(e);
      setLoadError(e?.message || 'โหลดข้อมูลแผนการโหลดไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [tripId, order]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const rawCargoInputs = useMemo<CargoLineInput[]>(() => {
    if (planData) {
      return (planData.plan || []).map((r, idx) => ({
        uid: `${r.memberKind || 'CONFIRMED'}#${r.memberId}#${r.listNo ?? idx + 1}`,
        memberKind: (r.memberKind as 'DRAFT' | 'CONFIRMED') || 'CONFIRMED',
        memberId: String(r.memberId ?? ''),
        listNo: Number(r.listNo ?? idx + 1),
        lineNum: Number(r.listNo ?? idx + 1),
        goodId: r.goodId,
        goodCode: r.goodCode,
        goodName: r.goodName,
        qtyTon: Number(r.qtyTon || 0),
        qtyBag: Number(r.qtyBag || 0),
        qtyPiece: Number(r.qtyPiece || 0),
        isGiveaway: Boolean(r.isGiveaway),
        isFertilizerGiveaway: (r as any).isFertilizerGiveaway,
        goodGroupId: (r as any).goodGroupId ?? (r as any).GoodGroupID ?? null,
        unitName: (r as any).unitName ?? (r as any).UnitName ?? null,
        giveawayUnit: (r as any).giveawayUnit ?? null,
        loadSequence: r.loadSequence != null ? Number(r.loadSequence) : null,
        split: r.split || null,
        splitSpecified: Boolean(r.splitSpecified),
        salesMasterQty: r.salesMasterQty != null
          ? Number(r.salesMasterQty)
          : (r.splitSpecified ? Number(r.split?.masterQty ?? r.masterQty ?? r.qtyTon ?? 0) : null),
        salesChildQty: r.salesChildQty != null
          ? Number(r.salesChildQty)
          : (r.splitSpecified ? Number(r.split?.childQty ?? r.childQty ?? 0) : null),
        docuNo: r.docuNo || null,
        deliveryNo: r.deliveryNo || null,
        custName: r.custName || null,
        preSling: Boolean(r.preSling),
        refControlTicketNo: r.refControlTicketNo || null,
      }));
    }
    const oLines = order?.lines || [];
    const oIdStr = order?.id != null ? String(order.id) : '';
    return oLines.map((l, idx) => ({
      uid: `CONFIRMED#${oIdStr}#${l.lineNum || l.lineNo || idx + 1}`,
      memberKind: 'CONFIRMED',
      memberId: oIdStr,
      listNo: Number(l.lineNum || l.lineNo || idx + 1),
      lineNum: Number(l.lineNum || l.lineNo || idx + 1),
      goodId: l.goodId,
      goodCode: l.goodCode,
      goodName: l.goodName,
      qtyTon: Number(l.qtyTon || 0),
      qtyBag: Number(l.qtyBag || 0),
      isGiveaway: Boolean(l.isGiveaway),
      isFertilizerGiveaway: l.isFertilizerGiveaway,
      goodGroupId: l.goodGroupId ?? (l as any).GoodGroupID ?? null,
      unitName: l.unitName ?? (l as any).UnitName ?? null,
      giveawayUnit: l.giveawayUnit ?? null,
      loadSequence: l.loadSequence != null ? Number(l.loadSequence) : null,
      masterQty: l.masterQty ?? null,
      childQty: l.childQty ?? null,
      splitSpecified: Boolean((order as any)?.splitSpecified),
      salesMasterQty: l.salesMasterQty != null
        ? Number(l.salesMasterQty)
        : ((order as any)?.splitSpecified ? Number(l.masterQty ?? l.qtyTon ?? 0) : null),
      salesChildQty: l.salesChildQty != null
        ? Number(l.salesChildQty)
        : ((order as any)?.splitSpecified ? Number(l.childQty ?? 0) : null),
      docuNo: order?.wfRef || null,
      custName: order?.custName || null,
      preSling: Boolean(order?.pSling),
      refControlTicketNo: l.refControlTicketNo || null,
    }));
  }, [planData, order]);

  const giveawayLines = useMemo(
    () => rawCargoInputs.filter(l => Boolean(l.isGiveaway) && !isFertilizerGiveaway(l)),
    [rawCargoInputs],
  );

  useEffect(() => {
    if (!truckType) return;
    const { main, trailer } = splitLinesToTruckBeds(rawCargoInputs, truckType);
    setAssigned({ main, trailer });
    setUnassigned([]);
    setSelectedBlock(null);
  }, [rawCargoInputs, truckType]);

  const preSlingActive = useMemo(() => {
    if (planData) {
      return Boolean(planData.trip?.preSlingRequired) || rawCargoInputs.some(l => Boolean(l.preSling));
    }
    return Boolean(order?.pSling);
  }, [planData, rawCargoInputs, order]);

  const weighing = planData?.weighing;
  const hold = planData?.hold;
  const effectiveStatus =
    planData?.trip?.effectiveLoadPlanStatus ||
    planData?.trip?.loadPlanStatus ||
    (order?.status === 'SHIPPED' ? 'COMPLETED' : 'DRAFT');

  const isShipped = weighing?.phase === 'SHIPPED' || effectiveStatus === 'COMPLETED' || order?.status === 'SHIPPED';
  const isHoldPending = Boolean(hold?.held && (hold.pendingCount || 0) > 0);
  const isAwaitingResume = Boolean(hold?.awaitingResume);
  const isViewOnly = readOnly || isShipped || isHoldPending;

  const isLockedStage = Boolean(
    weighing?.locked ||
    ['LOADING', 'PARTIAL', 'SHIPPED'].includes(weighing?.phase || '') ||
    (planData?.members || []).some(m => Boolean(m.deliveryNo || m.isLoaded)) ||
    ['PICKING', 'LOADED', 'SHIPPED'].includes(String(order?.status || '')),
  );

  const confirmedMemberSoids = useMemo(() => {
    if (planData?.members?.length) {
      return planData.members
        .filter(m => m.memberKind === 'CONFIRMED' && (m.soid != null || /^\d+$/.test(String(m.memberId))))
        .map(m => Number(m.soid ?? m.memberId))
        .filter(n => Number.isInteger(n) && n > 0);
    }
    if (order?.id != null && /^\d+$/.test(String(order.id))) return [Number(order.id)];
    return [];
  }, [planData, order]);

  const handleUnassign = (block: VisualBedBlock, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (isViewOnly) return;
    setAssigned(prev => ({
      main: prev.main.filter(l => l.uid !== block.uid),
      trailer: prev.trailer.filter(l => l.uid !== block.uid),
    }));
    setUnassigned(prev => (prev.some(l => l.uid === block.uid) ? prev : [...prev, block]));
  };

  const handleDropToZone = async (zone: 'main' | 'trailer', uid: string, targetIdx?: number) => {
    if (isViewOnly) return;
    const wasInMain = assigned.main.some(b => b.uid === uid);
    const wasInTrailer = assigned.trailer.some(b => b.uid === uid);
    const block =
      unassigned.find(b => b.uid === uid) ||
      assigned.main.find(b => b.uid === uid) ||
      assigned.trailer.find(b => b.uid === uid);
    if (!block) return;

    const changedZone =
      (wasInMain && zone === 'trailer') ||
      (wasInTrailer && zone === 'main') ||
      (!wasInMain && !wasInTrailer && (
        (zone === 'main' && Number(block.salesChildQty || 0) > 0 && Number(block.salesMasterQty || 0) === 0) ||
        (zone === 'trailer' && Number(block.salesMasterQty || 0) > 0 && Number(block.salesChildQty || 0) === 0)
      ));

    if (block.splitSpecified && changedZone) {
      const ok = await appConfirm(
        `⚠️ รายการ "${block.goodName}" ฝ่ายขายระบุพิกัดตัวแม่–ตัวลูกไว้ (แม่ ${formatQty(block.salesMasterQty ?? 0, 2)} ตัน / ลูก ${formatQty(block.salesChildQty ?? 0, 2)} ตัน)\n\nต้องการย้ายข้ามฝั่งหรือไม่?`,
      );
      if (!ok) return;
    }

    setUnassigned(prev => prev.filter(b => b.uid !== uid));
    setAssigned(prev => {
      const next = {
        main: prev.main.filter(b => b.uid !== uid),
        trailer: prev.trailer.filter(b => b.uid !== uid),
      };
      if (targetIdx !== undefined) next[zone].splice(targetIdx, 0, block);
      else next[zone].push(block);
      return next;
    });
    setSelectedBlock(null);
  };

  const openSplitModal = (block: VisualBedBlock, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const currentMain = round3(
      assigned.main.filter(b => b.baseKey === block.baseKey).reduce((sum, b) => sum + b.qtyTon, 0),
    );
    const currentTrailer = round3(
      assigned.trailer.filter(b => b.baseKey === block.baseKey).reduce((sum, b) => sum + b.qtyTon, 0),
    );
    const totalTon = round3(currentMain + currentTrailer) || round3(block.billTotalTon || block.qtyTon);
    setSplitMainInput(currentMain);
    setSplitTrailerInput(currentTrailer);
    setSplitModal({
      baseKey: block.baseKey,
      goodName: block.goodName,
      totalTon,
      splitSpecified: Boolean(block.splitSpecified),
      salesMasterQty: Number(block.salesMasterQty ?? block.billTotalTon ?? 0),
      salesChildQty: Number(block.salesChildQty ?? 0),
    });
  };

  const handleApplySplit = async () => {
    if (!splitModal) return;
    const nextMain = round3(Math.max(0, splitMainInput));
    const nextTrailer = round3(Math.max(0, splitTrailerInput));
    if (Math.abs(nextMain + nextTrailer - splitModal.totalTon) > 0.001) {
      await appAlert(`ผลรวมตัวแม่ + ตัวลูกต้องเท่ากับ ${formatQty(splitModal.totalTon, 3)} ตัน`, 'warning');
      return;
    }
    if (
      splitModal.splitSpecified &&
      (Math.abs(nextMain - splitModal.salesMasterQty) > 0.001 ||
        Math.abs(nextTrailer - splitModal.salesChildQty) > 0.001)
    ) {
      const ok = await appConfirm(
        `⚠️ รายการ "${splitModal.goodName}" ฝ่ายขายระบุไว้ แม่ ${formatQty(splitModal.salesMasterQty, 2)}t / ลูก ${formatQty(splitModal.salesChildQty, 2)}t\n\nต้องการปรับเป็น แม่ ${formatQty(nextMain, 2)}t / ลูก ${formatQty(nextTrailer, 2)}t หรือไม่?`,
      );
      if (!ok) return;
    }
    setAssigned(prev => reSplitLineAcrossBeds(prev.main, prev.trailer, splitModal.baseKey, nextMain, nextTrailer));
    setSplitModal(null);
  };

  const handleConfirm = async () => {
    if (isViewOnly || submitting) return;
    if (unassigned.length > 0) {
      await appAlert('กรุณาจัดวางสินค้าให้ครบทุกรายการ', 'warning');
      return;
    }
    if (!truckType?.Id) {
      await appAlert('กรุณาเลือกชนิดรถขนส่ง', 'warning');
      return;
    }
    if (!warehouseTypeConfirmed) {
      await appAlert(
        'กรุณาตรวจสอบและกดยืนยันชนิดรถขนส่งก่อนบันทึกแผนการโหลดสินค้า',
        'warning',
      );
      return;
    }

    const mainWeight = assigned.main.reduce((acc, curr) => acc + curr.qtyTon, 0);
    const trailerWeight = assigned.trailer.reduce((acc, curr) => acc + curr.qtyTon, 0);
    const isOver =
      mainWeight > (truckType.MaxWeightMain || 15) ||
      trailerWeight > (truckType.MaxWeightTrailer || 0);

    let reason: string | undefined;
    if (isOver) {
      const note = await appPrompt(
        'น้ำหนักรวมเกินขีดจำกัดของรถ คุณต้องการยืนยันแผนการจัดเรียงนี้หรือไม่? กรุณาระบุเหตุผล:',
      );
      if (note === null) return;
      reason = note;
    }

    const aggregated = aggregateBedsToSequences(assigned.main, assigned.trailer);
    const deviations = detectSalesSplitDeviations(rawCargoInputs, aggregated);
    let splitOverrideAcknowledged = false;
    let splitOverrideSummary: string | null = null;
    if (deviations.length > 0) {
      const summaryLines = deviations.map(
        d => `• ${d.goodName}${d.docuNo ? ` (${d.docuNo})` : ''}: ขายระบุ แม่ ${formatQty(d.salesMasterQty, 2)}t / ลูก ${formatQty(d.salesChildQty, 2)}t → คลังจัด แม่ ${formatQty(d.actualMasterQty, 2)}t / ลูก ${formatQty(d.actualChildQty, 2)}t`,
      );
      const ok = await appConfirm(
        `⚠️ มีรายการที่จัดโหลดต่างจากพิกัดตัวแม่–ตัวลูกที่ฝ่ายขายระบุไว้ (${deviations.length} รายการ):\n\n${summaryLines.join('\n')}\n\nต้องการยืนยันและบันทึกการปรับเปลี่ยนนี้หรือไม่?`,
      );
      if (!ok) return;
      splitOverrideAcknowledged = true;
      splitOverrideSummary = summaryLines.join(' | ');
    }

    const seqMapping: Record<number, number> = {};
    for (const item of aggregated) {
      seqMapping[item.lineNum] = item.loadSequence;
    }

    setSubmitting(true);
    try {
      if (tripId != null) {
        await warehouseConfirmLoadPlan(tripId, {
          truckTypeId: truckType.Id,
          sequences: aggregated.map(a => ({
            memberKind: a.memberKind,
            memberId: a.memberId,
            lineNum: a.lineNum,
            loadSequence: a.loadSequence,
            masterQty: a.masterQty,
            childQty: a.childQty,
          })),
          overloadReason: reason,
          resumeFromHold: isAwaitingResume,
          markLoaded,
          ...(splitOverrideAcknowledged ? { splitOverrideAcknowledged: true, splitOverrideSummary } : {}),
        });
        onSaved?.();
        onCancel();
      } else if (onConfirm) {
        await onConfirm(seqMapping, reason, {
          truckTypeId: truckType.Id,
          lines: aggregated,
          resumeFromHold: isAwaitingResume,
          ...(splitOverrideAcknowledged ? { splitOverrideAcknowledged: true, splitOverrideSummary } : {}),
        });
        onSaved?.();
      } else if (order?.id != null) {
        await confirmLoading(order.id, aggregated.map(a => ({ lineNum: a.lineNum, seq: a.loadSequence })), reason, {
          truckTypeId: truckType.Id,
          lines: aggregated.map(a => ({
            lineNum: a.lineNum,
            seq: a.loadSequence,
            loadSequence: a.loadSequence,
            masterQty: a.masterQty,
            childQty: a.childQty,
          })),
          resumeFromHold: isAwaitingResume,
          ...(splitOverrideAcknowledged ? { splitOverrideAcknowledged: true, splitOverrideSummary } : {}),
        });
        onSaved?.();
        onCancel();
      }
    } catch (e: any) {
      await appAlert(e?.message || 'บันทึกแผนการโหลดสินค้าไม่สำเร็จ', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const renderBed = (zone: 'main' | 'trailer', label: string, maxWeight: number) => {
    const blocks = assigned[zone];
    const totalWeight = blocks.reduce((acc, curr) => acc + curr.qtyTon, 0);
    const isOverloaded = maxWeight > 0 ? totalWeight > maxWeight : totalWeight > 0;

    return (
      <div
        data-testid={`truck-bed-${zone}`}
        className={cn(
          'flex flex-col border-[3px] rounded-lg shadow-inner overflow-hidden shrink-0 w-[265px] sm:w-[290px] transition-all',
          isOverloaded ? 'border-red-400 bg-red-50/30' : 'border-slate-700 bg-slate-50',
          draggedUid && !isViewOnly && 'ring-2 ring-blue-400',
        )}
        onDragOver={e => { if (!isViewOnly) e.preventDefault(); }}
        onDrop={e => {
          if (isViewOnly) return;
          e.preventDefault();
          const uid = e.dataTransfer.getData('uid');
          if (uid) void handleDropToZone(zone, uid);
        }}
      >
        <div
          className={cn(
            'text-white text-center text-[10px] sm:text-xs uppercase tracking-wide py-1.5 font-bold flex justify-between px-3',
            isOverloaded ? 'bg-red-600' : 'bg-slate-700',
          )}
        >
          <span>{label}</span>
          <span className="tabular-nums">
            {formatQty(totalWeight, 2)} / {formatQty(maxWeight, 1)}t {isOverloaded && '⚠️'}
          </span>
        </div>
        <div className="flex flex-col gap-2 p-2 min-h-[300px] overflow-y-auto">
          {blocks.length === 0 && (
            <div className="flex-1 flex items-center justify-center text-slate-400 text-xs sm:text-sm border-2 border-dashed border-slate-200 rounded-lg text-center px-3">
              {isViewOnly ? 'ไม่มีสินค้าในส่วนนี้' : 'ลากสินค้ามาวางที่นี่'}
            </div>
          )}
          <AnimatePresence>
            {blocks.map((block, idx) => {
              const color = getColorForProduct(block.goodCode || block.uid);
              return (
                <motion.div
                  layoutId={`line-${block.uid}`}
                  key={block.uid}
                  draggable={!isViewOnly}
                  onDragStartCapture={e => {
                    if (isViewOnly) return;
                    e.dataTransfer.setData('uid', block.uid);
                    setDraggedUid(block.uid);
                  }}
                  onDragEnd={() => setDraggedUid(null)}
                  onDragOver={e => {
                    if (!isViewOnly) {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                  }}
                  onDrop={e => {
                    if (isViewOnly) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const uid = e.dataTransfer.getData('uid');
                    if (uid && uid !== block.uid) void handleDropToZone(zone, uid, idx);
                  }}
                  className={cn(
                    'relative text-xs px-2.5 py-2 rounded shadow-sm flex flex-col gap-1 w-full border',
                    !isViewOnly && 'cursor-grab active:cursor-grabbing',
                    color.bg,
                    color.text,
                    color.border,
                  )}
                >
                  <div className="absolute -left-2 -top-2 bg-slate-800 text-white w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shadow-md">
                    {idx + 1}
                  </div>
                  <div className="flex justify-between items-start w-full pl-2 gap-1">
                    <div className="min-w-0">
                      <div className="font-bold leading-tight line-clamp-2" title={block.goodName}>
                        {block.goodName}
                      </div>
                      {(block.docuNo || block.splitZone !== 'SINGLE' || block.splitSpecified) && (
                        <div className="flex flex-wrap items-center gap-1 mt-1">
                          {block.docuNo && (
                            <span className="text-[10px] font-mono px-1 rounded bg-black/20">
                              {block.docuNo}
                            </span>
                          )}
                          {block.deliveryNo && (
                            <span className="text-[10px] font-mono px-1 rounded bg-white/20">
                              104:{block.deliveryNo}
                            </span>
                          )}
                          {block.isGiveaway && (
                            <span className="text-[10px] px-1.5 rounded bg-emerald-600 text-white font-bold">
                              แถม
                            </span>
                          )}
                          {block.splitZone !== 'SINGLE' && (
                            <span className="text-[10px] px-1 rounded bg-black/25 font-semibold">
                              {block.splitZone === 'MAIN' ? 'ลงตัวแม่' : 'ลงตัวลูก'}
                            </span>
                          )}
                          {block.splitSpecified && (
                            <span
                              data-testid="badge-sales-split-block"
                              className="text-[10px] px-1.5 rounded bg-indigo-950/60 text-white font-semibold"
                            >
                              ขายระบุ: แม่ {formatQty(block.salesMasterQty ?? 0, 2)} / ลูก {formatQty(block.salesChildQty ?? 0, 2)}
                            </span>
                          )}
                        </div>
                      )}
                      {block.custName && (
                        <div className="text-[10px] opacity-90 truncate mt-0.5">{block.custName}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {!isViewOnly && isTrailerTruck && (
                        <button
                          type="button"
                          data-testid={`btn-split-block-${block.baseKey}`}
                          onClick={e => openSplitModal(block, e)}
                          className={cn('px-1.5 py-0.5 rounded text-[10px] font-bold bg-black/20 transition-colors', color.hover)}
                          title="แบ่งน้ำหนักลงตัวแม่ / ตัวลูก"
                        >
                          แบ่งแม่/ลูก
                        </button>
                      )}
                      {!isViewOnly && (
                        <button
                          type="button"
                          onClick={e => handleUnassign(block, e)}
                          className={cn('p-1 rounded-full shrink-0 transition-colors', color.hover)}
                          title="นำออกจากช่อง"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className={cn('flex items-center justify-between text-[10px] font-medium px-2 py-1 rounded-sm mt-0.5', color.mute)}>
                    <span className="flex items-center gap-1 tabular-nums">
                      <Weight size={12} className={color.icon} /> {formatQty(block.qtyTon, 2)}t
                    </span>
                    <span className="flex items-center gap-1 tabular-nums">
                      <Package size={12} className={color.icon} /> {formatNumber(block.qtyBag, 0)} กส.
                    </span>
                  </div>
                </motion.div>
              );
            })}
          </AnimatePresence>
          {selectedBlock && !draggedUid && !isViewOnly && (
            <button
              type="button"
              onClick={() => void handleDropToZone(zone, selectedBlock.uid)}
              className="w-full py-3 border-2 border-dashed border-blue-400 bg-blue-50 hover:bg-blue-100 rounded-lg text-blue-700 font-bold text-sm transition-colors flex items-center justify-center gap-2"
            >
              วาง <b>{selectedBlock.goodName}</b> ที่นี่
            </button>
          )}
        </div>
      </div>
    );
  };

  const plateLabel = planData?.trip?.transRegistration || order?.truckPlate || 'ยังไม่ระบุทะเบียน';
  const tripCodeLabel = planData?.trip?.tripCode || order?.tripCode || order?.wfRef || '';
  const isTrailerTruck = Number(truckType?.MaxWeightTrailer || 0) > 0;
  const showTrailerBed = isTrailerTruck;
  const anySplitSpecified = useMemo(
    () => Boolean(planData?.trip?.anySplitSpecified || (order as any)?.splitSpecified || rawCargoInputs.some(l => l.splitSpecified)),
    [planData, order, rawCargoInputs],
  );
  const mainWeight = assigned.main.reduce((acc, curr) => acc + curr.qtyTon, 0);
  const trailerWeight = assigned.trailer.reduce((acc, curr) => acc + curr.qtyTon, 0);
  const isOver = Boolean(
    truckType &&
    (mainWeight > (truckType.MaxWeightMain || 15) ||
      (showTrailerBed && trailerWeight > (truckType.MaxWeightTrailer || 0))),
  );

  const tableRows = useMemo(() => {
    const combined = [
      ...assigned.main.map((b, i) => ({ ...b, zoneLabel: 'ตัวแม่', seq: i + 1 })),
      ...assigned.trailer.map((b, i) => ({ ...b, zoneLabel: 'ตัวลูก', seq: assigned.main.length + i + 1 })),
    ];
    return combined;
  }, [assigned]);

  const modalContent = (
    <div
      data-testid="truck-loader-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        className="w-[98vw] max-w-[1260px] h-[92vh] bg-white rounded-2xl shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="p-3 sm:p-4 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base sm:text-xl font-black text-slate-800 flex items-center gap-2 flex-wrap">
              <Truck className="text-blue-600 shrink-0" />
              <span>แผนผังการจัดวาง & ยืนยันการโหลดสินค้า</span>
              {tripCodeLabel && (
                <span className="text-xs font-mono px-2 py-0.5 rounded-full bg-blue-50 text-[#0C447C] border border-blue-200">
                  {tripCodeLabel} · {plateLabel}
                </span>
              )}
            </h2>
            <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-2">
              <span>จัดเรียงจากหัวไปท้าย (บนลงล่าง) และแยกน้ำหนักตัวแม่–ตัวลูก</span>
              <span className="font-semibold text-[#0C447C]">
                · สถานะแผน: {LOAD_STATUS_LABEL[effectiveStatus] || effectiveStatus}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {/* View switcher */}
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setViewMode('diagram')}
                className={cn(
                  'px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors',
                  viewMode === 'diagram' ? 'bg-white text-[#0C447C] shadow-xs' : 'text-slate-600',
                )}
              >
                <LayoutGrid size={13} /> แผนผังรถ
              </button>
              <button
                type="button"
                onClick={() => setViewMode('table')}
                className={cn(
                  'px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors',
                  viewMode === 'table' ? 'bg-white text-[#0C447C] shadow-xs' : 'text-slate-600',
                )}
              >
                <TableIcon size={13} /> ตารางรายการ
              </button>
            </div>

            {canSubmitHold && !isShipped && !isHoldPending && isLockedStage && confirmedMemberSoids.length > 0 && (
              <button
                type="button"
                data-testid="btn-emergency-hold-loading"
                onClick={() => setShowEmergencyModal(true)}
                className="px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1 shadow-xs"
              >
                <ShieldAlert size={13} /> เหตุฉุกเฉิน: ขอแก้ไข/ยกเลิก (HOLD)
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowStackingGuide(true)}
              className="p-2 hover:bg-blue-50 rounded-full text-blue-500 hover:text-blue-700 transition-colors"
              title="วิธีการเรียงกระสอบ"
            >
              <Info size={18} />
            </button>
            <button
              type="button"
              onClick={onCancel}
              className="p-2 hover:bg-slate-100 rounded-full text-slate-400 hover:text-slate-600"
              aria-label="ปิดหน้าต่าง"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Status Strips: Pre-Sling + TruckScale WGHD + Lock + HOLD */}
        <div className="px-3 sm:px-4 py-2 bg-slate-50 border-b border-slate-200 space-y-1.5 shrink-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {preSlingActive ? (
              <span
                data-testid="badge-presling-status"
                className="inline-flex items-center gap-1 rounded-md border border-orange-300 bg-orange-100 px-2.5 py-1 font-bold text-orange-900"
              >
                ✓ ใช้ Pre-Sling (เตรียมสลิง/วางกระสอบสำหรับยกสลิง)
              </span>
            ) : (
              <span
                data-testid="badge-presling-status"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-600"
              >
                ✕ ไม่ใช้ Pre-Sling
              </span>
            )}

            {weighing && (
              <span
                data-testid="badge-wghd-phase"
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 font-bold',
                  WGHD_PHASE_CLS[weighing.phase] || WGHD_PHASE_CLS.PLANNED,
                )}
              >
                <Scale size={12} /> TruckScale (WGHD): {weighing.label}
                {weighing.records.length > 0 && (
                  <span className="ml-1 font-mono font-normal">
                    ({weighing.records.map(w => `เข้า ${formatNumber(w.weightIn || 0, 0)} / ออก ${formatNumber(w.weightOut || 0, 0)} กก.`).join(', ')})
                  </span>
                )}
              </span>
            )}

            {isLockedStage && !isHoldPending && (
              <span className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 font-semibold text-amber-900">
                <Lock size={12} /> ล็อกห้ามแก้ไข/ยกเลิกทริปโดยตรงระหว่างโหลด (หากเกิดเหตุฉุกเฉินให้กด HOLD ขออนุมัติ)
              </span>
            )}
          </div>

          {anySplitSpecified && (
            <div
              data-testid="banner-sales-split-specified"
              className="rounded-xl border border-indigo-300 bg-indigo-50 px-3 py-2 text-xs text-indigo-950 font-semibold flex items-center gap-2"
            >
              <Info size={15} className="text-indigo-600 shrink-0" />
              <span>ฝ่ายขายระบุพิกัดตัวแม่–ตัวลูกไว้ — ยึดตามที่ระบุเป็นหลัก (ปรับได้แต่ระบบจะแจ้งเตือน)</span>
            </div>
          )}

          {isHoldPending && (
            <div
              data-testid="banner-loading-hold-pending"
              className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-900 flex flex-wrap items-start gap-2"
            >
              <PauseOctagon size={16} className="text-red-600 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="font-bold">
                  หยุดโหลดสินค้าชั่วคราว (HOLD) — บันทึกเหตุการณ์ผิดกฎแล้ว รอผู้มีอำนาจพิจารณา ({hold?.pendingCount} คำขอ)
                </div>
                {(hold?.requests || []).map(r => (
                  <div key={r.id} className="mt-0.5 text-[11px]">
                    • {r.requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'}: {r.reasonText || r.reasonCode}
                    {r.reasonDetail ? ` — ${r.reasonDetail}` : ''} {r.requestedByName ? `(โดย ${r.requestedByName})` : ''}
                  </div>
                ))}
              </div>
              <span className="text-[11px] font-semibold text-red-700 shrink-0">
                ดูแผนผังได้ตามปกติ จนกว่าจะอนุมัติ/ปิดคำขอแล้วแจ้งดำเนินการต่อ
              </span>
            </div>
          )}

          {isAwaitingResume && (
            <div
              data-testid="banner-loading-hold-resume"
              className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">
                    คำขอ HOLD ได้รับการพิจารณาแล้ว — กรุณาตรวจสอบแผนการจัดวางสินค้าอีกครั้ง แล้วกด "แจ้งดำเนินการต่อ & ยืนยันแผนการโหลด"
                  </div>
                  {(hold?.requests || []).slice(0, 1).map(r => (
                    <div key={r.id} className="mt-0.5 text-[11px] text-amber-900">
                      คำขอล่าสุด ({r.status}): {r.reasonText || r.reasonCode}
                      {r.reasonDetail ? ` — ${r.reasonDetail}` : ''}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Main Content */}
        {loading ? (
          <div className="flex-1 flex items-center justify-center text-slate-400 text-sm">
            กำลังโหลดแผนการจัดวางบนรถและสถานะ TruckScale...
          </div>
        ) : loadError ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-red-600 text-sm gap-3">
            <div>{loadError}</div>
            <Button variant="outline" onClick={() => void loadAll()}>ลองใหม่</Button>
          </div>
        ) : viewMode === 'table' ? (
          <div className="flex-1 overflow-auto p-4 bg-white">
            <table className="w-full text-xs border border-slate-200 rounded-lg overflow-hidden">
              <thead className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-2 px-3 text-center w-16">ลำดับ</th>
                  <th className="py-2 px-3 text-left">โซนรถ</th>
                  <th className="py-2 px-3 text-left">เอกสาร</th>
                  <th className="py-2 px-3 text-left">ลูกค้า</th>
                  <th className="py-2 px-3 text-left">สินค้า</th>
                  <th className="py-2 px-3 text-right">ตัน</th>
                  <th className="py-2 px-3 text-right">กระสอบ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tableRows.map(r => (
                  <tr key={r.uid} className="hover:bg-slate-50">
                    <td className="py-2 px-3 text-center font-mono font-bold">{r.seq}</td>
                    <td className="py-2 px-3">
                      <span className={cn(
                        'px-2 py-0.5 rounded font-semibold text-[11px]',
                        r.zoneLabel === 'ตัวลูก' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800',
                      )}>
                        {r.zoneLabel}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono">{r.docuNo || '—'}{r.deliveryNo ? ` (104:${r.deliveryNo})` : ''}</td>
                    <td className="py-2 px-3 text-slate-600">{r.custName || '—'}</td>
                    <td className="py-2 px-3 font-semibold text-slate-800">{r.goodName}</td>
                    <td className="py-2 px-3 text-right font-mono font-bold tabular-nums">{formatQty(r.qtyTon, 2)}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatNumber(r.qtyBag, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex-1 flex flex-col lg:flex-row overflow-hidden min-h-0">
            {/* Left Unassigned Pool */}
            {!isViewOnly && unassigned.length > 0 && (
              <div
                className="w-full lg:w-72 lg:h-full h-[35%] lg:border-r border-b lg:border-b-0 border-slate-200 bg-white flex flex-col shrink-0"
                onDragOver={e => e.preventDefault()}
                onDrop={e => {
                  e.preventDefault();
                  const uid = e.dataTransfer.getData('uid');
                  const block = assigned.main.find(b => b.uid === uid) || assigned.trailer.find(b => b.uid === uid);
                  if (block) handleUnassign(block);
                }}
              >
                <div className="p-3 border-b border-slate-200 bg-white flex justify-between items-center">
                  <h3 className="font-semibold text-sm text-slate-800 flex items-center gap-1.5">
                    <Package size={16} /> สินค้าที่รอจัดวาง ({unassigned.length})
                  </h3>
                </div>
                <div className="flex-1 overflow-y-auto p-3 grid grid-cols-2 lg:grid-cols-1 gap-2 content-start bg-slate-50/50">
                  {unassigned.map(b => {
                    const color = getColorForProduct(b.goodCode || b.uid);
                    const isSelected = selectedBlock?.uid === b.uid;
                    return (
                      <motion.div
                        layoutId={`line-${b.uid}`}
                        key={b.uid}
                        draggable
                        onDragStartCapture={e => {
                          e.dataTransfer.setData('uid', b.uid);
                          setDraggedUid(b.uid);
                          setSelectedBlock(b);
                        }}
                        onDragEnd={() => setDraggedUid(null)}
                        onClick={() => setSelectedBlock(isSelected ? null : b)}
                        className={cn(
                          'px-3 py-2 rounded-lg border-2 cursor-grab active:cursor-grabbing transition-all flex flex-col justify-between shadow-sm',
                          isSelected ? cn('ring-2 ring-blue-500/30', color.border, color.bg, color.text) : 'border-slate-200 bg-white hover:border-slate-300',
                        )}
                      >
                        <div className={cn('font-bold text-xs leading-tight line-clamp-2', isSelected ? color.text : 'text-slate-800')}>
                          {b.goodName}
                        </div>
                        <div className="flex items-center justify-between mt-1.5 text-[10px] font-bold tabular-nums">
                          <span>{formatQty(b.qtyTon, 2)}t</span>
                          <span>{formatNumber(b.qtyBag, 0)} กส.</span>
                        </div>
                      </motion.div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Visual Truck Bed Workspace */}
            <div className="flex-1 bg-slate-200/50 flex flex-col items-center justify-start p-3 sm:p-5 overflow-hidden min-h-0">
              {/* Truck Type Confirmation */}
              <div className="w-full flex flex-col items-center gap-2 mb-3 shrink-0">
                <div className="flex flex-wrap items-center justify-center gap-2 w-full">
                  <select
                    data-testid="visual-loader-truck-type"
                    disabled={isViewOnly}
                    value={truckType?.Id || ''}
                    onChange={async e => {
                      const t = truckTypesList.find(x => String(x.Id) === e.target.value);
                      if (!t) return;
                      const nextIsTrailer = Number(t.MaxWeightTrailer || 0) > 0;
                      const hasSalesChildSplit = rawCargoInputs.some(
                        l => Boolean(l.splitSpecified) && Number(l.split?.childQty ?? l.childQty ?? 0) > 0,
                      ) || assigned.trailer.some(b => Boolean(b.splitSpecified) && b.qtyTon > 0);
                      if (!nextIsTrailer && hasSalesChildSplit) {
                        const ok = await appConfirm(
                          '⚠️ รถที่เลือกเป็นรถตอนเดียว (ไม่มีตัวลูก) แต่ฝ่ายขายระบุน้ำหนักลงตัวลูกไว้\n\nต้องการรวมสินค้าทั้งหมดลงตัวแม่/รถคันเดียวหรือไม่?',
                        );
                        if (!ok) return;
                      }
                      setTruckType(t);
                      setWarehouseTypeConfirmed(true);
                    }}
                    className="w-full max-w-sm px-3 py-2 rounded-lg border border-slate-300 bg-white shadow-sm text-xs sm:text-sm font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100"
                  >
                    {truckTypesList.map(t => (
                      <option key={t.Id} value={t.Id}>
                        {t.Name} (แม่ {t.MaxWeightMain || 0}t{t.MaxWeightTrailer ? ` + ลูก ${t.MaxWeightTrailer}t` : ''})
                      </option>
                    ))}
                  </select>
                  {!warehouseTypeConfirmed && !isViewOnly ? (
                    <button
                      type="button"
                      data-testid="btn-confirm-warehouse-truck-type"
                      onClick={() => setWarehouseTypeConfirmed(true)}
                      className="px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm transition-colors"
                    >
                      ✓ ยืนยันชนิดรถนี้ (คลังสินค้า)
                    </button>
                  ) : (
                    <span className="px-2.5 py-1.5 rounded-lg bg-emerald-100 text-emerald-800 text-xs font-bold border border-emerald-200">
                      ✓ {warehouseTypeConfirmed ? 'ยืนยันชนิดรถแล้ว' : 'ชนิดรถ'}: {truckType?.Name || '—'}
                    </span>
                  )}
                </div>
                {!warehouseTypeConfirmed && !isViewOnly && (
                  <div className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1 text-center">
                    ⚠️ กรุณาตรวจสอบและเลือก/กด <strong>"ยืนยันชนิดรถนี้ (คลังสินค้า)"</strong> ให้ตรงกับรถจริงหน้างาน
                  </div>
                )}
              </div>

              {/* Truck Cab + Main Bed + Hitch + Trailer Bed */}
              <div className="w-full flex-1 flex flex-col items-center justify-start pt-1 overflow-auto pb-4">
                {!truckType ? (
                  <div className="text-slate-400 text-sm py-10">ไม่พบข้อมูลชนิดรถ</div>
                ) : (
                  <div className="flex flex-col sm:flex-row items-stretch justify-center gap-6">
                    <div className="flex flex-col items-center">
                      <div className="w-[90px] h-16 bg-gradient-to-t from-blue-600 to-blue-800 rounded-t-3xl rounded-b-md shadow-lg border-4 border-slate-800 mb-2 shrink-0 z-10 relative overflow-hidden flex items-start justify-center">
                        <div className="w-16 h-6 bg-slate-900 rounded-t-xl absolute top-2 opacity-60" />
                      </div>
                      {renderBed('main', truckType.Id === 'container' ? 'Container' : 'ตัวแม่ (Main)', truckType.MaxWeightMain || 15)}
                    </div>

                    {showTrailerBed && (
                      <div className="flex flex-col items-center relative mt-10 sm:mt-0">
                        <div className="hidden sm:block absolute -left-6 top-28 w-6 h-3 bg-slate-800 z-0 border-y border-slate-600" />
                        <div className="sm:hidden absolute -top-8 left-1/2 -ml-1.5 h-8 w-3 bg-slate-800 z-0 border-x border-slate-600" />
                        <div className="w-[90px] h-9 bg-slate-600 rounded-md shadow-lg border-4 border-slate-800 mb-2 shrink-0 z-10 relative flex items-center justify-center text-[10px] text-white font-bold">
                          HITCH
                        </div>
                        {renderBed('trailer', 'ตัวลูก (Trailer)', truckType.MaxWeightTrailer || 15)}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Giveaway strip */}
              {giveawayLines.length > 0 && (
                <div className="w-full rounded-lg border border-pink-200 bg-pink-50 px-3 py-1.5 text-xs text-pink-900 flex flex-wrap items-center gap-2 shrink-0">
                  <span className="font-bold inline-flex items-center gap-1">
                    <Gift size={13} /> ของแถมที่ต้องจัดเตรียม ({giveawayLines.length} รายการ):
                  </span>
                  {giveawayLines.map((g, i) => (
                    <span key={g.uid || i} className="rounded bg-white border border-pink-200 px-2 py-0.5 text-[11px] font-medium">
                      {g.goodName} × {formatGiveawayQty(g)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="p-3 sm:p-4 border-t border-slate-200 bg-white flex flex-col sm:flex-row items-center justify-between shrink-0 gap-3">
          <div className="text-xs sm:text-sm font-medium text-slate-600">
            {isHoldPending ? (
              <span className="text-red-700 font-bold flex items-center gap-1.5">
                <PauseOctagon size={15} /> รถถูกพักการโหลด (HOLD) — ปุ่มยืนยันถูกระงับจนกว่าคำขอจะได้รับการพิจารณา
              </span>
            ) : unassigned.length > 0 ? (
              <span className="text-amber-600 flex items-center gap-1">
                <Package size={16} /> เหลืออีก {unassigned.length} รายการที่ต้องจัดวาง
              </span>
            ) : isOver ? (
              <span className="text-red-600 flex items-center gap-1 font-bold">
                ⚠️ น้ำหนักเกินพิกัดของรถที่กำหนด (ตัวแม่ {formatQty(mainWeight, 2)}t{showTrailerBed ? ` / ตัวลูก ${formatQty(trailerWeight, 2)}t` : ''})
              </span>
            ) : (
              <span className="text-emerald-700 flex items-center gap-1 font-semibold">
                <CheckCircle2 size={16} /> จัดวางครบถ้วน — ตัวแม่ {formatQty(mainWeight, 2)} ตัน{showTrailerBed ? ` · ตัวลูก ${formatQty(trailerWeight, 2)} ตัน` : ''}
              </span>
            )}
          </div>
          <div className="flex gap-2 sm:gap-3 w-full sm:w-auto">
            <Button variant="outline" onClick={onCancel} className="flex-1 sm:w-28 py-2">
              {isViewOnly ? 'ปิด' : 'ยกเลิก'}
            </Button>
            {!isViewOnly && (
              <Button
                data-testid="btn-confirm-visual-loading"
                onClick={() => void handleConfirm()}
                disabled={submitting || unassigned.length > 0}
                className={cn(
                  'flex-1 sm:min-w-[210px] gap-2 py-2 text-white',
                  isAwaitingResume ? 'bg-amber-600 hover:bg-amber-700' : 'bg-emerald-600 hover:bg-emerald-700',
                  (submitting || unassigned.length > 0) && 'opacity-50',
                )}
              >
                {submitting
                  ? 'กำลังบันทึก...'
                  : isAwaitingResume
                    ? 'แจ้งดำเนินการต่อ & ยืนยันแผนการโหลด'
                    : markLoaded
                      ? 'ยืนยันแผน & โหลดสินค้าเสร็จสิ้น'
                      : 'ยืนยันแผนการโหลด'}
                <ArrowRight size={16} className="hidden sm:block" />
              </Button>
            )}
          </div>
        </div>
      </motion.div>

      {showStackingGuide && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
          onClick={() => setShowStackingGuide(false)}
        >
          <div className="bg-white rounded-2xl max-w-2xl w-full shadow-2xl p-6" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold">คู่มือการเรียงกระสอบ</h3>
              <button type="button" onClick={() => setShowStackingGuide(false)}><X /></button>
            </div>
            <img src={STACKING_GUIDE_IMG} alt="คู่มือการเรียงกระสอบ" className="w-full rounded-lg border" />
          </div>
        </div>
      )}

      {showEmergencyModal && confirmedMemberSoids.length > 0 && (
        <EditRequestModal
          isOpen={showEmergencyModal}
          soid={confirmedMemberSoids[0]}
          extraSoids={confirmedMemberSoids.slice(1)}
          wfRef={tripCodeLabel || String(confirmedMemberSoids[0])}
          onClose={() => setShowEmergencyModal(false)}
          onSubmitted={async (res) => {
            setShowEmergencyModal(false);
            await appAlert(res.message || 'บันทึกคำขอ HOLD และเหตุการณ์ผิดกฎเรียบร้อยแล้ว', res.holdTruck ? 'warning' : 'info');
            await loadAll();
            onSaved?.();
          }}
        />
      )}

      {splitModal && (
        <div
          data-testid="visual-loader-split-modal"
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setSplitModal(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-800">แบ่งน้ำหนักตัวแม่ / ตัวลูก</h3>
                <div className="text-xs text-slate-500 mt-0.5">
                  {splitModal.goodName} · ยอดในบิล {formatQty(splitModal.totalTon, 3)} ตัน
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSplitModal(null)}
                className="text-slate-400 hover:text-slate-600 p-1 rounded-lg"
              >
                <X size={16} />
              </button>
            </div>
            <div className="p-4 space-y-3">
              {splitModal.splitSpecified && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900 font-semibold">
                  ฝ่ายขายระบุไว้: ตัวแม่ {formatQty(splitModal.salesMasterQty, 2)} ตัน · ตัวลูก {formatQty(splitModal.salesChildQty, 2)} ตัน
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-blue-700 mb-1">ตัวแม่ (ตัน)</label>
                  <ThaiNumberInput
                    decimals="auto"
                    maxDecimals={3}
                    min={0}
                    max={splitModal.totalTon}
                    value={splitMainInput}
                    onValueChange={val => {
                      const nextMain = round3(Math.min(splitModal.totalTon, Math.max(0, Number(val ?? 0))));
                      setSplitMainInput(nextMain);
                      setSplitTrailerInput(round3(Math.max(0, splitModal.totalTon - nextMain)));
                    }}
                    onChange={() => {}}
                    className="w-full h-9 px-2.5 rounded-lg border border-blue-200 bg-blue-50/40 text-sm font-mono font-bold text-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-purple-700 mb-1">ตัวลูก (ตัน)</label>
                  <ThaiNumberInput
                    decimals="auto"
                    maxDecimals={3}
                    min={0}
                    max={splitModal.totalTon}
                    value={splitTrailerInput}
                    onValueChange={val => {
                      const nextTrailer = round3(Math.min(splitModal.totalTon, Math.max(0, Number(val ?? 0))));
                      setSplitTrailerInput(nextTrailer);
                      setSplitMainInput(round3(Math.max(0, splitModal.totalTon - nextTrailer)));
                    }}
                    onChange={() => {}}
                    className="w-full h-9 px-2.5 rounded-lg border border-purple-200 bg-purple-50/40 text-sm font-mono font-bold text-purple-900 focus:outline-none focus:ring-2 focus:ring-purple-500"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const otherMain = assigned.main
                      .filter(b => b.baseKey !== splitModal.baseKey)
                      .reduce((sum, b) => sum + b.qtyTon, 0);
                    const capMain = Number(truckType?.MaxWeightMain || 15);
                    const remainingMain = Math.max(0, round3(capMain - otherMain));
                    const nextMain = round3(Math.min(splitModal.totalTon, remainingMain));
                    setSplitMainInput(nextMain);
                    setSplitTrailerInput(round3(Math.max(0, splitModal.totalTon - nextMain)));
                  }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-700"
                >
                  เติมตัวแม่ที่เหลือ
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSplitMainInput(splitModal.totalTon);
                    setSplitTrailerInput(0);
                  }}
                  className="px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[11px] font-semibold text-blue-700"
                >
                  ลงตัวแม่ทั้งหมด
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSplitMainInput(0);
                    setSplitTrailerInput(splitModal.totalTon);
                  }}
                  className="px-2.5 py-1 rounded-lg border border-purple-200 bg-purple-50 hover:bg-purple-100 text-[11px] font-semibold text-purple-700"
                >
                  ลงตัวลูกทั้งหมด
                </button>
              </div>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 bg-slate-50 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setSplitModal(null)}>
                ยกเลิก
              </Button>
              <Button
                data-testid="btn-apply-split-modal"
                onClick={() => void handleApplySplit()}
                className="bg-[#0C447C] hover:bg-[#0a3663] text-white"
              >
                ยืนยันแบ่งน้ำหนัก
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return modalContent;
};
