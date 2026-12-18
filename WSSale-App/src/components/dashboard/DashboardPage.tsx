import { useEffect, useState, useMemo, useRef, useCallback } from 'react';
import { LayoutDashboard, RefreshCw, Package, Clock, TrendingUp, AlertTriangle, Truck, Database, Search, X, Calendar, FileSpreadsheet, ExternalLink } from 'lucide-react';
import { fetchSoStats, fetchAgingOrders, fetchRebateSummary, fetchSalesOrders } from '../../services/api';
import { AgingDetailModal } from './AgingDetailModal';
import { useSocketEvent } from '../../hooks/useSocket';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { canViewRebateSummary } from '../../utils/permissions';
import { formatThaiDate } from '../../utils/date';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appAlert } from '../ui/AppAlert';
import { exportToExcel, type ExportColumn } from '../../utils/exportUtils';
import type { AgingRow, RebateSummary, SalesOrder } from '../../types';
import { DocStageChip } from '../sales/DocStageChip';
import { SO_STATUS_META, SO_STATUS_ORDER } from '../../constants/soStatus';
import { normalizePlateForGroup } from '../../utils/plate';


function agingColor(days: number) {
  if (days > 45) return { bg: 'bg-red-50', text: 'text-red-700', dot: '#EF4444', label: '>45 วัน' };
  if (days > 30) return { bg: 'bg-amber-50', text: 'text-amber-700', dot: '#F59E0B', label: '>30 วัน' };
  return { bg: 'bg-gray-50', text: 'text-gray-600', dot: '#9CA3AF', label: 'ปกติ' };
}

