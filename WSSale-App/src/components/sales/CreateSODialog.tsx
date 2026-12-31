import { bookingNoteError } from '../../utils/bookingNotes';
import {
  BOOKING_DESC_MAX_LINE_LEN,
  BOOKING_DESC_PRINT_LINE_LIMIT,
  buildBookingDescriptionPreview,
  moveBillLine,
  moveSaleLineToLoadSequence,
  normalizeHydratedBillLines,
  syncBillLineOrder,
} from '../../utils/bookingDescription';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { unsavedMessage } from '../../utils/unsaved-changes';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { X, Plus, Minus, Truck, Package, Search, FileText, CheckCircle2, ShoppingCart, ChevronUp, ChevronDown, Ticket, AlertTriangle, Gift, Sparkles, Clock, Info, Users, Lock, GripVertical, ArrowUp, ArrowDown } from 'lucide-react';
import { fetchCustomers, fetchGoods, fetchGiveawayGoods, fetchBagGiveawayGoods, fetchPosTabSettings, DEFAULT_POS_TAB_SETTINGS, fetchPrices, createSO, updateSO, fetchSalesOrder, fetchTruckPlates, fetchTruckTypes, fetchControlTickets, fetchControlTicketDetails, listUsers, getRebateBalance, getRebateAvailability, apiFetch, fetchTransports, fetchQuotation, fetchPriceBooks, fetchEffectivePrices, fetchAtpStock, cancelCouponReservation, fetchPriceIndicator, fetchCustomerCreditStatus, fetchCustomerTopGoods, fetchTrip, getSalesAttributionPreview, checkTruckOnScale, fetchGiveawayQuotaLoanLenders, type CustomerTopGood, type PriceBook, type SalesAttributionPreview, type PosTabSettingsResponse, type TruckOnScaleCheckResult } from '../../services/api';
import type { EffectivePriceRow, AtpStockRow, PriceLevel } from '../../services/api';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { socketService } from '../../services/socket';
import { GiveawayBorrowModal } from './GiveawayBorrowModal';
import { CouponPickerModal, type CouponItem } from './CouponPickerModal';
import { RebateTicketPickerModal } from './RebateTicketPickerModal';
import { CustomerCreditAlertBanner } from './CustomerCreditAlertBanner';
import { useAuthStore } from '../../store/auth-store';
import { useTripStore } from '../../store/trip-store';
import { canViewRebateAmounts } from '../../utils/permissions';
import { useCan, useFeature } from '../../utils/capabilities';
import { appAlert, appConfirm } from '../ui/AppAlert';
import { formatThaiDate, bangkokDate } from '../../utils/date';
import { formatMoney, formatQty } from '../../utils/number';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { getCustomerGroupKey } from '../../utils/customer-identity';
import { isActiveUserOption } from '../../utils/activeRecords';
import { findGiveawayCatalogMatch, isGiveawayCatalogGood } from '../../utils/giveawayCatalog';
import { isFertilizerGiveaway, isBagGiveawayLine, formatTonTrimmed, evaluateGiveawayAvailability, resolveGiveawayPersonalNet, resolveGiveawayCentralNet, type GiveawayAvailabilityCheck } from '../../utils/giveaway';
import { resolveCustomerBillType } from '../../utils/customer-bill-type';
import { filterTruckPlates } from '../../utils/truck-picker';
import { isControlTicketPlate, isPromoControlTicketPlate, PROMO_CONTROL_TICKET_PRESETS } from '../../utils/plate';
import type { EMCust, EMGood, CurrentPrice, SalesOrderLine, SOPrefix, AdminUser, GiveawayQuota, CustomerCreditStatus, TruckType } from '../../types';

import { Pagination } from '../ui/Pagination';
type DraftLine = SalesOrderLine & {
  tempId: string;
  refControlTicketNo?: string;
  isControlTicketDrawn?: boolean;
  maxQtyTon?: number;
  loadSequence?: number;
  couponReservationId?: number;
  refCouponDocuNo?: string;
  refCouponSourceDocuNo?: string | null;
  isCouponDrawn?: boolean;
  // Owner, 22 Nov 2026: a Rebate ticket line - the ticket's goods at price 0 (migration 258)
  isRebateTicket?: boolean;
  matchedGiveawayFromName?: string;
  originalGoodBeforeGiveaway?: { goodId: string; goodCode?: string; goodName: string };
  isBagGiveaway?: boolean;
  goodGroupId?: number | null;
  unitName?: string | null;
};
type DraftBill = { id: string; soPrefix: SOPrefix; lines: DraftLine[]; remark: string; rebateDiscountAmt?: number; creditDays?: number; truckRemark?: string; billRemark?: string; isControlTicket?: boolean; isPromoZeroControlTicket?: boolean; pSling?: boolean; splitSpecified?: boolean; wfRef?: string; custId?: string; custCode?: string; custName?: string; custTypeId?: number | string | null; custTypeCode?: string | null; custTypeName?: string | null; defaultBillPrefix?: 'I' | 'K' | null; };
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const HISTORY_TAB = 'รายการที่เคยสั่งซื้อ';
const GIVEAWAY_GROUP = 'ของแถม';
const BAG_GIVEAWAY_GROUP = '__BAG_GIVEAWAY__';
const ALL_GOODS_TAB = 'ทั้งหมด';
const OTHER_GOODS_GROUP = 'อื่นๆ';

function isBagGiveawayGood(good?: Partial<EMGood> | null): boolean {
  if (!good) return false;
  return good.GoodGroupName === BAG_GIVEAWAY_GROUP || Number(good.GoodGroupID) === 1000 || Boolean(good.IsBagGiveaway);
}

function goodListKey(good: EMGood) {
  return `${good.GoodID}::${good.GoodGroupName || OTHER_GOODS_GROUP}`;
}

const CREDIT_CHECK_ERROR = 'ตรวจสอบวงเงินเครดิตและอายุหนี้ไม่สำเร็จ กรุณาลองอีกครั้งก่อนบันทึก ข้อมูลที่กรอกยังอยู่';

function mergeGoods(normalGoods: EMGood[], giveawayGoods: EMGood[], bagGiveawayGoods: EMGood[] = []) {
  const merged = new Map<string, EMGood>();
  [
    ...normalGoods,
    ...giveawayGoods.map(g => ({ ...g, GoodGroupName: GIVEAWAY_GROUP })),
    ...bagGiveawayGoods.map(g => ({ ...g, GoodGroupName: BAG_GIVEAWAY_GROUP, GoodGroupID: 1000, IsBagGiveaway: 1 })),
  ].forEach(good => {
    const key = goodListKey(good);
    if (!merged.has(key)) merged.set(key, good);
  });
  return Array.from(merged.values());
}

async function loadSaleGoods(salesUserId?: string, excludeSoId?: string) {
  const [regular, giveaway, posTabsRes, bagGiveaway] = await Promise.allSettled([
    fetchGoods({ forSale: true }),
    fetchGiveawayGoods(salesUserId, excludeSoId),
    fetchPosTabSettings(),
    fetchBagGiveawayGoods(),
  ]);
  const posTabs: PosTabSettingsResponse = posTabsRes.status === 'fulfilled'
    ? posTabsRes.value
    : { ...DEFAULT_POS_TAB_SETTINGS };
  const bagItems = posTabs.bagTabEnabled && bagGiveaway.status === 'fulfilled'
    ? bagGiveaway.value
    : [];
  const unavailable = [regular.status === 'rejected' ? 'สินค้า' : '', giveaway.status === 'rejected' ? 'ของแถม' : ''].filter(Boolean);
  return {
    goods: mergeGoods(
      regular.status === 'fulfilled' ? regular.value : [],
      giveaway.status === 'fulfilled' ? giveaway.value : [],
      bagItems
    ),
    posTabs,
    warning: unavailable.length ? `โหลด${unavailable.join('และ')}ไม่สำเร็จ กรุณาลองใหม่หรือติดต่อผู้ดูแล` : '',
  };
}

// owner 2026-10-09: a colour only, never an amount. Tiered discount: <=standard auto, <=max Manager, >max up to
// daily cost floor Executive (EXEC-SALE+), below floor blocked with strictly neutral copy (never reveal costlist).
const DEFAULT_PRICE_STEP = 100;
function getPriceBand(level?: PriceLevel, priceStep: number = DEFAULT_PRICE_STEP) {
  switch (level) {
    case 'GREEN': return { shortLabel: 'สูงกว่าประกาศ', label: 'สูงกว่าราคาประกาศ', className: 'border-emerald-300 bg-emerald-50 text-emerald-700' };
    case 'EQUAL': return { shortLabel: 'ราคาประกาศ', label: 'เท่าราคาประกาศ', className: 'border-gray-300 bg-white text-gray-700' };
    case 'BELOW_STANDARD': return { shortLabel: 'ลดในเกณฑ์', label: 'ต่ำกว่าราคาประกาศ (ไม่ต้องขออนุมัติ)', className: 'border-sky-300 bg-sky-50 text-sky-800' };
    case 'YELLOW': return { shortLabel: 'รออนุมัติ ผจก.', label: 'ต่ำกว่าราคาประกาศเกินเกณฑ์มาตรฐาน (รออนุมัติ ผจก.)', className: 'border-yellow-300 bg-yellow-50 text-yellow-800' };
    case 'EXEC_APPROVAL': return { shortLabel: 'รออนุมัติผู้บริหาร', label: 'ต่ำกว่าราคาประกาศเกินเพดาน ผจก. (รออนุมัติผู้บริหาร EXEC-SALE+)', className: 'border-orange-300 bg-orange-50 text-orange-800' };
    case 'RED': return { shortLabel: 'ไม่อยู่ในเกณฑ์', label: 'ไม่อยู่ในเกณฑ์ที่บริษัทกำหนด (บันทึกไม่ได้)', className: 'border-red-300 bg-red-50 text-red-700' };
    case 'OFF_STEP': return { shortLabel: 'ผิดขั้นราคา', label: `ปรับราคาได้ทีละ ${priceStep.toLocaleString()} บาท (บันทึกไม่ได้)`, className: 'border-red-300 bg-red-50 text-red-700' };
    case 'NONE': return { shortLabel: 'ไม่มีราคาประกาศ', label: 'ไม่มีราคาประกาศ (ต้องขออนุมัติ)', className: 'border-gray-300 bg-gray-50 text-gray-600' };
    default: return { shortLabel: '', label: '', className: 'border-gray-200 bg-white text-gray-700' };
  }
}

function LoadSeqInput({
  value,
  max,
  onCommit,
}: {
  value?: number;
  max: number;
  onCommit: (targetSeq: number) => void;
}) {
  const [draft, setDraft] = useState(value ? String(value) : '');
  useEffect(() => {
    setDraft(value ? String(value) : '');
  }, [value]);

  const commit = () => {
    const parsed = parseInt(draft, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setDraft(value ? String(value) : '');
      return;
    }
    const clamped = Math.min(Math.max(1, max), parsed);
    setDraft(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };

  return (
    <input
      type="number"
      min={1}
      max={Math.max(1, max)}
      value={draft}
      onChange={e => {
        const next = e.target.value;
        setDraft(next);
        if (max <= 9 && /^[1-9]$/.test(next)) {
          const parsed = parseInt(next, 10);
          if (parsed <= max && parsed !== value) {
            onCommit(parsed);
          }
        }
      }}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          setDraft(value ? String(value) : '');
          (e.target as HTMLInputElement).blur();
        }
      }}
      className="w-9 text-center text-xs font-mono focus:outline-none bg-transparent text-amber-900 font-extrabold"
      aria-label="ลำดับการขึ้นของ"
    />
  );
}

