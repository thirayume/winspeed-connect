import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Package, RefreshCw, Search, X, Scale, Truck, PauseOctagon, Bell,
  Calendar, Clock, ClipboardList, ListOrdered, Unlock, ExternalLink,
  ChevronDown, ChevronRight, Gift, Layers, Ticket, Activity, AlertTriangle,
} from 'lucide-react';
import {
  fetchTripBoard, fetchEditRequests, moveToPicking, confirmLoading, unlockSO, createUnlockRequest,
  fetchGiveawayHandoutQueue,
  type EditRequestRow, type TripBoardRow, type TripBooking, type TripCustomer, type TripLine,
} from '../../services/api';
import { GiveawayHandoutQueuePanel } from '../giveaway/GiveawayHandoutQueuePanel';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { useCan } from '../../utils/capabilities';
import { useSocketEvents } from '../../hooks/useSocket';
import { VisualTruckLoader, type VisualTruckLoaderConfirmMeta } from './VisualTruckLoader';
import { LoadingPlanPanel } from '../sales/SaleTripBoardPage';
import { WeighingReportsPage } from '../reports/WeighingReportsPage';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appAlert, appPrompt } from '../ui/AppAlert';
import { AlertDialog } from '../ui/AlertDialog';
import { isControlTicketPlate } from '../../utils/plate';
import { DocumentDate } from '../common/DocumentDate';
import { RecordTracePopover, SaleOwnerBadge } from '../common/RecordTracePopover';
import { deriveSaleOwners, isCreatedOnBehalf } from '../../utils/recordTrace';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { formatMoney } from '../../utils/number';
import type { SalesOrder, SOPrefix } from '../../types';

export type StorePortalTab = 'SCHEDULED' | 'UNSCHEDULED' | 'WEIGHING';

const NAVY = '#0C447C';

const ton = (v: unknown) =>
  Number(v ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 3 });

const thDate = (v?: string | null) => {
  if (!v) return '—';
  const out = formatThaiDate(v);
  return out === '-' ? '—' : out;
};

const PHASE_STYLE: Record<string, string> = {
  PLANNED:    'bg-gray-100 text-gray-600 border-gray-200',
  REGISTERED: 'bg-sky-50 text-sky-800 border-sky-200',
  LOADING:    'bg-amber-50 text-amber-900 border-amber-200',
  PARTIAL:    'bg-orange-50 text-orange-900 border-orange-200',
  SHIPPED:    'bg-emerald-50 text-emerald-800 border-emerald-200',
};

