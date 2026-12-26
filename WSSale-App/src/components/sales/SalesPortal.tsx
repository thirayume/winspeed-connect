import { useCan } from '../../utils/capabilities';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Plus, Search, RefreshCw, ChevronRight, Filter, ChevronLeft, Package, X, Truck, Download, BookOpen, FileText } from 'lucide-react';
import { DocStageGuide } from './DocStageGuide';
import { cn } from '../ui/Base';
import { useExport } from '../../hooks/useExport';
import { useErpStore } from '../../store/erp-store';
import { useAppStore } from '../../store/app-store';
import { fetchSalesOrders, fetchSalesOrder, fetchCustomers, fetchTripBoard, fetchTrip, fetchSalesOrderWeighingLinks, confirmWghdPlate } from '../../services/api';
import { appAlert } from '../ui/AppAlert';
import { useSocketEvent } from '../../hooks/useSocket';
import './SOStatusBadge';
import { CreateSODialog } from './CreateSODialog';
import './SODetailsPanel';
import { TripSummaryModal } from './TripSummaryModal';
import { SaleTripManager } from './SaleTripManager';
import { MissingPickupDateBanner } from './MissingPickupDateBanner';
import { useTripStore } from '../../store/trip-store';
import { useCompanyStore } from '../../store/company-store';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { getBaseCustCode, getCustomerGroupKey } from '../../utils/customer-identity';
import { CheckCircle } from 'lucide-react';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import type { SaleOwnerSummary, SalesOrder, SOStatus } from '../../types';
import { deriveSaleOwners } from '../../utils/recordTrace';
import { SO_STATUS_META, SO_STATUS_ORDER } from '../../constants/soStatus';

import { Pagination, usePageSize } from '../ui/Pagination';
import { isControlTicketPlate, isRealTruckPlate } from '../../utils/plate';
import { linePhysicalTons } from '../../utils/giveaway';

// /api/so returns at most 100 bills per page.
const SALES_PAGE_SIZES = [10, 20, 50, 100];

const isUnassignedTruckPlate = (plate?: string | null) => {
  const raw = String(plate || '').trim();
  return !raw || ['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ', 'ไม่ต้องระบุรถ'].includes(raw);
};

const isControlTicketOrder = (o: SalesOrder) =>
  Boolean((o as any).isControlTicket || isControlTicketPlate(o.truckPlate) || String(o.soPrefix || '').trim().toUpperCase() === 'AI');

const isCompleted107Order = (o: SalesOrder) =>
  o.docStage?.code === 'INVOICED' || o.status === 'IMPORTED';

const CONTROL_TICKET_ISSUED_202_STAGES = new Set([
  'BOOKING_ORDERED', 'ORDER_ISSUED', 'TICKET_ISSUED', 'TICKET_CLOSED_WITHOUT_CUT',
  'CUT_PARTLY', 'CUT_WAITING_INVOICE', 'INVOICED_PARTLY', 'INVOICED',
]);

const isControlTicketIssued202Order = (o: SalesOrder) =>
  isControlTicketOrder(o) && (
    o.status === 'PICKING' ||
    o.status === 'LOADED' ||
    o.status === 'SHIPPED' ||
    o.status === 'IMPORTED' ||
    CONTROL_TICKET_ISSUED_202_STAGES.has(o.docStage?.code || '')
  );

const isHandedOffToAccountingOrder = (o: SalesOrder) =>
  isCompleted107Order(o)
  || isControlTicketIssued202Order(o)
  || o.status === 'SHIPPED'
  || ['CUT_PARTLY', 'CUT_WAITING_INVOICE', 'INVOICED_PARTLY'].includes(o.docStage?.code || '')
  || Number(o.weighingLink?.weighedOutCount || 0) > 0;

const canConfirmWghdPlate = (o: SalesOrder) =>
  isUnassignedTruckPlate(o.truckPlate) &&
  !isControlTicketOrder(o) &&
  Number(o.weighingLink?.weighedOutCount || 0) > 0 &&
  Boolean(o.weighingLink?.actualPlate) &&
  o.weighingLink?.linkStatus !== 'AMBIGUOUS' &&
  o.weighingLink?.vehicleStatus !== 'MULTIPLE_VEHICLES';

type TripMetaSummary = {
  tripId: number;
  tripCode?: string;
  transRegistration?: string | null;
  truckTypeId?: string | null;
  saleOwners?: SaleOwnerSummary[];
  createdBy?: number | null;
  createdByName?: string | null;
  createdByActorName?: string | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedByName?: string | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
};

