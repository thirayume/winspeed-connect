import { useCan } from '../../utils/capabilities';
import { DocumentDate } from '../common/DocumentDate';
import { RecordTracePopover, SaleOwnerBadge } from '../common/RecordTracePopover';
import { deriveSaleOwners, isCreatedOnBehalf } from '../../utils/recordTrace';
import { useState, useEffect, useRef } from 'react';
import { X, Truck, Package, Clock, FileText, CheckCircle2, ShieldAlert, Printer, Edit, AlertTriangle, Plus, Send, Users, Check, Undo2, ArrowUp, ArrowDown, GripVertical, Scale, RefreshCw } from 'lucide-react';
import type { SaleOwnerSummary, SalesOrder, EMGood, TruckType } from '../../types';
import { useErpStore } from '../../store/erp-store';
import { useTripStore } from '../../store/trip-store';
import { useAppStore } from '../../store/app-store';
import {
  cancelSO, confirmSO, moveToPicking, createQuotationFromSoTrip,
  confirmTrip, submitTripPlan, createTrip, updateTrip, setTripPickupDate, fetchTrip, fetchTruckPlates, fetchTruckTypes, upsertTruckPlateProfile, updateLoadPlan, acknowledgeLoadPlan,
  fetchLoadingPlan, fetchSystemSettings, fetchGoods,
  requestTripMultiCustApproval, cancelTripMultiCustApproval, approveTripApproval, rejectTripApproval,
  type MultiCustTripApprovalSummary,
} from '../../services/api';
import { isMaePuiGood, parseMaePuiMaxValidDays } from '../../utils/quotation-policy';
import { useAuthStore } from '../../store/auth-store';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appAlert, appConfirm } from '../ui/AppAlert';
import { EditRequestModal } from './EditRequestModal';
import { SOCancelDeleteModal } from '../common/SOCancelDeleteModal';
import { TripSetupModal, type TripSetupData } from './TripSetupModal';
import { PaperDocModal } from '../papertrail/PaperDocModal';
import { SOBookingDocModal } from './SOBookingDocModal';
import { FmWh018WeighSlipModal } from '../reports/FmWh018WeighSlipModal';
import { displayStatus, SO_STATUS_META, soStatusLabel } from '../../constants/soStatus';
import { isControlTicketPlate, isPromoControlTicketPlate, isRealTruckPlate } from '../../utils/plate';
import { DocStageChip } from './DocStageChip';
import { QuickShipModal } from './QuickShipModal';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
import { getCustomerGroupKey } from '../../utils/customer-identity';
import { giveawayPieces, isFertilizerGiveaway, isPhysicalCargoLine, linePhysicalTons, formatGiveawayQty, giveawayUnitLabel } from '../../utils/giveaway';
import { isDirectEditable103 } from '../../utils/doc103';
import { shouldShowTripWeighSlipButton, isDriftedDraftOrder } from '../../utils/tripWeighSlipGuard';
import { formatRebateConfirmError } from '../../utils/rebateBookingErrors';
import { filterTruckPlates } from '../../utils/truck-picker';
import { LoadSequencer, type SequencedLine } from './LoadSequencer';
import { VisualTruckLoader } from '../store/VisualTruckLoader';