export function CreateSODialog({
  isOpen,
  onClose,
  onCreated,
  editSoId,
  convertFromQuoteId,
}: {
  isOpen: boolean;
  onClose: () => void;
  onCreated?: (info?: { tripId?: number; soIds?: (string | number)[] }) => void;
  editSoId?: string;
  convertFromQuoteId?: number;
}) {
  const [customers, setCustomers] = useState<EMCust[]>([]);
  const [goods, setGoods] = useState<EMGood[]>([]);
  const [goodsWarning, setGoodsWarning] = useState('');
  const [prices, setPrices] = useState<CurrentPrice[]>([]);
  const [effectivePrices, setEffectivePrices] = useState<EffectivePriceRow[]>([]);
  const [atpStock, setAtpStock] = useState<AtpStockRow[]>([]);
  const [priceBooks, setPriceBooks] = useState<PriceBook[]>([]);
  const [truckPlates, setTruckPlates] = useState<string[]>([]);
  const [transports, setTransports] = useState<{TranspID: number; TranspName: string}[]>([]);
  const [controlTickets, setControlTickets] = useState<{ DocuNo: string; DocuDate: string; TruckPlate?: string; Desc1?: string }[]>([]);
  
  const activeTrip = useTripStore(s => s.activeTrip);

  // Per-Bill Customer Search State
  const [billCustSearch, setBillCustSearch] = useState('');
  const [isBillCustOpen, setIsBillCustOpen] = useState(false);
  const [truckPlate, setTruckPlate] = useState('');
  // เลขตั๋วคุมระดับหัวบิล — ใช้เมื่ออ้างอิงตั๋วโดยไม่ได้เบิกรายบรรทัด
  // ถ้าเว้นว่าง wf.usp_WriteControlTicketRemark จะรวบเลขจากรายบรรทัดให้เอง (migration 093)
  const [controlTicketNo, setControlTicketNo] = useState('');
  const [transpId, setTranspId] = useState<number | ''>('');
  const [isTruckOpen, setIsTruckOpen] = useState(false);
  const [deliveryDate, setDeliveryDate] = useState('');
  const [isOwnTruck, setIsOwnTruck] = useState(false);
  const [noTruckRequired, setNoTruckRequired] = useState(false);
  const [pSling, setPSling] = useState(false);
  const [loadInOrder, setLoadInOrder] = useState(false);
  const [tripRemark, setTripRemark] = useState('');
  const [salesUserId, setSalesUserId] = useState<string | number>('');
  const [minCustThreshold, setMinCustThreshold] = useState(2);
  const [tripExistingOrders, setTripExistingOrders] = useState<{ id?: string | number; custId?: string; custCode?: string; custName?: string }[]>([]);
  const [showMultiCustAlertDetail, setShowMultiCustAlertDetail] = useState(false);
  const [rebateBalance, setRebateBalance] = useState<{ customerId: string; amount: number | null; status: 'loading' | 'ready' | 'error'; source?: 'legacy' | 'shipment' } | null>(null);
  const [rebateAvailability,setRebateAvailability]=useState<{customerId:string;status:'loading'|'available'|'none'|'unavailable'}|null>(null);
  
  // Multi-Bill State
  const [bills, setBills] = useState<DraftBill[]>([{ id: 'bill-1', soPrefix: 'I', lines: [], remark: '', splitSpecified: false }]);
  const [activeBillId, setActiveBillId] = useState('bill-1');
  const [useControlTicket, setUseControlTicket] = useState(false);
  const [selectedTicketForDraw, setSelectedTicketForDraw] = useState('');
  const [ticketSearch, setTicketSearch] = useState('');
  const [isTicketOpen, setIsTicketOpen] = useState(false);
  const [ticketDetails, setTicketDetails] = useState<{ ListNo: number; GoodID: string; GoodCode: string; GoodName: string; QtyTon: number; PricePerTon: number; NetPricePerTon: number; BagPerTon: number }[]>([]);
  const [ticketLoading, setTicketLoading] = useState(false);
  const [isCouponPickerOpen, setIsCouponPickerOpen] = useState(false);
  const [isRebateTicketPickerOpen, setIsRebateTicketPickerOpen] = useState(false);
  const [promoCustomPlateOpen, setPromoCustomPlateOpen] = useState(false);
  const [persistedReservationIds, setPersistedReservationIds] = useState<Set<string | number>>(new Set());
  const [isSaveCommitted, setIsSaveCommitted] = useState(false);
  const [editingNative, setEditingNative] = useState(false);
  const [editingHasSnapshot, setEditingHasSnapshot] = useState(false);
  const editingNativeRef = useRef(false);
  const editingHasSnapshotRef = useRef(false);

  const [submitting, setSubmitting] = useState(false);
  const [createRequestId]=useState(()=>crypto.randomUUID());
  const [initializing, setInitializing] = useState(true);
  const [initialError, setInitialError] = useState('');
  const [initialSnapshot, setInitialSnapshot] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [salesUsers, setSalesUsers] = useState<AdminUser[]>([]);
  const currentUser = useAuthStore(s => s.user);
  const can = useCan();
  // The discount-mode choice belongs to the Rebate Pool; for issued native 103s, it is only enabled
  // when the booking carries a Sale-App price snapshot (non-snapshot legacy/WinSpeed 103s never send it).
  const rebatePoolOn = useFeature()('rebate-pool-103');
  const rebateModeEnabled = rebatePoolOn && (!editingNative || editingHasSnapshot);
  const [defaultRebatePricingMode, setDefaultRebatePricingMode] = useState<'POOL' | 'CASH'>('POOL');
  const userRole = currentUser?.role;
  const canSeeRebate = canViewRebateAmounts(currentUser);
  const canGiveawayFertilizer = can('so.giveaway-fertilizer');

  const [posTabs, setPosTabs] = useState<PosTabSettingsResponse>(DEFAULT_POS_TAB_SETTINGS);
  const [activeTab, setActiveTab] = useState('ทั้งหมด');
  const [goodSearch, setGoodSearch] = useState('');
  const [debouncedCustSearch, setDebouncedCustSearch] = useState('');
  
  // Giveaway Quota State (strict zero-negative policy)
  const [myQuota, setMyQuota] = useState<GiveawayQuota[]>([]);
  const [borrowModalOpen, setBorrowModalOpen] = useState(false);
  const [borrowReq, setBorrowReq] = useState<{ goodId?: string; brand: string; itemName: string; requiredQty: number }>({ brand: '', itemName: '', requiredQty: 0 });
  const [giveawayOverdraftModal, setGiveawayOverdraftModal] = useState<{
    isOpen: boolean;
    good: EMGood | null;
    totalPieces: number;
    remaining: number;
    centralNet: number | null;
    tier: 'CENTRAL_STOCK_SHORT' | 'PERSONAL_QUOTA_SHORT' | null;
    message: string;
    pendingAction?:
      | { type: 'add'; good: EMGood }
      | { type: 'update'; tempId: string; patch: Partial<DraftLine> }
      | { type: 'swap-giveaway'; tempId: string; giveawayGood: EMGood };
  }>({ isOpen: false, good: null, totalPieces: 0, remaining: 0, centralNet: null, tier: null, message: '' });

  // Customer Top Goods & Trucks
  const [customerTopGoods, setCustomerTopGoods] = useState<CustomerTopGood[]>([]);
  const [truckPickerOpen, setTruckPickerOpen] = useState(false);
  const [customerTrucks, setCustomerTrucks] = useState<string[]>([]);
  const [loadingTrucks, setLoadingTrucks] = useState(false);
  const [newTruckPlateInput, setNewTruckPlateInput] = useState('');
  const [truckTypes, setTruckTypes] = useState<TruckType[]>([]);
  const [truckTypeId, setTruckTypeId] = useState<string>('');
  const [truckOnScaleInfo, setTruckOnScaleInfo] = useState<TruckOnScaleCheckResult | null>(null);

  useEffect(() => {
    if (!isOpen || noTruckRequired || !truckPlate || truckPlate.trim().length < 3 || isControlTicketPlate(truckPlate)) {
      setTruckOnScaleInfo(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      checkTruckOnScale(truckPlate.trim())
        .then(res => { if (!cancelled) setTruckOnScaleInfo(res); })
        .catch(() => { if (!cancelled) setTruckOnScaleInfo(null); });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [isOpen, truckPlate, noTruckRequired]);
  const selectedTruckType = useMemo(
    () => truckTypes.find(t => String(t.Id) === String(truckTypeId)) || null,
    [truckTypes, truckTypeId]
  );
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 20;

  // Mobile UX State
  const [mobileView, setMobileView] = useState<'products' | 'cart'>('products');
  const [isTruckInfoCollapsed, setIsTruckInfoCollapsed] = useState(false);
  const [expandedLineAlertId, setExpandedLineAlertId] = useState<string | null>(null);
  const [showFooterAlertDetail, setShowFooterAlertDetail] = useState(false);
  const [showDescPreview, setShowDescPreview] = useState(false);
  const [draggedLineIndex, setDraggedLineIndex] = useState<number | null>(null);
  const [dragOverLineIndex, setDragOverLineIndex] = useState<number | null>(null);
  const [dragBlockedTempId, setDragBlockedTempId] = useState<string | null>(null);
  useEffect(() => {
    if (!dragBlockedTempId) return;
    const clearBlock = () => setDragBlockedTempId(null);
    window.addEventListener('mouseup', clearBlock);
    return () => window.removeEventListener('mouseup', clearBlock);
  }, [dragBlockedTempId]);
  const draftSnapshot = JSON.stringify({ bills, truckPlate, truckTypeId, controlTicketNo, transpId, deliveryDate,
    isOwnTruck, noTruckRequired, pSling, loadInOrder, salesUserId });
  useEffect(() => {
    if (!initializing && !initialError && initialSnapshot === null) setInitialSnapshot(draftSnapshot);
  }, [initializing, initialError, initialSnapshot, draftSnapshot]);
  const dirty = initialSnapshot !== null && initialSnapshot !== draftSnapshot && !isSaveCommitted;
  const releaseDraftGuard = useUnsavedChanges(dirty);

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    const targetUserId = salesUserId ? String(salesUserId) : undefined;
    const editId = editSoId && editSoId !== 'undefined' ? editSoId : undefined;
    setGoods([]);
    setGoodsWarning('');
    loadSaleGoods(targetUserId, editId).then(result => {
      if (!disposed) {
        setGoods(result.goods);
        setPosTabs(result.posTabs);
        setGoodsWarning(result.warning);
      }
    });
    // แยกจากรายการสินค้า: สต๊อกเป็นข้อมูลประกอบ ดึงไม่ได้ก็ต้องออกบิลได้
    fetchAtpStock(editId).then(r => setAtpStock(r.data || [])).catch(console.error);
      
    fetchTransports().then(setTransports).catch(console.error);
    fetchTruckTypes().then(types => {
      if (!disposed) setTruckTypes((types || []).filter(t => t.IsActive !== false));
    }).catch(console.error);
      
    const currentYear = new Date().getFullYear() + 543 - 2500 + 2500;
    const quotaUrl = targetUserId ? `/giveaway/my-quota?year=${currentYear}&salesUserId=${targetUserId}` : `/giveaway/my-quota?year=${currentYear}`;
    apiFetch<GiveawayQuota[]>(quotaUrl).then(setMyQuota).catch(console.error);
    
    if (userRole === 'ADMIN') {
      listUsers({ activeOnly: true }).then(u => setSalesUsers((u || []).filter(isActiveUserOption))).catch(console.error);
    }
    return () => { disposed = true; };
  }, [isOpen, userRole, salesUserId, editSoId]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedCustSearch(billCustSearch), 300);
    return () => clearTimeout(timer);
  }, [billCustSearch]);

  useEffect(() => {
    if (isOpen) {
      fetchCustomers(debouncedCustSearch.length >= 2 ? debouncedCustSearch : undefined).then(setCustomers).catch(console.error);
    }
  }, [debouncedCustSearch, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    setInitializing(true);
    setInitialError('');
    setInitialSnapshot(null);
    setEditingNative(false);
    const failed = (e: Error) => { if (!disposed) setInitialError(e.message || 'โหลดเอกสารไม่สำเร็จ'); };
    const complete = () => { if (!disposed) setInitializing(false); };
    if (convertFromQuoteId) {
      fetchQuotation(convertFromQuoteId).then(q => {
          if (disposed) return;
          setSalesUserId(q.SalesUserId || '');
          
          if (q.TruckPlate) setTruckPlate(q.TruckPlate);
          if ((q as any).TruckTypeId || (q as any).truckTypeId) setTruckTypeId(String((q as any).TruckTypeId || (q as any).truckTypeId));
          if (q.TranspId) setTranspId(q.TranspId);
          if (q.IsOwnTruck !== undefined) setIsOwnTruck(!!q.IsOwnTruck);
          if (q.NoTruckRequired !== undefined) setNoTruckRequired(!!q.NoTruckRequired);
          if (q.PSling !== undefined) setPSling(!!q.PSling);
          
          const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
          setDeliveryDate(q.DeliveryDate ? q.DeliveryDate.split('T')[0] : local.toISOString().slice(0, 10));
          
          const hasLoadSequence = (q.lines || []).some(l => l.LoadSequence && Number(l.LoadSequence) > 0);
          setLoadInOrder(hasLoadSequence);
          setTripRemark('');
          const qSplitSpecified = Boolean((q as any).SplitSpecified ?? (q as any).splitSpecified ?? (q.lines || []).some(l => Number(l.ChildQty || 0) > 0));
          
          const qBillType = resolveCustomerBillType(q as any);
          const qSoPrefix: SOPrefix = (qBillType.defaultBillPrefix || ((q as any).SoPrefix === 'K' ? 'K' : 'I')) as SOPrefix;

          setBills([{
            id: 'bill-1',
            soPrefix: qSoPrefix,
            remark: q.Remark || `จากใบเสนอราคา ${q.QuoteNo}`,
            creditDays: (q as any).CreditDays ?? 0,
            custId: (q as any).CustId || (q as any).custId || '',
            custName: (q as any).CustName || (q as any).custName || '',
            custTypeId: (q as any).CustTypeID ?? null,
            custTypeCode: (q as any).CustTypeCode ?? null,
            custTypeName: (q as any).CustTypeName ?? null,
            defaultBillPrefix: qBillType.defaultBillPrefix,
            truckRemark: q.TruckRemark || '',
            billRemark: q.BillRemark || '',
            isControlTicket: false,
            pSling: !!q.PSling,
            splitSpecified: qSplitSpecified,
            lines: normalizeHydratedBillLines(
              (q.lines || []).map((l, i) => {
                const isGw = !!l.IsGiveaway;
                const isFertGw = isGw && isFertilizerGiveaway({
                  isGiveaway: isGw,
                  isFertilizerGiveaway: (l as any).IsFertilizerGiveaway ?? (l as any).isFertilizerGiveaway,
                  goodGroupId: (l as any).GoodGroupID ?? (l as any).goodGroupId,
                  unitName: (l as any).UnitName ?? (l as any).unitName,
                  qtyTon: l.QtyTon,
                });
                return {
                  tempId: `${l.GoodId}-${i}`,
                  lineNo: i + 1,
                  goodId: l.GoodId,
                  goodCode: l.GoodCode,
                  goodName: l.GoodName,
                  qtyTon: l.QtyTon,
                  qtyBag: Math.round(l.QtyTon * 20),
                  pricePerTon: l.PricePerTon,
                  netPricePerTon: l.NetPricePerTon,
                  isGiveaway: isGw,
                  isFertilizerGiveaway: isFertGw || undefined,
                  isControlTicketDrawn: false,
                  masterQty: (isGw && !isFertGw) ? 0 : (l.MasterQty ?? l.QtyTon),
                  childQty: (isGw && !isFertGw) ? 0 : (l.ChildQty ?? 0),
                  loadSequence: l.LoadSequence
                };
              }),
              hasLoadSequence
            )
          }]);
          setActiveBillId('bill-1');
          setIsTruckInfoCollapsed(true);
        }).catch(failed).finally(complete);
    } else if (editSoId && editSoId !== 'undefined') {
      fetchSalesOrder(editSoId).then(so => {
        if (disposed) return;
        const isNativeOrder = !!((so as any).importedDocuNo || (so as any).ImportedDocuNo);
        const hasSnapshot = Boolean((so as any).hasBookingSnapshot ?? (so as any).HasBookingSnapshot);
        editingNativeRef.current = isNativeOrder;
        editingHasSnapshotRef.current = hasSnapshot;
        setEditingNative(isNativeOrder);
        setEditingHasSnapshot(hasSnapshot);
        const soCustId = (so as any).custId || (so as any).custID || (so as any).CustId || (so as any).CustID || '';
        const soCustCode = (so as any).custCode || (so as any).CustCode || '';
        const soCustName = (so as any).custName || (so as any).CustName || '';
        const soCreditDays = (so as any).creditDays ?? (so as any).CreditDays ?? 0;
        setTruckPlate((so as any).truckPlate || (so as any).TruckPlate || '');
        if ((so as any).truckTypeId || (so as any).TruckTypeId) {
          setTruckTypeId(String((so as any).truckTypeId || (so as any).TruckTypeId));
        }
        setControlTicketNo((so as any).controlTicketNo || (so as any).ControlTicketNo || '');
        setTranspId((so as any).transpId || (so as any).TranspId || '');
        setSalesUserId((so as any).salesUserId || (so as any).salesUserID || (so as any).SalesUserId || (so as any).SalesUserID || '');
        setDeliveryDate(so.deliveryDate ? so.deliveryDate.split('T')[0] : '');
        setIsOwnTruck(!!(so as any).isOwnTruck);
        setNoTruckRequired(!!(so as any).noTruckRequired);
        setPSling(!!(so as any).pSling);
        const soLoadInOrder = (so.lines || []).some((l: any) => (l.loadSequence ?? l.LoadSequence) && Number(l.loadSequence ?? l.LoadSequence) > 0);
        setLoadInOrder(soLoadInOrder);
        setTripRemark((so as any).tripRemark || (so as any).TripRemark || activeTrip?.remark || '');
        const soSplitSpecified = Boolean((so as any).splitSpecified ?? (so as any).SplitSpecified);
        const persistedIds = new Set<string | number>();
        (so.lines || []).forEach((l: any) => {
          const resId = l.couponReservationId || l.CouponReservationId;
          if (resId) {
            persistedIds.add(Number(resId));
            persistedIds.add(String(resId));
          }
        });
        setPersistedReservationIds(persistedIds);
        setActiveBillId('bill-1');
        const hydratedPlate = (so as any).truckPlate || (so as any).TruckPlate || '';
        const hydratedIsControlTicket = Boolean(so.isControlTicket || isControlTicketPlate(hydratedPlate) || so.soPrefix === 'AI');
        const hydratedIsPromoZero = Boolean(
          (so as any).isPromoZeroControlTicket ||
          (so as any).IsPromoZeroControlTicket ||
          (so.soPrefix === 'K' &&
            isPromoControlTicketPlate(hydratedPlate) &&
            (so.lines || []).length > 0 &&
            (so.lines || []).every((l: any) => l.isGiveaway || l.IsGiveaway || Number(l.pricePerTon ?? l.PricePerTon ?? 0) === 0))
        );
        setPromoCustomPlateOpen(
          hydratedIsPromoZero &&
          Boolean(hydratedPlate) &&
          !PROMO_CONTROL_TICKET_PRESETS.includes(hydratedPlate as (typeof PROMO_CONTROL_TICKET_PRESETS)[number])
        );
        setBills([{
          id: 'bill-1',
          soPrefix: hydratedIsPromoZero ? 'K' : (so.soPrefix as SOPrefix),
          isControlTicket: hydratedIsControlTicket || hydratedIsPromoZero,
          isPromoZeroControlTicket: hydratedIsPromoZero,
          pSling: !!(so as any).pSling,
          splitSpecified: soSplitSpecified,
          remark: so.remark || '',
          rebateDiscountAmt: hydratedIsPromoZero ? 0 : (canSeeRebate ? so.rebateDiscountAmt || 0 : 0),
          wfRef: (so as any).wfRef || (so as any).WfRef || '',
          creditDays: soCreditDays,
          custId: soCustId,
          custCode: soCustCode,
          custName: soCustName,
          lines: normalizeHydratedBillLines(
            (so.lines || []).map((l: any, i: number) => {
              const isGiveaway = !!(l.isGiveaway || l.IsGiveaway);
              const rawGroupId = l.goodGroupId ?? l.GoodGroupID ?? null;
              const rawUnitName = l.unitName ?? l.UnitName ?? null;
              const rawGiveawayUnit = l.giveawayUnit ?? null;
              const isFertGw = isGiveaway && isFertilizerGiveaway({
                isGiveaway,
                isFertilizerGiveaway: l.isFertilizerGiveaway,
                goodGroupId: rawGroupId,
                unitName: rawUnitName,
                giveawayUnit: rawGiveawayUnit,
                qtyTon: l.qtyTon ?? l.QtyTon,
                qtyBag: l.qtyBag ?? l.QtyBag,
              });
              const resolvedQty = isGiveaway && !isFertGw
                ? (Number(l.qtyTon || l.QtyTon) || Number(l.qtyBag || l.QtyBag) || 0)
                : (Number(l.qtyTon || l.QtyTon) || 0);
              const rawMaster = l.masterQty ?? l.MasterQty;
              const rawChild = l.childQty ?? l.ChildQty;
              return {
                ...l,
                tempId: `${l.goodId || l.GoodId}-${i}`,
                goodId: String(l.goodId || l.GoodId),
                goodName: l.goodName || l.GoodName,
                goodCode: l.goodCode || l.GoodCode || '',
                // ของแถมชิ้นเก็บใน QtyBag (QtyTon = 0) · ของแถมปุ๋ยเก็บทศนิยมใน QtyTon
                qtyTon: resolvedQty,
                qtyBag: Number(l.qtyBag || l.QtyBag) || 0,
                pricePerTon: hydratedIsPromoZero && !isGiveaway
                  ? 0
                  : (isNativeOrder && hasSnapshot && (l.snapshotSellingPrice ?? l.SnapshotSellingPrice) != null
                      ? Number(l.snapshotSellingPrice ?? l.SnapshotSellingPrice)
                      : (Number(l.pricePerTon || l.PricePerTon) || 0)),
                netPricePerTon: hydratedIsPromoZero && !isGiveaway ? 0 : (Number(l.netPricePerTon || l.NetPricePerTon) || 0),
                masterQty: (isGiveaway && !isFertGw) ? 0 : (rawMaster != null ? Number(rawMaster) : resolvedQty),
                childQty: (isGiveaway && !isFertGw) ? 0 : (rawChild != null ? Number(rawChild) : 0),
                loadSequence: l.loadSequence ?? l.LoadSequence,
                rebatePricingMode:
                  hydratedIsPromoZero || isGiveaway || (l.isRebateTicket || l.IsRebateTicket) || (l.isCouponDrawn || l.IsCouponDrawn) || (l.isControlTicketDrawn || l.IsControlTicketDrawn)
                    ? null
                    : (isNativeOrder && !hasSnapshot)
                      ? null
                      : ['POOL', 'CASH'].includes(l.rebatePricingMode || l.RebatePricingMode)
                        ? (l.rebatePricingMode || l.RebatePricingMode)
                        : (rebatePoolOn ? defaultRebatePricingMode : null),
                lineNo: i + 1,
                isGiveaway,
                isFertilizerGiveaway: isFertGw || undefined,
                goodGroupId: rawGroupId != null ? Number(rawGroupId) : null,
                unitName: rawUnitName,
                giveawayUnit: rawGiveawayUnit,
                isControlTicketDrawn: !!(l.isControlTicketDrawn || l.IsControlTicketDrawn),
                isCouponDrawn: !!(l.isCouponDrawn || l.IsCouponDrawn),
                isRebateTicket: !!(l.isRebateTicket || l.IsRebateTicket),
                refCouponDocuNo: l.refCouponDocuNo || l.RefCouponDocuNo,
                refCouponSourceDocuNo: l.refCouponSourceDocuNo ?? l.RefCouponSourceDocuNo ?? null,
                couponReservationId: l.couponReservationId || l.CouponReservationId
              };
            }),
            soLoadInOrder
          )
        }]);
      }).catch(failed).finally(complete);
    } else {
      editingNativeRef.current = false;
      editingHasSnapshotRef.current = false;
      setEditingNative(false);
      setEditingHasSnapshot(false);
      setPersistedReservationIds(new Set());
      setBills([{ id: 'bill-1', soPrefix: 'I', lines: [], remark: '', creditDays: 0, isControlTicket: false, pSling: false, splitSpecified: false }]);
      setActiveBillId('bill-1');
      setTruckPlate(''); setTruckTypeId(activeTrip?.truckTypeId || ''); setTranspId(''); setSalesUserId('');
      setIsOwnTruck(false); 
      setNoTruckRequired(activeTrip?.isControlTicket ? true : false); 
      setPSling(false);
      setLoadInOrder(activeTrip?.loadInOrder ? true : false);
      setTripRemark(activeTrip?.remark || '');
      setUseControlTicket(!!activeTrip?.isControlTicket); setSelectedTicketForDraw('');
      setActiveTab(ALL_GOODS_TAB); setGoodSearch(''); setCurrentPage(1);
      
      const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
      
      if (activeTrip) {
        const cleanActivePlate = ['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ'].includes(activeTrip.truckPlate || '') ? '' : (activeTrip.truckPlate || '');
        setTruckPlate(cleanActivePlate);
        setDeliveryDate(local.toISOString().slice(0, 10));
      } else {
        setDeliveryDate(local.toISOString().slice(0, 10));
        setTruckPlates([]);
      }
      
      setError('');
      setIsTruckInfoCollapsed(!!activeTrip); setMobileView('products');
      complete();
    }
    return () => { disposed = true; };
    // Trip refreshes are reference data, NOT permission to replace an open editor.
    // Seed once when opening/changing the document; server validation still runs on save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editSoId, convertFromQuoteId]);

  const [priceRevision, setPriceRevision] = useState(0);

  const activePriceBookId = useMemo(() => {
    const activeBooks = priceBooks.filter(b => b.Status === 'ACTIVE');
    if (activeBooks.length === 0) return null;
    const targetDate = (deliveryDate || bangkokDate(0)).slice(0, 10);
    const matching = activeBooks.find(b => {
      const from = (b.EffectiveFrom || `${b.EffectiveMonth}-01`).slice(0, 10);
      const to = (b.EffectiveTo || from).slice(0, 10);
      return from <= targetDate && to >= targetDate;
    });
    return (matching || activeBooks.find(b => b.IsCurrentActive) || activeBooks[0]).Id;
  }, [priceBooks, deliveryDate]);

  useEffect(() => {
    if (!isOpen) return;
    const sock = socketService.connect();
    const handlePriceBookUpdate = () => {
      fetchPriceBooks().then(setPriceBooks).catch(console.error);
      setPriceRevision(r => r + 1);
    };
    sock.on('pricebook_updated', handlePriceBookUpdate);
    return () => {
      sock.off('pricebook_updated', handlePriceBookUpdate);
    };
  }, [isOpen]);

  // Load PriceBooks, policy settings, and existing trip customers (for multi-customer detection) once on open
  useEffect(() => {
    if (!isOpen) return;
    setTripExistingOrders([]);
    setShowMultiCustAlertDetail(false);
    fetchPriceBooks().then(setPriceBooks).catch(console.error);
    apiFetch<{ raw?: Record<string, any>; settings?: Record<string, any> }>('/master/system-settings')
      .then(res => {
        const rawMin = res?.raw?.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS ?? res?.settings?.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS;
        const parsedMin = parseInt(String(rawMin ?? '2'), 10);
        if (Number.isInteger(parsedMin) && parsedMin >= 2) setMinCustThreshold(parsedMin);
        const rawRebateMode = String(res?.raw?.REBATE_DEFAULT_PRICING_MODE ?? res?.settings?.REBATE_DEFAULT_PRICING_MODE ?? 'POOL').toUpperCase();
        const resolvedMode: 'POOL' | 'CASH' = rawRebateMode === 'CASH' ? 'CASH' : 'POOL';
        setDefaultRebatePricingMode(resolvedMode);
        if (rebatePoolOn && !(editingNativeRef.current && !editingHasSnapshotRef.current)) {
          setBills(prev => prev.map(b => ({
            ...b,
            lines: b.isPromoZeroControlTicket
              ? b.lines
              : b.lines.map(l =>
                  !l.rebatePricingMode && !l.isGiveaway && !l.isRebateTicket && !l.isCouponDrawn && !l.isControlTicketDrawn
                    ? { ...l, rebatePricingMode: resolvedMode }
                    : l
                ),
          })));
        }
      })
      .catch(() => {});
    const tripIdForLoad = (activeTrip as any)?.tripId;
    if (tripIdForLoad && Number(tripIdForLoad) > 0) {
      fetchTrip(Number(tripIdForLoad))
        .then(res => {
          setTripExistingOrders(
            (res.orders || [])
              .filter((o: any) => !editSoId || String(o.id) !== String(editSoId))
              .map((o: any) => ({
                id: o.id,
                custId: o.custId != null ? String(o.custId) : undefined,
                custCode: o.custCode || undefined,
                custName: o.custName || undefined,
              }))
          );
          if (res.transRegistration && !editSoId) {
            const srvPlate = ['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ'].includes(res.transRegistration) ? '' : res.transRegistration;
            if (srvPlate) setTruckPlate(prev => prev || srvPlate);
          }
          if ((res as any).truckTypeId && !editSoId) {
            setTruckTypeId(prev => prev || String((res as any).truckTypeId));
          }
          const loadedTripRemark = (res as any).tripRemark || (res as any).remark || '';
          if (loadedTripRemark) {
            setTripRemark(loadedTripRemark);
          }
        })
        .catch(() => setTripExistingOrders([]));
    }
  }, [isOpen, activeTrip, editSoId]);

  const activeBill = bills.find(b => b.id === activeBillId) || bills[0];
  const currentBillCustId = activeBill?.custId || '';
  const [attributionPreview, setAttributionPreview] = useState<{ custId: string; data: SalesAttributionPreview } | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!currentBillCustId) {
      setAttributionPreview(null);
      return;
    }
    getSalesAttributionPreview(currentBillCustId, salesUserId || null)
      .then(data => {
        if (!cancelled) setAttributionPreview({ custId: String(currentBillCustId), data });
      })
      .catch(() => {
        if (!cancelled) setAttributionPreview(null);
      });
    return () => { cancelled = true; };
  }, [currentBillCustId, salesUserId]);

  useEffect(() => {
    if (!currentBillCustId || customers.length === 0) return;
    const matched = customers.find(c => String(c.CustID) === String(currentBillCustId));
    if (!matched) return;
    const resolved = resolveCustomerBillType(matched);
    setBills(prev => prev.map(b => {
      if (String(b.custId || '') !== String(currentBillCustId)) return b;
      const shouldAutoPrefix = Boolean(!editSoId && !editingNative && !b.isControlTicket && !b.isPromoZeroControlTicket && resolved.locked && resolved.defaultBillPrefix);
      const nextPrefix: SOPrefix = shouldAutoPrefix ? (resolved.defaultBillPrefix as SOPrefix) : b.soPrefix;
      const metadataSame =
        b.custTypeId === (matched.CustTypeID ?? null) &&
        b.custTypeCode === (matched.CustTypeCode ?? null) &&
        b.custTypeName === (matched.CustTypeName ?? null) &&
        b.defaultBillPrefix === resolved.defaultBillPrefix &&
        b.soPrefix === nextPrefix;
      if (metadataSame) return b;
      return {
        ...b,
        custTypeId: matched.CustTypeID ?? null,
        custTypeCode: matched.CustTypeCode ?? null,
        custTypeName: matched.CustTypeName ?? null,
        defaultBillPrefix: resolved.defaultBillPrefix,
        soPrefix: nextPrefix,
      };
    }));
  }, [currentBillCustId, customers, editSoId, editingNative]);

  useEffect(() => {
    let cancelled = false;
    if (currentBillCustId) {
      fetchCustomerTopGoods(currentBillCustId)
        .then(res => {
          if (cancelled) return;
          const list = Array.isArray(res) ? res : [];
          setCustomerTopGoods(list);
          setActiveTab(list.length > 0 ? HISTORY_TAB : ALL_GOODS_TAB);
        })
        .catch(() => {
          if (cancelled) return;
          setCustomerTopGoods([]);
          setActiveTab(ALL_GOODS_TAB);
        });
    } else {
      setCustomerTopGoods([]);
      setActiveTab(ALL_GOODS_TAB);
    }
    return () => { cancelled = true; };
  }, [currentBillCustId]);

  // price colour & neutral threshold indicator per line from the server (debounced while typing)
  const [priceLevels, setPriceLevels] = useState<Record<string, PriceLevel>>({});
  const [priceStep, setPriceStep] = useState<number>(DEFAULT_PRICE_STEP);
  const [belowThresholdMap, setBelowThresholdMap] = useState<Record<string, boolean>>({});
  const [missingCostMap, setMissingCostMap] = useState<Record<string, boolean>>({});
  const [billBelowThreshold, setBillBelowThreshold] = useState(false);
  const [priceCheckError, setPriceCheckError] = useState(false);
  const [priceCheckRetry, setPriceCheckRetry] = useState(0);
  const activeRebateAmt = canSeeRebate ? (Number(activeBill?.rebateDiscountAmt) || 0) : 0;
  const levelKey = JSON.stringify([
    activeRebateAmt,
    Boolean(activeBill?.isPromoZeroControlTicket),
    activeBill?.soPrefix || '',
    truckPlate || '',
    (activeBill?.lines || []).map(l => [l.tempId, l.goodId, l.pricePerTon, l.qtyTon, !!l.isGiveaway, !!l.isCouponDrawn, !!l.isControlTicketDrawn, !!l.isRebateTicket]),
  ]);
  useEffect(() => {
    const lines = activeBill?.lines || [];
    if (!currentBillCustId || lines.length === 0) {
      setPriceLevels({});
      setBelowThresholdMap({});
      setMissingCostMap({});
      setBillBelowThreshold(false);
      setPriceCheckError(false);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      fetchPriceIndicator({
        custId: currentBillCustId,
        deliveryDate: deliveryDate || undefined,
        rebateDiscountAmt: activeRebateAmt,
        isPromoZeroControlTicket: Boolean(activeBill?.isPromoZeroControlTicket),
        soPrefix: activeBill?.soPrefix,
        truckPlate: truckPlate || undefined,
        lines: lines.map(l => ({
          key: l.tempId,
          goodId: String(l.goodId),
          goodCode: (l as any).goodCode,
          pricePerTon: Number(l.pricePerTon) || 0,
          qtyTon: Number(l.qtyTon) || 0,
          isGiveaway: !!l.isGiveaway,
          isCouponDrawn: !!l.isCouponDrawn,
          isControlTicketDrawn: !!l.isControlTicketDrawn,
          isRebateTicket: !!l.isRebateTicket,
        })),
      })
        .then(r => {
          if (cancelled) return;
          setPriceCheckError(false);
          setPriceLevels(Object.fromEntries(r.lines.map(x => [x.key, x.level])));
          if (Number.isInteger(r.priceStep) && (r.priceStep as number) > 0) setPriceStep(r.priceStep as number);
          setBelowThresholdMap(Object.fromEntries(r.lines.map(x => [x.key, Boolean(x.belowThreshold)])));
          setMissingCostMap(Object.fromEntries(r.lines.map(x => [x.key, Boolean(x.missingCost)])));
          setBillBelowThreshold(Boolean(r.belowThreshold));
        })
        .catch(() => {
          if (cancelled) return;
          setPriceCheckError(true);
          setPriceLevels({});
          setBelowThresholdMap({});
          setMissingCostMap({});
          setBillBelowThreshold(false);
        });
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelKey, currentBillCustId, deliveryDate, priceCheckRetry]);

  // Credit Limit & AR Aging Status across all bills in trip
  const [creditSnapshot, setCreditSnapshot] = useState<{ signature: string; values: Record<string, CustomerCreditStatus>; failed: string[] }>({ signature: '', values: {}, failed: [] });
  const [creditLoading, setCreditLoading] = useState(false);
  const [creditRetry, setCreditRetry] = useState(0);

  const custAmountEntries = (() => {
    const totals = new Map<string, number>();
    for (const b of bills) {
      const cid = String(b.custId || '').trim();
      if (!cid) continue;
      const amt = (b.lines || []).reduce(
        (sum, l) => sum + (l.isGiveaway ? 0 : (Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0)),
        0
      );
      totals.set(cid, (totals.get(cid) || 0) + amt);
    }
    return Array.from(totals.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  })();
  const custCreditSignature = custAmountEntries.map(([cid, amt]) => `${cid}:${amt}`).join('|');
  // A status calculated for an earlier amount is not valid for the edited bill.
  const custCreditMap = creditSnapshot.signature === custCreditSignature ? creditSnapshot.values : {};
  const creditStatus = currentBillCustId ? (custCreditMap[String(currentBillCustId).trim()] ?? null) : null;
  const activeCreditFailed = creditSnapshot.signature === custCreditSignature &&
    !!currentBillCustId && creditSnapshot.failed.includes(String(currentBillCustId).trim());

  useEffect(() => {
    if (!custCreditSignature) {
      setCreditSnapshot({ signature: '', values: {}, failed: [] });
      setCreditLoading(false);
      return;
    }
    let cancelled = false;
    setCreditLoading(true);
    Promise.all(
      custAmountEntries.map(async ([cid, amt]) => {
        try {
          const st = await fetchCustomerCreditStatus(cid, amt);
          return [cid, st] as const;
        } catch (err) {
          console.error('[CreateSODialog/credit-status:error]', err);
          return [cid, null] as const;
        }
      })
    )
      .then(results => {
        if (cancelled) return;
        const next: Record<string, CustomerCreditStatus> = {};
        const failed: string[] = [];
        for (const item of results) {
          if (item[1]) next[item[0]] = item[1];
          else failed.push(item[0]);
        }
        setCreditSnapshot({ signature: custCreditSignature, values: next, failed });
        if (failed.length === 0) setError(previous => previous === CREDIT_CHECK_ERROR ? '' : previous);
      })
      .finally(() => {
        if (!cancelled) setCreditLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custCreditSignature, creditRetry]);

  useEffect(() => {
    fetchPrices({ custId: currentBillCustId, asOf: deliveryDate || undefined }).then(setPrices).catch(console.error);
    // Effective prices from PriceBook — overlays legacy prices when available
    if (activePriceBookId) {
      fetchEffectivePrices(activePriceBookId, currentBillCustId || undefined)
        .then(setEffectivePrices).catch(() => setEffectivePrices([]));
    } else {
      setEffectivePrices([]);
    }
    if (currentBillCustId) {
      fetchTruckPlates(currentBillCustId).then(setTruckPlates).catch(console.error);
      fetchControlTickets(currentBillCustId).then(setControlTickets).catch(console.error);
    } else {
      setTruckPlates([]); setControlTickets([]);
    }
  }, [currentBillCustId, deliveryDate, activePriceBookId, priceRevision]);

  useEffect(() => {
    if (!currentBillCustId || !canSeeRebate) { setRebateBalance(null); return; }
    let cancelled = false;
    const customerId = currentBillCustId;
    setRebateBalance({ customerId, amount: null, status: 'loading' });
    getRebateBalance(customerId).then(result => {
      if (cancelled) return;
      const amount = result.availableRebate;
      setRebateBalance(Number.isFinite(amount) && amount >= 0
        ? { customerId, amount, status: 'ready', source: result.source }
        : { customerId, amount: null, status: 'error' });
    }).catch(() => {
      if (!cancelled) setRebateBalance({ customerId, amount: null, status: 'error' });
    });
    return () => { cancelled = true; };
  }, [currentBillCustId, canSeeRebate]);

  useEffect(()=>{
    // With the Rebate Pool switched off the server answers 503 here, which showed sales a
    // "cannot check Rebate" notice on every bill. Ask only when the Pool is on.
    if(!rebatePoolOn||!currentBillCustId||canSeeRebate){setRebateAvailability(null);return;}
    let cancelled=false;const customerId=currentBillCustId;
    setRebateAvailability({customerId,status:'loading'});
    getRebateAvailability(customerId).then(result=>{
      if(!cancelled)setRebateAvailability({customerId,status:typeof result.hasAvailableRebate==='boolean'
        ?(result.hasAvailableRebate?'available':'none'):'unavailable'});
    }).catch(()=>{if(!cancelled)setRebateAvailability({customerId,status:'unavailable'});});
    return ()=>{cancelled=true;};
  },[currentBillCustId,canSeeRebate,rebatePoolOn]);

  const priceObj = useCallback((goodId: string) => prices.find(p => p.GoodID === goodId), [prices]);
  const effectivePriceObj = useCallback((goodId: string) => effectivePrices.find(p => p.GoodId === goodId), [effectivePrices]);
  const getNetPrice = useCallback((goodId: string, _qtyTon: number) => {
    return priceObj(goodId)?.GoodPriceNet ?? 0;
  }, [priceObj]);
  /** Best available price: PriceBook effective → WINSpeed legacy fallback */
  const getBestPrice = useCallback((goodId: string) => {
    const ep = effectivePriceObj(goodId);
    if (ep?.EffectivePrice != null && ep.Sellable) return { price: ep.EffectivePrice, source: ep.SpecialPrice != null ? 'special' as const : 'pricebook' as const, lineStatus: ep.LineStatus };
    const legacy = priceObj(goodId);
    if (legacy?.GoodPriceNet) return { price: legacy.GoodPriceNet, source: 'legacy' as const, lineStatus: 'ACTIVE' as const };
    return { price: 0, source: 'none' as const, lineStatus: 'ACTIVE' as const };
  }, [effectivePriceObj, priceObj]);
  /** Check if a good is suspended in the active PriceBook */
  const isSuspended = useCallback((goodId: string) => {
    const ep = effectivePriceObj(goodId);
    return ep?.LineStatus === 'SUSPENDED' || (ep != null && !ep.Sellable);
  }, [effectivePriceObj]);

  // Fetch ticket details when a ticket is selected for drawing
  useEffect(() => {
    if (!selectedTicketForDraw) { setTicketDetails([]); return; }
    setTicketLoading(true);
    fetchControlTicketDetails(selectedTicketForDraw)
      .then(setTicketDetails)
      .catch(e => { console.error(e); setTicketDetails([]); })
      .finally(() => setTicketLoading(false));
  }, [selectedTicketForDraw]);

  const topGoodIds = new Set(customerTopGoods.map(tg => String(tg.GoodID)));
  const topGoodRank = new Map(customerTopGoods.map((tg, idx) => [String(tg.GoodID), { rank: idx, item: tg }]));

  const giveawayGoods = useMemo(
    () => goods.filter(g => g.GoodGroupName === GIVEAWAY_GROUP),
    [goods]
  );
  const bagGiveawayGoods = useMemo(
    () => goods.filter(g => g.GoodGroupName === BAG_GIVEAWAY_GROUP),
    [goods]
  );

  const isFertilizerGiveawayLine = useCallback((line: Partial<DraftLine> | null | undefined, goodOverride?: EMGood | null): boolean => {
    if (!line?.isGiveaway) return false;
    const g = goodOverride ?? goods.find(x => String(x.GoodID) === String(line.goodId));
    const isBagGw = Boolean(
      line.isBagGiveaway ||
      Number(line.goodGroupId) === 1000 ||
      Number(g?.GoodGroupID) === 1000 ||
      bagGiveawayGoods.some(bg => String(bg.GoodID) === String(line.goodId)),
    );
    if (isBagGw) return false;
    const inPromoCatalog = giveawayGoods.some(gw => String(gw.GoodID) === String(line.goodId));
    if (inPromoCatalog || Number(line.goodGroupId) === 1005 || Number(g?.GoodGroupID) === 1005) return false;
    if (line.isFertilizerGiveaway === true) return true;
    const grp = Number(line.goodGroupId ?? g?.GoodGroupID ?? 0);
    if (grp === 1003 || grp === 1004) return true;
    return isFertilizerGiveaway(line) || !inPromoCatalog;
  }, [goods, giveawayGoods, bagGiveawayGoods]);

  const categories: string[] = [
    HISTORY_TAB,
    ALL_GOODS_TAB,
    ...Array.from(new Set(goods.map(g => g.GoodGroupName).filter((c): c is string => Boolean(c))))
      .filter(c => c !== GIVEAWAY_GROUP && c !== BAG_GIVEAWAY_GROUP && c !== 'อื่นๆ' && c !== OTHER_GOODS_GROUP)
      .sort(),
    GIVEAWAY_GROUP,
    ...(posTabs.bagTabEnabled ? [BAG_GIVEAWAY_GROUP] : []),
  ];

  const getTabLabel = (cat: string) => {
    if (cat === GIVEAWAY_GROUP) return posTabs.giveawayTabLabel || 'ของแถม';
    if (cat === BAG_GIVEAWAY_GROUP) return posTabs.bagTabLabel || 'กระสอบ (แถม)';
    return cat;
  };
  const filteredGoods = goods.filter(g => {
    if (activeTab === HISTORY_TAB) {
      if (!topGoodIds.has(String(g.GoodID))) return false;
    } else if (activeTab !== ALL_GOODS_TAB && (g.GoodGroupName || OTHER_GOODS_GROUP) !== activeTab) {
      return false;
    }
    if (goodSearch) {
      const q = goodSearch.toLowerCase();
      return g.GoodName.toLowerCase().includes(q) || g.GoodCode.toLowerCase().includes(q);
    }
    return true;
  }).sort((a, b) => {
    if (activeTab === HISTORY_TAB) {
      const rankA = topGoodRank.has(String(a.GoodID)) ? topGoodRank.get(String(a.GoodID))!.rank : 9999;
      const rankB = topGoodRank.has(String(b.GoodID)) ? topGoodRank.get(String(b.GoodID))!.rank : 9999;
      return rankA - rankB;
    }
    return Number(getBestPrice(b.GoodID).price > 0) - Number(getBestPrice(a.GoodID).price > 0);
  });
  const totalPages = Math.ceil(filteredGoods.length / itemsPerPage) || 1;
  const paginatedGoods = filteredGoods.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  useEffect(() => { setCurrentPage(1); }, [activeTab, goodSearch]);

  function doAddGoodDirect(good: EMGood) {
    if (!activeBill) return;
    const isBagGiveaway = isBagGiveawayGood(good);
    const isGiveaway = good.GoodGroupName === GIVEAWAY_GROUP || isBagGiveaway;
    const best = getBestPrice(good.GoodID);
    const net = best.price || getNetPrice(good.GoodID, 1);
    const defaultPrice = isGiveaway ? 0 : net;

    setBills(prevBills => prevBills.map(b => {
      if (b.id !== activeBillId) return b;
      const isPromoZero = Boolean(b.isPromoZeroControlTicket);
      const effectiveDefaultPrice = isPromoZero ? 0 : defaultPrice;
      const existing = b.lines.find(l => 
        l.goodId === good.GoodID && 
        l.isGiveaway === isGiveaway && 
        !l.isControlTicketDrawn
      );
      if (existing) {
        const newQty = existing.qtyTon + 1;
        const newNet = isPromoZero ? 0 : getNetPrice(good.GoodID, newQty);
        return {
          ...b,
          lines: b.lines.map(l => {
            if (l.tempId !== existing.tempId) return l;
            if (isGiveaway) {
              return { ...l, qtyTon: newQty, qtyBag: newQty, netPricePerTon: 0, pricePerTon: 0, masterQty: 0, childQty: 0 };
            }
            const nextSplit = !b.splitSpecified || Number(l.childQty || 0) === 0
              ? { masterQty: round3(newQty), childQty: 0 }
              : {};
            return {
              ...l,
              qtyTon: newQty,
              qtyBag: newQty * good.BagPerTon,
              pricePerTon: isPromoZero ? 0 : l.pricePerTon,
              netPricePerTon: newNet,
              ...nextSplit,
            };
          })
        };
      }
      const newLine: DraftLine = {
        tempId: `${good.GoodID}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        lineNo: b.lines.length + 1,
        goodId: good.GoodID,
        goodCode: good.GoodCode,
        goodName: good.GoodName,
        qtyTon: 1,
        qtyBag: isGiveaway ? 1 : (good.BagPerTon || 0),
        pricePerTon: effectiveDefaultPrice,
        netPricePerTon: effectiveDefaultPrice,
        isGiveaway,
        isBagGiveaway,
        goodGroupId: isBagGiveaway ? 1000 : (good.GoodGroupID ?? null),
        unitName: good.UnitName || (isBagGiveaway ? 'ใบ' : undefined),
        giveawayApprovalStatus: isBagGiveaway ? null : undefined,
        isControlTicketDrawn: false,
        refControlTicketNo: undefined,
        masterQty: isGiveaway ? 0 : 1,
        childQty: 0,
        rebatePricingMode: rebateModeEnabled && !isGiveaway && !isPromoZero ? defaultRebatePricingMode : null
      };
      return { ...b, lines: syncBillLineOrder([...b.lines, newLine], loadInOrder) };
    }));
  }

  function handleToggleLoadInOrder(checked: boolean) {
    setLoadInOrder(checked);
    setBills(prev => prev.map(b => ({
      ...b,
      lines: syncBillLineOrder(b.lines, checked),
    })));
  }

  function handleMoveBillLine(fromIndex: number, toIndex: number) {
    setBills(prev => prev.map(b => {
      if (b.id !== activeBillId) return b;
      return {
        ...b,
        lines: moveBillLine(b.lines, fromIndex, toIndex, loadInOrder),
      };
    }));
  }

  function handleMoveSaleLineToSequence(tempId: string, targetSeq: number) {
    setBills(prev => prev.map(b => {
      if (b.id !== activeBillId) return b;
      return {
        ...b,
        lines: moveSaleLineToLoadSequence(b.lines, tempId, targetSeq, loadInOrder),
      };
    }));
  }

  function addGoodToActiveBill(good: EMGood) {
    if (!activeBill) return;
    // Block SUSPENDED items from being added
    if (isSuspended(good.GoodID)) {
      setError(`สินค้า ${good.GoodName} อยู่ในสถานะ "งดขาย" ไม่สามารถเพิ่มได้`);
      return;
    }
    
    // Auto-collapse truck info on mobile when starting to add products
    if (window.innerWidth < 1024) setIsTruckInfoCollapsed(true);
    
    const isBagGiveaway = isBagGiveawayGood(good);
    const isRegionalGiveaway = good.GoodGroupName === GIVEAWAY_GROUP;

    // Giveaway Quota Check (only for regional giveaway items, NEVER for bag giveaway items)
    if (isRegionalGiveaway && !isBagGiveaway) {
      // R11 U-7/U-8: เซิร์ฟเวอร์ตรวจโควต้าทุกบทบาทตอนบันทึก หน้าจอจึงตรวจแบบเดียวกันก่อน
      const totalAdded = bills.reduce((sum, currB) =>
        sum + currB.lines.filter(l => l.goodId === good.GoodID && l.isGiveaway).reduce((s, l) => s + l.qtyTon, 0)
      , 0);
      if (!giveawayQuotaAllows(good.GoodID, totalAdded + 1, { type: 'add', good })) return; // Prevent adding if deficit needs decision
    }

    doAddGoodDirect(good);
  }

  function addTicketItemToActiveBill(td: { ListNo: number; GoodID: string; GoodCode: string; GoodName: string; QtyTon: number; PricePerTon: number; NetPricePerTon?: number; BagPerTon: number }) {
    if (!activeBill) return;
    
    setBills(prevBills => prevBills.map(b => {
      if (b.id !== activeBillId) return b;
      
      const ticketRef = selectedTicketForDraw;
      const existing = b.lines.find(l => l.goodId === td.GoodID && l.isControlTicketDrawn && l.refControlTicketNo === ticketRef);
      
      if (existing) {
        const newQty = existing.qtyTon + 1;
        if (existing.maxQtyTon !== undefined && newQty > existing.maxQtyTon) return b;
        return {
          ...b,
          lines: b.lines.map(l => {
            if (l.tempId !== existing.tempId) return l;
            const nextSplit = !b.splitSpecified || Number(l.childQty || 0) === 0
              ? { masterQty: round3(newQty), childQty: 0 }
              : {};
            return { ...l, qtyTon: newQty, qtyBag: newQty * td.BagPerTon, ...nextSplit };
          })
        };
      }
      
      const newLine: DraftLine = {
        tempId: `${td.GoodID}-${Date.now()}`,
        lineNo: b.lines.length + 1,
        goodId: td.GoodID,
        goodCode: td.GoodCode,
        goodName: td.GoodName,
        qtyTon: 1,
        qtyBag: td.BagPerTon || 20,
        pricePerTon: td.PricePerTon || 0,
        netPricePerTon: td.PricePerTon || 0, // Ticket price is fixed
        isGiveaway: false,
        isControlTicketDrawn: true,
        refControlTicketNo: ticketRef,
        maxQtyTon: td.QtyTon,
        masterQty: 1,
        childQty: 0
      };
      return { ...b, lines: syncBillLineOrder([...b.lines, newLine], loadInOrder) };
    }));
  }

  // ตรวจโควต้าของแถม 2 ชั้นแบบเข้มงวด (ห้ามติดลบทุกกรณี):
  // ชั้น 1: สต็อคกลางคงเหลือสุทธิไม่พอ -> ห้ามเบิกและห้ามขอยืม
  // ชั้น 2: โควต้าส่วนตัวสุทธิไม่พอ -> ห้ามเบิก ให้ขอยืมโควต้าเท่านั้น
  function giveawayQuotaAllows(
    goodId: string,
    totalPieces: number,
    pendingAction?:
      | { type: 'add'; good: EMGood }
      | { type: 'update'; tempId: string; patch: Partial<DraftLine> }
      | { type: 'swap-giveaway'; tempId: string; giveawayGood: EMGood }
  ): boolean {
    const good = giveawayGoods.find(g => g.GoodID === goodId) || goods.find(g => g.GoodID === goodId);
    const personalNet = resolveGiveawayPersonalNet(good);
    const centralNet = resolveGiveawayCentralNet(good);
    const check: GiveawayAvailabilityCheck = evaluateGiveawayAvailability({
      requestedQty: totalPieces,
      personalNetAvailable: personalNet,
      centralNetStock: centralNet,
    });
    if (check.allowed) return true;
    setGiveawayOverdraftModal({
      isOpen: true,
      good: good || null,
      totalPieces,
      remaining: personalNet,
      centralNet,
      tier: check.tier,
      message: check.message,
      pendingAction,
    });
    // Live double-check central stock via /quota-loans/lenders when modal opens
    if (good?.GoodID) {
      const currentYear = new Date().getFullYear() + 543;
      fetchGiveawayQuotaLoanLenders({
        goodId: String(good.GoodID),
        periodYear: currentYear,
        excludeUserId: salesUserId ? Number(salesUserId) : currentUser?.id,
      })
        .then(res => {
          const liveCentral = res?.centralStock?.centralNetAvailable;
          if (typeof liveCentral === 'number' && Number.isFinite(liveCentral)) {
            const recheck = evaluateGiveawayAvailability({
              requestedQty: totalPieces,
              personalNetAvailable: personalNet,
              centralNetStock: liveCentral,
            });
            setGiveawayOverdraftModal(prev =>
              prev.isOpen && prev.good?.GoodID === good.GoodID
                ? {
                    ...prev,
                    centralNet: liveCentral,
                    tier: recheck.allowed ? prev.tier : recheck.tier,
                    message: recheck.allowed ? prev.message : recheck.message,
                  }
                : prev
            );
          }
        })
        .catch(() => {});
    }
    return false;
  }

  function applyActiveLineUpdate(tempId: string, patch: Partial<DraftLine>) {
    setBills(prevBills => prevBills.map(b => {
      if (b.id !== activeBillId) return b;
      const nextLines = b.lines.map(l => {
          if (l.tempId !== tempId) return l;
          const updated = { ...l, ...patch };
          if (patch.qtyTon !== undefined) {
            updated.qtyTon = l.maxQtyTon !== undefined && patch.qtyTon > l.maxQtyTon ? l.maxQtyTon : patch.qtyTon;
            const good = goods.find(g => g.GoodID === updated.goodId);
            const isFertGw = isFertilizerGiveawayLine(updated, good);
            const isPieceGw = Boolean(updated.isGiveaway && !isFertGw);
            updated.qtyBag = isPieceGw
              ? Math.max(1, Math.round(updated.qtyTon))
              : (updated.qtyTon > 0 ? Math.max(1, Math.round(updated.qtyTon * (good?.BagPerTon ?? 20))) : 0);
            if (isPieceGw) {
              updated.masterQty = 0;
              updated.childQty = 0;
            } else if (!b.splitSpecified || Number(l.childQty || 0) === 0) {
              updated.masterQty = round3(Number(updated.qtyTon || 0));
              updated.childQty = 0;
            }
            if (!updated.isControlTicketDrawn && !updated.isCouponDrawn) {
              const netPrice = getNetPrice(updated.goodId, updated.qtyTon);
              updated.netPricePerTon = updated.isGiveaway ? 0 : netPrice;
              if (updated.isGiveaway) updated.pricePerTon = 0;
            } else if (updated.isCouponDrawn) {
              updated.pricePerTon = 0;
              updated.netPricePerTon = 0;
            }
          }
          if (patch.isGiveaway !== undefined && !updated.isControlTicketDrawn) {
            const targetGood = giveawayGoods.find(g => g.GoodID === updated.goodId) || goods.find(g => g.GoodID === updated.goodId);
            const best = getBestPrice(updated.goodId);
            const fallbackNet = best.price || getNetPrice(updated.goodId, updated.qtyTon);
            if (patch.isGiveaway) {
              const isFertGw = isFertilizerGiveawayLine({ ...updated, isGiveaway: true }, targetGood);
              if (isFertGw) {
                const nextTon = Number(updated.qtyTon) > 0 ? round3(Number(updated.qtyTon)) : 0.05;
                updated.qtyTon = nextTon;
                updated.qtyBag = Math.max(1, Math.round(nextTon * (targetGood?.BagPerTon ?? 20)));
                updated.isFertilizerGiveaway = true;
                updated.goodGroupId = updated.goodGroupId ?? targetGood?.GoodGroupID ?? null;
                updated.unitName = targetGood?.UnitName || updated.unitName || 'ตัน';
                updated.giveawayUnit = 'ตัน';
                updated.netPricePerTon = 0;
                updated.pricePerTon = 0;
                if (!b.splitSpecified || Number(updated.childQty || 0) === 0) {
                  updated.masterQty = nextTon;
                  updated.childQty = 0;
                }
              } else {
                const pcs = Math.max(1, Math.round(Number(updated.qtyTon) || 1));
                updated.qtyTon = pcs;
                updated.qtyBag = pcs;
                updated.isFertilizerGiveaway = false;
                updated.netPricePerTon = 0;
                updated.pricePerTon = 0;
                updated.masterQty = 0;
                updated.childQty = 0;
              }
              updated.giveawayApprovalStatus = 'PENDING';
              updated.rebatePricingMode = null;
            } else {
              updated.isFertilizerGiveaway = false;
              updated.giveawayUnit = null;
              updated.qtyBag = Math.round(updated.qtyTon * (targetGood?.BagPerTon ?? 20));
              updated.netPricePerTon = fallbackNet;
              updated.pricePerTon = fallbackNet;
              updated.masterQty = round3(Number(updated.qtyTon || 0));
              updated.childQty = 0;
              updated.giveawayApprovalStatus = null;
              if (rebateModeEnabled && !updated.rebatePricingMode) {
                updated.rebatePricingMode = defaultRebatePricingMode;
              }
            }
          }
          return updated;
        });
      return {
        ...b,
        lines: patch.isGiveaway !== undefined ? syncBillLineOrder(nextLines, loadInOrder) : nextLines,
      };
    }));
  }

  function applySwapLineToGiveawayCatalog(tempId: string, matched: EMGood) {
    setBills(prevBills => prevBills.map(b => {
      if (b.id !== activeBillId) return b;
      const line = b.lines.find(l => l.tempId === tempId);
      if (!line) return b;
      const qtyToAdd = Math.max(1, Math.round(Number(line.qtyTon) || 1));
      const swappedFromDiffSku = String(matched.GoodID) !== String(line.goodId);
      const existing = b.lines.find(
        l => l.tempId !== tempId && String(l.goodId) === String(matched.GoodID) && l.isGiveaway && !l.isControlTicketDrawn
      );
      if (existing) {
        const mergedLines = b.lines
          .filter(l => l.tempId !== tempId)
          .map(l => l.tempId === existing.tempId
            ? {
                ...l,
                qtyTon: Math.max(1, Math.round(Number(existing.qtyTon) || 0)) + qtyToAdd,
                qtyBag: Math.max(1, Math.round(Number(existing.qtyTon) || 0)) + qtyToAdd,
                matchedGiveawayFromName: swappedFromDiffSku
                  ? (l.matchedGiveawayFromName || line.goodName)
                  : l.matchedGiveawayFromName,
              }
            : l
          );
        return {
          ...b,
          lines: syncBillLineOrder(mergedLines, loadInOrder),
        };
      }
      const swappedLines = b.lines.map(l => l.tempId === tempId
        ? {
            ...l,
            goodId: matched.GoodID,
            goodCode: matched.GoodCode,
            goodName: matched.GoodName,
            isGiveaway: true,
            qtyTon: qtyToAdd,
            qtyBag: qtyToAdd,
            pricePerTon: 0,
            netPricePerTon: 0,
            masterQty: 0,
            childQty: 0,
            giveawayApprovalStatus: 'PENDING' as const,
            rebatePricingMode: null,
            originalGoodBeforeGiveaway: swappedFromDiffSku
              ? { goodId: line.goodId, goodCode: line.goodCode, goodName: line.goodName }
              : l.originalGoodBeforeGiveaway,
            matchedGiveawayFromName: swappedFromDiffSku ? line.goodName : l.matchedGiveawayFromName,
          }
        : l
      );
      return {
        ...b,
        lines: syncBillLineOrder(swappedLines, loadInOrder),
      };
    }));
  }

  function handleToggleLineGiveaway(tempId: string, checked: boolean) {
    const line = activeBill?.lines.find(l => l.tempId === tempId);
    if (!line || line.isControlTicketDrawn || line.isRebateTicket) return;

    if (checked) {
      const isBagLine = Boolean(
        line.isBagGiveaway ||
        Number(line.goodGroupId) === 1000 ||
        bagGiveawayGoods.some(g => String(g.GoodID) === String(line.goodId))
      );
      if (isBagLine) {
        applyActiveLineUpdate(tempId, { isGiveaway: true, isBagGiveaway: true, giveawayApprovalStatus: null });
        return;
      }
      const matched = findGiveawayCatalogMatch(
        { goodId: line.goodId, goodCode: line.goodCode, goodName: line.goodName },
        giveawayGoods
      );
      if (matched) {
        const requested = Math.max(1, Math.round(Number(line.qtyTon) || 1));
        const others = bills.reduce((sum, currB) =>
          sum + currB.lines
            .filter(l => String(l.goodId) === String(matched.GoodID) && l.isGiveaway && l.tempId !== tempId)
            .reduce((s, l) => s + Number(l.qtyTon || 0), 0)
        , 0);
        if (!giveawayQuotaAllows(matched.GoodID, others + requested, { type: 'swap-giveaway', tempId, giveawayGood: matched })) {
          return;
        }
        applySwapLineToGiveawayCatalog(tempId, matched);
        return;
      }
      // Fertilizer-as-giveaway is governed strictly by capability `so.giveaway-fertilizer` (no hardcoded role blocks).
      if (!canGiveawayFertilizer) {
        setError('สิทธิ์การใช้งาน: บทบาทของคุณไม่มีสิทธิ์แถมสินค้าปุ๋ยสูตร/แม่ปุ๋ยในบิลขาย (so.giveaway-fertilizer)');
        return;
      }
      // Product does not exist in the giveaway catalog: allow as a concession and track server-side.
      applyActiveLineUpdate(tempId, { isGiveaway: true });
      return;
    }

    if (line.originalGoodBeforeGiveaway) {
      const orig = line.originalGoodBeforeGiveaway;
      const origGood = goods.find(g => String(g.GoodID) === String(orig.goodId) && g.GoodGroupName !== GIVEAWAY_GROUP)
        || goods.find(g => String(g.GoodID) === String(orig.goodId));
      const best = getBestPrice(orig.goodId);
      const restoredPrice = best.price || getNetPrice(orig.goodId, line.qtyTon);
      setBills(prevBills => prevBills.map(b => {
        if (b.id !== activeBillId) return b;
        const restoredLines = b.lines.map(l => l.tempId !== tempId ? l : {
          ...l,
          goodId: orig.goodId,
          goodCode: orig.goodCode ?? origGood?.GoodCode ?? l.goodCode,
          goodName: orig.goodName,
          isGiveaway: false,
          qtyBag: Math.round(l.qtyTon * (origGood?.BagPerTon ?? 20)),
          pricePerTon: restoredPrice,
          netPricePerTon: restoredPrice,
          masterQty: round3(Number(l.qtyTon || 0)),
          childQty: 0,
          giveawayApprovalStatus: null,
          rebatePricingMode: rebateModeEnabled ? defaultRebatePricingMode : null,
          originalGoodBeforeGiveaway: undefined,
          matchedGiveawayFromName: undefined,
        });
        return {
          ...b,
          lines: syncBillLineOrder(restoredLines, loadInOrder),
        };
      }));
      return;
    }

    applyActiveLineUpdate(tempId, { isGiveaway: false });
  }

  function updateActiveLine(tempId: string, patch: Partial<DraftLine>) {
    // R11 U-7: แก้จำนวนของแถมในบรรทัดต้องตรวจโควต้าใหม่ (เฉพาะสินค้าที่มีรหัสในหมวดของแถม)
    const activeLine = bills.find(b => b.id === activeBillId)?.lines.find(l => l.tempId === tempId);
    if (
      activeLine?.isGiveaway &&
      isGiveawayCatalogGood(activeLine.goodId, giveawayGoods) &&
      patch.qtyTon !== undefined &&
      Number(patch.qtyTon) > Number(activeLine.qtyTon || 0)
    ) {
      const others = bills.reduce((sum, b) => sum + b.lines
        .filter(l => l.goodId === activeLine.goodId && l.isGiveaway && l.tempId !== tempId)
        .reduce((s2, l) => s2 + Number(l.qtyTon || 0), 0), 0);
      if (!giveawayQuotaAllows(activeLine.goodId, others + Number(patch.qtyTon), { type: 'update', tempId, patch })) return;
    }
    applyActiveLineUpdate(tempId, patch);
  }

  function handleCouponReserved(result: any, coupon: CouponItem) {
    if (!activeBill) return;
    const qty = Number(result.reservedQty) || 0;
    const resolvedGoodCode = coupon.goodCode || goods.find(g => String(g.GoodID) === String(coupon.goodId))?.GoodCode || '';
    const newLine: DraftLine = {
      tempId: `coupon-${coupon.couponId}-${Date.now()}`,
      lineNo: activeBill.lines.length + 1,
      goodId: String(coupon.goodId),
      goodName: coupon.goodName,
      goodCode: resolvedGoodCode,
      qtyTon: qty,
      qtyBag: Math.round(qty * 20),
      pricePerTon: 0,
      netPricePerTon: 0,
      isGiveaway: false,
      isControlTicketDrawn: false,
      isCouponDrawn: true,
      refCouponDocuNo: coupon.couponNo,
      refCouponSourceDocuNo: coupon.sourceDocuNo ?? null,
      couponReservationId: result.id,
      masterQty: qty,
      childQty: 0
    };
    setBills(prev => prev.map(b => b.id === activeBillId ? { ...b, lines: syncBillLineOrder([...b.lines, newLine], loadInOrder) } : b));
    setIsCouponPickerOpen(false);
  }

  // Owner, 22 Nov 2026: a Rebate ticket line is the ticket's goods at price 0; the server checks the tickets again on
  // save and deducts them when the 103 is issued.
  function handleRebateTicketAdd(t: { goodId: string; goodCode: string; goodName: string; bags: number }) {
    if (!activeBill) return;
    const qty = Number((t.bags / 20).toFixed(3));
    const newLine: DraftLine = {
      tempId: `rebate-ticket-${t.goodId}-${Date.now()}`,
      lineNo: activeBill.lines.length + 1,
      goodId: String(t.goodId),
      goodName: t.goodName,
      goodCode: t.goodCode,
      qtyTon: qty,
      qtyBag: t.bags,
      pricePerTon: 0,
      netPricePerTon: 0,
      isGiveaway: false,
      isControlTicketDrawn: false,
      isCouponDrawn: false,
      isRebateTicket: true,
      rebatePricingMode: null,
      masterQty: qty,
      childQty: 0,
    };
    setBills(prev => prev.map(b => b.id === activeBillId ? { ...b, lines: syncBillLineOrder([...b.lines, newLine], loadInOrder) } : b));
  }
  const rebateTicketBagsInTrip = useMemo(() => {
    const out: Record<string, number> = {};
    for (const b of bills) {
      if (!activeBill?.custId || b.custId !== activeBill.custId) continue;
      for (const l of b.lines) if (l.isRebateTicket) out[String(l.goodId)] = (out[String(l.goodId)] || 0) + Math.round(Number(l.qtyTon) * 20);
    }
    return out;
  }, [bills, activeBill?.custId]);

  async function removeActiveLine(tempId: string) {
    const lineToRemove = activeBill?.lines.find(l => l.tempId === tempId);
    if (lineToRemove?.isCouponDrawn && lineToRemove.couponReservationId) {
      const resId = lineToRemove.couponReservationId;
      // If this reservation was already persisted in DB, do NOT cancel it in DB now.
      // It will only be cancelled on save via backend SO_LINE_REMOVED_ON_EDIT.
      // If user discards/closes the dialog without saving, the persisted reservation remains intact.
      const isPersisted = persistedReservationIds.has(resId) || persistedReservationIds.has(Number(resId)) || persistedReservationIds.has(String(resId));
      if (!isPersisted && !isSaveCommitted) {
        try {
          await cancelCouponReservation(resId, 'ผู้ใช้ลบรายการเบิกตั๋วร่างออกจากบิล');
        } catch (err: any) {
          const msg = err?.message || 'ไม่สามารถยกเลิกการจองตั๋วร่างได้';
          await appAlert(`เกิดข้อผิดพลาดในการยกเลิกตั๋วร่าง: ${msg}`, 'error');
          console.error('Failed to cancel reservation on line delete:', err);
          return; // Do not remove line from UI if cancel failed
        }
      }
    }
    setBills(prevBills => prevBills.map(b => {
      const isTarget = prevBills.length === 1 || b.id === activeBillId;
      if (!isTarget) return b;
      return {
        ...b,
        lines: syncBillLineOrder(b.lines.filter(l => l.tempId !== tempId), loadInOrder),
      };
    }));
  }

  function addNewBill() {
    const newId = `bill-${Date.now()}`;
    setBills(prev => [...prev, { id: newId, soPrefix: 'I', lines: [], remark: '', isControlTicket: false, pSling: false, splitSpecified: false, creditDays: 0 }]);
    setActiveBillId(newId);
    setBillCustSearch('');
    setIsBillCustOpen(false);
  }

  function toggleBillSplitSpecified(checked: boolean) {
    setBills(prev => prev.map(b => {
      if (b.id !== activeBillId) return b;
      return {
        ...b,
        splitSpecified: checked,
        lines: b.lines.map(l => {
          if (l.isGiveaway) return { ...l, masterQty: 0, childQty: 0 };
          const qty = round3(Number(l.qtyTon || 0));
          if (!checked) {
            return { ...l, masterQty: qty, childQty: 0 };
          }
          if (l.masterQty == null && l.childQty == null) {
            return { ...l, masterQty: qty, childQty: 0 };
          }
          if (l.masterQty == null) {
            const cq = round3(Math.max(0, Number(l.childQty || 0)));
            return { ...l, masterQty: round3(Math.max(0, qty - cq)), childQty: cq };
          }
          if (l.childQty == null) {
            const mq = round3(Math.max(0, Number(l.masterQty || 0)));
            return { ...l, masterQty: mq, childQty: round3(Math.max(0, qty - mq)) };
          }
          return l;
        }),
      };
    }));
  }

  async function removeBill(id: string) {
    if (bills.length === 1) return;
    const billToRemove = bills.find(b => b.id === id);
    if (billToRemove) {
      for (const l of billToRemove.lines) {
        if (l.isCouponDrawn && l.couponReservationId) {
          const resId = l.couponReservationId;
          if (!persistedReservationIds.has(resId)) {
            try {
              await cancelCouponReservation(resId, 'ผู้ใช้ลบบิลออกจากกลุ่มบิล');
            } catch (err: any) {
              const msg = err?.message || 'ไม่สามารถยกเลิกการจองตั๋วร่างได้';
              await appAlert(`เกิดข้อผิดพลาดในการยกเลิกตั๋วร่าง: ${msg}`, 'error');
              console.error('Failed to cancel coupon on bill delete:', err);
              return; // Abort removing bill if cancel failed
            }
          }
        }
      }
    }
    const newBills = bills.filter(b => b.id !== id);
    setBills(newBills);
    if (activeBillId === id) setActiveBillId(newBills[0].id);
  }

  function updateBillInfo(id: string, patch: Partial<DraftBill>) {
    setBills(prev => prev.map(b => {
      if (b.id !== id) return b;
      const next = { ...b, ...patch };
      if (patch.isPromoZeroControlTicket === true) {
        next.isControlTicket = true;
        next.soPrefix = 'K';
        next.rebateDiscountAmt = 0;
        next.lines = next.lines.map(l =>
          l.isGiveaway
            ? l
            : { ...l, pricePerTon: 0, netPricePerTon: 0, rebatePricingMode: null }
        );
      } else if (patch.isPromoZeroControlTicket === false) {
        next.isControlTicket = false;
        const matched = customers.find(c => String(c.CustID) === String(next.custId));
        const resolved = resolveCustomerBillType(matched || next);
        if (resolved.locked && resolved.defaultBillPrefix) {
          next.soPrefix = resolved.defaultBillPrefix;
        }
        next.lines = next.lines.map(l => {
          if (l.isGiveaway || l.isRebateTicket || l.isCouponDrawn || l.isControlTicketDrawn) return l;
          const restoredPrice = Number(l.pricePerTon || 0) > 0 ? l.pricePerTon : (getBestPrice(l.goodId).price || getNetPrice(l.goodId, Number(l.qtyTon || 1)));
          return {
            ...l,
            pricePerTon: restoredPrice,
            netPricePerTon: restoredPrice,
            rebatePricingMode: rebateModeEnabled ? (l.rebatePricingMode || defaultRebatePricingMode) : (editingNative && !editingHasSnapshot ? null : l.rebatePricingMode),
          };
        });
      } else if (patch.isControlTicket === false) {
        next.isPromoZeroControlTicket = false;
        const matched = customers.find(c => String(c.CustID) === String(next.custId));
        const resolved = resolveCustomerBillType(matched || next);
        if (resolved.locked && resolved.defaultBillPrefix) {
          next.soPrefix = resolved.defaultBillPrefix;
        }
      }
      return next;
    }));
    if (patch.isPromoZeroControlTicket === true) {
      setNoTruckRequired(true);
      if (!isControlTicketPlate(truckPlate)) {
        setTruckPlate(PROMO_CONTROL_TICKET_PRESETS[0]);
      }
      setPromoCustomPlateOpen(false);
    } else if (patch.isPromoZeroControlTicket === false) {
      setNoTruckRequired(false);
      if (isControlTicketPlate(truckPlate)) {
        setTruckPlate('');
      }
      setPromoCustomPlateOpen(false);
    }
    // A customer chosen now answers the earlier "choose a customer first" message; do not leave it on screen.
    if (patch.custId) setError(prevError => prevError.startsWith('กรุณาเลือกลูกค้า') ? '' : prevError);
  }

  function applyTruckPlateSelection(raw: string) {
    const trimmed = raw.trim();
    setTruckPlate(trimmed);
    if (isControlTicketPlate(trimmed)) {
      setNoTruckRequired(true);
      const isPromo = isPromoControlTicketPlate(trimmed);
      setPromoCustomPlateOpen(
        isPromo && !PROMO_CONTROL_TICKET_PRESETS.includes(trimmed as (typeof PROMO_CONTROL_TICKET_PRESETS)[number])
      );
      setBills(prev => prev.map(b => {
        if (b.id !== activeBillId) return b;
        const nextIsPromo = isPromo || Boolean(b.isPromoZeroControlTicket);
        return {
          ...b,
          isControlTicket: true,
          ...(nextIsPromo ? {
            isPromoZeroControlTicket: true,
            soPrefix: 'K' as SOPrefix,
            rebateDiscountAmt: 0,
            lines: b.lines.map(l => (l.isGiveaway ? l : { ...l, pricePerTon: 0, netPricePerTon: 0, rebatePricingMode: null })),
          } : {}),
        };
      }));
    } else {
      setNoTruckRequired(false);
    }
  }

  // Totals calculation
  const atpOfGood = (g: EMGood | undefined) => g && atpStock.find(a => a.goodCode === String(g.GoodCode).trim());
  // นับทุกบิลในหน้าต่างนี้ เพราะบิลหลายใบในเที่ยวเดียวตัดจากของกองเดียวกัน
  const stockShortfall = (good: EMGood | undefined) => {
    const atp = atpOfGood(good);
    if (!good || !atp || atp.state === 'UNKNOWN') return null;
    const requested = bills.reduce((s, b) => s + b.lines.filter(l => l.goodId === good.GoodID && !l.isGiveaway).reduce((ls, l) => ls + (Number(l.qtyTon) || 0), 0), 0);
    const available = Math.max(0, atp.totalAvailable);
    return requested > available ? { requested, available, short: Number((requested - available).toFixed(3)) } : null;
  };

  const multiCustSummary = useMemo(() => {
    const byCust = new Map<string, { code: string; name: string }>();
    const addMember = (custId?: string, custCode?: string, custName?: string) => {
      if (!custId) return;
      const found = customers.find(c => String(c.CustID) === String(custId));
      const code = custCode || found?.CustCode || custId;
      const name = custName || found?.CustName || custId;
      const key = getCustomerGroupKey({ custId, custCode: code, custName: name });
      if (key && !byCust.has(key)) byCust.set(key, { code, name });
    };
    for (const o of tripExistingOrders) addMember(o.custId, o.custCode, o.custName);
    for (const b of bills) addMember(b.custId, b.custCode, b.custName);
    const list = Array.from(byCust.values());
    return {
      count: list.length,
      requiresApproval: list.length >= minCustThreshold,
      customers: list,
    };
  }, [tripExistingOrders, bills, customers, minCustThreshold]);

  const totalTons = bills.reduce(
    (s, b) => s + b.lines.reduce((ls, l) => ls + (l.isGiveaway && !isFertilizerGiveawayLine(l) ? 0 : (Number(l.qtyTon) || 0)), 0),
    0,
  );
  const activeBillPreviewLines = useMemo(() => {
    if (!activeBill) return [];
    const rebateAmt = canSeeRebate ? (Number(activeBill.rebateDiscountAmt) || 0) : 0;
    const netAmount = activeBill.lines.reduce(
      (sum, l) => sum + (l.isGiveaway || l.isControlTicketDrawn || l.isCouponDrawn ? 0 : (Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0)),
      0
    );
    return buildBookingDescriptionPreview({
      truckPlate,
      isControlTicket: Boolean(activeBill.isControlTicket),
      pSling: Boolean(activeBill.pSling ?? pSling),
      isOwnTruck,
      noTruckRequired,
      loadInOrder,
      lines: activeBill.lines,
      billRemark: activeBill.remark,
      tripRemark,
      truckRemark: activeBill.truckRemark,
      billLegacyRemark: activeBill.billRemark,
      controlTicketNo,
      rebateDiscountAmt: rebateAmt,
      netAmount,
    });
  }, [
    activeBill,
    canSeeRebate,
    truckPlate,
    pSling,
    isOwnTruck,
    noTruckRequired,
    loadInOrder,
    tripRemark,
    controlTicketNo,
  ]);
  const totalRebateDiscount = 0;
  // เลขตั๋วที่ถูกเบิกจริงในบิลทั้งหมด — ใช้เป็น placeholder ให้ผู้ใช้เห็นว่าถ้าเว้นว่างจะได้อะไร
  const totalPayable = bills.reduce((s, b) => s + b.lines.reduce((ls, l) => ls + (l.isControlTicketDrawn ? 0 : (Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0)), 0), 0);
  const totalCartItems = bills.reduce((s, b) => s + b.lines.length, 0);

  async function handleSubmit() {
    for (const bill of bills) {
      for (const note of [bill.remark, bill.truckRemark, bill.billRemark]) {
        const noteError = bookingNoteError(note);
        if (noteError) { setError(noteError); return; }
      }
    }
    const hasInvalidCust = bills.some(b => !b.custId);
    if (hasInvalidCust) { setError('กรุณาเลือกลูกค้าให้ครบถ้วนทุกบิล'); return; }

    const allControlTicketBills = bills.every(b => b.isControlTicket || b.isPromoZeroControlTicket || b.soPrefix === 'AI' || isControlTicketPlate(truckPlate));
    const cleanedTruckPlate = truckPlate.trim();
    if (!allControlTicketBills && !cleanedTruckPlate) {
      setError('กรุณาเลือกรถขนส่งของลูกค้าก่อนบันทึก (กดปุ่ม "เลือกรถ" ที่ชื่อลูกค้า)');
      if (activeBill?.custId) {
        setCustomerTrucks([]);
        setTruckPickerOpen(true);
        setLoadingTrucks(true);
        fetchTruckPlates(activeBill.custId)
          .then(plates => setCustomerTrucks(plates || []))
          .catch(() => setCustomerTrucks([]))
          .finally(() => setLoadingTrucks(false));
      }
      return;
    }

    // Ensure credit & aging status is loaded for all customers in this trip
    const statusLookup: Record<string, CustomerCreditStatus> = { ...custCreditMap };
    const missingEntries = custAmountEntries.filter(([cid]) => !statusLookup[cid]);
    if (missingEntries.length > 0) {
      const fetched = await Promise.all(
        missingEntries.map(async ([cid, amt]) => {
          try {
            return [cid, await fetchCustomerCreditStatus(cid, amt)] as const;
          } catch {
            return null;
          }
        })
      );
      for (const pair of fetched) {
        if (pair) statusLookup[pair[0]] = pair[1];
      }
    }
    if (custAmountEntries.some(([cid]) => !statusLookup[cid])) {
      setError(CREDIT_CHECK_ERROR);
      return;
    }

    const blockedEntries = bills
      .map((b, idx) => ({ bill: b, idx, st: b.custId ? statusLookup[String(b.custId).trim()] : undefined }))
      .filter(x => x.st?.blocked);
    if (blockedEntries.length > 0) {
      const details = blockedEntries
        .map(x => `บิลที่ ${x.idx + 1} (${x.bill.custName || x.bill.custId}): ${x.st!.blockReasons.join(' · ')}`)
        .join(' | ');
      setError(`ไม่อนุญาตให้เปิดบิลขาย: ${details}`);
      return;
    }
    const emptyBills = bills.filter(b => b.lines.length === 0);
    if (emptyBills.length > 0) { setError(`มีบิลที่ยังไม่ได้เลือกสินค้า (${emptyBills.length} บิล)`); return; }

    for (let billIdx = 0; billIdx < bills.length; billIdx++) {
      const bill = bills[billIdx];
      for (const l of bill.lines) {
        const isFertGw = isFertilizerGiveawayLine(l);
        const qty = Number(l.qtyTon || 0);
        if (l.isGiveaway && !isFertGw) {
          if (!Number.isFinite(qty) || qty < 1 || !Number.isInteger(qty)) {
            setActiveBillId(bill.id);
            const msg = `บิลที่ ${billIdx + 1}: "${l.goodName}" จำนวนของแถมต้องเป็นจำนวนเต็มอย่างน้อย 1`;
            setError(msg);
            await appAlert(msg, 'warning');
            return;
          }
        } else if (!Number.isFinite(qty) || qty < 0.001) {
          setActiveBillId(bill.id);
          const msg = `บิลที่ ${billIdx + 1}: "${l.goodName}" กรุณาระบุน้ำหนักอย่างน้อย 0.001 ตัน`;
          setError(msg);
          await appAlert(msg, 'warning');
          return;
        }
      }
      if (!bill.splitSpecified) continue;
      const invalidLine = bill.lines.find(l => {
        if (l.isGiveaway && !isFertilizerGiveawayLine(l)) return false;
        const qty = Number(l.qtyTon || 0);
        const mq = Number(l.masterQty ?? qty);
        const cq = Number(l.childQty ?? 0);
        return !Number.isFinite(mq) || !Number.isFinite(cq) || mq < 0 || cq < 0 || Math.abs(mq + cq - qty) > 0.001;
      });
      if (invalidLine) {
        setActiveBillId(bill.id);
        const msg = `บิลที่ ${billIdx + 1}: "${invalidLine.goodName}" ระบุน้ำหนักตัวแม่–ตัวลูกไม่ตรงกับยอดรวม (${formatQty(invalidLine.qtyTon, 3)} ตัน)`;
        setError(msg);
        await appAlert(msg, 'warning');
        return;
      }
    }

    if (rebateModeEnabled) {
      const missingModeBill = bills.find(b =>
        !b.isPromoZeroControlTicket &&
        b.lines.some(l =>
          !l.isGiveaway &&
          !l.isRebateTicket &&
          !l.isCouponDrawn &&
          !l.isControlTicketDrawn &&
          !['POOL', 'CASH'].includes(l.rebatePricingMode || '')
        )
      );
      if (missingModeBill) {
        setActiveBillId(missingModeBill.id);
        setError('กรุณาเลือก "ประเภทส่วนลด" (สะสม Rebate หรือ ส่วนลดเงินสด) ให้ครบทุกรายการสินค้าก่อนบันทึก');
        return;
      }
    }

    // Consolidated Credit & Aging confirmation popup (if enabled in System Settings)
    const alertLines: string[] = [];
    const seenCustPopup = new Set<string>();
    for (let i = 0; i < bills.length; i++) {
      const b = bills[i];
      const cid = String(b.custId || '').trim();
      const st = cid ? statusLookup[cid] : undefined;
      const billMaxDays = st?.maxPolicyAgingDays ?? 90;
      const parts: string[] = [];
      if (cid && st && !seenCustPopup.has(cid)) {
        seenCustPopup.add(cid);
        const overAging = Boolean(st.isOverAging ?? st.isAgingExceeded);
        const overCredit = Boolean(st.isOverCreditLimit ?? st.isCreditLimitExceeded);
        if (st.isOverPolicyMaxAging) parts.push(`🔴 Aging ${st.maxAgingDays} วัน (เกินนโยบาย ${billMaxDays} วัน)`);
        else if (overAging) parts.push(`⚠️ Aging ${st.maxAgingDays}/${st.agingLimitDays} วัน`);
        if (overCredit) parts.push('⚠️ เกินวงเงินเครดิต');
        if (st.warnings?.length) parts.push(...st.warnings);
      }
      if (b.creditDays != null && Number(b.creditDays) > billMaxDays) {
        parts.push(`เครดิต(วัน) ของบิล = ${b.creditDays} วัน (เกินนโยบาย ${billMaxDays} วัน)`);
      }
      if (parts.length > 0) {
        alertLines.push(`[บิลที่ ${i + 1}] ${b.custName || cid}:\n  - ${parts.join('\n  - ')}`);
      }
    }
    const popupAllowed = bills.every(b => !b.custId || statusLookup[String(b.custId).trim()]?.agingAlertPopup !== false);
    if (alertLines.length > 0 && popupAllowed) {
      if (!(await appConfirm(`⚠️ คำเตือนนโยบายเครดิต & Aging\n\n${alertLines.join('\n\n')}\n\nต้องการยืนยันบันทึกบิลขายต่อหรือไม่?`))) {
        return;
      }
    }

    if (totalPayable === 0 && !bills.every(b => b.isPromoZeroControlTicket)) {
      if (!(await appConfirm(`ยอดรวมเป็น 0 บาท\n\nต้องการบันทึกเอกสารนี้หรือไม่?`))) {
        return;
      }
    }

    const isNewTruck = !noTruckRequired && truckPlate && truckPlates.length > 0 && !truckPlates.includes(truckPlate);
    if (isNewTruck) {
      if (!(await appConfirm(`ทะเบียนรถ "${truckPlate}" เป็นรถใหม่ที่ไม่เคยเข้ารับบริการ\n\nระบบจะบันทึกเป็นรถคันใหม่ให้โดยอัตโนมัติ\n\nคุณแน่ใจหรือไม่ที่จะใช้ทะเบียนนี้?`))) {
        return;
      }
    }

    setError(''); setSubmitting(true);
    try {
      let createdTripId: number | undefined = (activeTrip as any)?.tripId ? Number((activeTrip as any).tripId) : undefined;
      let createdSoIds: (string | number)[] = [];
      if (editSoId) {
        // EditSODialog — การแก้ไขบิลทำผ่าน SO state machine (cancel + create ใหม่)
        const b = bills[0];
        const billCustId = b.custId!;
        const foundCust = customers.find(c => c.CustID === billCustId);
        const billCustName = b.custName || foundCust?.CustName || billCustId;
        const resolvedBillPlate = (b.isControlTicket || b.isPromoZeroControlTicket)
          ? (isControlTicketPlate(truckPlate)
              ? truckPlate.trim()
              : (b.isPromoZeroControlTicket ? PROMO_CONTROL_TICKET_PRESETS[0] : 'ตั๋วคุม'))
          : (truckPlate || undefined);
        const payload = {
          soPrefix: b.isPromoZeroControlTicket ? 'K' : b.soPrefix,
          custId: billCustId,
          custName: billCustName,
          tripId: (activeTrip as any)?.tripId ? Number((activeTrip as any).tripId) : undefined,
          truckPlate: resolvedBillPlate,
          isControlTicket: Boolean(b.isControlTicket || b.isPromoZeroControlTicket),
          isPromoZeroControlTicket: Boolean(b.isPromoZeroControlTicket),
          // เว้นว่างได้ — ฝั่ง WINSpeed จะรวบเลขจากบรรทัดที่เบิกมาแทน
          controlTicketNo: controlTicketNo.trim() || undefined,
          deliveryDate: deliveryDate || undefined,
          truckTypeId: truckTypeId || undefined,
          isOwnTruck,
          noTruckRequired: Boolean(noTruckRequired || b.isControlTicket || b.isPromoZeroControlTicket),
          pSling: Boolean(b.pSling ?? pSling),
          splitSpecified: Boolean(b.splitSpecified),
          loadInOrder,
          remark: b.remark || undefined,
          rebateDiscountAmt: canSeeRebate ? b.rebateDiscountAmt || 0 : 0,
          salesUserId: salesUserId || undefined,
          creditDays: b.creditDays,
          truckRemark: b.truckRemark,
          billRemark: b.billRemark,
          transpId: transpId || undefined,
          convertFromQuoteId,
          lines: (() => {
            let saleIdx = 0;
            return b.lines.map(({ tempId, matchedGiveawayFromName, originalGoodBeforeGiveaway, isBagGiveaway: _bg, unitName: _un, ...l }) => {
              const g = goods.find(x => String(x.GoodID) === String(l.goodId));
              const isFertGw = isFertilizerGiveawayLine(l, g);
              const isPhysical = !l.isGiveaway || isFertGw;
              const currentSaleIdx = isPhysical ? ++saleIdx : 0;
              const qtyTonNum = round3(Number(l.qtyTon) || 0);
              const computedQtyBag = isFertGw
                ? Math.max(1, Math.round(qtyTonNum * (g?.BagPerTon ?? 20)))
                : l.qtyBag;
              const linePayload: any = {
                ...l,
                qtyTon: qtyTonNum,
                qtyBag: computedQtyBag,
                pricePerTon: Number(l.pricePerTon) || 0,
                isControlTicketDrawn: l.isControlTicketDrawn,
                refControlTicketNo: l.refControlTicketNo,
                isCouponDrawn: l.isCouponDrawn,
                refCouponDocuNo: l.refCouponDocuNo,
                couponReservationId: l.couponReservationId,
                goodGroupId: l.goodGroupId ?? g?.GoodGroupID ?? undefined,
                isFertilizerGiveaway: isFertGw || undefined,
                masterQty: isPhysical ? (b.splitSpecified ? round3(Number(l.masterQty ?? qtyTonNum)) : qtyTonNum) : 0,
                childQty: isPhysical ? (b.splitSpecified ? round3(Number(l.childQty ?? 0)) : 0) : 0,
                pieceQty: (l.isGiveaway && !isFertGw) ? (Number(l.qtyTon) || 0) : undefined,
                loadSequence: (isPhysical && loadInOrder) ? (l.loadSequence ?? currentSaleIdx) : undefined
              };
              // Never send rebatePricingMode on non-snapshot native 103 edits (legacy / WinSpeed orders).
              if (editingNative && !editingHasSnapshot) {
                delete linePayload.rebatePricingMode;
              }
              return linePayload;
            });
          })()
        };
        const res = await updateSO(editSoId, payload);
        setIsSaveCommitted(true);
        createdSoIds = [(res as any)?.id || editSoId];
        const hasExecApproval = Object.values(priceLevels).includes('EXEC_APPROVAL') || (res as any)?.approvalTier === 'EXECUTIVE';
        const approvalNotice = hasExecApproval
          ? `⚠ มีรายการราคาที่ต้องขออนุมัติระดับผู้บริหาร (กรรมการบริหารฝ่ายขาย EXEC-SALE ขึ้นไป)\nกรุณารออนุมัติก่อน confirm`
          : `⚠ มีรายการราคาที่ต้องอนุมัติ (ไม่พบราคาประกาศหรือราคาต่ำกว่าประกาศ)\nต้องการอนุมัติจาก ผจก. ก่อน confirm`;
        // both notices when both apply: a price awaiting the manager does not hide the voided WinSpeed approval
        const notes = [res.needsApproval ? approvalNotice : '✓ แก้ไขบิลสำเร็จ'];
        if (res.winspeedReapprovalRequired) notes.push(`มีการเปลี่ยนสินค้า/จำนวน/ราคา — ใบอนุมัติเดิมใน WinSpeed${res.voidedApproval && res.voidedApproval !== '-' ? ` (${res.voidedApproval})` : ''} ถูกยกเลิก ต้องอนุมัติใบสั่งจองใน WinSpeed ใหม่ก่อนส่งของ`);
        const serverWarnings = Array.isArray((res as any)?.warnings)
          ? (res as any).warnings.map((w: any) => typeof w === 'string' ? w : w?.message).filter(Boolean)
          : [];
        if (serverWarnings.length > 0) notes.push(`คำเตือนเครดิต/Aging:\n• ${serverWarnings.join('\n• ')}`);
        await appAlert(notes.join('\n\n'), (res.needsApproval || serverWarnings.length > 0) ? 'info' : 'success');
      } else {
        // Build grouped payload (Array of orders) with customer per bill (P1 Finding 1)
        const payload = bills.map(b => {
          const billCustId = b.custId!;
          const foundCust = customers.find(c => c.CustID === billCustId);
          const billCustName = b.custName || foundCust?.CustName || billCustId;
          const resolvedBillPlate = (b.isControlTicket || b.isPromoZeroControlTicket)
            ? (isControlTicketPlate(truckPlate)
                ? truckPlate.trim()
                : (b.isPromoZeroControlTicket ? PROMO_CONTROL_TICKET_PRESETS[0] : 'ตั๋วคุม'))
            : (truckPlate || undefined);
          return {
            soPrefix: b.isPromoZeroControlTicket ? 'K' : b.soPrefix,
            custId: billCustId,
            custName: billCustName,
            tripId: (activeTrip as any)?.tripId ? Number((activeTrip as any).tripId) : undefined,
            truckPlate: resolvedBillPlate,
            truckTypeId: truckTypeId || undefined,
            isControlTicket: Boolean(b.isControlTicket || b.isPromoZeroControlTicket),
            isPromoZeroControlTicket: Boolean(b.isPromoZeroControlTicket),
            // เว้นว่างได้ — ฝั่ง WINSpeed จะรวบเลขจากบรรทัดที่เบิกมาแทน
            controlTicketNo: controlTicketNo.trim() || undefined,
            deliveryDate: deliveryDate || undefined,
            isOwnTruck,
            noTruckRequired: Boolean(noTruckRequired || b.isControlTicket || b.isPromoZeroControlTicket),
            pSling: Boolean(b.pSling),
            splitSpecified: Boolean(b.splitSpecified),
            loadInOrder,
            remark: b.remark || undefined,
            rebateDiscountAmt: canSeeRebate ? b.rebateDiscountAmt || 0 : 0,
            salesUserId: salesUserId || undefined,
            creditDays: b.creditDays,
            truckRemark: b.truckRemark,
            billRemark: b.billRemark,
            transpId: transpId || undefined,
            convertFromQuoteId,
            lines: (() => {
              let saleIdx = 0;
              return b.lines.map(({ tempId, matchedGiveawayFromName, originalGoodBeforeGiveaway, isBagGiveaway: _bg, unitName: _un, ...l }) => {
                const g = goods.find(x => String(x.GoodID) === String(l.goodId));
                const isFertGw = isFertilizerGiveawayLine(l, g);
                const isPhysical = !l.isGiveaway || isFertGw;
                const currentSaleIdx = isPhysical ? ++saleIdx : 0;
                const qtyTonNum = round3(Number(l.qtyTon) || 0);
                const computedQtyBag = isFertGw
                  ? Math.max(1, Math.round(qtyTonNum * (g?.BagPerTon ?? 20)))
                  : l.qtyBag;
                return {
                  ...l,
                  qtyTon: qtyTonNum,
                  qtyBag: computedQtyBag,
                  pricePerTon: Number(l.pricePerTon) || 0,
                  isControlTicketDrawn: l.isControlTicketDrawn,
                  refControlTicketNo: l.refControlTicketNo,
                  isCouponDrawn: l.isCouponDrawn,
                  refCouponDocuNo: l.refCouponDocuNo,
                  couponReservationId: l.couponReservationId,
                  goodGroupId: l.goodGroupId ?? g?.GoodGroupID ?? undefined,
                  isFertilizerGiveaway: isFertGw || undefined,
                  masterQty: isPhysical ? (b.splitSpecified ? round3(Number(l.masterQty ?? qtyTonNum)) : qtyTonNum) : 0,
                  childQty: isPhysical ? (b.splitSpecified ? round3(Number(l.childQty ?? 0)) : 0) : 0,
                  pieceQty: (l.isGiveaway && !isFertGw) ? (Number(l.qtyTon) || 0) : undefined,
                  loadSequence: (isPhysical && loadInOrder) ? (l.loadSequence ?? currentSaleIdx) : undefined
                };
              });
            })()
          };
        });

        const allControlTicket = bills.every(b => b.isControlTicket || b.isPromoZeroControlTicket || b.soPrefix === 'AI' || isControlTicketPlate(truckPlate));
        const cleanPlate = allControlTicket || noTruckRequired ? null :
          (truckPlate && !['ยังไม่ระบุรถ', 'ตั๋วคุม', 'ไม่ระบุทะเบียนรถ'].includes(truckPlate.trim()) ? truckPlate.trim() : null);
        const anyBillPSling = bills.some(b => Boolean(b.pSling));
        // One server transaction creates the trip, all bills and their audit.
        // A retry after a known validation failure cannot leave unlinked bills.
        const savePayload=payload.map((order,i)=>i===0?{...order,createRequestId,...(!(activeTrip as any)?.tripId?{tripSetup:{transRegistration:cleanPlate,truckTypeId:truckTypeId||undefined}}:{})}:order);
        const res = await createSO(savePayload);
        setIsSaveCommitted(true);
        createdSoIds = Array.isArray((res as any)?.ids)
          ? (res as any).ids
          : ((res as any)?.id ? [(res as any).id] : []);
        if (res.trip) {
            createdTripId = res.trip.tripId;
            useTripStore.getState().setTrip({
              tripId: res.trip.tripId,
              tripCode: res.trip.tripCode,
              truckPlate: allControlTicket ? (isControlTicketPlate(truckPlate) ? truckPlate.trim() : 'ตั๋วคุม') : (cleanPlate || undefined),
              truckTypeId: res.trip.truckTypeId || undefined,
              deliveryDate: '',
              isControlTicket: allControlTicket,
              pSling: anyBillPSling,
              loadInOrder,
            });
        }
        const serverWarnings = Array.isArray((res as any)?.warnings)
          ? (res as any).warnings.map((w: any) => typeof w === 'string' ? w : w?.message).filter(Boolean)
          : [];
        const hasExecApproval = Object.values(priceLevels).includes('EXEC_APPROVAL') || (res as any)?.approvalTier === 'EXECUTIVE';
        const approvalNotice = hasExecApproval
          ? `⚠ มีรายการราคาที่ต้องขออนุมัติระดับผู้บริหาร (กรรมการบริหารฝ่ายขาย EXEC-SALE ขึ้นไป)\nกรุณารออนุมัติก่อน confirm`
          : `⚠ มีรายการราคาที่ต้องอนุมัติ (ไม่พบราคาประกาศหรือราคาต่ำกว่าประกาศ)\nต้องการอนุมัติจาก ผจก. ก่อน confirm`;
        const notes = [
          res.needsApproval
            ? approvalNotice
            : `✓ สร้างกลุ่มบิลสำเร็จ (จำนวน ${payload.length} บิล)`,
        ];
        if (serverWarnings.length > 0) {
          notes.push(`คำเตือนเครดิต/Aging:\n• ${serverWarnings.join('\n• ')}`);
        }
        await appAlert(notes.join('\n\n'), (res.needsApproval || serverWarnings.length > 0) ? 'info' : 'success');
      }
      releaseDraftGuard();
      if (onCreated) {
        onCreated({ tripId: createdTripId, soIds: createdSoIds });
      } else {
        onClose();
      }
    } catch (e: unknown) {
      const errObj = e as { message?: string; data?: { code?: string }; code?: string };
      const code = errObj?.data?.code || errObj?.code;
      if (code === 'FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED' || String(errObj?.message || '').includes('FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED')) {
        setError('มีรายการแถมปุ๋ยที่ยังรอผู้จัดการ/ผู้บริหารอนุมัติก่อนยืนยันออกบิล 103→107');
      } else {
        setError(errObj?.message || 'เกิดข้อผิดพลาด');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCloseModal() {
    if (submitting) return;
    if (dirty && !await appConfirm(unsavedMessage)) return;
    // If save was already committed to DB, do NOT cancel any reservations
    if (isSaveCommitted) {
      onClose();
      return;
    }

    // Cancel only unpersisted draft reservations (reservations not yet saved to DB)
    const unpersistedResIds: number[] = [];
    for (const b of bills) {
      for (const l of b.lines) {
        if (l.isCouponDrawn && l.couponReservationId) {
          const resId = Number(l.couponReservationId);
          if (!persistedReservationIds.has(resId)) {
            unpersistedResIds.push(resId);
          }
        }
      }
    }

    let serverAlreadyBound = false;
    const failedCancels: { id: number; error: string }[] = [];
    for (const resId of unpersistedResIds) {
      try {
        await cancelCouponReservation(resId, editSoId ? 'ผู้ใช้ยกเลิกการแก้ไขและทิ้งการจองตั๋วใหม่' : 'ผู้ใช้ยกเลิกการเปิดบิลร่าง');
      } catch (err: any) {
        console.error('Failed to cancel draft coupon reservation on modal close:', err);
        const isAttached = err?.status === 409 ||
          err?.code === 'RESERVATION_ALREADY_ATTACHED_TO_SO' ||
          err?.message?.includes('ถูกผูกกับใบสั่งขาย') ||
          err?.message?.includes('RESERVATION_ALREADY_ATTACHED_TO_SO');
        if (isAttached) {
          serverAlreadyBound = true;
        } else {
          failedCancels.push({ id: resId, error: err?.message || 'เชื่อมต่อล้มเหลว' });
        }
      }
    }

    if (serverAlreadyBound) {
      setIsSaveCommitted(true);
      await appAlert('ใบสั่งขายได้รับการบันทึกบนเซิร์ฟเวอร์เรียบร้อยแล้ว (ตรวจพบรายการผูกกับใบสั่งขายสำเร็จ)', 'info');
      if (onCreated) onCreated();
      else onClose();
      return;
    }

    if (failedCancels.length > 0) {
      const detail = failedCancels.map(f => `#${f.id}: ${f.error}`).join('\n');
      const forceClose = await appConfirm(
        `เกิดข้อผิดพลาดในการคืนยอดการจองตั๋วร่าง (${failedCancels.length} รายการ):\n${detail}\n\nกด "ตกลง" หากต้องการบังคับปิดหน้าจอ (ระบบจะคงสถานะการจองไว้เพื่อตรวจสอบ)\nกด "ยกเลิก" เพื่ออยู่ต่อและลองใหม่`
      );
      if (!forceClose) {
        setError(`ไม่สามารถยกเลิกการจองตั๋วร่างได้: ${failedCancels.map(f => f.id).join(', ')} กรุณาลองใหม่อีกครั้ง`);
        return;
      }
    }
    onClose();
  }

  if (!isOpen) return null;
  if (initializing || initialError) return (
    <div role="status" className="p-6">
      {initialError || 'กำลังเปิดเอกสาร…'}
      {initialError && <button type="button" onClick={onClose} className="ml-3 text-blue-700">ปิดแล้วลองเปิดอีกครั้ง</button>}
    </div>
  );

  return (
    <>
      <div inert={submitting} aria-busy={submitting} className="flex-1 flex flex-col h-full bg-white relative w-full overflow-hidden max-w-full" data-testid="create-so-dialog">
        <div className="flex items-center justify-between px-4 py-1.5 border-b border-gray-100 bg-[#0C447C] text-white shrink-0">
          <div className="flex items-center gap-3 min-w-0 flex-wrap">
            <h2 className="text-sm sm:text-base font-bold flex items-center gap-1.5 shrink-0"><Truck size={18}/> {(activeTrip && !editSoId) ? 'เพิ่มบิลในทริป' : 'บิล'}</h2>
            <p className="hidden sm:block text-[11px] text-blue-200 truncate">{`ทะเบียนรถปัจจุบัน: ${truckPlate || 'ยังไม่ได้เลือกรถ'} | ชนิดรถ: ${selectedTruckType ? selectedTruckType.Name : 'ยังไม่ระบุ (รอคลังสินค้ายืนยัน)'} | วันที่: ${deliveryDate ? formatThaiDate(deliveryDate) : '-'} | จำนวน ${bills.length} บิล`}</p>
          </div>
          <button onClick={handleCloseModal} data-testid="btn-close-dialog" className="text-white/80 hover:text-white rounded-full p-1 hover:bg-white/10">
            <X size={18} />
          </button>
        </div>

        {/* TRUCK INFO BAR — compact single-row bar shared across all bills */}
        <div className="bg-white border-b border-gray-200 shrink-0 flex flex-col">
          <div 
            className="flex items-center justify-between px-4 py-1 bg-gray-50 border-b border-gray-100 cursor-pointer lg:hidden"
            onClick={() => setIsTruckInfoCollapsed(!isTruckInfoCollapsed)}
          >
            <div className="flex items-center gap-2">
              <Truck size={13} className="text-gray-500" />
              <span className="text-xs font-bold text-gray-700">
                เที่ยวรถ {truckPlate ? `[${truckPlate}]` : '[ยังไม่ได้เลือกรถ]'} ({bills.length} บิล)
              </span>
            </div>
            {isTruckInfoCollapsed ? <ChevronDown size={15} className="text-gray-400" /> : <ChevronUp size={15} className="text-gray-400" />}
          </div>
          
          <div className={`px-3 sm:px-4 py-1.5 transition-all overflow-hidden bg-gray-50/70 ${isTruckInfoCollapsed ? 'hidden lg:block' : 'block'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              {/* Left: Document & Schedule Info */}
              <div className="flex flex-wrap items-center gap-2 bg-white px-2.5 py-1 rounded-lg border border-blue-100 shadow-2xs">
                {userRole === 'ADMIN' && (
                  <div className="flex items-center gap-1.5">
                    <label className="text-[10px] font-bold text-amber-700 whitespace-nowrap">ทำรายการแทน:</label>
                    <select value={salesUserId} onChange={e => setSalesUserId(e.target.value)}
                      className="border border-amber-200 rounded px-1.5 py-0.5 text-xs bg-amber-50 text-amber-900 focus:ring-amber-500 focus:outline-none">
                      <option value="">-- เป็นตัวเอง --</option>
                      {salesUsers.map(u => <option key={u.Id} value={u.Id}>{u.DisplayName} ({u.Username})</option>)}
                    </select>
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <label className="text-[10px] font-bold text-gray-600 whitespace-nowrap">วันที่เอกสาร</label>
                  <ThaiDatePicker value={deliveryDate} onChange={setDeliveryDate} className="w-[130px] text-xs border border-gray-200 rounded px-2 py-0.5 focus:outline-none focus:ring-1 focus:ring-[#0C447C] bg-gray-50 focus:bg-white" />
                </div>
              </div>

              {/* Right: Pre-Sling, Load In Order, Multi-Customer Notice & Selected Truck Status */}
              <div className="flex flex-wrap items-center gap-1.5 bg-white px-2.5 py-1 rounded-lg border border-gray-200 shadow-2xs relative">
                <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 transition-colors border border-gray-200 rounded px-2 py-1 cursor-pointer" title="เงื่อนไข Pre-Sling แยกตามบิลที่กำลังเลือกอยู่">
                  <input
                    type="checkbox"
                    checked={Boolean(activeBill?.pSling)}
                    onChange={e => {
                      updateBillInfo(activeBillId, { pSling: e.target.checked });
                      setPSling(e.target.checked);
                    }}
                    className="h-3.5 w-3.5 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                  />
                  <span>Pre-Sling (บิลที่ {bills.findIndex(b => b.id === activeBillId) + 1})</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 transition-colors border border-gray-200 rounded px-2 py-1 cursor-pointer" title="เงื่อนไขขึ้นของตามลำดับของรถคันนี้">
                  <input
                    type="checkbox"
                    checked={loadInOrder}
                    onChange={e => handleToggleLoadInOrder(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                  />
                  <span>ขึ้นของตามลำดับ</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 transition-colors border border-gray-200 rounded px-2 py-1 cursor-pointer" title="เปิดเพื่อระบุน้ำหนักขึ้นตัวแม่และตัวลูกแยกตามรายการของบิลที่เลือก">
                  <input
                    type="checkbox"
                    data-testid="checkbox-split-specified"
                    checked={Boolean(activeBill?.splitSpecified)}
                    onChange={e => toggleBillSplitSpecified(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                  />
                  <span>ระบุน้ำหนักตัวแม่–ตัวลูก</span>
                </label>

                <div
                  data-testid="current-selected-truck-badge"
                  className={`inline-flex items-center gap-1.5 text-[11px] font-bold rounded px-2 py-1 border ${
                    truckPlate
                      ? 'bg-blue-50 text-[#0C447C] border-blue-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  <Truck size={13} className="shrink-0" />
                  <span>
                    รถที่เลือกปัจจุบัน:{' '}
                    <strong>{truckPlate || 'ยังไม่ได้เลือกรถ (กดปุ่ม "เลือกรถ" ที่ชื่อลูกค้า)'}</strong>
                    {selectedTruckType ? ` · ชนิดรถ: ${selectedTruckType.Name}` : (truckPlate ? ' · ชนิดรถ: ยังไม่ระบุ (รอคลังยืนยัน)' : '')}
                  </span>
                </div>

                {truckOnScaleInfo?.onScale && !noTruckRequired && !isControlTicketPlate(truckPlate) && (
                  <div
                    data-testid="truck-on-scale-soft-warning"
                    className="inline-flex items-center gap-1.5 text-[11px] font-bold rounded px-2 py-1 border border-amber-300 bg-amber-50 text-amber-900"
                    title="เปิดบิลต่อได้ แต่ระบบจะบันทึกเหตุการณ์เปิดบิลหลังรถเข้าตาชั่งเพื่อตรวจสอบ"
                  >
                    <AlertTriangle size={13} className="shrink-0 text-amber-600" />
                    <span>รถทะเบียนนี้มีรายการชั่งค้างอยู่บนตาชั่งแล้ว — สามารถเปิดบิลต่อได้ แต่จะบันทึกความผิดปกติไว้ตรวจสอบ (แนะนำให้เปิดบิลล่วงหน้าก่อนรถเข้าด่าน)</span>
                  </div>
                )}

                {(() => {
                  const shortages = (activeBill?.lines || [])
                    .filter(l => l.isGiveaway && !l.isBagGiveaway && !isFertilizerGiveawayLine(l))
                    .map(l => {
                      const matched = giveawayGoods.find(gw => String(gw.GoodID) === String(l.goodId));
                      if (!matched || matched.StockQty == null) return null;
                      const stockQty = Number(matched.StockQty || 0);
                      const reqQty = Number(l.qtyTon || 0);
                      if (stockQty <= 0 || reqQty > stockQty) {
                        return { name: matched.GoodName || l.goodName, stockQty, reqQty, unit: matched.UnitName || 'ชิ้น' };
                      }
                      return null;
                    })
                    .filter(Boolean) as { name: string; stockQty: number; reqQty: number; unit: string }[];
                  if (shortages.length === 0) return null;
                  return (
                    <div
                      data-testid="giveaway-stock-soft-warning"
                      className="inline-flex items-center gap-1.5 text-[11px] font-bold rounded px-2 py-1 border border-amber-300 bg-amber-50 text-amber-900"
                      title="ไม่บล็อกการบันทึก แต่กรุณาประสานคลังสินค้าก่อนจัดส่งของแถม"
                    >
                      <AlertTriangle size={13} className="shrink-0 text-amber-600" />
                      <span>
                        สต็อกคลัง WinSpeed ไม่พอ:{' '}
                        {shortages.map(s => `${s.name} (คลัง ${s.stockQty.toLocaleString()} / เลือก ${s.reqQty.toLocaleString()} ${s.unit})`).join(', ')}
                        {' '}— บันทึกต่อได้แต่กรุณาประสานคลัง
                      </span>
                    </div>
                  );
                })()}

                {multiCustSummary.requiresApproval && (
                  <div className="relative">
                    <button
                      type="button"
                      data-testid="multi-cust-policy-warning-badge"
                      onClick={() => setShowMultiCustAlertDetail(v => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded px-2 py-1 cursor-pointer transition-colors"
                      title="คลิกดูรายชื่อลูกค้าในทริปนี้"
                    >
                      <Users size={12} className="shrink-0 text-amber-700" />
                      <span>ลูกค้า {multiCustSummary.count} ราย (ต้องขออนุมัติก่อนยืนยัน)</span>
                      <Info size={11} className="shrink-0 opacity-75" />
                    </button>
                    {showMultiCustAlertDetail && (
                      <>
                        <div className="fixed inset-0 z-30" onClick={() => setShowMultiCustAlertDetail(false)} />
                        <div className="absolute right-0 top-full mt-1 z-40 w-72 rounded-xl border border-amber-200 bg-white p-2.5 shadow-xl text-xs space-y-1.5">
                          <div className="flex items-center justify-between font-bold text-amber-900 border-b border-amber-100 pb-1">
                            <span>นโยบายทริปหลายลูกค้า (ตั้งแต่ {minCustThreshold} รายขึ้นไป)</span>
                            <button type="button" onClick={() => setShowMultiCustAlertDetail(false)} className="text-gray-400 hover:text-gray-600"><X size={13} /></button>
                          </div>
                          <p className="text-[11px] text-gray-600">
                            ทริปนี้มีลูกค้าต่างรายกัน {multiCustSummary.count} ราย ระบบจะกำหนดให้ต้องส่งขออนุมัติทริปหลายลูกค้าในหน้าสรุปเที่ยวรถก่อนจึงจะกดยืนยันสั่งซื้อได้:
                          </p>
                          <ul className="space-y-1 max-h-36 overflow-y-auto">
                            {multiCustSummary.customers.map((c, idx) => (
                              <li key={idx} className="text-[11px] font-semibold text-[#0C447C] bg-blue-50 px-2 py-0.5 rounded">
                                [{c.code}] {c.name}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {(truckPlate || loadInOrder) && !truckTypeId && (
                  <span
                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5"
                    title='คำแนะนำ: กรุณาระบุชนิดรถในปุ่ม "เลือกรถ" (ถ้าทราบ) เพื่อให้สอดคล้องกับการขึ้นของตามลำดับ — หากไม่ทราบสามารถเว้นว่างไว้เพื่อให้ฝ่ายคลังสินค้ายืนยันได้'
                  >
                    <AlertTriangle size={11} className="shrink-0 text-amber-600" />
                    <span className="hidden 2xl:inline">แนะนำระบุชนิดรถในปุ่ม "เลือกรถ" (ถ้าทราบ)</span>
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* MOBILE SEGMENTED CONTROL */}
        <div className="lg:hidden flex border-b border-gray-200 bg-white shrink-0">
          <button 
            onClick={() => setMobileView('products')}
            className={`flex-1 py-2 sm:py-3 text-sm font-bold flex items-center justify-center gap-2 transition-colors border-b-2 ${mobileView === 'products' ? 'border-[#0C447C] text-[#0C447C]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
          >
            <Package size={16} /> เลือกสินค้า
          </button>
          <button 
            onClick={() => setMobileView('cart')}
            className={`flex-1 py-2 sm:py-3 text-sm font-bold flex items-center justify-center gap-2 transition-colors border-b-2 relative ${mobileView === 'cart' ? 'border-[#0C447C] text-[#0C447C]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
          >
            <ShoppingCart size={16} /> ตะกร้าบิล
            {totalCartItems > 0 && (
              <span className={`absolute top-2 right-1/4 translate-x-2 -translate-y-1 w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold text-white ${mobileView === 'cart' ? 'bg-[#0C447C]' : 'bg-red-500'}`}>
                {totalCartItems}
              </span>
            )}
          </button>
        </div>

        {/* MOBILE BILL TABS */}
        <div className="lg:hidden flex items-center px-2 sm:px-4 pt-1.5 sm:pt-3 border-b border-gray-200 bg-gray-50 overflow-x-auto scrollbar-hide shrink-0 w-full">
          {bills.map((b, i) => {
            const billTotal = b.lines.reduce((s, l) => s + (l.isControlTicketDrawn ? 0 : l.qtyTon * l.pricePerTon), 0);
            return (
            <div 
              key={b.id} 
              onClick={() => setActiveBillId(b.id)}
              className={`flex items-center gap-2 px-3 py-1.5 sm:px-4 sm:py-2 rounded-t-lg border-t border-x cursor-pointer transition-colors whitespace-nowrap ${
                activeBillId === b.id 
                  ? `bg-white border-gray-200 font-bold border-b-white ${b.isControlTicket ? 'text-purple-800' : 'text-[#0C447C]'}` 
                  : `bg-transparent border-transparent ${b.isControlTicket ? 'text-purple-500 hover:text-purple-700' : 'text-gray-500 hover:text-gray-800'}`
              }`}
              style={{ marginBottom: '-1px' }}
            >
              <FileText size={16} /> 
              <span>บิลที่ {i+1} ({b.soPrefix})</span>
              {b.isControlTicket && <span className="ml-1 text-[9px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-bold">ตั๋วคุม</span>}
              {b.pSling && <span className="ml-1 text-[9px] bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded font-bold">Pre-Sling</span>}
              <span className={`ml-1 text-[10px] px-1.5 py-0.5 rounded-full border tabular-nums ${billTotal > 0 ? 'bg-blue-100 text-blue-800 border-blue-200' : 'bg-amber-100 text-amber-800 border-amber-200'}`}>฿{formatMoney(billTotal)}</span>
              {!editSoId && (
                <X size={14} className="ml-2 text-gray-400 hover:text-red-500" onClick={(e) => { e.stopPropagation(); removeBill(b.id); }} />
              )}
            </div>
          )})}
          {!editSoId && (
            <button onClick={addNewBill} className="ml-2 px-3 py-2 text-sm text-blue-600 hover:text-blue-800 font-bold flex items-center gap-1 shrink-0">
              <Plus size={16} /> เพิ่มบิล
            </button>
          )}
        </div>

        <div className="flex-1 overflow-hidden bg-[#f9fafb]">
          <div className="grid grid-cols-1 lg:grid-cols-12 min-h-0 h-full">
            
            {/* LEFT PANEL: Bill Tabs & Items Picker */}
            <div className={`lg:col-span-8 flex-col border-r border-gray-200 bg-white flex-1 min-w-0 min-h-0 ${mobileView === 'products' ? 'flex' : 'hidden lg:flex'}`}>
              
              {/* PC Tabs */}
              <div className="hidden lg:flex items-center px-3 pt-1.5 border-b border-gray-200 bg-gray-50 overflow-x-auto scrollbar-hide w-full shrink-0">
                {bills.map((b, i) => {
                  const billTotal = b.lines.reduce((s, l) => s + (l.isControlTicketDrawn ? 0 : l.qtyTon * l.pricePerTon), 0);
                  return (
                    <div 
                      key={b.id} 
                      onClick={() => setActiveBillId(b.id)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-t-lg border-t border-x cursor-pointer transition-colors whitespace-nowrap text-xs ${
                        activeBillId === b.id 
                          ? `bg-white border-gray-200 font-bold border-b-white ${b.soPrefix === 'AI' || b.isControlTicket ? 'text-purple-800' : 'text-[#0C447C]'}` 
                          : `bg-transparent border-transparent ${b.soPrefix === 'AI' || b.isControlTicket ? 'text-purple-500 hover:text-purple-700' : 'text-gray-500 hover:text-gray-800'}`
                      }`}
                      style={{ marginBottom: '-1px' }}
                    >
                      <FileText size={14} /> 
                      <span>บิลที่ {i+1} {b.wfRef ? `(เลขที่: ${b.wfRef})` : `(${b.soPrefix})`}</span>
                      {b.isControlTicket && <span className="ml-0.5 text-[9px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-bold">ตั๋วคุม</span>}
                      {b.pSling && <span className="ml-0.5 text-[9px] bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded font-bold">Pre-Sling</span>}
                      <span className={`ml-0.5 text-[10px] px-1.5 py-0.5 rounded-full border tabular-nums ${billTotal > 0 ? 'bg-blue-100 text-blue-800 border-blue-200' : 'bg-amber-100 text-amber-800 border-amber-200'}`}>฿{formatMoney(billTotal)}</span>
                      {!editSoId && bills.length > 1 && (
                        <X size={13} className="ml-1 text-gray-400 hover:text-red-500" onClick={(e) => { e.stopPropagation(); removeBill(b.id); }} />
                      )}
                    </div>
                )})}
                {!editSoId && (
                  <button onClick={addNewBill} className="ml-2 px-2.5 py-1.5 text-xs text-blue-600 hover:text-blue-800 font-bold flex items-center gap-1">
                    <Plus size={14} /> เพิ่มบิลในรถคันนี้
                  </button>
                )}
              </div>

              {/* Product Picker */}
              <div className="p-2 sm:p-2.5 flex flex-col flex-1 overflow-hidden min-h-0">
                {goodsWarning && <div role="alert" className="mb-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">{goodsWarning}</div>}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 mb-2 shrink-0">
                  {/* Search Input */}
                  <div className="relative sm:w-64 shrink-0">
                    <input 
                      type="text" 
                      placeholder="ค้นหาสินค้า (ชื่อ, รหัส)..." 
                      value={goodSearch} 
                      onChange={e => setGoodSearch(e.target.value)}
                      className="border border-gray-200 rounded-lg pl-7 pr-7 py-1 text-xs w-full focus:ring-1 focus:ring-[#0C447C] outline-none"
                    />
                    <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                    {goodSearch && (
                      <button 
                        onClick={() => setGoodSearch('')} 
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 p-0.5"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  {/* Category Filter */}
                  <div className="flex flex-wrap items-center gap-1 flex-1">
                    {categories.map(cat => (
                      <button
                        key={cat}
                        onClick={() => { setActiveTab(cat); setCurrentPage(1); }}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap flex items-center gap-1 transition-all ${
                          activeTab === cat 
                            ? 'bg-[#0C447C] text-white shadow-2xs' 
                            : cat === HISTORY_TAB
                            ? 'bg-blue-50 text-[#0C447C] hover:bg-blue-100 border border-blue-200'
                            : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                        }`}
                      >
                        {cat === HISTORY_TAB && <Sparkles size={11} className={activeTab === cat ? 'text-amber-300' : 'text-[#0C447C]'} />}
                        <span>{getTabLabel(cat)}</span>
                        {cat === HISTORY_TAB && customerTopGoods.length > 0 && (
                          <span className={`text-[9px] px-1 py-0.2 rounded-full font-black ${
                            activeTab === cat ? 'bg-white/20 text-white' : 'bg-blue-200 text-[#0C447C]'
                          }`}>
                            {customerTopGoods.length}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>

                {activeTab === HISTORY_TAB && customerTopGoods.length === 0 && (
                  <div className="py-10 text-center text-gray-500 bg-white rounded-2xl border border-dashed border-gray-200 p-5 my-2">
                    <Sparkles size={28} className="mx-auto text-blue-400 mb-2" />
                    <div className="font-bold text-gray-700 text-sm">
                      {!activeBill?.custId ? 'กรุณาเลือกลูกค้าประจำบิลนี้ก่อน' : 'ไม่พบประวัติการสั่งซื้อของลูกค้ารายนี้'}
                    </div>
                    <p className="text-xs text-gray-400 mt-1">
                      {!activeBill?.custId ? 'เลือกลูกค้าที่แผงขวาเพื่อดูสินค้าที่เคยสั่งซื้อ' : 'สามารถเลือกสินค้าได้จากแท็บ "ทั้งหมด" หรือหมวดหมู่อื่นๆ'}
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveTab(ALL_GOODS_TAB)}
                      className="mt-3 px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-lg"
                    >
                      ดูสินค้าทั้งหมด →
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 flex-1 content-start overflow-y-auto scrollbar-hide pb-1">
                  {paginatedGoods.map(g => {
                    const pObj = priceObj(g.GoodID);
                    const epObj = effectivePriceObj(g.GoodID);
                    const bestP = getBestPrice(g.GoodID);
                    const net = bestP.price || pObj?.GoodPriceNet || 0;
                    const isExpired = pObj?.IsExpired === 1;
                    const isRegionalGiveaway = g.GoodGroupName === GIVEAWAY_GROUP;
                    const isBagGiveaway = g.GoodGroupName === BAG_GIVEAWAY_GROUP;
                    const isGiveaway = isRegionalGiveaway || isBagGiveaway;
                    const inCart = activeBill?.lines.some(l => l.goodId === g.GoodID && l.isGiveaway === isGiveaway);
                    const suspended = isSuspended(g.GoodID);
                    const discontinuing = epObj?.LineStatus === 'DISCONTINUING';
                    return (
                      <button
                        key={goodListKey(g)}
                        data-testid={`card-good-${g.GoodID}`}
                        onClick={() => addGoodToActiveBill(g)}
                        disabled={suspended}
                        className={`text-left p-2 rounded-xl border transition-all flex items-stretch gap-2 min-h-[112px] ${
                          suspended
                            ? 'border-red-200 bg-red-50/70 opacity-60 cursor-not-allowed'
                            : inCart 
                            ? 'border-blue-300 bg-blue-50 shadow-2xs' 
                            : isRegionalGiveaway && (g.RemainingQty || 0) <= 0
                              ? 'border-red-200 bg-red-50 hover:border-red-300 hover:bg-red-100'
                              : isBagGiveaway
                                ? 'border-teal-200 bg-teal-50/50 hover:border-teal-300 hover:bg-teal-50'
                                : 'border-gray-100 bg-gray-50 hover:border-gray-200 hover:bg-white'
                        }`}
                      >
                        {g.ImageUrl && (
                          <div className="w-[62px] xl:w-[70px] self-stretch rounded-lg bg-white border border-gray-100 flex items-center justify-center p-1 shrink-0 overflow-hidden shadow-2xs">
                            <img
                              src={g.ImageUrl}
                              alt={g.GoodName}
                              className="w-full h-full max-h-[110px] object-contain"
                            />
                          </div>
                        )}
                        <div className="min-w-0 flex-1 flex flex-col justify-between py-0.5">
                          <div>
                            <div className="text-xs sm:text-[13px] font-bold text-[#0C447C] line-clamp-2 leading-snug mb-1" title={g.GoodName}>{g.GoodName}</div>
                            <div className="flex flex-wrap items-center gap-1 mb-1">
                              {suspended && (
                                <span className="text-[10px] font-bold text-red-600 bg-red-100 px-1.5 py-0.2 rounded">⛔ งดขาย</span>
                              )}
                              {discontinuing && !suspended && (
                                <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-1.5 py-0.2 rounded">⚠ กำลังยกเลิก</span>
                              )}
                              {(() => {
                                 const atp = atpOfGood(g);
                                 if (!atp || isGiveaway) return null;
                                 if (atp.state === 'UNKNOWN') {
                                   return <span className="text-[10px] text-gray-500" title={atp.stateReason || undefined}>❓ คลังไม่ชัดเจน</span>;
                                 }
                                 if (atp.state === 'FULLY_READY') {
                                   return <span className="text-[10px] text-emerald-600 font-bold">✅ พร้อมจ่าย {atp.totalAvailable} ตัน</span>;
                                 }
                                 if (atp.state === 'OUT_OF_STOCK') {
                                   return <span className="text-[10px] text-red-600 font-bold">⛔ ไม่มีของในคลัง</span>;
                                 }
                                 return (
                                   <span
                                     className="text-[10px] text-red-600 font-bold truncate"
                                     title={`ยอดจองเกินของที่มี (มี ${atp.totalOnHand} ตัน / จอง ${atp.unallocatedDemand} ตัน)${atp.stateReason ? ` · ${atp.stateReason}` : ''}`}
                                   >
                                     ⏳ จองเกิน (มี {atp.totalOnHand} / จอง {atp.unallocatedDemand}t)
                                   </span>
                                 );
                              })()}
                            </div>
                            {topGoodRank.has(String(g.GoodID)) && (
                              <div className="inline-flex items-center gap-1 bg-amber-50 text-amber-800 border border-amber-200 px-1.5 py-0.2 rounded text-[9px] font-bold mb-1">
                                <Sparkles size={9} className="text-amber-600 shrink-0" />
                                <span className="truncate">เคยซื้อ {topGoodRank.get(String(g.GoodID))!.item.TotalQty.toLocaleString()} {isGiveaway ? (g.UnitName || 'ชิ้น') : 't'} ({topGoodRank.get(String(g.GoodID))!.item.OrderCount} ครั้ง)</span>
                              </div>
                            )}
                          </div>

                          {!isGiveaway ? (() => {
                            const announcedPrice = epObj?.StandardPrice != null
                              ? Number(epObj.StandardPrice)
                              : Number(g.SetPrice || g.GoodPrice1 || g.GoodPrice || 0);
                            const effectiveNet = net > 0 && !isExpired ? Number(net) : 0;
                            const primaryPrice = (bestP.source === 'special' && effectiveNet > 0)
                              ? effectiveNet
                              : (announcedPrice > 0 ? announcedPrice : effectiveNet);
                            return (
                              <div>
                                <div className="flex items-baseline gap-1.5 flex-wrap">
                                  {primaryPrice > 0 ? (
                                    <>
                                      <span className="text-base sm:text-lg font-black text-[#0C447C] leading-none tabular-nums">
                                        ฿{formatMoney(primaryPrice)}
                                      </span>
                                      <span className="text-[10px] text-gray-500 font-semibold">/ตัน</span>
                                      {bestP.source === 'special' && effectiveNet > 0 && (
                                        <span className="text-[9px] px-1.5 py-0.2 rounded bg-purple-100 text-purple-700 font-bold">พิเศษ</span>
                                      )}
                                      {announcedPrice > 0 && effectiveNet > 0 && announcedPrice !== effectiveNet && (
                                        <span className="text-[10px] text-gray-400 line-through tabular-nums">
                                          ฿{formatMoney(announcedPrice)}
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <span className="text-sm font-bold text-gray-400">-</span>
                                  )}
                                </div>
                                <div className="text-[9px] text-gray-400 mt-0.5">{g.BagPerTon} กระสอบ/ตัน · {g.WeightKgPerBag}kg</div>
                              </div>
                            );
                          })() : isBagGiveaway ? (
                            <div>
                              <div className="text-[11px] font-bold text-teal-700">
                                แถมกระสอบ · ไม่หักโควต้า
                              </div>
                              <div className="text-[9px] text-gray-500 mt-0.5">หน่วยนับ: {g.UnitName || 'ใบ'} · ไม่ต้องขออนุมัติ</div>
                            </div>
                          ) : (() => {
                            const personalNet = resolveGiveawayPersonalNet(g);
                            const centralNet = resolveGiveawayCentralNet(g);
                            const centralEmpty = centralNet != null && centralNet <= 0;
                            return (
                              <div>
                                <div className={`text-[11px] font-bold ${centralEmpty ? 'text-red-600' : personalNet > 0 ? 'text-emerald-600' : 'text-amber-600'}`}>
                                  โควต้าสุทธิ: {personalNet.toLocaleString()} {g.UnitName || 'ชิ้น'}
                                </div>
                                {centralNet != null && (
                                  <div
                                    className={`text-[10px] font-semibold mt-0.5 ${centralEmpty ? 'text-red-600' : centralNet < personalNet ? 'text-amber-600' : 'text-slate-600'}`}
                                    title={g.StockQty != null ? `คลัง WinSpeed: ${Number(g.StockQty).toLocaleString()} · APP รอตัด: ${Number(g.UnmatchedAppQty || 0).toLocaleString()} · Draft ค้าง: ${Number(g.OpenDraftQty || 0).toLocaleString()}` : undefined}
                                  >
                                    สต็อคกลางสุทธิ: {centralNet.toLocaleString()} {g.UnitName || 'ชิ้น'}
                                  </div>
                                )}
                                <div className="text-[9px] text-gray-400 mt-0.5">หน่วยนับ: {g.UnitName || 'ชิ้น'}</div>
                              </div>
                            );
                          })()}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                  <div className="mt-1.5 pt-1.5 border-t border-gray-100 shrink-0">
                    <Pagination
                      compact
                      page={currentPage}
                      total={filteredGoods.length}
                      pageSize={itemsPerPage}
                      onPageChange={setCurrentPage}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT PANEL: Active Bill Lines (Compact View — shows 5+ items) */}
            <div className={`lg:col-span-4 p-2 flex-col overflow-hidden bg-[#f9fafb] min-h-0 ${mobileView === 'cart' ? 'flex' : 'hidden lg:flex'}`}>

              {/* Active Bill Config */}
              <div className="bg-white p-2.5 rounded-xl border border-blue-200 shadow-sm border-t-4 border-t-[#0C447C] flex flex-col flex-1 min-h-0 overflow-hidden">
                <div className="flex flex-col gap-1.5 mb-2 pb-2 border-b border-gray-100 shrink-0">
                  <div className="flex items-center justify-between gap-1 flex-wrap">
                    <h3 className="font-bold text-[#0C447C] text-xs sm:text-sm truncate">
                      รายการในบิล {activeBill?.wfRef ? `(เลขที่: ${activeBill?.wfRef})` : activeBill?.soPrefix}
                    </h3>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => {
                          if (!activeBill?.custId) {
                            setError('กรุณาเลือกลูกค้าประจำบิลนี้ก่อนเลือกใช้ตั๋วปุ๋ย');
                            return;
                          }
                          setIsCouponPickerOpen(true);
                        }}
                        className="flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-[#0C447C] hover:bg-blue-100 transition-colors"
                        data-testid="btn-open-coupon-picker"
                        title="เลือกใช้ตั๋วปุ๋ยที่มีสิทธิ์สำหรับลูกค้ารายนี้"
                      >
                        <Ticket size={12} className="text-blue-600" />
                        <span>ใช้ตั๋วปุ๋ย</span>
                      </button>
                      {rebatePoolOn && can('rebate.ticket-redeem') && !editingNative && (
                        <button
                          type="button"
                          onClick={() => {
                            if (!activeBill?.custId) { setError('กรุณาเลือกลูกค้าประจำบิลนี้ก่อนใช้ตั๋ว Rebate'); return; }
                            setIsRebateTicketPickerOpen(true);
                          }}
                          className="flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100 transition-colors"
                          data-testid="btn-open-rebate-ticket-picker"
                          title="ใช้ตั๋ว Rebate ของลูกค้ารายนี้เป็นบรรทัดสินค้าราคา 0"
                        >
                          <Ticket size={12} className="text-emerald-600" />
                          <span>ใช้ตั๋ว Rebate</span>
                        </button>
                      )}
                      {(() => {
                        const matchedCustForPrefix = activeBill?.custId
                          ? customers.find(c => String(c.CustID) === String(activeBill.custId))
                          : undefined;
                        const activeCustBillType = resolveCustomerBillType(matchedCustForPrefix || activeBill);
                        const isBillPrefixLocked = Boolean(
                          activeBill?.isPromoZeroControlTicket ||
                          (activeCustBillType.locked &&
                            activeCustBillType.defaultBillPrefix &&
                            !activeBill?.isControlTicket)
                        );
                        return (
                          <div className="flex items-center gap-1 flex-wrap">
                            <span className="text-[10px] text-gray-500 font-bold">ประเภทบิล</span>
                            <div
                              className="inline-flex items-center gap-1"
                              title={
                                activeBill?.isPromoZeroControlTicket
                                  ? 'ตั๋วคุมส่งเสริมการขาย (0 บาท) กำหนดให้ใช้เล่ม K'
                                  : isBillPrefixLocked
                                    ? `กำหนดอัตโนมัติตามประเภทลูกค้า (${activeCustBillType.custTypeName || `บัญชี-(${activeCustBillType.defaultBillPrefix})`})`
                                    : 'เลือกประเภทบิล (I หรือ K)'
                              }
                            >
                              <select
                                data-testid="select-bill-prefix"
                                value={activeBill?.soPrefix}
                                disabled={isBillPrefixLocked}
                                onChange={e => updateBillInfo(activeBillId, { soPrefix: e.target.value as SOPrefix })}
                                className={`border rounded text-[11px] px-1.5 py-0.5 font-bold ${
                                  isBillPrefixLocked
                                    ? 'bg-blue-50/70 text-[#0C447C] border-blue-200 cursor-not-allowed'
                                    : 'border-gray-200 bg-gray-50'
                                }`}
                              >
                                <option value="I">I - บัญชี 1</option>
                                <option value="K">K - บัญชี 2</option>
                              </select>
                              {isBillPrefixLocked && (
                                <span
                                  data-testid="bill-prefix-locked-badge"
                                  className="inline-flex items-center gap-0.5 text-[10px] font-bold text-[#0C447C] bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5"
                                >
                                  <Lock size={9} />
                                  <span>{activeBill?.isPromoZeroControlTicket ? 'บังคับเล่ม K' : (activeCustBillType.custTypeName || `บัญชี-(${activeCustBillType.defaultBillPrefix})`)}</span>
                                </span>
                              )}
                              {!isBillPrefixLocked && activeCustBillType.custTypeName && (
                                <span className="text-[10px] font-medium text-gray-500 bg-gray-100 border border-gray-200 rounded px-1.5 py-0.5">
                                  {activeCustBillType.custTypeName} (เลือกได้)
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                      {can('so.control-ticket') && (
                        <label className="flex items-center gap-1 text-[10px] text-gray-500 font-bold cursor-pointer hover:text-amber-600 transition-colors" title="ติ๊กเพื่อระบุว่าบิลนี้เป็นตั๋วคุม (ไม่ต้องใช้ทะเบียนรถ)">
                          <input type="checkbox" checked={!!activeBill?.isControlTicket} onChange={e => updateBillInfo(activeBillId, { isControlTicket: e.target.checked })} className="w-3 h-3 accent-amber-500" />
                          เป็นตั๋วคุม
                        </label>
                      )}
                      {!editingNative && (
                        <label
                          className={`flex items-center gap-1 text-[10px] font-bold cursor-pointer px-1.5 py-0.5 rounded border transition-colors ${
                            activeBill?.isPromoZeroControlTicket
                              ? 'bg-purple-50 text-purple-800 border-purple-300'
                              : 'text-gray-600 border-gray-200 hover:text-purple-700 hover:border-purple-200'
                          }`}
                          title="ติ๊กเพื่อเปิดใบสั่งจองตั๋วคุมส่งเสริมการขาย ราคา 0 บาท (เล่ม K)"
                        >
                          <input
                            type="checkbox"
                            data-testid="toggle-promo-zero-control-ticket"
                            checked={!!activeBill?.isPromoZeroControlTicket}
                            onChange={e => updateBillInfo(activeBillId, { isPromoZeroControlTicket: e.target.checked })}
                            className="w-3 h-3 accent-purple-600"
                          />
                          ตั๋วคุมส่งเสริมการขาย (0 บาท)
                        </label>
                      )}
                    </div>
                  </div>
                  {activeBill?.isPromoZeroControlTicket && (
                    <div className="rounded-lg border border-purple-200 bg-purple-50/70 px-2 py-1.5 space-y-1.5 text-[11px]">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold text-purple-900 whitespace-nowrap">ประเภทตั๋วคุม:</span>
                        <select
                          data-testid="select-promo-control-ticket-preset"
                          value={
                            !promoCustomPlateOpen && PROMO_CONTROL_TICKET_PRESETS.includes(truckPlate as (typeof PROMO_CONTROL_TICKET_PRESETS)[number])
                              ? truckPlate
                              : '__CUSTOM__'
                          }
                          onChange={e => {
                            const val = e.target.value;
                            if (val === '__CUSTOM__') {
                              setPromoCustomPlateOpen(true);
                              if (!isControlTicketPlate(truckPlate)) {
                                setTruckPlate('ตั๋วคุม (');
                              }
                            } else {
                              setPromoCustomPlateOpen(false);
                              setTruckPlate(val);
                            }
                          }}
                          className="flex-1 min-w-[180px] border border-purple-300 rounded px-2 py-0.5 text-[11px] font-bold bg-white text-purple-900"
                        >
                          {PROMO_CONTROL_TICKET_PRESETS.map(preset => (
                            <option key={preset} value={preset}>{preset}</option>
                          ))}
                          <option value="__CUSTOM__">กำหนดเอง...</option>
                        </select>
                      </div>
                      {(promoCustomPlateOpen || !PROMO_CONTROL_TICKET_PRESETS.includes(truckPlate as (typeof PROMO_CONTROL_TICKET_PRESETS)[number])) && (
                        <input
                          type="text"
                          data-testid="input-promo-control-ticket-custom"
                          maxLength={100}
                          value={truckPlate}
                          onChange={e => setTruckPlate(e.target.value)}
                          placeholder="ระบุข้อความตั๋วคุม เช่น ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)"
                          className="w-full border border-purple-300 rounded px-2 py-1 text-[11px] font-semibold bg-white text-purple-950"
                        />
                      )}
                      {!can('so.control-ticket') && (
                        <div className="flex items-center gap-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                          <Info size={12} className="shrink-0 text-amber-600" />
                          <span>บันทึกร่างได้ — การยืนยันออกตั๋วคุมต้องให้ผู้มีสิทธิ์ (Counter Sale / ผู้จัดการ) เป็นผู้กดยืนยัน</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Customer and Credit for this Bill — Compact 1-Row */}
                  <div className="flex items-center gap-1.5 bg-blue-50/50 px-2 py-1 rounded-lg border border-blue-100">
                    <div className="flex-1 min-w-0 relative">
                      {activeBill?.custId ? (() => {
                        const matchedCust = customers.find(c => String(c.CustID) === String(activeBill.custId));
                        const displayCustCode = activeBill.custCode || matchedCust?.CustCode || activeBill.custId;
                        const displayCustName = activeBill.custName || matchedCust?.CustName || activeBill.custId;
                        return (
                        <div className="flex items-center justify-between bg-white border border-blue-200 rounded-md px-2 py-0.5 text-xs text-[#0C447C] font-semibold gap-1.5 min-w-0 overflow-hidden">
                          <span className="truncate" title={`[${displayCustCode}] ${displayCustName}`}>
                            [{displayCustCode}] {displayCustName}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0 min-w-0">
                            <button
                              type="button"
                              onClick={() => {
                                updateBillInfo(activeBillId, {
                                  custId: undefined,
                                  custCode: undefined,
                                  custName: undefined,
                                  custTypeId: null,
                                  custTypeCode: null,
                                  custTypeName: null,
                                  defaultBillPrefix: null,
                                });
                                setBillCustSearch('');
                                setIsBillCustOpen(true);
                              }}
                              className="text-[10px] text-blue-600 hover:text-red-600 underline font-normal shrink-0 whitespace-nowrap"
                            >
                              เปลี่ยนลูกค้า
                            </button>
                            <button
                              type="button"
                              data-testid="btn-customer-truck-picker"
                              onClick={() => {
                                setCustomerTrucks([]);
                                setNewTruckPlateInput('');
                                setTruckPickerOpen(true);
                                setLoadingTrucks(true);
                                fetchTruckPlates(activeBill.custId!)
                                  .then(plates => setCustomerTrucks(plates || []))
                                  .catch(() => setCustomerTrucks([]))
                                  .finally(() => setLoadingTrucks(false));
                              }}
                              className={`flex items-center gap-1 px-1.5 py-0.5 rounded font-bold text-[10px] border transition-colors min-w-0 max-w-[180px] sm:max-w-[220px] cursor-pointer ${
                                truckPlate
                                  ? 'bg-blue-100 hover:bg-blue-200 text-[#0C447C] border-blue-300'
                                  : 'bg-amber-100 hover:bg-amber-200 text-amber-900 border-amber-300'
                              }`}
                              title={
                                truckPlate
                                  ? `เลือกรถ (${truckPlate}${selectedTruckType ? ` · ${selectedTruckType.Name}` : ''})`
                                  : 'เลือกรถที่ลูกค้ารายนี้เคยใช้ขนส่ง (หรือระบุคันใหม่)'
                              }
                            >
                              <Truck size={11} className={`shrink-0 ${truckPlate ? 'text-[#0C447C]' : 'text-amber-700'}`} />
                              <span className="truncate">
                                {truckPlate
                                  ? `เลือกรถ (${truckPlate}${selectedTruckType ? ` · ${selectedTruckType.Name}` : ''})`
                                  : 'เลือกรถ'}
                              </span>
                            </button>
                          </div>
                        </div>
                        );
                      })() : (
                        <div className="relative">
                          <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
                          <input
                            type="text"
                            value={billCustSearch}
                            onChange={e => {
                              setBillCustSearch(e.target.value);
                              setIsBillCustOpen(true);
                            }}
                            onFocus={() => setIsBillCustOpen(true)}
                            placeholder="เลือกลูกค้าประจำบิลนี้ * (ค้นหารหัสหรือชื่อ)..."
                            className="w-full border border-gray-200 rounded-md pl-7 pr-2 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C] bg-white"
                          />
                          {isBillCustOpen && (
                            <>
                              <div className="fixed inset-0 z-30" onClick={() => setIsBillCustOpen(false)} />
                              <div className="absolute z-40 left-0 right-0 top-full mt-1 bg-white border border-gray-200 rounded-lg shadow-xl max-h-48 overflow-y-auto">
                                {customers
                                  .filter(c => !billCustSearch || String(c.CustCode || '').toLowerCase().includes(billCustSearch.toLowerCase()) || String(c.CustID || '').toLowerCase().includes(billCustSearch.toLowerCase()) || String(c.CustName || '').toLowerCase().includes(billCustSearch.toLowerCase()))
                                  .slice(0, 30)
                                  .map(c => {
                                    const custBillType = resolveCustomerBillType(c);
                                    return (
                                    <div
                                      key={c.CustID}
                                      className="px-3 py-1.5 text-xs hover:bg-blue-50 cursor-pointer border-b border-gray-50 last:border-0 flex justify-between items-center gap-2"
                                      onClick={() => {
                                        updateBillInfo(activeBillId, {
                                          custId: c.CustID,
                                          custCode: c.CustCode,
                                          custName: c.CustName,
                                          custTypeId: c.CustTypeID ?? null,
                                          custTypeCode: c.CustTypeCode ?? null,
                                          custTypeName: c.CustTypeName ?? null,
                                          defaultBillPrefix: custBillType.defaultBillPrefix,
                                          ...(custBillType.locked && custBillType.defaultBillPrefix && !activeBill?.isControlTicket && !activeBill?.isPromoZeroControlTicket
                                            ? { soPrefix: custBillType.defaultBillPrefix }
                                            : {}),
                                          creditDays: c.CreditDays !== undefined && c.CreditDays !== null ? c.CreditDays : activeBill?.creditDays
                                        });
                                        setBillCustSearch('');
                                        setIsBillCustOpen(false);
                                      }}
                                    >
                                      <div className="min-w-0">
                                        <div className="font-bold text-[#0C447C] truncate">{c.CustName}</div>
                                        <div className="text-[10px] text-gray-400 flex items-center gap-1.5">
                                          <span>{c.CustCode || c.CustID}</span>
                                          {custBillType.custTypeName && (
                                            <span className={`px-1 rounded font-semibold ${
                                              custBillType.locked
                                                ? 'bg-blue-50 text-[#0C447C]'
                                                : 'bg-gray-100 text-gray-600'
                                            }`}>
                                              {custBillType.custTypeName}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                      <div className={`text-[10px] font-medium shrink-0 ${c.CreditDays === 0 ? 'text-emerald-700' : 'text-gray-500'}`}>
                                        {c.CreditDays === 0 ? 'เงินสด (0 วัน)' : `เครดิต ${c.CreditDays ?? 60} วัน`}
                                      </div>
                                    </div>
                                    );
                                  })}
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="shrink-0 flex items-center gap-1">
                      <span className="text-[10px] text-gray-600 font-bold whitespace-nowrap">เครดิต(วัน):</span>
                      <input
                        type="number"
                        min="0"
                        value={activeBill?.creditDays !== undefined ? activeBill.creditDays : ''}
                        onChange={e => updateBillInfo(activeBillId, { creditDays: e.target.value !== '' ? Math.max(0, Number(e.target.value)) : 0 })}
                        className={`border rounded text-xs px-1.5 py-0.5 font-bold bg-white w-12 text-center focus:ring-1 outline-none ${
                          activeBill?.creditDays != null && activeBill.creditDays > (creditStatus?.maxPolicyAgingDays ?? 90)
                            ? 'border-red-500 text-red-700 bg-red-50 focus:ring-red-400'
                            : 'border-gray-200 focus:ring-[#0C447C]'
                        }`}
                        placeholder="0"
                      />
                      {activeBill?.creditDays != null && activeBill.creditDays > (creditStatus?.maxPolicyAgingDays ?? 90) && (
                        <span className="text-[9px] font-bold text-red-600 whitespace-nowrap">
                          เกิน {creditStatus?.maxPolicyAgingDays ?? 90}d
                        </span>
                      )}
                    </div>
                  </div>

                  {canSeeRebate && activeBill?.custId && rebateBalance?.customerId === currentBillCustId && (
                    <div role="status" className="rounded-md border border-blue-100 bg-blue-50 px-2 py-0.5 text-[11px] text-[#0C447C] truncate">
                      {rebateBalance.status === 'loading' && 'กำลังตรวจยอด Rebate ของลูกค้า...'}
                      {rebateBalance.status === 'error' && 'ตรวจยอด Rebate ไม่สำเร็จ กรุณาตรวจสอบอีกครั้งก่อนขอใช้'}
                      {rebateBalance.status === 'ready' && <>
                        {rebateBalance.source === 'shipment' ? 'ยอด Rebate จากการขนส่ง:' : 'ยอดตามระบบเดิม:'} <strong>฿{rebateBalance.amount!.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                        <span className="ml-1 text-gray-600">{rebateBalance.source === 'shipment' ? '· การขอใช้ต้องผ่านการตรวจสิทธิ์และสถานะตั๋ว' : '· ยังไม่ใช่ยอดจากระบบ Rebate ใหม่'}</span>
                      </>}
                    </div>
                  )}

                  {!canSeeRebate && activeBill?.custId && rebateAvailability?.customerId===currentBillCustId && (
                    <div role="status" className="rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] text-[#0C447C] truncate">
                      {rebateAvailability.status==='loading'&&'กำลังตรวจสิทธิ์ Rebate ของลูกค้า...'}
                      {rebateAvailability.status==='available'&&'ลูกค้ามี Rebate พร้อมยื่นคำขอใช้ตามสิทธิ์'}
                      {rebateAvailability.status==='none'&&'ไม่มียอด Rebate ที่พร้อมยื่นคำขอในขณะนี้'}
                      {rebateAvailability.status==='unavailable'&&'ยังตรวจสิทธิ์ Rebate ของลูกค้าไม่ได้ กรุณาตรวจสอบอีกครั้ง'}
                    </div>
                  )}

                  {/* Live Credit Limit & Aging Badge / Warning / Strict Blocker */}
                  {activeBill?.custId && (
                    <>
                      <CustomerCreditAlertBanner creditStatus={creditStatus} loading={creditLoading || creditSnapshot.signature !== custCreditSignature} />
                      {activeCreditFailed && !creditLoading && <div role="alert" className="mt-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] text-amber-900">ตรวจสอบเครดิตไม่ได้ กรุณาลองใหม่ก่อนบันทึก <button type="button" className="font-bold underline" onClick={() => setCreditRetry(value => value + 1)}>ลองตรวจอีกครั้ง</button></div>}
                      {attributionPreview?.custId === String(currentBillCustId) &&
                        attributionPreview.data &&
                        (attributionPreview.data.isFallback || attributionPreview.data.isOverAccessAs || attributionPreview.data.isUnresolved) &&
                        attributionPreview.data.warningMessage && (
                        <div
                          role="status"
                          data-testid="so-sales-attribution-banner"
                          className={`mt-1 rounded-md border px-2 py-1 text-[11px] leading-snug flex items-start gap-1.5 ${
                            attributionPreview.data.isUnresolved
                              ? 'border-amber-300 bg-amber-50 text-amber-900'
                              : 'border-blue-200 bg-blue-50 text-[#0C447C]'
                          }`}
                        >
                          <Info size={13} className="shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">{attributionPreview.data.warningMessage}</div>
                            <div className="mt-0.5 text-[10px] opacity-85">
                              WinSpeed: <strong>{attributionPreview.data.resolvedSalesName || 'ไม่พบใน EMSales'}</strong>
                              {attributionPreview.data.customerPrimarySalesName ? ` · ประจำลูกค้า: ${attributionPreview.data.customerPrimarySalesName}` : ''}
                              {attributionPreview.data.effectiveDisplayName ? ` · ทำรายการ: ${attributionPreview.data.effectiveDisplayName}` : ''}
                              {attributionPreview.data.actorDisplayName && attributionPreview.data.actorUserId !== attributionPreview.data.effectiveUserId ? ` (โดย ${attributionPreview.data.actorDisplayName})` : ''}
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {activeBill?.lines.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-gray-400">
                    <Package size={28} className="mb-1.5 opacity-50"/>
                    <p className="text-xs">ยังไม่มีสินค้าในบิลนี้</p>
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-1">
                    {(() => {
                      const billLines = activeBill?.lines || [];
                      const saleLineCount = billLines.filter(x => !x.isGiveaway || isFertilizerGiveawayLine(x)).length;
                      let saleRunningSeq = 0;
                      return billLines.map((l, lineIdx) => {
                      const good = goods.find(g => g.GoodID === l.goodId);
                      const isFertGw = isFertilizerGiveawayLine(l, good);
                      const isPieceGw = Boolean(l.isGiveaway && !isFertGw);
                      const saleOrdinal = isPieceGw ? 0 : ++saleRunningSeq;
                      const level = priceLevels[l.tempId];
                      const priceBand = getPriceBand(level, priceStep);
                      const shortfall = l.isGiveaway ? null : stockShortfall(good);
                      const isNormalPriced = !l.isControlTicketDrawn && !l.isCouponDrawn && !l.isRebateTicket && !l.isGiveaway;
                      const isBelowThreshold = isNormalPriced && Boolean(belowThresholdMap[l.tempId]);
                      const isMissingCost = isNormalPriced && Boolean(missingCostMap[l.tempId]);
                      const hasPriceNotice = isNormalPriced && Boolean(priceBand.label);

                      // Collect all details for the clickable alert icon popover
                      const alertDetails: { type: 'danger' | 'warn' | 'info'; text: string }[] = [];
                      if (shortfall) {
                        alertDetails.push({
                          type: 'warn',
                          text: `สต๊อกไม่พอ: ต้องการ ${shortfall.requested} ตัน พร้อมจ่าย ${shortfall.available} ตัน (ขาด ${shortfall.short} ตัน) ยังออกบิลได้ แต่ควรแจ้งคลัง`,
                        });
                      }
                      if (isBelowThreshold) {
                        alertDetails.push({
                          type: 'danger',
                          text: 'ไม่อยู่ในเกณฑ์ที่บริษัทกำหนด กรุณาตรวจสอบและแก้ไขราคา',
                        });
                      } else if (hasPriceNotice) {
                        alertDetails.push({
                          type: level === 'RED' || level === 'OFF_STEP' ? 'danger' : (level === 'YELLOW' || level === 'EXEC_APPROVAL' || level === 'NONE') ? 'warn' : 'info',
                          text: `สถานะราคา: ${priceBand.label}`,
                        });
                      }
                      if (isMissingCost) {
                        alertDetails.push({
                          type: 'warn',
                          text: 'ยังตรวจเกณฑ์ราคาของรายการนี้ไม่ได้ สามารถดำเนินการต่อได้',
                        });
                      }

                      // Determine concise primary pill label + color
                      const primaryAlertLabel = isBelowThreshold
                        ? 'ราคาต่ำกว่าเกณฑ์'
                        : (level === 'RED' || level === 'OFF_STEP' || level === 'YELLOW' || level === 'EXEC_APPROVAL' || level === 'NONE')
                          ? priceBand.shortLabel
                          : shortfall
                            ? `สต๊อกขาด ${shortfall.short}t`
                            : isMissingCost
                              ? 'รอตรวจเกณฑ์'
                              : priceBand.shortLabel || 'ข้อมูล';
                      const hasDangerAlert = alertDetails.some(a => a.type === 'danger');
                      const hasWarnAlert = alertDetails.some(a => a.type === 'warn');
                      const isAlertOpen = expandedLineAlertId === l.tempId;
                      const gwCatalogMatch = l.isGiveaway
                        ? giveawayGoods.find(g => String(g.GoodID) === String(l.goodId))
                        : undefined;
                      const isBagGw = Boolean(
                        l.isGiveaway && (
                          l.isBagGiveaway ||
                          Number(l.goodGroupId) === 1000 ||
                          bagGiveawayGoods.some(g => String(g.GoodID) === String(l.goodId)) ||
                          Number(good?.GoodGroupID) === 1000
                        )
                      );
                      const isFertGwBadge = Boolean(l.isGiveaway && isFertilizerGiveawayLine(l, good));
                      const isUncataloguedGiveaway = Boolean(l.isGiveaway && !gwCatalogMatch && !isBagGw && !isFertGwBadge);
                      const unitLabel = l.isGiveaway
                        ? (isBagGw
                            ? (l.unitName || good?.UnitName || 'ใบ')
                            : (gwCatalogMatch ? (gwCatalogMatch.UnitName || 'ชิ้น') : (good?.UnitName || 'ตัน')))
                        : 'ตัน';

                      return (
                      <div
                        key={l.tempId}
                        draggable={dragBlockedTempId !== l.tempId}
                        onMouseDown={e => {
                          if ((e.target as HTMLElement).closest('input, select, textarea, button')) {
                            setDragBlockedTempId(l.tempId);
                          } else if (dragBlockedTempId !== null) {
                            setDragBlockedTempId(null);
                          }
                        }}
                        onDragStart={e => {
                          setDraggedLineIndex(lineIdx);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onDragOver={e => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dragOverLineIndex !== lineIdx) setDragOverLineIndex(lineIdx);
                        }}
                        onDragLeave={() => {
                          if (dragOverLineIndex === lineIdx) setDragOverLineIndex(null);
                        }}
                        onDrop={e => {
                          e.preventDefault();
                          if (draggedLineIndex !== null && draggedLineIndex !== lineIdx) {
                            handleMoveBillLine(draggedLineIndex, lineIdx);
                          }
                          setDraggedLineIndex(null);
                          setDragOverLineIndex(null);
                        }}
                        onDragEnd={() => {
                          setDraggedLineIndex(null);
                          setDragOverLineIndex(null);
                        }}
                        data-testid={l.isCouponDrawn ? 'cart-coupon-line' : l.isRebateTicket ? 'cart-rebate-ticket-line' : `cart-line-${l.goodId}`}
                        className={`p-2 rounded-xl border transition-colors ${
                          draggedLineIndex === lineIdx
                            ? 'opacity-50 border-[#0C447C] bg-blue-50/70'
                            : dragOverLineIndex === lineIdx && draggedLineIndex !== lineIdx
                              ? 'ring-2 ring-[#0C447C] border-[#0C447C] bg-blue-50/40'
                              : l.isControlTicketDrawn
                                ? 'border-amber-200 bg-amber-50'
                                : l.isCouponDrawn
                                  ? 'border-blue-200 bg-blue-50/70'
                                  : l.isRebateTicket
                                    ? 'border-emerald-200 bg-emerald-50/70'
                                    : 'border-gray-200 bg-white hover:border-blue-200'
                        }`}
                      >
                        {/* ROW 1: Drag/Up-Down/Badge + Thumbnail + Full Readable Name + Total + Remove */}
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="flex items-start gap-1.5 min-w-0 flex-1">
                            <span
                              className="cursor-grab active:cursor-grabbing text-gray-400 hover:text-[#0C447C] p-0.5 shrink-0 mt-0.5"
                              title="ลากเพื่อจัดลำดับ"
                            >
                              <GripVertical size={14} />
                            </span>
                            <div className="inline-flex items-center rounded border border-gray-200 bg-gray-50 shrink-0 mt-0.5 overflow-hidden">
                              <button
                                type="button"
                                onClick={() => handleMoveBillLine(lineIdx, lineIdx - 1)}
                                disabled={lineIdx === 0}
                                data-testid={`btn-move-up-${l.tempId}`}
                                title="เลื่อนขึ้น"
                                aria-label="เลื่อนรายการขึ้น"
                                className="p-0.5 text-gray-500 hover:text-[#0C447C] hover:bg-blue-50 disabled:opacity-30 cursor-pointer disabled:cursor-default"
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleMoveBillLine(lineIdx, lineIdx + 1)}
                                disabled={lineIdx === billLines.length - 1}
                                data-testid={`btn-move-down-${l.tempId}`}
                                title="เลื่อนลง"
                                aria-label="เลื่อนรายการลง"
                                className="p-0.5 text-gray-500 hover:text-[#0C447C] hover:bg-blue-50 border-l border-gray-200 disabled:opacity-30 cursor-pointer disabled:cursor-default"
                              >
                                <ArrowDown size={12} />
                              </button>
                            </div>
                            {isBagGw ? (
                              <span className="px-1.5 py-0.5 rounded-full bg-teal-100 text-teal-800 border border-teal-200 text-[10px] font-black shrink-0 mt-0.5">
                                แถมกระสอบ
                              </span>
                            ) : l.isGiveaway ? (
                              <span className="px-1.5 py-0.5 rounded-full bg-green-100 text-green-800 border border-green-200 text-[10px] font-black shrink-0 mt-0.5">
                                แถม
                              </span>
                            ) : (
                              <span
                                data-testid={`cart-line-seq-badge-${saleOrdinal}`}
                                className="w-5 h-5 rounded-full bg-[#0C447C]/10 text-[#0C447C] text-[10px] font-black flex items-center justify-center shrink-0 mt-0.5 tabular-nums"
                                title={`ลำดับรายการที่ ${saleOrdinal}`}
                              >
                                {saleOrdinal}
                              </span>
                            )}
                            {good?.ImageUrl && (
                              <img src={good.ImageUrl} alt="" className="w-5 h-6 rounded-xs object-contain bg-gray-50 border border-gray-100 shrink-0 mt-0.5" />
                            )}
                            <span className="text-xs sm:text-[13px] font-bold text-gray-800 leading-snug break-words" title={l.goodName}>{l.goodName}</span>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {!l.isControlTicketDrawn && !l.isGiveaway && (
                              <div className="flex items-center gap-1 text-[10px] tabular-nums">
                                {!l.rebatePricingMode && canSeeRebate && l.netPricePerTon > 0 && l.pricePerTon > l.netPricePerTon && (
                                  <span className="text-orange-600 font-semibold hidden xl:inline" title="รีเบทสะสม">
                                    รีเบท ฿{formatMoney((l.pricePerTon - l.netPricePerTon) * l.qtyTon)}
                                  </span>
                                )}
                                <span className="text-sm font-black text-[#0C447C]">
                                  ฿{formatMoney(l.pricePerTon * l.qtyTon)}
                                </span>
                              </div>
                            )}
                            <button onClick={() => removeActiveLine(l.tempId)} data-testid={l.isCouponDrawn ? 'btn-remove-coupon-line' : 'btn-remove-line'} className="text-gray-400 hover:text-red-500 p-1 rounded hover:bg-red-50 shrink-0"><X size={14}/></button>
                          </div>
                        </div>

                        {/* ROW 2: Giveaway Checkbox + Ticket / Audit / Alert Balloon Tags (wrapped below product name) */}
                        {(!l.isControlTicketDrawn && !l.isRebateTicket) || l.isControlTicketDrawn || l.isCouponDrawn || l.isRebateTicket || l.isGiveaway || alertDetails.length > 0 ? (
                          <div className="flex items-center gap-1.5 flex-wrap mt-1">
                            {!l.isControlTicketDrawn && !l.isRebateTicket && (
                              isBagGw ? (
                                <span className="inline-flex items-center gap-1 rounded border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-bold text-teal-700 shrink-0">
                                  <span>แถมกระสอบ · ไม่ต้องขออนุมัติ</span>
                                </span>
                              ) : (
                                <label
                                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-bold shrink-0 ${
                                    !l.isGiveaway && !canGiveawayFertilizer
                                      ? 'border-gray-200 bg-gray-100 text-gray-400 cursor-not-allowed'
                                      : 'border-green-200 bg-green-50 text-green-700 cursor-pointer'
                                  }`}
                                  title={!l.isGiveaway && !canGiveawayFertilizer ? 'ไม่มีสิทธิ์แถมปุ๋ยสูตร/แม่ปุ๋ย (so.giveaway-fertilizer)' : undefined}
                                >
                                  <input
                                    type="checkbox"
                                    checked={!!l.isGiveaway}
                                    disabled={!l.isGiveaway && !canGiveawayFertilizer}
                                    onChange={e => handleToggleLineGiveaway(l.tempId, e.target.checked)}
                                    className="h-3 w-3 rounded border-green-300 text-green-600 focus:ring-green-500 disabled:opacity-50"
                                  />
                                  <span>ของแถม</span>
                                  {l.isGiveaway && <span className="text-amber-600">รออนุมัติ</span>}
                                </label>
                              )
                            )}
                            {l.isControlTicketDrawn && (
                              <span className="text-[9px] text-amber-700 font-bold bg-amber-100 px-1.5 py-0.5 rounded shrink-0">
                                ตั๋วคุม: {l.refControlTicketNo}
                              </span>
                            )}
                            {l.isCouponDrawn && (
                              <span className="text-[9px] text-blue-700 font-bold bg-blue-100 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded shrink-0">
                                <Ticket size={10} />
                                <span>{l.refCouponDocuNo || 'ตั๋วปุ๋ย'}</span>
                              </span>
                            )}
                            {l.isRebateTicket && (
                              <span className="text-[9px] text-emerald-700 font-bold bg-emerald-100 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded shrink-0">
                                <Ticket size={10} />
                                <span>Rebate {Math.round(Number(l.qtyTon) * 20)} ถุง</span>
                              </span>
                            )}
                            {l.isGiveaway && l.matchedGiveawayFromName && (
                              <span
                                data-testid="cart-matched-giveaway-tag"
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border bg-blue-50 text-blue-700 border-blue-200 shrink-0"
                                title={`จับคู่จากสินค้า "${l.matchedGiveawayFromName}" เข้ารหัสของแถมในระบบ`}
                              >
                                ใช้รหัสของแถมแทนอัตโนมัติ
                              </span>
                            )}
                            {isFertGwBadge && (
                              <span
                                data-testid="cart-fertilizer-giveaway-tag"
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border bg-blue-50 text-blue-700 border-blue-200 shrink-0"
                                title="แถมปุ๋ยหมวด 1003/1004 ต้องได้รับการอนุมัติจากผู้จัดการ/ผู้บริหารก่อนยืนยันและออกบิล 103→107 (฿0)"
                              >
                                แถมปุ๋ย · ออกบิล 103→107 (฿0)
                              </span>
                            )}
                            {isUncataloguedGiveaway && (
                              <span
                                data-testid="cart-uncatalogued-giveaway-tag"
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border bg-amber-50 text-amber-800 border-amber-300 shrink-0"
                                title="อนุโลมให้เป็นของแถมได้ และระบบจะบันทึกไว้ตรวจสอบเพื่อสร้างรหัสในหมวดของแถม"
                              >
                                ไม่มีรหัสของแถม · บันทึกตรวจสอบ
                              </span>
                            )}

                            {/* Combined Clickable Alert / Status Icon Button */}
                            {alertDetails.length > 0 && (
                              <button
                                type="button"
                                data-testid={shortfall ? 'cart-stock-warning' : undefined}
                                onClick={() => setExpandedLineAlertId(isAlertOpen ? null : l.tempId)}
                                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border transition-colors shrink-0 cursor-pointer ${
                                  hasDangerAlert
                                    ? 'bg-red-50 text-red-700 border-red-300 hover:bg-red-100'
                                    : hasWarnAlert
                                      ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                                      : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                                }`}
                                title="คลิกเพื่อดูรายละเอียดแจ้งเตือนและสถานะราคา"
                              >
                                {hasDangerAlert || hasWarnAlert ? (
                                  <AlertTriangle size={11} className={hasDangerAlert ? 'text-red-600' : 'text-amber-600'} />
                                ) : (
                                  <Info size={11} className="text-blue-600" />
                                )}
                                <span>{primaryAlertLabel}</span>
                                {alertDetails.length > 1 && (
                                  <span className={`px-1 rounded-full text-[9px] font-black ${
                                    hasDangerAlert ? 'bg-red-200/80 text-red-900' : hasWarnAlert ? 'bg-amber-200/80 text-amber-900' : 'bg-gray-200 text-gray-700'
                                  }`}>
                                    +{alertDetails.length - 1}
                                  </span>
                                )}
                                <span className="sr-only">{alertDetails.map(a => a.text).join(' | ')}</span>
                              </button>
                            )}
                          </div>
                        ) : null}

                        {/* Expandable Alert Detail Box when user clicks the Alert Icon */}
                        {isAlertOpen && alertDetails.length > 0 && (
                          <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] space-y-1 animate-in fade-in duration-100">
                            <div className="flex items-center justify-between">
                              <span className="font-bold text-gray-700 text-[10px]">รายละเอียดแจ้งเตือน & เกณฑ์ราคา</span>
                              <button type="button" onClick={() => setExpandedLineAlertId(null)} className="text-[10px] text-gray-500 hover:text-gray-800 underline">ซ่อน</button>
                            </div>
                            {alertDetails.map((item, idx) => (
                              <div key={idx} className={`flex items-start gap-1.5 font-semibold ${
                                item.type === 'danger' ? 'text-red-700' : item.type === 'warn' ? 'text-amber-800' : 'text-gray-700'
                              }`}>
                                <span className="shrink-0">{item.type === 'danger' ? '⛔' : item.type === 'warn' ? '⚠' : 'ℹ'}</span>
                                <span>{item.text}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* ROW 3: Ergonomic Weight Stepper (Left) + Compact Mother/Child/Seq + Ergonomic Price Stepper (Right) */}
                        <div className="flex items-center justify-between gap-1.5 mt-1.5 flex-wrap">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {l.isRebateTicket ? (
                              <div className="flex items-center h-8 border border-blue-200 rounded-lg bg-white px-2.5">
                                <span className="text-xs font-mono font-extrabold text-blue-900">{l.qtyTon}</span>
                                <span className="text-[10px] text-blue-500 ml-1 font-medium">(ตั๋ว Rebate)</span>
                              </div>
                            ) : (
                              <div className="inline-flex items-center rounded-lg border border-gray-300 bg-white shadow-2xs overflow-hidden">
                                <button
                                  type="button"
                                  onClick={() => updateActiveLine(l.tempId, {
                                    qtyTon: isPieceGw
                                      ? Math.max(1, Math.round(l.qtyTon) - 1)
                                      : isFertGw
                                        ? Math.max(0.05, round3(Number(l.qtyTon || 0) - 0.05))
                                        : Math.max(0.001, round3(Number(l.qtyTon || 0) - 1)),
                                  })}
                                  className="h-8 w-8 flex items-center justify-center bg-gray-50 hover:bg-blue-50 active:bg-blue-100 text-gray-700 hover:text-[#0C447C] border-r border-gray-200 transition-colors cursor-pointer"
                                  title={isPieceGw ? `ลดจำนวน 1 ${unitLabel}` : isFertGw ? 'ลดน้ำหนัก 0.05 ตัน (1 กระสอบ)' : 'ลดน้ำหนัก 1 ตัน'}
                                >
                                  <Minus size={14} strokeWidth={2.5} />
                                </button>
                                <ThaiNumberInput
                                  decimals={isPieceGw ? 0 : 'auto'}
                                  maxDecimals={isPieceGw ? 0 : 3}
                                  max={l.maxQtyTon}
                                  value={l.qtyTon || ''}
                                  onValueChange={val => updateActiveLine(l.tempId, {
                                    qtyTon: isPieceGw ? Math.max(1, Math.round(val ?? 1)) : Math.max(0, Number(val ?? 0)),
                                  })}
                                  onChange={() => {}}
                                  className="h-8 w-20 px-1.5 text-xs sm:text-sm font-mono font-extrabold text-[#0C447C] bg-white focus:outline-none focus:bg-blue-50/30"
                                />
                                <button
                                  type="button"
                                  onClick={() => updateActiveLine(l.tempId, {
                                    qtyTon: isPieceGw
                                      ? Math.round(l.qtyTon) + 1
                                      : isFertGw
                                        ? round3(Number(l.qtyTon || 0) + 0.05)
                                        : round3(Number(l.qtyTon || 0) + 1),
                                  })}
                                  disabled={l.maxQtyTon !== undefined && l.qtyTon >= l.maxQtyTon}
                                  className="h-8 w-8 flex items-center justify-center bg-gray-50 hover:bg-blue-50 active:bg-blue-100 text-gray-700 hover:text-[#0C447C] border-l border-gray-200 transition-colors cursor-pointer disabled:opacity-30"
                                  title={isPieceGw ? `เพิ่มจำนวน 1 ${unitLabel}` : isFertGw ? 'เพิ่มน้ำหนัก 0.05 ตัน (1 กระสอบ)' : 'เพิ่มน้ำหนัก 1 ตัน'}
                                >
                                  <Plus size={14} strokeWidth={2.5} />
                                </button>
                              </div>
                            )}
                            <span className="text-[11px] text-gray-600 font-bold">{unitLabel}</span>
                            {isFertGw && Number(l.qtyTon) > 0 && (
                              <span className="text-[10px] font-semibold text-emerald-700 tabular-nums">
                                (= {Math.max(1, Math.round(Number(l.qtyTon) * (good?.BagPerTon ?? 20))).toLocaleString('th-TH')} กระสอบ · {Math.round(Number(l.qtyTon) * 1000).toLocaleString('th-TH')} กก.)
                              </span>
                            )}

                            {/* Compact Mother / Child / Sequence group */}
                            {(Boolean(activeBill?.splitSpecified && !isPieceGw) || loadInOrder) && (
                              <div className="inline-flex items-center gap-1 flex-wrap">
                                {Boolean(activeBill?.splitSpecified && !isPieceGw) && (() => {
                                  const qty = round3(Number(l.qtyTon || 0));
                                  const mq = round3(Number(l.masterQty ?? qty));
                                  const cq = round3(Number(l.childQty ?? 0));
                                  const splitMismatch = mq < 0 || cq < 0 || Math.abs(mq + cq - qty) > 0.001;
                                  return (
                                    <>
                                      <div className={`flex items-center h-7 border rounded-md px-1.5 ${splitMismatch ? 'border-red-300 bg-red-50' : 'border-blue-200 bg-blue-50/60'}`} title="ปริมาณขึ้นตัวแม่ (ตัน)">
                                        <span className="text-[10px] text-blue-600 font-bold mr-0.5">แม่</span>
                                        <ThaiNumberInput
                                          decimals="auto"
                                          maxDecimals={3}
                                          min={0}
                                          value={l.masterQty !== undefined && l.masterQty !== null ? l.masterQty : l.qtyTon}
                                          onValueChange={val => {
                                            const clamped = round3(Math.min(qty, Math.max(0, Number(val ?? 0))));
                                            const nextChild = round3(Math.max(0, qty - clamped));
                                            updateActiveLine(l.tempId, { masterQty: clamped, childQty: nextChild });
                                          }}
                                          onChange={() => {}}
                                          className="w-14 text-xs font-mono focus:outline-none bg-transparent text-blue-900 font-extrabold"
                                        />
                                      </div>
                                      <div className={`flex items-center h-7 border rounded-md px-1.5 ${splitMismatch ? 'border-red-300 bg-red-50' : 'border-purple-200 bg-purple-50/60'}`} title="ปริมาณขึ้นตัวลูก (ตัน)">
                                        <span className="text-[10px] text-purple-600 font-bold mr-0.5">ลูก</span>
                                        <ThaiNumberInput
                                          decimals="auto"
                                          maxDecimals={3}
                                          min={0}
                                          value={l.childQty !== undefined && l.childQty !== null ? l.childQty : 0}
                                          onValueChange={val => {
                                            const clamped = round3(Math.min(qty, Math.max(0, Number(val ?? 0))));
                                            const nextMaster = round3(Math.max(0, qty - clamped));
                                            updateActiveLine(l.tempId, { masterQty: nextMaster, childQty: clamped });
                                          }}
                                          onChange={() => {}}
                                          className="w-14 text-xs font-mono focus:outline-none bg-transparent text-purple-900 font-extrabold"
                                        />
                                      </div>
                                      <span
                                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                          splitMismatch
                                            ? 'bg-red-100 text-red-700 border-red-300'
                                            : cq > 0
                                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                              : 'bg-gray-100 text-gray-600 border-gray-200'
                                        }`}
                                      >
                                        {splitMismatch
                                          ? `แม่+ลูก ≠ ${formatQty(qty, 2)}t`
                                          : cq > 0
                                            ? `แม่ ${formatQty(mq, 2)} · ลูก ${formatQty(cq, 2)}`
                                            : 'ตัวแม่ 100%'}
                                      </span>
                                    </>
                                  );
                                })()}
                                {loadInOrder && !isPieceGw && (
                                  <div className="flex items-center h-7 border border-amber-300 rounded-md px-1.5 bg-amber-50" title="ลำดับการขึ้นของ (พิมพ์เลขแล้วกด Enter หรือคลิกออกเพื่อย้ายลำดับ)">
                                    <span className="text-[10px] text-amber-800 font-bold mr-1">ลำดับ</span>
                                    <LoadSeqInput
                                      value={l.loadSequence}
                                      max={saleLineCount}
                                      onCommit={targetSeq => handleMoveSaleLineToSequence(l.tempId, targetSeq)}
                                    />
                                  </div>
                                )}
                                {loadInOrder && isPieceGw && (
                                  <span className="inline-flex items-center h-7 px-2 rounded-md border border-green-200 bg-green-50 text-[10px] font-bold text-green-700">
                                    ของแถม · แสดงใน Description
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 justify-end">
                            {l.isControlTicketDrawn ? (
                              <span className="text-xs font-bold text-amber-600">฿0 (หักตั๋วคุม)</span>
                            ) : l.isCouponDrawn ? (
                              <span className="text-[11px] font-bold px-2 py-1 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200">
                                ฿0 (ตั๋วปุ๋ย)
                              </span>
                            ) : l.isRebateTicket ? (
                              <span className="text-[11px] font-bold px-2 py-1 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200">
                                ฿0 (ตั๋ว Rebate)
                              </span>
                            ) : l.isGiveaway ? (
                              <span className="text-xs font-bold text-blue-600">ของแถม (฿0)</span>
                            ) : activeBill?.isPromoZeroControlTicket ? (
                              <span className="text-[11px] font-bold px-2 py-1 rounded-md bg-purple-50 text-purple-800 border border-purple-200">
                                ฿0 (ตั๋วคุมส่งเสริมการขาย)
                              </span>
                            ) : (
                              <div className="flex items-center gap-1">
                                <span className="text-[10px] font-bold text-gray-500">฿/ตัน</span>
                                <div className="inline-flex items-center rounded-lg border border-gray-300 bg-white shadow-2xs overflow-hidden">
                                  <button
                                    type="button"
                                    aria-label={`ลดราคา ${priceStep} บาท`}
                                    data-testid={`price-down-${l.tempId}`}
                                    onClick={() => updateActiveLine(l.tempId, { pricePerTon: Math.max(0, (Number(l.pricePerTon) || 0) - priceStep) })}
                                    className="h-8 w-8 shrink-0 flex items-center justify-center bg-gray-50 hover:bg-blue-50 active:bg-blue-100 text-sm font-black text-gray-700 hover:text-[#0C447C] border-r border-gray-200 transition-colors cursor-pointer"
                                    title={`ลดราคา ${priceStep} บาท/ตัน`}
                                  >
                                    −
                                  </button>
                                  <ThaiNumberInput
                                    decimals="auto"
                                    maxDecimals={2}
                                    min={0}
                                    ariaLabel="ราคาต่อตัน"
                                    value={l.pricePerTon || ''}
                                    onValueChange={val => updateActiveLine(l.tempId, { pricePerTon: val ?? 0 })}
                                    onChange={() => {}}
                                    className={`h-8 w-[88px] px-1.5 text-xs sm:text-sm font-mono font-extrabold focus:outline-none ${
                                      isBelowThreshold
                                        ? 'bg-red-50 text-red-700'
                                        : priceBand.className
                                    }`}
                                  />
                                  <button
                                    type="button"
                                    aria-label={`เพิ่มราคา ${priceStep} บาท`}
                                    data-testid={`price-up-${l.tempId}`}
                                    onClick={() => updateActiveLine(l.tempId, { pricePerTon: (Number(l.pricePerTon) || 0) + priceStep })}
                                    className="h-8 w-8 shrink-0 flex items-center justify-center bg-gray-50 hover:bg-blue-50 active:bg-blue-100 text-sm font-black text-gray-700 hover:text-[#0C447C] border-l border-gray-200 transition-colors cursor-pointer"
                                    title={`เพิ่มราคา ${priceStep} บาท/ตัน`}
                                  >
                                    +
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>

                        {rebateModeEnabled && !activeBill?.isPromoZeroControlTicket && !l.isControlTicketDrawn && !l.isCouponDrawn && !l.isRebateTicket && !l.isGiveaway && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                            <label className={`flex items-center gap-1.5 font-medium ${!l.rebatePricingMode ? 'text-red-700 font-bold' : 'text-gray-700'}`}>
                              {!l.rebatePricingMode ? 'รูปแบบรีเบท *' : 'รูปแบบรีเบท'}
                              <select aria-label={`รูปแบบรีเบท ${l.goodName}`} value={l.rebatePricingMode || ''}
                                onChange={e => updateActiveLine(l.tempId, { rebatePricingMode: (e.target.value || null) as 'POOL' | 'CASH' | null })}
                                className={`rounded border px-1.5 py-0.5 text-[10px] ${
                                  !l.rebatePricingMode
                                    ? 'border-red-400 bg-red-50 text-red-700 font-bold'
                                    : 'border-gray-300 bg-white'
                                }`}>
                                <option value="">เลือกรูปแบบรีเบท</option>
                                <option value="POOL">สะสมรีเบท</option>
                                <option value="CASH">ส่วนลดเงินสด</option>
                              </select>
                            </label>
                            {l.netPricePerTon > 0 && Number(l.pricePerTon) === Number(l.netPricePerTon) && l.rebatePricingMode && (
                              <span className="text-gray-400">(เท่าราคาประกาศ · รีเบท 0 บ.)</span>
                            )}
                          </div>
                        )}
                      </div>
                      );
                    });
                    })()}
                  </div>
                )}
                
                <div className="mt-2 pt-2 border-t border-gray-100 shrink-0">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <input type="text" maxLength={255} placeholder={`หมายเหตุบิลนี้... (แสดงใน Description WinSpeed · ${Array.from(activeBill?.remark || '').length}/255)`} value={activeBill?.remark} onChange={e => updateBillInfo(activeBillId, { remark: e.target.value })} className="w-full text-xs border border-gray-200 rounded px-2 py-1" />
                    </div>
                    {activeBill && activeBill.lines.length > 0 && (() => {
                      const totalAmt = activeBill.lines.reduce((s, l) => s + (l.isControlTicketDrawn ? 0 : l.qtyTon * l.pricePerTon), 0);
                      const billMasterTotal = activeBill.lines.filter(l => !l.isGiveaway || isFertilizerGiveawayLine(l)).reduce((s, l) => s + Number(l.masterQty ?? l.qtyTon ?? 0), 0);
                      const billChildTotal = activeBill.lines.filter(l => !l.isGiveaway || isFertilizerGiveawayLine(l)).reduce((s, l) => s + Number(l.childQty ?? 0), 0);
                      return (
                        <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                          {activeBill.splitSpecified && (
                            <span data-testid="bill-split-summary" className="text-[11px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 rounded px-2 py-0.5 tabular-nums">
                              ตัวแม่ {formatQty(billMasterTotal, 2)} ตัน · ตัวลูก {formatQty(billChildTotal, 2)} ตัน
                            </span>
                          )}
                          <div className="flex items-baseline gap-1.5">
                            <span className="text-[11px] text-gray-500">{activeBill.lines.some(l => l.rebatePricingMode) ? 'ยอดตามราคาขายที่ระบุ:' : 'ยอดรวมบิลนี้:'}</span>
                            <span className="text-sm font-extrabold text-[#0C447C] tabular-nums">฿{formatMoney(totalAmt)}</span>
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  <div className="mt-1.5">
                    <button
                      type="button"
                      data-testid="btn-toggle-description-preview"
                      onClick={() => setShowDescPreview(prev => !prev)}
                      className="w-full flex items-center justify-between px-2 py-1 rounded-md bg-gray-50 hover:bg-blue-50/60 border border-gray-200 text-[11px] font-bold text-gray-700 transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-1.5 flex-wrap">
                        <FileText size={12} className="text-[#0C447C]" />
                        <span>พรีวิว Description WinSpeed</span>
                        <span
                          className={`text-[10px] font-semibold rounded-full px-1.5 tabular-nums border ${
                            activeBillPreviewLines.length > BOOKING_DESC_PRINT_LINE_LIMIT
                              ? 'text-amber-800 bg-amber-50 border-amber-300'
                              : 'text-[#0C447C] bg-blue-50 border-blue-200'
                          }`}
                        >
                          ({activeBillPreviewLines.length} บรรทัด)
                        </span>
                        {activeBillPreviewLines.length > BOOKING_DESC_PRINT_LINE_LIMIT && (
                          <span
                            data-testid="description-overflow-badge"
                            className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-300 rounded-full px-1.5 py-0.5"
                          >
                            <AlertTriangle size={10} className="shrink-0" />
                            เกิน {BOOKING_DESC_PRINT_LINE_LIMIT} บรรทัด
                          </span>
                        )}
                      </span>
                      {showDescPreview ? <ChevronUp size={13} className="text-gray-500" /> : <ChevronDown size={13} className="text-gray-500" />}
                    </button>

                    {showDescPreview && (
                      <div
                        data-testid="description-preview-panel"
                        className="mt-1 rounded-lg border border-gray-200 bg-gray-50/80 p-2 space-y-1 max-h-48 overflow-y-auto"
                      >
                        {activeBillPreviewLines.length > BOOKING_DESC_PRINT_LINE_LIMIT && (
                          <div
                            data-testid="description-overflow-warning"
                            className="flex items-start gap-1.5 rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900"
                          >
                            <AlertTriangle size={13} className="text-amber-600 shrink-0 mt-0.5" />
                            <span>
                              WinSpeed ใบ 104 พิมพ์ได้เฉพาะบรรทัด 1–{BOOKING_DESC_PRINT_LINE_LIMIT} เท่านั้น — บรรทัดที่ {BOOKING_DESC_PRINT_LINE_LIMIT + 1} เป็นต้นไปจะไม่แสดงบนใบ 104
                            </span>
                          </div>
                        )}
                        {activeBillPreviewLines.length === 0 ? (
                          <div className="text-[11px] text-gray-400 text-center py-1">
                            ยังไม่มีข้อความ Description (ระบุทะเบียนรถ / ลำดับขึ้นของ / หมายเหตุ / ของแถม)
                          </div>
                        ) : (
                          activeBillPreviewLines.map((lineText, idx) => (
                            <div
                              key={idx}
                              className={`flex items-start justify-between gap-2 text-[11px] bg-white rounded px-2 py-1 border ${
                                lineText.length > BOOKING_DESC_MAX_LINE_LEN ? 'border-red-300 bg-red-50/40' : 'border-gray-100'
                              }`}
                            >
                              <div className="flex items-start gap-1.5 min-w-0 flex-1">
                                <span className="text-[10px] font-bold text-gray-500 whitespace-nowrap mt-0.5">
                                  บรรทัด {idx + 1}
                                </span>
                                <span
                                  className={`text-[9px] font-bold px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${
                                    idx < BOOKING_DESC_PRINT_LINE_LIMIT
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                      : 'bg-gray-100 text-gray-600 border-gray-200'
                                  }`}
                                >
                                  {idx < BOOKING_DESC_PRINT_LINE_LIMIT ? 'พิมพ์ใบ 104' : 'แท็บ Description'}
                                </span>
                                <span className="font-mono text-gray-800 break-all leading-snug">
                                  {lineText}
                                </span>
                              </div>
                              <span
                                className={`text-[10px] font-mono whitespace-nowrap shrink-0 tabular-nums mt-0.5 ${
                                  lineText.length > BOOKING_DESC_MAX_LINE_LEN ? 'text-red-600 font-bold' : 'text-gray-400'
                                }`}
                              >
                                {lineText.length}/{BOOKING_DESC_MAX_LINE_LEN}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* FOOTER */}
        <div className="border-t border-gray-200 bg-white py-1.5 px-3 sm:px-4 flex flex-col sm:flex-row items-center justify-between gap-2 shrink-0">
          <div className="flex flex-wrap sm:flex-nowrap items-center justify-between w-full sm:w-auto gap-3 sm:gap-5">
            <div className="flex items-baseline gap-1.5">
              <span className="text-[11px] text-gray-500 font-bold">น้ำหนักรวม</span>
              <span className="text-sm sm:text-base font-black text-[#0C447C] tabular-nums">{formatQty(totalTons, 3)} <span className="text-[10px] font-normal">ตัน</span></span>
            </div>
            <div className="flex items-baseline gap-1.5 border-l border-gray-200 pl-3">
              <span className="text-[11px] text-green-600 font-bold">ยอดสุทธิ</span>
              <span className="text-base sm:text-lg font-black text-green-600 tabular-nums">฿{formatMoney(totalPayable)}</span>
            </div>
          </div>

          <div className="flex items-center justify-between sm:justify-end w-full sm:w-auto gap-2 sm:gap-2.5 flex-wrap relative">
            {(() => {
              const allStatuses = Object.values(custCreditMap);
              const anyBlocked = allStatuses.some(s => s.blocked);
              const anyCritical = allStatuses.some(s => s.blocked || s.creditHold || s.isOverPolicyMaxAging);
              const worstAging = allStatuses.reduce((m, s) => Math.max(m, s.maxAgingDays || 0), 0);
              const policyMax = allStatuses[0]?.maxPolicyAgingDays ?? 90;
              const anyManualOver = bills.some(b => b.creditDays != null && Number(b.creditDays) > policyMax);
              const anyWarning = allStatuses.some(s =>
                Boolean(s.isOverAging ?? s.isAgingExceeded) ||
                Boolean(s.isOverCreditLimit ?? s.isCreditLimitExceeded) ||
                Boolean(s.isConfiguredAgingOverPolicyMax) ||
                (s.warnings?.length ?? 0) > 0
              ) || anyManualOver;
              const hasMissingCost = Object.values(missingCostMap).some(Boolean);

              const footerAlerts: { type: 'danger' | 'warn'; shortText: string; fullText: string }[] = [];
              if (anyBlocked) {
                footerAlerts.push({ type: 'danger', shortText: 'ถูกบล็อกเครดิต', fullText: 'ถูกบล็อก (Credit Hold / Strict Rule)' });
              } else if (anyCritical) {
                footerAlerts.push({ type: 'danger', shortText: `Aging วิกฤติ ${worstAging}d`, fullText: `Aging วิกฤติ ${worstAging.toLocaleString()} วัน (เกินนโยบาย ${policyMax} วัน)` });
              } else if (anyWarning) {
                footerAlerts.push({ type: 'warn', shortText: 'เตือนเครดิต/Aging', fullText: 'แจ้งเตือนเครดิต / Aging' });
              }
              if (multiCustSummary.requiresApproval) {
                footerAlerts.push({
                  type: 'warn',
                  shortText: `ลูกค้า ${multiCustSummary.count} ราย`,
                  fullText: `ทริปนี้มีลูกค้า ${multiCustSummary.count} ราย (${multiCustSummary.customers.map(c => `[${c.code}] ${c.name}`).join(', ')}) ต้องขออนุมัติทริปหลายลูกค้าในหน้าสรุปเที่ยวรถก่อนยืนยันสั่งซื้อ`,
                });
              }
              if (billBelowThreshold) {
                footerAlerts.push({ type: 'danger', shortText: 'ราคาต่ำกว่าเกณฑ์', fullText: 'ไม่อยู่ในเกณฑ์ที่บริษัทกำหนด กรุณาตรวจสอบและแก้ไขราคา' });
              }
              if (hasMissingCost) {
                footerAlerts.push({ type: 'warn', shortText: 'รอตรวจเกณฑ์ราคา', fullText: 'บางรายการยังตรวจเกณฑ์ราคาไม่ได้ สามารถดำเนินการต่อได้' });
              }

              if (footerAlerts.length === 0) return null;
              const hasDanger = footerAlerts.some(a => a.type === 'danger');

              return (
                <div className="relative">
                  <button
                    type="button"
                    role="status"
                    onClick={() => setShowFooterAlertDetail(v => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold cursor-pointer transition-colors ${
                      hasDanger
                        ? 'border-red-400 bg-red-50 text-red-700 hover:bg-red-100'
                        : 'border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100'
                    }`}
                    title="คลิกเพื่อดูรายละเอียดการแจ้งเตือน"
                  >
                    <AlertTriangle size={14} className="shrink-0" />
                    <span>{footerAlerts[0].shortText}</span>
                    {footerAlerts.length > 1 && (
                      <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                        hasDanger ? 'bg-red-200 text-red-900' : 'bg-amber-200 text-amber-900'
                      }`}>
                        +{footerAlerts.length - 1}
                      </span>
                    )}
                    {showFooterAlertDetail ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                    <span className="sr-only">{footerAlerts.map(a => a.fullText).join(' | ')}</span>
                  </button>

                  {showFooterAlertDetail && (
                    <>
                      <div className="fixed inset-0 z-30" onClick={() => setShowFooterAlertDetail(false)} />
                      <div className="absolute bottom-full right-0 mb-2 z-40 w-80 sm:w-96 rounded-xl border border-gray-200 bg-white p-3 shadow-xl space-y-1.5 text-xs">
                        <div className="flex items-center justify-between border-b border-gray-100 pb-1.5">
                          <span className="font-bold text-gray-800">รายละเอียดการแจ้งเตือน ({footerAlerts.length})</span>
                          <button type="button" onClick={() => setShowFooterAlertDetail(false)} className="text-gray-400 hover:text-gray-600">
                            <X size={14} />
                          </button>
                        </div>
                        {footerAlerts.map((a, idx) => (
                          <div key={idx} className={`flex items-start gap-1.5 p-1.5 rounded-lg font-semibold ${
                            a.type === 'danger' ? 'bg-red-50 text-red-700 border border-red-200' : 'bg-amber-50 text-amber-900 border border-amber-200'
                          }`}>
                            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                            <span>{a.fullText}</span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              );
            })()}
            {activeBill && !activeBill.isPromoZeroControlTicket && (() => {
              const hasFertGw = activeBill.lines.some(l => isFertilizerGiveawayLine(l, goods.find(g => String(g.GoodID) === String(l.goodId))));
              const hasPaidLine = activeBill.lines.some(l => !l.isGiveaway && !l.isControlTicketDrawn && !l.isCouponDrawn && !l.isRebateTicket && Number(l.pricePerTon) > 0);
              if (!hasFertGw || hasPaidLine) return null;
              return (
                <div role="status" className="text-blue-800 text-[10px] sm:text-xs font-semibold bg-blue-50 px-2.5 py-1.5 rounded-lg border border-blue-200 flex items-center gap-1.5">
                  <Info size={13} className="shrink-0 text-blue-600" />
                  <span>แถมปุ๋ย 103→107 รองรับเฉพาะบิลผสม (ต้องมีรายการขายปกติอย่างน้อย 1 รายการ) · หากเป็นบิลแจกฟรี ฿0 ล้วน กรุณาใช้ &quot;ตั๋วคุม 0 บาท&quot;</span>
                </div>
              );
            })()}
            {priceCheckError && <div role="alert" className="rounded-lg border border-amber-400 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-900">ตรวจราคายังไม่สำเร็จ <button type="button" className="underline" onClick={() => setPriceCheckRetry(v => v + 1)}>ลองตรวจอีกครั้ง</button></div>}
            {error && <div className="text-red-500 text-[10px] sm:text-xs font-bold bg-red-50 px-2 py-1 sm:px-3 sm:py-1.5 rounded-lg border border-red-100">{error}</div>}
            <button onClick={handleCloseModal} data-testid="btn-cancel-dialog" className="px-4 py-2 text-sm font-bold text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg sm:rounded-xl transition-colors">ยกเลิก</button>
            <button
              onClick={handleSubmit}
              disabled={submitting || priceCheckError}
              data-testid="btn-save-so"
              className="px-4 py-2 text-sm font-bold text-white bg-[#0C447C] hover:bg-[#0a3663] rounded-lg sm:rounded-xl flex items-center gap-2 shadow-lg disabled:opacity-50 transition-colors"
            >
              {submitting ? 'กำลังบันทึก...' : <><CheckCircle2 size={16}/> บันทึกการจัดรถ</>}
            </button>
          </div>
        </div>

      </div>

      <GiveawayBorrowModal
        isOpen={borrowModalOpen}
        onClose={() => setBorrowModalOpen(false)}
        goodId={borrowReq.goodId}
        borrowerUserId={salesUserId ? Number(salesUserId) : currentUser?.id}
        brand={borrowReq.brand}
        itemName={borrowReq.itemName}
        requiredQty={borrowReq.requiredQty}
        periodYear={new Date().getFullYear() + 543}
        onSuccess={() => {
          setBorrowModalOpen(false);
          // Refetch quota after borrowing (cards and the add check read RemainingQty from the goods list)
          const currentYear = new Date().getFullYear() + 543 - 2500 + 2500;
          apiFetch<GiveawayQuota[]>(`/giveaway/my-quota?year=${currentYear}`).then(setMyQuota).catch(console.error);
          loadSaleGoods(salesUserId ? String(salesUserId) : undefined, editSoId && editSoId !== 'undefined' ? editSoId : undefined)
            .then(result => { setGoods(result.goods); setGoodsWarning(result.warning); });
          void appAlert('บันทึกรายการยืม/คืนโควต้าแล้ว คำขอใหม่ต้องรอผู้ให้ยืมหรือผู้มีสิทธิ์อนุมัติก่อนใช้ยอด', 'success');
        }}
      />

      <CouponPickerModal
        isOpen={isCouponPickerOpen}
        onClose={() => setIsCouponPickerOpen(false)}
        carrierSoId={editSoId || (activeTrip ? `TRIP-${activeTrip.tripId}-DRAFT` : 'DRAFT')}
        carrierDocuNo={activeBill?.wfRef || (editSoId ? undefined : 'บิลร่าง')}
        tripId={activeTrip?.tripId ? Number(activeTrip.tripId) : undefined}
        customerId={activeBill?.custId || ''}
        customerName={activeBill?.custName || customers.find(c => c.CustID === activeBill?.custId)?.CustName}
        billPrefix={activeBill?.soPrefix}
        onReserved={handleCouponReserved}
      />

      <RebateTicketPickerModal
        isOpen={isRebateTicketPickerOpen}
        onClose={() => setIsRebateTicketPickerOpen(false)}
        customerId={activeBill?.custId || ''}
        customerName={activeBill?.custName || customers.find(c => c.CustID === activeBill?.custId)?.CustName}
        usedBagsByGood={rebateTicketBagsInTrip}
        onAdd={handleRebateTicketAdd}
      />

      {/* Customer Truck Quick-Picker Modal */}
      {truckPickerOpen && (() => {
        const pickerCust = customers.find(c => String(c.CustID) === String(activeBill?.custId));
        const pickerCustCode = activeBill?.custCode || pickerCust?.CustCode || activeBill?.custId;
        const trimmedTruckQuery = newTruckPlateInput.trim();
        const filteredCustomerTrucks = filterTruckPlates(customerTrucks, newTruckPlateInput);
        const closeTruckPicker = () => {
          setNewTruckPlateInput('');
          setTruckPickerOpen(false);
        };
        return (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-hidden border border-gray-100 flex flex-col animate-in fade-in zoom-in-95 duration-150">
            <div className="p-4 border-b border-gray-100 flex items-center justify-between bg-blue-50 shrink-0">
              <div className="flex items-center gap-2">
                <Truck className="w-5 h-5 text-[#0C447C]" />
                <h3 className="font-bold text-[#0C447C] text-sm">
                  เลือกรถขนส่งสำหรับลูกค้า [{pickerCustCode}]
                </h3>
              </div>
              <button
                type="button"
                onClick={closeTruckPicker}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>
            
            <div className="p-4 space-y-4 overflow-y-auto">
              {/* Current Selected Truck Banner */}
              <div className={`px-3 py-2 rounded-xl border text-xs flex items-center justify-between ${
                truckPlate
                  ? 'bg-blue-50 border-blue-200 text-[#0C447C]'
                  : 'bg-gray-50 border-gray-200 text-gray-600'
              }`}>
                <div className="flex items-center gap-2">
                  <Truck size={15} className="shrink-0" />
                  <div>
                    <div className="font-bold">
                      รถที่เลือกปัจจุบันของทริปนี้: <span className="font-mono">{truckPlate || 'ยังไม่ได้เลือก'}</span>
                    </div>
                    <div className="text-[11px] opacity-80">
                      ชนิดรถ: {selectedTruckType ? selectedTruckType.Name : 'ยังไม่ระบุ (รอคลังสินค้ายืนยัน)'}
                    </div>
                  </div>
                </div>
              </div>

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
                      data-testid="input-truck-plate-picker"
                      placeholder="พิมพ์ค้นหาทะเบียน หรือระบุทะเบียนใหม่ เช่น 71-2467"
                      value={newTruckPlateInput}
                      onChange={e => setNewTruckPlateInput(e.target.value)}
                      className="w-full border border-gray-300 rounded-lg pl-3 pr-7 py-1.5 text-xs font-bold focus:border-[#0C447C] outline-none"
                      onKeyDown={e => {
                        if (e.key === 'Enter' && trimmedTruckQuery) {
                          applyTruckPlateSelection(trimmedTruckQuery);
                          closeTruckPicker();
                        }
                      }}
                    />
                    {newTruckPlateInput && (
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
                    disabled={!trimmedTruckQuery}
                    onClick={() => {
                      applyTruckPlateSelection(trimmedTruckQuery);
                      closeTruckPicker();
                    }}
                    className="px-3 py-1.5 bg-[#0C447C] text-white text-xs font-bold rounded-lg hover:bg-blue-900 disabled:opacity-40"
                  >
                    ใช้คันนี้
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
                    {filteredCustomerTrucks.map((plate) => {
                      const isSelectedPlate = plate === truckPlate;
                      return (
                      <button
                        key={plate}
                        type="button"
                        onClick={() => {
                          applyTruckPlateSelection(plate);
                          closeTruckPicker();
                        }}
                        className={`w-full text-left px-3 py-2 rounded-xl border flex items-center justify-between transition-colors group cursor-pointer ${
                          isSelectedPlate
                            ? 'border-[#0C447C] bg-blue-50'
                            : 'border-gray-200 hover:border-blue-400 hover:bg-blue-50/50'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <Truck size={14} className={isSelectedPlate ? 'text-[#0C447C]' : 'text-gray-400 group-hover:text-[#0C447C]'} />
                          <span className={`font-bold text-xs ${isSelectedPlate ? 'text-[#0C447C]' : 'text-gray-800 group-hover:text-[#0C447C]'}`}>
                            {plate}
                          </span>
                          {isSelectedPlate && (
                            <span className="text-[10px] font-bold bg-[#0C447C] text-white px-1.5 py-0.5 rounded">
                              กำลังเลือกอยู่
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-blue-600 font-semibold opacity-0 group-hover:opacity-100 transition-opacity">
                          เลือกคันนี้ →
                        </span>
                      </button>
                    );})}
                  </div>
                )}
              </div>

              {/* Optional Truck Type Selector + Load In Order (after choosing truck) */}
              <div className="space-y-2 bg-gray-50/70 p-3 rounded-xl border border-gray-200">
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">
                    ชนิดรถขนส่ง (ไม่บังคับ — ระบุถ้าทราบ)
                  </label>
                  <select
                    data-testid="select-truck-type"
                    value={truckTypeId}
                    onChange={e => setTruckTypeId(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs font-semibold bg-white focus:border-[#0C447C] outline-none"
                  >
                    <option value="">-- ยังไม่ระบุชนิดรถ (เว้นว่างให้คลังสินค้ายืนยัน) --</option>
                    {truckTypes.map(t => (
                      <option key={t.Id} value={String(t.Id)}>
                        {t.Name} (แม่ {t.MaxWeightMain || 0} ตัน{t.MaxWeightTrailer ? ` + ลูก ${t.MaxWeightTrailer} ตัน` : ''})
                      </option>
                    ))}
                  </select>
                </div>

                {!truckTypeId && (
                  <div className="flex items-start gap-1.5 text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    <AlertTriangle size={13} className="shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      หากทราบชนิดรถสามารถระบุเพิ่มเติมได้ เพื่อให้สอดคล้องกับการขึ้นของตามลำดับ หรือเว้นว่างไว้ให้ฝ่ายคลังสินค้ายืนยัน
                    </span>
                  </div>
                )}

                <label className="inline-flex items-center gap-2 text-xs font-semibold text-gray-700 pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={loadInOrder}
                    onChange={e => handleToggleLoadInOrder(e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                  />
                  <span>ขึ้นของตามลำดับ (สำหรับรถคันนี้)</span>
                </label>
              </div>
            </div>

            <div className="p-3 border-t border-gray-100 bg-gray-50 flex justify-end shrink-0">
              <button
                type="button"
                onClick={closeTruckPicker}
                className="px-4 py-1.5 rounded-lg text-xs font-bold text-gray-600 hover:bg-gray-200"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Giveaway Strict 2-Tier Block / Borrow Modal */}
      {giveawayOverdraftModal.isOpen && giveawayOverdraftModal.good && (() => {
        const isCentralShort = giveawayOverdraftModal.tier === 'CENTRAL_STOCK_SHORT';
        const closeModal = () => setGiveawayOverdraftModal({
          isOpen: false,
          good: null,
          totalPieces: 0,
          remaining: 0,
          centralNet: null,
          tier: null,
          message: '',
        });
        const deficit = Math.max(0, giveawayOverdraftModal.totalPieces - Math.max(0, giveawayOverdraftModal.remaining));
        return (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden border border-gray-100 flex flex-col animate-in fade-in zoom-in-95 duration-150">
            <div className={`p-4 border-b flex items-center justify-between ${isCentralShort ? 'border-red-100 bg-red-50' : 'border-amber-100 bg-amber-50'}`}>
              <div className="flex items-center gap-2">
                <Gift className={`w-5 h-5 ${isCentralShort ? 'text-red-700' : 'text-amber-700'}`} />
                <h3 className={`font-bold text-sm ${isCentralShort ? 'text-red-900' : 'text-amber-900'}`}>
                  {isCentralShort ? 'สต็อคกลางคงเหลือสุทธิไม่พอ' : 'โควต้าของแถมไม่เพียงพอ'}
                </h3>
              </div>
              <button
                type="button"
                onClick={closeModal}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>
            
            <div className="p-5 space-y-4">
              <div>
                <div className="text-xs text-gray-500 mb-0.5">รายการของแถม:</div>
                <div className="font-bold text-base text-[#0C447C]">{giveawayOverdraftModal.good.GoodName}</div>
              </div>

              <div className={`border rounded-xl p-3 text-xs space-y-1.5 ${isCentralShort ? 'bg-red-50/70 border-red-200 text-red-900' : 'bg-amber-50/70 border-amber-200 text-amber-900'}`}>
                {giveawayOverdraftModal.centralNet != null && (
                  <div className="flex justify-between font-medium">
                    <span>สต็อคกลางคงเหลือสุทธิ:</span>
                    <span className={`font-bold ${isCentralShort ? 'text-red-700' : ''}`}>
                      {giveawayOverdraftModal.centralNet.toLocaleString()} ชิ้น
                    </span>
                  </div>
                )}
                <div className="flex justify-between font-medium">
                  <span>โควต้าส่วนตัวสุทธิ:</span>
                  <span className="font-bold">{giveawayOverdraftModal.remaining.toLocaleString()} ชิ้น</span>
                </div>
                <div className="flex justify-between font-medium">
                  <span>จำนวนที่ต้องการรวม:</span>
                  <span className="font-bold">{giveawayOverdraftModal.totalPieces.toLocaleString()} ชิ้น</span>
                </div>
                {!isCentralShort && (
                  <div className="flex justify-between font-bold text-red-600 pt-1 border-t border-amber-200">
                    <span>จำนวนที่ขาด:</span>
                    <span>{deficit.toLocaleString()} ชิ้น</span>
                  </div>
                )}
              </div>

              <p className={`text-xs leading-relaxed font-medium ${isCentralShort ? 'text-red-700' : 'text-gray-600'}`}>
                {isCentralShort ? (
                  giveawayOverdraftModal.message ||
                  `สต็อคกลางคงเหลือสุทธิไม่พอ (เหลือ ${Math.max(0, giveawayOverdraftModal.centralNet ?? 0).toLocaleString()} ชิ้น) — ไม่สามารถเบิกหรือขอยืมได้`
                ) : (
                  <>ตามนโยบายระบบ <strong>ห้ามเบิกโควต้าติดลบทุกกรณี</strong> กรุณากด <strong>&quot;ขอยืมโควต้า&quot;</strong> เพื่อขอโอนโควต้าจากพนักงานขายหรือทีมส่งเสริมการขายก่อนดำเนินการต่อ</>
                )}
              </p>

              <div className="flex flex-col gap-2 pt-2">
                {!isCentralShort && (
                  <button
                    type="button"
                    onClick={() => {
                      const g = giveawayOverdraftModal.good!;
                      closeModal();
                      setBorrowReq({
                        goodId: String(g.GoodID),
                        brand: g.Brand || 'ทั่วไป',
                        itemName: g.ItemName || g.GoodName || '',
                        requiredQty: deficit > 0 ? deficit : 1,
                      });
                      setBorrowModalOpen(true);
                    }}
                    className="w-full py-2.5 px-4 rounded-xl font-bold text-xs bg-blue-600 hover:bg-blue-700 text-white shadow-sm transition-colors text-center cursor-pointer"
                  >
                    ขอยืมโควต้า
                  </button>
                )}
                <button
                  type="button"
                  onClick={closeModal}
                  className="w-full py-2 rounded-xl font-bold text-xs text-gray-500 hover:bg-gray-100 transition-colors text-center cursor-pointer"
                >
                  {isCentralShort ? 'ปิด' : 'ยกเลิก'}
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}
    </>
  );
}