const WORKFLOW_BADGE: Record<'PENDING_APPROVAL' | 'CONFIRMED' | 'PICKING' | 'LOADED', { label: string; cls: string }> = {
  PENDING_APPROVAL: { label: '103 · รออนุมัติ AI', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  CONFIRMED: { label: 'รอจัดส่ง (103)', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  PICKING:   { label: 'กำลังรับสินค้า', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  LOADED:    { label: 'โหลดแล้ว · รอชั่งออก', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
};

const prefixClass = (p?: string | null) =>
  p === 'K' ? 'bg-violet-50 text-violet-800 border-violet-200'
            : 'bg-blue-50 text-blue-800 border-blue-200';

function toVisualLoaderOrder(row: TripBoardRow, cust: TripCustomer, b: TripBooking): SalesOrder {
  const soidNum = Number(b.soid ?? b.memberId);
  return {
    id: soidNum,
    wfRef: b.docuNo || String(soidNum),
    soPrefix: (b.soPrefix || 'I') as SOPrefix,
    custId: String(cust.custId || ''),
    custCode: cust.custCode || null,
    custName: cust.custName || '',
    tripId: typeof row.tripId === 'number' ? row.tripId : undefined,
    tripCode: row.tripCode || undefined,
    truckPlate: row.transRegistration || '',
    pSling: Boolean(row.preSlingRequired),
    status: (b.workflowStatus || 'PICKING') as any,
    createdAt: b.createdAt || row.createdAt || undefined,
    pickupDueDate: row.pickupDueDate || null,
    lines: (b.lines || []).map((l: TripLine, i: number) => ({
      lineNo: Number(l.listNo || i + 1),
      lineNum: Number(l.listNo || i + 1),
      goodId: String(l.goodId ?? l.goodCode ?? i + 1),
      goodCode: l.goodCode || '',
      goodName: l.goodName || '',
      qtyTon: Number(l.qtyTon || 0),
      qtyBag: Number(l.qtyBag || 0),
      pricePerTon: Number(l.pricePerTon || 0),
      netPricePerTon: Number(l.netPricePerTon ?? l.pricePerTon ?? 0),
      lineAmount: Number(l.lineAmount || 0),
      isGiveaway: Boolean(l.isGiveaway),
      loadSequence: l.loadSequence != null ? Number(l.loadSequence) : undefined,
      masterQty: l.masterQty != null ? Number(l.masterQty) : undefined,
      childQty: l.childQty != null ? Number(l.childQty) : undefined,
      salesMasterQty: l.salesMasterQty != null ? Number(l.salesMasterQty) : null,
      salesChildQty: l.salesChildQty != null ? Number(l.salesChildQty) : null,
      refControlTicketNo: l.refControlTicketNo || undefined,
      isControlTicketDrawn: Boolean(l.isControlTicketDrawn),
    })),
    splitSpecified: Boolean(b.splitSpecified),
    truckTypeName: b.truckTypeName || row.truckTypeName || null,
    truckTypeVerifiedByWarehouse: Boolean(row.truckTypeVerifiedByWarehouse),
    isTrailerTruck: Boolean(b.isTrailerTruck ?? row.isTrailerTruck),
    ...(b.truckTypeId ? { truckTypeId: b.truckTypeId } : row.truckTypeId ? { truckTypeId: row.truckTypeId } : {}),
  } as SalesOrder;
}

function WarehouseLineRow({
  l,
  isTrailerTruck,
  orderSplitSpecified,
}: {
  l: TripLine;
  isTrailerTruck?: boolean;
  orderSplitSpecified?: boolean;
}) {
  const showSplit = !l.isGiveaway && Boolean(
    isTrailerTruck ||
    orderSplitSpecified ||
    l.splitSpecified ||
    Number(l.childQty ?? 0) > 0,
  );
  return (
    <tr className="border-t border-gray-100 hover:bg-gray-50/60">
      <td className="px-2 py-1.5 text-center text-gray-400 tabular-nums">
        {l.loadSequence ?? '—'}
      </td>
      <td className="px-2 py-1.5 font-mono text-[11px] text-gray-600">{l.goodCode || '—'}</td>
      <td className="px-2 py-1.5">
        <span className="text-gray-800">{l.goodName || '—'}</span>
        <span className="ml-1.5 inline-flex flex-wrap gap-1 align-middle">
          {!!l.isGiveaway && (
            <span className="inline-flex items-center gap-0.5 rounded border border-pink-200 bg-pink-50 px-1 py-px text-[10px] text-pink-700">
              <Gift size={9} /> ของแถม
            </span>
          )}
          {showSplit && (
            <span className="inline-flex items-center gap-0.5 rounded border border-indigo-200 bg-indigo-50 px-1 py-px text-[10px] text-indigo-700">
              <Layers size={9} /> แม่ {ton(l.masterQty)} / ลูก {ton(l.childQty)}
            </span>
          )}
          {l.refControlTicketNo && (
            <span className="inline-flex items-center gap-0.5 rounded border border-teal-200 bg-teal-50 px-1 py-px text-[10px] text-teal-700">
              <Ticket size={9} /> {l.refControlTicketNo}
            </span>
          )}
        </span>
      </td>
      <td className="px-2 py-1.5 text-right tabular-nums text-gray-800">{l.isGiveaway ? '—' : ton(l.qtyTon)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">
        {l.qtyBag ? `${Number(l.qtyBag).toLocaleString('th-TH')}${l.isGiveaway ? ' ชิ้น' : ''}` : '—'}
      </td>
    </tr>
  );
}

export const StorePortal = ({ initialTab }: { initialTab?: StorePortalTab }) => {
  const user = useAuthStore(s => s.user);
  const role = user?.role || '';
  const actions = user?.capabilities?.actions;
  const navigate = useAppStore(s => s.navigate);
  const can = useCan();

  const canViewQueue = useMemo(() => {
    if (actions?.includes('trip.view')) return true;
    return ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(role);
  }, [actions, role]);

  const canViewWeighing = useMemo(
    () => ['WAREHOUSE', 'WEIGHBRIDGE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(role),
    [role],
  );
  const canOperateWarehouse = useMemo(
    () => ['WAREHOUSE', 'ADMIN', 'C_LEVEL'].includes(role),
    [role],
  );
  const canUnlockDirect = useMemo(
    () => ['APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'].includes(role),
    [role],
  );
  const canOpenSales = can('so.view');
  const canIssueNative703 = can('giveaway.issue-native-703');
  const hideAmount = role === 'WAREHOUSE' || role === 'WEIGHBRIDGE';

  const defaultTab: StorePortalTab = useMemo(() => {
    if (initialTab === 'WEIGHING' && canViewWeighing) return 'WEIGHING';
    if (initialTab === 'UNSCHEDULED' && canViewQueue) return 'UNSCHEDULED';
    if (initialTab === 'SCHEDULED' && canViewQueue) return 'SCHEDULED';
    if (!canViewQueue && canViewWeighing) return 'WEIGHING';
    return 'SCHEDULED';
  }, [initialTab, canViewQueue, canViewWeighing]);

  const [activeTab, setActiveTab] = useState<StorePortalTab>(defaultTab);
  useEffect(() => { setActiveTab(defaultTab); }, [defaultTab]);

  const [rows, setRows] = useState<TripBoardRow[]>([]);
  const [pendingEditReqs, setPendingEditReqs] = useState<EditRequestRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [workflowFilter, setWorkflowFilter] = useState<'ALL' | 'PENDING_APPROVAL' | 'CONFIRMED' | 'PICKING' | 'LOADED'>('ALL');
  const [rangeMode, setRangeMode] = useState<'30d' | 'all'>('30d');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [busySoid, setBusySoid] = useState<number | null>(null);
  const [actionError, setActionError] = useState('');
  const [sequenceConfig, setSequenceConfig] = useState<{ order: SalesOrder; markLoaded?: boolean } | null>(null);
  const [planModalConfig, setPlanModalConfig] = useState<{ tripId: number | string; markLoaded?: boolean } | null>(null);
  const [expandedBookings, setExpandedBookings] = useState<Record<string, boolean>>({});
  const [giveawayHandoutSoId, setGiveawayHandoutSoId] = useState<number | null>(null);
  const [native703FeatureEnabled, setNative703FeatureEnabled] = useState(false);
  const [pendingGiveawaySoids, setPendingGiveawaySoids] = useState<Set<number>>(new Set());
  const loadSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const loadData = useCallback(async () => {
    if (!canViewQueue || activeTab === 'WEIGHING') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeq.current;
    setLoading(true);
    setErr(null);
    try {
      const [boardRes, reqsRes, handoutRes] = await Promise.all([
        fetchTripBoard({
          includeStandalone103: true,
          warehouseQueue: true,
          search: debouncedSearch.trim() || undefined,
          docDateFrom: rangeMode === '30d' ? bangkokDate(30) : undefined,
          dateFrom: activeTab === 'SCHEDULED' && dateFrom ? dateFrom : undefined,
          dateTo: activeTab === 'SCHEDULED' && dateTo ? dateTo : undefined,
        }, { signal: controller.signal }),
        fetchEditRequests({ status: 'PENDING' }, { signal: controller.signal }).catch(() => ({ data: [] as EditRequestRow[] })),
        canIssueNative703
          ? fetchGiveawayHandoutQueue({ tab: 'PENDING' }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (seq !== loadSeq.current) return;
      setRows(boardRes.data || []);
      setPendingEditReqs(reqsRes.data || []);
      if (handoutRes) {
        setNative703FeatureEnabled(Boolean(handoutRes.featureEnabled && handoutRes.isNativeTarget));
        setPendingGiveawaySoids(new Set(
          (handoutRes.pending || [])
            .map(p => Number(p.SoId || 0))
            .filter(id => id > 0)
        ));
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || seq !== loadSeq.current) return;
      setRows([]);
      setErr(e?.message || 'โหลดคิวคลังสินค้าไม่สำเร็จ');
    }
    if (seq === loadSeq.current) {
      setLoading(false);
      setLoaded(true);
    }
  }, [canViewQueue, canIssueNative703, activeTab, debouncedSearch, rangeMode, dateFrom, dateTo]);

  useEffect(() => {
    void loadData();
    return () => {
      loadSeq.current++;
      abortRef.current?.abort();
    };
  }, [loadData]);

  useSocketEvents(['so_updated', 'edit_request', 'trip_updated'], loadData);

  const editRequestsBySoid = useMemo(() => {
    const map: Record<string, EditRequestRow[]> = {};
    for (const r of pendingEditReqs) {
      if (!r.soid) continue;
      const k = String(r.soid);
      if (!map[k]) map[k] = [];
      if (!map[k].some(x => String(x.id) === String(r.id))) map[k].push(r);
    }
    return map;
  }, [pendingEditReqs]);

  const holdAlerts = useMemo(() => pendingEditReqs.filter(r => Boolean(r.holdTruck)), [pendingEditReqs]);
  const infoAlerts = useMemo(() => pendingEditReqs.filter(r => !r.holdTruck), [pendingEditReqs]);

  const matchesWorkflow = useCallback((r: TripBoardRow) => {
    if (workflowFilter === 'ALL') return true;
    const bookings = r.customers.flatMap(c => c.bookings);
    return bookings.some(b => (b.workflowStatus || 'CONFIRMED') === workflowFilter);
  }, [workflowFilter]);

  const scheduledRows = useMemo(
    () => rows.filter(r => Boolean(r.pickupDueDate) && matchesWorkflow(r)),
    [rows, matchesWorkflow],
  );
  const unscheduledRows = useMemo(
    () => rows.filter(r => !r.pickupDueDate && matchesWorkflow(r)),
    [rows, matchesWorkflow],
  );

  const countBills = (list: TripBoardRow[]) =>
    list.reduce((sum, r) => sum + r.customers.reduce((s, c) => s + c.bookings.length, 0), 0);
  const formatBillTrip = (bills: number, trips: number) =>
    bills > 0 || trips > 0 ? `${bills.toLocaleString('th-TH')} บิล / ${trips.toLocaleString('th-TH')} ทริป` : '0';

  const scheduledBills = useMemo(() => countBills(scheduledRows), [scheduledRows]);
  const unscheduledBills = useMemo(() => countBills(unscheduledRows), [unscheduledRows]);
  const totalBills = useMemo(() => countBills(rows), [rows]);

  const displayedRows = activeTab === 'UNSCHEDULED' ? unscheduledRows : scheduledRows;

  const tally = useMemo(() => {
    let bills = 0;
    let picking = 0;
    let loadedCnt = 0;
    let totalTon = 0;
    for (const r of displayedRows) {
      totalTon += Number(r.capacity.plannedTon || 0);
      for (const c of r.customers) {
        for (const b of c.bookings) {
          bills++;
          if (b.workflowStatus === 'PICKING') picking++;
          else if (b.workflowStatus === 'LOADED') loadedCnt++;
        }
      }
    }
    return { cards: displayedRows.length, bills, picking, loadedCnt, totalTon };
  }, [displayedRows]);

  const setQuickRange = (daysAhead: number | null) => {
    if (daysAhead === null) { setDateFrom(''); setDateTo(''); return; }
    const today = bangkokDate();
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + daysAhead);
    setDateFrom(today);
    setDateTo(d.toISOString().slice(0, 10));
  };

  async function runBookingAction(soid: number, fn: () => Promise<unknown>) {
    setBusySoid(soid);
    try {
      await fn();
      await loadData();
    } catch (e: unknown) {
      setActionError((e as Error).message || 'เกิดข้อผิดพลาดในการดำเนินการ');
    } finally {
      setBusySoid(null);
    }
  }

  const handleConfirmSequence = async (
    seqMapping: Record<number, number>,
    overloadReason?: string,
    meta?: VisualTruckLoaderConfirmMeta,
  ) => {
    if (!sequenceConfig?.order) return;
    const seqArray = Object.entries(seqMapping).map(([lineNo, seq]) => ({
      lineNum: Number(lineNo),
      seq,
    }));
    const targetId = Number(sequenceConfig.order.id);
    setBusySoid(targetId);
    try {
      await confirmLoading(targetId, seqArray, overloadReason, meta);
      setSequenceConfig(null);
      await loadData();
    } catch (e: any) {
      setActionError(e?.message || 'ยืนยันการโหลดสินค้าไม่สำเร็จ');
    } finally {
      setBusySoid(null);
    }
  };

  const todayIso = bangkokDate();

  return (
    <div className="h-full flex flex-col w-full overflow-hidden max-w-full" style={{ background: '#F1EFE8' }}>
      {/* Header */}
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2" style={{ color: NAVY }}>
            <Package className="w-5 h-5 sm:w-6 sm:h-6" /> คลัง / รับสินค้า
          </h1>
          <p className="hidden sm:block text-xs text-gray-500 mt-0.5">
            ศูนย์รวมคิวนัดรับ 103 · เริ่มรับสินค้า/ออก 104 · จัดลำดับโหลด · และสถานะการชั่งรถ (WGHD) จากแหล่งข้อมูลเดียว
          </p>
        </div>
        {activeTab !== 'WEIGHING' && (
          <button
            onClick={loadData}
            disabled={loading}
            aria-label="รีเฟรชรายการคลัง"
            className="h-9 px-3 flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-50 shrink-0 disabled:opacity-50"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
            <span className="hidden sm:inline">รีเฟรช</span>
          </button>
        )}
      </div>

      {/* 3 Unified Tabs */}
      <div className="flex px-2 sm:px-4 pt-2 bg-white border-b border-gray-200 overflow-x-auto scrollbar-hide shrink-0 gap-1">
        {canViewQueue && (
          <button
            onClick={() => setActiveTab('SCHEDULED')}
            className={`flex items-center gap-2 px-4 py-2.5 sm:px-5 font-semibold text-xs sm:text-sm border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'SCHEDULED' ? 'border-[#0C447C] text-[#0C447C]' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Truck className="w-4 h-4" />
            <span>โกดัง · คิวนัดรับ</span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums whitespace-nowrap ${
              activeTab === 'SCHEDULED' ? 'bg-blue-100 text-[#0C447C]' : 'bg-gray-100 text-gray-600'
            }`}>
              {formatBillTrip(scheduledBills, scheduledRows.length)}
            </span>
          </button>
        )}
        {canViewQueue && (
          <button
            onClick={() => setActiveTab('UNSCHEDULED')}
            className={`flex items-center gap-2 px-4 py-2.5 sm:px-5 font-semibold text-xs sm:text-sm border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'UNSCHEDULED' ? 'border-[#0C447C] text-[#0C447C]' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Clock className="w-4 h-4" />
            <span>ยังไม่ระบุวันนัดรับ</span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums whitespace-nowrap ${
              activeTab === 'UNSCHEDULED'
                ? 'bg-amber-100 text-amber-800'
                : unscheduledRows.length > 0
                  ? 'bg-amber-50 text-amber-700'
                  : 'bg-gray-100 text-gray-600'
            }`}>
              {formatBillTrip(unscheduledBills, unscheduledRows.length)}
            </span>
          </button>
        )}
        {canViewWeighing && (
          <button
            onClick={() => setActiveTab('WEIGHING')}
            className={`flex items-center gap-2 px-4 py-2.5 sm:px-5 font-semibold text-xs sm:text-sm border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'WEIGHING' ? 'border-[#0C447C] text-[#0C447C]' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Scale className="w-4 h-4" />
            <span>สถานะการชั่งรถ (WGHD)</span>
          </button>
        )}
      </div>

      {/* Tab 3: WGHD Live & Audit History */}
      {activeTab === 'WEIGHING' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <WeighingReportsPage embedded />
        </div>
      ) : (
        <>
          {/* Filter Bar */}
          <div className="p-3 sm:px-4 bg-white border-b border-gray-100 shrink-0 space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={15} />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') loadData(); }}
                  placeholder="ค้นหา ทะเบียนรถ / ลูกค้า / รหัสลูกค้า / เลขที่เอกสาร (103) / รหัสทริป..."
                  className="w-full rounded-xl border border-gray-200 py-2 pl-9 pr-8 text-xs sm:text-sm focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
                />
                {search && (
                  <button onClick={() => setSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                    <X size={14} />
                  </button>
                )}
              </div>

              <div className="inline-flex items-center rounded-xl border border-gray-200 bg-gray-100 p-0.5 text-[11px] font-bold">
                <button
                  type="button"
                  onClick={() => setRangeMode('30d')}
                  className={`px-2.5 py-1.5 rounded-lg transition-colors ${rangeMode === '30d' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
                >
                  30 วันล่าสุด
                </button>
                <button
                  type="button"
                  onClick={() => setRangeMode('all')}
                  className={`px-2.5 py-1.5 rounded-lg transition-colors ${rangeMode === 'all' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
                >
                  ทั้งหมด
                </button>
              </div>
              <select
                aria-label="สถานะงานคลัง"
                value={workflowFilter}
                onChange={e => setWorkflowFilter(e.target.value as any)}
                className="h-9 rounded-xl border border-gray-200 bg-white px-3 text-xs font-semibold text-gray-700"
              >
                <option value="ALL">ทุกขั้นตอน ({formatBillTrip(totalBills, rows.length)})</option>
                <option value="PENDING_APPROVAL">103 · รออนุมัติ AI</option>
                <option value="CONFIRMED">103 + AI · รอจัดส่ง / รอเริ่มรับสินค้า</option>
                <option value="PICKING">กำลังรับสินค้า (ออก 104 แล้ว)</option>
                <option value="LOADED">โหลดแล้ว · รอชั่งออก (WGHD)</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-gray-500">
                <span className="rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-[11px] font-semibold text-[#0C447C]">
                  {activeTab === 'SCHEDULED' ? 'เรียงตามวันนัดรับ: เก่า → ใหม่' : 'รายการที่ยังไม่ได้กำหนดวันนัดรับ'}
                </span>
                <span>
                  แสดง <b>{tally.bills}</b> บิล / <b>{tally.cards}</b> ทริป · <b>{ton(tally.totalTon)}</b> ตัน
                  {tally.picking > 0 && <span className="ml-1.5 text-amber-700 font-semibold">· กำลังรับสินค้า {tally.picking}</span>}
                  {tally.loadedCnt > 0 && <span className="ml-1.5 text-emerald-700 font-semibold">· รอชั่งออก {tally.loadedCnt}</span>}
                </span>
              </div>

              {activeTab === 'SCHEDULED' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-gray-600 flex items-center gap-1">
                    <Calendar size={12} className="text-[#0C447C]" /> ช่วงวันนัดรับ:
                  </span>
                  <div className="w-32">
                    <ThaiDatePicker
                      value={dateFrom}
                      onChange={setDateFrom}
                      ariaLabel="จากวันนัดรับ"
                      placeholder="จากวันที่"
                      className="w-full rounded-lg border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
                    />
                  </div>
                  <span className="text-gray-400">ถึง</span>
                  <div className="w-32">
                    <ThaiDatePicker
                      value={dateTo}
                      onChange={setDateTo}
                      ariaLabel="ถึงวันนัดรับ"
                      placeholder="ถึงวันที่"
                      className="w-full rounded-lg border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
                    />
                  </div>
                  <button type="button" onClick={() => setQuickRange(0)} className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]">วันนี้</button>
                  <button type="button" onClick={() => setQuickRange(7)} className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]">7 วันข้างหน้า</button>
                  {(dateFrom || dateTo) && (
                    <button type="button" onClick={() => setQuickRange(null)} className="rounded-lg border border-red-200 bg-red-50 px-2 py-1 text-[11px] font-medium text-red-600 hover:bg-red-100">ล้างวันที่</button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Content Scroll Area */}
          <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3">
            {/* Real-time HOLD / Edit alerts */}
            {pendingEditReqs.length > 0 && (
              <div className="space-y-2">
                {holdAlerts.length > 0 && (
                  <div className="rounded-xl border border-red-300 bg-red-50 p-3 shadow-sm">
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-red-800 mb-2">
                      <PauseOctagon size={16} className="text-red-600 shrink-0" />
                      <span>แจ้งเตือนด่วน: ต้อง HOLD การโหลดสินค้า ({holdAlerts.length} รายการ)</span>
                    </div>
                    <div className="space-y-1.5">
                      {holdAlerts.map(r => (
                        <div key={String(r.id)} className="rounded-lg border border-red-200 bg-white px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <span className="inline-flex items-center rounded bg-red-100 text-red-700 font-bold px-1.5 py-0.5 mr-1.5 text-[10px]">
                              {r.requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'}
                            </span>
                            <span className="font-mono font-bold text-gray-900">{r.issuedDeliveryNo ? `104: ${r.issuedDeliveryNo}` : (r.docuNo || r.soid)}</span>
                            {(r.truckPlate || r.transRegistration) && (
                              <span className="ml-1.5 font-mono text-gray-600">· {r.truckPlate || r.transRegistration}</span>
                            )}
                            {r.custName && <span className="ml-1.5 text-gray-700">· {r.custName}</span>}
                            <div className="mt-1 text-red-800 font-semibold">
                              เหตุผล: {r.reasonText || r.reasonCode}{r.reasonDetail ? ` — ${r.reasonDetail}` : ''}
                            </div>
                          </div>
                          <span className="text-[11px] text-gray-500 shrink-0">โดย {r.requestedByName || 'Sales'}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {infoAlerts.length > 0 && (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 shadow-sm">
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-amber-900 mb-2">
                      <Bell size={16} className="text-amber-600 shrink-0" />
                      <span>แจ้งเตือนคำขอแก้ไขจากฝ่ายขาย — ไม่ต้อง Hold รถ ({infoAlerts.length} รายการ)</span>
                    </div>
                    <div className="space-y-1.5">
                      {infoAlerts.map(r => (
                        <div key={String(r.id)} className="rounded-lg border border-amber-200 bg-white px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <span className="inline-flex items-center rounded bg-amber-100 text-amber-800 font-bold px-1.5 py-0.5 mr-1.5 text-[10px]">
                              {r.requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'}
                            </span>
                            <span className="font-mono font-bold text-gray-900">{r.issuedDeliveryNo ? `104: ${r.issuedDeliveryNo}` : (r.docuNo || r.soid)}</span>
                            {(r.truckPlate || r.transRegistration) && (
                              <span className="ml-1.5 font-mono text-gray-600">· {r.truckPlate || r.transRegistration}</span>
                            )}
                            {r.custName && <span className="ml-1.5 text-gray-700">· {r.custName}</span>}
                            <span className="ml-2 text-amber-900 font-medium">
                              เหตุผล: {r.reasonText || r.reasonCode}{r.reasonDetail ? ` — ${r.reasonDetail}` : ''}
                            </span>
                          </div>
                          <span className="text-[11px] text-gray-500 shrink-0">โดย {r.requestedByName || 'Sales'}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {err && (
              <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                <AlertTriangle size={15} /> {err}
              </div>
            )}

            {loading && !loaded ? (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-56 bg-white rounded-2xl animate-pulse border border-gray-100 shadow-sm" />
                ))}
              </div>
            ) : displayedRows.length === 0 ? (
              <div className="py-20 flex flex-col items-center justify-center text-center rounded-2xl border border-dashed border-gray-300 bg-white">
                <Package size={44} className="text-gray-300 mb-3" />
                <p className="font-bold text-gray-500 text-base">
                  {activeTab === 'SCHEDULED' ? 'ไม่มีคิวนัดรับสินค้าที่รอโหลดในขณะนี้' : 'ไม่มีรายการที่ยังไม่ระบุวันนัดรับ'}
                </p>
                <p className="text-xs text-gray-400 mt-1">รายการที่ชั่งออกครบแล้วจะย้ายไปอยู่ที่แท็บ "สถานะการชั่งรถ (WGHD)" โดยอัตโนมัติ</p>
              </div>
            ) : (
              <div data-testid={`store-queue-${activeTab.toLowerCase()}`} className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 auto-rows-max">
                {displayedRows.map(t => {
                  const dueIso = t.pickupDueDate ? String(t.pickupDueDate).slice(0, 10) : '';
                  const dueBadgeStyle = !dueIso
                    ? 'bg-gray-100 text-gray-600 border-gray-200'
                    : dueIso < todayIso
                      ? 'bg-red-50 text-red-700 border-red-200 font-extrabold'
                      : dueIso === todayIso
                        ? 'bg-amber-50 text-amber-800 border-amber-300 font-extrabold'
                        : 'bg-emerald-50 text-emerald-800 border-emerald-200 font-extrabold';
                  const phaseCls = PHASE_STYLE[t.weighing.phase] || PHASE_STYLE.PLANNED;
                  const plannedTon = Number(t.capacity.plannedTon || 0);
                  const maxCap = Number(t.capacity.maxTon || t.capacity.capacityTon || 0);
                  const fallbackCap = plannedTon > 16 ? 32 : 16;
                  const capPct = maxCap > 0
                    ? Math.round((plannedTon / maxCap) * 100)
                    : Math.min(100, Math.round((plannedTon / fallbackCap) * 100));
                  const barColor = maxCap > 0 && t.capacity.over
                    ? 'bg-red-500'
                    : maxCap > 0 && capPct > 90
                      ? 'bg-amber-500'
                      : capPct < 50
                        ? 'bg-blue-400'
                        : 'bg-[#0C447C]';
                  const flatBookings = t.customers.flatMap(c => c.bookings.map(b => ({ cust: c, b })));
                  const firstSoId = flatBookings[0]?.b.soid ?? flatBookings[0]?.b.memberId;
                  const distinctCustCount = new Set(
                    flatBookings.map(({ cust, b }) => b.custName || cust.custName || '').filter(Boolean),
                  ).size || t.customers.length;
                  const custSubtitle = `${flatBookings.length} ใบจอง${distinctCustCount > 1 ? ` · ${distinctCustCount} ลูกค้า` : ''}`;
                  const cardHasHold = Boolean(t.hold?.held) || t.loadPlanStatus === 'HOLD' || flatBookings.some(({ b }) => {
                    const reqs = [
                      ...(b.soid ? (editRequestsBySoid[String(b.soid)] || []) : []),
                      ...(b.deliverySoid ? (editRequestsBySoid[String(b.deliverySoid)] || []) : []),
                    ];
                    return reqs.some(q => Boolean(q.holdTruck));
                  });

                  const tripOwners = deriveSaleOwners(
                    t.saleOwners && t.saleOwners.length > 0 ? t.saleOwners : flatBookings.map(({ b }) => b),
                    t.createdByName ? { userId: t.createdBy ?? t.createdByUserId ?? null, displayName: t.createdByName } : null,
                  );
                  const tripOnBehalf =
                    tripOwners.length === 1 &&
                    isCreatedOnBehalf(tripOwners[0].userId, t.createdBy ?? t.createdByUserId, tripOwners[0].displayName, t.createdByName);

                  return (
                    <div
                      key={String(t.tripId)}
                      className={`rounded-2xl border shadow-sm bg-white flex flex-col overflow-hidden transition-shadow hover:shadow-md ${
                        cardHasHold ? 'border-red-400 ring-2 ring-red-100' : 'border-gray-200/90'
                      }`}
                    >
                      {/* Trip Header */}
                      <div className="px-4 py-3 border-b border-gray-100 bg-gradient-to-r from-gray-50 to-white flex flex-col gap-2 shrink-0">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-bold ${dueBadgeStyle}`}>
                              <Clock size={11} /> {dueIso ? `นัดรับ ${thDate(t.pickupDueDate)}` : 'ยังไม่กำหนดวันนัดรับ'}
                            </span>
                            <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${phaseCls}`}>
                              {t.weighing.label}
                            </span>
                            {!!t.preSlingRequired && (
                              <span className="rounded-md border border-orange-200 bg-orange-50 px-1.5 py-0.5 text-[10px] font-semibold text-orange-800">
                                Pre-Sling
                              </span>
                            )}
                            {cardHasHold && (
                              <span className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700">
                                <PauseOctagon size={11} /> HOLD รถ
                              </span>
                            )}
                          </div>
                          <div className="flex items-start gap-1.5 shrink-0">
                            <div className="text-right">
                              <div className="text-base font-black text-[#0C447C] tabular-nums">{ton(plannedTon)} ตัน</div>
                              {!hideAmount && Number(t.totalAmt || 0) > 0 && (
                                <div className="text-[11px] font-semibold text-gray-500 tabular-nums">
                                  ฿{formatMoney(t.totalAmt)}
                                </div>
                              )}
                            </div>
                            <RecordTracePopover
                              mode="trip"
                              align="right"
                              saleOwners={tripOwners}
                              createdByUserId={t.createdBy ?? t.createdByUserId ?? null}
                              createdByName={t.createdByName ?? null}
                              createdByActorName={t.createdByActorName ?? null}
                              createdAt={t.createdAt ?? null}
                              updatedByUserId={t.updatedBy ?? t.updatedByUserId ?? null}
                              updatedByName={t.updatedByName ?? null}
                              updatedByActorName={t.updatedByActorName ?? null}
                              updatedAt={t.updatedAt ?? null}
                            />
                          </div>
                        </div>

                        {/* Truck & Quick Trip Buttons */}
                        <div className="flex items-center gap-2.5 mt-0.5">
                          <div className="bg-gradient-to-br from-[#0C447C] to-slate-800 text-white p-2 rounded-xl shrink-0 shadow-sm">
                            <Truck size={18} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="font-bold text-sm text-gray-900 truncate flex items-center gap-1.5 flex-wrap">
                              <span>{t.tripCode ? `[${t.tripCode}] ` : ''}{t.transRegistration || 'ยังไม่ระบุรถ'}</span>
                              {(t.truckTypeName || flatBookings.map(({ b }) => b.truckTypeName).find(Boolean)) && (
                                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-50 text-[#0C447C] border border-blue-200">
                                  {t.truckTypeName || flatBookings.map(({ b }) => b.truckTypeName).find(Boolean)}
                                  {t.truckTypeVerifiedByWarehouse ? ' ✓' : ''}
                                </span>
                              )}
                              {t.isStandalone && (
                                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                                  103 นอกทริป
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1" title={custSubtitle}>
                              <span className="truncate">{custSubtitle}</span>
                              <SaleOwnerBadge owners={tripOwners} variant="pill" createdOnBehalf={tripOnBehalf} />
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {!t.isStandalone && (
                              <button
                                type="button"
                                onClick={() => setPlanModalConfig({ tripId: t.tripId, markLoaded: false })}
                                className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                                title="ดูผังรถ & ยืนยันแผนการโหลด"
                              >
                                <ClipboardList size={13} /> ผังรถ / แผนโหลด
                              </button>
                            )}
                            {canOpenSales && firstSoId && (
                              <button
                                type="button"
                                onClick={() => navigate('sales', { soId: firstSoId, action: 'view' })}
                                className="inline-flex items-center gap-1 text-xs text-white font-semibold px-2.5 py-1.5 bg-[#0C447C] rounded-lg hover:bg-blue-800"
                              >
                                {t.isStandalone ? 'เปิดบิล' : 'ดูทริป'}
                                <ExternalLink size={11} />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Capacity Progress Bar */}
                        {!isControlTicketPlate(t.transRegistration) && (
                          <div className="space-y-1">
                            <div className="flex justify-between text-[10px] font-bold">
                              <span className="text-gray-500 flex items-center gap-1"><Activity size={10} /> น้ำหนักรวม</span>
                              <span className={t.capacity.over ? 'text-red-600' : 'text-gray-700'}>
                                {maxCap > 0 ? `${ton(plannedTon)} / ${ton(maxCap)} ตัน (${capPct}%)` : `${ton(plannedTon)} ตัน`}
                              </span>
                            </div>
                            <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                              <div className={`h-full rounded-full ${barColor}`} style={{ width: `${Math.min(100, capPct)}%` }} />
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Booking Sub-Cards with Warehouse Actions */}
                      <div className="p-3 space-y-2.5 flex-1 bg-gray-50/40">
                        {flatBookings.map(({ cust, b }) => {
                          const bkKey = `${t.tripId}-${b.memberKind}-${b.memberId}`;
                          const isOpen = expandedBookings[bkKey] ?? flatBookings.length === 1;
                          const wfState = b.workflowStatus || 'CONFIRMED';
                          const wfMeta = WORKFLOW_BADGE[wfState];
                          const soidNum = Number(b.soid);
                          const isBusy = Boolean(soidNum && busySoid === soidNum);

                          const matchedReqs = [
                            ...(b.pendingRequests || []).map(q => ({
                              id: q.id,
                              requestType: q.requestType,
                              reasonText: q.reasonText,
                              reasonCode: q.reasonCode,
                              reasonDetail: q.reasonDetail,
                              holdTruck: q.holdTruck,
                            })),
                            ...(b.soid ? (editRequestsBySoid[String(b.soid)] || []) : []),
                            ...(b.deliverySoid ? (editRequestsBySoid[String(b.deliverySoid)] || []) : []),
                          ].filter((item, idx, arr) => arr.findIndex(x => String(x.id) === String(item.id)) === idx);
                          const hasHoldReq = matchedReqs.some(r => Boolean(r.holdTruck));

                          const productLines = b.lines.filter(l => !l.isGiveaway);
                          const giveawayLines = b.lines.filter(l => l.isGiveaway);

                          return (
                            <div
                              key={bkKey}
                              data-testid={`store-order-${b.soid || b.memberId}`}
                              className={`rounded-xl border bg-white p-2.5 flex flex-col gap-2 ${
                                hasHoldReq ? 'border-red-300 bg-red-50/30' : 'border-gray-200'
                              }`}
                            >
                              <div className="flex items-start gap-1">
                                <button
                                  type="button"
                                  onClick={() => setExpandedBookings(prev => ({ ...prev, [bkKey]: !isOpen }))}
                                  className="flex-1 min-w-0 text-left"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                      {isOpen ? <ChevronDown size={13} className="text-gray-400 shrink-0" /> : <ChevronRight size={13} className="text-gray-400 shrink-0" />}
                                      <span className="font-mono text-xs font-black text-gray-900">{b.docuNo || '—'}</span>
                                      <span className={`rounded border px-1.5 py-px text-[10px] font-semibold ${prefixClass(b.soPrefix)}`}>
                                        เล่ม {b.soPrefix || '?'}
                                      </span>
                                      <span className={`rounded-full border px-2 py-px text-[10px] font-bold ${wfMeta.cls}`}>
                                        {wfMeta.label}
                                      </span>
                                      {b.deliveryNo && (
                                        <span className="rounded-full border border-emerald-300 bg-emerald-50 px-1.5 py-px text-[10px] font-mono font-bold text-emerald-800">
                                          104: {b.deliveryNo}
                                        </span>
                                      )}
                                      {b.aiNo && (
                                        <span className="rounded-full border border-blue-200 bg-blue-50 px-1.5 py-px text-[10px] font-mono font-bold text-[#0C447C]">
                                          {b.aiNo}
                                        </span>
                                      )}
                                    </div>
                                    <span className="text-xs font-bold text-[#0C447C] tabular-nums shrink-0">{ton(b.totalTon)} ตัน</span>
                                  </div>

                                  <div className="pl-4 mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-gray-500">
                                    {(() => {
                                      const billCustCode = b.custCode || cust.custCode;
                                      const billCustName = b.custName || cust.custName || '(ไม่ระบุชื่อลูกค้า)';
                                      return (
                                        <span className="font-semibold text-gray-800 truncate max-w-[260px]" title={billCustName}>
                                          {billCustCode ? `[${billCustCode}] ` : ''}{billCustName}
                                        </span>
                                      );
                                    })()}
                                    <DocumentDate date={b.docuDate} draftDate={b.createdAt} isDraft={b.memberKind === 'DRAFT'} />
                                    <span>{productLines.length || b.lines.length} รายการ</span>
                                    {giveawayLines.length > 0 && (
                                      <span className="inline-flex items-center gap-0.5 text-emerald-700 font-semibold">
                                        <Gift size={10} /> ของแถม {giveawayLines.length}
                                      </span>
                                    )}
                                    <SaleOwnerBadge
                                      salesName={b.salesName}
                                      variant="inline"
                                      createdOnBehalf={isCreatedOnBehalf(
                                        b.salesUserId,
                                        b.createdByUserId ?? b.enteredByUserId ?? b.createdBy,
                                        b.salesName,
                                        b.createdByName,
                                      )}
                                    />
                                  </div>
                                </button>
                                <RecordTracePopover
                                  mode="bill"
                                  align="right"
                                  salesUserId={b.salesUserId ?? null}
                                  salesName={b.salesName ?? null}
                                  customerPrimarySalesName={b.customerPrimarySalesName ?? null}
                                  empIdSource={b.empIdSource ?? null}
                                  createdByUserId={b.createdByUserId ?? b.enteredByUserId ?? b.createdBy ?? null}
                                  createdByName={b.createdByName ?? null}
                                  createdByActorName={b.createdByActorName ?? null}
                                  createdAt={b.createdAt ?? null}
                                  updatedByUserId={b.updatedByUserId ?? b.updatedBy ?? null}
                                  updatedByName={b.updatedByName ?? null}
                                  updatedByActorName={b.updatedByActorName ?? null}
                                  updatedAt={b.updatedAt ?? null}
                                />
                              </div>

                              {/* Booking-level Hold / Edit Request Alerts */}
                              {matchedReqs.length > 0 && (
                                <div className="space-y-1">
                                  {matchedReqs.map(reqRow => (
                                    <div
                                      key={String(reqRow.id)}
                                      className={`rounded-lg border p-2 text-[11px] ${
                                        reqRow.holdTruck
                                          ? 'border-red-300 bg-red-50 text-red-900'
                                          : 'border-amber-200 bg-amber-50 text-amber-900'
                                      }`}
                                    >
                                      <div className="font-bold flex items-center gap-1">
                                        {reqRow.holdTruck ? <PauseOctagon size={12} className="text-red-600 shrink-0" /> : <Bell size={12} className="text-amber-600 shrink-0" />}
                                        <span>
                                          {reqRow.holdTruck ? 'HOLD การโหลดสินค้า' : 'แจ้งเตือน (ไม่ต้อง Hold รถ)'} ·{' '}
                                          {reqRow.requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'}
                                        </span>
                                      </div>
                                      <div className="mt-0.5">
                                        เหตุผล: {reqRow.reasonText || reqRow.reasonCode}{reqRow.reasonDetail ? ` — ${reqRow.reasonDetail}` : ''}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}

                              {/* Expanded Product Lines */}
                              {isOpen && b.lines.length > 0 && (
                                <div className="rounded-lg border border-gray-100 bg-gray-50/50 p-1.5 overflow-x-auto">
                                  <table className="w-full text-xs">
                                    <thead>
                                      <tr className="text-[10px] uppercase tracking-wide text-gray-400">
                                        <th className="px-2 py-1 text-center font-medium">ลำดับ</th>
                                        <th className="px-2 py-1 text-left font-medium">รหัส</th>
                                        <th className="px-2 py-1 text-left font-medium">สินค้า</th>
                                        <th className="px-2 py-1 text-right font-medium">ตัน</th>
                                        <th className="px-2 py-1 text-right font-medium">กระสอบ</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {b.lines.map(l => (
                                        <WarehouseLineRow
                                          key={`${l.memberId}-${l.listNo}`}
                                          l={l}
                                          isTrailerTruck={Boolean(b.isTrailerTruck ?? t.isTrailerTruck)}
                                          orderSplitSpecified={Boolean(b.splitSpecified)}
                                        />
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}

                              {/* Warehouse Operational Actions */}
                              {canIssueNative703 && native703FeatureEnabled && soidNum > 0 && pendingGiveawaySoids.has(soidNum) && (
                                <div className="pt-1 border-t border-gray-100">
                                  <button
                                    type="button"
                                    onClick={() => setGiveawayHandoutSoId(soidNum)}
                                    className="w-full py-1.5 px-3 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold flex items-center justify-center gap-1.5"
                                  >
                                    <Gift size={13} /> จ่ายของแถม (ออก 703)
                                  </button>
                                </div>
                              )}
                              {canOperateWarehouse && soidNum > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-1 border-t border-gray-100">
                                  {wfState === 'CONFIRMED' && (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() =>
                                        runBookingAction(soidNum, async () => {
                                          const res = await moveToPicking(soidNum);
                                          if (res.deliveryNo) {
                                            await appAlert(
                                              `เริ่มรับสินค้าเรียบร้อย — ออก AI: ${res.aiNo || '-'}, ใบสั่งขาย (104): ${res.deliveryNo} และตั้งลูกหนี้ (202)${res.financeSoInvId ? ` #${res.financeSoInvId}` : ''} สำหรับ TruckScale แล้ว\n\nกรุณาตรวจสอบผังรถ ยืนยันประเภทรถ Pre-Sling และยืนยันแผนการโหลด`,
                                              'success',
                                            );
                                          }
                                          if (!t.isStandalone && t.tripId != null) {
                                            setPlanModalConfig({ tripId: t.tripId, markLoaded: false });
                                          } else {
                                            setSequenceConfig({ order: toVisualLoaderOrder(t, cust, b), markLoaded: false });
                                          }
                                        })
                                      }
                                      className="flex-1 py-1.5 px-3 rounded-lg text-white text-xs font-semibold disabled:opacity-50"
                                      style={{ background: '#F59E0B' }}
                                    >
                                      เริ่มรับสินค้า
                                    </button>
                                  )}

                                  {wfState === 'PICKING' && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => {
                                          if (!t.isStandalone && t.tripId != null) {
                                            setPlanModalConfig({ tripId: t.tripId, markLoaded: true });
                                          } else {
                                            setSequenceConfig({ order: toVisualLoaderOrder(t, cust, b), markLoaded: true });
                                          }
                                        }}
                                        title={hasHoldReq ? 'กำลัง HOLD — คลิกเพื่อดูผังรถและสถานะ HOLD' : 'เปิดแผนผังรถเพื่อยืนยันชนิดรถและโหลดสินค้า'}
                                        className="flex-1 py-1.5 px-3 rounded-lg text-white text-xs font-semibold disabled:opacity-50 flex items-center justify-center gap-1"
                                        style={{ background: hasHoldReq ? '#DC2626' : '#059669' }}
                                      >
                                        <ListOrdered size={13} /> {hasHoldReq ? 'HOLD · ดูผังรถ' : 'ผังรถ & ยืนยันโหลด'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={async () => {
                                          const note = await appPrompt(
                                            canUnlockDirect
                                              ? 'เหตุผลในการปลดล็อกเอกสาร:'
                                              : 'เหตุผลในการขอปลดล็อก (ส่งให้ผู้มีสิทธิ์อนุมัติ):',
                                          );
                                          if (note !== null && note.trim()) {
                                            runBookingAction(soidNum, async () => {
                                              if (canUnlockDirect) await unlockSO(soidNum, note.trim());
                                              else await createUnlockRequest(soidNum, note.trim(), 'UNLOCK');
                                            });
                                          }
                                        }}
                                        className="px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-600 hover:bg-gray-50 flex items-center gap-1"
                                      >
                                        <Unlock size={12} /> {canUnlockDirect ? 'ปลดล็อก' : 'ขอปลดล็อก'}
                                      </button>
                                    </>
                                  )}

                                  {wfState === 'LOADED' && (
                                    <div className="flex w-full gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => canViewWeighing && setActiveTab('WEIGHING')}
                                        disabled={!canViewWeighing}
                                        className="flex-1 py-1.5 px-2.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-800 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-emerald-100 disabled:opacity-90"
                                      >
                                        <Scale size={13} /> โหลดเสร็จแล้ว · รอชั่งออก (WGHD)
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (!t.isStandalone && t.tripId != null) {
                                            setPlanModalConfig({ tripId: t.tripId, markLoaded: false });
                                          } else {
                                            setSequenceConfig({ order: toVisualLoaderOrder(t, cust, b), markLoaded: false });
                                          }
                                        }}
                                        className="px-2.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50 text-[#0C447C] text-xs font-semibold flex items-center gap-1 hover:bg-blue-100 shrink-0"
                                        title="ดูแผนผังการจัดวางบนรถ"
                                      >
                                        <ClipboardList size={13} /> ผังรถ
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {sequenceConfig && (
        <VisualTruckLoader
          order={sequenceConfig.order}
          markLoaded={Boolean(sequenceConfig.markLoaded)}
          onConfirm={handleConfirmSequence}
          onSaved={() => { void loadData(); }}
          onCancel={() => setSequenceConfig(null)}
        />
      )}

      {planModalConfig && (
        <LoadingPlanPanel
          tripId={planModalConfig.tripId}
          markLoaded={Boolean(planModalConfig.markLoaded)}
          onSaved={() => { void loadData(); }}
          onClose={() => setPlanModalConfig(null)}
        />
      )}

      {giveawayHandoutSoId != null && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-2 sm:p-4"
          onClick={() => setGiveawayHandoutSoId(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="จ่ายของแถมออกใบเบิก 703"
            className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl bg-white shadow-2xl overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50">
              <div className="text-sm font-bold text-[#0C447C] flex items-center gap-2">
                <Gift size={16} className="text-emerald-700" />
                จ่ายของแถม (ออก 703) · SO #{giveawayHandoutSoId}
              </div>
              <button
                type="button"
                onClick={() => setGiveawayHandoutSoId(null)}
                aria-label="ปิด"
                className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-200"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <GiveawayHandoutQueuePanel
                soId={giveawayHandoutSoId}
                onChanged={() => { void loadData(); }}
              />
            </div>
          </div>
        </div>
      )}

      <AlertDialog
        isOpen={Boolean(actionError)}
        title="แจ้งเตือน"
        message={actionError}
        onClose={() => setActionError('')}
      />
    </div>
  );
};
