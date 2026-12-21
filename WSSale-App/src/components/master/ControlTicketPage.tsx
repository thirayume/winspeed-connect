import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Ticket, RefreshCw, Search, ChevronLeft, ChevronRight, Truck, ArrowDownToLine, Calendar, AlertTriangle, AlertCircle, CheckCircle2, HelpCircle, GitFork, Edit3, Info, X } from 'lucide-react';
import {
  fetchControlTickets,
  fetchControlTicketDetails,
  fetchControlTicketDraws,
  fetchControlTicketTrace,
  updateControlTicketExpiry,
  reconcileCoupon,
  cancelCouponReservation,
  type CouponReconcileResult,
  type CouponReconcileReservation,
} from '../../services/api';
import type { ControlTicketDraw } from '../../types';
import { NativeTraceFinance } from './NativeTraceFinance';
import { VoucherPage } from '../voucher/VoucherPage';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appPrompt, appAlert } from '../ui/AppAlert';
import { formatThaiDate, formatThaiDateTime } from '../../utils/date';

import { Pagination, usePageSize } from '../ui/Pagination';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
type Line = { ListNo: number; GoodCode: string; GoodName: string; QtyTon: number; PricePerTon: number };

export function ControlTicketPage({warningsOnly=false,allowHierarchy=true,initialHierarchy=false}:{warningsOnly?:boolean;allowHierarchy?:boolean;initialHierarchy?:boolean}={}) {
  const [tickets, setTickets] = useState<any[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const loadRequest = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [tab, setTab] = useState<'ACTIVE' | 'RESERVED_FULL' | 'HISTORY' | 'PENDING' | 'ALERTS' | 'UNKNOWN' | 'CUSTOMERS'>(initialHierarchy&&allowHierarchy?'CUSTOMERS':warningsOnly?'ALERTS':'ACTIVE');
  const [expiryFilter,setExpiryFilter]=useState('ALL');
  const [expiryPolicy,setExpiryPolicy]=useState({lifeDays:90,warningDays:30});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = usePageSize('control-tickets', 25);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [sel, setSel] = useState<any | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [draws, setDraws] = useState<ControlTicketDraw[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [expiryNotice, setExpiryNotice] = useState('');
  const [conflictCount, setConflictCount] = useState(0);
  const [reconcile, setReconcile] = useState<CouponReconcileResult | null>(null);
  const [cancellingResId, setCancellingResId] = useState<number | null>(null);
  const [conflictActionError, setConflictActionError] = useState<string | null>(null);

  // Trace Modal state
  const [traceModal, setTraceModal] = useState<{ isOpen: boolean; loading: boolean; data: any | null }>({
    isOpen: false,
    loading: false,
    data: null,
  });

  // Expiry Edit Modal state
  const [editModal, setEditModal] = useState<{
    isOpen: boolean;
    ticket: any | null;
    isUnknown: boolean;
    expiryDate: string;
    strictOverride: boolean;
    reasonCode: string;
    reasonText: string;
    saving: boolean;
    error: string | null;
  }>({
    isOpen: false,
    ticket: null,
    isUnknown: true,
    expiryDate: '',
    strictOverride: false,
    reasonCode: 'POLICY_ADJUSTMENT',
    reasonText: '',
    saving: false,
    error: null,
  });

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  const loadConflictCount = useCallback(async () => {
    if (warningsOnly) return;
    try {
      const conflictResp = await fetchControlTickets({ tab: 'UNKNOWN', page: 1, pageSize: 1, paginated: true });
      if (conflictResp && typeof conflictResp.total === 'number') {
        setConflictCount(conflictResp.total);
      } else if (Array.isArray(conflictResp)) {
        setConflictCount(conflictResp.length);
      }
    } catch {
      // Non-fatal badge fetch
    }
  }, [warningsOnly]);

  useEffect(() => {
    void loadConflictCount();
  }, [loadConflictCount]);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const request = ++loadRequest.current;
    if(tab==='CUSTOMERS'){setLoading(false);return;}
    setLoading(true);
    setLoadError('');
    try {
      const ticketResp = await fetchControlTickets({
        tab,
        expiry:tab==='ALERTS'?expiryFilter:undefined,
        q: debouncedQ.trim() || undefined,
        page,
        pageSize,
        paginated: true,
      }, undefined, { signal: controller.signal });
      if (request !== loadRequest.current) return;
      if (tab === 'UNKNOWN' && ticketResp && typeof ticketResp.total === 'number') {
        setConflictCount(ticketResp.total);
      }
      if (ticketResp && ticketResp.data) {
        setTickets(ticketResp.data);
        setTotalCount(ticketResp.total);
        setTotalPages(ticketResp.totalPages);
        if(ticketResp.expiryPolicy)setExpiryPolicy(ticketResp.expiryPolicy);
      } else if (Array.isArray(ticketResp)) {
        setTickets(ticketResp);
        setTotalCount(ticketResp.length);
        setTotalPages(1);
      }

    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || request !== loadRequest.current) return;
      const code = (e as { data?: { code?: string } })?.data?.code;
      setTickets([]);
      setTotalCount(0);
      setTotalPages(1);
      setLoadError(code === 'COUPON_NATIVE_EDIT_HOLD_REVIEW_REQUIRED' || code === 'COUPON_RECOVERY_REVIEW_REQUIRED'
        ? 'รายการคืนยอดตั๋วอยู่ระหว่างตรวจสอบ กรุณาตรวจคิวใบขนในหน้ากระทบยอดก่อนโหลดอีกครั้ง'
        : 'โหลดรายการตั๋วคุมไม่สำเร็จ กรุณาลองใหม่');
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  }, [tab, debouncedQ, page, pageSize, expiryFilter]);

  useEffect(() => {
    void load();
    return () => {
      loadRequest.current++;
      abortRef.current?.abort();
    };
  }, [load]);

  async function open(t: any) {
    setSel(t);
    setReconcile(null);
    setConflictActionError(null);
    setDetailLoading(true);
    try {
      const exactId = t.exactId || t.CouponID || t.SOID;
      const entityType = t.entityType || (t.CouponID ? 'COUPON' : undefined);
      const [ls, ds, rec] = await Promise.all([
        fetchControlTicketDetails(t.CouponNo || t.DocuNo, { exactId, entityType }) as Promise<Line[]>,
        fetchControlTicketDraws(t.CouponNo || t.DocuNo, { exactId, entityType }),
        t.CouponID != null ? reconcileCoupon(Number(t.CouponID)).catch(() => null) : Promise.resolve(null),
      ]);
      setLines(ls);
      setDraws(ds);
      setReconcile(rec);
    } catch (e) {
      console.error(e);
    }
    setDetailLoading(false);
  }

  async function handleReleaseReservation(reservation: CouponReconcileReservation, isConflictState: boolean) {
    if (!sel) return;
    const defaultReason = isConflictState
      ? 'ยกเลิกยอดจองเนื่องจากยอดตั๋วใน WinSpeed ลดลง'
      : (reservation.isOrphanDraft || !reservation.carrierDocuNo || reservation.carrierDocuNo === 'บิลร่าง')
      ? 'ยกเลิกใบจองร่างค้างลอยที่ไม่ได้บันทึกบิล'
      : 'ปล่อยยอดจองค้างหลังตรวจสอบรายการ';
    const docLabel = reservation.carrierDocuNo ? ` (${reservation.carrierDocuNo})` : '';
    const reason = await appPrompt(`ระบุเหตุผลการปล่อยยอดจอง #${reservation.id}${docLabel}:`, defaultReason);
    if (reason === null) return;
    if (!reason.trim()) {
      void appAlert('กรุณาระบุเหตุผลการปล่อยยอดจอง', 'warning');
      return;
    }
    setCancellingResId(reservation.id);
    setConflictActionError(null);
    try {
      await cancelCouponReservation(reservation.id, reason.trim());
      await Promise.all([open(sel), load()]);
    } catch (err: any) {
      setConflictActionError(err?.message || 'ไม่สามารถปล่อยยอดจองได้ กรุณาตรวจสอบสิทธิ์หรือสถานะการจอง');
    } finally {
      setCancellingResId(null);
    }
  }

  async function handleOpenTrace(docuNo: string, e?: React.MouseEvent, exactId?: number, entityType?: string) {
    if (e) e.stopPropagation();
    setTraceModal({ isOpen: true, loading: true, data: null });
    try {
      const trace = await fetchControlTicketTrace(docuNo, exactId ? { exactId, entityType } : undefined);
      setTraceModal({ isOpen: true, loading: false, data: trace });
    } catch (err: any) {
      console.error(err);
      setTraceModal({ isOpen: true, loading: false, data: null });
    }
  }

  function handleOpenEditModal(ticket: any, e?: React.MouseEvent) {
    if (e) e.stopPropagation();
    const currentExp = ticket.expiryDate || ticket.ExpiryDate || '';
    setEditModal({
      isOpen: true,
      ticket,
      isUnknown: !currentExp,
      expiryDate: currentExp,
      strictOverride: Boolean(ticket.strictOverride || ticket.StrictOverrideFlag),
      reasonCode: 'POLICY_ADJUSTMENT',
      reasonText: '',
      saving: false,
      error: null,
    });
  }

  async function handleSaveExpiry() {
    if (!editModal.ticket) return;
    setEditModal(prev => ({ ...prev, saving: true, error: null }));
    try {
      const exactId = editModal.ticket.exactId || editModal.ticket.CouponID || editModal.ticket.SOID;
      const result = await updateControlTicketExpiry(editModal.ticket.CouponNo || editModal.ticket.DocuNo, {
        exactId: exactId ? Number(exactId) : undefined,
        expiryDate: editModal.isUnknown ? null : editModal.expiryDate,
        strictOverride: editModal.strictOverride,
        reasonCode: editModal.reasonCode,
        reasonText: editModal.reasonText,
      });
      setExpiryNotice(result.alertsPending ? 'บันทึกวันหมดอายุแล้ว แต่ยังปรับปรุงรายการแจ้งเตือนไม่สำเร็จ กรุณาแจ้งผู้ดูแลระบบ' : '');
      setEditModal(prev => ({ ...prev, isOpen: false, saving: false }));
      load();
    } catch (err: any) {
      setEditModal(prev => ({ ...prev, saving: false, error: err?.message || 'บันทึกไม่สำเร็จ' }));
    }
  }

  const rem = (t: any) => {
    if (t.AvailableQtyTon != null) return Number(t.AvailableQtyTon);
    return Math.max(0, Number(t.TotalQtyTon || 0) - Number(t.DrawnQtyTon || 0));
  };


  return (
    <div className="h-full min-w-0 flex flex-col overflow-hidden" style={{ background: '#F1EFE8' }}>
      {expiryNotice && <div role="status" className="mx-4 mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{expiryNotice}</div>}
      {/* Header */}
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {sel && (
            <button
              onClick={() => { setSel(null); setReconcile(null); setConflictActionError(null); }}
              className="h-8 w-8 flex items-center justify-center rounded-lg border border-gray-200 hover:bg-gray-50"
            >
              <ChevronLeft size={16} />
            </button>
          )}
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
              <Ticket className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" />
              {sel ? `ตั๋วคุม ${sel.DocuNo}` : 'ชุดตั๋วคุม'}
            </h1>
            <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">
              {sel
                ? `${sel.CustName} · พร้อมใช้ ${formatQty(rem(sel), 2)} ${sel.GoodUnitName || 'ไม่ระบุ'} · ติดตามอายุและการเบิกใช้ตามสายเอกสารแท้`
                : 'ใบสั่งจอง (103) → ใบอนุมัติ (AI) → ใบสั่งขาย (104) → ตั๋ว → ใบตัดตั๋วปุ๋ย (116) → ใบส่งของ (107)'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={load}
            className="h-10 px-3.5 flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white text-xs font-bold text-[#0C447C] hover:bg-gray-50 shadow-sm"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin text-gray-400' : 'text-[#0C447C]'} />
            รีเฟรช
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-0 sm:p-6">
        {!sel ? (
          <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 shadow-sm overflow-hidden flex flex-col">
            <div className="flex border-b border-gray-100 px-2 pt-2 bg-gray-50/50 overflow-x-auto">
              {!warningsOnly&&<>
              <button
                onClick={() => { setTab('ACTIVE'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === 'ACTIVE'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                คงเหลือพร้อมใช้ (Active)
              </button>
              <button
                onClick={() => { setTab('RESERVED_FULL'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === 'RESERVED_FULL'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                ถูกจองเต็ม (Reserved)
              </button>
              <button
                onClick={() => { setTab('HISTORY'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === 'HISTORY'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                ประวัติ (ใช้หมดแล้ว)
              </button>
              <button
                onClick={() => { setTab('PENDING'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === 'PENDING'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                รอยืนยัน / รอออกตั๋ว
              </button>
              </>}
              <button
                onClick={() => { setTab('ALERTS'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  tab === 'ALERTS'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                เตือนอายุตั๋ว
              </button>
              {!warningsOnly&&<button
                onClick={() => { setTab('UNKNOWN'); setPage(1); }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                  tab === 'UNKNOWN'
                    ? 'border-[#0C447C] text-[#0C447C]'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                <span>รอตรวจสอบ (Review)</span>
                {conflictCount > 0 && (
                  <span className="px-1.5 py-0.5 text-[11px] font-bold rounded-full bg-red-600 text-white">
                    {conflictCount}
                  </span>
                )}
              </button>}
              {allowHierarchy&&<button className={`px-4 py-2 text-sm whitespace-nowrap border-b-2 ${tab==='CUSTOMERS'?'border-[#0C447C] text-[#0C447C]':'border-transparent text-gray-500'}`} onClick={()=>{setTab('CUSTOMERS');setPage(1);}}>รายชื่อตามสังกัด</button>}
            </div>
            {!warningsOnly && tab !== 'CUSTOMERS' && conflictCount > 0 && (
              <div role="alert" className="px-5 py-3 bg-red-50 border-b border-red-200 text-red-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="flex items-start gap-2">
                  <AlertTriangle size={16} className="text-red-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold">พบตั๋วคุม {conflictCount} รายการที่ยอดคงเหลือใน WinSpeed น้อยกว่ายอดจองใน Sale-App</div>
                    <div className="text-red-700">อาจเกิดจากการคืนตั๋ว (Credit Note 109), ล้างตั๋ว หรือตัดตั๋วตรงใน WinSpeed — กรุณาตรวจสอบและปรับ/ยกเลิกยอดจองค้าง</div>
                  </div>
                </div>
                {tab !== 'UNKNOWN' && (
                  <button
                    onClick={() => { setTab('UNKNOWN'); setPage(1); }}
                    className="px-3 py-1.5 rounded-lg bg-red-600 text-white font-bold hover:bg-red-700 whitespace-nowrap self-start sm:self-center"
                  >
                    ดูรายการที่ต้องตรวจสอบ ({conflictCount})
                  </button>
                )}
              </div>
            )}
            {tab==='CUSTOMERS'?<VoucherPage/>:<>
            {tab==='ALERTS'&&<div className="px-5 py-3 bg-amber-50 text-sm space-y-2">
              <p>อายุมาตรฐาน {expiryPolicy.lifeDays} วัน · เตือนล่วงหน้า {expiryPolicy.warningDays} วัน · หมดอายุแล้วยังใช้ได้ พร้อมบันทึก audit เมื่อใช้</p>
              <p className="text-xs">คงเหลือจริง − จองค้าง = พร้อมใช้ · รวมตั๋วที่ถูกจองเต็ม · เรียงวันหมดอายุเก่าก่อน</p>
              <div className="flex gap-2 flex-wrap" aria-label="กรองอายุตั๋ว">{[['ALL','ทั้งหมดในช่วงเตือน'],['EXPIRED','หมดอายุแล้ว'],['TODAY','หมดอายุวันนี้'],['NEAR_EXPIRY','ใกล้หมดอายุ']].map(([key,label])=><button key={key} aria-pressed={expiryFilter===key} onClick={()=>{setExpiryFilter(key);setPage(1);}} className={`px-3 py-1 rounded-lg border ${expiryFilter===key?'bg-[#0C447C] text-white':'bg-white'}`}>{label}</button>)}</div>
            </div>}
            <div className="px-5 py-3 border-b border-gray-100 flex items-center gap-4">
              <div className="flex-1 flex items-center gap-2">
                <Search size={14} className="text-gray-400" />
                <input
                  value={q}
                  onChange={e => { setQ(e.target.value); setPage(1); }}
                  placeholder="ค้นหา ลูกค้า / เลขตั๋ว / เลขที่ยืนยัน / สินค้า..."
                  className="flex-1 text-sm outline-none bg-transparent"
                />
              </div>
              {!loading && !loadError && <span className="text-xs text-gray-400 font-medium">{totalCount} ตั๋ว</span>}
            </div>
            {loading ? (
              <div className="py-16 flex justify-center">
                <RefreshCw size={26} className="animate-spin text-gray-300" />
              </div>
            ) : loadError ? (
              <p role="alert" className="py-12 text-center text-sm text-amber-800">{loadError}</p>
            ) : tickets.length === 0 ? (
              <p className="py-12 text-center text-sm text-gray-400">ไม่พบตั๋วคุมในหมวดนี้</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-full">
                  <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                    <tr>
                      <th className="px-4 py-3 text-left whitespace-nowrap">เลขตั๋ว / คูปอง</th>
                      <th className="px-4 py-3 text-left whitespace-nowrap">ลูกค้า</th>
                      <th className="px-4 py-3 text-left whitespace-nowrap">สินค้า</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">สถานะอายุตั๋ว</th>
                      <th className="px-4 py-3 text-right whitespace-nowrap">ออกตั๋ว</th>
                      <th className="px-4 py-3 text-right whitespace-nowrap">คงเหลือจริง</th>
                      <th className="px-4 py-3 text-right whitespace-nowrap">จองค้าง</th>
                      <th className="px-4 py-3 text-right whitespace-nowrap">พร้อมใช้</th>
                      <th className="px-4 py-3 text-center whitespace-nowrap">การจัดการ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {tickets.map(t => {
                      const total = Number(t.IssuedQtyTon || t.TotalQtyTon || 0);
                      const nativeRem = Number(t.NativeRemainingQtyTon != null ? t.NativeRemainingQtyTon : rem(t));
                      const reserved = Number(t.ReservedQtyTon || 0);
                      const available = Number(t.AvailableQtyTon != null ? t.AvailableQtyTon : rem(t));
                      const expStatus = t.expiryStatus || t.expiry?.status || 'UNKNOWN';
                      const unit = t.GoodUnitName || 'ไม่ระบุ';
                      const stableKey = t.entityKey || (t.CouponID ? `coupon:${t.CouponID}` : `booking:${t.SOID}:${t.ListNo || 1}`);
                      const isConflictRow = Boolean(t.hasConflict || t.hasShortfall || available < 0 || nativeRem < 0);

                      return (
                        <tr
                          key={stableKey}
                          onClick={() => {if(!warningsOnly)open(t);}}
                          className={`${isConflictRow ? 'bg-red-50/40 hover:bg-red-50/70' : 'hover:bg-blue-50/40'} cursor-pointer transition-colors`}
                        >
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            <div className="font-mono font-bold text-[#0C447C] flex items-center gap-1.5">
                              <span>{t.CouponNo || t.DisplayDocuNo || t.DocuNo}</span>
                              {t.CouponID && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-blue-100 text-blue-800 font-mono font-medium">
                                  #{t.CouponID}
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-gray-400 font-mono">
                              {t.BookingDocuNo && <span>จอง: {t.BookingDocuNo} </span>}
                              {t.AppvDocuNo && <span className="text-blue-600">AI: {t.AppvDocuNo}</span>}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-gray-700 max-w-[180px] truncate" title={t.CustName}>
                            <div className="font-medium text-xs sm:text-sm">{t.CustName}</div>
                            <div className="text-[10px] text-gray-400 font-mono">ID: {t.CustID}</div>
                          </td>
                          <td className="px-4 py-2.5 text-gray-700 max-w-[180px] truncate" title={t.GoodName}>
                            <div className="font-medium text-xs truncate">{t.GoodName || '-'}</div>
                            <div className="text-[10px] text-gray-400 font-mono">{t.GoodCode || ''}</div>
                          </td>
                          <td className="px-4 py-2.5 text-center whitespace-nowrap">
                            <ExpiryBadge status={expStatus} daysRemaining={t.daysRemaining} expiryDate={t.expiryDate} />
                            <div className="text-[10px] text-gray-500 mt-1">{t.expirySource==='DEFAULT'?`อายุมาตรฐาน ${t.ticketLifeDays} วัน`:t.expirySource==='CONTROL_TICKET'?'วันที่กำหนดบนตั๋วคุม':t.expirySource==='TICKET'?'วันที่กำหนดบนตั๋ว':''}</div>
                          </td>
                          <td className="px-4 py-2.5 text-right text-gray-600 whitespace-nowrap font-medium tabular-nums">
                            {formatQty(total, 2)} <span className="text-[10px] text-gray-400">{unit}</span>
                          </td>
                          <td className="px-4 py-2.5 text-right text-gray-700 whitespace-nowrap font-medium tabular-nums">
                            {t.NativeRemainingQtyTon != null ? `${formatQty(nativeRem, 2)} ` : '-'}
                            {t.NativeRemainingQtyTon != null && <span className="text-[10px] text-gray-400">{unit}</span>}
                          </td>
                          <td className="px-4 py-2.5 text-right text-amber-600 whitespace-nowrap font-medium tabular-nums">
                            {reserved > 0 ? `${formatQty(reserved, 2)} ` : '-'}
                            {reserved > 0 && <span className="text-[10px] text-amber-500">{unit}</span>}
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap font-bold tabular-nums">
                            {t.AvailableQtyTon != null ? (
                              isConflictRow ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 text-red-700 text-xs font-bold">
                                  <AlertCircle size={12} />
                                  {t.hasShortfall || available < 0
                                    ? `ขาด ${formatQty(t.shortfallQty || Math.abs(available), 2)} ${unit}`
                                    : `${formatQty(available, 2)} ${unit}`}
                                </span>
                              ) : (
                                <span className={available > 0 ? 'text-green-600' : 'text-gray-400'}>
                                  {formatQty(available, 2)} <span className="text-[10px] text-gray-400">{unit}</span>
                                </span>
                              )
                            ) : (
                              <span className="text-gray-400 text-xs font-normal">รอออกตั๋ว</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-center whitespace-nowrap" onClick={e => e.stopPropagation()}>
                            {!warningsOnly&&<div className="flex items-center justify-center gap-1.5">
                              <button
                                onClick={e => handleOpenTrace(t.CouponNo || t.DocuNo, e, t.exactId || t.CouponID || t.SOID, t.entityType)}
                                title="สืบย้อนเส้นทาง Universal Native Chain (R1-03)"
                                className="px-2 py-1 rounded-md text-[11px] font-bold border border-blue-200 bg-blue-50 text-[#0C447C] hover:bg-blue-100 flex items-center gap-1"
                              >
                                <GitFork size={12} /> Trace
                              </button>
                              <button
                                onClick={e => handleOpenEditModal(t, e)}
                                title="ตั้งค่า/แก้ไขวันหมดอายุ"
                                className="px-2 py-1 rounded-md text-[11px] font-bold border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 flex items-center gap-1"
                              >
                                <Edit3 size={12} /> อายุ
                              </button>
                            </div>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Server-Side Pagination Controls */}
            <div className="px-4 py-3 border-t border-gray-100 bg-gray-50/50">
              <Pagination
                page={page}
                total={totalCount}
                pageSize={pageSize}
                onPageChange={setPage}
                onPageSizeChange={n => { setPageSize(n); setPage(1); }}
                unit="ใบ"
                disabled={loading}
              />
            </div>
            </>}
          </div>
        ) : (
          /* Detail View for Selected Ticket */
          <div className="space-y-5">
            {/* Top Stat Cards */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Stat label={`ออกตั๋วทั้งหมด (${sel.GoodUnitName || 'ไม่ระบุ'})`} value={formatQty(Number(sel.IssuedQtyTon || sel.TotalQtyTon || 0), 2)} color="#0C447C" />
              <Stat label={`คงเหลือในคลัง (${sel.GoodUnitName || 'ไม่ระบุ'})`} value={formatQty(Number(sel.NativeRemainingQtyTon != null ? sel.NativeRemainingQtyTon : rem(sel)), 2)} color="#3B82F6" />
              <Stat label={`จองค้าง (${sel.GoodUnitName || 'ไม่ระบุ'})`} value={formatQty(Number(sel.ReservedQtyTon || 0), 2)} color="#D97706" />
              <Stat
                label={`พร้อมใช้ (${sel.GoodUnitName || 'ไม่ระบุ'})`}
                value={formatQty(Number(sel.AvailableQtyTon != null ? sel.AvailableQtyTon : rem(sel)), 2)}
                color={sel.hasConflict || sel.hasShortfall || Number(sel.AvailableQtyTon ?? rem(sel)) < 0 ? '#DC2626' : '#059669'}
              />
            </div>
            {(() => {
              const isConflictState = Boolean(reconcile?.hasConflict || reconcile?.hasShortfall || sel.hasConflict || sel.hasShortfall);
              const activeReservations = reconcile?.activeReservations || [];
              if (!isConflictState && activeReservations.length === 0) return null;

              const statusBadge = (r: CouponReconcileReservation) => {
                if (r.isOrphanDraft) return { label: 'บิลร่างค้างลอย', cls: 'bg-rose-100 text-rose-800 border-rose-200' };
                const s = String(r.soStatus || '').toUpperCase();
                if (s === 'DRAFT') return { label: 'บิลร่าง', cls: 'bg-amber-100 text-amber-800 border-amber-200' };
                if (s === 'CONFIRMED' || s === 'PENDING_PICKING' || s === 'PICKING' || s === 'READY') return { label: 'ยืนยันแล้ว', cls: 'bg-blue-100 text-blue-800 border-blue-200' };
                if (s === 'SHIPPED' || s === 'LOADED' || s === 'IMPORTED' || s === 'DELIVERED') return { label: 'ส่งของแล้ว', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
                if (s === 'CANCELLED') return { label: 'ยกเลิกแล้ว', cls: 'bg-gray-200 text-gray-700 border-gray-300' };
                return { label: s || 'จองค้าง', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
              };

              const reservationsTable = (
                <div className={`bg-white rounded-xl border p-3 space-y-2 ${isConflictState ? 'border-red-100' : 'border-blue-100'}`}>
                  <div className="text-xs font-bold text-gray-700">
                    รายการจองค้างใน Sale-App ({activeReservations.length} รายการ)
                  </div>
                  {activeReservations.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="text-gray-400 border-b border-gray-100 whitespace-nowrap">
                          <tr>
                            <th className="py-1.5 pr-2 text-left">ID / ใบจอง</th>
                            <th className="py-1.5 pr-2 text-left">วันที่จอง</th>
                            <th className="py-1.5 pr-2 text-left">ทริป</th>
                            <th className="py-1.5 pr-2 text-left">ทะเบียน / ผู้รับสิทธิ์</th>
                            <th className="py-1.5 pr-2 text-center">สถานะบิล</th>
                            <th className="py-1.5 pr-2 text-right">ตัดแล้ว / คงเหลือจอง</th>
                            <th className="py-1.5 text-right">จัดการ</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50">
                          {activeReservations.map(r => {
                            const st = statusBadge(r);
                            return (
                              <tr key={r.id}>
                                <td className="py-1.5 pr-2 font-mono whitespace-nowrap">
                                  <div>#{r.id}</div>
                                  <div className="text-[11px] text-[#0C447C] font-semibold">
                                    {r.carrierDocuNo || (r.isOrphanDraft ? 'บิลร่างค้าง' : '-')}
                                  </div>
                                </td>
                                <td className="py-1.5 pr-2 text-gray-600 whitespace-nowrap tabular-nums">
                                  {r.createdAt ? formatThaiDateTime(r.createdAt) : '-'}
                                </td>
                                <td className="py-1.5 pr-2 font-mono text-gray-600 whitespace-nowrap">
                                  {r.tripNo || (r.tripId ? `#${r.tripId}` : '-')}
                                </td>
                                <td className="py-1.5 pr-2 text-gray-700">
                                  <div className="whitespace-nowrap">{r.tripPlate || '-'}</div>
                                  <div className="text-[11px] text-gray-500 truncate max-w-[160px]" title={r.beneficiaryName || r.beneficiaryCustId || ''}>
                                    {r.beneficiaryName || r.beneficiaryCustId || '-'}
                                  </div>
                                </td>
                                <td className="py-1.5 pr-2 text-center whitespace-nowrap">
                                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${st.cls}`}>
                                    {st.label}
                                  </span>
                                </td>
                                <td className="py-1.5 pr-2 text-right font-mono whitespace-nowrap tabular-nums">
                                  <span className="text-blue-600">{formatQty(r.consumedQty || 0, 2)}</span>
                                  <span className="text-gray-400 mx-1">/</span>
                                  <span className="font-bold text-amber-700">{formatQty(r.remainingReservedQty, 2)}</span>
                                </td>
                                <td className="py-1.5 text-right whitespace-nowrap">
                                  <button
                                    disabled={cancellingResId === r.id}
                                    onClick={() => handleReleaseReservation(r, isConflictState)}
                                    className={`px-2 py-1 rounded-lg font-bold disabled:opacity-50 ${
                                      isConflictState
                                        ? 'bg-red-600 text-white hover:bg-red-700'
                                        : 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                                    }`}
                                  >
                                    {cancellingResId === r.id ? 'กำลังปล่อย...' : 'ปล่อยยอดจอง'}
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="text-xs text-gray-400">ไม่พบรายการจองค้างที่เปิดอยู่</p>
                  )}
                </div>
              );

              return (
                <div className={`border rounded-2xl p-4 space-y-4 ${isConflictState ? 'bg-red-50 border-red-200' : 'bg-blue-50/50 border-blue-200'}`}>
                  <div className="flex items-start gap-2.5">
                    {isConflictState ? (
                      <AlertCircle size={18} className="text-red-600 shrink-0 mt-0.5" />
                    ) : (
                      <Info size={18} className="text-[#0C447C] shrink-0 mt-0.5" />
                    )}
                    <div className={`space-y-1 text-xs ${isConflictState ? 'text-red-900' : 'text-blue-950'}`}>
                      <div className="font-bold text-sm">
                        {isConflictState ? 'ยอดตั๋ว WinSpeed ขัดแย้งกับยอดจองใน Sale-App' : 'รายการจองค้างใน Sale-App'}
                      </div>
                      <div>
                        WinSpeed คงเหลือจริง{' '}
                        <strong>{formatQty(Number(reconcile?.nativeRemaQty ?? sel.NativeRemainingQtyTon ?? 0), 2)}</strong>{' '}
                        · ยอดจองค้างใน Sale-App{' '}
                        <strong>{formatQty(Number(reconcile?.activeReservedQty ?? sel.ReservedQtyTon ?? 0), 2)}</strong>{' '}
                        {(reconcile?.hasShortfall || sel.hasShortfall) && (
                          <>
                            · <span className="font-bold text-red-700">ขาด {formatQty(Number(reconcile?.shortfallQty ?? sel.shortfallQty ?? 0), 2)} {sel.GoodUnitName || 'หน่วย'}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  {conflictActionError && (
                    <div role="alert" className="p-2.5 rounded-xl bg-white border border-red-300 text-xs text-red-700 font-medium">
                      {conflictActionError}
                    </div>
                  )}
                  {isConflictState ? (
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <div className="bg-white rounded-xl border border-red-100 p-3 space-y-2">
                        <div className="text-xs font-bold text-gray-700">ความเคลื่อนไหวฝั่ง WinSpeed</div>
                        {reconcile?.nativeMovements && reconcile.nativeMovements.length > 0 ? (
                          <div className="space-y-1.5 text-xs">
                            {reconcile.nativeMovements.map((m, idx) => (
                              <div key={`${m.type}-${m.docuId ?? idx}`} className="flex items-center justify-between py-1 border-b border-gray-50 last:border-b-0">
                                <div>
                                  <span className="font-semibold text-gray-800">{m.label}</span>
                                  {m.docuNo && <span className="ml-2 font-mono text-[#0C447C]">{m.docuNo}</span>}
                                  {m.docuDate && <span className="ml-2 text-gray-400">{formatThaiDate(m.docuDate)}</span>}
                                  {m.documentHidden && <span className="ml-2 text-gray-400">(นอกช่วงวันที่แสดง)</span>}
                                </div>
                                <span className="font-mono font-bold text-red-700 tabular-nums">{formatQty(m.qty, 2)}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-xs text-gray-400">ไม่พบเอกสารลดยอดเพิ่มเติมในช่วงข้อมูลที่แสดง</p>
                        )}
                      </div>
                      {reservationsTable}
                    </div>
                  ) : (
                    reservationsTable
                  )}
                </div>
              );
            })()}
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 flex flex-col justify-between">
              <div className="text-xs text-gray-400">สถานะอายุตั๋ว</div>
              <div className="mt-1 flex items-center justify-between">
                <ExpiryBadge
                    status={sel.expiryStatus || sel.expiry?.status || 'UNKNOWN'}
                    daysRemaining={sel.daysRemaining}
                    expiryDate={sel.expiryDate}
                  />
                  <button
                    onClick={() => handleOpenEditModal(sel)}
                    className="px-2.5 py-1 text-xs font-bold rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-[#0C447C] flex items-center gap-1 shadow-xs"
                  >
                    <Edit3 size={12} /> แก้ไข
                  </button>
                </div>
              </div>

            {/* Candidate Restriction Banner */}
            <div className="p-3.5 rounded-2xl bg-blue-50/70 border border-blue-200 text-blue-900 text-xs flex items-center gap-2">
              <Info size={16} className="text-blue-600 shrink-0" />
              <span>
                <strong>นโยบายสิทธิ์การใช้ตั๋วคุม:</strong> Prefix ของลูกค้า ({sel.CustID}) เป็นเพียง candidate
                ในการค้นหา ไม่ใช่สิทธิ์เบิกข้ามลูกค้าร่วมกันโดยอัตโนมัติ ห้ามแชร์สิทธิ์โดยไม่มี authorized relationship
              </span>
            </div>

            {/* Action Bar */}
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-gray-700 flex items-center gap-1.5">
                <Ticket size={16} /> รายการและประวัติการตัดของตั๋ว {sel.DocuNo}
              </h2>
              <button
                onClick={() => handleOpenTrace(sel.DocuNo)}
                className="px-3 py-1.5 rounded-xl border border-blue-300 bg-blue-600 text-white font-bold text-xs flex items-center gap-1.5 hover:bg-blue-700 shadow-sm transition-colors"
              >
                <GitFork size={14} /> ดูผังเส้นทางสมบูรณ์ (Native Trace Chain)
              </button>
            </div>

            {/* Product Lines in Ticket */}
            <Panel title="รายการสินค้าในตั๋วคุม (One Ticket Per Product Breakdown)" loading={detailLoading}>
              <table className="w-full text-sm min-w-full">
                <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                  <tr>
                    <th className="px-4 py-2 text-left whitespace-nowrap">ลำดับ</th>
                    <th className="px-4 py-2 text-left whitespace-nowrap">รหัส/ชื่อสินค้า</th>
                    <th className="px-4 py-2 text-right whitespace-nowrap">จำนวน ({sel.GoodUnitName || 'หน่วย'})</th>
                    <th className="px-4 py-2 text-right whitespace-nowrap">กระสอบ / {sel.GoodUnitName || 'หน่วย'}</th>
                    <th className="px-4 py-2 text-right whitespace-nowrap">ราคา/{sel.GoodUnitName || 'หน่วย'} (บาท)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {lines.map(l => (
                    <tr key={l.ListNo}>
                      <td className="px-4 py-2 text-gray-400 font-mono text-xs">{l.ListNo}</td>
                      <td className="px-4 py-2 whitespace-nowrap font-medium text-gray-800">
                        {l.GoodName || l.GoodCode}
                      </td>
                      <td className="px-4 py-2 text-right font-bold text-[#0C447C] whitespace-nowrap tabular-nums">
                        {formatQty(l.QtyTon || 0, 2)}
                      </td>
                      <td className="px-4 py-2 text-right text-gray-500 whitespace-nowrap tabular-nums">
                        {formatNumber((l as any).BagPerTon || 20, 0)}
                      </td>
                      <td className="px-4 py-2 text-right text-gray-600 whitespace-nowrap tabular-nums">
                        {formatMoney(l.PricePerTon || 0)}
                      </td>
                    </tr>
                  ))}
                  {lines.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-gray-400 whitespace-nowrap">
                        ไม่มีข้อมูลรายการสินค้า
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Panel>

            {/* History of Draws (SO 104) */}
            <Panel title={`ประวัติการตัดเบิก (${draws.length} ครั้ง)`} loading={detailLoading}>
              <table className="w-full text-sm min-w-full">
                <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                  <tr>
                    <th className="px-4 py-2 text-left whitespace-nowrap">เลขที่ใบสั่งขาย (104)</th>
                    <th className="px-4 py-2 text-center whitespace-nowrap">วันที่ส่ง</th>
                    <th className="px-4 py-2 text-left whitespace-nowrap">ทะเบียนรถ</th>
                    <th className="px-4 py-2 text-right whitespace-nowrap">ตัดออก ({sel.GoodUnitName || 'หน่วย'})</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {draws.map(d => (
                    <tr key={String(d.SOID)} className="hover:bg-gray-50/50">
                      <td className="px-4 py-2 font-mono text-xs font-bold text-[#0C447C] whitespace-nowrap">
                        {d.DocuNo}
                      </td>
                      <td className="px-4 py-2 text-center text-xs text-gray-500 whitespace-nowrap">
                        {d.DocuDate ? formatThaiDate(d.DocuDate) : '-'}
                      </td>
                      <td className="px-4 py-2 text-xs text-gray-600 flex items-center gap-1 whitespace-nowrap">
                        {d.TruckPlate ? (
                          <>
                            <Truck size={12} className="text-gray-400" />
                            {d.TruckPlate}
                          </>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="px-4 py-2 text-right font-semibold whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 text-amber-700 tabular-nums">
                          <ArrowDownToLine size={12} className="text-amber-500" />
                          {formatQty(d.DrawnQtyTon, 2)}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {draws.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-gray-400 whitespace-nowrap">
                        ยังไม่มีประวัติการตัดเบิก
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Panel>
          </div>
        )}
      </div>

      {/* ── Native Trace Modal (SO-04) ─────────────────────────────── */}
      {traceModal.isOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 backdrop-blur-xs">
          <div className="bg-white w-full max-w-3xl rounded-3xl shadow-xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-gradient-to-r from-gray-50 to-white">
              <div className="flex items-center gap-2">
                <GitFork size={18} className="text-[#0C447C]" />
                <h3 className="font-bold text-gray-800 text-base">เส้นทางเอกสาร</h3>
              </div>
              <button
                onClick={() => setTraceModal({ isOpen: false, loading: false, data: null })}
                className="p-1 rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-6">
              {traceModal.loading ? (
                <div className="py-12 flex justify-center">
                  <RefreshCw size={28} className="animate-spin text-gray-300" />
                </div>
              ) : traceModal.data ? (
                <>
                  {/* Visual Breadcrumb Steps */}
                  <div className="p-4 rounded-2xl bg-blue-50/50 border border-blue-100 text-xs flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-1.5 font-bold text-[#0C447C]">
                      <span>1. ใบจอง (I/K)</span>
                      <ChevronRight size={14} className="text-gray-400" />
                      <span>2. ยืนยัน (AI)</span>
                      <ChevronRight size={14} className="text-gray-400" />
                      <span>3. ใบสั่งขาย (104)</span>
                      <ChevronRight size={14} className="text-gray-400" />
                      <span>4. คูปอง (C/D)</span>
                      <ChevronRight size={14} className="text-gray-400" />
                      <span>5. เบิก (116)</span>
                      <ChevronRight size={14} className="text-gray-400" />
                      <span>6. ใบส่งของ (107)</span>
                    </div>
                  </div>

                  {/* Truncated Graph Warning Banner (R2-04) */}
                  {traceModal.data.truncated && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-2xl text-amber-900 text-xs flex items-start gap-2.5">
                      <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                      <div className="space-y-0.5">
                        <div className="font-bold">ข้อมูลเส้นทางยังไม่ครบ (Truncated Graph)</div>
                        <div className="text-amber-800 text-[11px]">
                          ตรวจพบเอกสารเกี่ยวเนื่องเกินขอบเขตจำกัดการสืบค้น ({traceModal.data.reasons?.join(', ') || 'Budget limit reached'}) — กรุณาอย่ายึดถือข้อมูลนี้เป็นหลักฐานสรุปยอดสมบูรณ์หรือการส่งมอบครบถ้วน
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Chain Details */}
                  <div className="space-y-4">
                    {/* 1. Booking */}
                    <div className="border border-gray-200 rounded-2xl p-4 bg-white space-y-2">
                      <div className="text-xs font-bold text-gray-400 uppercase">1. ใบจองและการอนุมัติ (103)</div>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        <div>เลขที่ใบจอง: <strong className="font-mono">{traceModal.data.chain?.booking?.docuNo || '-'}</strong></div>
                        <div>เลขที่ยืนยัน AI: <strong className="font-mono text-[#0C447C]">{traceModal.data.chain?.booking?.appvDocuNo || '-'}</strong></div>
                        <div>ลูกค้า: <strong>{traceModal.data.chain?.booking?.custName || '-'}</strong></div>
                        <div>สถานะอนุมัติ: <strong>{traceModal.data.chain?.booking?.appvFlag || '-'}</strong></div>
                      </div>
                    </div>

                    {/* 2. Delivery */}
                    <div className="border border-gray-200 rounded-2xl p-4 bg-white space-y-2">
                      <div className="text-xs font-bold text-gray-400 uppercase">2. เอกสารส่งของ / ออกตั๋วแท้ (104)</div>
                      {traceModal.data.chain?.deliveries?.length > 0 ? (
                        traceModal.data.chain.deliveries.map((d: any) => (
                          <div key={d.soId} className="p-2.5 bg-gray-50 rounded-xl text-xs flex items-center justify-between">
                            <div>
                              <span className="font-mono font-bold text-blue-700 mr-2">{d.docuNo}</span>
                              <span className="text-gray-500">SOID: {d.soId} · {d.docuDate ? formatThaiDate(d.docuDate) : '-'}</span>
                            </div>
                            <div className="text-gray-600 font-medium">
                              สถานะ: <span className="font-mono font-bold">{d.docuStatus}</span>
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs text-gray-400">ไม่พบใบสั่งขาย (104)</p>
                      )}
                    </div>

                    {/* 3. Coupon */}
                    <div className="border border-gray-200 rounded-2xl p-4 bg-white space-y-2">
                      <div className="text-xs font-bold text-gray-400 uppercase">3. ตั๋วคุม / คูปอง (WFCoupon C/D)</div>
                      {traceModal.data.chain?.coupons?.length > 0 ? (
                        traceModal.data.chain.coupons.map((c: any) => (
                          <div key={c.couponId} className="p-2.5 bg-gray-50 rounded-xl text-xs flex items-center justify-between">
                            <div>
                              <span className="font-mono font-bold text-[#0C447C] mr-2">{c.couponNo}</span>
                              <span className="text-gray-700">{c.goodName}</span>
                            </div>
                            <div className="text-right">
                              <span className="text-gray-500">คงเหลือ: </span>
                              <strong className="text-green-700">{c.remainingQtyTon} {c.unitName}</strong>
                              <span className="text-gray-400 text-[11px] ml-1">/ {c.initialQtyTon}</span>
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs text-gray-400">ไม่พบแถวใน WFCoupon</p>
                      )}
                    </div>

                    <NativeTraceFinance redemptions={traceModal.data.chain?.redemptions} invoices={traceModal.data.chain?.invoices} />
                  </div>
                </>
              ) : (
                <p className="text-center text-sm text-gray-400 py-6">ไม่พบข้อมูลประวัติเส้นทาง</p>
              )}
            </div>

            <div className="px-6 py-3 border-t border-gray-100 bg-gray-50 flex justify-end">
              <button
                onClick={() => setTraceModal({ isOpen: false, loading: false, data: null })}
                className="px-4 py-2 rounded-xl border border-gray-200 bg-white text-xs font-bold text-gray-600 hover:bg-gray-100 shadow-xs"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Expiry Edit Modal (SO-04) ─────────────────────────────── */}
      {editModal.isOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 backdrop-blur-xs">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-xl overflow-hidden flex flex-col">
            <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-gradient-to-r from-gray-50 to-white">
              <div className="flex items-center gap-2">
                <Calendar size={18} className="text-[#0C447C]" />
                <h3 className="font-bold text-gray-800 text-base">
                  ตั้งค่าวันหมดอายุตั๋ว {editModal.ticket?.DocuNo}
                </h3>
              </div>
              <button
                onClick={() => setEditModal(prev => ({ ...prev, isOpen: false }))}
                className="p-1 rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {editModal.error && (
                <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl font-medium">
                  {editModal.error}
                </div>
              )}

              {/* UNKNOWN Toggle */}
              <label className="flex items-center gap-2.5 p-3 rounded-xl border border-gray-200 bg-gray-50/70 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editModal.isUnknown}
                  onChange={e => setEditModal(prev => ({ ...prev, isUnknown: e.target.checked }))}
                  className="rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                />
                <span className="text-xs font-semibold text-gray-700">
                  ไม่ระบุวันหมดอายุ (ตามข้อตกลงธุรกิจ)
                </span>
              </label>

              {/* Expiry Date Input */}
              {!editModal.isUnknown && (
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">วันหมดอายุที่แน่นอน (วว/ดด/ปปปป)</label>
                  <ThaiDatePicker
                    value={editModal.expiryDate}
                    onChange={val => setEditModal(prev => ({ ...prev, expiryDate: val }))}
                    className="w-full p-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#0C447C]"
                  />
                </div>
              )}

              <div className="p-3 rounded-xl border border-amber-200 bg-amber-50/50 text-xs text-amber-900">
                ตั๋วที่พ้นวันหมดอายุยังใช้ได้ แต่ระบบจะแจ้งเตือนและบันทึกเป็นเหตุการณ์ผิดปกติทุกครั้งที่ใช้ (นโยบาย 17/11/2569) · ถ้าไม่กำหนดวัน ใช้อายุมาตรฐาน {expiryPolicy.lifeDays} วันนับจากวันที่ใบสั่งขาย
              </div>

              {/* Reason Code from Active Master */}
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">เหตุผลการปรับปรุง (Reason Master)</label>
                <select
                  value={editModal.reasonCode}
                  onChange={e => setEditModal(prev => ({ ...prev, reasonCode: e.target.value }))}
                  className="w-full p-2.5 rounded-xl border border-gray-200 text-sm bg-white focus:outline-none focus:border-[#0C447C]"
                >
                  <option value="POLICY_ADJUSTMENT">POLICY_ADJUSTMENT — ปรับปรุงตามนโยบาย / ข้อตกลงลูกค้า</option>
                  <option value="OTHER">OTHER — เหตุผลอื่น ๆ (ต้องระบุรายละเอียด)</option>
                </select>
              </div>

              {/* Reason Detail Text */}
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">รายละเอียดเหตุผล (Audit Trail)</label>
                <input
                  type="text"
                  placeholder="ระบุเหตุผลเพื่อบันทึกประวัติ ChangeEvent..."
                  value={editModal.reasonText}
                  onChange={e => setEditModal(prev => ({ ...prev, reasonText: e.target.value }))}
                  className="w-full p-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#0C447C]"
                />
              </div>
            </div>

            <div className="px-6 py-3 border-t border-gray-100 bg-gray-50 flex items-center justify-end gap-2">
              <button
                onClick={() => setEditModal(prev => ({ ...prev, isOpen: false }))}
                className="px-4 py-2 rounded-xl border border-gray-200 bg-white text-xs font-bold text-gray-600 hover:bg-gray-100"
              >
                ยกเลิก
              </button>
              <button
                disabled={editModal.saving}
                onClick={handleSaveExpiry}
                className="px-4 py-2 rounded-xl border border-[#0C447C] bg-[#0C447C] text-white text-xs font-bold hover:bg-blue-900 disabled:opacity-50"
              >
                {editModal.saving ? 'กำลังบันทึก...' : 'บันทึกวันหมดอายุ'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
      <div className="text-xs text-gray-400">{label}</div>
      <div className="text-2xl font-bold mt-1" style={{ color }}>
        {value}
      </div>
    </div>
  );
}

function Panel({ title, loading, children }: { title: string; loading: boolean; children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      <div className="px-5 py-3 border-b border-gray-100">
        <h2 className="text-sm font-bold text-gray-700">{title}</h2>
      </div>
      {loading ? (
        <div className="py-8 flex justify-center">
          <RefreshCw size={20} className="animate-spin text-gray-300" />
        </div>
      ) : (
        <div className="overflow-x-auto">{children}</div>
      )}
    </div>
  );
}

function ExpiryBadge({
  status,
  daysRemaining,
  expiryDate,
}: {
  status: string;
  daysRemaining?: number | null;
  expiryDate?: string | null;
}) {
  switch (status) {
    case 'EXPIRED':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-red-50 text-red-700 border border-red-200">
          <AlertCircle size={12} />
          หมดอายุแล้ว {expiryDate ? `(${formatThaiDate(expiryDate)})` : ''}
        </span>
      );
    case 'TODAY':
      return <span className="inline-flex px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200">หมดอายุวันนี้ (ยังใช้ได้)</span>;
    case 'NEAR_EXPIRY':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200">
          <AlertTriangle size={12} />
          ใกล้หมดอายุ {daysRemaining !== undefined && daysRemaining !== null ? `(อีก ${daysRemaining} วัน)` : ''}
        </span>
      );
    case 'VALID':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
          <CheckCircle2 size={12} />
          ยังไม่หมดอายุ {daysRemaining ? `(อีก ${daysRemaining} วัน)` : ''}
        </span>
      );
    case 'UNKNOWN':
    default:
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-gray-100 text-gray-600 border border-gray-200">
          <HelpCircle size={12} />
          ไม่ระบุวันหมดอายุ
        </span>
      );
  }
}