export function DashboardPage() {
  const navigate = useAppStore(s => s.navigate);
  const canSeeRebate = canViewRebateSummary(useAuthStore(s => s.user));
  const [stats, setStats]     = useState<{ byStatus: Record<string, number>; total: number }>({ byStatus: {}, total: 0 });
  const [aging, setAging]     = useState<AgingRow[]>([]);
  const [showAgingModal, setShowAgingModal] = useState(false);
  const [rebate, setRebate]   = useState<RebateSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [statsState, setStatsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [agingState, setAgingState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [rebateState, setRebateState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [searchQuery, setSearchQuery] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [searchRows, setSearchRows] = useState<SalesOrder[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchLoading, setSearchLoading] = useState(false);

  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (bustCache = false) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    // The open-order list can take about 20 seconds when its cache is cold, so it must not hold the rest of the page
    const agingDone = fetchAgingOrders(bustCache, { signal: controller.signal })
      .then(a => { if (seq === loadSeqRef.current) { setAging(a as AgingRow[]); setAgingState('ready'); } })
      .catch(e => { if ((e as Error)?.name !== 'AbortError' && seq === loadSeqRef.current) { console.error(e); setAgingState('error'); } });
    const statsDone = fetchSoStats(bustCache, { signal: controller.signal })
      .then(s => { if (seq === loadSeqRef.current) { setStats(s); setStatsState('ready'); } })
      .catch(e => { if ((e as Error)?.name !== 'AbortError' && seq === loadSeqRef.current) { console.error(e); setStatsState('error'); } });
    const rebateDone = canSeeRebate
      ? fetchRebateSummary({ signal: controller.signal })
          .then(r => { if (seq === loadSeqRef.current) { setRebate(r as RebateSummary[]); setRebateState('ready'); } })
          .catch(e => { if ((e as Error)?.name !== 'AbortError' && seq === loadSeqRef.current) { console.error(e); setRebateState('error'); } })
      : Promise.resolve();
    await Promise.all([agingDone, statsDone, rebateDone]);
    if (seq === loadSeqRef.current) setLoading(false);
  }, [canSeeRebate]);

  useEffect(() => {
    void load();
    return () => { abortRef.current?.abort(); };
  }, [load]);

  // Listen for real-time updates from Backend Polling (wider jitter to avoid hammering heavy endpoints)
  useSocketEvent(
    'so_updated',
    () => load(),
    { minJitterMs: 2000, maxJitterMs: 4500 },
  );

  const warnAgingBillCount = useMemo(
    () => new Set(aging.filter(a => a.DaysOpen > 30).map(a => `${String(a.SoId)}-${a.WfRef || ''}`)).size,
    [aging],
  );
  const groupedAging = useMemo(() => {
    type BillEntry = {
      soId: string;
      wfRef: string;
      custName: string;
      daysOpen: number;
      pickupDueDate: string | null;
      docStage: AgingRow['docStage'];
      items: { code: string; name?: string; qty: number }[];
    };
    const groups: Record<string, {
      truckPlate: string;
      custName: string;
      custNames: string[];
      pickupDueDate: string | null;
      maxDays: number;
      wfRefs: string[];
      billsMap: Map<string, BillEntry>;
      items: { code: string; name?: string; qty: number; wfRef: string; custName?: string; pickupDueDate?: string | null }[];
      totalQty: number;
    }> = {};
    for (const a of aging) {
      const truck = a.TruckPlate || 'ไม่ระบุรถ';
      const key = truck === 'ไม่ระบุรถ'
        ? `NO_TRUCK-${a.WfRef}-${a.CustName}`
        : (normalizePlateForGroup(truck) || truck);
      const due = a.PickupDueDate ? String(a.PickupDueDate).slice(0, 10) : null;

      if (!groups[key]) {
        groups[key] = {
          truckPlate: truck,
          custName: a.CustName,
          custNames: a.CustName ? [a.CustName] : [],
          pickupDueDate: due,
          maxDays: a.DaysOpen,
          wfRefs: [],
          billsMap: new Map<string, BillEntry>(),
          items: [],
          totalQty: 0
        };
      } else {
        if (!groups[key].truckPlate.includes('ตัดตั๋ว') && truck.includes('ตัดตั๋ว')) {
          groups[key].truckPlate = truck;
        }
        if (a.CustName && !groups[key].custNames.includes(a.CustName)) {
          groups[key].custNames.push(a.CustName);
        }
        if (due && (!groups[key].pickupDueDate || due < groups[key].pickupDueDate)) {
          groups[key].pickupDueDate = due;
        }
      }
      if (a.DaysOpen > groups[key].maxDays) {
        groups[key].maxDays = a.DaysOpen;
      }
      if (a.WfRef && !groups[key].wfRefs.includes(a.WfRef)) groups[key].wfRefs.push(a.WfRef);

      const qty = Number(a.QtyTon || 0);
      groups[key].totalQty += qty;

      const existingItem = groups[key].items.find(i => i.code === a.GoodCode && i.wfRef === a.WfRef);
      if (existingItem) {
        existingItem.qty += qty;
      } else {
        groups[key].items.push({
          code: a.GoodCode,
          name: a.GoodName,
          qty: qty,
          wfRef: a.WfRef,
          custName: a.CustName,
          pickupDueDate: due
        });
      }

      const billKey = `${String(a.SoId)}-${a.WfRef || ''}`;
      if (!groups[key].billsMap.has(billKey)) {
        groups[key].billsMap.set(billKey, {
          soId: String(a.SoId),
          wfRef: a.WfRef || `#${a.SoId}`,
          custName: a.CustName || 'ไม่ระบุลูกค้า',
          daysOpen: Number(a.DaysOpen || 0),
          pickupDueDate: due,
          docStage: a.docStage || null,
          items: []
        });
      }
      const bill = groups[key].billsMap.get(billKey)!;
      if (!bill.docStage && a.docStage) bill.docStage = a.docStage;
      const existingBillItem = bill.items.find(i => i.code === a.GoodCode);
      if (existingBillItem) {
        existingBillItem.qty += qty;
      } else {
        bill.items.push({ code: a.GoodCode, name: a.GoodName, qty });
      }
    }
    return Object.values(groups).map(({ billsMap, ...g }) => ({
      ...g,
      bills: Array.from(billsMap.values()).sort((a, b) => b.daysOpen - a.daysOpen)
    })).sort((a, b) => b.maxDays - a.maxDays);
  }, [aging]);
  const totalRebateAvailable = rebate.reduce((s, r) => s + Number(r.TotalAvailable || 0), 0);
  const hasSearch = !!(searchQuery.trim() || dateFrom || dateTo);

  const exportAgingToExcel = () => {
    if (!groupedAging || groupedAging.length === 0) {
      void appAlert('ไม่มีข้อมูลบิลค้างจัดส่งสำหรับส่งออก', 'warning');
      return;
    }
    const rows: any[] = [];
    groupedAging.forEach(g => {
      if (g.items && g.items.length > 0) {
        g.items.forEach(item => {
          rows.push({
            truckPlate: g.truckPlate,
            pickupDueDate: item.pickupDueDate || g.pickupDueDate || null,
            custName: item.custName || g.custName,
            wfRef: item.wfRef || g.wfRefs.join(', '),
            productCode: item.code || '-',
            productName: item.name || '-',
            qty: item.qty,
            daysOpen: g.maxDays,
            status: g.maxDays > 45 ? 'ค้างวิกฤต (>45 วัน)' : g.maxDays > 30 ? 'ค้างนาน (>30 วัน)' : 'ปกติ'
          });
        });
      } else {
        rows.push({
          truckPlate: g.truckPlate,
          pickupDueDate: g.pickupDueDate || null,
          custName: g.custNames.join(', ') || g.custName,
          wfRef: g.wfRefs.join(', '),
          productCode: '-',
          productName: '-',
          qty: g.totalQty,
          daysOpen: g.maxDays,
          status: g.maxDays > 45 ? 'ค้างวิกฤต (>45 วัน)' : g.maxDays > 30 ? 'ค้างนาน (>30 วัน)' : 'ปกติ'
        });
      }
    });

    const columns: ExportColumn[] = [
      { key: 'truckPlate', label: 'ทะเบียนรถ' },
      { key: 'pickupDueDate', label: 'วันนัดรับสินค้า', formatter: (v) => v ? formatThaiDate(String(v)) : 'ยังไม่กำหนด' },
      { key: 'custName', label: 'ชื่อลูกค้า' },
      { key: 'wfRef', label: 'เลขที่เอกสาร (WF Ref)' },
      { key: 'productCode', label: 'รหัสสินค้า' },
      { key: 'productName', label: 'ชื่อสินค้า' },
      { key: 'qty', label: 'จำนวน (ตัน)', formatter: (v) => Math.round(Number(v || 0) * 1000) / 1000, aggregation: 'sum', numFormat: '#,##0.000' },
      { key: 'daysOpen', label: 'จำนวนวันค้างส่ง (วัน)', formatter: (v) => Number(v || 0), aggregation: 'average', numFormat: '#,##0' },
      {
        key: 'status',
        label: 'สถานะการค้าง',
        formula: ({ rowNumber, colLetter }) =>
          `IF(${colLetter('daysOpen')}${rowNumber}>45,"ค้างวิกฤต (>45 วัน)",IF(${colLetter('daysOpen')}${rowNumber}>30,"ค้างนาน (>30 วัน)","ปกติ"))`,
      },
    ];

    exportToExcel('บิลค้างจัดส่งนาน', 'บิลค้างจัดส่งนาน', columns, rows);
  };

  async function runSearch() {
    if (!hasSearch) {
      setSearchRows([]);
      setSearchTotal(0);
      return;
    }
    setSearchLoading(true);
    try {
      const r = await fetchSalesOrders({
        search: searchQuery.trim() || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        page: 1,
        limit: 12,
        silent: true,
      });
      setSearchRows(r.data || []);
      setSearchTotal(r.total || 0);
    } catch (e) {
      console.error(e);
      setSearchRows([]);
      setSearchTotal(0);
    } finally {
      setSearchLoading(false);
    }
  }

  function clearSearch() {
    setSearchQuery('');
    setDateFrom('');
    setDateTo('');
    setSearchRows([]);
    setSearchTotal(0);
  }

  return (
    <div className="h-full flex flex-col w-full overflow-hidden max-w-full bg-gradient-to-br from-[#f8fafc] to-[#e2e8f0]">
      <div className="px-4 py-3 sm:px-6 sm:py-5 border-b border-gray-200/50 bg-white/70 backdrop-blur-md shadow-sm flex items-center justify-between shrink-0 sticky top-0 z-10 transition-all duration-300">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 bg-gradient-to-r from-[#0C447C] to-[#2563EB] bg-clip-text text-transparent">
            <LayoutDashboard className="w-5 h-5 sm:w-6 sm:h-6" /> Dashboard
          </h1>
          <p className="hidden sm:block text-sm text-gray-500 mt-0.5 font-medium tracking-wide">ภาพรวมบิล · บิลค้างจัดส่ง · รีเบท</p>
        </div>
        <button onClick={() => load(true)} className="h-9 w-9 sm:h-10 sm:w-10 flex items-center justify-center rounded-xl border border-gray-200/50 bg-white/50 backdrop-blur-sm hover:bg-white/80 hover:shadow-md transition-all duration-300 hover:scale-105 active:scale-95 shrink-0">
          <RefreshCw size={16} className={loading ? 'animate-spin text-blue-500' : 'text-gray-500 hover:text-[#0C447C] transition-colors'} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4 sm:space-y-6">
        {/* KPI cards */}
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2 sm:gap-4">
          <KpiCard icon={<Package size={20} />} label="ทั้งหมด" value={statsState === 'ready' ? stats.total.toLocaleString() : '—'} color="#0C447C" />
          <KpiCard icon={<Clock size={20} />} label="103 รอ AI"
            value={statsState === 'ready' ? (stats.byStatus.PENDING_APPROVAL || 0).toLocaleString() : '—'} color="#F59E0B" />
          <KpiCard icon={<Truck size={20} />} label="รอจัดส่ง/รับสินค้า" value={statsState === 'ready' ? ((stats.byStatus.CONFIRMED || 0) + (stats.byStatus.PICKING || 0) + (stats.byStatus.LOADED || 0)).toLocaleString() : '—'} color="#059669" />
          <KpiCard icon={<Database size={20} />} label="ชั่งออก/104 · รอ 116/107" value={statsState === 'ready' ? ((stats.byStatus.SHIPPED || 0) + (stats.byStatus.IMPORTED || 0)).toLocaleString() : '—'} color="#10B981" />
          <KpiCard icon={<AlertTriangle size={20} />} label="บิลค้างเกิน 30 วัน" value={agingState === 'ready' ? warnAgingBillCount.toLocaleString() : '—'} color="#EF4444" />
          {canSeeRebate && (
            <KpiCard icon={<TrendingUp size={20} />} label="รีเบท (฿)"
              value={rebateState === 'ready' ? totalRebateAvailable.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'} color="#059669" />
          )}
        </div>

        <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 p-4 sm:p-5 shadow-sm">
          <div className="flex flex-col lg:flex-row lg:items-end gap-3">
            <div className="flex-1 min-w-0">
              <label className="text-[10px] font-bold text-gray-500 block mb-1">ค้นหา Dashboard</label>
              <div className="relative">
                <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') runSearch(); }}
                  placeholder="ชื่อลูกค้า / ทะเบียนรถ / เลขเอกสาร"
                  className="w-full rounded-xl border border-gray-200 py-2.5 pl-9 pr-9 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
                {searchQuery && (
                  <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                    <X size={14} />
                  </button>
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 lg:w-[320px]">
              <label className="block">
                <span className="text-[10px] font-bold text-gray-500 block mb-1"><Calendar size={10} className="inline mr-0.5" />จากวันที่</span>
                <ThaiDatePicker value={dateFrom} onChange={setDateFrom} max={dateTo} className="w-full rounded-xl border border-gray-200 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]" />
              </label>
              <label className="block">
                <span className="text-[10px] font-bold text-gray-500 block mb-1">ถึงวันที่</span>
                <ThaiDatePicker value={dateTo} onChange={setDateTo} min={dateFrom} className="w-full rounded-xl border border-gray-200 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]" />
              </label>
            </div>
            <div className="flex gap-2">
              <button onClick={runSearch} disabled={!hasSearch || searchLoading} className="h-10 px-4 rounded-xl text-white text-sm font-bold disabled:opacity-40" style={{ background: '#0C447C' }}>
                {searchLoading ? 'กำลังค้นหา...' : 'ค้นหา'}
              </button>
              <button onClick={clearSearch} disabled={!hasSearch && searchRows.length === 0} className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 disabled:opacity-40">
                <X size={16} />
              </button>
            </div>
          </div>

          {(searchRows.length > 0 || (hasSearch && !searchLoading)) && (
            <div className="mt-4 border-t border-gray-100 pt-3">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-xs font-bold text-gray-600">ผลการค้นหาบิล</h2>
                <span className="text-[10px] text-gray-400">แสดง {searchRows.length.toLocaleString()} จาก {searchTotal.toLocaleString()} รายการ</span>
              </div>
              {searchRows.length === 0 ? (
                <p className="text-xs text-gray-400 py-4 text-center">ไม่พบรายการที่ตรงกับเงื่อนไข</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs min-w-[760px]">
                    <thead>
                      <tr className="text-gray-400 border-b border-gray-100">
                        <th className="text-left py-2 pr-3">เลขอ้างอิง</th>
                        <th className="text-left py-2 px-3">ลูกค้า</th>
                        <th className="text-left py-2 px-3">ทะเบียน</th>
                        <th className="text-left py-2 px-3">วันที่แจ้ง/นัด</th>
                        <th className="text-left py-2 px-3">วันรับของ</th>
                        <th className="text-left py-2 pl-3">สถานะ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {searchRows.map(row => (
                        <tr key={String(row.id)} className="text-gray-700">
                          <td className="py-2 pr-3 font-mono font-bold whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => navigate('sales', { soId: row.id, action: 'view' })}
                              className="text-[#0C447C] hover:text-blue-700 hover:underline flex items-center gap-1 cursor-pointer transition-colors"
                              title={`ไปยังบิล ${row.wfRef || row.id} ใน Sale Trip`}
                            >
                              <span>{row.wfRef || row.importedDocuNo || row.id}</span>
                              <ExternalLink size={12} className="opacity-50" />
                            </button>
                            {row.docStage && <DocStageChip stage={row.docStage} className="block mt-1" />}
                          </td>
                          <td className="py-2 px-3 max-w-[220px] truncate" title={row.custName}>{row.custName}</td>
                          <td className="py-2 px-3 font-mono whitespace-nowrap">{row.truckPlate || (row.noTruckRequired ? 'ไม่ต้องระบุรถ' : '-')}</td>
                          <td className="py-2 px-3 whitespace-nowrap">{row.requestedAt ? formatThaiDate(row.requestedAt, true) : '-'}</td>
                          <td className="py-2 px-3 whitespace-nowrap">{row.deliveryDate ? formatThaiDate(row.deliveryDate) : '-'}</td>
                          <td className="py-2 pl-3 whitespace-nowrap">{SO_STATUS_META[row.status]?.label || row.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* SO status breakdown */}
        <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 p-4 sm:p-5 shadow-sm">
          <h2 className="text-sm font-bold text-gray-700 mb-4">สถานะบิล</h2>
          <div className="space-y-2">
            {statsState !== 'ready' ? <p role="status" className="text-sm text-amber-700">{statsState === 'loading' ? 'กำลังโหลดสถานะบิล…' : 'โหลดสถานะบิลไม่สำเร็จ กรุณาตรวจสิทธิ์หรือลองใหม่'}</p> : SO_STATUS_ORDER.map(st => {
              const count = stats.byStatus[st] || 0;
              const pct = stats.total ? (count / stats.total) * 100 : 0;
              const m = SO_STATUS_META[st];
              return (
                <div key={st} className="flex items-center gap-3">
                  <span className="w-24 text-xs text-gray-600 shrink-0">{m.label}</span>
                  <div className="flex-1 h-5 bg-gray-100 rounded-full overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: m.color }} />
                  </div>
                  <span className="w-10 text-right text-xs font-bold text-gray-700 tabular-nums">{count.toLocaleString()}</span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
          {/* Aging orders */}
          <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 p-4 sm:p-5 shadow-sm flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h2 className="text-sm font-bold text-gray-700 flex items-center gap-2">
                บิลค้างจัดส่งนาน
                <span className="text-[10px] font-normal text-gray-400">เหลือง &gt;30 · แดง &gt;45 วัน</span>
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAgingModal(true)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-[#0C447C] bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors shadow-xs cursor-pointer"
                  title="ดูรายละเอียดบิลค้างจัดส่งทั้งหมดแบบเจาะลึก"
                >
                  <ExternalLink size={13} />
                  <span>ดูทั้งหมดโดยละเอียด</span>
                </button>
                <button
                  type="button"
                  onClick={exportAgingToExcel}
                  disabled={groupedAging.length === 0}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed shadow-xs cursor-pointer"
                  title="ส่งออก Excel"
                >
                  <FileSpreadsheet size={13} />
                  <span>Export Excel</span>
                </button>
              </div>
            </div>
            {agingState !== 'ready' ? <p role="status" className="text-sm text-amber-700 py-6 text-center">{agingState === 'loading' ? 'กำลังโหลดรายการ…' : 'โหลดบิลค้างส่งไม่สำเร็จ กรุณาตรวจสิทธิ์หรือลองใหม่'}</p> : groupedAging.length === 0 ? (
              <p className="text-xs text-gray-400 py-6 text-center">{loading ? 'กำลังโหลดรายการ…' : 'ไม่มีบิลค้างจัดส่ง'}</p>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {groupedAging.slice(0, 30).map((g, i) => {
                  const c = agingColor(g.maxDays);
                  return (
                    <div key={i} className={`flex flex-col gap-2 p-3 rounded-xl border ${c.bg.replace('bg-', 'border-').replace('50', '200')} ${c.bg}`}>
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="h-2.5 w-2.5 rounded-full shrink-0 shadow-sm" style={{ background: c.dot }} />
                          <span className="font-mono text-xs font-bold text-[#0C447C] break-words flex items-center gap-1">
                            <Truck size={12} className="shrink-0" />
                            <span>{g.truckPlate}</span>
                          </span>
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                            g.pickupDueDate
                              ? 'bg-blue-50 text-[#0C447C] border-blue-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200/70'
                          }`}>
                            <Clock size={10} />
                            {g.pickupDueDate ? `นัดรับ ${formatThaiDate(g.pickupDueDate)}` : 'ยังไม่กำหนดวันนัดรับ'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-bold text-gray-600 tabular-nums">{g.totalQty.toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน</span>
                          <span className={`text-xs font-bold tabular-nums ${c.text}`}>{g.maxDays} วัน</span>
                        </div>
                      </div>
                      <div className="ml-3 pl-2.5 border-l-2 border-gray-200/70 space-y-2">
                        {g.bills.map((bill) => (
                          <div key={`${bill.soId}-${bill.wfRef}`} className="bg-white/80 rounded-lg border border-gray-200/80 px-2.5 py-2 space-y-1">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <button
                                type="button"
                                onClick={() => navigate('sales', { soId: bill.soId, action: 'view' })}
                                className="font-mono text-[11px] font-bold text-[#0C447C] hover:underline bg-gray-100 px-1.5 py-0.5 rounded cursor-pointer"
                                title="เปิดบิลใน Sales Portal"
                              >
                                {bill.wfRef}
                              </button>
                              <span className="text-[11px] font-bold text-gray-500 tabular-nums">{bill.daysOpen} วัน</span>
                            </div>
                            <div className="text-xs font-semibold text-gray-800 break-words" title={bill.custName}>
                              {bill.custName}
                            </div>
                            {bill.docStage && <DocStageChip stage={bill.docStage} />}
                            <div className="space-y-0.5 pt-0.5">
                              {bill.items.map((item, idx) => (
                                <div key={idx} className="flex justify-between items-center text-[11px] text-gray-600 gap-2">
                                  <span className="truncate font-medium flex-1" title={item.name}>{item.name || 'ไม่ระบุชื่อสินค้า'}</span>
                                  <span className="w-16 text-right tabular-nums font-medium shrink-0">
                                    {Number(item.qty || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 })} ตัน
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Rebate summary per salesperson */}
          {canSeeRebate && <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 p-4 sm:p-5 shadow-sm overflow-hidden flex flex-col w-full">
            <h2 className="text-sm font-bold text-gray-700 mb-3">รีเบทต่อพนักงานขาย</h2>
            {rebateState !== 'ready' ? <p role="status" className="text-sm text-amber-700 py-6 text-center">{rebateState === 'loading' ? 'กำลังโหลดรีเบท…' : 'โหลดรีเบทไม่สำเร็จ กรุณาตรวจสิทธิ์หรือลองใหม่'}</p> : rebate.length === 0 ? (
              <p className="text-xs text-gray-400 py-6 text-center">ยังไม่มีข้อมูลรีเบท</p>
            ) : (
              <div className="overflow-x-auto w-full scrollbar-hide">
              <table className="w-full text-xs min-w-full">
                <thead className="whitespace-nowrap">
                  <tr className="text-gray-400 border-b border-gray-100">
                    <th className="text-left py-1.5 font-medium whitespace-nowrap">พนักงาน</th>
                    <th className="text-right py-1.5 font-medium whitespace-nowrap">สะสม</th>
                    <th className="text-right py-1.5 font-medium whitespace-nowrap">เคลมแล้ว</th>
                    <th className="text-right py-1.5 font-medium whitespace-nowrap">ใช้ได้</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {rebate.map((r, i) => (
                    <tr key={i}>
                      <td className="py-2 text-gray-700 whitespace-nowrap">{r.SalesName}</td>
                      <td className="py-2 text-right tabular-nums text-gray-600 whitespace-nowrap">฿{Number(r.TotalAccrued).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      <td className="py-2 text-right tabular-nums text-gray-400 whitespace-nowrap">฿{Number(r.TotalClaimed).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      <td className="py-2 text-right tabular-nums font-bold whitespace-nowrap" style={{ color: '#059669' }}>฿{Number(r.TotalAvailable).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>}
        </div>
      </div>

      <AgingDetailModal isOpen={showAgingModal} onClose={() => setShowAgingModal(false)} />
    </div>
  );
}

function KpiCard({ icon, label, value, color }: { icon: React.ReactNode; label: string; value: number | string; color: string }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm hover:bg-white rounded-none sm:rounded-2xl border-y sm:border border-white/40 p-3 sm:p-4 shadow-sm hover:shadow-lg transition-all duration-300 transform hover:-translate-y-1 flex flex-col justify-between group">
      <div className="flex items-center gap-2 mb-2">
        <div className="h-7 w-7 sm:h-10 sm:w-10 rounded-lg sm:rounded-xl flex items-center justify-center text-white shadow-md group-hover:scale-110 transition-transform duration-300" style={{ background: `linear-gradient(135deg, ${color}, ${color}dd)` }}>
          {icon}
        </div>
      </div>
      <div>
        <div className="text-xl sm:text-3xl font-black text-gray-800 tabular-nums leading-none tracking-tight">{value}</div>
        <div className="text-[10px] sm:text-xs text-gray-500 mt-1 line-clamp-1 font-medium group-hover:text-gray-700 transition-colors">{label}</div>
      </div>
    </div>
  );
}
