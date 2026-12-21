import { useEffect, useState } from 'react';
import { Package, Truck, Clock, Trash2, FileText, Gift, Settings, Activity, Download, X, Scale } from 'lucide-react';
import { SOStatusBadge } from './SOStatusBadge';
import { DocumentDate } from '../common/DocumentDate';
import { bulkCancelDeleteSO, deleteTrip, fetchTrip, fetchTruckPlateProfiles, fetchTruckTypes, updateTrip, upsertTruckPlateProfile } from '../../services/api';
import { appAlert } from '../ui/AppAlert';
import { useExport } from '../../hooks/useExport';
import { SOCancelDeleteModal } from '../common/SOCancelDeleteModal';
import { RecordTracePopover, SaleOwnerBadge } from '../common/RecordTracePopover';
import type { SaleOwnerSummary, SalesOrder, TruckType } from '../../types';
import { deriveSaleOwners, isCreatedOnBehalf } from '../../utils/recordTrace';
import { displayStatus, soStatusLabel } from '../../constants/soStatus';
import { formatMoney } from '../../utils/number';
import { isControlTicketPlate, isPromoControlTicketPlate, isRealTruckPlate, stripCutTicketSuffix } from '../../utils/plate';
import { linePhysicalTons } from '../../utils/giveaway';

const PLATE_TRUCK_TYPE_STORAGE_KEY = 'wf_plate_truck_type_v1';

const normalizePlateKey = (plate?: string | null) => {
  if (!isRealTruckPlate(plate)) return '';
  return stripCutTicketSuffix(plate).replace(/\s+/g, '').toUpperCase();
};

const truckTypeTotalTon = (t: TruckType) =>
  Number(t.MaxWeightMain || 0) + Number(t.MaxWeightTrailer || 0);

