import { useCan } from '../../utils/capabilities';
import { useEffect, useState, useCallback, useMemo } from 'react';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { unsavedMessage } from '../../utils/unsaved-changes';
import { FileText, RefreshCw, Plus, X, ArrowRightCircle, AlertTriangle, Package, Send, Clock, User, Printer, Sparkles, Lock } from 'lucide-react';
import { fetchQuotations, createQuotation, updateQuotationStatus, extendQuotationValidity, fetchCustomers, fetchGoods, fetchGiveawayGoods, fetchPrices, listUsers, fetchCustomerTopGoods, fetchCustomerCreditStatus, fetchSystemSettings, fetchQuotationPriceCoverage, getSalesAttributionPreview, type CustomerTopGood, type SalesAttributionPreview } from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import type { Quotation, QuoteStatus, EMCust, EMGood, CurrentPrice, AdminUser, CustomerCreditStatus } from '../../types';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { formatMoney, formatQty } from '../../utils/number';
import { DataSummaryCard } from '../ui/DataSummaryCard';
import { Search, Check } from 'lucide-react';
import { appAlert, appConfirm } from '../ui/AppAlert';
import { SearchableSelect } from '../ui/SearchableSelect';
import { formatThaiDate } from '../../utils/date';
import { RecordTracePopover, SaleOwnerBadge } from '../common/RecordTracePopover';
import { isCreatedOnBehalf } from '../../utils/recordTrace';
import { CreateSODialog } from '../sales/CreateSODialog';
import { CustomerCreditAlertBanner } from '../sales/CustomerCreditAlertBanner';
import { QuotationPrintModal } from './QuotationPrintModal';
import { ExtendMaePuiQuoteModal } from './ExtendMaePuiQuoteModal';
import { isMaePuiGood, getLocalDateStr, parseMaePuiMaxValidDays, formatThaiShortDate } from '../../utils/quotation-policy';
import { isActiveUserOption } from '../../utils/activeRecords';
import { resolveCustomerBillType } from '../../utils/customer-bill-type';
import { isFertilizerGiveaway, giveawayUnitLabel } from '../../utils/giveaway';

import { Pagination, usePageSize } from '../ui/Pagination';
const STATUS_STYLE: Record<QuoteStatus, string> = {
  DRAFT: 'bg-gray-100 text-gray-600', SENT: 'bg-blue-50 text-blue-700', ACCEPTED: 'bg-green-50 text-green-700',
  CONVERTED: 'bg-emerald-50 text-emerald-700', EXPIRED: 'bg-amber-50 text-amber-700', CANCELLED: 'bg-red-50 text-red-600',
};

type WorkView = 'ACTIVE' | 'HISTORY';

const HISTORY_STATUSES = new Set<QuoteStatus>(['CONVERTED', 'CANCELLED', 'EXPIRED']);
const ACTIVE_STATUS_OPTIONS: QuoteStatus[] = ['ACCEPTED', 'SENT', 'DRAFT'];
const HISTORY_STATUS_OPTIONS: QuoteStatus[] = ['CONVERTED', 'EXPIRED', 'CANCELLED'];
const ACTIVE_STATUS_ORDER: Record<string, number> = { ACCEPTED: 0, SENT: 1, DRAFT: 2 };
const HISTORY_STATUS_ORDER: Record<string, number> = { CONVERTED: 0, EXPIRED: 1, CANCELLED: 2 };
const STATUS_LABEL: Record<QuoteStatus, string> = {
  DRAFT: 'ร่าง',
  SENT: 'ส่งแล้ว / รอยืนยัน',
  ACCEPTED: 'ยืนยันแล้ว / พร้อมออกบิล',
  CONVERTED: 'ออกบิลแล้ว',
  EXPIRED: 'หมดอายุ',
  CANCELLED: 'ยกเลิก / ปฏิเสธ',
};

