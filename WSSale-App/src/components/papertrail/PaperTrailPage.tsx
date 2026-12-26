import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { LayoutGrid, RefreshCw, Truck, FileText, ArrowRight, ArrowLeft, Clock, Printer, ScanLine, AlertTriangle, X, Search, Trash2, Edit, ListOrdered, CheckCircle2, ChevronDown, SlidersHorizontal } from 'lucide-react';
import { fetchPaperBoard, fetchTrip, fetchSalesOrder, confirmSO, confirmTrip, createTrip, requestTripMultiCustApproval, moveToPicking, syncImported, fetchLostPapers, verifySO, cancelSO, deleteSO } from '../../services/api';
import { VisualTruckLoader } from '../store/VisualTruckLoader';
import { useAuthStore } from '../../store/auth-store';
import { useCan } from '../../utils/capabilities';
import { DocumentDate } from '../common/DocumentDate';
import { useAppStore } from '../../store/app-store';
import type { SalesOrder } from '../../types';
import { fetchSalesOrders } from '../../services/api';
import { appAlert, appConfirm, appPrompt } from '../ui/AppAlert';
import { formatThaiDate, formatThaiShortDateTime } from '../../utils/date';
import type { PaperBoard, PaperCard, PaperCopy, SOStatus } from '../../types';
import { PaperDocModal } from './PaperDocModal';
import { ScanModal } from './ScanModal';
import { LostPapersModal } from './LostPapersModal';
import { EditRequestModal } from '../sales/EditRequestModal';
import { TripSummaryModal } from '../sales/TripSummaryModal';
import { SOCancelDeleteModal } from '../common/SOCancelDeleteModal';
import { useSocketEvent } from '../../hooks/useSocket';
import { shouldSkipSocketReload } from '../../utils/perfClientGuard';
import { QuickShipModal } from '../sales/QuickShipModal';
import { NativeAiApprovalButton } from '../sales/NativeAiApprovalButton';
import { NativeDeliveryButton } from '../sales/NativeDeliveryButton';
import { NativeManualRedemptionButton } from './NativeManualRedemptionButton';
import { NativeInvoiceButton } from './NativeInvoiceButton';
import { DocStageChip } from '../sales/DocStageChip';
import { isDirectEditable103 } from '../../utils/doc103';
import { formatRebateConfirmError } from '../../utils/rebateBookingErrors';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { bangkokDate } from '../../utils/date';
import { formatQty } from '../../utils/number';
import { isControlTicketPlate, isRealTruckPlate as checkRealTruckPlate } from '../../utils/plate';
import { linePhysicalTons } from '../../utils/giveaway';

import { SO_STATUS_META, SO_STATUS_ORDER } from '../../constants/soStatus';
const CAN_PAPER_OPS = ['COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'];