function readStoredTruckTypes(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PLATE_TRUCK_TYPE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

interface GroupedTrip {
  tripId?: number;
  tripCode?: string;
  truckTypeId?: string | null;
  truckTypeName?: string | null;
  maxWeightMain?: number | null;
  maxWeightTrailer?: number | null;
  isTrailerTruck?: boolean;
  truckTypeVerifiedByWarehouse?: boolean;
  dateDisplay: string;
  cust: string;
  custCount: number;
  truck: string;
  orders: SalesOrder[];
  totalAmt: number;
  totalTon: number;
  ticketTon?: number;
  saleOwners?: SaleOwnerSummary[];
  createdBy?: number | null;
  createdByName?: string | null;
  createdByActorName?: string | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedByName?: string | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
}

export function SaleTripManager({
  groupedOrders,
  loading,
  unlockRequests,
  customersMap,
  emptyTitle = 'ไม่พบข้อมูลทริป',
  emptySubtitle = 'ลองปรับตัวกรองหรือสร้างบิลใหม่',
  onViewTrip,
  onOpenQuote,
  onLoadData,
  onConfirmWghdPlate,
}: {
  groupedOrders: GroupedTrip[];
  loading: boolean;
  unlockRequests: any[];
  customersMap: Record<string, string>;
  emptyTitle?: string;
  emptySubtitle?: string;
  onViewTrip: (trip: GroupedTrip) => void;
  onOpenQuote: (quoteId: number, quoteNo?: string) => void;
  onLoadData: () => void;
  onConfirmWghdPlate?: (orderId: number | string, actualPlate: string) => Promise<void> | void;
}) {
  const [confirmingPlateOrderId, setConfirmingPlateOrderId] = useState<string | null>(null);
  const [truckTypes, setTruckTypes] = useState<TruckType[]>([]);
  const [selectedTruckTypeIdMap, setSelectedTruckTypeIdMap] = useState<Record<string, string>>(readStoredTruckTypes);
  const [truckTypeModal, setTruckTypeModal] = useState<{
    isOpen: boolean;
    trip: GroupedTrip | null;
    chosenTypeId: string;
    saving: boolean;
  }>({ isOpen: false, trip: null, chosenTypeId: '', saving: false });
  const [deleteTripModal, setDeleteTripModal] = useState<{
    isOpen: boolean;
    trip: GroupedTrip | null;
    mode: 'CANCEL' | 'DELETE';
  }>({ isOpen: false, trip: null, mode: 'DELETE' });
  const { exportData } = useExport();

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetchTruckTypes().catch(() => [] as TruckType[]),
      fetchTruckPlateProfiles().catch(() => []),
    ]).then(([types, profiles]) => {
      if (!alive) return;
      setTruckTypes((types || []).filter(t => t.IsActive !== false));
      if (profiles && profiles.length > 0) {
        setSelectedTruckTypeIdMap(prev => {
          const merged = { ...prev };
          for (const p of profiles) {
            const pk = normalizePlateKey(p.truckPlate) || p.plateKey;
            if (pk && p.truckTypeId) merged[pk] = String(p.truckTypeId);
          }
          try { localStorage.setItem(PLATE_TRUCK_TYPE_STORAGE_KEY, JSON.stringify(merged)); } catch { /* ignore */ }
          return merged;
        });
      }
    });
    return () => { alive = false; };
  }, []);

  const resolveTruckTypeForGroup = (g: GroupedTrip): TruckType | undefined => {
    const orderTypeId = (g as any).truckTypeId
      || g.orders.map(o => (o as any).truckTypeId || (o as any).TruckTypeId).find(Boolean);
    const tripKey = g.tripId ? `TRIP:${g.tripId}` : '';
    const plateKey = normalizePlateKey(g.truck);
    const chosenId = (orderTypeId ? String(orderTypeId) : '')
      || (plateKey && selectedTruckTypeIdMap[plateKey])
      || selectedTruckTypeIdMap[g.truck]
      || (tripKey && selectedTruckTypeIdMap[tripKey])
      || '';
    if (chosenId) {
      const matched = truckTypes.find(t => String(t.Id) === String(chosenId));
      if (matched) return matched;
    }
    return undefined;
  };

  const handleOpenTruckTypeModal = (g: GroupedTrip) => {
    const existing = resolveTruckTypeForGroup(g);
    const defaultType = existing || truckTypes.find(t => t.Id === (g.totalTon > 16 ? 'trailer' : '10w')) || truckTypes[0];
    setTruckTypeModal({
      isOpen: true,
      trip: g,
      chosenTypeId: defaultType ? String(defaultType.Id) : '',
      saving: false,
    });
  };

  const handleConfirmTruckType = async () => {
    const g = truckTypeModal.trip;
    const chosenId = truckTypeModal.chosenTypeId;
    if (!g || !chosenId) return;

    const plateKey = normalizePlateKey(g.truck);
    setTruckTypeModal(prev => ({ ...prev, saving: true }));

    try {
      if (plateKey) {
        await upsertTruckPlateProfile(g.truck, chosenId);
      }

      const nextMap = {
        ...selectedTruckTypeIdMap,
        ...(plateKey ? { [plateKey]: chosenId } : {}),
        [g.truck]: chosenId,
        ...(g.tripId ? { [`TRIP:${g.tripId}`]: chosenId } : {}),
      };
      setSelectedTruckTypeIdMap(nextMap);
      try { localStorage.setItem(PLATE_TRUCK_TYPE_STORAGE_KEY, JSON.stringify(nextMap)); } catch { /* ignore */ }

      const effectiveTripId = g.tripId || (g.orders[0] as any)?.tripId;
      if (effectiveTripId && Number(effectiveTripId) > 0) {
        try {
          const freshTrip = await fetchTrip(Number(effectiveTripId));
          const loadInOrder = g.orders.some(o => (o.lines || []).some((l: any) => l.loadSequence && Number(l.loadSequence) > 0));
          await updateTrip(Number(effectiveTripId), {
            transRegistration: freshTrip.transRegistration ?? (plateKey ? g.truck : null),
            pickupDueDate: freshTrip.pickupDueDate ? String(freshTrip.pickupDueDate).slice(0, 10) : null,
            truckTypeId: chosenId,
            pSling: Boolean(freshTrip.preSlingRequired),
            loadInOrder,
            remark: freshTrip.tripRemark || '',
            expectedRevision: Number(freshTrip.documentRevision || 1),
          });
          onLoadData();
        } catch {
          // Trip may already be locked/confirmed after 104; plate profile master is already saved cleanly
        }
      }
      setTruckTypeModal({ isOpen: false, trip: null, chosenTypeId: '', saving: false });
    } catch (err: any) {
      setTruckTypeModal(prev => ({ ...prev, saving: false }));
      await appAlert(err?.message || 'บันทึกชนิดรถประจำทะเบียนไม่สำเร็จ', 'error');
    }
  };

  const handleExportTrips = () => {
    // a cancelled group was exported like a live trip — the file had no status (UAT SO-23)
    const rows = groupedOrders.map(g => ({
      status: [...new Set(g.orders.map(o => soStatusLabel(displayStatus(o))))].join(', '),
      date: g.dateDisplay,
      truck: g.truck,
      destinationCount: g.custCount,
      customers: g.cust,
      orderCount: g.orders.length,
      totalTon: g.totalTon,
      totalAmount: g.totalAmt,
    }));

    exportData('excel', 'Sale_Trips_Export', [
      { key: 'date', label: 'วันที่จัดส่ง' },
      { key: 'status', label: 'สถานะ' },
      { key: 'truck', label: 'ทะเบียนรถ' },
      { key: 'destinationCount', label: 'จำนวนจุดหมาย', aggregation: 'sum', numFormat: '#,##0' },
      { key: 'customers', label: 'ชื่อลูกค้า / จุดหมาย' },
      { key: 'orderCount', label: 'จำนวนบิล', aggregation: 'sum', numFormat: '#,##0' },
      { key: 'totalTon', label: 'น้ำหนักรวม (ตัน)', aggregation: 'sum', numFormat: '#,##0.000' },
      { key: 'totalAmount', label: 'ยอดรวม (บาท)', aggregation: 'sum', numFormat: '#,##0.00' },
    ], rows, 'SaleTrips');
  };

  return (
    <div className="space-y-3 p-2 sm:p-4">
      {groupedOrders.length > 0 && (
        <div className="flex justify-end px-1">
          <button
            onClick={handleExportTrips}
            className="px-3.5 py-1.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-bold text-[#0C447C] flex items-center gap-1.5 shadow-sm transition-colors"
          >
            <Download size={14} /> Export Sale Trips (Excel)
          </button>
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 auto-rows-max">
      {loading ? (
        Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-40 bg-white rounded-xl animate-pulse border border-gray-100 shadow-sm" />
        ))
      ) : groupedOrders.length === 0 ? (
        <div className="py-20 flex flex-col items-center justify-center text-center col-span-full">
          <div className="bg-gray-100 p-4 rounded-full mb-3 text-gray-400">
            <Package size={40} />
          </div>
          <p className="font-bold text-gray-500 text-lg">{emptyTitle}</p>
          <p className="text-sm text-gray-400">{emptySubtitle}</p>
        </div>
      ) : groupedOrders.map((g, idx) => {
        const linkedQuoteOrder = g.orders.find(o => o.quotationLockReason || (o.linkedQuoteId && ['DRAFT', 'SENT', 'EXPIRED'].includes(String(o.linkedQuoteStatus || ''))));
        const isQuoteLocked = !!linkedQuoteOrder;
        const hasValidPlate = Boolean(normalizePlateKey(g.truck));
        
        // Capacity logic based on configured legal TruckType limit (prefer server-enriched fields first)
        const matchedTruckType = hasValidPlate ? resolveTruckTypeForGroup(g) : undefined;
        const resolvedTruckTypeName = g.truckTypeName || g.orders.map(o => o.truckTypeName).find(Boolean) || matchedTruckType?.Name || null;
        const serverMain = g.maxWeightMain ?? g.orders.map(o => o.truckMaxWeightMain).find(v => v != null) ?? null;
        const serverTrailer = g.maxWeightTrailer ?? g.orders.map(o => o.truckMaxWeightTrailer).find(v => v != null) ?? null;
        const serverMaxCapacity = serverMain != null ? Number(serverMain) + Number(serverTrailer || 0) : null;
        const maxCapacity = serverMaxCapacity && serverMaxCapacity > 0
          ? serverMaxCapacity
          : matchedTruckType
            ? truckTypeTotalTon(matchedTruckType)
            : (g.totalTon > 16 ? 32 : 16);
        const rawPct = maxCapacity > 0 ? Math.round((g.totalTon / maxCapacity) * 100) : 0;
        const barWidthPct = Math.min(100, rawPct);
        let progressColor = 'bg-[#0C447C]';
        if (rawPct > 100) progressColor = 'bg-red-500';
        else if (rawPct > 90) progressColor = 'bg-amber-500';
        else if (rawPct < 50) progressColor = 'bg-blue-400';

        const tripOwners = deriveSaleOwners(
          g.saleOwners && g.saleOwners.length > 0 ? g.saleOwners : g.orders,
          g.createdByName ? { userId: g.createdBy ?? null, displayName: g.createdByName } : null,
        );
        const tripOnBehalf =
          tripOwners.length === 1 &&
          isCreatedOnBehalf(tripOwners[0].userId, g.createdBy, tripOwners[0].displayName, g.createdByName);

        return (
          <div key={idx} className="rounded-2xl border border-gray-200/80 shadow-sm bg-white flex flex-col overflow-hidden hover:shadow-md transition-shadow">
            {/* Header */}
            <div className="px-4 py-3 border-b border-gray-100 bg-gradient-to-r from-gray-50 to-white flex flex-col gap-2 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <SOStatusBadge status={displayStatus(g.orders[0])} isUnlockRequested={unlockRequests.some(r => g.orders.some(o => r.SoId === o.id))} />
                  <div className="text-[11px] font-bold text-[#0C447C] flex items-center gap-1 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-100/50">
                    <Clock size={10} /> {g.dateDisplay}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  <div className="text-sm font-black text-[#0C447C] tabular-nums">
                    ฿{formatMoney(g.totalAmt)}
                  </div>
                  <RecordTracePopover
                    mode="trip"
                    align="right"
                    saleOwners={tripOwners}
                    createdByUserId={g.createdBy ?? null}
                    createdByName={g.createdByName ?? null}
                    createdByActorName={g.createdByActorName ?? null}
                    createdAt={g.createdAt ?? null}
                    updatedByUserId={g.updatedBy ?? null}
                    updatedByName={g.updatedByName ?? null}
                    updatedByActorName={g.updatedByActorName ?? null}
                    updatedAt={g.updatedAt ?? null}
                  />
                  <button
                    disabled={isQuoteLocked}
                    onClick={() => {
                      if (isQuoteLocked) return;
                      const invalidOrder = g.orders.find(o => ['SHIPPED', 'IMPORTED'].includes(o.status));
                      if (invalidOrder) {
                        void appAlert(`ไม่สามารถลบทริปนี้ได้ เนื่องจากบิล ${invalidOrder.wfRef || invalidOrder.id} อยู่ในสถานะ ${invalidOrder.status} ซึ่งไม่สามารถยกเลิก/ลบได้`, 'warning');
                        return;
                      }
                      const allDraftOrCancelled = g.orders.every(o => ['DRAFT', 'CANCELLED'].includes(o.status));
                      setDeleteTripModal({
                        isOpen: true,
                        trip: g,
                        mode: allDraftOrCancelled ? 'DELETE' : 'CANCEL',
                      });
                    }}
                    className="text-gray-400 hover:text-red-500 transition-colors shrink-0 disabled:opacity-30 p-1 rounded-md hover:bg-red-50"
                    title={isQuoteLocked ? 'ต้องยกเลิกใบเสนอราคาก่อน' : 'ลบ Sale Trip นี้'}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>

              {/* Truck Info */}
              <div className="flex items-center gap-3 mt-1">
                <div className="bg-gradient-to-br from-[#1F2937] to-gray-800 text-white p-2 rounded-xl shrink-0 shadow-sm">
                  <Truck size={18} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-bold text-sm text-gray-900 break-words flex items-center gap-2">
                    {g.tripCode ? `[${g.tripCode}] ` : ''}{g.truck}
                    {hasValidPlate && (
                      <button
                        type="button"
                        onClick={() => handleOpenTruckTypeModal(g)}
                        className="text-gray-400 hover:text-[#0C447C] p-0.5 rounded hover:bg-blue-50 transition-colors"
                        title="กำหนดชนิดรถตามพิกัดน้ำหนักที่กฎหมายกำหนด"
                      >
                        <Settings size={13} />
                      </button>
                    )}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span>
                      {g.orders.length.toLocaleString('th-TH')} บิล{g.custCount > 1 ? <span className="ml-1 font-semibold text-blue-700">· {g.custCount} ลูกค้า</span> : ''}
                    </span>
                    <SaleOwnerBadge owners={tripOwners} variant="pill" createdOnBehalf={tripOnBehalf} />
                  </div>
                </div>
                <button 
                  onClick={() => onViewTrip(g)}
                  className="shrink-0 text-xs text-white font-semibold px-3 py-1.5 bg-[#0C447C] rounded-lg hover:bg-blue-800 transition-all shadow-sm active:scale-95"
                >
                  จัดการทริป
                </button>
              </div>

              {/* Capacity Bar */}
              {hasValidPlate ? (
                <div className="mt-2 space-y-1">
                  <div className="flex justify-between text-[10px] font-bold">
                    <span className="text-gray-500 flex items-center gap-1">
                      <Activity size={10} /> น้ำหนักรวม{resolvedTruckTypeName ? ` · ${resolvedTruckTypeName}` : ''}
                    </span>
                    <span className={rawPct > 100 ? 'text-red-600' : 'text-gray-700'}>
                      {g.totalTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} / {maxCapacity} ตัน ({rawPct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full bg-gray-100 rounded-full overflow-hidden shadow-inner">
                    <div 
                      className={`h-full rounded-full transition-all duration-500 ${progressColor}`}
                      style={{ width: `${barWidthPct}%` }}
                    />
                  </div>
                  {(g.ticketTon || 0) > 0 && (
                    <div className="text-[10px] font-semibold text-purple-700">
                      * ไม่นับรวมบิลซื้อตั๋วคุมล่วงหน้า {Number(g.ticketTon).toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
                    </div>
                  )}
                </div>
              ) : !isControlTicketPlate(g.truck) && (
                <div className="mt-2 flex items-center justify-between text-[11px] font-semibold text-amber-700 bg-amber-50/70 border border-amber-200/70 rounded-lg px-2.5 py-1.5">
                  <span>ยังไม่ระบุทะเบียนรถ</span>
                  <span className="tabular-nums font-bold">รวม {g.totalTon.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน</span>
                </div>
              )}
            </div>

            {/* Quote Lock Alert */}
            {isQuoteLocked && (
              <div className="mx-3 mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold flex items-center gap-1.5">
                    <FileText size={14} className="text-amber-600" /> {linkedQuoteOrder?.linkedQuoteId ? `รอเสนอราคา ${linkedQuoteOrder.linkedQuoteNo || ''}` : linkedQuoteOrder?.quotationLockReason}
                  </span>
                  {linkedQuoteOrder?.linkedQuoteId && <button
                    type="button"
                    onClick={() => onOpenQuote(Number(linkedQuoteOrder.linkedQuoteId), linkedQuoteOrder.linkedQuoteNo || undefined)}
                    className="shrink-0 rounded-lg bg-white px-2 py-1 font-bold text-[#0C447C] border border-amber-200 hover:bg-amber-100 shadow-sm transition-colors"
                  >
                    เปิดใบเสนอราคา
                  </button>}
                </div>
              </div>
            )}

            {/* Orders List */}
            <div className="p-3 space-y-2 overflow-y-auto custom-scrollbar flex-1 min-h-[100px] max-h-[180px] bg-gray-50/30">
              {g.orders.length === 0 ? (
                <div className="flex items-center justify-center h-full text-xs text-gray-400 font-medium">ไม่มีบิลในทริปนี้</div>
              ) : g.orders.map(order => {
                const totalAmt = (order.lines || []).reduce((s, l) => s + (l.qtyTon * l.pricePerTon), 0);
                const orderTon = (order.lines || [])
                  .reduce((s, l) => s + linePhysicalTons(l), 0) || Number((order as any).totalQtyTon || 0);
                const hasGiveaway = (order.lines || []).some(l => l.isGiveaway);
                const isPromoZero = Boolean(
                  (order as any).isPromoZeroControlTicket ||
                  (String(order.soPrefix || '').trim().toUpperCase() === 'K' &&
                    isPromoControlTicketPlate(order.truckPlate) &&
                    (order.lines || []).length > 0 &&
                    (order.lines || []).every(l => l.isGiveaway || Number(l.pricePerTon ?? 0) === 0))
                );
                const isControlTicket = Boolean((order as any).isControlTicket || isPromoZero || isControlTicketPlate(order.truckPlate) || order.soPrefix === 'AI');

                return (
                  <div
                    key={order.id}
                    className={`relative p-2.5 rounded-xl border transition-colors hover:border-blue-200 ${isControlTicket ? 'border-purple-200 bg-purple-50/30' : 'border-gray-200 bg-white'}`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        <span className={`font-mono text-xs font-black ${isControlTicket ? 'text-purple-700' : 'text-gray-800'}`}>
                          {order.wfRef || (order as any).docuNo || (order as any).importedDocuNo || `#${order.id}`}
                        </span>
                        <span className="text-slate-300 text-[11px]">·</span>
                        <DocumentDate date={order.docuDate} draftDate={order.createdAt} isDraft={order.docuType === 0} inline />
                        {isPromoZero ? (
                          <span className="text-[9px] bg-purple-100 text-purple-800 border border-purple-200 px-1.5 py-0.5 rounded font-bold">
                            ตั๋วคุมส่งเสริมการขาย (0 บาท)
                          </span>
                        ) : isControlTicket && (
                          <span className="text-[9px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-bold">ตั๋วคุม</span>
                        )}
                      </div>
                      <span className={`text-xs font-bold shrink-0 tabular-nums ${isControlTicket ? 'text-purple-700' : 'text-[#0C447C]'}`}>
                        ฿{formatMoney(totalAmt)}
                      </span>
                    </div>
                    <div
                      className="text-[11px] font-semibold text-gray-700 truncate mb-1"
                      title={customersMap[order.custId] || order.custName || order.custId || 'ไม่ระบุลูกค้า'}
                    >
                      {order.custCode ? `[${order.custCode}] ` : ''}{customersMap[order.custId] || order.custName || order.custId || 'ไม่ระบุลูกค้า'}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span className="font-semibold text-gray-700 tabular-nums">
                          {orderTon.toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 3 })} ตัน
                        </span>
                        {isControlTicket && (
                          <span className="text-[10px] font-semibold text-purple-700">(ไม่นับน้ำหนักรถ)</span>
                        )}
                        {hasGiveaway && (
                          <span className="flex items-center gap-1 text-emerald-600 bg-emerald-50 border border-emerald-100 px-1.5 py-0.5 rounded text-[10px] font-bold">
                            <Gift size={10} /> ของแถม
                          </span>
                        )}
                        <SaleOwnerBadge
                          salesName={order.salesName}
                          variant="inline"
                          createdOnBehalf={isCreatedOnBehalf(
                            order.salesUserId,
                            order.createdByUserId ?? order.enteredByUserId ?? order.createdBy,
                            order.salesName,
                            order.createdByName,
                          )}
                        />
                      </div>
                      <RecordTracePopover
                        mode="bill"
                        align="right"
                        salesUserId={order.salesUserId ?? null}
                        salesName={order.salesName ?? null}
                        customerPrimarySalesName={order.customerPrimarySalesName ?? null}
                        empIdSource={order.empIdSource ?? null}
                        createdByUserId={order.createdByUserId ?? order.enteredByUserId ?? order.createdBy ?? null}
                        createdByName={order.createdByName ?? null}
                        createdByActorName={order.createdByActorName ?? null}
                        createdAt={order.createdAt ?? null}
                        updatedByUserId={order.updatedByUserId ?? order.updatedBy ?? null}
                        updatedByName={order.updatedByName ?? null}
                        updatedByActorName={order.updatedByActorName ?? null}
                        updatedAt={order.updatedAt ?? null}
                      />
                    </div>
                    {isControlTicket ? (
                      (order.status === 'PICKING' ||
                        order.status === 'LOADED' ||
                        order.status === 'SHIPPED' ||
                        order.status === 'IMPORTED' ||
                        ['BOOKING_ORDERED', 'ORDER_ISSUED', 'TICKET_ISSUED', 'TICKET_CLOSED_WITHOUT_CUT', 'CUT_PARTLY', 'CUT_WAITING_INVOICE', 'INVOICED_PARTLY', 'INVOICED'].includes(order.docStage?.code || '')) && (
                        <div className="mt-1.5 flex items-center gap-1.5 rounded-md border border-purple-200 bg-purple-50 px-2 py-1 text-[10px] font-semibold text-purple-800">
                          <FileText size={11} className="shrink-0" />
                          <span>ออกตั๋วและตั้งลูกหนี้ (202) แล้ว · ส่งต่องานบัญชี</span>
                        </div>
                      )
                    ) : order.weighingLink && (
                      <div className={`mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1 text-[10px] font-semibold ${
                        order.weighingLink.linkStatus === 'AMBIGUOUS'
                          ? 'border border-amber-200 bg-amber-50 text-amber-800'
                          : order.weighingLink.weighedOutCount > 0
                            ? 'border border-emerald-200 bg-emerald-50 text-emerald-800'
                            : order.weighingLink.weighingCount > 0
                              ? 'border border-blue-200 bg-blue-50 text-blue-800'
                              : 'border border-gray-200 bg-gray-50 text-gray-500'
                      }`}>
                        <span className="flex items-center gap-1.5 min-w-0">
                          <Scale size={11} className="shrink-0" />
                          <span>
                            {order.weighingLink.linkStatus === 'AMBIGUOUS'
                              ? 'WGHD: พบความสัมพันธ์ใบจองมากกว่าหนึ่งใบ — ไม่เดาทะเบียนรถ'
                              : order.weighingLink.weighingCount === 0
                                ? 'WGHD: ยังไม่พบการชั่งรถจริง'
                                : order.weighingLink.vehicleStatus === 'MULTIPLE_VEHICLES'
                                  ? `WGHD: ${order.weighingLink.weighedOutCount ? `ชั่งออกแล้ว ${order.weighingLink.weighedOutCount} เที่ยว` : 'มีรายการชั่ง'} · มากกว่าหนึ่งทะเบียน`
                                  : `WGHD: ${order.weighingLink.lastWeighing?.statusText || 'มีรายการชั่ง'}${order.weighingLink.actualPlate ? ` · รถจริง ${order.weighingLink.actualPlate}` : ''}${order.weighingLink.lastWeighing?.moveBill ? ` · เที่ยว ${order.weighingLink.lastWeighing.moveBill}` : ''}`
                            }
                          </span>
                        </span>
                        {onConfirmWghdPlate &&
                          !isControlTicket &&
                          !normalizePlateKey(order.truckPlate) &&
                          Number(order.weighingLink.weighedOutCount || 0) > 0 &&
                          Boolean(order.weighingLink.actualPlate) &&
                          order.weighingLink.linkStatus !== 'AMBIGUOUS' &&
                          order.weighingLink.vehicleStatus !== 'MULTIPLE_VEHICLES' &&
                          order.id != null && (
                          <button
                            type="button"
                            disabled={confirmingPlateOrderId === String(order.id)}
                            onClick={async e => {
                              e.stopPropagation();
                              const oid = String(order.id);
                              setConfirmingPlateOrderId(oid);
                              try {
                                await onConfirmWghdPlate(order.id!, order.weighingLink!.actualPlate!);
                              } finally {
                                setConfirmingPlateOrderId(prev => (prev === oid ? null : prev));
                              }
                            }}
                            className="shrink-0 rounded border border-emerald-600 bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            {confirmingPlateOrderId === String(order.id)
                              ? 'กำลังยืนยัน...'
                              : `ยืนยันใช้ทะเบียน ${order.weighingLink.actualPlate} กับลูกค้ารายนี้`}
                          </button>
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

      {/* Truck Type Capacity Selector Modal */}
      {truckTypeModal.isOpen && truckTypeModal.trip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs">
          <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl overflow-hidden border border-gray-100">
            <div className="px-5 py-3.5 border-b border-gray-100 flex items-center justify-between bg-gray-50">
              <div className="flex items-center gap-2">
                <Truck size={18} className="text-[#0C447C]" />
                <div>
                  <h3 className="font-bold text-sm text-gray-900">เลือกชนิดรถตามพิกัดกฎหมาย</h3>
                  <p className="text-[11px] text-gray-500">ทะเบียน {truckTypeModal.trip.truck} · การบันทึกจะอัปเดตข้อมูลชนิดรถของทะเบียนนี้ในระบบด้วย</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTruckTypeModal({ isOpen: false, trip: null, chosenTypeId: '', saving: false })}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-200/60"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-4 space-y-2 max-h-[60vh] overflow-y-auto">
              {truckTypes.length === 0 ? (
                <p className="text-center text-xs text-gray-400 py-6">ไม่พบข้อมูลประเภทรถที่ตั้งค่าไว้</p>
              ) : (
                truckTypes.map(tt => {
                  const total = truckTypeTotalTon(tt);
                  const selected = String(truckTypeModal.chosenTypeId) === String(tt.Id);
                  return (
                    <button
                      key={tt.Id}
                      type="button"
                      onClick={() => setTruckTypeModal(prev => ({ ...prev, chosenTypeId: String(tt.Id) }))}
                      className={`w-full text-left rounded-xl border p-3 transition-all flex items-center justify-between gap-3 ${
                        selected
                          ? 'border-[#0C447C] bg-blue-50/70 ring-1 ring-[#0C447C]'
                          : 'border-gray-200 bg-white hover:border-blue-300 hover:bg-gray-50'
                      }`}
                    >
                      <div>
                        <div className="font-bold text-sm text-gray-900">{tt.Name}</div>
                        <div className="text-xs text-gray-500 mt-0.5">
                          ตัวแม่ {Number(tt.MaxWeightMain || 0)} ตัน
                          {Number(tt.MaxWeightTrailer || 0) > 0 ? ` + ตัวลูก ${Number(tt.MaxWeightTrailer)} ตัน` : ''}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <span className={`inline-block rounded-lg px-2.5 py-1 text-xs font-extrabold tabular-nums ${
                          selected ? 'bg-[#0C447C] text-white' : 'bg-gray-100 text-gray-700'
                        }`}>
                          รวม {total} ตัน
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="px-5 py-3 border-t border-gray-100 bg-gray-50 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setTruckTypeModal({ isOpen: false, trip: null, chosenTypeId: '', saving: false })}
                className="px-4 py-1.5 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-600 hover:bg-gray-100"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={truckTypeModal.saving || !truckTypeModal.chosenTypeId}
                onClick={handleConfirmTruckType}
                className="px-4 py-1.5 rounded-xl bg-[#0C447C] text-white text-xs font-semibold hover:bg-blue-800 disabled:opacity-50"
              >
                {truckTypeModal.saving ? 'กำลังบันทึก...' : 'ตกลง'}
              </button>
            </div>
          </div>
        </div>
      )}

      <SOCancelDeleteModal
        isOpen={deleteTripModal.isOpen}
        mode={deleteTripModal.mode}
        targetTitle={`Sale Trip ${deleteTripModal.trip?.truck || ''} (${deleteTripModal.trip?.orders.length || 0} บิล)`}
        itemCount={deleteTripModal.trip?.orders.length || 1}
        onClose={() => setDeleteTripModal({ isOpen: false, trip: null, mode: 'DELETE' })}
        onConfirm={async (reasonCode, reasonText) => {
          const trip = deleteTripModal.trip;
          if (!trip) return;

          const soIds = (trip.orders || []).map(o => o.id!).filter(Boolean);
          try {
            if (soIds.length > 0) {
              await bulkCancelDeleteSO({
                soIds,
                action: deleteTripModal.mode,
                reasonCode,
                reasonText,
              });
            }
            const tripId = trip.tripId || (trip.orders?.[0] as any)?.tripId;
            if (tripId && Number(tripId) > 0) {
              await deleteTrip(Number(tripId)).catch(() => {});
            }
            onLoadData();
          } catch (err: any) {
            onLoadData();
            throw new Error(`การยกเลิก/ลบทริปไม่สำเร็จ: ${err?.message || 'ข้อผิดพลาดของระบบ'}`, { cause: err });
          }
        }}
      />
    </div>
  );
}