export const SalesPortal = () => {
  const can = useCan();
  const companyInfo = useCompanyStore(s => s.companyInfo);
  const [orders, setOrders]         = useState<SalesOrder[]>([]);
  const [totalOrders, setTotalOrders] = useState(0);
  const [loading, setLoading]       = useState(true);
  const [loadError, setLoadError]   = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [showDocStageGuide, setShowDocStageGuide] = useState(false);
  const [editingSoId, setEditingSoId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [, setExternalSelectedSo] = useState<SalesOrder | null>(null);
  const [returnToTripFromSoId, setReturnToTripFromSoId] = useState<string | null>(null);
  const [returnToTripKey, setReturnToTripKey] = useState<string | null>(null);
  const [shouldOpenActiveTripSummary, setShouldOpenActiveTripSummary] = useState(false);

  const [customersMap, setCustomersMap] = useState<Record<string, string>>({});
  const [custCodeMap, setCustCodeMap]   = useState<Record<string, string>>({});
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const navParams = useAppStore(s => s.navParams);
  const clearNavParams = useAppStore(s => s.clearNavParams);
  const navigate = useAppStore(s => s.navigate);

  const { activeTrip, setTrip, clearTrip } = useTripStore();
  const [activeOrders, setActiveOrders] = useState<SalesOrder[]>([]);
  const [, setActiveLoading] = useState(false);

  const [page, setPage]               = useState(1);
  const [limit, setLimit]              = usePageSize('sales-orders', 20, SALES_PAGE_SIZES);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [statusFilter, setStatusFilter] = useState<SOStatus | ''>('');
  const [rangeMode, setRangeMode] = useState<'30d' | 'all'>('30d');
  const [hideCompleted107, setHideCompleted107] = useState(true);
  const [plateTab, setPlateTab]       = useState<'assigned' | 'unassigned' | 'ticket'>('assigned');
  const [plateCounts, setPlateCounts] = useState<{ assigned: number; unassigned: number; ticket: number } | null>(null);
  const [sortBy,setSortBy]=useState<'docuDate'|'docuNo'|'docuType'|'status'|'deliveryDate'>('docuDate');
  const [sortDirection,setSortDirection]=useState<'asc'|'desc'>('desc');

  const [viewingTrip, setViewingTrip] = useState<any>(null);
  const [tripMetaById, setTripMetaById] = useState<Record<number, TripMetaSummary>>({});

  const unlockRequests  = useErpStore(s => s.unlockRequests);
  const setUnlockRequests = useErpStore(s => s.setUnlockRequests);
  const { exportData } = useExport();

  const handleExportOrders = () => {
    const rows = orders.map(o => {
      const totalAmt = (o.lines || []).reduce((s, l) => s + (l.qtyTon * l.pricePerTon), 0);
      const totalTon = (o.lines || []).reduce((s, l) => s + linePhysicalTons(l), 0);
      return {
        wfRef: o.wfRef || (o as any).docuNo || `#${o.id}`,
        custName: customersMap[o.custId] || o.custName || o.custId,
        truckPlate: o.truckPlate || 'ไม่ระบุ',
        status: SO_STATUS_META[o.status as SOStatus]?.label || o.status,
        totalTon,
        totalAmt,
        deliveryDate: o.deliveryDate ? formatThaiDate(o.deliveryDate) : '',
      };
    });

    exportData('excel', 'Sales_Orders_Export', [
      { key: 'wfRef', label: 'เลขที่ใบสั่งขาย' },
      { key: 'custName', label: 'ชื่อลูกค้า' },
      { key: 'truckPlate', label: 'ทะเบียนรถ' },
      { key: 'status', label: 'สถานะ' },
      { key: 'totalTon', label: 'น้ำหนัก (ตัน)', aggregation: 'sum', numFormat: '#,##0.000' },
      { key: 'totalAmt', label: 'ยอดเงิน (บาท)', aggregation: 'sum', numFormat: '#,##0.00' },
      { key: 'deliveryDate', label: 'กำหนดส่ง' },
    ], rows, 'SalesOrders');
  };

  useEffect(() => {
    const t = setTimeout(() => { setDebouncedSearch(searchQuery); setPage(1); }, 500);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [customersLoaded, setCustomersLoaded] = useState(false);

  const loadData = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    try {
      const effectiveDateFrom = dateFrom || (rangeMode === '30d' ? bangkokDate(30) : undefined);
      const tripDateFrom = effectiveDateFrom || bangkokDate(60);
      const [res, boardRes] = await Promise.all([
        fetchSalesOrders({
          status: statusFilter || undefined,
          search: debouncedSearch || undefined,
          dateFrom: effectiveDateFrom,
          dateTo: dateTo || undefined,
          plateFilter: plateTab,
          includePlateCounts: 1,
          hideHandedOff: (hideCompleted107 && statusFilter !== 'SHIPPED' && statusFilter !== 'IMPORTED') ? 1 : undefined,
          page,
          limit,
          sortBy,sortDirection,
          signal: controller.signal,
        }),
        // Trip membership is required to group orders safely. Do not silently
        // present an empty board when that request was denied or failed.
        fetchTripBoard({ docDateFrom: tripDateFrom }, { signal: controller.signal }),
      ]);
      if (seq !== loadSeqRef.current) return;

      setPlateCounts(res.plateCounts ?? null);

      // The scale is authoritative for the physical vehicle/status, but WGHD
      // points to booking 103.  Resolve native list rows in one read-only call;
      // an unavailable scale lookup must never hide the bill list itself.
      const nativeDocuments = (res.data || []).flatMap(order => {
        const soid = Number(order.id);
        const docuType = Number(order.docuType);
        return Number.isSafeInteger(soid) && soid > 0 && (docuType === 103 || docuType === 104)
          ? [{ soid, docuType: docuType as 103 | 104 }] : [];
      });
      let weighingLinks: Record<string, import('../../services/api').SalesOrderWeighingLink> = {};
      if (nativeDocuments.length) {
        try {
          weighingLinks = (await fetchSalesOrderWeighingLinks(nativeDocuments)).data || {};
        } catch (weighingError) {
          console.warn('sales weighing link lookup skipped', weighingError);
        }
      }
      if (seq !== loadSeqRef.current) return;

      const orderTripMap = new Map<string, { tripId: number; tripCode?: string }>();
      const nextTripMetaById: Record<number, TripMetaSummary> = {};
      for (const trip of (boardRes.data || [])) {
        const tid = Number(trip.tripId);
        if (tid > 0) {
          nextTripMetaById[tid] = {
            tripId: tid,
            tripCode: trip.tripCode,
            transRegistration: trip.transRegistration ?? null,
            truckTypeId: (trip as any).truckTypeId ?? null,
            saleOwners: trip.saleOwners,
            createdBy: trip.createdBy ?? trip.createdByUserId ?? null,
            createdByName: trip.createdByName ?? null,
            createdByActorName: trip.createdByActorName ?? null,
            createdAt: trip.createdAt ?? null,
            updatedBy: trip.updatedBy ?? trip.updatedByUserId ?? null,
            updatedByName: trip.updatedByName ?? null,
            updatedByActorName: trip.updatedByActorName ?? null,
            updatedAt: trip.updatedAt ?? null,
          };
        }
        for (const cust of (trip.customers || [])) {
          for (const booking of (cust.bookings || [])) {
            if (booking.memberId) {
              orderTripMap.set(String(booking.memberId), {
                tripId: tid,
                tripCode: trip.tripCode,
              });
            }
          }
        }
      }
      setTripMetaById(nextTripMetaById);

      const mappedOrders = (res.data || []).map(o => {
        const tripInfo = orderTripMap.get(String(o.id));
        const weighingLink = (Number(o.docuType) === 103 || Number(o.docuType) === 104)
          ? (weighingLinks[`${o.id}:${o.docuType}`] || null) : null;
        return {
          ...o,
          tripId: tripInfo ? tripInfo.tripId : o.tripId,
          tripCode: tripInfo ? tripInfo.tripCode : o.tripCode,
          weighingLink,
        };
      });

      setOrders(mappedOrders);
      setTotalOrders(res.total || 0);
      setLoadError('');
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || seq !== loadSeqRef.current) return;
      console.error('fetchSalesOrders failed', e);
      const error = e as {status?:number;data?:{code?:string}};
      setLoadError(error.status === 403
        ? 'ไม่มีสิทธิ์เข้าถึงข้อมูลในฐานที่เลือก กรุณาตรวจสิทธิ์หรือหยุด Access As'
        : error.data?.code === 'IDENTITY_MAPPING_REQUIRED'
          ? 'ข้อมูลเที่ยวรถยังไม่พร้อมใช้งานข้ามฐาน กรุณากลับฐานหลักหรือติดต่อผู้ดูแล'
          : error.data?.code === 'TRIP_HISTORY_OUTSIDE_DATA_WINDOW'
            ? 'มีข้อมูลเที่ยวรถเก่าหรือไม่ครบซึ่งอาจมีผลต่อสถานะ กรุณาติดต่อผู้ดูแลเพื่อตรวจสอบ'
          : 'โหลดรายการขายหรือเที่ยวรถไม่สำเร็จ กรุณาลองใหม่');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [page, limit, debouncedSearch, statusFilter, hideCompleted107, rangeMode, dateFrom, dateTo, plateTab, sortBy, sortDirection, setUnlockRequests]);

  useEffect(() => {
    void loadData();
    return () => { abortRef.current?.abort(); };
  }, [loadData]);

  useEffect(() => {
    let alive = true;
    fetchCustomers()
      .then(custs => {
        if (!alive) return;
        const map: Record<string, string> = {};
        const codeMap: Record<string, string> = {};
        custs.forEach(c => {
          if (c.CustID) {
            map[c.CustID] = c.CustName;
            if (c.CustCode) codeMap[c.CustID] = c.CustCode;
          }
        });
        setCustomersMap(map);
        setCustCodeMap(codeMap);
      })
      .catch(console.error)
      .finally(() => {
        if (alive) setCustomersLoaded(true);
      });
    return () => { alive = false; };
  }, []);

  const [attemptedCustIds] = useState(() => new Set<string>());

  useEffect(() => {
    // Wait until the initial customer list resolves before looking up missing IDs (prevents N+1 storm on mount)
    if (!customersLoaded) return;
    const missingIds = Array.from(new Set(
      orders.map(o => o.custId).filter(id => id && !customersMap[id] && !attemptedCustIds.has(id))
    ));
    if (missingIds.length > 0) {
      missingIds.forEach(id => {
        attemptedCustIds.add(id);
        fetchCustomers(id).then(res => {
          const match = res.find(c => String(c.CustID) === String(id));
          if (match) {
            setCustomersMap(prev => ({ ...prev, [id]: match.CustName }));
            if (match.CustCode) setCustCodeMap(prev => ({ ...prev, [id]: match.CustCode! }));
          }
        }).catch(console.error);
      });
    }
  }, [customersLoaded, orders, customersMap, attemptedCustIds]);

  // Listen for real-time updates
  useSocketEvent('so_updated', () => {
    console.log('[Socket] so_updated event received. Refreshing SalesPortal...');
    return loadData();
  });

  const totalPages = Math.ceil(totalOrders / limit) || 1;

  const handleConfirmWghdPlate = useCallback(async (orderId: number | string, actualPlate: string) => {
    try {
      await confirmWghdPlate(orderId, actualPlate);
      await loadData();
    } catch (e: unknown) {
      void appAlert((e as Error).message || 'ยืนยันทะเบียนรถไม่สำเร็จ', 'error');
    }
  }, [loadData]);

  const bypassHideHandedOff = statusFilter === 'SHIPPED' || statusFilter === 'IMPORTED';

  const hidden107Count = useMemo(() => {
    if (!hideCompleted107 || bypassHideHandedOff) return 0;
    return orders.filter(o => isHandedOffToAccountingOrder(o) && !canConfirmWghdPlate(o)).length;
  }, [orders, hideCompleted107, bypassHideHandedOff]);

  const groupedOrders = useMemo(() => {
    const visibleOrders = (hideCompleted107 && !bypassHideHandedOff)
      ? orders.filter(o => !isHandedOffToAccountingOrder(o) || canConfirmWghdPlate(o))
      : orders;
    const map = new Map<string, {
      tripId?: number;
      tripCode?: string;
      truckTypeId?: string | null;
      dateDisplay: string;
      cust: string;
      custCount: number;
      truck: string;
      orders: SalesOrder[];
      totalAmt: number;
      totalTon: number;
      ticketTon: number;
      saleOwners?: SaleOwnerSummary[];
      createdBy?: number | null;
      createdByName?: string | null;
      createdByActorName?: string | null;
      createdAt?: string | null;
      updatedBy?: number | null;
      updatedByName?: string | null;
      updatedByActorName?: string | null;
      updatedAt?: string | null;
    }>();
    for (const o of visibleOrders) {
      const dateRaw = o.deliveryDate ? o.deliveryDate.split('T')[0] : '9999-12-31';
      const dateDisplay = o.deliveryDate ? formatThaiDate(o.deliveryDate) : 'ไม่ระบุวันรับ';
      const unassigned = isUnassignedTruckPlate(o.truckPlate);
      const truck = unassigned ? 'ไม่ระบุทะเบียนรถ' : (o.truckPlate || 'ไม่ระบุทะเบียนรถ');
      const custCode = o.custCode || custCodeMap[o.custId] || '';
      const custGroupKey = getCustomerGroupKey({ custId: o.custId, custCode, custName: o.custName }) || o.custId || String(o.id);

      // P1 Finding 2: จัดกลุ่มตาม tripId จริงเป็นหลักเมื่อมี tripId เพื่อคง identity เดียวกันตลอด workflow
      const tripId = o.tripId;
      const tripCode = o.tripCode;
      const key = (tripId && Number(tripId) > 0)
        ? `trip::${tripId}`
        : unassigned
          ? `noplate::${dateRaw}::${custGroupKey}::${o.status}`
          : `${dateRaw}::${truck}::${o.status}`;

      if (!map.has(key)) {
        map.set(key, {
          tripId: (tripId && Number(tripId) > 0) ? Number(tripId) : undefined,
          tripCode,
          truckTypeId: (o as any).truckTypeId || null,
          dateDisplay,
          cust: '',
          custCount: 0,
          truck,
          orders: [],
          totalAmt: 0,
          totalTon: 0,
          ticketTon: 0,
        });
      }
      const g = map.get(key)!;
      const orderWithCode = o.custCode || !custCodeMap[o.custId] ? o : { ...o, custCode: custCodeMap[o.custId] };
      g.orders.push(orderWithCode);
      g.totalAmt += (o.lines || []).reduce((s, l) => s + (l.qtyTon * l.pricePerTon), 0);
      const billTon = (o.lines || []).reduce((s, l) => s + linePhysicalTons(l), 0);
      if (isControlTicketOrder(o)) {
        g.ticketTon += billTon;
      } else {
        g.totalTon += billTon;
      }
    }
    // สรุปชื่อลูกค้าและทะเบียนรถหลักหลังจัดกลุ่มเสร็จ — หากทริปมีรถที่เลือกไว้ให้ใช้ทะเบียนรถเป็นหลัก ไม่แสดงเป็นตั๋วคุม
    for (const g of map.values()) {
      const meta = g.tripId ? tripMetaById[g.tripId] : undefined;
      if (meta?.truckTypeId) g.truckTypeId = meta.truckTypeId;
      const metaPlate = isRealTruckPlate(meta?.transRegistration) ? String(meta!.transRegistration).trim() : '';
      const orderRealPlate = g.orders
        .filter(o => !isControlTicketOrder(o) && isRealTruckPlate(o.truckPlate))
        .map(o => String(o.truckPlate).trim())[0] || '';
      if (metaPlate) {
        g.truck = metaPlate;
      } else if (orderRealPlate) {
        g.truck = orderRealPlate;
      } else if (g.orders.length > 0 && g.orders.every(isControlTicketOrder)) {
        g.truck = 'ตั๋วคุม';
      } else {
        g.truck = 'ไม่ระบุทะเบียนรถ';
      }

      const custGroups = new Map<string, string>();
      const primaryGroups = new Set<string>();
      for (const o of g.orders) {
        const custCode = o.custCode || custCodeMap[o.custId] || '';
        const groupKey = getCustomerGroupKey({ custId: o.custId, custCode, custName: o.custName }) || 'ไม่ระบุลูกค้า';
        const displayName = customersMap[o.custId] || o.custName || o.custId || 'ไม่ระบุลูกค้า';
        const baseCode = getBaseCustCode(custCode);
        const isPrimary = !!baseCode && custCode.trim().toUpperCase() === baseCode;
        if (!custGroups.has(groupKey) || (isPrimary && !primaryGroups.has(groupKey))) {
          custGroups.set(groupKey, displayName);
          if (isPrimary) primaryGroups.add(groupKey);
        }
      }
      g.custCount = custGroups.size;
      g.cust = custGroups.size === 1
        ? Array.from(custGroups.values())[0]
        : `${custGroups.size} ลูกค้า`;

      const fallbackCreator = meta?.createdByName
        ? { userId: meta.createdBy ?? null, displayName: meta.createdByName }
        : (g.orders[0]?.createdByName
            ? { userId: g.orders[0].createdByUserId ?? g.orders[0].enteredByUserId ?? null, displayName: g.orders[0].createdByName }
            : null);
      g.saleOwners = deriveSaleOwners(
        meta?.saleOwners && meta.saleOwners.length > 0 ? meta.saleOwners : g.orders,
        fallbackCreator,
      );
      if (meta) {
        g.createdBy = meta.createdBy ?? null;
        g.createdByName = meta.createdByName ?? null;
        g.createdByActorName = meta.createdByActorName ?? null;
        g.createdAt = meta.createdAt ?? null;
        g.updatedBy = meta.updatedBy ?? null;
        g.updatedByName = meta.updatedByName ?? null;
        g.updatedByActorName = meta.updatedByActorName ?? null;
        g.updatedAt = meta.updatedAt ?? null;
      } else if (g.orders.length === 1) {
        const only = g.orders[0];
        g.createdBy = only.createdByUserId ?? only.enteredByUserId ?? only.createdBy ?? null;
        g.createdByName = only.createdByName ?? null;
        g.createdByActorName = only.createdByActorName ?? null;
        g.createdAt = only.createdAt ?? null;
        g.updatedBy = only.updatedByUserId ?? only.updatedBy ?? null;
        g.updatedByName = only.updatedByName ?? null;
        g.updatedByActorName = only.updatedByActorName ?? null;
        g.updatedAt = only.updatedAt ?? null;
      }
    }
    const sorted = Array.from(map.values()); // preserve the server's full-page document order
    return sorted;
  }, [orders, customersMap, custCodeMap, tripMetaById]);
  // Handle Jump to SO
  useEffect(() => {
    if (navParams?.soId) {
      const targetSoId = String(navParams.soId);
      if (navParams.action === 'edit') {
        setEditingSoId(targetSoId);
      } else {
        setSelectedId(Number(targetSoId));
        // Check if already in loaded grouped orders
        const found = groupedOrders.find(g => g.orders.some(o => String(o.id) === targetSoId));
        if (found) {
          setViewingTrip(found);
        } else {
          fetchSalesOrder(Number(targetSoId)).then(so => {
            if (!so) return;
            const dateDisplay = so.deliveryDate ? formatThaiDate(so.deliveryDate) : 'ไม่ระบุวันรับ';
            const totalAmt = (so.lines || []).reduce((s, l) => s + (Number(l.qtyTon || 0) * Number(l.pricePerTon || 0)), 0);
            const totalTon = isControlTicketOrder(so)
              ? 0
              : (so.lines || []).reduce((s, l) => s + linePhysicalTons(l), 0);
            const ticketTon = isControlTicketOrder(so)
              ? (so.lines || []).reduce((s, l) => s + linePhysicalTons(l), 0)
              : 0;
            const meta = so.tripId ? tripMetaById[Number(so.tripId)] : undefined;
            const resolvedPlate = isRealTruckPlate(meta?.transRegistration)
              ? String(meta!.transRegistration).trim()
              : (so.truckPlate || 'ไม่ระบุรถ');
            setViewingTrip({
              tripId: so.tripId,
              tripCode: so.tripCode,
              truckTypeId: meta?.truckTypeId || null,
              dateDisplay,
              cust: so.custName || '',
              custCount: 1,
              truck: resolvedPlate,
              orders: [so],
              totalAmt,
              totalTon,
              ticketTon,
            });
          }).catch(console.error);
        }
      }
      clearNavParams();
    }
  }, [navParams, clearNavParams, groupedOrders]);

  useEffect(() => {
    if (!selectedId) setExternalSelectedSo(null);
  }, [selectedId]);

  useEffect(() => {
    let disposed = false;
    if (!activeTrip?.tripId) { setActiveOrders([]); return; }
    setActiveLoading(true);
    fetchTrip(activeTrip.tripId).then(async res => {
      // F-03/F-05: If trip is already CONFIRMED or CANCELLED, it is no longer an active draft trip
      if ((res as any).status === 'CONFIRMED' || (res as any).status === 'CANCELLED') {
        clearTrip();
        if (!disposed) setActiveOrders([]);
        return;
      }
      const members = await Promise.all(res.orders.map(o => fetchSalesOrder(o.id)));
      if (!disposed) {
        setActiveOrders(members);
        const store = useTripStore.getState();
        if (Number(store.activeTrip?.tripId) === Number(res.tripId)) {
          store.updateTrip({
            truckPlate: res.transRegistration || undefined,
            remark: res.tripRemark || '',
            pSling: !!res.preSlingRequired,
            deliveryDate: res.pickupDueDate || store.activeTrip?.deliveryDate,
          });
        }
      }
    }).catch(() => { if (!disposed) setActiveOrders([]); })
      .finally(() => { if (!disposed) setActiveLoading(false); });
    return () => { disposed = true; };
  }, [activeTrip?.tripId, orders, clearTrip]);

  const activeTripGroup = useMemo(() => {
    if (!activeTrip) return null;
    const candidates = activeTrip.tripId
      ? (activeOrders.length > 0 ? activeOrders : orders)
      : orders;
    const tripOrders = candidates.filter(so => {
      if (activeTrip.tripId) {
        if (activeOrders.length > 0) return true;
        return Number(so.tripId) === Number(activeTrip.tripId);
      }
      const matchTruck = (so.truckPlate || '') === (activeTrip.truckPlate || '');
      const soDate = so.deliveryDate ? so.deliveryDate.split('T')[0] : '';
      const matchDate = soDate === activeTrip.deliveryDate;
      return (so.status === 'DRAFT' || !so.status) && matchTruck && matchDate;
    });

    if (tripOrders.length === 0) return null;

    const totalAmt = tripOrders.reduce((s, l) => s + (l.lines || []).reduce((ss, ll) => ss + (ll.qtyTon * ll.pricePerTon), 0), 0);
    const totalTon = tripOrders.reduce((s, o) => s + (isControlTicketOrder(o) ? 0 : (o.lines || []).reduce((ss, ll) => ss + linePhysicalTons(ll), 0)), 0);
    const ticketTon = tripOrders.reduce((s, o) => s + (isControlTicketOrder(o) ? (o.lines || []).reduce((ss, ll) => ss + linePhysicalTons(ll), 0) : 0), 0);
    const meta = activeTrip.tripId ? tripMetaById[Number(activeTrip.tripId)] : undefined;
    const activePlate = isRealTruckPlate(activeTrip.truckPlate)
      ? String(activeTrip.truckPlate).trim()
      : isRealTruckPlate(meta?.transRegistration)
        ? String(meta!.transRegistration).trim()
        : (tripOrders.filter(o => !isControlTicketOrder(o) && isRealTruckPlate(o.truckPlate)).map(o => String(o.truckPlate).trim())[0]
          || (tripOrders.every(isControlTicketOrder) ? 'ตั๋วคุม' : ''));
    const custKeys = Array.from(new Set(tripOrders.map(o => getCustomerGroupKey({ custId: o.custId, custCode: o.custCode || custCodeMap[o.custId], custName: o.custName })).filter(Boolean)));
    const firstCustName = customersMap[tripOrders[0]?.custId] || tripOrders[0]?.custName || custKeys[0] || '';
    const custLabel = custKeys.length <= 1 ? firstCustName : `${custKeys.length} ลูกค้า`;

    return {
      tripId: activeTrip.tripId,
      tripCode: activeTrip.tripCode,
      truckTypeId: activeTrip.truckTypeId ?? meta?.truckTypeId ?? null,
      dateDisplay: activeTrip.deliveryDate ? formatThaiDate(activeTrip.deliveryDate) : 'ไม่ระบุวันรับ',
      cust: custLabel,
      custCount: custKeys.length,
      truck: activePlate,
      orders: tripOrders,
      totalAmt,
      totalTon,
      ticketTon,
    };
  }, [activeTrip, orders, activeOrders, custCodeMap, customersMap, tripMetaById]);

  const displayGroupedOrders = groupedOrders;

  useEffect(() => {
    if (shouldOpenActiveTripSummary && !loading) {
      if (returnToTripFromSoId) {
        const group = groupedOrders.find(g => g.orders.some(o => String(o.id) === returnToTripFromSoId));
        if (group) {
          setViewingTrip(group);
          setReturnToTripFromSoId(null);
          setShouldOpenActiveTripSummary(false);
          return;
        }
      }
      if (activeTrip?.tripId) {
        const group = groupedOrders.find(g => Number(g.tripId) === Number(activeTrip.tripId));
        if (group) {
          setViewingTrip(group);
          setReturnToTripFromSoId(null);
          setShouldOpenActiveTripSummary(false);
          return;
        }
      }
      if (activeTripGroup) {
        setViewingTrip(activeTripGroup);
        setReturnToTripFromSoId(null);
        setShouldOpenActiveTripSummary(false);
      }
    }
  }, [shouldOpenActiveTripSummary, loading, activeTripGroup, activeTrip?.tripId, groupedOrders, returnToTripFromSoId]);

  // Auto-restore viewingTrip if returning from edit or create
  useEffect(() => {
    if (!isCreating && !editingSoId && !loading && orders.length > 0) {
      if (returnToTripFromSoId) {
        const group = groupedOrders.find(g => g.orders.some(o => String(o.id) === returnToTripFromSoId));
        if (group) setViewingTrip(group);
        setReturnToTripFromSoId(null);
        setShouldOpenActiveTripSummary(false);
      } else if (returnToTripKey) {
        const group = groupedOrders.find(g => {
          const dateRaw = g.orders[0]?.deliveryDate ? g.orders[0].deliveryDate.split('T')[0] : '9999-12-31';
          const key = `${dateRaw}::${g.truck}::${g.orders[0]?.status}`;
          return key === returnToTripKey;
        });
        if (group) setViewingTrip(group);
        setReturnToTripKey(null);
        setShouldOpenActiveTripSummary(false);
      }
    }
  }, [groupedOrders, returnToTripFromSoId, returnToTripKey, isCreating, editingSoId, orders.length, loading]);

  const formatSalesTabBadge = (tab: 'assigned' | 'unassigned' | 'ticket', billCount: number) => {
    if (billCount <= 0) return '0';
    const b = billCount.toLocaleString('th-TH');
    if (plateTab !== tab || loading) return `${b} บิล`;
    if (orders.length >= totalOrders && totalOrders === billCount) {
      return `${b} บิล / ${groupedOrders.length.toLocaleString('th-TH')} ทริป`;
    }
    return `${b} บิล · หน้านี้ ${groupedOrders.length.toLocaleString('th-TH')} ทริป`;
  };

  return (
    <div className="h-full w-full flex flex-col overflow-hidden" style={{ background: '#F1EFE8' }}>
      {/* Header - hide when creating/editing a bill or viewing details to maximize workspace height */}
      <div className={cn(
        "px-6 py-4 border-b border-gray-200 bg-white shadow-sm flex-wrap items-center justify-between gap-4",
        (isCreating || editingSoId || selectedId) ? "hidden" : "flex"
      )}>
        <div>
          <h1 className="text-2xl font-black tracking-tight flex items-center gap-2" style={{ color: '#0C447C' }}>
            <Package className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" />
            Sales Portal
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">สั่งขายปุ๋ย · {companyInfo.compNameEng || 'WORLD FERT CO., LTD.'}</p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="btn-doc-stage-guide"
            onClick={() => setShowDocStageGuide(true)}
            className="h-10 px-3 flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-600 hover:bg-gray-50"
            title="อธิบายเอกสาร 103, 104, ตั๋วปุ๋ย, 202, 116, 107 และสถานะเอกสารของบิล"
          >
            <BookOpen size={15} /> อ่านสถานะเอกสาร
          </button>
          <button onClick={loadData} className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50">
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
          {!isCreating && !editingSoId && (
            <button
              onClick={() => {
                if (!activeTripGroup && activeTrip) {
                  clearTrip();
                }
                setIsCreating(true);
              }}
              className="h-10 px-5 flex items-center gap-2 rounded-xl text-white text-sm font-semibold hover:bg-blue-800 transition-colors shadow-sm"
              style={{ background: '#0C447C' }}
            >
              <Plus size={18} /> สร้างบิล
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {isCreating || editingSoId ? (
          <CreateSODialog
             isOpen={editingSoId ? can('so.edit') : isCreating && can('so.create')}
             editSoId={editingSoId || undefined}
             onClose={() => { setIsCreating(false); setEditingSoId(null); clearTrip(); }}
             onCreated={(info) => {
               if (info?.soIds?.[0]) {
                 setReturnToTripFromSoId(String(info.soIds[0]));
               }
               setShouldOpenActiveTripSummary(true);
               setIsCreating(false);
               setEditingSoId(null);
               loadData();
             }}
          />
        ) : (
          <>
            {/* List pane */}
            <div className={cn('flex flex-col overflow-hidden border-r border-gray-200 bg-white/50', 'flex-1')}>
          <MissingPickupDateBanner onUpdated={loadData} />
          {/* Truck Plate Tabs + Search */}
          <div className="px-4 pt-3 pb-4 space-y-3 bg-white border-b border-gray-100">
            <div className="flex items-center gap-2 border-b border-gray-100 pb-2.5">
              <button
                type="button"
                onClick={() => { if (plateTab !== 'assigned') { setPlateTab('assigned'); setPage(1); } }}
                className={cn(
                  'flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all',
                  plateTab === 'assigned'
                    ? 'bg-[#0C447C] text-white border-[#0C447C] shadow-sm'
                    : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                )}
              >
                <Truck size={15} />
                <span>ระบุทะเบียนรถ</span>
                {plateCounts !== null && (
                  <span className={cn(
                    'px-1.5 py-0.5 rounded-md text-[11px] font-extrabold tabular-nums whitespace-nowrap',
                    plateTab === 'assigned' ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-700'
                  )}>
                    {formatSalesTabBadge('assigned', plateCounts.assigned)}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => { if (plateTab !== 'unassigned') { setPlateTab('unassigned'); setPage(1); } }}
                className={cn(
                  'flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all',
                  plateTab === 'unassigned'
                    ? 'bg-[#0C447C] text-white border-[#0C447C] shadow-sm'
                    : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                )}
              >
                <Package size={15} />
                <span>ไม่ระบุทะเบียนในเอกสาร</span>
                {plateCounts !== null && (
                  <span className={cn(
                    'px-1.5 py-0.5 rounded-md text-[11px] font-extrabold tabular-nums whitespace-nowrap',
                    plateTab === 'unassigned'
                      ? 'bg-white/20 text-white'
                      : plateCounts.unassigned > 0
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-gray-100 text-gray-700'
                  )}>
                    {formatSalesTabBadge('unassigned', plateCounts.unassigned)}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => { if (plateTab !== 'ticket') { setPlateTab('ticket'); setPage(1); } }}
                className={cn(
                  'flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all',
                  plateTab === 'ticket'
                    ? 'bg-purple-700 text-white border-purple-700 shadow-sm'
                    : 'bg-white text-purple-700 border-purple-200 hover:bg-purple-50'
                )}
              >
                <FileText size={15} />
                <span>ตั๋วคุม</span>
                {plateCounts !== null && (
                  <span className={cn(
                    'px-1.5 py-0.5 rounded-md text-[11px] font-extrabold tabular-nums whitespace-nowrap',
                    plateTab === 'ticket'
                      ? 'bg-white/20 text-white'
                      : plateCounts.ticket > 0
                        ? 'bg-purple-100 text-purple-800'
                        : 'bg-gray-100 text-gray-600'
                  )}>
                    {formatSalesTabBadge('ticket', plateCounts.ticket)}
                  </span>
                )}
              </button>
            </div>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
              <input
                type="text"
                placeholder="ค้นหา ลูกค้า / WfRef..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full rounded-xl border border-gray-200 py-2.5 pl-9 pr-8 text-sm focus:outline-none focus:ring-2"
                style={{ '--tw-ring-color': '#0C447C' } as React.CSSProperties}
              />
              {searchQuery && (
                <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                  <X size={14} />
                </button>
              )}
            </div>
            <div className="flex gap-2 items-center justify-between">
              <div className="flex gap-2 items-center">
                <button
                  onClick={() => setShowFilters(f => !f)}
                  className={cn(
                    'flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors',
                    statusFilter ? 'text-white border-transparent' : 'text-gray-600 border-gray-200 bg-white hover:bg-gray-50'
                  )}
                  style={statusFilter ? { background: '#0C447C' } : {}}
                >
                  <Filter size={12} /> ตัวกรอง
                </button>
                {statusFilter && (
                  <button onClick={() => setStatusFilter('')}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600">
                    {statusFilter ? SO_STATUS_META[statusFilter]?.label : ''} x
                  </button>
                )}
                {!bypassHideHandedOff && (
                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border border-gray-200 bg-white text-xs font-medium text-gray-700 cursor-pointer hover:bg-gray-50">
                    <input
                      type="checkbox"
                      checked={hideCompleted107}
                      onChange={e => { setHideCompleted107(e.target.checked); setPage(1); }}
                      className="rounded border-gray-300"
                    />
                    <span>ซ่อนงานส่งต่อบัญชี (ชั่งออก / 116 / 107 / ตั๋วคุม 202)</span>
                    {hidden107Count > 0 && (
                      <span className="px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold tabular-nums">
                        ซ่อน {hidden107Count}
                      </span>
                    )}
                  </label>
                )}
                <div className="inline-flex items-center rounded-full border border-gray-200 bg-gray-100 p-0.5 text-[11px] font-bold">
                  <button
                    type="button"
                    onClick={() => { setRangeMode('30d'); setDateFrom(''); setDateTo(''); setPage(1); }}
                    className={`px-2.5 py-1 rounded-full transition-colors ${rangeMode === '30d' && !dateFrom && !dateTo ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
                  >
                    30 วันล่าสุด
                  </button>
                  <button
                    type="button"
                    onClick={() => { setRangeMode('all'); setDateFrom(''); setDateTo(''); setPage(1); }}
                    className={`px-2.5 py-1 rounded-full transition-colors ${rangeMode === 'all' && !dateFrom && !dateTo ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'}`}
                  >
                    ทั้งหมด
                  </button>
                </div>
              </div>
              <button
                onClick={handleExportOrders}
                disabled={orders.length === 0}
                className="flex items-center gap-1 px-3 py-1.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-bold text-[#0C447C] shadow-sm disabled:opacity-50"
              >
                <Download size={13} /> ส่งออกรายการบิล (Excel)
              </button>
            </div>
            {showFilters && (
              <div className="p-3 rounded-xl bg-gray-50 border border-gray-100 space-y-3">
                <div className="flex flex-wrap gap-2"><label className="text-xs">เรียงเอกสาร<select aria-label="เรียงเอกสารขาย" value={sortBy} onChange={e=>{setSortBy(e.target.value as typeof sortBy);setPage(1);}} className="ml-2 rounded border p-2"><option value="docuDate">วันที่เอกสาร (DocuDate)</option><option value="docuNo">เลขเอกสาร (DocuNo)</option><option value="docuType">ชนิดเอกสาร (DocuType)</option><option value="status">สถานะ</option><option value="deliveryDate">วันนัดรับ</option></select></label><select aria-label="ทิศทางเรียงเอกสารขาย" value={sortDirection} onChange={e=>{setSortDirection(e.target.value as typeof sortDirection);setPage(1);}} className="rounded border p-2 text-xs"><option value="desc">มากไปน้อย / ล่าสุดก่อน</option><option value="asc">น้อยไปมาก / เก่าก่อน</option></select></div>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 mb-1.5">สถานะ</label>
                  <select
                    value={statusFilter}
                    onChange={e => { setStatusFilter(e.target.value as SOStatus | ''); setPage(1); }}
                    className="w-full rounded-lg border border-gray-200 bg-white py-2 px-3 text-sm"
                  >
                    <option value="">ทุกสถานะ</option>
                    {SO_STATUS_ORDER.map(s =>
                      <option key={s} value={s}>{SO_STATUS_META[s].label}</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 mb-1.5">ช่วงเวลา (กำหนดส่ง / วันที่เอกสาร)</label>
                  <div className="grid grid-cols-2 gap-2">
                    <ThaiDatePicker
                      value={dateFrom}
                      onChange={d => { setDateFrom(d); setPage(1); }}
                      placeholder="ตั้งแต่วันที่"
                      className="w-full h-9 text-xs"
                    />
                    <ThaiDatePicker
                      value={dateTo}
                      onChange={d => { setDateTo(d); setPage(1); }}
                      placeholder="ถึงวันที่"
                      className="w-full h-9 text-xs"
                    />
                  </div>
                </div>
                {(dateFrom || dateTo || statusFilter) && (
                  <button
                    onClick={() => { setStatusFilter(''); setDateFrom(''); setDateTo(''); setPage(1); }}
                    className="text-xs text-red-600 hover:underline pt-1 block font-medium"
                  >
                    ล้างตัวกรองทั้งหมด
                  </button>
                )}
              </div>
            )}
          </div>

            <div className="flex-1 overflow-hidden flex flex-col bg-gray-50/50">
              <div className="flex-1 overflow-y-auto custom-scrollbar">
                {loadError && <div role="alert" className="m-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                  {loadError} <button type="button" onClick={loadData} className="ml-2 underline font-semibold">ลองใหม่</button>
                </div>}
                {!loadError && <SaleTripManager
                  groupedOrders={displayGroupedOrders}
                  loading={loading}
                  unlockRequests={unlockRequests}
                  customersMap={customersMap}
                  emptyTitle={plateTab === 'unassigned' ? 'ไม่พบรายการที่ไม่ระบุทะเบียนในเอกสาร' : undefined}
                  emptySubtitle={plateTab === 'unassigned' ? 'บิลที่ไม่มีทะเบียนใน 103/104 จะแสดงที่นี่ และอาจมีทะเบียนรถจริงจาก WGHD' : undefined}
                  onViewTrip={setViewingTrip}
                  onOpenQuote={(quoteId, quoteNo) => navigate('quotation', { quoteId, quoteNo })}
                  onLoadData={loadData}
                  onConfirmWghdPlate={handleConfirmWghdPlate}
                />}
              </div>
            </div>

          {/* Pagination */}
          <div className="p-3 border-t border-gray-100 bg-white">
            {loadError ? (
              <span className="text-xs text-gray-400">ยังไม่ทราบจำนวนรายการ</span>
            ) : (
              <Pagination
                page={page}
                total={totalOrders}
                pageSize={limit}
                pageSizeOptions={SALES_PAGE_SIZES}
                onPageChange={setPage}
                onPageSizeChange={n => { setLimit(n); setPage(1); }}
                unit="บิล"
              />
            )}
          </div>
        </div>

          </>
        )}
      </div>

      <TripSummaryModal
        isOpen={!!viewingTrip}
        onClose={() => { setViewingTrip(null); clearTrip(); }}
        trip={viewingTrip}
        onUpdate={() => {
          if (viewingTrip?.orders?.[0]?.id) {
            setReturnToTripFromSoId(String(viewingTrip.orders[0].id));
          }
          loadData();
          setViewingTrip(null);
        }}
        onEditBill={(soId) => {
          if (!can('so.edit')) return;
          setReturnToTripFromSoId(String(soId));
          setEditingSoId(String(soId));
          setViewingTrip(null);
        }}
        onAddBill={() => {
          if (!can('so.create')) return;
          if (viewingTrip) {
            const cleanTruck = ['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ'].includes(viewingTrip.truck || '') ? '' : viewingTrip.truck;
            setTrip({
              tripId: viewingTrip.tripId,
              tripCode: viewingTrip.tripCode,
              truckPlate: cleanTruck,
              deliveryDate: ''
            });
            const dateRaw = viewingTrip.orders[0]?.deliveryDate ? viewingTrip.orders[0].deliveryDate.split('T')[0] : '9999-12-31';
            setReturnToTripKey(`${dateRaw}::${viewingTrip.truck}::${viewingTrip.orders[0]?.status}`);
            setViewingTrip(null);
            setIsCreating(true);
          }
        }}
      />

      <DocStageGuide isOpen={showDocStageGuide} onClose={() => setShowDocStageGuide(false)} />
    </div>
  );
};