const STATUS_NEXT: Record<string, { label: string; roles: string[] } | undefined> = {
  DRAFT:     { label: 'ยืนยัน / ออกใบจอง', roles: ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'] },
  PENDING_APPROVAL: { label: 'อนุมัติ AI ก่อน', roles: ['WAREHOUSE', 'ADMIN'] },
  CONFIRMED: { label: 'เริ่มรับสินค้า', roles: ['WAREHOUSE', 'ADMIN'] },
  PICKING:   { label: 'โหลดสินค้า', roles: ['WAREHOUSE', 'ADMIN'] },
  LOADED:    { label: 'ส่งออกจากตาชั่ง', roles: ['WAREHOUSE', 'ADMIN', 'MANAGER', 'C_LEVEL'] },
};

function parseTimestampMs(raw?: string | null): number {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00+07:00`);
    return Number.isFinite(ms) ? ms : 0;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

function PreSlingNetIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="2.3" r="1.2" />
      <path d="M7.2 3.3 3.2 6.5M8.8 3.3l4 3.2" />
      <path d="M2.6 6.5h10.8l-1.3 6.9a1 1 0 0 1-1 .8H4.9a1 1 0 0 1-1-.8L2.6 6.5Z" />
      <path d="M5 6.5 10.6 14M11 6.5 5.4 14M3.4 10.2h9.2" />
    </svg>
  );
}

export function PaperTrailPage() {
  const role = useAuthStore(s => s.user?.role);
  const canAct = useCan();
  const canUsePaperOps = !!role && CAN_PAPER_OPS.includes(role);
  const [data, setData]       = useState<PaperBoard | null>(null);
  // Dormant feature (v3.5.0): controlled by PAPER_COPY_QR_TRACKING_ENABLED (default false).
  // All scan/overdue components & routes remain intact so flipping the setting restores the UI immediately.
  const qrTrackingEnabled = Boolean(data?.paperCopyQrTrackingEnabled);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId]   = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'board' | 'pickup-queue' | 'cancelled'>(() => role === 'WAREHOUSE' ? 'pickup-queue' : 'board');
  const [pickupFrom, setPickupFrom] = useState('');
  const [pickupTo, setPickupTo] = useState('');
  const [includeDraftsInQueue, setIncludeDraftsInQueue] = useState(false);
  const [printSoIds, setPrintSoIds] = useState<(string | number)[] | null>(null);
  const [showScan, setShowScan]   = useState(false);
  const [lostPapers, setLostPapers] = useState<PaperCopy[]>([]);
  const [showLostModal, setShowLostModal] = useState(false);
  const lostCount = lostPapers.length;
  const [searchQuery, setSearchQuery] = useState('');
  const [plateFilter, setPlateFilter] = useState<'all' | 'assigned' | 'unassigned'>('all');
  const [pickupDateFilter, setPickupDateFilter] = useState<'all' | 'scheduled' | 'unscheduled'>('all');
  const [orderKindFilter, setOrderKindFilter] = useState<'all' | 'truck' | 'ticket'>('truck');
  const [rangeMode, setRangeMode] = useState<'30d' | 'all'>('30d');
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [showDateFilterBar, setShowDateFilterBar] = useState(false);
  const [visualLoaderTarget, setVisualLoaderTarget] = useState<{
    tripId?: number | string | null;
    order?: SalesOrder | null;
    markLoaded?: boolean;
    readOnly?: boolean;
  } | null>(null);
  const toolsMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!toolsMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target as Node)) {
        setToolsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setToolsMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [toolsMenuOpen]);
  
  // New States for Edit and Cancel requests
  const [requestModalConfig, setRequestModalConfig] = useState<{ isOpen: boolean; type: 'EDIT' | 'CANCEL'; card: PaperCard | null }>({ isOpen: false, type: 'EDIT', card: null });
  const [shipModalConfig, setShipModalConfig] = useState<{ isOpen: boolean; soIds: (string | number)[] }>({ isOpen: false, soIds: [] });
  const [cancelModalConfig, setCancelModalConfig] = useState<{ isOpen: boolean; card: PaperCard | null; mode: 'CANCEL' | 'DELETE' }>({ isOpen: false, card: null, mode: 'CANCEL' });
  const [viewingTrip, setViewingTrip] = useState<any>(null);
  const [openingTripKey, setOpeningTripKey] = useState<string | null>(null);

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastLocalReloadAtRef = useRef(0);
  const lostLoadedOnceRef = useRef(false);

  const loadLostPapers = useCallback(async () => {
    if (!canUsePaperOps || !qrTrackingEnabled) return;
    try {
      const lost = await fetchLostPapers();
      setLostPapers(Array.isArray(lost) ? lost : []);
    } catch {
      // Keep previous count on transient failure
    }
  }, [canUsePaperOps, qrTrackingEnabled]);

  const runLoad = useCallback(async (fromSocket: boolean) => {
    if (fromSocket && shouldSkipSocketReload(lastLocalReloadAtRef.current, Date.now(), 2000)) {
      return;
    }
    if (!fromSocket) {
      lastLocalReloadAtRef.current = Date.now();
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++reqIdRef.current;

    setLoading(true);
    setLoadError(null);
    try {
      const board = await fetchPaperBoard(
        { docDateFrom: rangeMode === '30d' ? bangkokDate(30) : undefined },
        { signal: controller.signal },
      );
      if (reqId !== reqIdRef.current) return;
      setData(board);
      setLoadError(null);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || reqId !== reqIdRef.current) return;
      console.error(e);
      setLoadError((e as Error)?.message || 'โหลดข้อมูล Paper Trail ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [rangeMode]);

  const load = useCallback(() => runLoad(false), [runLoad]);

  useEffect(() => {
    void load();
    return () => { abortRef.current?.abort(); };
  }, [load]);

  useEffect(() => {
    if (!canUsePaperOps || !qrTrackingEnabled) {
      setLostPapers([]);
      return;
    }
    if (!lostLoadedOnceRef.current || showLostModal) {
      lostLoadedOnceRef.current = true;
      void loadLostPapers();
    }
  }, [canUsePaperOps, qrTrackingEnabled, showLostModal, loadLostPapers]);

  useSocketEvent('so_updated', () => runLoad(true));

  async function doVerify(card: PaperCard) {
    setBusyId(String(card.id));
    try { await verifySO(Number(card.id)); await load(); }
    catch (e) { void appAlert((e as Error).message, 'error'); }
    finally { setBusyId(null); }
  }

  function doCancel(card: PaperCard) {
    const mode = card.status === 'DRAFT' ? 'DELETE' : 'CANCEL';
    setCancelModalConfig({ isOpen: true, card, mode });
  }

  async function openVisualLoaderForCards(
    cards: PaperCard[],
    opts: { markLoaded?: boolean; readOnly?: boolean } = {},
  ) {
    const tripId = cards.map(c => Number(c.tripId || 0)).find(n => n > 0) || null;
    if (tripId) {
      setVisualLoaderTarget({ tripId, markLoaded: Boolean(opts.markLoaded), readOnly: Boolean(opts.readOnly) });
      return;
    }
    const primaryCard = cards.find(c => !isControlTicketPurchase(c)) || cards[0];
    if (!primaryCard) return;
    setBusyId(String(primaryCard.id));
    try {
      const orderDetail = await fetchSalesOrder(primaryCard.id);
      setVisualLoaderTarget({
        order: orderDetail,
        markLoaded: Boolean(opts.markLoaded),
        readOnly: Boolean(opts.readOnly),
      });
    } catch (e: unknown) {
      void appAlert((e as Error).message || 'โหลดข้อมูลแผนการจัดวางบนรถไม่สำเร็จ', 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function advance(card: PaperCard) {
    if (card.status === 'DRAFT' && (!card.lineCnt || card.lineCnt === 0)) {
      if (!(await appConfirm('⚠️ เอกสารนี้ไม่มีรายการสินค้าเลย (0 รายการ)\nคุณแน่ใจหรือไม่ว่าต้องการดำเนินการต่อ? (ปกติเอกสารเปล่าควรลบทิ้ง)'))) {
        return;
      }
    }

    if (card.status === 'PICKING' && !isControlTicketPurchase(card)) {
      await openVisualLoaderForCards([card], { markLoaded: true, readOnly: false });
      return;
    }

    setBusyId(String(card.id));
    try {
      if (card.status === 'DRAFT') {
        if (card.tripId) {
          void appAlert(`บิลนี้อยู่ในเที่ยวขนส่ง #${card.tripId} กรุณายืนยันผ่านการยืนยันเที่ยวขนส่งทั้งเที่ยว (ไม่อนุญาตให้ยืนยันรายบิล)`, 'info');
          return;
        }
        await confirmSO(card.id);
      }
      else if (card.status === 'CONFIRMED') {
        const res = await moveToPicking(card.id);
        await load();
        if (res.deliveryNo) {
          await appAlert(
            `เริ่มรับสินค้าเรียบร้อย — ออก AI: ${res.aiNo || '-'}, ใบสั่งขาย (104): ${res.deliveryNo} และเอกสารลูกหนี้ (202)${res.financeSoInvId ? ` #${res.financeSoInvId}` : ''} สำหรับ TruckScale แล้ว\n\nกรุณาตรวจสอบผังรถ ยืนยันชนิดรถ และยืนยันแผนการโหลด`,
            'success',
          );
        }
        await openVisualLoaderForCards([card], { markLoaded: false, readOnly: false });
        return;
      }
      else if (card.status === 'LOADED') {
        setShipModalConfig({ isOpen: true, soIds: [card.id] });
        return; // wait for modal to finish
      }
      else if (card.status === 'SHIPPED') {
        const docuNo = await appPrompt(`กรอกเลขใบกำกับ WINSpeed สำหรับ ${card.wfRef}:`);
        if (!docuNo) { setBusyId(null); return; }
        await syncImported(Number(card.id), docuNo);
      }
      await load();
    } catch (e: unknown) { void appAlert(formatRebateConfirmError(e), 'error'); }
    finally { setBusyId(null); }
  }

  async function advanceGroupToPicking(groupKey: string, pickableCards: PaperCard[], allowControlTickets = false) {
    const eligible = allowControlTickets ? pickableCards : pickableCards.filter(c => !isControlTicketPlate(c.truckPlate));
    if (eligible.length === 0) return;
    setBusyId(groupKey);
    const errors: string[] = [];
    const deliveryNos: string[] = [];
    try {
      for (const card of eligible) {
        try {
          const res = await moveToPicking(card.id);
          if (res?.deliveryNo) deliveryNos.push(res.deliveryNo);
        } catch (err) {
          errors.push(`${card.wfRef || card.id}: ${(err as Error).message || 'เกิดข้อผิดพลาด'}`);
        }
      }
      await load();
      if (errors.length > 0) {
        void appAlert(
          `${allowControlTickets ? 'ออกใบสั่งขาย (104) / ตั๋วปุ๋ย' : 'เริ่มรอรับสินค้า'}ไม่สำเร็จบางรายการ:\n${errors.join('\n')}`,
          'error',
        );
      } else if (allowControlTickets) {
        void appAlert('ออกใบสั่งขาย (104) และตั๋วปุ๋ยเรียบร้อยแล้ว', 'success');
      } else {
        if (deliveryNos.length > 0) {
          await appAlert(
            `เริ่มรับสินค้าเรียบร้อย — ออกใบสั่งขาย (104): ${deliveryNos.join(', ')} และเอกสารลูกหนี้ (202) แล้ว\n\nกรุณาตรวจสอบผังรถ ยืนยันชนิดรถ และยืนยันแผนการโหลด`,
            'success',
          );
        }
        await openVisualLoaderForCards(eligible, { markLoaded: false, readOnly: false });
      }
    } finally {
      setBusyId(null);
    }
  }

  async function advanceGroupToLoaded(_groupKey: string, loadableCards: PaperCard[]) {
    const eligible = loadableCards.filter(c => !isControlTicketPurchase(c));
    if (eligible.length === 0) return;
    await openVisualLoaderForCards(eligible, { markLoaded: true, readOnly: false });
  }

  async function confirmGroupTrip(
    groupKey: string,
    group: { truck: string; cards: PaperCard[] },
    draftCards: PaperCard[],
  ) {
    if (busyId || draftCards.length === 0) return;
    const tripId = group.cards.map(c => Number(c.tripId || 0)).find(n => n > 0) || 0;
    let effectiveTripId = tripId;
    const promptAndRequestMultiCust = async (
      tid: number,
      mc?: { customerCount?: number; minCustomers?: number; approvalStatus?: string },
    ) => {
      if (mc?.approvalStatus === 'PENDING') {
        await appAlert(
          'คำขออนุมัติทริปหลายลูกค้าถูกส่งไว้แล้ว และกำลังรอผู้มีอำนาจพิจารณา\n\nสามารถอนุมัติได้ที่ "ศูนย์รวมการอนุมัติ → อนุมัติทริปหลายลูกค้า" หรือคลิกที่การ์ดทริปนี้',
          'info',
        );
        return;
      }
      const countText = mc?.customerCount ? `${mc.customerCount} ราย` : 'หลายราย';
      const minText = mc?.minCustomers ? ` (ตั้งแต่ ${mc.minCustomers} รายขึ้นไป)` : '';
      const ok = await appConfirm(
        `ทริปนี้มีลูกค้า ${countText}${minText} ต้องส่งขออนุมัติทริปหลายลูกค้าก่อนยืนยันการสั่งซื้อ\n\nต้องการส่งคำขออนุมัติทริปหลายลูกค้าตอนนี้เลยหรือไม่?\n(หลังส่งแล้วคำขอจะแสดงใน "ศูนย์รวมการอนุมัติ → อนุมัติทริปหลายลูกค้า")`,
      );
      if (!ok) return;
      const reqRes = await requestTripMultiCustApproval(tid, {
        reason: 'ส่งขออนุมัติทริปหลายลูกค้าจากหน้า Paper Trail',
      });
      await load();
      await appAlert(
        `${reqRes.message || 'ส่งคำขออนุมัติทริปหลายลูกค้าเรียบร้อยแล้ว'}\n\nสามารถกดอนุมัติได้ที่ "ศูนย์รวมการอนุมัติ → อนุมัติทริปหลายลูกค้า" หรือคลิกที่การ์ดทริปนี้`,
        'success',
      );
    };

    setBusyId(groupKey);
    try {
      let serverPlate = isRealTruckPlate(group.truck) ? group.truck.trim() : '';
      let tripPickupDueDate: string | null = null;
      let expectedRevision = 1;
      let multiCustApproval: { requiresApproval?: boolean; isApproved?: boolean; customerCount?: number; minCustomers?: number; approvalStatus?: string } | null = null;

      if (effectiveTripId > 0) {
        const tripRes = await fetchTrip(effectiveTripId);
        expectedRevision = tripRes.documentRevision || 1;
        multiCustApproval = (tripRes as any).multiCustApproval || null;
        if (isRealTruckPlate(tripRes.transRegistration)) {
          serverPlate = String(tripRes.transRegistration).trim();
        }
        if (tripRes.pickupDueDate) {
          tripPickupDueDate = String(tripRes.pickupDueDate).slice(0, 10);
        }
      }

      if (effectiveTripId > 0 && multiCustApproval?.requiresApproval && !multiCustApproval?.isApproved) {
        await promptAndRequestMultiCust(effectiveTripId, multiCustApproval);
        return;
      }

      const isControlTicketOnly = draftCards.every(c => isControlTicketPurchase(c) || Boolean(c.noTruckRequired));
      if (!isControlTicketOnly && !isRealTruckPlate(serverPlate)) {
        await appAlert('การยืนยันเที่ยวรถจำเป็นต้องระบุทะเบียนรถ กรุณาคลิกที่การ์ดเพื่อระบุทะเบียนรถก่อนยืนยัน', 'warning');
        return;
      }

      let allowMissingPickupDate = false;
      if (!isControlTicketOnly && !tripPickupDueDate) {
        const ok = await appConfirm(
          '⚠️ ยังไม่ได้กำหนดวันนัดรับสินค้าของเที่ยวรถ\n\nหากยืนยันโดยไม่กำหนดวันนัดรับสินค้า ระบบจะบันทึกเป็น "เหตุการณ์ผิดกฎ" เพื่อตรวจสอบย้อนหลัง\n\nต้องการยืนยันเที่ยวรถโดยไม่กำหนดวันนัดรับสินค้าใช่หรือไม่?',
        );
        if (!ok) return;
        allowMissingPickupDate = true;
      } else {
        const ok = await appConfirm(`ยืนยันออร์เดอร์ทั้งหมด ${draftCards.length} บิลในเที่ยวนี้ใช่หรือไม่?`);
        if (!ok) return;
      }

      if (effectiveTripId <= 0) {
        const newTrip = await createTrip({
          transRegistration: isControlTicketOnly ? 'ตั๋วคุม' : serverPlate,
          deliveryDate: tripPickupDueDate || undefined,
          orderIds: draftCards.map(c => c.id),
        });
        effectiveTripId = newTrip.tripId;
      }

      const idempotencyKey = `papertrail-trip-confirm-${effectiveTripId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await confirmTrip(effectiveTripId, {
        confirmedOrderIds: draftCards.map(c => c.id),
        transRegistration: isControlTicketOnly ? 'ตั๋วคุม' : serverPlate,
        pickupDueDate: tripPickupDueDate,
        allowMissingPickupDate: allowMissingPickupDate || undefined,
        expectedRevision,
        idempotencyKey,
      });

      if (res.warning) {
        await appAlert(`${res.message || 'ยืนยันเที่ยวรถสำเร็จ'}\n\nข้อควรระวัง: ${res.warning}`, 'warning');
      } else {
        await appAlert(res.message || 'ยืนยันเที่ยวรถสำเร็จ', 'success');
      }
      await load();
    } catch (e: unknown) {
      const errData = (e as any)?.data;
      const errCode = errData?.code;
      if (errCode === 'MULTI_CUST_TRIP_APPROVAL_PENDING') {
        await appAlert(
          'คำขออนุมัติทริปหลายลูกค้าถูกส่งไว้แล้ว และกำลังรอผู้มีอำนาจพิจารณา\n\nสามารถอนุมัติได้ที่ "ศูนย์รวมการอนุมัติ → อนุมัติทริปหลายลูกค้า" หรือคลิกที่การ์ดทริปนี้',
          'info',
        );
        return;
      }
      if (
        effectiveTripId > 0 &&
        ['MULTI_CUST_TRIP_APPROVAL_REQUIRED', 'MULTI_CUST_TRIP_APPROVAL_STALE', 'MULTI_CUST_TRIP_APPROVAL_REJECTED'].includes(String(errCode || ''))
      ) {
        try {
          await promptAndRequestMultiCust(effectiveTripId, errData?.multiCustApproval);
        } catch (reqErr: unknown) {
          void appAlert('ส่งคำขออนุมัติไม่สำเร็จ: ' + ((reqErr as Error)?.message || 'เกิดข้อผิดพลาด'), 'error');
        }
        return;
      }
      void appAlert('ยืนยันล้มเหลว: ' + formatRebateConfirmError(e), 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function openSaleTrip(
    groupKey: string,
    group: { dateDisplay: string; cust: string; custCount: number; truck: string; cards: PaperCard[] },
  ) {
    if (openingTripKey) return;
    setOpeningTripKey(groupKey);
    try {
      const tripId = group.cards.map(c => Number(c.tripId || 0)).find(n => n > 0) || undefined;
      const isTicketOrder = (o: SalesOrder) =>
        Boolean((o as any).isControlTicket || isControlTicketPlate(o.truckPlate) || String(o.soPrefix || '').trim().toUpperCase() === 'AI');
      const isRealPlate = (p?: string | null) => checkRealTruckPlate(p);

      let tripCode: string | undefined;
      let dateDisplay = group.dateDisplay;
      let resolvedTruck = group.truck;
      let loadedOrders: SalesOrder[] = [];

      if (tripId) {
        const tripRes = await fetchTrip(tripId);
        tripCode = tripRes.tripCode;
        if (tripRes.pickupDueDate) dateDisplay = formatThaiDate(tripRes.pickupDueDate);
        const idsToLoad = (tripRes.orders || []).length > 0
          ? (tripRes.orders || []).map(o => o.id)
          : group.cards.map(c => c.id);
        loadedOrders = (await Promise.all(idsToLoad.map(id => fetchSalesOrder(id)))).filter(Boolean) as SalesOrder[];
        if (isRealPlate(tripRes.transRegistration)) {
          resolvedTruck = String(tripRes.transRegistration).trim();
        } else {
          const fallbackPlate = loadedOrders.find(o => !isTicketOrder(o) && isRealPlate(o.truckPlate))?.truckPlate;
          if (fallbackPlate) resolvedTruck = String(fallbackPlate).trim();
        }
      } else {
        loadedOrders = (await Promise.all(group.cards.map(c => fetchSalesOrder(c.id)))).filter(Boolean) as SalesOrder[];
      }

      if (loadedOrders.length === 0) {
        throw new Error('ไม่พบข้อมูลบิลในเที่ยวรถนี้');
      }

      const totalAmt = loadedOrders.reduce(
        (sum, o) => sum + (o.lines || []).reduce((ls, l) => ls + Number(l.qtyTon || 0) * Number(l.pricePerTon || 0), 0),
        0,
      );
      const totalTon = loadedOrders.reduce(
        (sum, o) => sum + (isTicketOrder(o) ? 0 : (o.lines || []).reduce((ls, l) => ls + linePhysicalTons(l), 0)),
        0,
      );

      setViewingTrip({
        tripId,
        tripCode,
        dateDisplay,
        cust: group.cust,
        custCount: group.custCount,
        truck: resolvedTruck,
        orders: loadedOrders,
        totalAmt,
        totalTon,
      });
    } catch (e: unknown) {
      void appAlert((e as Error).message || 'เปิดข้อมูล Sale Trip ไม่สำเร็จ', 'error');
    } finally {
      setOpeningTripKey(null);
    }
  }

  const isControlTicketPurchase = (c: PaperCard) =>
    Boolean(c.soPrefix === 'AI' || isControlTicketPlate(c.truckPlate));

  const isRealTruckPlate = (p?: string | null) => checkRealTruckPlate(p);

  const canShowPostInvoice = (card: PaperCard) => {
    if (card.status === 'DRAFT' || card.status === 'IMPORTED' || card.status === 'PENDING_APPROVAL') return false;
    if (card.docStage?.code === 'INVOICED' || card.docStage?.code === 'CANCELLED' || card.docStage?.code === 'BOOKING_WAITING_APPROVAL') return false;
    const bookingId = card.bookingSoid || (card.docuType === 103 ? card.id : null);
    if (!bookingId) return false;
    return (
      card.status === 'SHIPPED' ||
      card.docStage?.code === 'CUT_WAITING_INVOICE' ||
      card.docStage?.code === 'INVOICED_PARTLY' ||
      card.docStage?.code === 'CUT_PARTLY'
    );
  };

  const tripRealPlateById = useMemo(() => {
    const map = new Map<number, string>();
    for (const stageCards of Object.values(data?.board || {})) {
      for (const c of stageCards) {
        const tid = Number(c.tripId || 0);
        if (tid > 0 && !isControlTicketPurchase(c) && isRealTruckPlate(c.truckPlate) && !map.has(tid)) {
          map.set(tid, String(c.truckPlate).trim());
        }
      }
    }
    return map;
  }, [data]);

  const stages = useMemo(() => {
    return (data?.stages?.length ? data.stages : SO_STATUS_ORDER).filter(
      stage => stage !== 'CANCELLED' && stage !== 'PENDING_APPROVAL',
    );
  }, [data]);

  const isCardUnassignedPlate = useCallback((c: PaperCard) => {
    if (isControlTicketPurchase(c)) return false;
    const cardTid = Number(c.tripId || 0);
    if (isRealTruckPlate(c.truckPlate)) return false;
    if (cardTid > 0 && tripRealPlateById.has(cardTid)) return false;
    return true;
  }, [tripRealPlateById]);

  const isCardUnscheduledPickup = useCallback((c: PaperCard) => {
    return !c.tripPickupDueDate || !String(c.tripPickupDueDate).trim();
  }, []);

  const resolveCardGroupMeta = useCallback((card: PaperCard) => {
    const pickupIso = card.tripPickupDueDate ? String(card.tripPickupDueDate).slice(0, 10) : '';
    const hasPickupDate = Boolean(pickupIso);
    const dateDisplay = hasPickupDate ? `นัดรับ ${formatThaiDate(card.tripPickupDueDate!)}` : 'ยังไม่กำหนดวันนัดรับ';
    const cardTid = Number(card.tripId || 0);
    const isTicketCard = isControlTicketPurchase(card);
    const truck = isRealTruckPlate(card.truckPlate)
      ? String(card.truckPlate).trim()
      : (cardTid > 0 && tripRealPlateById.has(cardTid)
        ? tripRealPlateById.get(cardTid)!
        : (isTicketCard ? 'ตั๋วคุม' : (card.truckPlate || 'ไม่ระบุทะเบียนรถ')));
    const key = cardTid > 0
      ? `trip::${cardTid}`
      : `${pickupIso || '9999-12-31'}::${truck}`;
    return { pickupIso, hasPickupDate, dateDisplay, truck, key };
  }, [tripRealPlateById]);

  const { plateCounts, pickupDateCounts, orderKindCounts, totalHoldTrips } = useMemo(() => {
    const flatCards = stages.flatMap(stage => data?.board?.[stage] || []);
    const makeBucket = () => ({ bills: 0, keys: new Set<string>() });
    const finalize = (b: { bills: number; keys: Set<string> }) => ({ bills: b.bills, trips: b.keys.size });
    const addTo = (b: { bills: number; keys: Set<string> }, key: string) => {
      b.bills += 1;
      b.keys.add(key);
    };
    const allBucket = makeBucket();
    const assigned = makeBucket();
    const unassigned = makeBucket();
    const scheduled = makeBucket();
    const unscheduled = makeBucket();
    const ticket = makeBucket();
    const truck = makeBucket();
    const holdTripKeys = new Set<string>();
    for (const c of flatCards) {
      const { key } = resolveCardGroupMeta(c);
      addTo(allBucket, key);
      if (c.isOnHold) holdTripKeys.add(`${c.status}::${key}`);
      if (isCardUnassignedPlate(c)) addTo(unassigned, key);
      else addTo(assigned, key);
      if (isCardUnscheduledPickup(c)) addTo(unscheduled, key);
      else addTo(scheduled, key);
      if (isControlTicketPurchase(c)) addTo(ticket, key);
      else addTo(truck, key);
    }
    const allSummary = finalize(allBucket);
    return {
      plateCounts: { all: allSummary, assigned: finalize(assigned), unassigned: finalize(unassigned) },
      pickupDateCounts: { all: allSummary, scheduled: finalize(scheduled), unscheduled: finalize(unscheduled) },
      orderKindCounts: { all: allSummary, truck: finalize(truck), ticket: finalize(ticket) },
      totalHoldTrips: holdTripKeys.size,
    };
  }, [data, stages, resolveCardGroupMeta, isCardUnassignedPlate, isCardUnscheduledPickup]);

  const formatCompactBillTrip = (c: { bills: number; trips: number }) =>
    c.bills > 0 || c.trips > 0 ? `${c.bills}/${c.trips}` : '0';

  const matchesOrderKindFilter = useCallback((c: PaperCard) => {
    if (orderKindFilter === 'all') return true;
    const isTicket = isControlTicketPurchase(c);
    return orderKindFilter === 'ticket' ? isTicket : !isTicket;
  }, [orderKindFilter]);

  const matchesPlateFilter = useCallback((c: PaperCard) => {
    if (plateFilter === 'all') return true;
    const unassigned = isCardUnassignedPlate(c);
    return plateFilter === 'unassigned' ? unassigned : !unassigned;
  }, [plateFilter, isCardUnassignedPlate]);

  const matchesPickupDateFilter = useCallback((c: PaperCard) => {
    if (pickupDateFilter === 'all') return true;
    const unscheduled = isCardUnscheduledPickup(c);
    return pickupDateFilter === 'unscheduled' ? unscheduled : !unscheduled;
  }, [pickupDateFilter, isCardUnscheduledPickup]);

  const pickupQueueRows = useMemo(() => {
    const allowedStatuses = includeDraftsInQueue
      ? ['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'LOADED']
      : ['PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'LOADED'];
    const allCards = Object.values(data?.board || {})
      .flat()
      .filter(c => allowedStatuses.includes(c.status) && !isControlTicketPurchase(c));
    const q = searchQuery.trim().toLowerCase();
    const completenessRank = (c: PaperCard) =>
      (isCardUnscheduledPickup(c) ? 2 : 0) + (isCardUnassignedPlate(c) ? 1 : 0);
    return allCards
      .filter(c => {
        if (!matchesPlateFilter(c)) return false;
        if (!matchesPickupDateFilter(c)) return false;
        if (q) {
          const hit =
            (c.wfRef && c.wfRef.toLowerCase().includes(q)) ||
            (c.importedDocuNo && c.importedDocuNo.toLowerCase().includes(q)) ||
            (c.custName && c.custName.toLowerCase().includes(q)) ||
            (c.custCode && c.custCode.toLowerCase().includes(q)) ||
            (c.truckPlate && c.truckPlate.toLowerCase().includes(q)) ||
            (c.tripCode && c.tripCode.toLowerCase().includes(q)) ||
            (c.controlTicketNo && c.controlTicketNo.toLowerCase().includes(q));
          if (!hit) return false;
        }
        if (pickupFrom || pickupTo) {
          const due = c.tripPickupDueDate ? String(c.tripPickupDueDate).slice(0, 10) : '';
          if (!due) return false;
          if (pickupFrom && due < pickupFrom) return false;
          if (pickupTo && due > pickupTo) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const ha = Boolean(a.isOnHold);
        const hb = Boolean(b.isOnHold);
        if (ha !== hb) return ha ? -1 : 1;
        if (ha && hb) {
          const dHold = parseTimestampMs(b.holdRequestedAt) - parseTimestampMs(a.holdRequestedAt);
          if (dHold !== 0) return dHold;
        }
        const ra = completenessRank(a);
        const rb = completenessRank(b);
        if (ra !== rb) return ra - rb;
        const da = a.tripPickupDueDate ? String(a.tripPickupDueDate).slice(0, 10) : '9999-12-31';
        const db = b.tripPickupDueDate ? String(b.tripPickupDueDate).slice(0, 10) : '9999-12-31';
        if (da !== db) return da.localeCompare(db);
        const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return ta - tb;
      });
  }, [data, includeDraftsInQueue, matchesPlateFilter, matchesPickupDateFilter, isCardUnscheduledPickup, isCardUnassignedPlate, searchQuery, pickupFrom, pickupTo]);

  const setQuickPickupRange = (daysAhead: number | null) => {
    if (daysAhead === null) {
      setPickupFrom('');
      setPickupTo('');
      return;
    }
    if (pickupDateFilter === 'unscheduled') setPickupDateFilter('all');
    const today = bangkokDate();
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + daysAhead);
    setPickupFrom(today);
    setPickupTo(d.toISOString().slice(0, 10));
  };

  if (viewMode === 'cancelled') {
    return <CancelledOrdersView onBack={() => setViewMode(role === 'WAREHOUSE' ? 'pickup-queue' : 'board')} />;
  }

  return (
    <div className="h-full flex flex-col w-full overflow-hidden max-w-full" style={{ background: '#F1EFE8' }}>
      <div className="px-3 py-2 sm:px-5 sm:py-2.5 border-b border-gray-200 bg-white shadow-sm flex flex-col gap-2 shrink-0 print:hidden">
        <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 shrink-0">
            <h1 className="text-lg sm:text-xl font-black flex items-center gap-1.5 whitespace-nowrap" style={{ color: '#0C447C' }}>
              <LayoutGrid className="w-5 h-5" /> Paper Trail
            </h1>
            <div className="inline-flex rounded-lg border border-gray-200 bg-gray-100 p-0.5 text-[11px] font-bold">
              <button
                type="button"
                onClick={() => setViewMode('board')}
                className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${viewMode === 'board' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
              >
                กระดาน (Kanban)
              </button>
              <button
                type="button"
                onClick={() => setViewMode('pickup-queue')}
                className={`px-2.5 py-1 rounded-md transition-colors whitespace-nowrap ${viewMode === 'pickup-queue' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
              >
                คิววันนัดรับ
              </button>
            </div>
          </div>

          <div className="flex-1 min-w-[200px] sm:max-w-md order-3 lg:order-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-2 text-gray-400 w-4 h-4" />
              <input
                type="text"
                placeholder="ค้นหาเลขบิล, ลูกค้า, รหัส, ทะเบียนรถ, ทริป..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full h-8 pl-8 pr-7 bg-gray-50 border border-gray-200 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-[#0C447C]/50 transition-all"
              />
              {searchQuery && (
                <button onClick={() => setSearchQuery('')} className="absolute right-2.5 top-2 text-gray-400 hover:text-gray-600">
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 order-2 lg:order-3">
            {canUsePaperOps && qrTrackingEnabled && (
              <button
                type="button"
                onClick={() => setShowScan(true)}
                className="h-8 whitespace-nowrap px-2.5 bg-[#0C447C] text-white rounded-lg text-xs font-semibold hover:opacity-90 transition-colors flex items-center gap-1.5"
              >
                <ScanLine size={14} /> สแกนเอกสาร
              </button>
            )}
            <div className="relative" ref={toolsMenuRef}>
              <button
                type="button"
                onClick={() => setToolsMenuOpen(o => !o)}
                aria-expanded={toolsMenuOpen}
                className="h-8 whitespace-nowrap px-2.5 bg-gray-50 text-gray-700 border border-gray-200 rounded-lg text-xs font-semibold hover:bg-gray-100 transition-colors flex items-center gap-1"
              >
                <span>เครื่องมือ</span>
                {qrTrackingEnabled && lostCount > 0 && (
                  <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-red-600 text-white text-[10px] font-bold tabular-nums">
                    {lostCount.toLocaleString('th-TH')}
                  </span>
                )}
                <ChevronDown size={13} className={`transition-transform ${toolsMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              <div
                className={toolsMenuOpen
                  ? 'absolute right-0 mt-1.5 w-60 rounded-xl border border-gray-200 bg-white shadow-xl p-1.5 z-50 space-y-0.5'
                  : 'hidden'}
              >
                <button
                  type="button"
                  onClick={() => { setToolsMenuOpen(false); setViewMode('cancelled'); }}
                  className="w-full text-left px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 flex items-center gap-2 rounded-lg"
                >
                  <Clock size={14} className="shrink-0 text-gray-500" /> ประวัติยกเลิก
                </button>
                {qrTrackingEnabled && lostCount > 0 && (
                  <button
                    type="button"
                    onClick={() => { setToolsMenuOpen(false); setShowLostModal(true); }}
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-xs font-semibold text-red-700 hover:bg-red-100 transition-colors flex items-center justify-between gap-1.5 cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5">
                      <AlertTriangle size={13} className="shrink-0" /> ใบค้าง/หาย {lostCount.toLocaleString('th-TH')} ใบ
                    </span>
                    <span className="text-[11px] font-bold underline">ดูรายการ</span>
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={load}
              title="รีเฟรชข้อมูล"
              aria-label="รีเฟรชข้อมูล"
              className="shrink-0 h-8 w-8 flex items-center justify-center rounded-lg border border-gray-200 bg-white hover:bg-gray-50"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
            </button>
          </div>
        </div>

        {/* Compact single-row filter bar */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-gray-100 text-[11px]">
          <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 font-bold">
            <button
              type="button"
              onClick={() => setRangeMode('30d')}
              className={`px-2 py-1 rounded-md transition-colors ${rangeMode === '30d' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
            >
              30 วัน
            </button>
            <button
              type="button"
              onClick={() => setRangeMode('all')}
              className={`px-2 py-1 rounded-md transition-colors ${rangeMode === 'all' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
            >
              ทั้งหมด
            </button>
          </div>

          {viewMode === 'board' && (
            <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-100 p-0.5 font-bold">
              <button
                type="button"
                onClick={() => setOrderKindFilter('all')}
                title={`${orderKindCounts.all.bills} บิล / ${orderKindCounts.all.trips} ทริป`}
                className={`px-2 py-1 rounded-md transition-colors ${orderKindFilter === 'all' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
              >
                ทั้งหมด ({formatCompactBillTrip(orderKindCounts.all)})
              </button>
              <button
                type="button"
                onClick={() => setOrderKindFilter('truck')}
                title={`${orderKindCounts.truck.bills} บิล / ${orderKindCounts.truck.trips} ทริป`}
                className={`px-2 py-1 rounded-md transition-colors ${orderKindFilter === 'truck' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
              >
                รถรับของ ({formatCompactBillTrip(orderKindCounts.truck)})
              </button>
              <button
                type="button"
                onClick={() => setOrderKindFilter('ticket')}
                title={`${orderKindCounts.ticket.bills} บิล / ${orderKindCounts.ticket.trips} ทริป`}
                className={`px-2 py-1 rounded-md transition-colors ${
                  orderKindFilter === 'ticket'
                    ? 'bg-purple-700 text-white shadow-xs'
                    : orderKindCounts.ticket.bills > 0
                      ? 'text-purple-800 hover:bg-purple-50'
                      : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                ตั๋วคุม ({formatCompactBillTrip(orderKindCounts.ticket)})
              </button>
            </div>
          )}

          <select
            aria-label="กรองสถานะวันนัดรับ"
            value={pickupDateFilter}
            onChange={e => {
              const v = e.target.value as 'all' | 'scheduled' | 'unscheduled';
              setPickupDateFilter(v);
              if (v === 'unscheduled') {
                setPickupFrom('');
                setPickupTo('');
              }
            }}
            className={`h-7 rounded-lg border px-2 font-semibold focus:outline-none focus:ring-1 focus:ring-[#0C447C] ${
              pickupDateFilter === 'unscheduled'
                ? 'border-amber-300 bg-amber-50 text-amber-800'
                : pickupDateFilter === 'scheduled'
                  ? 'border-blue-300 bg-blue-50 text-[#0C447C]'
                  : 'border-gray-200 bg-gray-50 text-gray-700'
            }`}
          >
            <option value="all">นัดรับ: ทั้งหมด ({formatCompactBillTrip(pickupDateCounts.all)})</option>
            <option value="scheduled">นัดรับ: กำหนดแล้ว ({formatCompactBillTrip(pickupDateCounts.scheduled)})</option>
            <option value="unscheduled">นัดรับ: ยังไม่กำหนด ({formatCompactBillTrip(pickupDateCounts.unscheduled)})</option>
          </select>

          <select
            aria-label="กรองทะเบียนรถ"
            value={plateFilter}
            onChange={e => setPlateFilter(e.target.value as 'all' | 'assigned' | 'unassigned')}
            className={`h-7 rounded-lg border px-2 font-semibold focus:outline-none focus:ring-1 focus:ring-[#0C447C] ${
              plateFilter === 'unassigned'
                ? 'border-amber-300 bg-amber-50 text-amber-800'
                : plateFilter === 'assigned'
                  ? 'border-blue-300 bg-blue-50 text-[#0C447C]'
                  : 'border-gray-200 bg-gray-50 text-gray-700'
            }`}
          >
            <option value="all">รถ: ทั้งหมด ({formatCompactBillTrip(plateCounts.all)})</option>
            <option value="assigned">รถ: ระบุทะเบียน ({formatCompactBillTrip(plateCounts.assigned)})</option>
            <option value="unassigned">รถ: ไม่ระบุทะเบียน ({formatCompactBillTrip(plateCounts.unassigned)})</option>
          </select>

          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setShowDateFilterBar(v => !v)}
              className={`h-7 px-2 rounded-lg border font-semibold inline-flex items-center gap-1 transition-colors ${
                pickupFrom || pickupTo || showDateFilterBar
                  ? 'border-[#0C447C]/40 bg-blue-50 text-[#0C447C]'
                  : 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'
              }`}
            >
              <SlidersHorizontal size={12} />
              {pickupFrom || pickupTo
                ? `ช่วงนัดรับ: ${pickupFrom ? formatThaiShortDateTime(pickupFrom) : '...'}–${pickupTo ? formatThaiShortDateTime(pickupTo) : '...'}`
                : 'ช่วงวันนัดรับ'}
            </button>
            {(pickupFrom || pickupTo) && (
              <button
                type="button"
                onClick={() => setQuickPickupRange(null)}
                title="ล้างช่วงวันนัดรับ"
                className="h-7 px-1.5 rounded-lg border border-red-200 bg-red-50 text-red-600 hover:bg-red-100 font-bold"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {viewMode === 'pickup-queue' && (
            <label className="inline-flex items-center gap-1.5 text-gray-600 cursor-pointer px-1.5">
              <input
                type="checkbox"
                checked={includeDraftsInQueue}
                onChange={e => setIncludeDraftsInQueue(e.target.checked)}
                className="w-3.5 h-3.5 rounded text-[#0C447C]"
              />
              รวมบิลร่าง
            </label>
          )}

          {totalHoldTrips > 0 && (
            <span className="ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-600 text-white font-bold text-[11px] shadow-xs animate-pulse">
              <AlertTriangle size={12} /> ON-HOLD {totalHoldTrips.toLocaleString('th-TH')} ทริป
            </span>
          )}
        </div>

        {showDateFilterBar && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-100 text-xs">
            <span className="font-semibold text-gray-600 flex items-center gap-1">
              <Clock size={12} className="text-[#0C447C]" /> วันนัดรับ:
            </span>
            <div className="w-34">
              <ThaiDatePicker
                value={pickupFrom}
                onChange={v => {
                  setPickupFrom(v);
                  if (v && pickupDateFilter === 'unscheduled') setPickupDateFilter('all');
                }}
                ariaLabel="จากวันนัดรับ"
                placeholder="จากวันที่"
                className="w-full rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
              />
            </div>
            <span className="text-gray-400">ถึง</span>
            <div className="w-34">
              <ThaiDatePicker
                value={pickupTo}
                onChange={v => {
                  setPickupTo(v);
                  if (v && pickupDateFilter === 'unscheduled') setPickupDateFilter('all');
                }}
                ariaLabel="ถึงวันนัดรับ"
                placeholder="ถึงวันที่"
                className="w-full rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
              />
            </div>
            <button
              type="button"
              onClick={() => setQuickPickupRange(0)}
              className="rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]"
            >
              วันนี้
            </button>
            <button
              type="button"
              onClick={() => setQuickPickupRange(7)}
              className="rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]"
            >
              7 วันข้างหน้า
            </button>
            {(pickupFrom || pickupTo) && (
              <button
                type="button"
                onClick={() => setQuickPickupRange(null)}
                className="rounded-lg border border-red-200 bg-red-50 px-2 py-1 font-medium text-red-600 hover:bg-red-100"
              >
                ล้างวันที่
              </button>
            )}
          </div>
        )}
      </div>

      {loadError && !loading && (
        <div
          role="alert"
          data-testid="papertrail-load-error"
          className="mx-3 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 print:hidden"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle size={14} className="shrink-0 text-red-600" />
            <span className="font-medium break-words">{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            className="shrink-0 rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-bold text-red-700 hover:bg-red-100"
          >
            ลองโหลดใหม่
          </button>
        </div>
      )}

      {viewMode === 'pickup-queue' ? (
        <div className="flex-1 overflow-y-auto p-4 print:hidden">
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2 bg-gray-50/70">
              <div className="flex items-center gap-2">
                <span className="font-bold text-sm text-[#0C447C]">ออเดอร์ยืนยันแล้ว — เรียงวันนัดรับจากเก่าไปใหม่</span>
                <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-blue-100 text-[#0C447C] whitespace-nowrap tabular-nums">
                  {pickupQueueRows.length > 0
                    ? `${pickupQueueRows.length.toLocaleString('th-TH')} บิล / ${new Set(pickupQueueRows.map(c => resolveCardGroupMeta(c).key)).size.toLocaleString('th-TH')} ทริป`
                    : '0'}
                </span>
              </div>
              <span className="text-xs text-gray-500">
                รวม {pickupQueueRows.reduce((s, c) => s + Number(c.qtyTon || 0), 0).toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-600">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-bold whitespace-nowrap">วันนัดรับ (Trip)</th>
                    <th className="px-3 py-2.5 text-left font-bold whitespace-nowrap">เลขที่เอกสาร / ทริป</th>
                    <th className="px-3 py-2.5 text-left font-bold whitespace-nowrap">ทะเบียนรถ</th>
                    <th className="px-3 py-2.5 text-left font-bold whitespace-nowrap">ลูกค้า</th>
                    <th className="px-3 py-2.5 text-right font-bold whitespace-nowrap">ตัน</th>
                    <th className="px-3 py-2.5 text-center font-bold whitespace-nowrap">สถานะ</th>
                    <th className="px-3 py-2.5 text-right font-bold whitespace-nowrap">จัดการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {pickupQueueRows.map(card => {
                    const dueIso = card.tripPickupDueDate ? String(card.tripPickupDueDate).slice(0, 10) : '';
                    const todayIso = bangkokDate();
                    const dueClass = !dueIso
                      ? 'bg-gray-100 text-gray-500 border-gray-200'
                      : dueIso < todayIso
                        ? 'bg-red-50 text-red-700 border-red-200 font-bold'
                        : dueIso === todayIso
                          ? 'bg-amber-50 text-amber-800 border-amber-200 font-bold'
                          : 'bg-blue-50 text-[#0C447C] border-blue-200 font-semibold';
                    const sm = SO_STATUS_META[card.status as SOStatus] || { label: card.status, color: '#6B7280', bg: '#F3F4F6' };
                    const next = STATUS_NEXT[card.status];
                    const canAdvance = next && (card.status === 'DRAFT' ? canAct('so.confirm') : Boolean(role && next.roles.includes(role)));
                    const direct103 = isDirectEditable103(card);
                    const cardUpdateIso = card.statusUpdatedAt || card.updatedAt || card.createdAt || card.docuDate || null;
                    return (
                      <tr
                        key={String(card.id)}
                        className={card.isOnHold ? 'bg-red-50/80 hover:bg-red-50 border-l-4 border-l-red-600' : 'hover:bg-gray-50/70'}
                      >
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border ${dueClass}`}>
                            <Clock size={11} />
                            {dueIso ? formatThaiDate(card.tripPickupDueDate) : 'ยังไม่กำหนด'}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-bold text-gray-800">{card.wfRef}</span>
                            {card.isOnHold && (
                              <span
                                title={card.holdReason || 'ระงับการรับ/โหลดสินค้า'}
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold"
                              >
                                <AlertTriangle size={10} /> ON-HOLD
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-gray-500">
                            {card.tripCode && <span className="font-mono text-[#0C447C]">{card.tripCode}</span>}
                            <DocStageChip stage={card.docStage} />
                          </div>
                          {card.isOnHold && card.holdReason && (
                            <div className="text-[10px] font-semibold text-red-700 mt-0.5 max-w-[240px] truncate" title={card.holdReason}>
                              {card.holdReason}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap font-mono text-gray-700">
                          {card.truckPlate || 'ยังไม่ระบุรถ'}
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-semibold text-gray-800">
                            {card.custCode ? `[${card.custCode}] ` : ''}{card.custName}
                          </div>
                          {card.salesName && <div className="text-[10px] text-gray-400">ผู้ขาย: {card.salesName}</div>}
                        </td>
                        <td className="px-3 py-2.5 text-right font-bold tabular-nums text-gray-800 whitespace-nowrap">
                          {formatQty(card.qtyTon || 0, 2)}
                        </td>
                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <div>
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ color: sm.color, background: sm.bg }}>
                              {sm.label}
                            </span>
                          </div>
                          {cardUpdateIso && (
                            <div className="text-[10px] text-gray-500 mt-0.5 tabular-nums" title={`อัปเดตล่าสุด ${formatThaiDate(cardUpdateIso, true)}`}>
                              อัปเดต {formatThaiShortDateTime(cardUpdateIso)}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {direct103 && canAct('so.edit') && (
                              <button
                                disabled={busyId === String(card.id)}
                                onClick={() => useAppStore.getState().navigate('sales', { soId: card.id as number, action: 'edit' })}
                                className="h-7 px-2 rounded-md text-[#0C447C] bg-blue-50 hover:bg-blue-100 border border-blue-200 flex items-center gap-1 text-[10px] font-bold disabled:opacity-50"
                              >
                                <Edit size={11} /> แก้ไข
                              </button>
                            )}
                            {direct103 && canAct('so.cancel') && (
                              <button
                                disabled={busyId === String(card.id)}
                                onClick={() => doCancel(card)}
                                className="h-7 px-2 rounded-md text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 flex items-center gap-1 text-[10px] font-bold disabled:opacity-50"
                              >
                                <Trash2 size={11} /> ยกเลิก
                              </button>
                            )}
                            <button
                              onClick={() => setPrintSoIds([card.id])}
                              className="h-7 px-2 rounded-md text-[10px] font-semibold border border-gray-200 text-gray-600 hover:bg-gray-50 flex items-center gap-1"
                            >
                              <Printer size={11} /> พิมพ์
                            </button>
                            {(card.status === 'PENDING_APPROVAL' || (card.status === 'CONFIRMED' && card.docStage?.code === 'BOOKING_WAITING_APPROVAL')) && <NativeAiApprovalButton soid={card.bookingSoid || card.id} onApproved={load} />}
                            {card.status === 'CONFIRMED' && card.docStage?.code !== 'BOOKING_WAITING_APPROVAL' && <NativeDeliveryButton soid={card.bookingSoid || card.id} onCreated={load} />}
                            {['CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED'].includes(card.status) && !isControlTicketPurchase(card) && (
                              <button
                                type="button"
                                onClick={() => void openVisualLoaderForCards([card], { markLoaded: false, readOnly: !canUsePaperOps || card.status === 'SHIPPED' })}
                                className="h-7 px-2 rounded-md border border-blue-200 bg-blue-50 text-[#0C447C] text-[10px] font-semibold flex items-center gap-1 hover:bg-blue-100"
                                title="ดูแผนผังการจัดวางบนรถ"
                              >
                                <Truck size={11} /> ผังรถ
                              </button>
                            )}
                            {['CONFIRMED', 'PICKING', 'LOADED'].includes(card.status) && card.docStage?.code !== 'BOOKING_WAITING_APPROVAL' && Boolean(card.bookingSoid || card.docuType === 103) && <NativeManualRedemptionButton soid={card.bookingSoid || card.id} onCreated={load} />}
                            {canShowPostInvoice(card) && <NativeInvoiceButton soid={card.bookingSoid || card.id} onCreated={load} compact />}
                            {canAdvance && card.status !== 'PENDING_APPROVAL' && !(isControlTicketPlate(card.truckPlate) && card.status !== 'DRAFT') && !(card.status === 'DRAFT' && card.tripId) && (
                              <button
                                disabled={busyId === String(card.id)}
                                onClick={() => advance(card)}
                                className="h-7 px-2 rounded-md text-white text-[10px] font-semibold disabled:opacity-50 flex items-center gap-1 shadow-sm"
                                style={{ background: sm.color }}
                              >
                                {next!.label} <ArrowRight size={11} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {pickupQueueRows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-12 text-center text-gray-400 font-medium">
                        ไม่พบออเดอร์ที่ตรงกับเงื่อนไขวันนัดรับ / คำค้นหา
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
      <div className="flex-1 overflow-x-auto overflow-y-hidden p-4 min-w-0 print:hidden">
        <div className="flex gap-4 h-full w-max min-w-full pb-2">
          {stages.map(stage => {
            const stageCards = data?.board[stage] || [];

            const allCards = stageCards;

            const cards = allCards.filter(c => {
              if (!matchesPlateFilter(c)) return false;
              if (!matchesPickupDateFilter(c)) return false;
              if (!matchesOrderKindFilter(c)) return false;
              if (pickupFrom || pickupTo) {
                const due = c.tripPickupDueDate ? String(c.tripPickupDueDate).slice(0, 10) : '';
                if (!due) return false;
                if (pickupFrom && due < pickupFrom) return false;
                if (pickupTo && due > pickupTo) return false;
              }
              if (!searchQuery) return true;
              const q = searchQuery.toLowerCase();
              const tripPlate = Number(c.tripId || 0) > 0 ? (tripRealPlateById.get(Number(c.tripId)) || '') : '';
              return (
                (c.wfRef && c.wfRef.toLowerCase().includes(q)) ||
                (c.importedDocuNo && c.importedDocuNo.toLowerCase().includes(q)) ||
                (c.custName && c.custName.toLowerCase().includes(q)) ||
                (c.custCode && c.custCode.toLowerCase().includes(q)) ||
                (c.truckPlate && c.truckPlate.toLowerCase().includes(q)) ||
                (tripPlate && tripPlate.toLowerCase().includes(q)) ||
                (c.tripCode && c.tripCode.toLowerCase().includes(q)) ||
                (c.controlTicketNo && c.controlTicketNo.toLowerCase().includes(q))
              );
            });
            const m = SO_STATUS_META[stage as SOStatus] || { label: stage, color: '#6B7280', bg: '#F3F4F6' };

            // Group cards by TripId (or Trip Pickup Date + TruckPlate) — pickup date strictly comes from tripPickupDueDate
            const map = new Map<string, {
              groupKey: string;
              dateDisplay: string;
              pickupIso: string;
              hasPickupDate: boolean;
              hasPreSling: boolean;
              hasLoadInOrder: boolean;
              isOnHold: boolean;
              holdReasons: string[];
              latestHoldAtMs: number;
              latestHoldAtIso: string | null;
              latestUpdatedAtMs: number;
              latestUpdatedAtIso: string | null;
              cust: string;
              custCount: number;
              truck: string;
              cards: PaperCard[];
              totalTon: number;
              ticketTon: number;
              isTicketOnly: boolean;
              latestCreatedAt: number;
            }>();
            for (const card of cards) {
              const { pickupIso, hasPickupDate, dateDisplay, truck, key } = resolveCardGroupMeta(card);

              if (!map.has(key)) {
                map.set(key, {
                  groupKey: key,
                  dateDisplay,
                  pickupIso,
                  hasPickupDate,
                  hasPreSling: false,
                  hasLoadInOrder: false,
                  isOnHold: false,
                  holdReasons: [],
                  latestHoldAtMs: 0,
                  latestHoldAtIso: null,
                  latestUpdatedAtMs: 0,
                  latestUpdatedAtIso: null,
                  cust: '',
                  custCount: 0,
                  truck,
                  cards: [],
                  totalTon: 0,
                  ticketTon: 0,
                  isTicketOnly: false,
                  latestCreatedAt: 0,
                });
              }
              const g = map.get(key)!;
              if (!isRealTruckPlate(g.truck) && isRealTruckPlate(truck)) {
                g.truck = truck;
              }
              if (!g.hasPickupDate && hasPickupDate) {
                g.hasPickupDate = true;
                g.pickupIso = pickupIso;
                g.dateDisplay = dateDisplay;
              }
              const cardTs = card.createdAt ? new Date(card.createdAt).getTime() : 0;
              if (cardTs > g.latestCreatedAt) g.latestCreatedAt = cardTs;
              const updatedIso = card.statusUpdatedAt || card.updatedAt || card.createdAt || card.docuDate || null;
              const updatedMs = parseTimestampMs(updatedIso);
              if (updatedIso && (!g.latestUpdatedAtIso || updatedMs > g.latestUpdatedAtMs)) {
                g.latestUpdatedAtMs = updatedMs;
                g.latestUpdatedAtIso = updatedIso;
              }
              if (card.isOnHold) {
                g.isOnHold = true;
                const rsn = card.holdReason?.trim();
                if (rsn && !g.holdReasons.includes(rsn)) {
                  g.holdReasons.push(rsn);
                }
                const holdMs = parseTimestampMs(card.holdRequestedAt);
                if (card.holdRequestedAt && (!g.latestHoldAtIso || holdMs > g.latestHoldAtMs)) {
                  g.latestHoldAtMs = holdMs;
                  g.latestHoldAtIso = card.holdRequestedAt;
                }
              }
              if (card.pSling) g.hasPreSling = true;
              if (card.loadInOrder) g.hasLoadInOrder = true;
              g.cards.push(card);
              if (isControlTicketPurchase(card)) {
                g.ticketTon += Number(card.qtyTon || 0);
              } else {
                g.totalTon += Number(card.qtyTon || 0);
              }
            }

            for (const g of map.values()) {
              g.cards.sort((a, b) => {
                const ha = Number(Boolean(a.isOnHold));
                const hb = Number(Boolean(b.isOnHold));
                if (ha !== hb) return hb - ha;
                return Number(isControlTicketPurchase(a)) - Number(isControlTicketPurchase(b));
              });
              g.isTicketOnly = g.cards.length > 0 && g.cards.every(isControlTicketPurchase);
              const names = Array.from(new Set(g.cards.map(c => c.custName || 'ไม่ระบุลูกค้า')));
              g.custCount = names.length;
              g.cust = names.join(' · ');
            }

            const completenessRank = (g: { hasPickupDate: boolean; truck: string; isTicketOnly: boolean }) => {
              if (g.isTicketOnly) return 3;
              return (!g.hasPickupDate ? 2 : 0) + (!isRealTruckPlate(g.truck) ? 1 : 0);
            };

            const groups = Array.from(map.values()).sort((a, b) => {
              if (a.isOnHold !== b.isOnHold) return a.isOnHold ? -1 : 1;
              if (a.isOnHold && b.isOnHold && a.latestHoldAtMs !== b.latestHoldAtMs) {
                return b.latestHoldAtMs - a.latestHoldAtMs;
              }
              const ra = completenessRank(a);
              const rb = completenessRank(b);
              if (ra !== rb) return ra - rb;
              if (a.hasPickupDate && b.hasPickupDate && a.pickupIso !== b.pickupIso) {
                return a.pickupIso.localeCompare(b.pickupIso);
              }
              return b.latestCreatedAt - a.latestCreatedAt;
            });
            const holdGroupCount = groups.filter(g => g.isOnHold).length;

            return (
              <div key={stage} className="w-[300px] shrink-0 flex flex-col rounded-xl sm:rounded-2xl border border-gray-200 bg-white/60 overflow-hidden">
                <div className="px-3 py-2.5 border-b border-gray-100 flex items-center justify-between gap-2" style={{ background: m.bg }}>
                  <span className="text-sm font-bold" style={{ color: m.color }}>{m.label}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {holdGroupCount > 0 && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-red-600 text-white whitespace-nowrap tabular-nums">
                        HOLD {holdGroupCount.toLocaleString('th-TH')}
                      </span>
                    )}
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-white/70 whitespace-nowrap shrink-0 tabular-nums" style={{ color: m.color }}>
                      {cards.length > 0 ? `${cards.length.toLocaleString('th-TH')} บิล / ${groups.length.toLocaleString('th-TH')} ทริป` : '0'}
                    </span>
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto p-2 space-y-3">
                  {groups.map((g, idx) => {
                    const draftConfirmableCards = g.cards.filter(card =>
                      card.status === 'DRAFT' &&
                      Boolean(role && STATUS_NEXT.DRAFT?.roles.includes(role))
                    );
                    const pickableCards = g.cards.filter(card =>
                      card.status === 'CONFIRMED' &&
                      !isControlTicketPurchase(card) &&
                      Boolean(role && ['WAREHOUSE', 'ADMIN', 'C_LEVEL'].includes(role))
                    );
                    const ticketIssuableCards = g.cards.filter(card =>
                      card.status === 'CONFIRMED' &&
                      isControlTicketPurchase(card) &&
                      Boolean(role && ['COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'WAREHOUSE', 'C_LEVEL', 'ADMIN'].includes(role))
                    );
                    const loadableCards = g.cards.filter(card =>
                      card.status === 'PICKING' &&
                      !isControlTicketPurchase(card) &&
                      Boolean(role && ['WAREHOUSE', 'ADMIN', 'C_LEVEL'].includes(role))
                    );
                    const shippableCards = g.cards.filter(card =>
                      card.status === 'LOADED' &&
                      !isControlTicketPurchase(card) &&
                      Boolean(role && ['WAREHOUSE', 'WEIGHBRIDGE', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(role))
                    );
                    const groupBusyKey = `GROUP::${stage}::${g.groupKey}`;
                    const isGroupBusy =
                      busyId === groupBusyKey ||
                      draftConfirmableCards.some(c => busyId === String(c.id)) ||
                      pickableCards.some(c => busyId === String(c.id)) ||
                      ticketIssuableCards.some(c => busyId === String(c.id)) ||
                      loadableCards.some(c => busyId === String(c.id)) ||
                      shippableCards.some(c => busyId === String(c.id));

                    return (
                    <div
                      key={idx}
                      onClick={() => { void openSaleTrip(groupBusyKey, g); }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void openSaleTrip(groupBusyKey, g);
                        }
                      }}
                      title="คลิกเพื่อเปิดดู / จัดการ Sale Trip"
                      className={g.isOnHold
                        ? 'rounded-xl border-2 border-red-500 ring-2 ring-red-200/80 shadow-md overflow-hidden cursor-pointer hover:border-red-600 hover:shadow-lg transition-all'
                        : 'rounded-xl border border-gray-200 shadow-sm overflow-hidden cursor-pointer hover:border-[#0C447C] hover:shadow-md transition-all'}
                      style={{ background: g.isOnHold ? '#FFF8F8' : '#F9F9FB' }}
                    >
                      {g.isOnHold && (
                        <>
                          <div className="px-3 py-1.5 bg-red-600 text-white flex items-center justify-between gap-2 text-[11px] font-bold">
                            <span className="inline-flex items-center gap-1 min-w-0 truncate">
                              <AlertTriangle size={13} className="shrink-0 animate-pulse" />
                              ON-HOLD · ระงับการรับ/โหลดสินค้า
                            </span>
                            {g.latestHoldAtIso && (
                              <span className="shrink-0 text-[10px] font-semibold bg-red-700/80 px-1.5 py-0.5 rounded tabular-nums">
                                {formatThaiShortDateTime(g.latestHoldAtIso)}
                              </span>
                            )}
                          </div>
                          {g.holdReasons.length > 0 && (
                            <div className="px-3 py-1 bg-red-50 border-b border-red-200 text-[10px] font-semibold text-red-800 break-words">
                              เหตุผล: {g.holdReasons.join(' / ')}
                            </div>
                          )}
                        </>
                      )}
                      <div className="px-3 py-2 border-b border-gray-100 bg-white flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          {g.isTicketOnly ? (
                            <>
                              <div className="text-[11px] font-bold flex items-center gap-1 px-2 py-0.5 rounded-md text-purple-700 bg-purple-50 border border-purple-200">
                                <FileText size={10} /> ตั๋วคุม (ไม่ใช้รถ)
                              </div>
                              <div className="text-[11px] font-bold text-purple-800 bg-purple-100 px-2 py-0.5 rounded-md tabular-nums">
                                ตั๋วคุม {formatQty(g.ticketTon, 2)} ตัน
                              </div>
                            </>
                          ) : (
                            <>
                              <div className={`text-[11px] font-bold flex items-center gap-1 px-2 py-0.5 rounded-md ${
                                g.hasPickupDate
                                  ? 'text-[#0C447C] bg-[#F0F4F8]'
                                  : 'text-amber-700 bg-amber-50 border border-amber-200/70'
                              }`}>
                                <Clock size={10} /> {g.dateDisplay}
                              </div>
                              <div className="text-[11px] font-bold text-gray-700 bg-[#F1F3F5] px-2 py-0.5 rounded-md tabular-nums">
                                รวม {formatQty(g.totalTon, 2)} ตัน
                              </div>
                            </>
                          )}
                        </div>
                        {openingTripKey === groupBusyKey && (
                          <span className="text-[10px] font-semibold text-[#0C447C]">กำลังเปิด...</span>
                        )}
                      </div>
                      <div className="px-3 py-2 bg-white flex items-start gap-2">
                        <div className={`${g.isOnHold ? 'bg-red-600' : g.isTicketOnly ? 'bg-purple-600' : 'bg-[#1F2937]'} text-white p-1.5 rounded-lg shrink-0 flex items-center justify-center shadow-sm`}>
                          {g.isTicketOnly ? <FileText size={14} /> : <Truck size={14} />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <div className="font-bold text-sm text-gray-900 break-words" title={g.truck}>{g.truck}</div>
                            {g.cards.some(c => !isControlTicketPurchase(c) && c.truckPlateSource === 'WGHD') &&
                              !g.cards.some(c => !isControlTicketPurchase(c) && c.truckPlateSource && c.truckPlateSource !== 'WGHD') && (
                              <span className="shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                                รถจริงจากตาชั่ง
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] text-gray-500 mt-0.5">
                            <span>
                              {g.cards.length.toLocaleString('th-TH')} บิล{g.custCount > 1 ? ` · ${g.custCount} ลูกค้า` : ''}
                            </span>
                            {g.latestUpdatedAtIso && (
                              <span
                                className="inline-flex items-center gap-0.5 text-gray-500 font-medium tabular-nums"
                                title={`อัปเดตล่าสุด ${formatThaiDate(g.latestUpdatedAtIso, true)}`}
                              >
                                <Clock size={9} /> อัปเดต {formatThaiShortDateTime(g.latestUpdatedAtIso)}
                              </span>
                            )}
                          </div>
                          {(g.hasPreSling || g.hasLoadInOrder) && (
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              {g.hasPreSling && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                                  <PreSlingNetIcon /> Pre-Sling
                                </span>
                              )}
                              {g.hasLoadInOrder && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                                  <ListOrdered size={11} /> ขึ้นของตามลำดับ
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="p-1.5 space-y-1.5">
                        {g.cards.map(card => {
                          const overdue = card.daysOpen > 45 ? 'text-red-600' : card.daysOpen > 30 ? 'text-amber-600' : 'text-gray-400';
                          const isTicket = isControlTicketPurchase(card);
                          return (
                            <div
                              key={card.id}
                              data-testid={`paper-card-${card.id}`}
                              className={`rounded-lg p-2.5 shadow-sm relative overflow-hidden group border ${
                                card.isOnHold
                                  ? 'bg-red-50/60 border-red-300'
                                  : isTicket
                                    ? 'bg-purple-50/30 border-purple-200'
                                    : 'bg-white border-gray-100'
                              }`}
                            >
                              <div className="absolute top-0 left-0 w-1 h-full" style={{ background: card.isOnHold ? '#DC2626' : isTicket ? '#9333EA' : m.color }} />
                              <div className="flex items-center justify-between mb-1 pl-1">
                                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                  <span className="font-mono text-[11px] font-bold text-gray-800">{card.wfRef}</span>
                                  {card.isOnHold && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-red-600 text-white">
                                      ON-HOLD
                                    </span>
                                  )}
                                  {isTicket && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 border border-purple-200">
                                      ตั๋วคุม
                                    </span>
                                  )}
                                  {isTicket && stage === 'PICKING' && (
                                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">
                                      ตั้งลูกหนี้ 202 แล้ว
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div
                                className="text-[11px] font-semibold text-gray-700 pl-1 mb-1 truncate"
                                title={card.custName || 'ไม่ระบุลูกค้า'}
                              >
                                {card.custCode ? `[${card.custCode}] ` : ''}{card.custName || 'ไม่ระบุลูกค้า'}
                              </div>
                              <DocStageChip stage={card.docStage} className="mb-1 ml-1" />
                              {card.approved104EditAction && (
                                <div className="mb-1 ml-1">
                                  <span className="inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                    <AlertTriangle size={9} className="shrink-0" />
                                    อนุมัติคำขอ{card.approved104EditAction === 'CANCEL' ? 'ยกเลิก' : 'แก้ไข'}แล้ว · รอแก้ใบ 104 ใน WinSpeed
                                  </span>
                                </div>
                              )}
                              {card.wghdStatus != null && (
                                <div className="mb-1 ml-1 flex flex-wrap items-center gap-1">
                                  <span className={`inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                    card.wghdStatus === 3
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                      : card.wghdStatus === 2
                                        ? 'bg-purple-50 text-purple-700 border-purple-200'
                                        : 'bg-amber-50 text-amber-800 border-amber-200'
                                  }`}>
                                    ตาชั่ง: {card.wghdStatus === 2 ? 'ชั่งเข้าแล้ว · กำลังโหลด' : (card.wghdStatusText || 'กำลังชั่ง')}
                                    {card.wghdMoveBill ? ` · เที่ยว ${card.wghdMoveBill}` : ''}
                                  </span>
                                </div>
                              )}
                              <div className="flex flex-wrap gap-1 text-[9px] text-gray-500 pl-1">
                                {isTicket ? (
                                  <span className="bg-purple-50 text-purple-700 font-semibold px-1 rounded border border-purple-100 tabular-nums">
                                    {formatQty(card.qtyTon || 0, 2)} ตัน (ไม่นับน้ำหนักรถ)
                                  </span>
                                ) : card.drawnQtyTon && card.drawnQtyTon > 0 ? (
                                  <span className="bg-blue-50 text-[#0C447C] font-bold px-1 rounded border border-blue-100 tabular-nums">
                                    {formatQty(card.qtyTon || 0, 2)} / {formatQty(card.totalQtyTon || 0, 2)} ตัน
                                  </span>
                                ) : (
                                  <span className="bg-gray-100 px-1 rounded tabular-nums">{formatQty(card.qtyTon || 0, 2)} ตัน</span>
                                )}
                                {card.tripPickupDueDate && (
                                  <span className="bg-blue-50 text-[#0C447C] font-semibold px-1 rounded border border-blue-100">
                                    นัดรับ {formatThaiDate(card.tripPickupDueDate)}
                                  </span>
                                )}
                                {card.controlTicketNo && <span className="flex items-center gap-0.5 bg-gray-100 px-1 rounded"><FileText size={9} />{card.controlTicketNo}</span>}
                                {card.importedDocuNo && <span className="text-emerald-600 font-medium">{card.importedDocuNo}</span>}
                                <DocumentDate date={card.docuDate} draftDate={card.createdAt} isDraft={card.status === 'DRAFT' || card.docuType === 0}/>
                                <span className={`flex items-center gap-0.5 ${overdue}`}><Clock size={9} />{card.daysOpen}ว</span>
                                {card.status !== 'DRAFT' && card.controlTicketNo && (() => {
                                  const daysLeft = 180 - (card.daysOpen || 0);
                                  if (daysLeft <= 0) {
                                    return <span className="bg-red-50 text-red-700 font-bold px-1 rounded border border-red-200">⚠️ ตั๋วหมดอายุ</span>;
                                  }
                                  if (daysLeft <= 30) {
                                    return <span className="bg-amber-50 text-amber-800 font-bold px-1 rounded border border-amber-200">⚠️ ตั๋วเหลือ {daysLeft} วัน</span>;
                                  }
                                  return <span className="bg-purple-50 text-purple-700 px-1 rounded border border-purple-100">ตั๋วเหลือ {daysLeft} วัน</span>;
                                })()}
                              </div>

                              {card.couponNo && (
                                <div className="text-[10px] bg-indigo-50 text-indigo-900 px-1.5 py-0.5 rounded border border-indigo-100 mt-1.5 ml-1 font-medium">
                                  ตัดตั๋ว: <span className="font-bold font-mono">{card.couponNo}</span> · ผู้รับ: <span>{card.beneficiaryCustName || card.custName}</span> · เจ้าของตั๋ว: <span className="font-mono">{card.ownerCustCode || '-'}</span>
                                </div>
                              )}

                              {(!card.lineCnt || card.lineCnt === 0) ? (
                                <div className="text-[9px] bg-red-50 text-red-600 px-1.5 py-0.5 rounded-md font-bold flex items-center gap-1 mt-1.5 border border-red-100 ml-1">
                                  <AlertTriangle size={10} className="shrink-0" /> เอกสารเปล่า ควรยกเลิก
                                </div>
                              ) : null}

                              {canAct('invoice.post-native') && canShowPostInvoice(card) && (
                                <div className="mt-2 ml-1 flex flex-wrap items-center gap-1.5" onClick={e => e.stopPropagation()}>
                                  <NativeInvoiceButton soid={card.bookingSoid || card.id} onCreated={load} compact />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      {draftConfirmableCards.length > 0 && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={`btn-confirm-trip-${g.groupKey}`}
                            disabled={isGroupBusy}
                            onClick={e => {
                              e.stopPropagation();
                              void confirmGroupTrip(groupBusyKey, g, draftConfirmableCards);
                            }}
                            className="w-full h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm transition-colors"
                          >
                            <CheckCircle2 size={14} />
                            {isGroupBusy
                              ? 'กำลังยืนยัน...'
                              : draftConfirmableCards.length > 1
                                ? `ยืนยัน (${draftConfirmableCards.length} บิล) ทั้งเที่ยว`
                                : 'ยืนยัน'}
                          </button>
                        </div>
                      )}
                      {pickableCards.length > 0 && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={pickableCards.length === 1 ? `btn-advance-so-${pickableCards[0].id}` : `btn-advance-truck-${g.groupKey}`}
                            disabled={isGroupBusy}
                            onClick={e => {
                              e.stopPropagation();
                              void advanceGroupToPicking(groupBusyKey, pickableCards);
                            }}
                            className="w-full h-8 px-3 rounded-lg text-white text-xs font-bold disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm transition-opacity hover:opacity-95"
                            style={{ background: m.color }}
                          >
                            {pickableCards.length > 1
                              ? `เริ่มรับสินค้า (${pickableCards.length} บิล)`
                              : 'เริ่มรับสินค้า'}
                            <ArrowRight size={13} />
                          </button>
                        </div>
                      )}
                      {ticketIssuableCards.length > 0 && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={ticketIssuableCards.length === 1 ? `btn-issue-ticket-104-${ticketIssuableCards[0].id}` : `btn-issue-ticket-104-group-${g.groupKey}`}
                            disabled={isGroupBusy}
                            onClick={e => {
                              e.stopPropagation();
                              void advanceGroupToPicking(groupBusyKey, ticketIssuableCards, true);
                            }}
                            className="w-full h-8 px-3 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm transition-colors"
                          >
                            {ticketIssuableCards.length > 1
                              ? `ออกใบสั่งขาย / ตั๋วปุ๋ย (${ticketIssuableCards.length} บิล)`
                              : 'ออกใบสั่งขาย / ตั๋วปุ๋ย'}
                            <ArrowRight size={13} />
                          </button>
                        </div>
                      )}
                      {g.isTicketOnly && stage === 'PICKING' && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={`btn-open-control-ticket-${g.groupKey}`}
                            onClick={e => {
                              e.stopPropagation();
                              useAppStore.getState().navigate('control-ticket');
                            }}
                            className="w-full h-8 px-3 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-800 border border-purple-200 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors"
                          >
                            <FileText size={13} />
                            ดูชุดตั๋วคุม
                            <ArrowRight size={13} />
                          </button>
                        </div>
                      )}
                      {loadableCards.length > 0 && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={loadableCards.length === 1 ? `btn-load-so-${loadableCards[0].id}` : `btn-load-truck-${g.groupKey}`}
                            disabled={isGroupBusy}
                            onClick={e => {
                              e.stopPropagation();
                              void advanceGroupToLoaded(groupBusyKey, loadableCards);
                            }}
                            className="w-full h-8 px-3 rounded-lg text-white text-xs font-bold disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm transition-opacity hover:opacity-95"
                            style={{ background: m.color }}
                          >
                            {loadableCards.length > 1
                              ? `โหลดสินค้าทั้งคัน (${loadableCards.length} บิล)`
                              : 'โหลดสินค้า'}
                            <ArrowRight size={13} />
                          </button>
                        </div>
                      )}
                      {!g.isTicketOnly && ['CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED'].includes(stage) && (
                        <div className="px-2 pb-1.5 pt-0.5">
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              void openVisualLoaderForCards(g.cards, {
                                markLoaded: false,
                                readOnly: !canUsePaperOps || stage === 'SHIPPED',
                              });
                            }}
                            className="w-full h-7 px-2.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[#0C447C] text-[11px] font-bold flex items-center justify-center gap-1.5 transition-colors"
                          >
                            <Truck size={12} /> ผังรถ / แผนการโหลด
                          </button>
                        </div>
                      )}
                      {shippableCards.length > 0 && (
                        <div className="px-2 pb-2 pt-0.5">
                          <button
                            type="button"
                            data-testid={shippableCards.length === 1 ? `btn-ship-so-${shippableCards[0].id}` : `btn-ship-truck-${g.groupKey}`}
                            disabled={isGroupBusy}
                            onClick={e => {
                              e.stopPropagation();
                              setShipModalConfig({ isOpen: true, soIds: shippableCards.map(c => c.id) });
                            }}
                            className="w-full h-8 px-3 rounded-lg text-white text-xs font-bold disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm transition-opacity hover:opacity-95"
                            style={{ background: m.color }}
                          >
                            {shippableCards.length > 1
                              ? `ส่งออกจากตาชั่ง (${shippableCards.length} บิล)`
                              : 'ส่งออกจากตาชั่ง'}
                            <Truck size={13} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                  })}
                  {groups.length === 0 && <div className="text-center text-gray-300 text-xs py-6">—</div>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      )}

      {printSoIds !== null && <PaperDocModal soIds={printSoIds} onClose={() => { setPrintSoIds(null); load(); }} />}
      {qrTrackingEnabled && showScan && <ScanModal onClose={() => setShowScan(false)} onDone={load} />}
      <EditRequestModal
        isOpen={requestModalConfig.isOpen}
        soid={requestModalConfig.card?.id ?? null}
        wfRef={requestModalConfig.card?.wfRef || ''}
        deliveryNo={requestModalConfig.card?.deliveryNo}
        initialType={requestModalConfig.type}
        onClose={() => setRequestModalConfig({ isOpen: false, type: 'EDIT', card: null })}
        onSubmitted={(res) => {
          void appAlert(res.message, 'success');
          void load();
        }}
      />
      <QuickShipModal
        isOpen={shipModalConfig.isOpen}
        onClose={() => setShipModalConfig({ isOpen: false, soIds: [] })}
        soIds={shipModalConfig.soIds}
        onSuccess={load}
      />
      {qrTrackingEnabled && (
        <LostPapersModal
          isOpen={showLostModal}
          items={lostPapers}
          canManage={canUsePaperOps}
          onClose={() => setShowLostModal(false)}
          onChanged={load}
        />
      )}
      <SOCancelDeleteModal
        isOpen={cancelModalConfig.isOpen}
        mode={cancelModalConfig.mode}
        targetTitle={cancelModalConfig.card?.wfRef || 'เอกสาร'}
        onClose={() => setCancelModalConfig({ isOpen: false, card: null, mode: 'CANCEL' })}
        onConfirm={async (reasonCode, reasonText) => {
          const card = cancelModalConfig.card;
          if (!card) return;
          setBusyId(String(card.id));
          try {
            if (cancelModalConfig.mode === 'DELETE') {
              await deleteSO(card.id, { reasonCode, reasonText });
            } else {
              await cancelSO(card.id, { reasonCode, reasonText });
            }
            await load();
          } finally {
            setBusyId(null);
          }
        }}
      />
      <TripSummaryModal
        isOpen={!!viewingTrip}
        onClose={() => setViewingTrip(null)}
        trip={viewingTrip}
        onUpdate={() => { void load(); }}
        onEditBill={(soId) => {
          setViewingTrip(null);
          useAppStore.getState().navigate('sales', { soId: Number(soId), action: 'edit' });
        }}
      />

      {visualLoaderTarget && (
        <VisualTruckLoader
          tripId={visualLoaderTarget.tripId}
          order={visualLoaderTarget.order || undefined}
          markLoaded={Boolean(visualLoaderTarget.markLoaded)}
          readOnly={Boolean(visualLoaderTarget.readOnly)}
          onSaved={() => { void load(); }}
          onCancel={() => setVisualLoaderTarget(null)}
        />
      )}
    </div>
  );
}

function CancelledOrdersView({ onBack }: { onBack: () => void }) {
  const [orders, setOrders] = useState<SalesOrder[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchSalesOrders({ status: 'CANCELLED', limit: 100 })
      .then(res => setOrders(res.data))
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="h-full flex flex-col w-full bg-white overflow-hidden max-w-full">
      <div className="px-4 py-3 sm:px-6 sm:py-5 border-b border-gray-200 bg-white shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 sm:gap-4">
          <button onClick={onBack} className="p-1 sm:p-2 -ml-1 sm:-ml-2 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded-lg sm:rounded-xl transition-colors">
            <ArrowLeft className="w-5 h-5 sm:w-6 sm:h-6" />
          </button>
          <div>
            <h2 className="text-lg sm:text-2xl font-black text-gray-800 flex items-center gap-2">
              <FileText className="w-5 h-5 sm:w-[26px] sm:h-[26px] text-gray-400" /> เอกสารที่ถูกยกเลิก (100 รายการล่าสุด)
            </h2>
          </div>
        </div>
        <button onClick={() => { setLoading(true); fetchSalesOrders({ status: 'CANCELLED', limit: 100 }).then(res => setOrders(res.data)).finally(() => setLoading(false)); }} className="h-9 w-9 sm:h-10 sm:w-10 flex items-center justify-center rounded-lg sm:rounded-xl border border-gray-200 bg-white hover:bg-gray-50 shrink-0">
          <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
        </button>
      </div>
      
      <div className="flex-1 overflow-y-auto bg-gray-50/50 p-3 sm:p-6">
        <div className="w-full bg-white rounded-none sm:rounded-lg sm:rounded-2xl border-y sm:border border-gray-200 shadow-sm sm:shadow-sm shadow-none overflow-hidden flex flex-col">
          {loading ? (
            <div className="py-20 flex justify-center text-gray-400"><RefreshCw className="animate-spin" size={32} /></div>
          ) : (
            <div className="overflow-x-auto w-full scrollbar-hide">
            <table className="w-full text-sm min-w-full">
              <thead className="bg-gray-50 border-b border-gray-200 text-gray-600 whitespace-nowrap">
                <tr>
                  <th className="px-6 py-4 text-left font-semibold whitespace-nowrap">เลขที่ใบสั่งขาย</th>
                  <th className="px-6 py-4 text-left font-semibold whitespace-nowrap">ลูกค้า</th>
                  <th className="px-6 py-4 text-right font-semibold whitespace-nowrap">วันที่สร้าง / ยกเลิก</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {orders.map(o => (
                  <tr key={o.id} className="hover:bg-gray-50/80 transition-colors">
                    <td className="px-6 py-4 font-mono font-bold text-gray-700 whitespace-nowrap">{o.wfRef}</td>
                    <td className="px-6 py-4 text-gray-600 whitespace-nowrap">{o.custName}</td>
                    <td className="px-6 py-4 text-right text-gray-500 whitespace-nowrap">
                      {o.createdAt ? formatThaiDate(o.createdAt, true) : '—'}
                    </td>
                  </tr>
                ))}
                {orders.length === 0 && (
                  <tr>
                    <td colSpan={3} className="px-6 py-12 text-center text-gray-400 font-medium whitespace-nowrap">ไม่พบเอกสารที่ถูกยกเลิก</td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