export function QuotationPage() {
  const [quotes, setQuotes]   = useState<Quotation[]>([]);
  const [loading, setLoading] = useState(true);
  const can = useCan();
  const [showCreate, setShowCreate] = useState(false);
  const [busyId, setBusyId]   = useState<number | null>(null);
  const [convertQuoteId, setConvertQuoteId] = useState<number | null>(null);
  const [focusedQuoteId, setFocusedQuoteId] = useState<number | null>(null);
  const [printQuoteId, setPrintQuoteId] = useState<number | null>(null);
  const [extendQuote, setExtendQuote] = useState<Quotation | null>(null);
  const [maePuiMaxDays, setMaePuiMaxDays] = useState(3);
  const [feedbackBanner, setFeedbackBanner] = useState('');
  const navParams = useAppStore(s => s.navParams);
  const clearNavParams = useAppStore(s => s.clearNavParams);

  // Pagination & Sorting
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [workView, setWorkView] = useState<WorkView>('ACTIVE');
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = usePageSize('quotations', 50);
  const [sortConfig] = useState<{ key: string; direction: 'asc' | 'desc' }>({ key: 'Id', direction: 'desc' });

  const load = useCallback(async () => {
    setLoading(true);
    try { setQuotes(await fetchQuotations()); } catch (e) { console.error(e); }
    setLoading(false);
  }, []);
  useEffect(() => {
    load();
    fetchSystemSettings()
      .then(res => setMaePuiMaxDays(parseMaePuiMaxValidDays(res.raw, res.settings)))
      .catch(() => {});
  }, [load]);

  useEffect(() => {
    if (!navParams?.quoteId && !navParams?.quoteNo) return;
    setStatusFilter('ALL');
    setSearchQuery(navParams.quoteNo || String(navParams.quoteId || ''));
    setFocusedQuoteId(navParams.quoteId || null);
    setCurrentPage(1);
    clearNavParams();
  }, [navParams, clearNavParams]);

  const quoteTotal = (q: Quotation) =>
    Number(q.TotalAmount ?? (q.lines || []).reduce((s, l) => s + l.QtyTon * l.PricePerTon, 0));
  const quoteTon = (q: Quotation) =>
    Number(q.TotalTon ?? (q.lines || []).reduce((s, l) => s + l.QtyTon, 0));
  const isNativeOnly = (q: Quotation) => !!q.IsNativeOnly || q.Id < 0;
  const activeCount = quotes.filter(q => !HISTORY_STATUSES.has(q.Status)).length;
  const historyCount = quotes.filter(q => HISTORY_STATUSES.has(q.Status)).length;
  const statusOptions = workView === 'HISTORY' ? HISTORY_STATUS_OPTIONS : ACTIVE_STATUS_OPTIONS;
  const statusOrder = workView === 'HISTORY' ? HISTORY_STATUS_ORDER : ACTIVE_STATUS_ORDER;

  function doConvert(q: Quotation) {
    if (q.Status !== 'ACCEPTED') {
      void appAlert('ใบเสนอราคาต้องได้รับการอนุมัติ/ยืนยันก่อนจึงจะออกบิลได้', 'info');
      return;
    }
    setConvertQuoteId(q.Id);
  }
  async function setStatus(q: Quotation, status: string) {
    if (isNativeOnly(q)) {
      void appAlert('เอกสารนี้ออกจาก WINSpeed โดยตรง กรุณาเปลี่ยนสถานะใน WINSpeed แล้วกดรีเฟรช', 'info');
      return;
    }
    if (status === 'CANCELLED' && (q.SourceSoCount || 0) > 0) {
      const ok = await appConfirm(`ใบเสนอราคานี้ผูกกับบิลร่าง ${q.SourceSoCount} ใบ\nหากยกเลิกใบเสนอราคาแล้ว ควรยกเลิกหรือแก้ไข SO ที่เกี่ยวข้องด้วย\n\nยืนยันยกเลิกใบเสนอราคา?`);
      if (!ok) return;
    }
    setBusyId(q.Id);
    try { await updateQuotationStatus(q.Id, status); await load(); }
    catch (e: unknown) { void appAlert((e as Error).message, 'error'); }
    finally { setBusyId(null); }
  }

  async function extendValidUntil(q: Quotation, validDays: 7 | 15 | 20 | 30 | 45) {
    setBusyId(q.Id);
    try {
      const result = await extendQuotationValidity(q.Id, { validDays });
      if (result.missingCost) setFeedbackBanner('ขยายอายุสำเร็จ แต่บางรายการยังตรวจเกณฑ์ราคาไม่ได้');
      await load();
    }
    catch (e: unknown) { void appAlert((e as Error).message, 'error'); }
    finally { setBusyId(null); }
  }

  const filteredQuotes = quotes.filter(q => {
    if (workView === 'HISTORY') {
      if (!HISTORY_STATUSES.has(q.Status)) return false;
    } else if (HISTORY_STATUSES.has(q.Status)) {
      return false;
    }
    if (statusFilter !== 'ALL' && q.Status !== statusFilter) return false;
    if (dateFrom && (q.CreatedAt || '').slice(0, 10) < dateFrom) return false;
    if (dateTo && (q.CreatedAt || '').slice(0, 10) > dateTo) return false;
    if (searchQuery) {
      const qLower = searchQuery.toLowerCase();
      if (
        !q.QuoteNo.toLowerCase().includes(qLower) &&
        !q.CustName.toLowerCase().includes(qLower) &&
        !(q.WinspeedQuoteNo || '').toLowerCase().includes(qLower) &&
        !(q.WinspeedConfirmNo || '').toLowerCase().includes(qLower)
      ) {
        return false;
      }
    }
    return true;
  });

  const sortedQuotes = [...filteredQuotes].sort((a, b) => {
    const aDate = a.CreatedAt ? Date.parse(a.CreatedAt) : 0;
    const bDate = b.CreatedAt ? Date.parse(b.CreatedAt) : 0;
    if (aDate !== bDate) return bDate - aDate;

    const statusDiff = (statusOrder[a.Status] ?? 99) - (statusOrder[b.Status] ?? 99);
    if (statusDiff !== 0) return statusDiff;

    let aVal: any = a[sortConfig.key as keyof Quotation] || '';
    let bVal: any = b[sortConfig.key as keyof Quotation] || '';
    
    if (sortConfig.key === 'Total') {
      aVal = quoteTotal(a);
      bVal = quoteTotal(b);
    }
    
    if (aVal < bVal) return sortConfig.direction === 'asc' ? -1 : 1;
    if (aVal > bVal) return sortConfig.direction === 'asc' ? 1 : -1;
    return Number(b.Id || 0) - Number(a.Id || 0);
  });

  const totalPages = Math.ceil(sortedQuotes.length / itemsPerPage);
  const paginatedQuotes = sortedQuotes.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  /* const requestSort = (key: string) => {
    let direction: 'asc' | 'desc' = 'asc';
    if (sortConfig.key === key && sortConfig.direction === 'asc') direction = 'desc';
    setSortConfig({ key, direction });
  }; */

  const kanbanColumns = useMemo(() => {
    return statusOptions.map(status => {
      const filtered = paginatedQuotes.filter(q => q.Status === status);
      return {
        status,
        quotes: filtered,
        totalAmt: filtered.reduce((sum, q) => sum + quoteTotal(q), 0),
        totalTon: filtered.reduce((sum, q) => sum + quoteTon(q), 0)
      };
    });
  }, [paginatedQuotes, statusOptions]);

  // the bill editor fills the page, as on the sales page; mounted under the list it got the last third of the
  // screen and its lines were out of reach (UAT 2026-10-09, QT-04)
  if (convertQuoteId) {
    return (
      <div className="h-full w-full flex overflow-hidden">
        <CreateSODialog
          isOpen
          onClose={() => setConvertQuoteId(null)}
          onCreated={() => { setConvertQuoteId(null); load(); }}
          convertFromQuoteId={convertQuoteId}
        />
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col w-full overflow-hidden max-w-full" style={{ background: '#F1EFE8' }}>
      <div className="px-4 py-3 sm:px-6 sm:py-5 border-b border-gray-200 bg-white shadow-sm flex items-center justify-between shrink-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2" style={{ color: '#0C447C' }}>
            <FileText className="w-5 h-5 sm:w-[26px] sm:h-[26px]" /> ใบเสนอราคา
          </h1>
          <p className="hidden sm:block text-sm text-gray-500 mt-0.5">
            จัดการใบเสนอราคา, แปลงเป็นบิล และติดตามสถานะ
          </p>
        </div>
      </div>

      <div className="flex-1 flex flex-col gap-4 overflow-hidden p-2 sm:p-4 min-h-0">
        {feedbackBanner && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-bold text-emerald-800 flex items-center justify-between gap-2 shrink-0">
            <span className="flex items-center gap-2"><Check size={14} /> {feedbackBanner}</span>
            <button type="button" onClick={() => setFeedbackBanner('')} className="text-emerald-700 hover:text-emerald-900">
              <X size={14} />
            </button>
          </div>
        )}
        {/* Summary Cards */}
      <div className="grid grid-cols-3 gap-2 sm:gap-4 shrink-0">
        <DataSummaryCard
          title="ใบเสนอราคาทั้งหมด"
          value={quotes.length.toLocaleString()}
          icon={<FileText size={24} />}
          colorClass="bg-blue-100 text-blue-600"
        />
        <DataSummaryCard
          title="รอดำเนินการ (Draft/Sent)"
          value={quotes.filter(q => q.Status === 'DRAFT' || q.Status === 'SENT').length.toLocaleString()}
          icon={<AlertTriangle size={24} />}
          colorClass="bg-amber-100 text-amber-600"
        />
        <DataSummaryCard
          title="แปลงเป็นบิลแล้ว"
          value={quotes.filter(q => q.Status === 'CONVERTED').length.toLocaleString()}
          icon={<Check size={24} />}
          colorClass="bg-emerald-100 text-emerald-600"
        />
      </div>

      <div className="flex-1 grid grid-rows-[auto_1fr_auto] bg-white rounded-none sm:rounded-lg sm:rounded-2xl shadow-sm sm:shadow-sm shadow-none border-y sm:border border-gray-100 overflow-hidden relative min-h-0">
        <div className="p-2 sm:p-4 border-b border-gray-100 flex flex-row items-center gap-2 bg-gray-50/50 overflow-x-auto scrollbar-hide">
          <div className="relative flex-1 min-w-[140px]">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
            <input
              type="text"
              placeholder="ค้นหาเลขที่, ชื่อลูกค้า..."
              value={searchQuery}
              onChange={e => { setSearchQuery(e.target.value); setCurrentPage(1); }}
              className="w-full pl-9 pr-8 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C] focus:border-transparent"
            />
            {searchQuery && (
              <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5">
              <button
                type="button"
                onClick={() => { setWorkView('ACTIVE'); setStatusFilter('ALL'); setCurrentPage(1); }}
                className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${workView === 'ACTIVE' ? 'bg-[#0C447C] text-white shadow-sm' : 'text-gray-500 hover:bg-gray-50'}`}
              >
                งานประจำ {activeCount.toLocaleString()}
              </button>
              <button
                type="button"
                onClick={() => { setWorkView('HISTORY'); setStatusFilter('ALL'); setCurrentPage(1); }}
                className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${workView === 'HISTORY' ? 'bg-[#0C447C] text-white shadow-sm' : 'text-gray-500 hover:bg-gray-50'}`}
              >
                ประวัติ {historyCount.toLocaleString()}
              </button>
            </div>
            <select
              value={statusFilter}
              onChange={e => { setStatusFilter(e.target.value); setCurrentPage(1); }}
              className="px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white"
            >
              <option value="ALL">ทุกสถานะ</option>
              {statusOptions.map(status => (
                <option key={status} value={status}>{STATUS_LABEL[status]}</option>
              ))}
            </select>
            <div className="flex items-center gap-1">
              <div className="w-28 sm:w-32">
                <ThaiDatePicker
                  value={dateFrom}
                  onChange={d => { setDateFrom(d); setCurrentPage(1); }}
                  placeholder="ตั้งแต่วันที่"
                  className="h-9 px-2 text-xs"
                />
              </div>
              <span className="text-gray-400 text-xs">-</span>
              <div className="w-28 sm:w-32">
                <ThaiDatePicker
                  value={dateTo}
                  onChange={d => { setDateTo(d); setCurrentPage(1); }}
                  placeholder="ถึงวันที่"
                  className="h-9 px-2 text-xs"
                />
              </div>
              {(dateFrom || dateTo) && (
                <button
                  onClick={() => { setDateFrom(''); setDateTo(''); setCurrentPage(1); }}
                  className="text-xs text-red-500 hover:text-red-700 px-1"
                  title="ล้างตัวกรองวันที่"
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <button disabled={!can('quotation.create')} onClick={() => setShowCreate(true)} className="p-2 bg-[#0C447C] text-white rounded-lg hover:bg-[#0a3866] transition-colors flex items-center justify-center" title="สร้างใบเสนอราคา">
              <Plus size={18} />
            </button>
            <button onClick={load} className="p-2 text-gray-500 hover:bg-gray-100 rounded-lg transition-colors" title="รีเฟรชข้อมูล">
              <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

                <div className="overflow-auto min-h-0 relative p-2 sm:p-4 flex gap-4 bg-gray-50/30">
          {paginatedQuotes.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center opacity-30 text-center py-12">
              <Package size={48} className="mb-3 text-gray-400" />
              <p className="font-semibold text-gray-500">ไม่พบใบเสนอราคา</p>
            </div>
          ) : (
            kanbanColumns.map((col) => (
              <div key={col.status} className="flex-none w-[320px] lg:w-[350px] flex flex-col gap-3">
                <div className={`px-3 py-2 rounded-lg border font-bold text-sm flex items-center justify-between ${STATUS_STYLE[col.status]} bg-white shadow-sm`}>
                  <span>{STATUS_LABEL[col.status]}</span>
                  <span className="bg-white/50 px-2 py-0.5 rounded-full text-xs">{col.quotes.length}</span>
                </div>
                <div className="flex flex-col gap-3 pb-4">
                  {col.quotes.map(q => {
                    const total = quoteTotal(q);
                    // const lineCount = quoteLineCount(q);
                    const nativeOnly = isNativeOnly(q);
                    const winspeedQuoteNo = q.WinspeedQuoteNo || q.WinspeedEstimateNo;
                    const winspeedConfirmNo = q.WinspeedConfirmNo;
                    
                    return (
                      <div key={q.Id} className={`relative flex flex-col p-3 rounded-xl border transition-all hover:shadow-md bg-white ${q.Status === 'ACCEPTED' ? 'border-emerald-300' : 'border-gray-200'} ${focusedQuoteId === q.Id ? 'ring-2 ring-blue-200' : ''}`}>
                        {/* Header: Date + Amount */}
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <div className="text-[10px] text-gray-500 flex items-center gap-1 font-bold">
                            <Clock size={12} /> {q.CreatedAt ? formatThaiDate(q.CreatedAt) : ''}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <div className={`font-bold text-sm tabular-nums ${q.Status === 'ACCEPTED' ? 'text-emerald-700' : 'text-[#0C447C]'}`}>
                              ฿{formatMoney(total)}
                            </div>
                            <RecordTracePopover
                              mode="bill"
                              align="right"
                              salesUserId={q.SalesUserId ?? null}
                              salesName={q.SalesName ?? null}
                              customerPrimarySalesName={q.CustomerPrimarySalesName ?? null}
                              empIdSource={q.EmpIdSource ?? null}
                              createdByUserId={q.EnteredByUserId ?? q.SalesUserId ?? null}
                              createdByName={q.CreatedByName ?? q.SalesName ?? null}
                              createdByActorName={q.CreatedByActorName ?? null}
                              createdAt={q.CreatedAt ?? null}
                              updatedByUserId={q.UpdatedBy ?? null}
                              updatedByName={q.UpdatedByName ?? null}
                              updatedByActorName={q.UpdatedByActorName ?? null}
                              updatedAt={q.UpdatedAt ?? null}
                            />
                          </div>
                        </div>
                        
                        {/* Main Info: Cust Name */}
                        <div className="flex items-start gap-2 mb-2">
                          <div className="bg-[#1F2937] text-white p-1.5 rounded-lg shrink-0 flex items-center justify-center mt-0.5">
                            <User size={14} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="font-bold text-sm text-gray-900 truncate" title={q.CustName}>{q.CustName || 'ไม่ระบุลูกค้า'}</div>
                            <div className="text-xs text-gray-500 font-mono mt-0.5 flex items-center gap-2 flex-wrap">
                              <span>{q.QuoteNo}</span>
                              <SaleOwnerBadge
                                salesName={q.SalesName}
                                variant="inline"
                                className="font-sans"
                                createdOnBehalf={isCreatedOnBehalf(
                                  q.SalesUserId,
                                  q.EnteredByUserId,
                                  q.SalesName,
                                  q.CreatedByName,
                                )}
                              />
                            </div>
                          </div>
                        </div>

                        {/* Details (Ton, Expire) */}
                        <div className="flex items-center justify-between text-[11px] text-gray-500 mb-3 bg-gray-50 p-2 rounded-lg border border-gray-100">
                          <div className="flex items-center gap-1 font-bold">
                            <Package size={12} /> {quoteTon(q).toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
                          </div>
                          {q.ValidUntil && (
                            <div className="flex items-center gap-1 font-bold text-orange-600">
                               หมดอายุ {formatThaiDate(q.ValidUntil)}
                            </div>
                          )}
                        </div>

                        {/* Badges for WINSpeed/App source */}
                        <div className="flex flex-wrap items-center gap-1.5 mb-3">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold border ${nativeOnly ? 'bg-slate-50 text-slate-700 border-slate-200' : 'bg-blue-50 text-blue-700 border-blue-200'}`}>
                            {nativeOnly ? 'WINSpeed' : 'App'}
                          </span>
                          {q.HasMaePui && (
                            <span className="text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300 px-2 py-0.5 rounded-full">
                              แม่ปุ๋ย · สูงสุด {q.MaePuiMaxValidDays ?? maePuiMaxDays} วัน
                            </span>
                          )}
                          {winspeedQuoteNo && (
                            <span className="text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full">
                              {winspeedQuoteNo}{winspeedConfirmNo ? ` / ${winspeedConfirmNo}` : ''}
                            </span>
                          )}
                          {(q.SourceSoCount || 0) > 0 && (
                            <span className="text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 px-2 py-0.5 rounded-full">
                              Sale Trip: {q.SourceSoCount} ใบ
                            </span>
                          )}
                          {q.ConvertedSoId && (
                            <span className="text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full">
                              SO {q.ConvertedWfRef || `#${q.ConvertedSoId}`}
                            </span>
                          )}
                        </div>

                        {/* Actions Footer */}
                        <div className="mt-auto pt-3 border-t border-gray-100 flex flex-wrap items-center justify-end gap-2">
                          {q.Status !== 'CANCELLED' && (
                            <button data-testid={`print-quote-${q.Id}`} onClick={() => setPrintQuoteId(q.Id)} className="px-3 py-1.5 text-xs font-bold text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors flex items-center gap-1.5">
                              <Printer size={14} /> พิมพ์
                            </button>
                          )}
                          {q.Status === 'DRAFT' && !nativeOnly && (
                            <button disabled={busyId===q.Id || !can('quotation.manage')} onClick={() => setStatus(q, 'SENT')} className="px-3 py-1.5 text-xs font-bold text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-50">
                              <Send size={14} /> ส่ง
                            </button>
                          )}
                          {(q.Status === 'DRAFT' || q.Status === 'SENT') && !nativeOnly && (
                            <button disabled={busyId===q.Id || !can('quotation.manage')} onClick={() => setStatus(q, 'ACCEPTED')} className="px-3 py-1.5 text-xs font-bold text-green-700 bg-green-50 hover:bg-green-100 rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-50">
                              <Check size={14} /> ยืนยัน
                            </button>
                          )}
                          {!nativeOnly && (q.Status === 'DRAFT' || q.Status === 'SENT' || q.Status === 'ACCEPTED' || q.Status === 'EXPIRED') && (
                            <button disabled={busyId===q.Id || !can('quotation.manage')} onClick={() => setStatus(q, 'CANCELLED')} className="px-3 py-1.5 text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-50">
                              <X size={14} /> ยกเลิก
                            </button>
                          )}
                          {can('so.create') && q.Status === 'ACCEPTED' && !(q.SourceSoCount && q.SourceSoCount > 0) && (
                            <button
                              disabled={busyId===q.Id || !can('quotation.manage')}
                              onClick={() => doConvert(q)}
                              className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-sm transition-colors flex items-center gap-1.5 disabled:opacity-50"
                            >
                              <ArrowRightCircle size={14} /> แปลงเป็นบิล
                            </button>
                          )}
                        </div>
                        
                        {/* Extend Validity */}
                        {q.Status !== 'CONVERTED' && q.Status !== 'CANCELLED' && !nativeOnly && (
                          <div className="mt-3 flex items-center justify-between border-t border-gray-100 pt-2">
                             <span className="text-[10px] text-gray-400 font-bold">ต่ออายุ:</span>
                             <div className="flex gap-1.5">
                              {q.HasMaePui ? (
                                <button
                                  type="button"
                                  disabled={busyId === q.Id || !can('quotation.manage')}
                                  onClick={() => setExtendQuote(q)}
                                  className="px-2.5 py-1 rounded text-[10px] font-bold text-amber-900 bg-amber-100 border border-amber-300 hover:bg-amber-200 transition-colors disabled:opacity-50"
                                >
                                  +{q.MaePuiMaxValidDays ?? maePuiMaxDays} วัน (ทบทวนราคา)
                                </button>
                              ) : (
                                [7, 15, 30].map(days => (
                                  <button key={days} disabled={busyId===q.Id || !can('quotation.manage')} onClick={() => extendValidUntil(q, days as 7 | 15 | 30 | 20 | 45)} className="px-2 py-1 rounded text-[10px] font-bold text-gray-500 bg-gray-100 hover:bg-blue-100 hover:text-blue-700 transition-colors disabled:opacity-50">
                                    +{days}
                                  </button>
                                ))
                              )}
                             </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>


        {/* Pagination Footer */}
        <div className="p-3 border-t border-gray-100 bg-gray-50/50">
          <Pagination
            page={currentPage}
            total={filteredQuotes.length}
            pageSize={itemsPerPage}
            onPageChange={setCurrentPage}
            onPageSizeChange={n => { setItemsPerPage(n); setCurrentPage(1); }}
            unit="ใบเสนอราคา"
          />
        </div>
        </div>
      </div>

      {showCreate && <CreateQuoteDialog onClose={() => setShowCreate(false)} onDone={() => { setShowCreate(false); load(); }} />}
      {printQuoteId != null && <QuotationPrintModal quoteId={printQuoteId} onClose={() => setPrintQuoteId(null)} />}
      {extendQuote && (
        <ExtendMaePuiQuoteModal
          quote={extendQuote}
          onClose={() => setExtendQuote(null)}
          onDone={msg => {
            setExtendQuote(null);
            setFeedbackBanner(msg);
            load();
          }}
        />
      )}
    </div>
  );
}

type DraftLine = {
  tempId: string;
  goodId: string;
  goodCode: string;
  goodName: string;
  goodGroupId?: number | null;
  goodGroupName?: string | null;
  qtyTon: number | string;
  pricePerTon: number | string;
  netPricePerTon: number;
  isGiveaway?: boolean;
};

export function CreateQuoteDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [custs, setCusts]   = useState<EMCust[]>([]);
  const [goods, setGoods]   = useState<EMGood[]>([]);
  const [prices, setPrices] = useState<CurrentPrice[]>([]);
  const [custId, setCustId] = useState('');
  const [selectedCust, setSelectedCust] = useState<EMCust | null>(null);
  const [soPrefix, setSoPrefix] = useState<'I' | 'K'>('I');
  const [maePuiMaxDays, setMaePuiMaxDays] = useState<number>(3);
  const [initialValidUntil] = useState(() => getLocalDateStr(7));
  const [validUntil, setValidUntil] = useState(initialValidUntil);
  const [lines, setLines]   = useState<DraftLine[]>([]);
  const [missingCostLines, setMissingCostLines] = useState<Set<string>>(new Set());
  const [coverageUnavailable, setCoverageUnavailable] = useState(false);
  const [busy, setBusy]     = useState(false);
  const [err, setErr]       = useState('');
  const [custSearch, setCustSearch] = useState('');
  const [isCustOpen, setIsCustOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('ทั้งหมด');
  const [goodSearch, setGoodSearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 30;

  const HISTORY_TAB = 'รายการที่เคยสั่งซื้อ';
  const [customerTopGoods, setCustomerTopGoods] = useState<CustomerTopGood[]>([]);
  const [creditStatus, setCreditStatus] = useState<CustomerCreditStatus | null>(null);
  const [creditLoading, setCreditLoading] = useState(false);
  const [attributionPreview, setAttributionPreview] = useState<{ custId: string; data: SalesAttributionPreview } | null>(null);

  const [salesUserId, setSalesUserId]   = useState<string | number>('');
  const [salesUsers, setSalesUsers]     = useState<AdminUser[]>([]);
  const userRole = useAuthStore(s => s.user?.role);
  const [custSearchLoading, setCustSearchLoading] = useState(false);
  const dirty = Boolean(custId || lines.length || salesUserId || validUntil !== initialValidUntil);
  const releaseDraftGuard = useUnsavedChanges(dirty);
  const closeEditor = async () => { if (!busy && (!dirty || await appConfirm(unsavedMessage))) onClose(); };

  const coverageSignature = JSON.stringify(lines.map(l => [l.tempId, l.goodId, l.goodCode, l.pricePerTon, !!l.isGiveaway]));
  useEffect(() => {
    if (!lines.length) { setMissingCostLines(new Set()); setCoverageUnavailable(false); return; }
    let cancelled = false;
    const current = lines;
    setMissingCostLines(new Set());
    const timer = setTimeout(() => {
      fetchQuotationPriceCoverage(current.map(l => ({ goodId: String(l.goodId), goodCode: l.goodCode, pricePerTon: Number(l.pricePerTon) || 0, isGiveaway: !!l.isGiveaway })))
        .then(result => {
          if (cancelled) return;
          setMissingCostLines(new Set(result.missingCostLineIndexes.map(i => current[i]?.tempId).filter((id): id is string => Boolean(id))));
          setCoverageUnavailable(false);
        })
        .catch(() => { if (!cancelled) { setMissingCostLines(new Set()); setCoverageUnavailable(true); } });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
    // The signature captures every input used in the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverageSignature]);

  // Fetch top ordered goods for customer
  useEffect(() => {
    let cancelled = false;
    if (custId) {
      fetchCustomerTopGoods(custId)
        .then(res => {
          if (cancelled) return;
          const list = Array.isArray(res) ? res : [];
          setCustomerTopGoods(list);
          setActiveTab(list.length > 0 ? HISTORY_TAB : 'ทั้งหมด');
        })
        .catch(() => {
          if (cancelled) return;
          setCustomerTopGoods([]);
          setActiveTab('ทั้งหมด');
        });
    } else {
      setCustomerTopGoods([]);
      setActiveTab('ทั้งหมด');
    }
    return () => { cancelled = true; };
  }, [custId]);

  // U-10: Debounced server search for customer picker
  useEffect(() => {
    if (!custSearch || custSearch.length < 2) { setCusts([]); return; }
    const timer = setTimeout(() => {
      setCustSearchLoading(true);
      fetchCustomers({ q: custSearch, limit: 50 })
        .then(setCusts)
        .catch(() => {})
        .finally(() => setCustSearchLoading(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [custSearch]);

  useEffect(() => { 
    Promise.all([fetchGoods({ forSale: true }), fetchGiveawayGoods()])
      .then(([g, gw]) => setGoods([...g, ...gw.map(x => ({ ...x, GoodGroupName: 'ของแถม' }))]))
      .catch(()=>{});
    fetchSystemSettings()
      .then(res => setMaePuiMaxDays(parseMaePuiMaxValidDays(res.raw, res.settings)))
      .catch(() => {});
    if (['ADMIN', 'C_LEVEL', 'MANAGER', 'COUNTER_SALES'].includes(String(userRole || '').toUpperCase())) {
      listUsers({ activeOnly: true }).then(u => setSalesUsers((u || []).filter(isActiveUserOption))).catch(()=>{});
    }
  }, [userRole]);
  useEffect(() => { 
    fetchPrices({ custId }).then(setPrices).catch(()=>{});
  }, [custId]);
  

  // Filter & Pagination Logic
  const topGoodIds = new Set(customerTopGoods.map(tg => String(tg.GoodID)));
  const topGoodRank = new Map(customerTopGoods.map((tg, idx) => [String(tg.GoodID), { rank: idx, item: tg }]));

  const categories = [
    HISTORY_TAB,
    'ทั้งหมด',
    ...Array.from(new Set(goods.map(g => g.GoodGroupName || 'อื่นๆ'))).filter(c => c !== 'ของแถม' && c !== HISTORY_TAB).sort(),
    'ของแถม'
  ];
  const filteredGoods = goods.filter(g => {
    if (activeTab === HISTORY_TAB) {
      if (!topGoodIds.has(String(g.GoodID))) return false;
    } else if (activeTab !== 'ทั้งหมด' && (g.GoodGroupName || 'อื่นๆ') !== activeTab) {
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
    return 0;
  });
  const totalPages = Math.ceil(filteredGoods.length / itemsPerPage) || 1;
  const paginatedGoods = filteredGoods.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  // Reset page on filter change
  useEffect(() => { setCurrentPage(1); }, [activeTab, goodSearch]);

  const priceObj = (goodId: string) => prices.find(p => p.GoodID === goodId);
  const netOf = (goodId: string) => priceObj(goodId)?.GoodPriceNet ?? 0;

  const getDiffDays = (dateStr: string) => {
    if (!dateStr) return 0;
    const target = new Date(dateStr); target.setHours(0,0,0,0);
    const today = new Date(); today.setHours(0,0,0,0);
    return Math.round((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  };

  function addGood(g: EMGood) {
    const net = netOf(g.GoodID);
    const isGw = g.GoodGroupName === 'ของแถม';
    setLines(prev => prev.some(l => l.goodId === g.GoodID && !l.isGiveaway)
      ? prev.map(l => l.goodId === g.GoodID && !l.isGiveaway ? { ...l, qtyTon: Number(l.qtyTon) + 1 } : l)
      : [...prev, {
          tempId: `${g.GoodID}-${Date.now()}`,
          goodId: g.GoodID,
          goodCode: g.GoodCode,
          goodName: g.GoodName,
          goodGroupId: g.GoodGroupID ?? null,
          goodGroupName: g.GoodGroupName ?? null,
          qtyTon: 1,
          pricePerTon: isGw ? 0 : net,
          netPricePerTon: isGw ? 0 : net,
          isGiveaway: isGw,
        }]);
  }
  function upd(id: string, patch: Partial<DraftLine>) { setLines(prev => prev.map(l => l.tempId === id ? { ...l, ...patch } : l)); }
  function rm(id: string) { setLines(prev => prev.filter(l => l.tempId !== id)); }

  const cust = selectedCust && String(selectedCust.CustID) === String(custId)
    ? selectedCust
    : custs.find(c => String(c.CustID) === String(custId));
  const custBillType = useMemo(() => resolveCustomerBillType(cust), [cust]);
  const isSoPrefixLocked = Boolean(custBillType.locked && custBillType.defaultBillPrefix);
  const total = lines.reduce((sum, l) => sum + (Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0), 0);
  const hasMaePui = lines.some(l => {
    if (l.isGiveaway) return false;
    if (isMaePuiGood(l)) return true;
    const matchedGood = goods.find(g => String(g.GoodID) === String(l.goodId));
    return isMaePuiGood(matchedGood);
  });
  const todayStr = getLocalDateStr(0);
  const maePuiMaxDateStr = getLocalDateStr(maePuiMaxDays, todayStr);

  useEffect(() => {
    if (hasMaePui && (!validUntil || validUntil > maePuiMaxDateStr || validUntil < todayStr)) {
      setValidUntil(maePuiMaxDateStr);
    }
  }, [hasMaePui, validUntil, maePuiMaxDateStr, todayStr]);

  useEffect(() => {
    let cancelled = false;
    if (!custId) {
      setCreditStatus(null);
      return;
    }
    setCreditLoading(true);
    fetchCustomerCreditStatus(custId, total)
      .then(st => { if (!cancelled) setCreditStatus(st); })
      .catch(() => { if (!cancelled) setCreditStatus(null); })
      .finally(() => { if (!cancelled) setCreditLoading(false); });
    return () => { cancelled = true; };
  }, [custId, total]);

  useEffect(() => {
    let cancelled = false;
    if (!custId) {
      setAttributionPreview(null);
      return;
    }
    getSalesAttributionPreview(custId, salesUserId || null)
      .then(data => { if (!cancelled) setAttributionPreview({ custId: String(custId), data }); })
      .catch(() => { if (!cancelled) setAttributionPreview(null); });
    return () => { cancelled = true; };
  }, [custId, salesUserId]);

  async function submit() {
    if (!custId || lines.length === 0) { setErr('กรุณาเลือกลูกค้า และเพิ่มสินค้าอย่างน้อย 1 รายการ'); return; }
    if (validUntil && validUntil < todayStr) {
      setErr('วันยืนราคาต้องไม่ก่อนวันนี้');
      return;
    }
    if (hasMaePui && validUntil && validUntil > maePuiMaxDateStr) {
      setErr(`ใบเสนอราคาที่มีสินค้ากลุ่ม "แม่ปุ๋ย" ยืนราคาได้สูงสุด ${maePuiMaxDays} วันเท่านั้น (ไม่เกินวันที่ ${formatThaiShortDate(maePuiMaxDateStr)})`);
      return;
    }
    if (creditStatus?.blocked) {
      setErr(`ไม่อนุญาตให้สร้างเอกสาร: ${creditStatus.blockReasons.join(' · ')}`);
      return;
    }
    const overAging = Boolean(creditStatus?.isOverAging ?? creditStatus?.isAgingExceeded);
    const overCredit = Boolean(creditStatus?.isOverCreditLimit ?? creditStatus?.isCreditLimitExceeded);
    if (
      creditStatus &&
      creditStatus.agingAlertPopup !== false &&
      (creditStatus.isOverPolicyMaxAging || overAging || overCredit || (creditStatus.warnings?.length ?? 0) > 0)
    ) {
      const msg = creditStatus.warnings?.length
        ? creditStatus.warnings.join('\n• ')
        : 'ลูกค้ามีสถานะเกินวงเงินเครดิตหรือเกินอายุหนี้ Aging';
      if (!(await appConfirm(`⚠️ คำเตือนเครดิต & Aging ของลูกค้า\n\n• ${msg}\n\nต้องการยืนยันบันทึกใบเสนอราคาต่อหรือไม่?`))) {
        return;
      }
    }
    setBusy(true); setErr('');
    try {
      const effectiveSoPrefix = custBillType.locked && custBillType.defaultBillPrefix
        ? custBillType.defaultBillPrefix
        : soPrefix;
      const r = await createQuotation({ custId, custName: cust?.CustName || custId, validUntil: validUntil || undefined,
        soPrefix: effectiveSoPrefix,
        lines: lines.map(({ tempId, ...l }) => ({
          ...l,
          qtyTon: Number(l.qtyTon) || 0,
          pricePerTon: Number(l.pricePerTon) || 0
        })),
        salesUserId: salesUserId ? Number(salesUserId) : undefined
      });
      releaseDraftGuard();
      await appAlert(`สร้างใบเสนอราคาสำเร็จ: ${r.quoteNo}${r.missingCost ? '\nบางรายการยังตรวจเกณฑ์ราคาไม่ได้' : ''}`, r.missingCost ? 'warning' : 'success'); onDone();
    } catch (e: unknown) { setErr((e as Error).message || 'เกิดข้อผิดพลาด'); }
    finally { setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4">
      <div inert={busy} aria-busy={busy} className="bg-white rounded-2xl shadow-2xl w-[96vw] h-[96vh] max-w-none flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <h2 className="text-lg font-bold" style={{ color: '#0C447C' }}>สร้างใบเสนอราคา</h2>
          <button onClick={closeEditor} aria-label="ปิดใบเสนอราคา" className="text-gray-400 hover:text-gray-600 rounded-full p-1.5 hover:bg-gray-100">
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          <div className="grid grid-cols-1 lg:grid-cols-12 min-h-0 divide-y lg:divide-y-0 lg:divide-x divide-gray-100">
            {/* Left: Product Grid */}
            <div className="lg:col-span-8 p-4 flex flex-col h-full overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 shrink-0">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide hidden sm:block">เลือกสินค้า</p>
                
                <div className="flex items-center gap-2 flex-1 max-w-sm">
                  <div className="relative flex-1">
                    <input
                      type="text"
                      placeholder="ค้นหาสินค้า..."
                      value={goodSearch}
                      onChange={e => setGoodSearch(e.target.value)}
                      className="w-full pl-8 pr-3 py-1.5 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
                    />
                    <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                  </div>
                </div>
              </div>

              {/* Tabs */}
              <div className="flex items-center justify-between mb-3 shrink-0 gap-4">
                <div className="flex items-center gap-1.5 overflow-x-auto pb-2 scrollbar-hide flex-1">
                  {categories.map(cat => (
                    <button
                      key={cat}
                      onClick={() => { setActiveTab(cat); setCurrentPage(1); }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap flex items-center gap-1.5 transition-colors ${
                        activeTab === cat 
                          ? 'text-white shadow-sm' 
                          : cat === HISTORY_TAB
                          ? 'bg-blue-50 text-[#0C447C] hover:bg-blue-100 border border-blue-200'
                          : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                      }`}
                      style={activeTab === cat ? { background: '#0C447C' } : {}}
                    >
                      {cat === HISTORY_TAB && <Sparkles size={12} className={activeTab === cat ? 'text-amber-300' : 'text-[#0C447C]'} />}
                      <span>{cat}</span>
                      {cat === HISTORY_TAB && customerTopGoods.length > 0 && (
                        <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-black ${
                          activeTab === cat ? 'bg-white/20 text-white' : 'bg-blue-200 text-[#0C447C]'
                        }`}>
                          {customerTopGoods.length}
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                {totalPages > 1 && (
                  <Pagination
                    compact
                    className="shrink-0 pb-2"
                    page={currentPage}
                    total={filteredGoods.length}
                    pageSize={itemsPerPage}
                    onPageChange={setCurrentPage}
                  />
                )}
              </div>

              {activeTab === HISTORY_TAB && customerTopGoods.length === 0 ? (
                <div className="py-12 text-center text-gray-500 bg-white rounded-2xl border border-dashed border-gray-200 p-6 my-2">
                  <Sparkles size={32} className="mx-auto text-blue-400 mb-2" />
                  <div className="font-bold text-gray-700 text-sm">
                    {!custId ? 'กรุณาเลือกลูกค้าก่อน' : 'ไม่พบประวัติการสั่งซื้อของลูกค้ารายนี้'}
                  </div>
                  <p className="text-xs text-gray-400 mt-1">
                    {!custId ? 'เลือกลูกค้าด้านบนเพื่อดูรายการสินค้าที่เคยสั่งซื้อ' : 'สามารถเลือกสินค้าได้จากแท็บ "ทั้งหมด" หรือหมวดหมู่อื่นๆ'}
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('ทั้งหมด')}
                    className="mt-3 px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-lg"
                  >
                    ดูสินค้าทั้งหมด →
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-2 overflow-y-auto flex-1 content-start pr-1">
                  {paginatedGoods.map(g => {
                    const pObj = priceObj(g.GoodID);
                    const net = pObj?.GoodPriceNet ?? 0;
                    const isExpired = pObj?.IsExpired === 1;
                    const inCart = lines.some(l => l.goodId === g.GoodID);
                    return (
                      <button
                        key={g.GoodID}
                        onClick={() => addGood(g)}
                        className={`text-left p-3 rounded-xl border transition-all ${inCart ? 'border-blue-300 bg-blue-50' : 'border-gray-100 bg-gray-50 hover:border-gray-200 hover:bg-white'}`}
                      >
                        <div className="text-sm font-bold text-[#0C447C] line-clamp-2 leading-tight mb-1 h-10" title={g.GoodName}>{g.GoodName}</div>
                        {topGoodRank.has(String(g.GoodID)) && (
                          <div className="inline-flex items-center gap-1 bg-amber-50 text-amber-800 border border-amber-200 px-1.5 py-0.5 rounded text-[10px] font-bold mb-1">
                            <Sparkles size={10} className="text-amber-600" />
                            <span>เคยซื้อ {topGoodRank.get(String(g.GoodID))!.item.TotalQty.toLocaleString()} {g.GoodGroupName === 'ของแถม' ? (g.UnitName || 'ชิ้น') : 'ตัน'} ({topGoodRank.get(String(g.GoodID))!.item.OrderCount} ครั้ง)</span>
                          </div>
                        )}
                        {net > 0 ? (
                          <div className="text-xs font-bold" style={{ color: isExpired ? '#DC2626' : '#0C447C' }}>
                            ฿{net.toLocaleString()}<span className="text-[9px] font-normal text-gray-400">/ตัน</span>
                          </div>
                        ) : (
                          <div className="text-[10px] text-orange-400">ไม่มีราคากลาง</div>
                        )}
                        <div className="text-[9px] text-gray-300 mt-0.5">{g.BagPerTon} กระสอบ/ตัน · {g.WeightKgPerBag}kg</div>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="mt-4 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-4 text-[10px] text-gray-500 shrink-0">
                <div className="flex items-center gap-1.5"><div className="w-2 h-2 rounded-full" style={{ background: '#0C447C' }}></div> ราคากลางปกติ</div>
                <div className="flex items-center gap-1.5"><div className="w-2 h-2 rounded-full bg-red-600"></div> ราคากลางหมดอายุ (อ้างอิงราคาล่าสุด)</div>
                <div className="flex items-center gap-1.5"><div className="w-2 h-2 rounded-full bg-orange-400"></div> ไม่มีข้อมูลราคากลาง</div>
              </div>
            </div>

            {/* Right: Order Summary */}
            <div className="lg:col-span-4 p-4 flex flex-col h-full overflow-hidden bg-white">
              <div className="flex-1 overflow-y-auto pr-2 space-y-4">
                {salesUsers.length > 0 && ['ADMIN', 'C_LEVEL', 'MANAGER', 'COUNTER_SALES'].includes(String(userRole || '').toUpperCase()) && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-2">
                    <label className="text-xs font-bold text-amber-800 block mb-1">ทำรายการแทน (ตามสายงาน)</label>
                    <SearchableSelect
                      value={String(salesUserId || '')}
                      onChange={(val) => setSalesUserId(val)}
                      placeholder="-- เป็นตัวเอง --"
                      searchPlaceholder="ค้นหาผู้ขาย..."
                      allowClear
                      options={salesUsers.map(u => ({
                        value: String(u.Id),
                        label: `${u.DisplayName} (${u.Username})`,
                      }))}
                    />
                  </div>
                )}
                <div className="relative">
                  <label className="text-xs font-semibold text-gray-500 block mb-1">ลูกค้า *</label>
                  <div className="relative">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                    <input
                      value={custSearch}
                      onChange={e => {
                        setCustSearch(e.target.value);
                        if (custId) {
                          setCustId('');
                          setSelectedCust(null);
                        }
                      }}
                      onFocus={() => setIsCustOpen(true)}
                      onBlur={() => setTimeout(() => setIsCustOpen(false), 200)}
                      placeholder="ค้นหาชื่อลูกค้า หรือ รหัสลูกค้า..."
                      className="w-full border border-gray-200 rounded-lg pl-9 pr-8 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-shadow"
                    />
                    {custSearch && (
                      <button 
                        onMouseDown={(e) => { e.preventDefault(); setCustSearch(''); setCustId(''); setSelectedCust(null); }} 
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 z-20"
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                  {isCustOpen && (
                    <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-lg shadow-xl max-h-60 overflow-y-auto">
                      {custSearchLoading ? (
                        <div className="px-3 py-4 text-sm text-center text-gray-400 flex items-center justify-center gap-2"><RefreshCw size={14} className="animate-spin" /> กำลังค้นหา...</div>
                      ) : custSearch.length < 2 ? (
                        <div className="px-3 py-4 text-sm text-center text-gray-400">พิมพ์อย่างน้อย 2 ตัวอักษรเพื่อค้นหา</div>
                      ) : custs.length === 0 ? (
                        <div className="px-3 py-4 text-sm text-center text-gray-400">ไม่พบลูกค้า</div>
                      ) : custs.map(c => {
                        const rowBillType = resolveCustomerBillType(c);
                        return (
                        <div
                          key={c.CustID}
                          className="px-3 py-2 text-sm hover:bg-blue-50 cursor-pointer border-b border-gray-50 last:border-0"
                          onClick={() => {
                            setCustId(c.CustID);
                            setSelectedCust(c);
                            setCustSearch(c.CustName);
                            setIsCustOpen(false);
                            if (rowBillType.locked && rowBillType.defaultBillPrefix) {
                              setSoPrefix(rowBillType.defaultBillPrefix);
                            }
                          }}
                        >
                          <div className="font-bold text-gray-800">{c.CustName}</div>
                          <div className="text-[10px] text-gray-500 flex items-center gap-1.5">
                            <span><span className="font-mono font-semibold text-[#0C447C]">{c.CustCode}</span> · {c.CustID}</span>
                            {rowBillType.custTypeName && (
                              <span className={`px-1.5 py-0.2 rounded font-semibold ${rowBillType.locked ? 'bg-blue-50 text-[#0C447C]' : 'bg-gray-100 text-gray-600'}`}>
                                {rowBillType.custTypeName}
                              </span>
                            )}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  )}
                  {custId && (
                    <>
                      <CustomerCreditAlertBanner creditStatus={creditStatus} loading={creditLoading} />
                      {attributionPreview?.custId === String(custId) &&
                        attributionPreview.data &&
                        (attributionPreview.data.isFallback || attributionPreview.data.isOverAccessAs || attributionPreview.data.isUnresolved) &&
                        attributionPreview.data.warningMessage && (
                        <div
                          role="status"
                          data-testid="quotation-sales-attribution-banner"
                          className={`mt-1.5 rounded-lg border px-2.5 py-1.5 text-xs leading-snug flex items-start gap-2 ${
                            attributionPreview.data.isUnresolved
                              ? 'border-amber-300 bg-amber-50 text-amber-900'
                              : 'border-blue-200 bg-blue-50 text-[#0C447C]'
                          }`}
                        >
                          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">{attributionPreview.data.warningMessage}</div>
                            <div className="mt-0.5 text-[11px] opacity-85">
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

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-semibold text-gray-500">ประเภทบิล</label>
                    {isSoPrefixLocked ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-bold text-[#0C447C] bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5">
                        <Lock size={10} />
                        กำหนดอัตโนมัติตามประเภทลูกค้า ({custBillType.custTypeName || `บัญชี-(${custBillType.defaultBillPrefix})`})
                      </span>
                    ) : custId ? (
                      <span className="text-[10px] text-gray-500">
                        {custBillType.custTypeName ? `${custBillType.custTypeName} · เลือก I หรือ K ได้` : 'ไม่พบข้อมูลประเภทลูกค้า · เลือก I หรือ K ได้'}
                      </span>
                    ) : null}
                  </div>
                  <select
                    data-testid="quotation-select-bill-prefix"
                    value={isSoPrefixLocked && custBillType.defaultBillPrefix ? custBillType.defaultBillPrefix : soPrefix}
                    disabled={isSoPrefixLocked}
                    onChange={e => setSoPrefix(e.target.value as 'I' | 'K')}
                    className={`w-full border rounded-lg px-3 py-2 text-sm font-bold outline-none ${
                      isSoPrefixLocked
                        ? 'bg-blue-50/70 text-[#0C447C] border-blue-200 cursor-not-allowed'
                        : 'border-gray-200 bg-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500'
                    }`}
                  >
                    <option value="I">I - บัญชี 1</option>
                    <option value="K">K - บัญชี 2</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-gray-500 block mb-1">ใช้ได้ถึง</label>
                  <div className="flex items-center gap-2">
                    <div className="flex-1">
                      <ThaiDatePicker
                        value={validUntil}
                        min={todayStr}
                        max={hasMaePui ? maePuiMaxDateStr : undefined}
                        onChange={v => setValidUntil(hasMaePui && v > maePuiMaxDateStr ? maePuiMaxDateStr : v)}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (hasMaePui) {
                          setValidUntil(maePuiMaxDateStr);
                          return;
                        }
                        const currentDiff = getDiffDays(validUntil);
                        let nextDiff = 7;
                        if (currentDiff === 7) nextDiff = 15;
                        else if (currentDiff === 15) nextDiff = 30;
                        setValidUntil(getLocalDateStr(nextDiff));
                      }}
                      className={`px-3 py-2 border rounded-lg text-xs font-bold whitespace-nowrap transition-colors ${
                        hasMaePui
                          ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                          : 'border-blue-200 bg-blue-50 text-[#0C447C] hover:bg-blue-100'
                      }`}
                    >
                      {hasMaePui ? `+${maePuiMaxDays} วัน (สูงสุดแม่ปุ๋ย)` : `+${getDiffDays(validUntil)} วัน`}
                    </button>
                  </div>
                  {hasMaePui && (
                    <div className="mt-1.5 px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-900 flex items-center gap-1.5">
                      <AlertTriangle size={13} className="text-amber-700 shrink-0" />
                      <span>
                        มีสินค้ากลุ่มแม่ปุ๋ย: ยืนราคาได้สูงสุด {maePuiMaxDays} วัน (ไม่เกิน {formatThaiShortDate(maePuiMaxDateStr)})
                      </span>
                    </div>
                  )}
                </div>

                {/* Line items */}
                {lines.length > 0 && (
                  <div className="space-y-2 mt-4 border-t border-gray-100 pt-4">
                    <p className="text-xs font-semibold text-gray-500 uppercase">รายการ</p>
                    {lines.map(l => {
                      const isFertGw = Boolean(l.isGiveaway && isFertilizerGiveaway(l));
                      const isPieceGw = Boolean(l.isGiveaway && !isFertGw);
                      const unitText = l.isGiveaway ? giveawayUnitLabel(l) : 'ตัน';
                      return (
                      <div key={l.tempId} className="flex items-center gap-2 p-2.5 rounded-xl border border-gray-100 bg-gray-50">
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-bold text-gray-700 truncate flex items-center gap-1">
                          {l.isGiveaway && <span className="bg-green-100 text-green-700 px-1 py-0.5 rounded text-[8px] shrink-0">🎁 ของแถม</span>}
                          {l.goodName}
                        </div>
                          <div className="flex items-center gap-3 mt-1.5">
                            <div className="flex items-center gap-1.5">
                              <label className="text-[10px] text-gray-500">จำนวน:</label>
                              <ThaiNumberInput
                                decimals="auto"
                                maxDecimals={isPieceGw ? 0 : 3}
                                value={l.qtyTon}
                                onChange={val => upd(l.tempId, { qtyTon: val })}
                                className="w-24 border border-gray-200 rounded px-2 py-1 text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                              />
                              <span className="text-[10px] text-gray-400">{unitText}</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <label className="text-[10px] text-gray-500">ราคา:</label>
                              {l.isGiveaway ? (
                                <span className="text-sm font-bold text-[#0C447C] ml-1 px-2">ฟรี (฿0.00)</span>
                              ) : (
                                <>
                                  <ThaiNumberInput
                                    decimals="auto"
                                    maxDecimals={2}
                                    value={l.pricePerTon}
                                    onChange={val => upd(l.tempId, { pricePerTon: val })}
                                    className={`w-28 border rounded px-2 py-1 text-sm focus:ring-2 focus:ring-blue-500 outline-none ${(Number(l.pricePerTon) || 0) < l.netPricePerTon ? 'border-red-300 bg-red-50' : 'border-gray-200'}`}
                                  />
                                  <span className="text-[10px] text-gray-400">฿/ตัน</span>
                                </>
                              )}
                            </div>
                          </div>
                          {(Number(l.pricePerTon) || 0) < l.netPricePerTon && (
                            <div className="text-[9px] text-red-500 font-bold mt-0.5 flex items-center gap-1">
                              <AlertTriangle size={10} /> ต่ำกว่าราคากลาง ฿{formatMoney(l.netPricePerTon)}
                            </div>
                          )}
                          {missingCostLines.has(l.tempId) && (
                            <div role="status" className="text-[10px] text-amber-800 font-bold mt-0.5">ยังตรวจเกณฑ์ราคาของรายการนี้ไม่ได้ สามารถดำเนินการต่อได้</div>
                          )}
                        </div>
                        <div className="text-right shrink-0 px-2 min-w-[70px]">
                          {l.isGiveaway ? (
                            <div className="text-sm font-bold text-[#0C447C] tabular-nums">฿0.00</div>
                          ) : (
                            <div className="text-sm font-bold text-[#0C447C] tabular-nums">
                              ฿{formatMoney((Number(l.qtyTon) || 0) * (Number(l.pricePerTon) || 0))}
                            </div>
                          )}
                        </div>
                        <button onClick={() => rm(l.tempId)} className="text-gray-300 hover:text-red-500 shrink-0">
                          <X size={14} />
                        </button>
                      </div>
                      );
                    })}
                  </div>
                )}

                {lines.length === 0 && (
                  <div className="flex flex-col items-center justify-center py-8 text-gray-300 border-t border-gray-100 mt-4">
                    <Package size={32} className="mb-2" />
                    <p className="text-xs">คลิกสินค้าเพื่อเพิ่ม</p>
                  </div>
                )}
              </div>

              {/* Totals */}
            {lines.length > 0 && (
              <div className="border-t border-gray-100 pt-3 space-y-1">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500">ยอดรวม</span>
                  <span className="font-bold tabular-nums" style={{ color: '#0C447C' }}>฿{formatMoney(total)}</span>
                </div>
              </div>
            )}

              {coverageUnavailable && <div role="status" className="p-2 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-900">ยังตรวจเกณฑ์ราคาไม่ได้ กรุณาตรวจสอบอีกครั้ง</div>}
              {/* Error */}
              {err && (
                <div className="flex items-start gap-2 p-3 rounded-xl bg-red-50 border border-red-100 text-xs text-red-600">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  {err}
                </div>
              )}

              {/* Submit */}
              <button
                disabled={busy || !custId || lines.length === 0}
                onClick={submit}
                className="w-full py-3 rounded-xl text-white text-sm font-bold transition-opacity disabled:opacity-50"
                style={{ background: '#0C447C' }}
              >
                {busy ? 'กำลังบันทึก...' : 'บันทึกใบเสนอราคา'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