export function TripSummaryModal({
  isOpen,
  onClose,
  trip,
  onUpdate,
  onEditBill,
  onAddBill
}: {
  isOpen: boolean;
  onClose: () => void;
  trip: {
    tripId?: number;
    tripCode?: string;
    dateDisplay: string;
    cust: string;
    custCount?: number;
    truck: string;
    orders: SalesOrder[];
    totalAmt: number;
    totalTon: number;
    saleOwners?: SaleOwnerSummary[];
    createdBy?: number | null;
    createdByName?: string | null;
    createdByActorName?: string | null;
    createdAt?: string | null;
    updatedBy?: number | null;
    updatedByName?: string | null;
    updatedByActorName?: string | null;
    updatedAt?: string | null;
  } | null;
  onUpdate?: () => void;
  onEditBill?: (soId: string | number) => void;
  onAddBill?: () => void;
}) {
  const unlockRequests = useErpStore(s => s.unlockRequests);
  const navigate = useAppStore(s => s.navigate);
  const can = useCan();
  const currentUser = useAuthStore(s => s.user);
  const isWarehouseOrElevated = currentUser && ['WAREHOUSE', 'ADMIN', 'MANAGER', 'C_LEVEL'].includes(currentUser.role);

  const [busy, setBusy] = useState(false);
  const [requestModalConfig, setRequestModalConfig] = useState<{ isOpen: boolean; type: 'EDIT' | 'CANCEL' }>({ isOpen: false, type: 'EDIT' });
  const [quoteDays, setQuoteDays] = useState<number>(15);
  const [maePuiMaxDays, setMaePuiMaxDays] = useState<number>(3);
  const [minCustThreshold, setMinCustThreshold] = useState<number>(2);
  const [multiCustApproval, setMultiCustApproval] = useState<MultiCustTripApprovalSummary | null>(null);
  const [showMultiCustForm, setShowMultiCustForm] = useState(false);
  const [multiCustReason, setMultiCustReason] = useState('');
  const [multiCustApproveMode, setMultiCustApproveMode] = useState<null | 'approve' | 'reject'>(null);
  const [multiCustDecisionNote, setMultiCustDecisionNote] = useState('');
  const [goodsList, setGoodsList] = useState<EMGood[]>([]);
  const [selectedSoIds, setSelectedSoIds] = useState<Set<string | number>>(new Set());
  const [tripPickupDueDate, setTripPickupDueDate] = useState<string>('');
  const [tripRevision, setTripRevision] = useState<number>(1);
  const [tripLoaded, setTripLoaded] = useState(false);
  const [serverPlate, setServerPlate] = useState('');
  const [serverTripStatus, setServerTripStatus] = useState('');
  const [tripRemark, setTripRemark] = useState('');
  const [tripPreSling, setTripPreSling] = useState(false);
  const [loadPlanStatus, setLoadPlanStatus] = useState<string>('DRAFT');
  const [loadPlanRevision, setLoadPlanRevision] = useState<number>(1);
  const [warehouseAckAt, setWarehouseAckAt] = useState<string | null>(null);
  const [loadPlanLines, setLoadPlanLines] = useState<any[]>([]);
  const [capacityInfo, setCapacityInfo] = useState<any>(null);
  const [truckTypesList, setTruckTypesList] = useState<TruckType[]>([]);
  const [warehouseTruckTypeId, setWarehouseTruckTypeId] = useState<string>('');
  const [serverCustCodeByOrderId, setServerCustCodeByOrderId] = useState<Record<string, string>>({});
  const [serverTripTrace, setServerTripTrace] = useState<{
    saleOwners?: SaleOwnerSummary[];
    createdBy?: number | null;
    createdByName?: string | null;
    createdByActorName?: string | null;
    createdAt?: string | null;
    updatedBy?: number | null;
    updatedByName?: string | null;
    updatedByActorName?: string | null;
    updatedAt?: string | null;
  } | null>(null);
  const [serverOrderTraceById, setServerOrderTraceById] = useState<Record<string, Partial<SalesOrder>>>({});
  const [weighSlipCount, setWeighSlipCount] = useState<number>(0);
  const [reloadingTrip, setReloadingTrip] = useState<boolean>(false);
  const [isLoadInOrderMode, setIsLoadInOrderMode] = useState<boolean>(false);
  const [loadSequenceDirty, setLoadSequenceDirty] = useState<boolean>(false);
  const [draggedPlanIdx, setDraggedPlanIdx] = useState<number | null>(null);
  const [visualLoaderConfig, setVisualLoaderConfig] = useState<{ markLoaded?: boolean } | null>(null);
  const idempotencyKeyRef = useRef<string>('');

  const loadTripPlan = (tripId: number) => {
    fetchLoadingPlan(tripId).then(planRes => {
      if (planRes.trip) {
        setLoadPlanStatus(planRes.trip.loadPlanStatus || 'DRAFT');
        setLoadPlanRevision(Number(planRes.trip.loadPlanRevision || 1));
        setWarehouseAckAt(planRes.trip.warehouseAckAt || null);
      }
      if (planRes.capacityInfo) {
        setCapacityInfo(planRes.capacityInfo);
        if (planRes.capacityInfo.truckTypeId) {
          setWarehouseTruckTypeId(String(planRes.capacityInfo.truckTypeId));
        }
      }
      if (planRes.plan) {
        setLoadPlanLines(planRes.plan);
        setLoadSequenceDirty(false);
        if (planRes.plan.some((r: any) => r.loadSequence != null && Number(r.loadSequence) > 0)) {
          setIsLoadInOrderMode(true);
        }
      }
    }).catch(err => {
      console.warn('fetchLoadingPlan failed', err);
    });
  };

  useEffect(() => {
    let disposed = false;
    setTripLoaded(false);
    setMultiCustApproval(null);
    setServerTripStatus('');
    setServerCustCodeByOrderId({});
    setServerTripTrace(null);
    setServerOrderTraceById({});
    setWeighSlipCount(0);
    setShowMultiCustForm(false);
    setMultiCustApproveMode(null);
    setLoadSequenceDirty(false);
    if (trip?.orders) {
      const storeLoadInOrder = Boolean(useTripStore.getState().activeTrip?.loadInOrder);
      const orderHasSeq = trip.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence != null && Number(l.loadSequence) > 0));
      setIsLoadInOrderMode(storeLoadInOrder || orderHasSeq);
      fetchSystemSettings()
        .then(res => {
          if (disposed) return;
          setMaePuiMaxDays(parseMaePuiMaxValidDays(res.raw, res.settings));
          const rawMin = res.raw?.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS ?? res.settings?.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS;
          const parsedMin = parseInt(String(rawMin ?? '2'), 10);
          if (Number.isInteger(parsedMin) && parsedMin >= 2) setMinCustThreshold(parsedMin);
        })
        .catch(() => {});
      fetchGoods({ forSale: true })
        .then(res => { if (!disposed) setGoodsList(Array.isArray(res) ? res : []); })
        .catch(() => {});
      fetchTruckTypes()
        .then(types => { if (!disposed) setTruckTypesList((types || []).filter(t => t.IsActive !== false)); })
        .catch(() => {});
      const draftIds = trip.orders
        .filter(o => o.status === 'DRAFT' && o.id && String(o.id) !== 'undefined')
        .map(o => o.id!);
      setSelectedSoIds(new Set(draftIds));

      const initialDue = (trip as any)?.pickupDueDate ? String((trip as any).pickupDueDate).split('T')[0] : '';
      setTripPickupDueDate(initialDue);

      const tripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
      if (tripId && Number(tripId) > 0) {
        if (!idempotencyKeyRef.current.startsWith(`trip-confirm-${tripId}-`)) {
          idempotencyKeyRef.current = `trip-confirm-${tripId}-${Date.now()}`;
        }
        fetchTrip(tripId).then(res => {
          if (disposed) return;
          setTripRemark(res.tripRemark ?? '');
          setTripPreSling(!!res.preSlingRequired);
          setServerPlate(res.transRegistration || '');
          setServerTripStatus(String(res.status || ''));
          setTripRevision(Number(res.documentRevision));
          setTripPickupDueDate(res.pickupDueDate ? res.pickupDueDate.split('T')[0] : '');
          setMultiCustApproval(res.multiCustApproval || null);
          setWeighSlipCount(Number(res.weighSlipCount || 0));
          const nextCodeMap: Record<string, string> = {};
          const nextOrderTraceMap: Record<string, Partial<SalesOrder>> = {};
          const driftedIds = new Set<string>();
          for (const ord of (res.orders || [])) {
            if (ord?.id != null) {
              if (ord.custCode) nextCodeMap[String(ord.id)] = String(ord.custCode);
              const mergedHint: Partial<SalesOrder> = {
                salesUserId: ord.salesUserId ?? null,
                salesName: ord.salesName ?? null,
                salesEmpCode: ord.salesEmpCode ?? null,
                enteredByUserId: ord.enteredByUserId ?? null,
                createdByUserId: ord.createdByUserId ?? ord.enteredByUserId ?? null,
                createdByName: ord.createdByName ?? null,
                createdByActorUserId: ord.createdByActorUserId ?? null,
                createdByActorName: ord.createdByActorName ?? null,
                createdAt: ord.createdAt ?? undefined,
                updatedByUserId: ord.updatedByUserId ?? null,
                updatedByName: ord.updatedByName ?? null,
                updatedByActorUserId: ord.updatedByActorUserId ?? null,
                updatedByActorName: ord.updatedByActorName ?? null,
                updatedAt: ord.updatedAt ?? null,
                ...(ord.reservedSoid !== undefined ? { reservedSoid: ord.reservedSoid } : {}),
                ...(ord.wghdStatus !== undefined && ord.wghdStatus !== null ? { wghdStatus: ord.wghdStatus } : {}),
                ...(ord.wghdStatusText !== undefined && ord.wghdStatusText !== null ? { wghdStatusText: ord.wghdStatusText } : {}),
                ...(ord.wghdMoveBill !== undefined && ord.wghdMoveBill !== null ? { wghdMoveBill: ord.wghdMoveBill } : {}),
                ...(ord.docStage !== undefined && ord.docStage !== null ? { docStage: ord.docStage } : {}),
              };
              nextOrderTraceMap[String(ord.id)] = mergedHint;
              if (isDriftedDraftOrder({ status: ord.status, ...mergedHint })) {
                driftedIds.add(String(ord.id));
              }
            }
          }
          setServerCustCodeByOrderId(nextCodeMap);
          setServerOrderTraceById(nextOrderTraceMap);
          if (driftedIds.size > 0) {
            setSelectedSoIds(prev => {
              const next = new Set(Array.from(prev).filter(id => !driftedIds.has(String(id))));
              return next.size === prev.size ? prev : next;
            });
          }
          setServerTripTrace({
            saleOwners: res.saleOwners,
            createdBy: res.createdBy ?? res.createdByUserId ?? null,
            createdByName: res.createdByName ?? null,
            createdByActorName: res.createdByActorName ?? null,
            createdAt: res.createdAt ?? null,
            updatedBy: res.updatedBy ?? res.updatedByUserId ?? null,
            updatedByName: res.updatedByName ?? null,
            updatedByActorName: res.updatedByActorName ?? null,
            updatedAt: res.updatedAt ?? null,
          });
          if (res.multiCustApproval?.minCustomers) {
            setMinCustThreshold(res.multiCustApproval.minCustomers);
          }
          const store = useTripStore.getState();
          if (Number(store.activeTrip?.tripId) === Number(tripId)) store.updateTrip({
            truckPlate: res.transRegistration || undefined, remark: res.tripRemark || '',
            pSling: !!res.preSlingRequired,
            ...(res.pickupDueDate ? {deliveryDate:res.pickupDueDate.split('T')[0]} : {})
          });
          setTripLoaded(true);
        }).catch(err => console.warn('fetchTrip failed; editing disabled', err));

        loadTripPlan(Number(tripId));
      } else {
        setServerPlate(trip.truck || '');
        setTripLoaded(true);
        if (!idempotencyKeyRef.current.startsWith('trip-confirm-new-')) {
          idempotencyKeyRef.current = `trip-confirm-new-${Date.now()}`;
        }
      }
    }
    return () => { disposed = true; };
  }, [trip]);

  const handleWarehouseAck = async () => {
    const effectiveTripId = (trip as any)?.tripId || (trip?.orders[0] as any)?.tripId;
    if (!effectiveTripId) return;

    const chosenTypeId = warehouseTruckTypeId || capacityInfo?.truckTypeId || '';
    if (capacityInfo?.status !== 'VERIFIED' && !chosenTypeId && truckTypesList.length > 0) {
      await appAlert('กรุณาเลือกและยืนยันชนิดรถขนส่งก่อนรับทราบแผนจัดของ (เนื่องจากฝ่ายขายยังไม่ได้ระบุชนิดรถไว้)', 'warning');
      return;
    }

    setBusy(true);
    try {
      const ackRes = await acknowledgeLoadPlan(effectiveTripId, {
        expectedPlanRevision: loadPlanRevision,
        truckTypeId: chosenTypeId || undefined,
        note: 'คลังรับทราบแผนจัดของและยืนยันชนิดรถผ่านหน้าจอสรุปเที่ยวรถ'
      });
      setLoadPlanStatus('WAREHOUSE_ACK');
      setWarehouseAckAt(ackRes.warehouseAckAt || new Date().toISOString());
      await appAlert(ackRes.message || 'ฝ่ายคลังรับทราบแผนจัดของเรียบร้อยแล้ว', 'success');
      if (onUpdate) onUpdate();
      loadTripPlan(Number(effectiveTripId));
    } catch (e: any) {
      await appAlert('การรับทราบแผนล้มเหลว: ' + (e.message || 'ข้อผิดพลาด'), 'error');
    } finally {
      setBusy(false);
    }
  };
  
  const [isEditTripOpen, setIsEditTripOpen] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const [isPrintingWeighSlip, setIsPrintingWeighSlip] = useState(false);
  const [selectedBookingSoId, setSelectedBookingSoId] = useState<string | number | null>(null);
  const [shipModalConfig, setShipModalConfig] = useState<{ isOpen: boolean; soIds: (string | number)[] }>({ isOpen: false, soIds: [] });
  const [cancelModalConfig, setCancelModalConfig] = useState<{ isOpen: boolean; order: SalesOrder | null }>({ isOpen: false, order: null });
  const [isSequencerOpen, setIsSequencerOpen] = useState(false);
  const [truckPickerOrder, setTruckPickerOrder] = useState<SalesOrder | null>(null);
  const [customerTrucks, setCustomerTrucks] = useState<string[]>([]);
  const [loadingTrucks, setLoadingTrucks] = useState(false);
  const [newTruckPlateInput, setNewTruckPlateInput] = useState('');
  const [savingTruck, setSavingTruck] = useState(false);
  const [savingTruckType, setSavingTruckType] = useState(false);
  const [savingPickupDate, setSavingPickupDate] = useState(false);

  const isPromoZeroOrder = (o: SalesOrder) =>
    Boolean(
      (o as any).isPromoZeroControlTicket ||
      (String(o.soPrefix || '').trim().toUpperCase() === 'K' &&
        isPromoControlTicketPlate(o.truckPlate) &&
        (o.lines || []).length > 0 &&
        (o.lines || []).every(l => l.isGiveaway || Number(l.pricePerTon ?? 0) === 0))
    );
  const isControlTicketOrder = (o: SalesOrder) =>
    Boolean((o as any).isControlTicket || (o as any).isPromoZeroControlTicket || isControlTicketPlate(o.truckPlate) || String(o.soPrefix || '').trim().toUpperCase() === 'AI');

  // Guard Hooks Rule (#310): keep all derived hook inputs and useEffect strictly above early return
  const hasMaePuiInTrip = Boolean(trip?.orders?.some(o =>
    (o.lines || []).some(l => {
      if (l.isGiveaway) return false;
      const g = goodsList.find(item => String(item.GoodID) === String(l.goodId) || (l.goodCode && item.GoodCode === l.goodCode));
      return isMaePuiGood(g) || isMaePuiGood(l as any);
    })
  ));

  useEffect(() => {
    if (hasMaePuiInTrip && quoteDays > maePuiMaxDays) {
      setQuoteDays(maePuiMaxDays);
    }
  }, [hasMaePuiInTrip, quoteDays, maePuiMaxDays]);

  if (!isOpen || !trip) return null;

  const physicalOrders = trip.orders.filter(o => !isControlTicketOrder(o));
  const controlTicketOrders = trip.orders.filter(isControlTicketOrder);
  const isControlTicketOnlyTrip = physicalOrders.length === 0 && controlTicketOrders.length > 0;
  const physicalCargoTon = physicalOrders.reduce(
    (s, o) => s + (o.lines || []).reduce((ls, l) => ls + linePhysicalTons(l), 0),
    0,
  );
  const controlTicketTon = controlTicketOrders.reduce(
    (s, o) => s + (o.lines || []).reduce((ls, l) => ls + linePhysicalTons(l), 0),
    0,
  );

  // Consolidate physical cargo items across non-control-ticket bills in this trip
  const consolidatedItems = new Map<string, { goodName: string; goodCode: string; qtyTon: number; qtyBag: number; isGiveaway: boolean; isFertilizerGiveaway: boolean; giveawayUnit: 'ตัน' | 'ใบ' | 'ชิ้น' }>();
  
  for (const order of physicalOrders) {
    for (const line of (order.lines || [])) {
      const isGw = !!line.isGiveaway;
      const isFertGw = isGw && isFertilizerGiveaway(line);
      const key = `${line.goodId}-${isGw ? (isFertGw ? 'FREE_TON' : 'FREE') : 'NORMAL'}`;
      if (!consolidatedItems.has(key)) {
        consolidatedItems.set(key, { 
          goodName: line.goodName || '', 
          goodCode: line.goodCode || '', 
          qtyTon: 0, 
          qtyBag: 0,
          isGiveaway: isGw,
          isFertilizerGiveaway: isFertGw,
          giveawayUnit: isGw ? giveawayUnitLabel(line) : 'ตัน',
        });
      }
      const existing = consolidatedItems.get(key)!;
      if (isGw && !isFertGw) {
        existing.qtyTon += giveawayPieces(line);
        existing.qtyBag += giveawayPieces(line);
      } else {
        existing.qtyTon += Number(line.qtyTon || 0);
        existing.qtyBag += (Number(line.qtyBag || 0) || Math.round(Number(line.qtyTon || 0) * 20));
      }
    }
  }

  const sortedItems = Array.from(consolidatedItems.values()).sort((a, b) => {
    const aPiece = a.isGiveaway && !a.isFertilizerGiveaway;
    const bPiece = b.isGiveaway && !b.isFertilizerGiveaway;
    if (aPiece !== bPiece) return aPiece ? 1 : -1;
    return b.qtyTon - a.qtyTon;
  });

  // Build unified compact load plan lines (excluding control-ticket forward-booking purchases)
  const fallbackPlanLines = (() => {
    const out: any[] = [];
    for (const order of physicalOrders) {
      const kind = order.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED';
      const docuNo = order.wfRef || (order as any).docuNo || (order as any).importedDocuNo || `#${order.id}`;
      (order.lines || []).forEach((line, idx) => {
        const isGw = !!line.isGiveaway;
        const isFertGw = isGw && isFertilizerGiveaway(line);
        const isPieceGw = isGw && !isFertGw;
        const pieceQty = isPieceGw ? giveawayPieces(line) : 0;
        const ton = isPieceGw ? 0 : Number(line.qtyTon || 0);
        const bag = isPieceGw ? pieceQty : (Number(line.qtyBag || 0) || Math.round(ton * 20));
        const mQty = isPieceGw ? 0 : Number(line.masterQty ?? ton);
        const cQty = isPieceGw ? 0 : Number(line.childQty ?? 0);
        out.push({
          step: out.length + 1,
          memberKind: kind,
          memberId: String(order.id),
          listNo: line.lineNum != null ? Number(line.lineNum) : (idx + 1),
          docuNo,
          custId: order.custId,
          custName: order.custName,
          goodId: line.goodId,
          goodCode: line.goodCode || '',
          goodName: line.goodName || '',
          qtyTon: ton,
          qtyBag: bag,
          qtyPiece: pieceQty,
          isGiveaway: isGw,
          isFertilizerGiveaway: isFertGw,
          goodGroupId: line.goodGroupId ?? null,
          unitName: line.unitName ?? null,
          giveawayUnit: line.giveawayUnit ?? (isGw ? giveawayUnitLabel(line) : null),
          loadSequence: line.loadSequence != null ? Number(line.loadSequence) : null,
          masterQty: mQty,
          childQty: cQty,
          preSling: !!(order as any).pSling,
          splitSpecified: Boolean((order as any).splitSpecified),
          split: !isPieceGw ? { masterQty: mQty, childQty: cQty } : null,
        });
      });
    }
    return out;
  })();

  const displayPlanLines: any[] = (loadPlanLines.length > 0 ? loadPlanLines : fallbackPlanLines).map((row, idx) => {
    const isFertGw = Boolean(row.isGiveaway && isFertilizerGiveaway(row));
    const isPieceGw = Boolean(row.isGiveaway && !isFertGw);
    const ton = isPieceGw ? 0 : Number(row.qtyTon || 0);
    const bag = isPieceGw
      ? (Number(row.qtyPiece || row.qtyBag || 0))
      : (Number(row.qtyBag || 0) || Math.round(ton * 20));
    const mQty = row.split?.masterQty != null ? Number(row.split.masterQty) : (row.masterQty != null ? Number(row.masterQty) : ton);
    const cQty = row.split?.childQty != null ? Number(row.split.childQty) : (row.childQty != null ? Number(row.childQty) : 0);
    return {
      ...row,
      step: idx + 1,
      qtyTon: ton,
      qtyBag: bag,
      isFertilizerGiveaway: isFertGw,
      split: isPieceGw ? null : { masterQty: mQty, childQty: cQty },
    };
  });

  const movePlanLine = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= displayPlanLines.length || fromIdx === toIdx) return;
    const next = [...displayPlanLines];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    const resequenced = next.map((item, i) => ({
      ...item,
      step: i + 1,
      loadSequence: i + 1,
    }));
    setLoadPlanLines(resequenced);
    setLoadSequenceDirty(true);
  };

  const handleSaveInlineLoadSequence = async (silent = false): Promise<boolean> => {
    if (displayPlanLines.length === 0) return true;
    setBusy(true);
    try {
      const effectiveTripId = await ensureTripIdAndReload();
      if (!effectiveTripId) throw new Error('ไม่พบรหัส Trip สำหรับบันทึกลำดับขึ้นของ');
      const selectedTypeId = warehouseTruckTypeId || capacityInfo?.truckTypeId || undefined;
      const savedPlan = await updateLoadPlan(effectiveTripId, {
        expectedPlanRevision: loadPlanRevision,
        truckTypeId: selectedTypeId,
        lines: displayPlanLines.map((r, i) => ({
          memberKind: (r.memberKind || 'DRAFT') as 'DRAFT' | 'CONFIRMED',
          memberId: String(r.memberId),
          lineNum: Number(r.listNo || i + 1),
          loadSequence: i + 1,
          masterQty: r.split?.masterQty != null ? Number(r.split.masterQty) : Number(r.masterQty ?? r.qtyTon ?? 0),
          childQty: r.split?.childQty != null ? Number(r.split.childQty) : Number(r.childQty ?? 0),
        })),
        reason: 'จัดลำดับขึ้นของโดยพนักงานขาย',
      });
      setLoadPlanRevision(savedPlan.loadPlanRevision);
      setLoadPlanStatus(savedPlan.loadPlanStatus);
      setLoadSequenceDirty(false);
      loadTripPlan(Number(effectiveTripId));
      if (onUpdate) onUpdate();
      if (!silent) {
        await appAlert('บันทึกลำดับการโหลดสินค้าขึ้นรถเรียบร้อยแล้ว', 'success');
      }
      return true;
    } catch (err: any) {
      await appAlert('บันทึกลำดับไม่สำเร็จ: ' + (err?.message || 'เกิดข้อผิดพลาด'), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleInlineTruckTypeChange = async (nextTypeId: string) => {
    setWarehouseTruckTypeId(nextTypeId);
    const effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    if (!effectiveTripId || Number(effectiveTripId) <= 0 || (!allEditable103 && !isWarehouseOrElevated)) return;
    setSavingTruckType(true);
    try {
      const cleanPlate = isRealTruckPlate(serverPlate) ? String(serverPlate).trim() : '';
      const loadInOrder = isLoadInOrderMode || trip.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence && Number(l.loadSequence) > 0));
      const payload = {
        transRegistration: cleanPlate || null,
        pickupDueDate: tripPickupDueDate || null,
        truckTypeId: nextTypeId || null,
        pSling: tripPreSling,
        loadInOrder,
        remark: tripRemark,
        expectedRevision: tripRevision,
      };
      let res: { documentRevision?: number };
      try {
        res = await updateTrip(Number(effectiveTripId), payload);
      } catch (firstErr: any) {
        const msg = String(firstErr?.message || '');
        if (firstErr?.status === 409 || msg.includes('revision') || msg.includes('โหลดข้อมูลใหม่')) {
          const fresh = await fetchTrip(Number(effectiveTripId));
          const freshRev = Number(fresh.documentRevision || 1);
          setTripRevision(freshRev);
          res = await updateTrip(Number(effectiveTripId), {
            ...payload,
            expectedRevision: freshRev,
          });
        } else {
          throw firstErr;
        }
      }
      if (res.documentRevision) setTripRevision(res.documentRevision);
      if (cleanPlate && nextTypeId) {
        upsertTruckPlateProfile(cleanPlate, nextTypeId).catch(() => {});
      }
      loadTripPlan(Number(effectiveTripId));
      if (onUpdate) onUpdate();
    } catch (err: any) {
      await appAlert('บันทึกชนิดรถไม่สำเร็จ: ' + (err?.message || 'เกิดข้อผิดพลาด'), 'error');
    } finally {
      setSavingTruckType(false);
    }
  };

  const handleRequestClose = async () => {
    if (busy || savingTruck || savingTruckType || savingPickupDate) return;
    if (loadSequenceDirty && displayPlanLines.length > 0) {
      const ok = await handleSaveInlineLoadSequence(true);
      if (!ok) return;
    }
    onClose();
  };
  const linkedQuoteOrder = trip.orders.find(o => o.quotationLockReason || (o.linkedQuoteId && ['DRAFT', 'SENT', 'EXPIRED'].includes(String(o.linkedQuoteStatus || ''))));
  const isQuoteLocked = !!linkedQuoteOrder;
  const openLinkedQuotation = () => {
    if (!linkedQuoteOrder?.linkedQuoteId) return;
    navigate('quotation', {
      quoteId: Number(linkedQuoteOrder.linkedQuoteId),
      quoteNo: linkedQuoteOrder.linkedQuoteNo || undefined,
    });
    onClose();
  };

  async function doAction(fn: () => Promise<unknown>) {
    setBusy(true);
    try { 
      await fn(); 
      if (onUpdate) onUpdate(); 
    }
    catch (e: unknown) { await appAlert((e as Error).message || 'เกิดข้อผิดพลาด', 'error'); }
    finally { setBusy(false); }
  }

  const allDraftOrders = trip.orders.filter(o => o.status === 'DRAFT');
  const activeOrdersForCheck = allDraftOrders.length === trip.orders.length
    ? (selectedSoIds.size > 0 ? allDraftOrders.filter(o => o.id != null && selectedSoIds.has(o.id)) : allDraftOrders)
    : trip.orders.filter(o => !['CANCELLED', 'DELETED'].includes(String(o.status || '').toUpperCase()));
  const selectedCustKeys = Array.from(
    new Set(
      activeOrdersForCheck
        .map(o => getCustomerGroupKey({
          custId: o.custId,
          custCode: o.custCode || serverCustCodeByOrderId[String(o.id ?? '')],
          custName: o.custName,
        }))
        .filter(Boolean)
    )
  ).sort();
  const effectiveMinCust = multiCustApproval?.minCustomers || minCustThreshold || 2;
  const isDraftOrRelock = trip.orders.some(o => o.status === 'DRAFT');
  const selectionRequiresMultiCust = isDraftOrRelock && selectedCustKeys.length >= effectiveMinCust;
  const serverCustSorted = [...(multiCustApproval?.customerIds || [])].map(String).sort();
  const selectionMatchesServer =
    !!multiCustApproval &&
    selectedCustKeys.length > 0 &&
    JSON.stringify(selectedCustKeys) === JSON.stringify(serverCustSorted);
  const effectiveMultiCustStatus = selectionRequiresMultiCust
    ? (selectionMatchesServer ? multiCustApproval!.approvalStatus : 'REQUIRED')
    : 'NOT_REQUIRED';
  const isMultiCustApprovedForSelection =
    !selectionRequiresMultiCust || effectiveMultiCustStatus === 'APPROVED';

  const ensureTripIdAndReload = async (): Promise<number | null> => {
    let tid = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    if (!tid || Number(tid) <= 0) {
      const created = await createTrip({
        transRegistration: serverPlate,
        deliveryDate: tripPickupDueDate || undefined,
        orderIds: trip.orders.map(o => o.id!).filter(Boolean),
      });
      tid = created.tripId;
    }
    return tid ? Number(tid) : null;
  };

  const handleRequestMultiCustApproval = async () => {
    setBusy(true);
    try {
      const effectiveTripId = await ensureTripIdAndReload();
      if (!effectiveTripId) throw new Error('ไม่พบรหัส Trip สำหรับส่งขออนุมัติ');
      const subsetIds = allDraftOrders.length === trip.orders.length && selectedSoIds.size > 0 && selectedSoIds.size < allDraftOrders.length
        ? Array.from(selectedSoIds)
        : undefined;
      const res = await requestTripMultiCustApproval(effectiveTripId, {
        reason: multiCustReason.trim() || undefined,
        orderIds: subsetIds,
      });
      setShowMultiCustForm(false);
      setMultiCustReason('');
      const refreshed = await fetchTrip(effectiveTripId);
      setMultiCustApproval(refreshed.multiCustApproval || null);
      if (onUpdate) onUpdate();
      appAlert(res.message || 'ส่งคำขออนุมัติทริปหลายลูกค้าเรียบร้อยแล้ว', 'success');
    } catch (e: any) {
      appAlert('ส่งคำขออนุมัติไม่สำเร็จ: ' + (e.message || 'เกิดข้อผิดพลาด'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelMultiCustApproval = async () => {
    const latestId = multiCustApproval?.latestApproval?.id;
    const effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    if (!latestId || !effectiveTripId) return;
    if (!await appConfirm('ต้องการถอนคำขออนุมัติทริปหลายลูกค้านี้ใช่หรือไม่?')) return;
    setBusy(true);
    try {
      const res = await cancelTripMultiCustApproval(effectiveTripId, latestId);
      const refreshed = await fetchTrip(effectiveTripId);
      setMultiCustApproval(refreshed.multiCustApproval || null);
      if (onUpdate) onUpdate();
      appAlert(res.message || 'ถอนคำขออนุมัติเรียบร้อย', 'success');
    } catch (e: any) {
      appAlert('ถอนคำขอไม่สำเร็จ: ' + (e.message || 'เกิดข้อผิดพลาด'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDecideMultiCustApproval = async (decision: 'approve' | 'reject') => {
    const latestId = multiCustApproval?.latestApproval?.id;
    const effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    if (!latestId || !effectiveTripId) return;
    if (decision === 'reject' && multiCustDecisionNote.trim().length < 5) {
      appAlert('ปฏิเสธคำขอต้องระบุเหตุผลอย่างน้อย 5 ตัวอักษร', 'warning');
      return;
    }
    setBusy(true);
    try {
      const res = decision === 'approve'
        ? await approveTripApproval(latestId, multiCustDecisionNote.trim() || undefined)
        : await rejectTripApproval(latestId, multiCustDecisionNote.trim());
      setMultiCustApproveMode(null);
      setMultiCustDecisionNote('');
      const refreshed = await fetchTrip(effectiveTripId);
      setMultiCustApproval(refreshed.multiCustApproval || null);
      if (onUpdate) onUpdate();
      appAlert(res.message || (decision === 'approve' ? 'อนุมัติทริปหลายลูกค้าเรียบร้อย' : 'ปฏิเสธคำขอเรียบร้อย'), 'success');
    } catch (e: any) {
      appAlert('ดำเนินการไม่สำเร็จ: ' + (e.message || 'เกิดข้อผิดพลาด'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const mergeOrderWithServerState = (order: SalesOrder): SalesOrder => {
    const serverPatch = serverOrderTraceById[String(order.id ?? '')];
    if (!serverPatch) return order;
    return {
      ...order,
      ...(serverPatch.reservedSoid !== undefined ? { reservedSoid: serverPatch.reservedSoid } : {}),
      ...(serverPatch.wghdStatus != null ? { wghdStatus: serverPatch.wghdStatus } : {}),
      ...(serverPatch.wghdStatusText != null ? { wghdStatusText: serverPatch.wghdStatusText } : {}),
      ...(serverPatch.wghdMoveBill != null ? { wghdMoveBill: serverPatch.wghdMoveBill } : {}),
      ...(serverPatch.docStage != null ? { docStage: serverPatch.docStage } : {}),
    };
  };

  const handleReloadTripState = async () => {
    if (reloadingTrip) return;
    const effectiveTripId = (trip as any)?.tripId || (trip?.orders?.[0] as any)?.tripId;
    setReloadingTrip(true);
    try {
      if (effectiveTripId && Number(effectiveTripId) > 0) {
        const res = await fetchTrip(effectiveTripId);
        setWeighSlipCount(Number(res.weighSlipCount || 0));
        setMultiCustApproval(res.multiCustApproval || null);
        setTripRevision(Number(res.documentRevision));
        const nextOrderTraceMap: Record<string, Partial<SalesOrder>> = {};
        const driftedIds = new Set<string>();
        for (const ord of (res.orders || [])) {
          if (ord?.id != null) {
            const mergedHint: Partial<SalesOrder> = {
              salesUserId: ord.salesUserId ?? null,
              salesName: ord.salesName ?? null,
              salesEmpCode: ord.salesEmpCode ?? null,
              enteredByUserId: ord.enteredByUserId ?? null,
              createdByUserId: ord.createdByUserId ?? ord.enteredByUserId ?? null,
              createdByName: ord.createdByName ?? null,
              createdByActorUserId: ord.createdByActorUserId ?? null,
              createdByActorName: ord.createdByActorName ?? null,
              createdAt: ord.createdAt ?? undefined,
              updatedByUserId: ord.updatedByUserId ?? null,
              updatedByName: ord.updatedByName ?? null,
              updatedByActorUserId: ord.updatedByActorUserId ?? null,
              updatedByActorName: ord.updatedByActorName ?? null,
              updatedAt: ord.updatedAt ?? null,
              ...(ord.reservedSoid !== undefined ? { reservedSoid: ord.reservedSoid } : {}),
              ...(ord.wghdStatus !== undefined && ord.wghdStatus !== null ? { wghdStatus: ord.wghdStatus } : {}),
              ...(ord.wghdStatusText !== undefined && ord.wghdStatusText !== null ? { wghdStatusText: ord.wghdStatusText } : {}),
              ...(ord.wghdMoveBill !== undefined && ord.wghdMoveBill !== null ? { wghdMoveBill: ord.wghdMoveBill } : {}),
              ...(ord.docStage !== undefined && ord.docStage !== null ? { docStage: ord.docStage } : {}),
            };
            nextOrderTraceMap[String(ord.id)] = mergedHint;
            if (isDriftedDraftOrder({ status: ord.status, ...mergedHint })) {
              driftedIds.add(String(ord.id));
            }
          }
        }
        setServerOrderTraceById(nextOrderTraceMap);
        if (driftedIds.size > 0) {
          setSelectedSoIds(prev => new Set(Array.from(prev).filter(id => !driftedIds.has(String(id)))));
        }
        loadTripPlan(Number(effectiveTripId));
      }
      onUpdate?.();
    } catch (err) {
      console.warn('reload trip state failed', err);
    } finally {
      setReloadingTrip(false);
    }
  };

  const handleConfirmTripOrders = async () => {
    if (!tripLoaded) return;
    const draftOrders = trip.orders
      .map(mergeOrderWithServerState)
      .filter(o => o.status === 'DRAFT' && !isDriftedDraftOrder(o));
    const selectedOrders = draftOrders.filter(o => selectedSoIds.has(o.id!));
    if (selectedOrders.length === 0) {
      appAlert('กรุณาเลือกบิลที่ต้องการยืนยันอย่างน้อย 1 บิล', 'warning');
      return;
    }

    if (selectionRequiresMultiCust && !isMultiCustApprovedForSelection) {
      appAlert(`ทริปนี้มีลูกค้า ${selectedCustKeys.length} ราย (ตั้งแต่ ${effectiveMinCust} รายขึ้นไป) ต้องส่งขออนุมัติจากผู้มีอำนาจอนุมัติก่อนยืนยันการสั่งซื้อ`, 'warning');
      return;
    }

    // Check if any selected order has pending price approval
    const pendingPriceOrder = selectedOrders.find(o =>
      (o as any).requiresPriceApproval && ((o as any).priceApprovalStatus === 'PENDING' || (o as any).priceApprovalStatus === 'NONE' || !(o as any).priceApprovalStatus)
    );
    if (pendingPriceOrder) {
      appAlert(`ไม่สามารถยืนยันได้: บิล ${pendingPriceOrder.wfRef || '#' + pendingPriceOrder.id} มีรายการราคาต่ำกว่าประกาศที่ยังรอการอนุมัติ`, 'warning');
      return;
    }

    const rejectedPriceOrder = selectedOrders.find(o => (o as any).priceApprovalStatus === 'REJECTED');
    if (rejectedPriceOrder) {
      appAlert(`ไม่สามารถยืนยันได้: บิล ${rejectedPriceOrder.wfRef || '#' + rejectedPriceOrder.id} ถูกปฏิเสธราคาขาย`, 'error');
      return;
    }

    // F-06 UI: Control ticket trips confirm as a trip unit, no truck plate or pickup due date required
    const isControlTicketTrip = isControlTicketPlate(serverPlate) || selectedOrders.every(o => isControlTicketPlate(o.truckPlate) || (o as any).noTruckRequired);
    let allowMissingPickupDate = false;

    if (!isControlTicketTrip) {
      const isNoPlate = !serverPlate || serverPlate === 'ไม่ระบุทะเบียนรถ' || serverPlate === 'ยังไม่ระบุรถ';
      if (isNoPlate) {
        appAlert('การยืนยันเที่ยวรถจำเป็นต้องระบุทะเบียนรถ กรุณากด "แก้ไขข้อมูล" เพื่อใส่ทะเบียนรถก่อนยืนยัน', 'warning');
        return;
      }

      if (!tripPickupDueDate) {
        const confirmWithoutDate = await appConfirm(
          '⚠️ ยังไม่ได้กำหนดวันนัดรับสินค้าของเที่ยวรถ\n\nหากยืนยันโดยไม่กำหนดวันนัดรับสินค้า ระบบจะบันทึกเป็น "เหตุการณ์ผิดกฎ" เพื่อตรวจสอบย้อนหลัง\n\nต้องการยืนยันเที่ยวรถโดยไม่กำหนดวันนัดรับสินค้าใช่หรือไม่?'
        );
        if (!confirmWithoutDate) return;
        allowMissingPickupDate = true;
      }
    }

    let effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    if (!effectiveTripId || Number(effectiveTripId) <= 0) {
      try {
        const newTrip = await createTrip({
          transRegistration: serverPlate,
          deliveryDate: tripPickupDueDate || undefined,
          orderIds: trip.orders.map(o => o.id!).filter(Boolean)
        });
        effectiveTripId = newTrip.tripId;
        idempotencyKeyRef.current = `trip-confirm-${effectiveTripId}-${Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
      } catch (err: any) {
        appAlert('ไม่สามารถสร้างเที่ยวรถอัตโนมัติ: ' + err.message, 'error');
        return;
      }
    }

    const isPartial = !hasRelockableBill && selectedOrders.length < draftOrders.length;
    const confirmMsg = isPartial
      ? `ยืนยัน ${selectedOrders.length} บิลที่เลือก?\nบิลที่ไม่ได้เลือกอีก ${draftOrders.length - selectedOrders.length} บิล จะถูกย้ายไปเที่ยวตกค้าง (-R) โดยอัตโนมัติ`
      : `ยืนยันออร์เดอร์ทั้งหมด ${selectedOrders.length} บิลในเที่ยวนี้ใช่หรือไม่?`;

    if (!allowMissingPickupDate) {
      if (!await appConfirm(confirmMsg)) return;
    }

    // SO-07: If loadInOrder is active, send the current inline sequence from the load plan card
    const inlineSequenced: SequencedLine[] | undefined = isLoadInOrderMode
      ? displayPlanLines
          .filter(r => r.memberKind !== 'DRAFT' || selectedOrders.some(so => String(so.id) === String(r.memberId)))
          .map((r, i) => ({
            memberKind: (r.memberKind || 'DRAFT') as 'DRAFT' | 'CONFIRMED',
            memberId: String(r.memberId),
            lineNum: Number(r.listNo || i + 1),
            goodId: String(r.goodId || ''),
            goodName: r.goodName || '',
            goodCode: r.goodCode || '',
            qtyTon: Number(r.qtyTon || 0),
            masterQty: r.split?.masterQty != null ? Number(r.split.masterQty) : Number(r.masterQty ?? r.qtyTon ?? 0),
            childQty: r.split?.childQty != null ? Number(r.split.childQty) : Number(r.childQty ?? 0),
            originalSequence: r.loadSequence != null ? Number(r.loadSequence) : null,
            newSequence: i + 1,
            isGiveaway: !!r.isGiveaway,
            custName: r.custName || '',
            wfRef: r.docuNo || '',
          }))
      : undefined;

    await proceedConfirmTrip(effectiveTripId, selectedOrders, inlineSequenced, allowMissingPickupDate);
  };

  const proceedConfirmTrip = async (effectiveTripId: number, selectedOrders: SalesOrder[], sequencedLines?: SequencedLine[], allowMissingPickupDate?: boolean) => {
    setBusy(true);
    try {
      // SO-07: Send transactional load plan command (no updateSO loop!)
      if (sequencedLines && sequencedLines.length > 0) {
        const savedPlan = await updateLoadPlan(effectiveTripId, {
          expectedPlanRevision: loadPlanRevision,
          lines: sequencedLines.map(sl => ({
            memberKind: sl.memberKind,
            memberId: sl.memberId,
            lineNum: sl.lineNum,
            loadSequence: sl.newSequence,
            masterQty: sl.masterQty,
            childQty: sl.childQty,
          })),
          reason: 'จัดลำดับขึ้นของโดยพนักงานขาย',
        });
        setLoadPlanRevision(savedPlan.loadPlanRevision);
        setLoadPlanStatus(savedPlan.loadPlanStatus);
        setLoadSequenceDirty(false);
      }

      const isControlTicketTrip = isControlTicketPlate(serverPlate) || selectedOrders.every(o => isControlTicketPlate(o.truckPlate) || o.soPrefix === 'AI');
      const isNoTruckTrip = !isControlTicketTrip && selectedOrders.every(o => (o as any).noTruckRequired);
      const targetPlate = isControlTicketTrip ? (isControlTicketPlate(serverPlate) ? String(serverPlate).trim() : 'ตั๋วคุม') : (isNoTruckTrip ? null : serverPlate);
      const targetPickup = (isControlTicketTrip || isNoTruckTrip)
        ? (tripPickupDueDate || bangkokDate())
        : (tripPickupDueDate || null);

      const res = await confirmTrip(effectiveTripId, {
        confirmedOrderIds: selectedOrders.map(o => o.id!),
        transRegistration: targetPlate,
        pickupDueDate: targetPickup,
        allowMissingPickupDate: allowMissingPickupDate || undefined,
        expectedRevision: tripRevision || 1,
        idempotencyKey: idempotencyKeyRef.current,
      });

      if (res.warning) {
        await appAlert(`${res.message || 'ยืนยันเที่ยวรถสำเร็จ'}\n\nข้อควรระวัง: ${res.warning}`, 'warning');
      } else {
        await appAlert(res.message || 'ยืนยันเที่ยวรถสำเร็จ', 'success');
      }
      useTripStore.getState().clearTrip();
      if (onUpdate) onUpdate();
      onClose();
    } catch (e: any) {
      appAlert('ยืนยันล้มเหลว: ' + formatRebateConfirmError(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateQuotation = async () => {
    const soIds = trip.orders.map(o => o.id).filter((id): id is string | number => !!id && String(id) !== 'undefined');
    if (!soIds.length) return void appAlert('ไม่พบ SO สำหรับสร้างใบเสนอราคา', 'warning');
    if (isQuoteLocked) return void appAlert(linkedQuoteOrder?.quotationLockReason || `ทริปนี้ผูกกับใบเสนอราคา ${linkedQuoteOrder?.linkedQuoteNo || ''} ที่ยังรอการยืนยันอยู่`, 'warning');
    if (!allDraft) return void appAlert('สร้างใบเสนอราคาได้เฉพาะบิลร่างทั้งหมดในทริปเท่านั้น', 'warning');
    const ok = await appConfirm(`สร้างใบเสนอราคาจากทริปนี้ ${soIds.length} บิล?\nระบบจะรวมสินค้าเป็นใบเดียว และไม่รวมรายการของแถม`);
    if (!ok) return;
    await doAction(async () => {
      const sourceRefs = trip.orders
        .map(o => o.wfRef || (o as any).importedDocuNo || String(o.id || ''))
        .filter(ref => ref && ref !== 'undefined');
      const result = await createQuotationFromSoTrip({ soIds, sourceRefs, validDays: effectiveQuoteDays });
      await appAlert(`สร้างใบเสนอราคา ${result.quoteNo} สำเร็จ\nSO ในทริปจะยังเป็นร่างจนกว่าใบเสนอราคาจะถูกยืนยัน${result.missingCost ? '\nบางรายการยังตรวจเกณฑ์ราคาไม่ได้' : ''}`, result.missingCost ? 'warning' : 'success');
    });
  };

  const handleEditTripMetadata = (data: TripSetupData) => {
    if (data.expectedRevision) setTripRevision(data.expectedRevision);
    setTripPickupDueDate(data.deliveryDate);
    setServerPlate(data.truckPlate || '');
    if (data.truckTypeId !== undefined) setWarehouseTruckTypeId(data.truckTypeId || '');
    setTripRemark(data.remark || '');
    setTripPreSling(!!data.pSling);
    const store = useTripStore.getState();
    if (Number(store.activeTrip?.tripId) === Number(data.tripId)) store.updateTrip(data);
    setIsEditTripOpen(false);
    if (data.tripId) loadTripPlan(Number(data.tripId));
    if (onUpdate) onUpdate();
  };

  const openTruckPickerForOrder = (order: SalesOrder) => {
    if (!order.custId) return;
    setTruckPickerOrder(order);
    setNewTruckPlateInput('');
    setLoadingTrucks(true);
    fetchTruckPlates(String(order.custId))
      .then(plates => setCustomerTrucks(plates || []))
      .catch(() => setCustomerTrucks([]))
      .finally(() => setLoadingTrucks(false));
  };

  const handleTripPickupDueChange = async (nextDateRaw: string) => {
    const cleanDate = nextDateRaw ? nextDateRaw.slice(0, 10) : '';
    const effectiveTripId = (trip as any)?.tripId || (trip?.orders[0] as any)?.tripId;
    if (!effectiveTripId || savingPickupDate) return;
    if (!allEditable103 && !canEditPickupDate) return;
    if (!cleanDate && (effectiveTripStatus === 'CONFIRMED' || !allEditable103)) return;

    setTripPickupDueDate(cleanDate);
    setSavingPickupDate(true);
    try {
      if (cleanDate && (!allEditable103 || effectiveTripStatus === 'CONFIRMED')) {
        const res = await setTripPickupDate(Number(effectiveTripId), cleanDate);
        const store = useTripStore.getState();
        if (Number(store.activeTrip?.tripId) === Number(effectiveTripId)) {
          store.updateTrip({ deliveryDate: cleanDate });
        }
        if (res.resolvedIncidentCount > 0) {
          await appAlert(`กำหนดวันนัดรับเรียบร้อย — ปิดแจ้งเตือนทันก่อนเข้าชั่งแล้ว (${res.resolvedIncidentCount} รายการ)`, 'success');
        }
        if (onUpdate) onUpdate();
        return;
      }

      const loadInOrder = isLoadInOrderMode || trip!.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence && Number(l.loadSequence) > 0));
      const cleanPlate = isRealTruckPlate(serverPlate) ? String(serverPlate).trim() : null;
      const res = await updateTrip(Number(effectiveTripId), {
        transRegistration: cleanPlate,
        pickupDueDate: cleanDate || null,
        truckTypeId: warehouseTruckTypeId || capacityInfo?.truckTypeId || null,
        pSling: tripPreSling,
        loadInOrder,
        remark: tripRemark,
        expectedRevision: tripRevision,
      });
      if (res.documentRevision) setTripRevision(res.documentRevision);
      const store = useTripStore.getState();
      if (Number(store.activeTrip?.tripId) === Number(effectiveTripId)) {
        store.updateTrip({ deliveryDate: cleanDate });
      }
      if (onUpdate) onUpdate();
    } catch (err: any) {
      await appAlert('บันทึกวันนัดรับสินค้าไม่สำเร็จ: ' + (err?.message || 'ข้อผิดพลาด'), 'error');
    } finally {
      setSavingPickupDate(false);
    }
  };

  const applyTripTruckPlate = async (plateRaw: string, nextTruckTypeId?: string) => {
    if (!trip || savingTruck) return;
    const trimmed = plateRaw.trim();
    if (!trimmed) return;
    const cleanPlate = isRealTruckPlate(trimmed) ? trimmed : '';
    const effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
    const resolvedTypeId = nextTruckTypeId !== undefined ? nextTruckTypeId : (warehouseTruckTypeId || capacityInfo?.truckTypeId || '');
    const loadInOrder = isLoadInOrderMode || trip.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence && Number(l.loadSequence) > 0));

    setSavingTruck(true);
    try {
      let nextRevision = tripRevision;
      let resolvedTripId = effectiveTripId ? Number(effectiveTripId) : undefined;
      if (resolvedTripId) {
        const res = await updateTrip(resolvedTripId, {
          transRegistration: cleanPlate || null,
          truckTypeId: resolvedTypeId || null,
          pickupDueDate: tripPickupDueDate || null,
          pSling: tripPreSling,
          loadInOrder,
          remark: tripRemark,
          expectedRevision: tripRevision,
        });
        if (res.documentRevision) nextRevision = res.documentRevision;
      } else {
        const orderIds = trip.orders.map(o => o.id!).filter(Boolean);
        const created = await createTrip({
          transRegistration: cleanPlate || null,
          truckTypeId: resolvedTypeId || null,
          deliveryDate: tripPickupDueDate || undefined,
          truckCapacityTon: 30,
          pSling: tripPreSling,
          remark: tripRemark,
          ...(orderIds.length ? { orderIds } : {}),
        });
        resolvedTripId = created.tripId;
        const freshTrip = await fetchTrip(created.tripId).catch(() => null);
        if (freshTrip?.documentRevision) nextRevision = freshTrip.documentRevision;
      }

      setTripRevision(nextRevision);
      setServerPlate(cleanPlate);
      if (resolvedTypeId) setWarehouseTruckTypeId(String(resolvedTypeId));
      const store = useTripStore.getState();
      if (resolvedTripId && (!store.activeTrip?.tripId || Number(store.activeTrip.tripId) === resolvedTripId)) {
        store.updateTrip({
          tripId: resolvedTripId,
          truckPlate: cleanPlate || undefined,
          truckTypeId: resolvedTypeId || undefined,
        });
      }
      if (resolvedTripId) loadTripPlan(resolvedTripId);
      setTruckPickerOrder(null);
      setNewTruckPlateInput('');
      if (onUpdate) onUpdate();
    } catch (err: any) {
      await appAlert('บันทึกรถขนส่งไม่สำเร็จ: ' + (err?.message || 'ข้อผิดพลาด'), 'error');
    } finally {
      setSavingTruck(false);
    }
  };

  const distinctTripCustCount = Array.from(
    new Set(
      trip.orders
        .map(o => getCustomerGroupKey({
          custId: o.custId,
          custCode: o.custCode || serverCustCodeByOrderId[String(o.id ?? '')],
          custName: o.custName,
        }))
        .filter(Boolean)
    )
  ).length;

  const mergedTripOrders = trip.orders.map(mergeOrderWithServerState);
  const driftedDraftOrders = mergedTripOrders.filter(isDriftedDraftOrder);
  const hasDriftedDraftInTrip = driftedDraftOrders.length > 0;
  const allDraft = trip.orders.every(o => o.status === 'DRAFT');
  const allEditable103 = mergedTripOrders.length > 0 && mergedTripOrders.every(o => isDirectEditable103(o) && !isDriftedDraftOrder(o));
  const effectiveTripIdForPickup = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
  const effectiveTripStatus = String(serverTripStatus || (allDraft ? 'DRAFT' : 'CONFIRMED')).toUpperCase();
  const hasAnyBillOnWeighbridge = mergedTripOrders.some(o => {
    if (['CANCELLED', 'DELETED'].includes(String(o.status || '').toUpperCase())) return false;
    const ws = o.wghdStatus != null ? Number(o.wghdStatus) : null;
    if (ws === 1 || ws === 2 || ws === 3) return true;
    return Boolean(o.weighingLink && ((o.weighingLink.weighedInCount || 0) > 0 || (o.weighingLink.weighedOutCount || 0) > 0));
  });
  const canEditPickupDate = Boolean(
    effectiveTripIdForPickup &&
    tripLoaded &&
    !isControlTicketOnlyTrip &&
    ['DRAFT', 'CONFIRMED'].includes(effectiveTripStatus) &&
    !hasAnyBillOnWeighbridge,
  );
  const effectiveQuoteDays = hasMaePuiInTrip ? Math.min(quoteDays, maePuiMaxDays) : quoteDays;
  // a bill unlocked for an edit reads DRAFT while the rest of its confirmed trip stays as it was
  const hasRelockableBill = !allDraft && trip.orders.some(o => o.status === 'DRAFT');
  const pickingCandidates = trip.orders.filter(
    o =>
      o.id &&
      !isControlTicketOrder(o) &&
      ['CONFIRMED', 'PENDING_APPROVAL'].includes(o.status) &&
      Number(o.wghdStatus || 0) < 2 &&
      !(o.weighingLink && ((o.weighingLink.weighedInCount || 0) > 0 || (o.weighingLink.weighedOutCount || 0) > 0)),
  );
  const loadingCandidates = trip.orders.filter(
    o => o.id && !isControlTicketOrder(o) && o.status === 'PICKING',
  );
  const shipCandidates = trip.orders.filter(
    o => o.id && !isControlTicketOrder(o) && o.status === 'LOADED',
  );
  const fallbackShipCandidates = shipCandidates.length > 0 ? shipCandidates : loadingCandidates;
  const canSubmitPlan = (!loadPlanStatus || loadPlanStatus === 'DRAFT') &&
    trip.orders.length > 0 &&
    trip.orders.every(o => ['CONFIRMED', 'PICKING', 'LOADED'].includes(o.status));
  const hasAnyUnlockRequest = trip.orders.some(o => unlockRequests.some(r => r.SoId === o.id));
  
  // Unlock requests are only needed after leaving 103 (picking / 104+)
  const hasActionableBills = trip.orders.some(o => !isDirectEditable103(o) && ['CONFIRMED', 'PICKING'].includes(o.status));

  const resolvedTripCreatedBy = serverTripTrace?.createdBy ?? trip.createdBy ?? null;
  const resolvedTripCreatedByName = serverTripTrace?.createdByName ?? trip.createdByName ?? null;
  const resolvedTripCreatedByActorName = serverTripTrace?.createdByActorName ?? trip.createdByActorName ?? null;
  const resolvedTripCreatedAt = serverTripTrace?.createdAt ?? trip.createdAt ?? null;
  const resolvedTripUpdatedBy = serverTripTrace?.updatedBy ?? trip.updatedBy ?? null;
  const resolvedTripUpdatedByName = serverTripTrace?.updatedByName ?? trip.updatedByName ?? null;
  const resolvedTripUpdatedByActorName = serverTripTrace?.updatedByActorName ?? trip.updatedByActorName ?? null;
  const resolvedTripUpdatedAt = serverTripTrace?.updatedAt ?? trip.updatedAt ?? null;
  const resolvedTripOwners = deriveSaleOwners(
    serverTripTrace?.saleOwners?.length
      ? serverTripTrace.saleOwners
      : trip.saleOwners?.length
        ? trip.saleOwners
        : trip.orders.map(o => ({ ...o, ...(serverOrderTraceById[String(o.id ?? '')] || {}) })),
    resolvedTripCreatedByName ? { userId: resolvedTripCreatedBy, displayName: resolvedTripCreatedByName } : null,
  );
  const resolvedTripOnBehalf =
    resolvedTripOwners.length === 1 &&
    isCreatedOnBehalf(
      resolvedTripOwners[0].userId,
      resolvedTripCreatedBy,
      resolvedTripOwners[0].displayName,
      resolvedTripCreatedByName,
    );

  return (
    <>
      <div className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center sm:p-4 animate-in fade-in duration-200" onClick={handleRequestClose} data-testid="trip-summary-modal">
        <div className="bg-[#F1EFE8] w-full h-[90vh] sm:w-[96vw] sm:h-[96vh] sm:rounded-2xl flex flex-col overflow-hidden shadow-2xl animate-in slide-in-from-bottom-4 sm:slide-in-from-bottom-0 sm:zoom-in-95" onClick={e => e.stopPropagation()}>
          
          <div className="flex items-center justify-between gap-2 px-4 py-3 sm:px-6 sm:py-4 border-b border-blue-800 bg-[#0C447C] text-white shrink-0">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-xl font-bold flex items-center gap-2">
                  <Truck size={20} className="sm:w-6 sm:h-6 shrink-0" />
                  <span>เที่ยวรถ {trip.tripCode ? `[${trip.tripCode}]` : ''} · {serverPlate || 'ยังไม่ระบุรถ'}</span>
                </h2>
                <SaleOwnerBadge owners={resolvedTripOwners} variant="dark" createdOnBehalf={resolvedTripOnBehalf} />
                <RecordTracePopover
                  mode="trip"
                  variant="dark"
                  align="left"
                  saleOwners={resolvedTripOwners}
                  createdByUserId={resolvedTripCreatedBy}
                  createdByName={resolvedTripCreatedByName}
                  createdByActorName={resolvedTripCreatedByActorName}
                  createdAt={resolvedTripCreatedAt}
                  updatedByUserId={resolvedTripUpdatedBy}
                  updatedByName={resolvedTripUpdatedByName}
                  updatedByActorName={resolvedTripUpdatedByActorName}
                  updatedAt={resolvedTripUpdatedAt}
                />
              </div>
              <p className="text-xs sm:text-sm text-blue-200 mt-0.5 sm:mt-1">
                ลูกค้า {distinctTripCustCount} ราย · รวมบิล {trip.orders.length} ใบ (น้ำหนักบรรทุกจริง {physicalCargoTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน{controlTicketTon > 0 ? ` · ซื้อตั๋วคุมล่วงหน้า ${controlTicketTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน (ไม่นับน้ำหนักรถ)` : ''})
              </p>
            </div>
            <button onClick={handleRequestClose} disabled={busy || savingTruckType} data-testid="btn-close-trip-summary" className="text-white/80 hover:text-white rounded-full p-2 hover:bg-white/10 transition-colors disabled:opacity-50 shrink-0">
              <X size={20} className="sm:w-6 sm:h-6" />
            </button>
          </div>

          <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
            {/* Left Sidebar - Trip Actions */}
            <div className="w-full md:w-80 lg:w-96 bg-white shrink-0 flex flex-col border-b md:border-b-0 md:border-r border-gray-200 overflow-y-auto">
              <div className="p-3 sm:p-6 flex flex-col gap-3 sm:gap-4">
                <div className="flex items-start justify-between">
                  <div className="flex items-start gap-3">
                    <div className="bg-gray-100 p-2.5 rounded-xl text-gray-700">
                      <Truck size={20} />
                    </div>
                    <div>
                      <div className="font-bold text-lg text-gray-900">{serverPlate || 'ยังไม่ระบุรถ'}</div>
                      <div className="text-xs text-gray-500 font-medium mt-0.5">
                        ลูกค้า {distinctTripCustCount} ราย · บิล {trip.orders.length} ใบ
                      </div>
                    </div>
                  </div>
                  {/* Edit Trip Metadata */}
                  <button
                    disabled={busy || isQuoteLocked || !tripLoaded || !allEditable103}
                    onClick={() => setIsEditTripOpen(true)}
                    title={isQuoteLocked ? 'ต้องยืนยันหรือยกเลิกใบเสนอราคาก่อน' : !allEditable103 ? 'แก้ไขได้เฉพาะเที่ยวรถที่ยังเป็นเอกสาร 103' : undefined}
                    className="px-3 py-1.5 rounded-lg border border-gray-200 text-gray-600 bg-white hover:bg-gray-50 text-xs font-bold transition-colors flex items-center gap-1.5 shadow-sm disabled:opacity-50 disabled:hover:bg-white"
                  >
                    <Edit size={12} /> แก้ไขข้อมูลเที่ยวรถ
                  </button>
                </div>

                <div className="flex flex-col gap-1.5 mt-1">
                  <div className="text-xs text-gray-500 flex items-center gap-1.5 bg-gray-50 px-2.5 py-1.5 rounded-lg border border-gray-200">
                    <Clock size={12} className="text-gray-400" /> วันที่เอกสารเที่ยวรถ: <span className="font-semibold text-gray-700">{trip.dateDisplay || '—'}</span>
                  </div>
                </div>

                {(allEditable103 || canEditPickupDate) && (
                  <div className={`flex flex-col gap-1.5 p-3 rounded-xl border mt-2 ${
                    !tripPickupDueDate && effectiveTripStatus === 'CONFIRMED'
                      ? 'bg-amber-50/90 border-amber-300'
                      : 'bg-blue-50/70 border-blue-100'
                  }`}>
                    <label className={`text-xs font-bold flex items-center justify-between ${
                      !tripPickupDueDate && effectiveTripStatus === 'CONFIRMED' ? 'text-amber-900' : 'text-[#0C447C]'
                    }`}>
                      <span className="flex items-center gap-1.5">
                        <Clock size={13} className={!tripPickupDueDate && effectiveTripStatus === 'CONFIRMED' ? 'text-amber-600' : 'text-[#0C447C]'} />
                        วันนัดรับสินค้าของเที่ยว (Trip Pickup)
                      </span>
                      {tripPickupDueDate && effectiveTripStatus !== 'CONFIRMED' && (
                        <button
                          type="button"
                          disabled={busy || savingPickupDate || !tripLoaded}
                          onClick={() => handleTripPickupDueChange('')}
                          className="text-[11px] font-semibold text-gray-500 hover:text-red-600 underline disabled:opacity-40"
                        >
                          ล้าง
                        </button>
                      )}
                    </label>
                    <ThaiDatePicker
                      value={tripPickupDueDate}
                      onChange={handleTripPickupDueChange}
                      min={bangkokDate()}
                      disabled={busy || savingPickupDate}
                      className="w-full text-xs font-bold border border-blue-200 rounded-lg px-2.5 py-1.5 focus:ring-2 focus:ring-[#0C447C] bg-white text-gray-800"
                    />
                    {!allEditable103 && canEditPickupDate && (
                      <span className="text-[11px] text-gray-600">
                        {tripPickupDueDate
                          ? 'แก้ไขวันนัดรับได้ก่อนรถเข้าชั่ง (แม้จะออก 104 แล้ว)'
                          : '⚠️ ยังไม่กำหนดวันนัดรับ — กำหนดก่อนรถเข้าชั่งเพื่อปิดแจ้งเตือนอัตโนมัติ'}
                      </span>
                    )}
                  </div>
                )}

                {/* Summary Totals: All vs Selected */}
                <div className="mt-1 p-3 bg-gray-50/80 rounded-xl border border-gray-200 space-y-2">
                  <div className="text-xs font-bold text-gray-700 flex items-center justify-between">
                    <span>รวมทั้งเที่ยว ({trip.orders.length} บิล):</span>
                    <span className="text-[#0C447C] tabular-nums">฿{formatMoney(trip.orders.reduce((s, o) => s + (o.lines || []).reduce((ls, l) => ls + (l.qtyTon * l.pricePerTon), 0), 0))}</span>
                  </div>
                  <div className="text-[11px] text-gray-500 flex justify-between">
                    <span>น้ำหนักบรรทุกจริง (ไม่รวมตั๋วคุมล่วงหน้า):</span>
                    <span className="font-semibold text-gray-700 tabular-nums">{formatQty(physicalCargoTon, 2)} ตัน</span>
                  </div>
                  {controlTicketTon > 0 && (
                    <div className="text-[11px] text-purple-700 flex justify-between">
                      <span>ซื้อตั๋วคุมล่วงหน้า (ไม่นับน้ำหนักรถ):</span>
                      <span className="font-semibold tabular-nums">{formatQty(controlTicketTon, 2)} ตัน</span>
                    </div>
                  )}
                  {trip.orders.reduce((s, o) => s + (o.lines || []).reduce((ls, l) => ls + (isFertilizerGiveaway(l) ? Number(l.qtyTon || 0) : 0), 0), 0) > 0 && (
                    <div className="text-[11px] text-emerald-700 flex justify-between">
                      <span>รวมของแถมปุ๋ย (รวมในน้ำหนักรถแล้ว):</span>
                      <span className="font-semibold tabular-nums">{formatQty(trip.orders.reduce((s, o) => s + (o.lines || []).reduce((ls, l) => ls + (isFertilizerGiveaway(l) ? Number(l.qtyTon || 0) : 0), 0), 0), 3)} ตัน</span>
                    </div>
                  )}

                  {allDraft && selectedSoIds.size < trip.orders.length && (
                    <div className="pt-2 border-t border-gray-200 mt-2">
                      <div className="text-xs font-bold text-emerald-700 flex items-center justify-between">
                        <span>ที่เลือกยืนยัน ({selectedSoIds.size} บิล):</span>
                        <span className="tabular-nums">฿{formatMoney(trip.orders.filter(o => o.id != null && selectedSoIds.has(o.id)).reduce((s, o) => s + (o.lines || []).reduce((ls, l) => ls + (l.qtyTon * l.pricePerTon), 0), 0))}</span>
                      </div>
                      <div className="text-[11px] text-emerald-600 flex justify-between">
                        <span>น้ำหนักบรรทุกจริงที่เลือก:</span>
                        <span className="font-semibold tabular-nums">{formatQty(trip.orders.filter(o => o.id != null && selectedSoIds.has(o.id) && !isControlTicketOrder(o)).reduce((s, o) => s + (o.lines || []).reduce((ls, l) => ls + linePhysicalTons(l), 0), 0), 2)} ตัน</span>
                      </div>
                    </div>
                  )}
                </div>

                {isQuoteLocked && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-bold flex items-center gap-2">
                        <FileText size={16} /> {linkedQuoteOrder?.linkedQuoteId ? `รอใบเสนอราคา ${linkedQuoteOrder.linkedQuoteNo || ''} ยืนยัน` : linkedQuoteOrder?.quotationLockReason}
                      </div>
                      {linkedQuoteOrder?.linkedQuoteId && <button
                        type="button"
                        onClick={openLinkedQuotation}
                        className="shrink-0 rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-[#0C447C] border border-amber-200 hover:bg-amber-100"
                      >
                        เปิดใบเสนอราคา
                      </button>}
                    </div>
                    {linkedQuoteOrder?.linkedQuoteRemark && (
                      <div className="mt-2 text-xs text-amber-700 line-clamp-3">{linkedQuoteOrder.linkedQuoteRemark}</div>
                    )}
                    <div className="mt-2 text-xs text-amber-700">ทริปนี้จะอยู่เป็นฉบับร่างจนกว่าใบเสนอราคาจะถูกยืนยัน หรือถูกยกเลิก</div>
                  </div>
                )}

                {/* Bulk Actions for the Trip */}
                <div className="mt-3 pt-3 sm:mt-4 sm:pt-4 border-t border-gray-200 space-y-2 sm:space-y-3">
                  {!hasAnyUnlockRequest && (
                    <div className="flex flex-col gap-2 sm:gap-3">
                      {selectionRequiresMultiCust && !isQuoteLocked && (() => {
                        const latestApp = selectionMatchesServer ? multiCustApproval?.latestApproval : null;
                        const canDecideMultiCust =
                          ['APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'].includes(String(currentUser?.role || '')) &&
                          (['MANAGER', 'ADMIN', 'C_LEVEL'].includes(String(currentUser?.role || '')) || Number(latestApp?.requestedBy) !== Number(currentUser?.id));
                        const isRequester = !!latestApp && Number(latestApp.requestedBy) === Number(currentUser?.id);
                        const boxStyle =
                          effectiveMultiCustStatus === 'APPROVED'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : effectiveMultiCustStatus === 'REJECTED'
                              ? 'bg-red-50 border-red-200 text-red-900'
                              : 'bg-amber-50 border-amber-200 text-amber-950';

                        return (
                          <div className={`rounded-xl border p-3 text-xs space-y-2 ${boxStyle}`}>
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-start gap-2">
                                <Users size={15} className="shrink-0 mt-0.5" />
                                <div>
                                  <div className="font-bold">
                                    ทริปมีลูกค้า {selectedCustKeys.length} ราย (ตั้งแต่ {effectiveMinCust} รายขึ้นไป)
                                  </div>
                                  <div className="text-[11px] opacity-85 mt-0.5">
                                    {effectiveMultiCustStatus === 'APPROVED'
                                      ? 'ได้รับการอนุมัติจากผู้มีอำนาจแล้ว สามารถยืนยันการสั่งซื้อได้'
                                      : effectiveMultiCustStatus === 'PENDING'
                                        ? 'ส่งคำขอแล้ว กำลังรอผู้มีอำนาจอนุมัติพิจารณาก่อนยืนยัน'
                                        : effectiveMultiCustStatus === 'REJECTED'
                                          ? `ถูกปฏิเสธ${latestApp?.approvalNote ? `: ${latestApp.approvalNote}` : ''}`
                                          : multiCustApproval?.isStale && !selectionMatchesServer
                                            ? 'รายชื่อลูกค้าในทริปเปลี่ยน ต้องส่งขออนุมัติใหม่ก่อนยืนยัน'
                                            : 'ต้องส่งขออนุมัติทริปหลายลูกค้าจากผู้มีอำนาจก่อนยืนยันการสั่งซื้อทุกครั้ง'}
                                  </div>
                                </div>
                              </div>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                                effectiveMultiCustStatus === 'APPROVED'
                                  ? 'bg-emerald-600 text-white'
                                  : effectiveMultiCustStatus === 'PENDING'
                                    ? 'bg-amber-500 text-white'
                                    : effectiveMultiCustStatus === 'REJECTED'
                                      ? 'bg-red-600 text-white'
                                      : 'bg-gray-700 text-white'
                              }`}>
                                {effectiveMultiCustStatus === 'APPROVED' ? 'อนุมัติแล้ว'
                                  : effectiveMultiCustStatus === 'PENDING' ? 'รออนุมัติ'
                                  : effectiveMultiCustStatus === 'REJECTED' ? 'ปฏิเสธ'
                                  : 'ต้องขออนุมัติ'}
                              </span>
                            </div>

                            {latestApp?.reasonText && (
                              <div className="text-[11px] bg-white/70 rounded px-2 py-1 border border-black/5">
                                เหตุผลผู้ขอ: <span className="font-semibold">{latestApp.reasonText}</span>
                              </div>
                            )}
                            {latestApp?.approvedByName && (
                              <div className="text-[11px] opacity-80">
                                {effectiveMultiCustStatus === 'APPROVED' ? 'อนุมัติโดย' : 'ปฏิเสธโดย'}: <strong>{latestApp.approvedByName}</strong>
                                {latestApp.approvalNote ? ` (${latestApp.approvalNote})` : ''}
                              </div>
                            )}

                            {(effectiveMultiCustStatus === 'REQUIRED' || effectiveMultiCustStatus === 'REJECTED' || effectiveMultiCustStatus === 'SUPERSEDED') && (
                              <div className="space-y-2 pt-1">
                                {!showMultiCustForm ? (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setShowMultiCustForm(true)}
                                    data-testid="btn-open-multi-cust-request"
                                    className="w-full py-2 px-3 rounded-lg bg-[#0C447C] text-white font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-blue-900 disabled:opacity-50"
                                  >
                                    <Send size={13} /> ส่งขออนุมัติทริปหลายลูกค้า ({selectedCustKeys.length} ราย)
                                  </button>
                                ) : (
                                  <div className="space-y-2 bg-white p-2.5 rounded-lg border border-amber-200">
                                    <textarea
                                      rows={2}
                                      value={multiCustReason}
                                      onChange={e => setMultiCustReason(e.target.value)}
                                      placeholder="ระบุเหตุผลประกอบการรวมทริปหลายลูกค้า (ถ้ามี)..."
                                      className="w-full rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs text-gray-800 focus:border-[#0C447C] outline-none"
                                    />
                                    <div className="flex gap-2">
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={handleRequestMultiCustApproval}
                                        data-testid="btn-submit-multi-cust-request"
                                        className="flex-1 py-1.5 rounded-lg bg-[#0C447C] text-white font-bold text-xs flex items-center justify-center gap-1 hover:bg-blue-900 disabled:opacity-50"
                                      >
                                        <Send size={12} /> ยืนยันส่งขออนุมัติ
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => { setShowMultiCustForm(false); setMultiCustReason(''); }}
                                        className="px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-gray-600 text-xs font-semibold hover:bg-gray-50"
                                      >
                                        ยกเลิก
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}

                            {effectiveMultiCustStatus === 'PENDING' && (
                              <div className="space-y-2 pt-1">
                                <div className="flex flex-wrap gap-2">
                                  {canDecideMultiCust && multiCustApproveMode === null && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => setMultiCustApproveMode('approve')}
                                        className="flex-1 py-1.5 px-2.5 rounded-lg bg-emerald-600 text-white font-bold text-xs flex items-center justify-center gap-1 hover:bg-emerald-700 disabled:opacity-50"
                                      >
                                        <Check size={13} /> อนุมัติ
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => setMultiCustApproveMode('reject')}
                                        className="flex-1 py-1.5 px-2.5 rounded-lg border border-red-300 bg-red-50 text-red-700 font-bold text-xs flex items-center justify-center gap-1 hover:bg-red-100 disabled:opacity-50"
                                      >
                                        <X size={13} /> ปฏิเสธ
                                      </button>
                                    </>
                                  )}
                                  {isRequester && (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={handleCancelMultiCustApproval}
                                      className="py-1.5 px-2.5 rounded-lg border border-gray-300 bg-white text-gray-700 font-semibold text-xs flex items-center gap-1 hover:bg-gray-50 disabled:opacity-50"
                                    >
                                      <Undo2 size={12} /> ถอนคำขอ
                                    </button>
                                  )}
                                </div>

                                {multiCustApproveMode && (
                                  <div className="space-y-1.5 bg-white p-2 rounded-lg border border-gray-200">
                                    <input
                                      type="text"
                                      value={multiCustDecisionNote}
                                      onChange={e => setMultiCustDecisionNote(e.target.value)}
                                      placeholder={multiCustApproveMode === 'reject' ? 'เหตุผลที่ปฏิเสธ (อย่างน้อย 5 ตัวอักษร)...' : 'หมายเหตุการอนุมัติ (ถ้ามี)...'}
                                      className="w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 outline-none focus:border-[#0C447C]"
                                    />
                                    <div className="flex gap-1.5">
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => handleDecideMultiCustApproval(multiCustApproveMode)}
                                        className={`flex-1 py-1.5 rounded text-xs font-bold text-white disabled:opacity-50 ${
                                          multiCustApproveMode === 'approve' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-red-600 hover:bg-red-700'
                                        }`}
                                      >
                                        {multiCustApproveMode === 'approve' ? 'ยืนยันอนุมัติ' : 'ยืนยันปฏิเสธ'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => { setMultiCustApproveMode(null); setMultiCustDecisionNote(''); }}
                                        className="px-2.5 py-1.5 rounded border border-gray-300 text-xs text-gray-600 bg-white hover:bg-gray-50"
                                      >
                                        ยกเลิก
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      {hasDriftedDraftInTrip && (
                        <div
                          data-testid="drifted-draft-banner"
                          className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 space-y-2"
                        >
                          <div className="flex items-start gap-2">
                            <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                            <span className="font-semibold leading-snug">
                              บิลนี้ถูกชั่งน้ำหนักหรือดำเนินการใน WinSpeed แล้ว — ระบบกำลังซิงก์สถานะอัตโนมัติ
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={busy || reloadingTrip}
                            onClick={() => { void handleReloadTripState(); }}
                            className="w-full py-1.5 px-2.5 rounded-lg border border-amber-400 bg-white hover:bg-amber-100 text-amber-900 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
                          >
                            <RefreshCw size={13} className={reloadingTrip ? 'animate-spin' : ''} />
                            <span>{reloadingTrip ? 'กำลังรีโหลดสถานะ...' : 'รีโหลดสถานะ'}</span>
                          </button>
                        </div>
                      )}
                      {(allDraft || hasRelockableBill) && !isQuoteLocked && (() => {
                        const actionableDraftOrders = mergedTripOrders.filter(o => o.status === 'DRAFT' && !isDriftedDraftOrder(o));
                        const selectedOrdersForConfirm = actionableDraftOrders.filter(o => selectedSoIds.has(o.id!));
                        const hasControlTicketToConfirm = selectedOrdersForConfirm.some(isControlTicketOrder) || isControlTicketOnlyTrip;
                        const blockedByControlTicketPerm = hasControlTicketToConfirm && !can('so.control-ticket');
                        const blockedByDriftedDraft = selectedOrdersForConfirm.length === 0 && hasDriftedDraftInTrip;
                        return (
                          <button
                            data-testid="btn-confirm-trip-orders"
                            disabled={busy || selectedOrdersForConfirm.length === 0 || !can('so.confirm') || !isMultiCustApprovedForSelection || blockedByControlTicketPerm || blockedByDriftedDraft}
                            onClick={handleConfirmTripOrders}
                            title={
                              blockedByDriftedDraft
                                ? 'บิลนี้ถูกชั่งน้ำหนักหรือดำเนินการใน WinSpeed แล้ว — ระบบกำลังซิงก์สถานะอัตโนมัติ'
                                : blockedByControlTicketPerm
                                  ? 'ตั๋วคุมต้องให้ผู้มีสิทธิ์ (Counter Sale / ผู้จัดการ) เป็นผู้กดยืนยัน'
                                  : !isMultiCustApprovedForSelection
                                    ? `ต้องได้รับการอนุมัติทริปหลายลูกค้า (>= ${effectiveMinCust} ราย) ก่อนยืนยัน`
                                    : undefined
                            }
                            className="w-full bg-green-600 text-white py-2.5 sm:py-3 rounded-xl font-bold text-sm sm:text-base flex items-center justify-center gap-2 hover:bg-green-700 shadow-sm disabled:opacity-50 transition-colors"
                          >
                            <CheckCircle2 size={18} />{' '}
                            {blockedByControlTicketPerm
                              ? 'รอผู้มีสิทธิ์ตั๋วคุมยืนยัน'
                              : `ยืนยัน ${selectedOrdersForConfirm.length} บิลที่เลือก ${selectedOrdersForConfirm.length < actionableDraftOrders.length ? '(แยกบิลตกค้าง -R)' : 'ทั้งเที่ยว'}`}
                          </button>
                        );
                      })()}
                      {allDraft && !isQuoteLocked && can('quotation.create') && (
                        <div className="rounded-xl border border-blue-100 bg-blue-50 p-2.5 space-y-2">
                          <div className="flex items-center gap-2">
                            <FileText size={15} className="text-[#0C447C]" />
                            <select
                              value={effectiveQuoteDays}
                              onChange={e => setQuoteDays(Number(e.target.value))}
                              className="flex-1 rounded-lg border border-blue-100 bg-white px-2 py-1.5 text-xs font-bold text-[#0C447C] outline-none"
                              disabled={busy || hasDriftedDraftInTrip}
                            >
                              {(hasMaePuiInTrip
                                ? Array.from({ length: Math.min(maePuiMaxDays, 7) }, (_, i) => i + 1).concat(maePuiMaxDays > 7 ? [maePuiMaxDays] : [])
                                : [7, 15, 20, 30, 45]
                              ).map(days => (
                                <option key={days} value={days}>
                                  ยืนราคา +{days} วัน{hasMaePuiInTrip && days === maePuiMaxDays ? ' (สูงสุดกลุ่มแม่ปุ๋ย)' : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                          {hasMaePuiInTrip && (
                            <p className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                              มีสินค้ากลุ่มแม่ปุ๋ย: ยืนราคาได้สูงสุด {maePuiMaxDays} วัน
                            </p>
                          )}
                          <button
                            disabled={busy || hasDriftedDraftInTrip}
                            onClick={handleCreateQuotation}
                            className="w-full bg-white text-[#0C447C] border border-blue-200 py-2 rounded-lg font-bold text-sm flex items-center justify-center gap-2 hover:bg-blue-100 disabled:opacity-50 transition-colors"
                          >
                            <FileText size={16} /> สร้างใบเสนอราคาจากทริป
                          </button>
                        </div>
                      )}
                      {/* picking is the warehouse's job: the server allows WAREHOUSE / ADMIN / C_LEVEL (sales and counter saw the button and got 403) */}
                      {pickingCandidates.length > 0 && ['WAREHOUSE', 'ADMIN', 'C_LEVEL'].includes(String(currentUser?.role || '')) && (
                        <button
                          disabled={busy}
                          onClick={async () => {
                            if (!await appConfirm(`เริ่มรับสินค้าทั้ง ${pickingCandidates.length} บิลในทริปใช่หรือไม่?`)) return;
                            setBusy(true);
                            try {
                              const results = await Promise.all(pickingCandidates.map(o => moveToPicking(o.id!)));
                              const delNos = results.map(r => r.deliveryNo).filter(Boolean);
                              if (delNos.length > 0) {
                                await appAlert(
                                  `เริ่มรับสินค้าเรียบร้อย — ออกใบสั่งขาย (104): ${delNos.join(', ')} และเอกสารลูกหนี้ (202) แล้ว\n\nกรุณาตรวจสอบแผนผังการจัดวางสินค้าบนรถและยืนยันแผนการโหลด`,
                                  'success',
                                );
                              }
                              setVisualLoaderConfig({ markLoaded: false });
                              if (onUpdate) onUpdate();
                            } catch (e: any) {
                              await appAlert('ทำรายการล้มเหลว: ' + (e?.message || 'เกิดข้อผิดพลาด'), 'error');
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="w-full py-2.5 sm:py-3 rounded-xl text-white text-sm sm:text-base font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-2 transition-colors"
                          style={{ background: '#F59E0B' }}
                        >
                          <Package size={18} /> เริ่มรับสินค้า ({pickingCandidates.length} บิล)
                        </button>
                      )}
                      {loadingCandidates.length > 0 && ['WAREHOUSE', 'ADMIN', 'C_LEVEL'].includes(String(currentUser?.role || '')) && (
                        <button
                          disabled={busy}
                          onClick={() => setVisualLoaderConfig({ markLoaded: true })}
                          className="w-full py-2.5 sm:py-3 rounded-xl text-white text-sm sm:text-base font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-2 transition-colors"
                          style={{ background: '#7C3AED' }}
                        >
                          <Package size={18} /> ผังรถ & โหลดสินค้าทั้งทริป ({loadingCandidates.length} บิล)
                        </button>
                      )}
                      {/* shipping: the server allows WAREHOUSE / WEIGHBRIDGE / MANAGER / ADMIN / C_LEVEL (sales saw the button) */}
                      {fallbackShipCandidates.length > 0 && ['WAREHOUSE', 'WEIGHBRIDGE', 'MANAGER', 'ADMIN', 'C_LEVEL'].includes(String(currentUser?.role || '')) && (
                        <button
                          data-testid="btn-trip-ship"
                          disabled={busy}
                          onClick={() => setShipModalConfig({ isOpen: true, soIds: fallbackShipCandidates.map(o => o.id!) })}
                          className="w-full py-2.5 sm:py-3 rounded-xl text-white text-sm sm:text-base font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-2 transition-colors"
                          style={{ background: '#059669' }}
                        >
                          <Truck size={18} /> {shipCandidates.length > 0 ? 'ส่งออกจากตาชั่ง + สร้างไฟล์ WINSpeed' : 'ส่งออก + สร้างไฟล์ WINSpeed'}
                        </button>
                      )}
                    </div>
                  )}
                  
                  {/* Trip-Level Request Actions (For non-draft) */}
                  {!hasAnyUnlockRequest && hasActionableBills && (
                    <div className="flex gap-2 mt-1">
                      <button
                        disabled={busy}
                        onClick={() => setRequestModalConfig({ isOpen: true, type: 'EDIT' })}
                        className="flex-1 py-2 sm:py-2.5 rounded-xl border border-amber-300 text-amber-700 bg-amber-50 hover:bg-amber-100 text-xs sm:text-sm font-bold transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
                      >
                        <AlertTriangle size={14} /> ขอแก้ไขทั้งทริป
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => setRequestModalConfig({ isOpen: true, type: 'CANCEL' })}
                        className="flex-1 py-2 sm:py-2.5 rounded-xl border border-red-300 text-red-600 bg-red-50 hover:bg-red-100 text-xs sm:text-sm font-bold transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
                      >
                        <AlertTriangle size={14} /> ขอยกเลิกทั้งทริป
                      </button>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 mt-1">
                    <button
                      disabled={busy}
                      onClick={() => setIsPrinting(true)}
                      className="py-2.5 rounded-xl border border-gray-300 bg-white text-[#0C447C] hover:bg-blue-50 text-xs sm:text-sm font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <Printer size={15} /> พิมพ์ใบจ่ายของ (4 สี)
                    </button>
                    <button
                      disabled={busy}
                      onClick={() => setSelectedBookingSoId(trip.orders[0]?.id || null)}
                      className="py-2.5 rounded-xl border border-blue-600 bg-blue-50 text-[#0C447C] hover:bg-blue-100 text-xs sm:text-sm font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <FileText size={15} /> พิมพ์ใบสั่งจอง (A4)
                    </button>
                  </div>
                  {(trip.tripId || trip.orders[0]?.tripId) && shouldShowTripWeighSlipButton({ isControlTicketOnlyTrip, weighSlipCount }) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setIsPrintingWeighSlip(true)}
                      data-testid="btn-print-trip-fm-wh-018"
                      className="w-full py-2.5 rounded-xl border border-emerald-600 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 text-xs sm:text-sm font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors mt-1.5"
                    >
                      <Scale size={15} /> พิมพ์ใบชั่ง (FM-WH-018) · {weighSlipCount} ใบ
                    </button>
                  )}
                  
                  {onAddBill && !isQuoteLocked && can('so.create') && (
                    <button
                      disabled={busy}
                      onClick={onAddBill}
                      className="w-full py-2.5 sm:py-3 rounded-xl border-2 border-dashed border-[#0C447C] bg-white text-[#0C447C] hover:bg-[#0C447C] hover:text-white text-sm sm:text-base font-bold shadow-sm disabled:opacity-50 flex items-center justify-center gap-2 transition-colors mt-2"
                    >
                      <Plus size={16} /> เพิ่มบิลใหม่ในทริปนี้
                    </button>
                  )}
                </div>
              </div>
          </div>

          {/* Right Content Pane */}
          <div className="flex-1 overflow-y-auto p-3 sm:p-5 bg-[#F1EFE8] space-y-4">
            
            {/* Unified Compact Load Plan, Item Summary & Warehouse Acknowledgement Section (SO-07) */}
            {isControlTicketOnlyTrip ? (
              <section className="bg-purple-50/70 p-3 sm:p-4 rounded-2xl border border-purple-200 shadow-sm space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <FileText size={18} className="text-purple-700 shrink-0" />
                    <h3 className="font-bold text-purple-900 text-sm sm:text-base">
                      ทริปตั๋วคุม (ไม่ใช้รถบรรทุก)
                    </h3>
                  </div>
                  <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200">
                    ตั๋วคุม {controlTicketTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
                  </span>
                </div>
                <p className="text-xs text-purple-900">
                  ทริปนี้มีเฉพาะรายการตั๋วคุม ไม่ต้องระบุทะเบียนรถ ชนิดรถ วันนัดรับ หรือแผนการจัดของขึ้นรถ
                </p>
                <p className="text-[11px] text-purple-700">
                  กดปุ่ม &quot;ยืนยัน&quot; ด้านซ้าย เพื่อออกใบสั่งจอง (103), อนุมัติ AI, ใบสั่งขาย (104), ตั๋วปุ๋ย และตั้งลูกหนี้ (202) อัตโนมัติ (จากนั้น Post Invoice 107 เมื่อมีการตัดตั๋วขนสินค้า 116)
                </p>
              </section>
            ) : (
            <section className="bg-white p-3 sm:p-4 rounded-2xl border border-gray-200 shadow-sm space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <Truck size={18} className="text-[#0C447C] shrink-0" />
                  <h3 className="font-bold text-gray-800 text-sm sm:text-base">
                    แผนการจัดของขึ้นรถ & การรับทราบของฝ่ายคลัง
                  </h3>
                  <label
                    className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2 py-0.5 rounded-lg border cursor-pointer transition-colors ${
                      isLoadInOrderMode
                        ? 'bg-blue-50 text-[#0C447C] border-blue-200'
                        : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                    }`}
                    title="เปิดเพื่อจัดลำดับโหลดสินค้าขึ้นรถตามรายการของแต่ละบิลในทริปนี้"
                  >
                    <input
                      type="checkbox"
                      checked={isLoadInOrderMode}
                      disabled={busy || isQuoteLocked}
                      onChange={e => {
                        setIsLoadInOrderMode(e.target.checked);
                        if (e.target.checked) setLoadSequenceDirty(true);
                      }}
                      className="w-3.5 h-3.5 rounded text-[#0C447C] focus:ring-[#0C447C]"
                    />
                    <span>ขึ้นของตามลำดับ</span>
                  </label>
                  {isLoadInOrderMode && loadSequenceDirty && (
                    <button
                      type="button"
                      data-testid="btn-save-inline-load-sequence"
                      disabled={busy || savingTruckType}
                      onClick={() => { void handleSaveInlineLoadSequence(false); }}
                      className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold bg-[#0C447C] text-white hover:bg-blue-900 flex items-center gap-1 shadow-xs disabled:opacity-50"
                    >
                      <Check size={12} /> บันทึกลำดับขึ้นของ
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] text-gray-500 font-mono">Revision {loadPlanRevision}</span>
                  <span className={`text-[11px] px-2 py-0.5 rounded-full font-bold border ${
                    loadPlanStatus === 'HOLD'
                      ? 'bg-red-50 text-red-700 border-red-300'
                      : loadPlanStatus === 'WAREHOUSE_ACK'
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                      : loadPlanStatus === 'SALE_CONFIRMED'
                        ? 'bg-amber-50 text-amber-800 border-amber-300'
                        : loadPlanStatus === 'LOADING'
                          ? 'bg-blue-50 text-blue-700 border-blue-300'
                          : 'bg-gray-100 text-gray-600 border-gray-200'
                  }`}>
                    {loadPlanStatus === 'HOLD'
                      ? '🛑 พักการโหลด (HOLD)'
                      : loadPlanStatus === 'WAREHOUSE_ACK'
                      ? '✓ คลังรับทราบแผนแล้ว'
                      : loadPlanStatus === 'SALE_CONFIRMED'
                        ? '⏳ รอคลังรับทราบแผน'
                        : loadPlanStatus === 'LOADING'
                          ? '🚚 กำลังโหลดสินค้า'
                          : loadPlanStatus === 'COMPLETED'
                            ? '✓ โหลดเสร็จสิ้น'
                            : 'แบบร่าง'}
                  </span>
                  {Boolean((trip as any)?.tripId || (trip.orders[0] as any)?.tripId) && (
                    <button
                      type="button"
                      data-testid="btn-open-visual-truck-loader"
                      disabled={busy}
                      onClick={() => setVisualLoaderConfig({ markLoaded: false })}
                      className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold border border-blue-300 bg-blue-50 text-[#0C447C] hover:bg-blue-100 flex items-center gap-1"
                    >
                      <Truck size={12} /> ผังรถ / ยืนยันแผนโหลด
                    </button>
                  )}
                  {canSubmitPlan && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        let effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
                        if (!effectiveTripId) return;
                        setBusy(true);
                        try {
                          const res = await submitTripPlan(effectiveTripId);
                          setLoadPlanStatus(res.loadPlanStatus);
                          setLoadPlanRevision(res.loadPlanRevision);
                          await appAlert(res.message || 'ส่งแผนการโหลดให้ฝ่ายคลังสำเร็จ', 'success');
                          if (onUpdate) onUpdate();
                        } catch (err: any) {
                          await appAlert('ส่งแผนการโหลดล้มเหลว: ' + err.message, 'error');
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold bg-[#0C447C] text-white hover:bg-[#082E54] flex items-center gap-1 shadow-xs"
                    >
                      <Send size={12} /> ส่งแผนโหลดให้คลัง
                    </button>
                  )}
                </div>
              </div>

              {/* Re-acknowledgement alert banner */}
              {loadPlanStatus === 'SALE_CONFIRMED' && (
                <div data-testid="load-plan-reack-alert" className="px-3 py-2 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2 text-amber-900 text-xs">
                  <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold">แผนจัดของถูกแก้ไขโดยฝ่ายขาย — ต้องให้ฝ่ายคลังรับทราบใหม่ (Revision {loadPlanRevision})</span>
                    <p className="text-amber-700 text-[11px]">ฝ่ายคลังต้องตรวจสอบลำดับการขึ้นของและการแบ่งสัดส่วนแม่-ลูกก่อนเริ่มรับสินค้า</p>
                  </div>
                </div>
              )}

              {/* Compact Capacity info banner & Warehouse Truck Type Confirmation */}
              {capacityInfo && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-blue-50/60 rounded-xl border border-blue-100 text-xs text-[#0C447C]">
                  <div className="flex flex-wrap items-center gap-2">
                    <div>
                      <span className="font-bold">พิกัดรถ: </span>
                      <span>{capacityInfo.truckTypeName || 'ยังไม่ระบุชนิดรถ'}</span>
                      {capacityInfo.maxWeightMain != null && (
                        <span className="ml-1 text-gray-600">
                          {Number(capacityInfo.maxWeightTrailer || 0) > 0
                            ? `(ตัวแม่ ${capacityInfo.maxWeightMain} ตัน + ตัวลูก ${capacityInfo.maxWeightTrailer} ตัน = พิกัดบรรทุก ${capacityInfo.ratedCapacityTon} ตัน)`
                            : `(พิกัดบรรทุก ${capacityInfo.maxWeightMain} ตัน)`}
                        </span>
                      )}
                    </div>
                    <span className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                      (capacityInfo.status === 'VERIFIED' || capacityInfo.truckTypeVerifiedByWarehouse || Boolean(warehouseAckAt))
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}>
                      {(capacityInfo.status === 'VERIFIED' || capacityInfo.truckTypeVerifiedByWarehouse || Boolean(warehouseAckAt))
                        ? 'ยืนยันชนิดรถแล้ว'
                        : 'รอยืนยันชนิดรถโดยคลังสินค้า'}
                    </span>
                  </div>

                  {capacityInfo.status !== 'VERIFIED' && (allEditable103 || isWarehouseOrElevated) && (
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1 text-amber-800 font-semibold text-[11px]">
                        <AlertTriangle size={13} className="shrink-0 text-amber-600" />
                        <span>ยังไม่ได้ยืนยันชนิดรถ — เลือกชนิดรถตามพิกัดกฎหมาย (บันทึกอัตโนมัติ):</span>
                      </div>
                      <select
                        data-testid="warehouse-confirm-truck-type"
                        disabled={busy || savingTruckType}
                        value={warehouseTruckTypeId}
                        onChange={e => { void handleInlineTruckTypeChange(e.target.value); }}
                        className="border border-amber-300 rounded-lg px-2 py-1 text-xs font-bold bg-white text-gray-800 focus:border-[#0C447C] outline-none disabled:opacity-60"
                      >
                        <option value="">-- เลือกชนิดรถ --</option>
                        {truckTypesList.map(t => (
                          <option key={t.Id} value={String(t.Id)}>
                            {t.Name} (แม่ {t.MaxWeightMain || 0}t{t.MaxWeightTrailer ? ` + ลูก ${t.MaxWeightTrailer}t` : ''})
                          </option>
                        ))}
                      </select>
                      {savingTruckType && (
                        <span className="text-[10px] font-semibold text-[#0C447C]">กำลังบันทึก...</span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Unified Compact Table of Load Plan & Item Summary */}
              {displayPlanLines.length > 0 && (() => {
                const isWarehouseConfirmedPlan = Boolean(
                  warehouseAckAt || ['WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(loadPlanStatus),
                );
                const isVerifiedType = Boolean(
                  capacityInfo?.status === 'VERIFIED' ||
                  capacityInfo?.truckTypeVerifiedByWarehouse ||
                  warehouseAckAt,
                );
                const isTrailerTruck = capacityInfo ? Number(capacityInfo.maxWeightTrailer || 0) > 0 : true;
                const hideSplitCols = isVerifiedType && !isTrailerTruck;
                const anySplitSpecified = Boolean(
                  displayPlanLines.some((r: any) => Boolean(r.splitSpecified) || Number(r.split?.childQty || 0) > 0) ||
                  trip.orders.some(o => Boolean((o as any).splitSpecified)),
                );
                const splitPill = isWarehouseConfirmedPlan
                  ? { label: 'ยืนยันตามแผนโหลดคลัง', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
                  : anySplitSpecified
                    ? { label: 'ฝ่ายขายระบุแม่–ลูก', cls: 'bg-indigo-100 text-indigo-800 border-indigo-200' }
                    : { label: 'ยังไม่ระบุแม่–ลูก (รอคลังจัดโหลด)', cls: 'bg-slate-100 text-slate-600 border-slate-200' };

                return (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span
                      data-testid="trip-summary-split-status-pill"
                      className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-bold ${splitPill.cls}`}
                    >
                      {splitPill.label}
                    </span>
                    {!isWarehouseConfirmedPlan && !anySplitSpecified && (
                      <span className="text-[11px] text-gray-500">
                        ฝ่ายขายไม่ได้ระบุน้ำหนักแยกตัวแม่–ตัวลูก (คลังจะจัดวางตอนยืนยันโหลด)
                      </span>
                    )}
                  </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border border-gray-100 rounded-xl overflow-hidden">
                    <thead className="bg-gray-50 text-gray-600 font-bold border-b border-gray-200">
                      <tr>
                        <th className="py-1.5 px-2 text-center w-20">ลำดับ</th>
                        <th className="py-1.5 px-2">เอกสาร</th>
                        <th className="py-1.5 px-2">สินค้า / รหัสสินค้า</th>
                        {!hideSplitCols && <th className="py-1.5 px-2 text-right">ตัวแม่ (ตัน)</th>}
                        {!hideSplitCols && <th className="py-1.5 px-2 text-right">ตัวลูก (ตัน)</th>}
                        <th className="py-1.5 px-2 text-right">{hideSplitCols ? 'น้ำหนักรวม (ตัน)' : 'รวม (ตัน)'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {displayPlanLines.map((row, idx) => {
                        const rowHasExplicitSplit = Boolean(row.splitSpecified || Number(row.split?.childQty || 0) > 0);
                        const isRowPieceGw = Boolean(row.isGiveaway && !row.isFertilizerGiveaway);
                        const showRowSplitNumbers = !isRowPieceGw && (isWarehouseConfirmedPlan || rowHasExplicitSplit);
                        return (
                        <tr
                          key={`${row.memberKind || 'ROW'}-${row.memberId}-${row.listNo || idx}`}
                          draggable={isLoadInOrderMode && !busy && !isQuoteLocked}
                          onDragStart={e => {
                            if (!isLoadInOrderMode) return;
                            setDraggedPlanIdx(idx);
                            e.dataTransfer.effectAllowed = 'move';
                          }}
                          onDragOver={e => {
                            if (isLoadInOrderMode) e.preventDefault();
                          }}
                          onDrop={e => {
                            if (!isLoadInOrderMode) return;
                            e.preventDefault();
                            if (draggedPlanIdx !== null && draggedPlanIdx !== idx) {
                              movePlanLine(draggedPlanIdx, idx);
                            }
                            setDraggedPlanIdx(null);
                          }}
                          className={`hover:bg-gray-50/70 transition-colors ${
                            draggedPlanIdx === idx ? 'bg-blue-50/60 opacity-60' : row.isGiveaway ? 'bg-amber-50/30' : ''
                          }`}
                        >
                          <td className="py-1.5 px-2 text-center font-mono font-bold text-gray-700">
                            <div className="inline-flex items-center justify-center gap-1">
                              {isLoadInOrderMode && (
                                <GripVertical size={13} className="text-gray-400 cursor-grab active:cursor-grabbing shrink-0" />
                              )}
                              <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] ${
                                isLoadInOrderMode ? 'bg-blue-100 text-[#0C447C]' : 'text-gray-700'
                              }`}>
                                {idx + 1}
                              </span>
                              {isLoadInOrderMode && displayPlanLines.length > 1 && (
                                <span className="inline-flex flex-col -my-1">
                                  <button
                                    type="button"
                                    disabled={busy || idx === 0}
                                    onClick={() => movePlanLine(idx, idx - 1)}
                                    title="เลื่อนขึ้น"
                                    className="text-gray-400 hover:text-[#0C447C] disabled:opacity-25 p-0.2"
                                  >
                                    <ArrowUp size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy || idx === displayPlanLines.length - 1}
                                    onClick={() => movePlanLine(idx, idx + 1)}
                                    title="เลื่อนลง"
                                    className="text-gray-400 hover:text-[#0C447C] disabled:opacity-25 p-0.2"
                                  >
                                    <ArrowDown size={11} />
                                  </button>
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-1.5 px-2 font-mono text-[#0C447C] font-semibold whitespace-nowrap">
                            <span>{row.docuNo || `#${row.memberId}`}</span>
                            {row.preSling && (
                              <span className="ml-1 text-[9px] font-sans bg-emerald-50 text-emerald-700 border border-emerald-200 px-1 py-0.2 rounded font-bold">
                                Pre-Sling
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-2 text-gray-800">
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <span className="font-semibold text-gray-900">{row.goodName}</span>
                              {row.goodCode && (
                                <span className="text-[10px] font-mono text-gray-400">{row.goodCode}</span>
                              )}
                              {row.isGiveaway && (
                                <span className="text-[9px] text-amber-700 font-bold bg-amber-100 px-1.5 py-0.2 rounded">
                                  ของแถม
                                </span>
                              )}
                            </div>
                          </td>
                          {!hideSplitCols && (
                            <td className="py-1.5 px-2 text-right font-mono text-gray-700 whitespace-nowrap tabular-nums">
                              {showRowSplitNumbers && row.split?.masterQty != null
                                ? formatQty(row.split.masterQty, 2)
                                : <span className="text-gray-400">—</span>}
                            </td>
                          )}
                          {!hideSplitCols && (
                            <td className="py-1.5 px-2 text-right font-mono text-gray-700 whitespace-nowrap tabular-nums">
                              {showRowSplitNumbers && row.split?.childQty != null
                                ? formatQty(row.split.childQty, 2)
                                : <span className="text-gray-400">—</span>}
                            </td>
                          )}
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            {row.isGiveaway && !row.isFertilizerGiveaway ? (
                              <span className="font-mono font-bold text-amber-700 tabular-nums">
                                {formatGiveawayQty(row)}
                              </span>
                            ) : (
                              <div className="inline-flex items-baseline gap-1.5">
                                <span className={`font-mono font-bold tabular-nums ${row.isGiveaway ? 'text-emerald-700' : 'text-[#0C447C]'}`}>
                                  {formatQty(row.qtyTon || 0, 3)}
                                </span>
                                {row.qtyBag > 0 && (
                                  <span className="text-[10px] text-gray-500 font-medium tabular-nums">
                                    ({formatNumber(row.qtyBag, 0)} กระสอบ)
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                </div>
                );
              })()}

              {/* Compact Summary & Warehouse Action Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-gray-600">
                  <span className="font-semibold text-gray-700">
                    รวมต้องโหลด: <strong className="text-[#0C447C]">{sortedItems.filter(i => !i.isGiveaway || i.isFertilizerGiveaway).reduce((s, i) => s + i.qtyTon, 0).toLocaleString('th-TH', { maximumFractionDigits: 3 })} ตัน</strong>
                    {' '}({sortedItems.filter(i => !i.isGiveaway || i.isFertilizerGiveaway).reduce((s, i) => s + i.qtyBag, 0).toLocaleString()} กระสอบ)
                  </span>
                  {controlTicketTon > 0 && (
                    <span className="text-[11px] px-2 py-0.5 rounded-md bg-purple-50 border border-purple-200 text-purple-800 font-semibold">
                      ไม่รวมตั๋วคุมล่วงหน้า {controlTicketTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
                    </span>
                  )}
                  {sortedItems.length < displayPlanLines.length && (
                    <div className="flex flex-wrap items-center gap-1">
                      {sortedItems.map((item, i) => {
                        const isPieceItem = item.isGiveaway && !item.isFertilizerGiveaway;
                        return (
                          <span
                            key={i}
                            className={`text-[10px] px-2 py-0.5 rounded-md border font-medium ${
                              item.isGiveaway ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-gray-50 border-gray-200 text-gray-700'
                            }`}
                          >
                            {item.goodName}: <strong>{item.qtyTon.toLocaleString('th-TH', { maximumFractionDigits: 3 })} {isPieceItem ? item.giveawayUnit : 'ตัน'}</strong>
                            {!isPieceItem && item.qtyBag > 0 ? ` (${item.qtyBag.toLocaleString()} กระสอบ)` : ''}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {warehouseAckAt && (
                    <span className="text-gray-500">คลังรับทราบล่าสุดเมื่อ: {formatThaiDate(warehouseAckAt, true)}</span>
                  )}
                </div>
                {isWarehouseOrElevated && loadPlanStatus === 'SALE_CONFIRMED' && (
                  <button
                    type="button"
                    data-testid="btn-warehouse-ack-loadplan"
                    disabled={busy}
                    onClick={handleWarehouseAck}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50"
                  >
                    <CheckCircle2 size={15} />
                    คลังรับทราบแผนจัดของ (Revision {loadPlanRevision})
                  </button>
                )}
              </div>
            </section>
            )}

            {/* Individual Bills */}
            <section>
              <h3 className="font-bold text-gray-800 mb-3 flex items-center gap-2">
                <FileText size={18} className="text-gray-500" /> รายการเอกสาร ({trip.orders.length} ใบ)
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 items-start">
                {mergedTripOrders.map(order => {
                  const isDriftedDraft = isDriftedDraftOrder(order);
                  const pendingReq = unlockRequests.find(r => r.SoId === order.id);
                  const isShippedOrImported = ['SHIPPED', 'IMPORTED', 'CANCELLED'].includes(order.status);
                  
                  const totalTon = (order.lines || []).reduce((sum, l) => sum + linePhysicalTons(l), 0);
                  const totalGiveaways = (order.lines || []).filter(l => l.isGiveaway && !isPhysicalCargoLine(l)).reduce((sum, l) => sum + giveawayPieces(l), 0);
                  const totalGrossAmt = (order.lines || []).reduce((sum, l) => sum + ((l.qtyTon * (l.pricePerTon != null ? l.pricePerTon : l.netPricePerTon)) || 0), 0);
                  const totalNetAmt = (order.lines || []).reduce((sum, l) => sum + ((l.qtyTon * l.netPricePerTon) || 0), 0);
                  const hasTicket = (order.lines || []).some(l => l.isControlTicketDrawn);
                  
                  const rebateDiscount = 0;
                  const totalNetPayable = totalGrossAmt;
                  
                  return (
                    <div key={order.id} className={`border rounded-xl shadow-sm flex flex-col ${isControlTicketPlate(order.truckPlate) ? 'border-purple-200 bg-purple-50' : 'border-gray-200 bg-white'}`}>
                      <div className="p-3 sm:p-4 relative flex flex-col flex-1">
                        <div className="flex justify-between items-start mb-2">
                          <div className={`font-bold text-sm font-mono flex items-center gap-1.5 ${isControlTicketPlate(order.truckPlate) ? 'text-purple-800' : 'text-[#0C447C]'}`}>
                            {order.status === 'DRAFT' && !isQuoteLocked && (
                              <input
                                type="checkbox"
                                disabled={busy || isDriftedDraft}
                                checked={!isDriftedDraft && selectedSoIds.has(order.id!)}
                                onChange={() => {
                                  if (isDriftedDraft) return;
                                  setSelectedSoIds(prev => {
                                    const next = new Set(prev);
                                    if (next.has(order.id!)) next.delete(order.id!);
                                    else next.add(order.id!);
                                    return next;
                                  });
                                }}
                                className="w-4 h-4 rounded text-[#0C447C] focus:ring-[#0C447C] cursor-pointer mr-1 disabled:opacity-40 disabled:cursor-not-allowed"
                              />
                            )}
                            <FileText size={16} />
                            <span>{order.wfRef || (order as any).docuNo || (order as any).importedDocuNo || `#${order.id}`}<DocumentDate date={order.docuDate} draftDate={order.createdAt} isDraft={order.docuType === 0}/></span>
                            {isPromoZeroOrder(order) ? (
                              <span
                                data-testid={`promo-zero-badge-${order.id}`}
                                className="text-[10px] bg-purple-100 text-purple-800 border border-purple-200 px-1.5 py-0.5 rounded font-bold"
                                title={order.truckPlate || undefined}
                              >
                                ตั๋วคุมส่งเสริมการขาย (0 บาท)
                              </span>
                            ) : isControlTicketOrder(order) && (
                              <span className="text-[10px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-bold">{order.truckPlate || 'ตั๋วคุม'}</span>
                            )}
                            {pendingReq && <ShieldAlert size={14} className="text-red-500" />}
                          </div>
                          <div className="flex flex-col items-end gap-1">
                            <div className="flex items-center gap-1.5">
                              {order.custId && !isControlTicketPlate(order.truckPlate) && order.status !== 'CANCELLED' && (
                                <button
                                  type="button"
                                  data-testid={`btn-bill-truck-picker-${order.id}`}
                                  disabled={busy || savingTruck || isQuoteLocked || !tripLoaded || !allEditable103}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    openTruckPickerForOrder(order);
                                  }}
                                  className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-100 hover:bg-blue-200 text-[#0C447C] font-bold text-[11px] border border-blue-200 transition-colors shrink-0 shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                                  title={
                                    isQuoteLocked
                                      ? 'ต้องยืนยันหรือยกเลิกใบเสนอราคาก่อน'
                                      : !allEditable103
                                        ? 'เปลี่ยนรถได้เฉพาะเอกสาร 103 ที่ยังไม่ออกใบสั่งขาย (104)'
                                        : 'เลือกรถที่ลูกค้ารายนี้เคยใช้ขนส่ง (หรือระบุคันใหม่)'
                                  }
                                >
                                  <Truck size={13} className="text-[#0C447C]" />
                                  <span>เลือกรถ</span>
                                </button>
                              )}
                              <div className={`text-[9px] font-bold px-2 py-0.5 rounded-full border ${SO_STATUS_META[order.status]?.badgeClass || 'bg-gray-100 text-gray-600 border-gray-200'}`}>
                                {soStatusLabel(displayStatus(order))}
                              </div>
                              {(() => {
                                const trace = serverOrderTraceById[String(order.id ?? '')];
                                const salesUserId = trace?.salesUserId ?? order.salesUserId ?? null;
                                const salesName = trace?.salesName ?? order.salesName ?? null;
                                const customerPrimarySalesName = trace?.customerPrimarySalesName ?? order.customerPrimarySalesName ?? null;
                                const empIdSource = trace?.empIdSource ?? order.empIdSource ?? null;
                                const createdByUserId = trace?.createdByUserId ?? order.createdByUserId ?? order.enteredByUserId ?? order.createdBy ?? null;
                                const createdByName = trace?.createdByName ?? order.createdByName ?? null;
                                const createdByActorName = trace?.createdByActorName ?? order.createdByActorName ?? null;
                                const createdAt = trace?.createdAt ?? order.createdAt ?? null;
                                const updatedByUserId = trace?.updatedByUserId ?? order.updatedByUserId ?? order.updatedBy ?? null;
                                const updatedByName = trace?.updatedByName ?? order.updatedByName ?? null;
                                const updatedByActorName = trace?.updatedByActorName ?? order.updatedByActorName ?? null;
                                const updatedAt = trace?.updatedAt ?? order.updatedAt ?? null;
                                return (
                                  <RecordTracePopover
                                    mode="bill"
                                    align="right"
                                    salesUserId={salesUserId}
                                    salesName={salesName}
                                    customerPrimarySalesName={customerPrimarySalesName}
                                    empIdSource={empIdSource}
                                    createdByUserId={createdByUserId}
                                    createdByName={createdByName}
                                    createdByActorName={createdByActorName}
                                    createdAt={createdAt}
                                    updatedByUserId={updatedByUserId}
                                    updatedByName={updatedByName}
                                    updatedByActorName={updatedByActorName}
                                    updatedAt={updatedAt}
                                  />
                                );
                              })()}
                            </div>
                            {/* which WinSpeed document this bill has reached: 103, 104 and tickets, 116, 107 */}
                            <DocStageChip stage={order.docStage} className="items-end" />
                            {order.wghdStatus != null && (
                              <span
                                className={`inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                  order.wghdStatus === 3
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : order.wghdStatus === 2
                                      ? 'bg-purple-50 text-purple-700 border-purple-200'
                                      : 'bg-amber-50 text-amber-800 border-amber-200'
                                }`}
                              >
                                ตาชั่ง: {order.wghdStatus === 2 ? 'ชั่งเข้าแล้ว · กำลังโหลด' : (order.wghdStatusText || 'กำลังชั่ง')}
                                {order.wghdMoveBill ? ` · เที่ยว ${order.wghdMoveBill}` : ''}
                              </span>
                            )}
                            {(order as any).requiresPriceApproval && (
                              <div>
                                {(order as any).priceApprovalStatus === 'APPROVED' ? (
                                  <span className="text-[9px] bg-emerald-50 text-emerald-700 border border-emerald-300 px-1.5 py-0.5 rounded-full font-bold">✓ อนุมัติราคาแล้ว</span>
                                ) : (order as any).priceApprovalStatus === 'REJECTED' ? (
                                  <span className="text-[9px] bg-red-50 text-red-700 border border-red-300 px-1.5 py-0.5 rounded-full font-bold">✗ ปฏิเสธราคา</span>
                                ) : (
                                  <span className="text-[9px] bg-amber-50 text-amber-800 border border-amber-300 px-1.5 py-0.5 rounded-full font-bold">⏳ รออนุมัติราคา</span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="space-y-1 mb-2 text-xs">
                          <div className="text-gray-600 font-medium truncate" title={order.custName}>
                            ลูกค้า: <span className="font-semibold text-gray-800">{(order.custCode || serverCustCodeByOrderId[String(order.id ?? '')] || order.custId) ? `[${order.custCode || serverCustCodeByOrderId[String(order.id ?? '')] || order.custId}] ` : ''}{order.custName || '-'}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-gray-500">
                            <div>
                              เครดิต: <span className="font-semibold text-gray-700">{(order as any).creditDays != null ? `${(order as any).creditDays} วัน` : '-'}</span>
                            </div>
                            {(() => {
                              const trace = serverOrderTraceById[String(order.id ?? '')];
                              const salesName = trace?.salesName ?? order.salesName ?? null;
                              const salesUserId = trace?.salesUserId ?? order.salesUserId ?? null;
                              const createdByUserId = trace?.createdByUserId ?? order.createdByUserId ?? order.enteredByUserId ?? order.createdBy ?? null;
                              const createdByName = trace?.createdByName ?? order.createdByName ?? null;
                              return (
                                <SaleOwnerBadge
                                  salesName={salesName}
                                  variant="inline"
                                  createdOnBehalf={isCreatedOnBehalf(salesUserId, createdByUserId, salesName, createdByName)}
                                />
                              );
                            })()}
                          </div>
                        </div>
                        
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mb-2 bg-gray-50/80 p-2 rounded-lg border border-gray-100">
                          <div className="flex items-baseline gap-1">
                            <span className="text-[10px] text-gray-500">สินค้า:</span>
                            <span className="text-xs font-bold text-gray-900">{totalTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })}<span className="text-[9px] font-normal text-gray-500 ml-0.5">ตัน</span></span>
                          </div>
                          <div className="flex items-baseline gap-1">
                            <span className="text-[10px] text-gray-500">แถม:</span>
                            <span className="text-xs font-bold text-amber-600">{totalGiveaways.toLocaleString('th-TH')}<span className="text-[9px] font-normal text-amber-600/70 ml-0.5">ชิ้น</span></span>
                          </div>
                          <div className="flex items-baseline gap-1">
                            <span className="text-[10px] text-gray-500">มูลค่า:</span>
                            <span className="text-xs font-bold text-blue-700 tabular-nums">฿{formatMoney(totalGrossAmt)}</span>
                            {totalNetAmt > 0 && totalNetAmt !== totalGrossAmt && (
                              <span className="text-[10px] text-gray-500 font-normal ml-0.5 tabular-nums">
                                (สุทธิ ฿{formatMoney(totalNetAmt)})
                              </span>
                            )}
                          </div>
                          {hasTicket && (
                            <div className="flex items-baseline gap-1 ml-auto">
                              <span className="text-[9px] bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded font-bold">มีเบิก AI</span>
                            </div>
                          )}
                        </div>

                        {/* Actions: Direct edit & cancel for any DocuType 103 bill (DRAFT, PENDING_APPROVAL, CONFIRMED before 104) */}
                        {isDriftedDraft ? (
                          <div className="mt-auto pt-2 border-t border-amber-200 text-[11px] font-semibold text-amber-800 bg-amber-50/70 rounded px-2 py-1.5">
                            ถูกชั่งน้ำหนัก/ดำเนินการใน WinSpeed แล้ว · รอซิงก์อัตโนมัติ
                          </div>
                        ) : isDirectEditable103(order) && !isQuoteLocked && (
                          <div className="flex gap-2 mt-auto pt-2 border-t border-gray-100">
                            <button
                              disabled={busy || !can('so.cancel') || isDriftedDraft}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setCancelModalConfig({ isOpen: true, order });
                              }}
                              className="flex-1 py-1.5 rounded border border-red-200 text-red-600 text-[11px] font-medium hover:bg-red-50 disabled:opacity-50"
                            >
                              ยกเลิกบิล
                            </button>
                            {onEditBill && can('so.edit') && (
                              <button
                                disabled={busy || isDriftedDraft}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onEditBill(order.id!);
                                }}
                                className="flex-1 py-1.5 rounded border border-[#0C447C] text-[#0C447C] bg-blue-50 text-[11px] font-bold hover:bg-blue-100 disabled:opacity-50"
                              >
                                แก้ไขบิล
                              </button>
                            )}
                          </div>
                        )}
                        {!isShippedOrImported && pendingReq && (
                           <div className="mt-2 pt-2 border-t border-gray-100 text-center">
                              <span className="text-[10px] font-bold text-red-600 bg-red-50 px-2 py-1 rounded border border-red-100">
                                กำลังรออนุมัติปลดล็อก...
                              </span>
                           </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
            
          </div>
          </div>
        </div>
      </div>

      <SOCancelDeleteModal
        isOpen={cancelModalConfig.isOpen}
        mode="CANCEL"
        targetTitle={cancelModalConfig.order?.wfRef || (cancelModalConfig.order?.id ? `บิล #${cancelModalConfig.order.id}` : 'บิล')}
        onClose={() => setCancelModalConfig({ isOpen: false, order: null })}
        onConfirm={async (reasonCode, reasonText) => {
          if (!cancelModalConfig.order?.id) return;
          await doAction(() => cancelSO(cancelModalConfig.order!.id!, { reasonCode, reasonText }));
        }}
      />

      {(() => {
        const actionableOrders = trip.orders.filter(o => !isDirectEditable103(o) && ['CONFIRMED', 'PICKING', 'LOADED', 'IMPORTED'].includes(o.status) && o.id);
        const firstOrder = actionableOrders[0] || null;
        return (
          <EditRequestModal
            isOpen={requestModalConfig.isOpen && Boolean(firstOrder)}
            soid={firstOrder?.id ?? null}
            extraSoids={actionableOrders.slice(1).map(o => o.id!)}
            wfRef={trip.orders.map(o => o.wfRef).join(', ')}
            deliveryNo={firstOrder?.deliveryNo}
            initialType={requestModalConfig.type}
            onClose={() => setRequestModalConfig({ isOpen: false, type: 'EDIT' })}
            onSubmitted={async (res) => {
              await appAlert(res.message, 'success');
              onUpdate?.();
            }}
          />
        );
      })()}

      <TripSetupModal
        isOpen={isEditTripOpen}
        onClose={() => setIsEditTripOpen(false)}
        initialData={{
          tripId: trip.tripId || trip.orders[0]?.tripId,
          orderIds: (trip.tripId || trip.orders[0]?.tripId) ? undefined : trip.orders.map(o => o.id!).filter(Boolean),
          expectedRevision: tripRevision,
          truckPlate: serverPlate,
          truckTypeId: warehouseTruckTypeId || capacityInfo?.truckTypeId || '',
          deliveryDate: tripPickupDueDate,
          pickupDueDate: tripPickupDueDate || null,
          pSling: tripPreSling,
          loadInOrder: trip.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence && Number(l.loadSequence) > 0)),
          remark: tripRemark,
          customerIds: Array.from(new Set(trip.orders.map(o => String(o.custId || '')).filter(Boolean))),
        }}
        onConfirm={handleEditTripMetadata}
      />

      {isPrinting && (
        <PaperDocModal
          soIds={trip.orders.map(o => o.id!)}
          onClose={() => setIsPrinting(false)}
        />
      )}

      {isSequencerOpen && (
        <LoadSequencer
          isOpen={isSequencerOpen}
          onClose={() => setIsSequencerOpen(false)}
          tripOrders={trip.orders.filter(o => o.status === 'DRAFT' && selectedSoIds.has(o.id!))}
          onConfirm={async (sequencedLines) => {
             setIsSequencerOpen(false);
             const draftOrders = trip.orders.filter(o => o.status === 'DRAFT');
             const selectedOrders = draftOrders.filter(o => selectedSoIds.has(o.id!));
             const effectiveTripId = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
             
             await proceedConfirmTrip(effectiveTripId, selectedOrders, sequencedLines);
          }}
        />
      )}

      {selectedBookingSoId && (
        <SOBookingDocModal
          soId={selectedBookingSoId}
          soIds={trip.orders.map(o => o.id!)}
          onClose={() => setSelectedBookingSoId(null)}
        />
      )}

      {isPrintingWeighSlip && (trip.tripId || trip.orders[0]?.tripId) && (
        <FmWh018WeighSlipModal
          tripId={(trip.tripId || trip.orders[0]?.tripId)!}
          tripCode={trip.tripCode}
          onClose={() => setIsPrintingWeighSlip(false)}
        />
      )}

      <QuickShipModal
        isOpen={shipModalConfig.isOpen}
        onClose={() => setShipModalConfig({ isOpen: false, soIds: [] })}
        soIds={shipModalConfig.soIds}
        onSuccess={() => {
          setShipModalConfig({ isOpen: false, soIds: [] });
          if (onUpdate) onUpdate();
        }}
      />

      {truckPickerOrder && (() => {
        const pickerCustCode = truckPickerOrder.custCode || serverCustCodeByOrderId[String(truckPickerOrder.id ?? '')] || truckPickerOrder.custId;
        const trimmedTruckQuery = newTruckPlateInput.trim();
        const filteredCustomerTrucks = filterTruckPlates(customerTrucks, newTruckPlateInput);
        const closeTruckPicker = () => {
          if (savingTruck) return;
          setNewTruckPlateInput('');
          setTruckPickerOrder(null);
        };
        return (
        <div
          className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-4 backdrop-blur-xs"
          onClick={closeTruckPicker}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-hidden border border-gray-100 flex flex-col animate-in fade-in zoom-in-95 duration-150"
            onClick={e => e.stopPropagation()}
          >
            <div className="p-4 border-b border-gray-100 flex items-center justify-between bg-blue-50 shrink-0">
              <div className="flex items-center gap-2">
                <Truck className="w-5 h-5 text-[#0C447C]" />
                <h3 className="font-bold text-[#0C447C] text-sm">
                  เลือกรถขนส่งสำหรับลูกค้า [{pickerCustCode}]
                </h3>
              </div>
              <button
                type="button"
                disabled={savingTruck}
                onClick={closeTruckPicker}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg disabled:opacity-40"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 space-y-4 overflow-y-auto">
              {truckPickerOrder.custName && (
                <div className="text-xs text-gray-500">
                  ลูกค้า: <span className="font-semibold text-gray-800">{truckPickerOrder.custName}</span>
                  {serverPlate && (
                    <span className="ml-2 text-[#0C447C] font-semibold">· รถปัจจุบัน: {serverPlate}</span>
                  )}
                </div>
              )}

              <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5 font-medium">
                <AlertTriangle size={13} className="shrink-0 text-amber-600" />
                <span>การเปลี่ยนรถจะมีผลกับบิลทุกใบในเที่ยวรถนี้ทันที</span>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">
                  ค้นหาหรือระบุทะเบียนรถ
                </label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <input
                      type="text"
                      placeholder="พิมพ์ค้นหาทะเบียน หรือระบุทะเบียนใหม่ เช่น 71-2467"
                      value={newTruckPlateInput}
                      disabled={savingTruck}
                      onChange={e => setNewTruckPlateInput(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && trimmedTruckQuery) {
                          applyTripTruckPlate(trimmedTruckQuery, warehouseTruckTypeId);
                        }
                      }}
                      className="w-full border border-gray-300 rounded-lg pl-3 pr-7 py-1.5 text-xs font-bold focus:border-[#0C447C] outline-none"
                    />
                    {newTruckPlateInput && !savingTruck && (
                      <button
                        type="button"
                        onClick={() => setNewTruckPlateInput('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                        title="ล้างข้อความค้นหา"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={savingTruck || !trimmedTruckQuery}
                    onClick={() => applyTripTruckPlate(trimmedTruckQuery, warehouseTruckTypeId)}
                    className="px-3 py-1.5 bg-[#0C447C] text-white text-xs font-bold rounded-lg hover:bg-blue-900 disabled:opacity-40 cursor-pointer"
                  >
                    {savingTruck ? 'กำลังบันทึก...' : 'ใช้คันนี้'}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1.5">
                  ประวัติรถที่ลูกค้ารายนี้เคยใช้ ({trimmedTruckQuery ? `พบ ${filteredCustomerTrucks.length} จาก ${customerTrucks.length} คัน` : `${customerTrucks.length} คัน`})
                </label>
                {loadingTrucks ? (
                  <div className="py-6 text-center text-xs text-gray-400">กำลังโหลดรายการรถ...</div>
                ) : customerTrucks.length === 0 ? (
                  <div className="py-6 text-center text-xs text-gray-400 bg-gray-50 rounded-xl border border-dashed border-gray-200">
                    ไม่พบประวัติรถที่เคยใช้ สามารถพิมพ์ระบุทะเบียนใหม่ด้านบนได้
                  </div>
                ) : filteredCustomerTrucks.length === 0 ? (
                  <div className="py-6 text-center text-xs text-gray-500 bg-gray-50 rounded-xl border border-dashed border-gray-200 px-3">
                    ไม่พบทะเบียนที่ตรงกับ &quot;{trimmedTruckQuery}&quot; — กดปุ่ม &quot;ใช้คันนี้&quot; ด้านบนเพื่อใช้เป็นทะเบียนรถใหม่
                  </div>
                ) : (
                  <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                    {filteredCustomerTrucks.map(plate => {
                      const isCurrent = plate === serverPlate;
                      return (
                        <button
                          key={plate}
                          type="button"
                          disabled={savingTruck}
                          onClick={() => applyTripTruckPlate(plate, warehouseTruckTypeId)}
                          className={`w-full text-left px-3 py-2 rounded-xl border flex items-center justify-between transition-colors group cursor-pointer disabled:opacity-40 ${
                            isCurrent
                              ? 'border-[#0C447C] bg-blue-50'
                              : 'border-gray-200 hover:border-blue-400 hover:bg-blue-50/50'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <Truck size={14} className={isCurrent ? 'text-[#0C447C]' : 'text-gray-400 group-hover:text-[#0C447C]'} />
                            <span className={`font-bold text-xs ${isCurrent ? 'text-[#0C447C]' : 'text-gray-800 group-hover:text-[#0C447C]'}`}>
                              {plate}
                            </span>
                            {isCurrent && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 text-[#0C447C] font-semibold">กำลังใช้อยู่</span>
                            )}
                          </div>
                          <span className="text-[11px] text-blue-600 font-semibold opacity-0 group-hover:opacity-100 transition-opacity">
                            เลือกคันนี้ →
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="bg-gray-50/70 p-3 rounded-xl border border-gray-200">
                <label className="block text-xs font-bold text-gray-700 mb-1">
                  ชนิดรถขนส่ง (ไม่บังคับ — ระบุถ้าทราบ)
                </label>
                <select
                  value={warehouseTruckTypeId}
                  disabled={savingTruck}
                  onChange={e => setWarehouseTruckTypeId(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs font-semibold bg-white focus:border-[#0C447C] outline-none"
                >
                  <option value="">-- ยังไม่ระบุชนิดรถ (เว้นว่างให้คลังยืนยัน) --</option>
                  {truckTypesList.map(t => (
                    <option key={t.Id} value={String(t.Id)}>
                      {t.Name} (แม่ {t.MaxWeightMain || 0} ตัน{t.MaxWeightTrailer ? ` + ลูก ${t.MaxWeightTrailer} ตัน` : ''})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="p-3 border-t border-gray-100 bg-gray-50 flex justify-end shrink-0">
              <button
                type="button"
                disabled={savingTruck}
                onClick={closeTruckPicker}
                className="px-4 py-1.5 rounded-lg text-xs font-bold text-gray-600 hover:bg-gray-200 disabled:opacity-40"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {visualLoaderConfig && (() => {
        const activeTid = (trip as any)?.tripId || (trip.orders[0] as any)?.tripId;
        if (!activeTid) return null;
        return (
          <VisualTruckLoader
            tripId={activeTid}
            readOnly={!isWarehouseOrElevated}
            markLoaded={Boolean(visualLoaderConfig.markLoaded)}
            onSaved={() => {
              loadTripPlan(activeTid);
              if (onUpdate) onUpdate();
            }}
            onCancel={() => setVisualLoaderConfig(null)}
          />
        );
      })()}
    </>
  );
}
