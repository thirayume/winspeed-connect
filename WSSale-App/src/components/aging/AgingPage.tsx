import { useEffect, useState, useCallback, useMemo } from 'react';
import { Search, RefreshCw, X, Clock, Package, Truck, FileSpreadsheet } from 'lucide-react';
import { searchAgingOrders } from '../../services/api';
import { DataSummaryCard } from '../ui/DataSummaryCard';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appAlert } from '../ui/AppAlert';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { formatNumber, formatQty } from '../../utils/number';
import { useAppStore } from '../../store/app-store';
import { exportToExcel, type ExportColumn } from '../../utils/exportUtils';
import type { AgingRow, SOStatus } from '../../types';
import { DocStageChip } from '../sales/DocStageChip';
import { SO_STATUS_META } from '../../constants/soStatus';
import { Pagination, usePageSize } from '../ui/Pagination';
import { normalizePlateForGroup } from '../../utils/plate';

const defaultDateFrom = () => bangkokDate(30);
type RangePreset = '30' | '90' | '180' | 'all' | 'custom';

export const AgingPage = () => {
  const [data, setData]       = useState<AgingRow[]>([]);
  const [total, setTotal]     = useState(0);
  const [page, setPage]       = useState(1);
  const [pageSize, setPageSize] = usePageSize('aging-page', 50);
  const [summary, setSummary] = useState({ bills: 0, tons: 0 });
  const [loading, setLoading] = useState(false);
  const navigate = useAppStore(s => s.navigate);

  const [search, setSearch]       = useState('');
  const [inputVal, setInputVal]   = useState('');
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [rangePreset, setRangePreset] = useState<RangePreset>('30');
  const [dateFrom, setDateFrom]   = useState(defaultDateFrom());

  const selectPreset = (preset: '30' | '90' | '180' | 'all') => {
    setRangePreset(preset);
    setDateFrom(preset === 'all' ? '' : bangkokDate(Number(preset)));
    setPage(1);
  };

  const load = useCallback(async (pg = page) => {
    setLoading(true);
    try {
      const res = await searchAgingOrders({
        q:        search || undefined,
        status:   statusFilter.length ? statusFilter.join(',') : undefined,
        page:     pg,
        pageSize,
        dateFrom: rangePreset === 'all' ? undefined : (dateFrom || undefined),
        all:      rangePreset === 'all',
      });
      setData(res.data);
      setTotal(res.total);
      setSummary({ bills: Number(res.bills || 0), tons: Number(res.tons || 0) });
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter, dateFrom, rangePreset, page, pageSize]);

  useEffect(() => { load(1); setPage(1); }, [search, statusFilter, dateFrom, rangePreset, pageSize]);
  useEffect(() => { load(page); }, [page]);


  const handleSearch = () => { setSearch(inputVal.trim()); setPage(1); };
  const clearSearch  = () => { setInputVal(''); setSearch(''); setPage(1); };

  const exportToExcelHandler = () => {
    if (!data || data.length === 0) {
      void appAlert('ไม่มีข้อมูลสำหรับส่งออก', 'warning');
      return;
    }
    const columns: ExportColumn[] = [
      { key: 'TruckPlate', label: 'ทะเบียนรถ', formatter: (v) => v || 'ไม่ระบุรถ' },
      { key: 'PickupDueDate', label: 'วันนัดรับสินค้า', formatter: (v) => v ? formatThaiDate(String(v)) : 'ยังไม่กำหนด' },
      { key: 'CustName', label: 'ชื่อลูกค้า' },
      { key: 'WfRef', label: 'เลขที่เอกสาร (WF Ref)' },
      { key: 'GoodCode', label: 'รหัสสินค้า' },
      { key: 'GoodName', label: 'ชื่อสินค้า' },
      { key: 'QtyTon', label: 'ค้างส่ง (ตัน)', formatter: (v) => Math.round(Number(v || 0) * 1000) / 1000, aggregation: 'sum', numFormat: '#,##0.000' },
      { key: 'DaysOpen', label: 'จำนวนวันค้างส่ง (วัน)', formatter: (v) => Number(v || 0), aggregation: 'average', numFormat: '#,##0' },
      { key: 'DocStatus', label: 'สถานะเอกสาร', formatter: (v) => SO_STATUS_META[v as SOStatus]?.label || v || '-' }
    ];
    exportToExcel('รายการบิลค้างจัดส่ง', 'AgingOrders', columns, data);
  };

  const toggleStatus = (s: string) =>
    setStatusFilter(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s]);

  const daysColor = (d: number) => {
    if (d >= 90) return { bg: 'bg-red-50', text: 'text-red-700', dot: '#EF4444' };
    if (d >= 45) return { bg: 'bg-orange-50', text: 'text-orange-700', dot: '#F97316' };
    if (d >= 30) return { bg: 'bg-yellow-50', text: 'text-yellow-700', dot: '#EAB308' };
    return { bg: 'bg-gray-50', text: 'text-gray-600', dot: '#9CA3AF' };
  };

  const groupedData = useMemo(() => {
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
      pickupDueDate: string | null;
      maxDays: number;
      bills: Map<string, BillEntry>;
      totalQty: number;
    }> = {};
    for (const a of data) {
      const truck = a.TruckPlate || 'ไม่ระบุรถ';
      const key = truck === 'ไม่ระบุรถ'
        ? `NO_TRUCK-${a.WfRef}-${a.CustName}`
        : (normalizePlateForGroup(truck) || truck);
      const due = a.PickupDueDate ? String(a.PickupDueDate).slice(0, 10) : null;

      if (!groups[key]) {
        groups[key] = {
          truckPlate: truck,
          pickupDueDate: due,
          maxDays: a.DaysOpen,
          bills: new Map<string, BillEntry>(),
          totalQty: 0
        };
      } else {
        if (!groups[key].truckPlate.includes('ตัดตั๋ว') && truck.includes('ตัดตั๋ว')) {
          groups[key].truckPlate = truck;
        }
        if (due && (!groups[key].pickupDueDate || due < groups[key].pickupDueDate)) {
          groups[key].pickupDueDate = due;
        }
      }
      if (a.DaysOpen > groups[key].maxDays) {
        groups[key].maxDays = a.DaysOpen;
      }

      const qty = Number(a.QtyTon || 0);
      groups[key].totalQty += qty;

      const billKey = `${String(a.SoId)}-${a.WfRef || ''}`;
      if (!groups[key].bills.has(billKey)) {
        groups[key].bills.set(billKey, {
          soId: String(a.SoId),
          wfRef: a.WfRef || `#${a.SoId}`,
          custName: a.CustName || 'ไม่ระบุลูกค้า',
          daysOpen: Number(a.DaysOpen || 0),
          pickupDueDate: due,
          docStage: a.docStage || null,
          items: []
        });
      }
      const bill = groups[key].bills.get(billKey)!;
      if (!bill.docStage && a.docStage) bill.docStage = a.docStage;
      const existingItem = bill.items.find(i => i.code === a.GoodCode);
      if (existingItem) {
        existingItem.qty += qty;
      } else {
        bill.items.push({ code: a.GoodCode, name: a.GoodName, qty });
      }
    }
    return Object.values(groups).map(g => ({
      ...g,
      bills: Array.from(g.bills.values()).sort((a, b) => b.daysOpen - a.daysOpen)
    })).sort((a, b) => b.maxDays - a.maxDays);
  }, [data]);

  return (
    <div className="h-full flex flex-col gap-4 overflow-hidden">
      <div className="shrink-0"><h1 className="font-bold text-[#0C447C] text-xl">บิลค้างส่ง</h1><p className="text-xs text-gray-500">ติดตามบิลและสินค้าที่ยังจัดส่งไม่ครบ (ไม่รวมตั๋วคุมปุ๋ยที่ดูแลแยกในหน้าตั๋วคุม) · จัดกลุ่มการ์ดตามทริป/ทะเบียนรถเฉพาะหน้านี้</p></div>
      {/* Header summary */}
      <div className="grid grid-cols-3 gap-2 sm:gap-4 shrink-0">
        <DataSummaryCard
          title="บิลค้างจัดส่งทั้งหมด"
          value={formatNumber(summary.bills, 0)}
          icon={<Clock size={24} />}
          colorClass="bg-red-100 text-red-500"
        />
        <DataSummaryCard
          title="ทริป/รถในหน้านี้"
          value={formatNumber(groupedData.length, 0)}
          icon={<Package size={24} />}
          colorClass="bg-blue-100 text-blue-500"
        />
        <DataSummaryCard
          title="ตันที่ยังไม่ส่ง (ทั้งหมด)"
          value={formatQty(summary.tons, 2)}
          icon={<Clock size={24} />}
          colorClass="bg-orange-100 text-orange-500"
        />
      </div>

      <div className="flex-1 bg-white border border-gray-200 rounded-xl sm:rounded-2xl shadow-sm grid grid-rows-[auto_1fr_auto] overflow-hidden min-h-0">
        {/* Toolbar */}
        <div className="p-2 sm:p-4 border-b border-gray-100 flex flex-row items-center gap-2 bg-gray-50/50 overflow-x-auto scrollbar-hide">
          {/* Search */}
          <div className="relative flex-1 min-w-[140px]">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
            <input
              type="text"
              placeholder="ค้นหา ลูกค้า / เลขเอกสาร / สินค้า..."
              value={inputVal}
              onChange={e => setInputVal(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleSearch()}
              className="w-full pl-8 pr-8 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
            />
            {inputVal && (
              <button onClick={clearSearch} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                <X size={14} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={handleSearch}
              className="px-3 py-2 bg-[#0C447C] text-white rounded-lg text-sm hover:bg-[#0a3866] transition-colors whitespace-nowrap"
            >
              ค้นหา
            </button>

            {/* Status filter chips */}
            <div className="flex flex-row gap-1.5 items-center hidden sm:flex">
              {['CONFIRMED','LOADED','PICKING','SHIPPED'].map(s => (
                <button
                  key={s}
                  onClick={() => toggleStatus(s)}
                  className={`px-2 py-1 rounded-md text-[10px] font-medium border transition-colors whitespace-nowrap ${
                    statusFilter.includes(s)
                      ? 'bg-[#0C447C] text-white border-[#0C447C]'
                      : 'bg-white text-gray-500 border-gray-200 hover:border-[#0C447C]'
                  }`}
                >
                  {SO_STATUS_META[s as SOStatus]?.label || s}
                </button>
              ))}
            </div>

            {/* Range presets */}
            <div className="flex items-center gap-1 shrink-0">
              {([
                { key: '30', label: '30 วันล่าสุด' },
                { key: '90', label: '90 วัน' },
                { key: '180', label: '180 วัน' },
                { key: 'all', label: 'ทั้งหมด' },
              ] as const).map(p => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => selectPreset(p.key)}
                  className={`px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors whitespace-nowrap ${
                    rangePreset === p.key
                      ? 'bg-[#0C447C] text-white border-[#0C447C]'
                      : 'bg-white text-gray-600 border-gray-200 hover:border-[#0C447C]'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {/* Date from */}
            <div className="flex items-center gap-1.5 text-sm text-gray-500 bg-white border border-gray-200 rounded-lg px-2 py-1 shrink-0">
              <span className="text-[10px] hidden sm:inline">จาก</span>
              <div className="w-[7.5rem]">
                <ThaiDatePicker
                  value={dateFrom}
                  onChange={v => { setRangePreset(v ? 'custom' : 'all'); setDateFrom(v); setPage(1); }}
                  className="text-xs focus:outline-none bg-transparent w-full"
                  placeholder="ทั้งหมด"
                />
              </div>
            </div>

            <button
              onClick={() => load(page)}
              className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-lg transition-colors"
              title="รีเฟรช"
            >
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            </button>

            <button
              onClick={exportToExcelHandler}
              disabled={data.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg text-xs font-semibold hover:bg-emerald-100 transition-colors whitespace-nowrap disabled:opacity-40 shadow-xs"
              title="ส่งออก Excel"
            >
              <FileSpreadsheet size={14} />
              <span className="hidden sm:inline">Export Excel</span>
            </button>
          </div>
        </div>

        {/* Card View */}
        <div className="overflow-auto min-h-0 relative p-4 bg-gray-50/50">
          {loading ? (
            <div className="flex flex-col justify-center items-center h-full opacity-50 py-16">
              <RefreshCw size={32} className="animate-spin text-[#0C447C]" />
              <p className="text-sm text-gray-500 mt-4 animate-pulse">กำลังโหลด...</p>
            </div>
          ) : groupedData.length === 0 ? (
            <div className="flex flex-col justify-center items-center h-full text-gray-400 py-16">
              <Clock size={40} className="mb-4 opacity-30" />
              <p>ไม่พบบิลค้างจัดส่ง</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 pb-4 items-stretch">
              {groupedData.map((g, i) => {
                const c = daysColor(g.maxDays);
                return (
                  <div key={i} className={`flex flex-col h-full gap-2 p-4 rounded-2xl border bg-white shadow-sm hover:shadow-md transition-shadow ${c.bg.replace('bg-', 'border-').replace('50', '200')}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2 min-w-0">
                        <span className="h-3 w-3 rounded-full shrink-0 shadow-sm mt-1" style={{ background: c.dot }} />
                        <span className="font-mono text-sm font-bold text-[#0C447C] break-words flex items-center gap-1.5">
                          <Truck size={14} className="shrink-0" />
                          <span>{g.truckPlate}</span>
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="text-xs font-bold text-gray-500 tabular-nums">{formatQty(g.totalQty, 2)} ตัน</span>
                        <span className={`text-xs font-bold tabular-nums ${c.text} bg-white px-2 py-0.5 rounded-full border border-gray-100 shadow-sm`}>{formatNumber(g.maxDays, 0)} วัน</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold border ${
                        g.pickupDueDate
                          ? 'bg-blue-50 text-[#0C447C] border-blue-100'
                          : 'bg-amber-50 text-amber-800 border-amber-200/70'
                      }`}>
                        <Clock size={10} />
                        {g.pickupDueDate ? `นัดรับ ${formatThaiDate(g.pickupDueDate)}` : 'ยังไม่กำหนดวันนัดรับ'}
                      </span>
                      <span className="text-[11px] text-gray-500 font-semibold">
                        {formatNumber(g.bills.length, 0)} บิล
                      </span>
                    </div>

                    <div className="space-y-2 pt-1">
                      {g.bills.map((bill) => (
                        <div key={`${bill.soId}-${bill.wfRef}`} className="rounded-xl border border-gray-100 bg-gray-50/70 p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-1.5 flex-wrap">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate('sales', { action: 'edit', soId: bill.soId });
                              }}
                              title="เปิดเอกสารต้นทาง (Sales Portal)"
                              className="font-mono text-[11px] bg-white border border-gray-200 text-[#0C447C] font-bold hover:bg-blue-50 hover:border-blue-200 hover:underline px-1.5 py-0.5 rounded shadow-xs cursor-pointer transition-colors"
                            >
                              {bill.wfRef}
                            </button>
                            <span className="text-[11px] font-bold text-gray-500 tabular-nums">{formatNumber(bill.daysOpen, 0)} วัน</span>
                          </div>
                          <div className="text-xs font-bold text-gray-800 break-words" title={bill.custName}>
                            {bill.custName}
                          </div>
                          {bill.docStage && <DocStageChip stage={bill.docStage} />}
                          <div className="pt-1 border-t border-gray-200/70 space-y-1">
                            {bill.items.map((item, idx) => (
                              <div key={idx} className="flex justify-between items-center text-xs text-gray-600 gap-2">
                                <span className="truncate font-medium text-gray-700" title={item.name}>{item.name || 'ไม่ระบุชื่อสินค้า'}</span>
                                <span className="text-right tabular-nums font-bold text-[#0C447C] shrink-0">
                                  {formatQty(item.qty || 0, 2)} ตัน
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

        {/* Pagination */}
        <div className="p-3 border-t border-gray-100 bg-white shrink-0">
          <Pagination
            page={page}
            total={total}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            unit="รายการสินค้า"
            disabled={loading}
          />
        </div>
      </div>
    </div>
  );
};
