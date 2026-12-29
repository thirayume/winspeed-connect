import { Fragment, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  BarChart3,
  RefreshCw,
  Download,
  FileSpreadsheet,
  FileText,
  Search,
  AlertCircle,
  ShieldAlert,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  ChevronDown,
  Check,
  X,
} from 'lucide-react';
import { req, fetchReportTypes, fetchReport, exportReport, fetchReportTemplate, fetchReportPeriods, fetchCustomers, fetchEmployees, fetchGoods, fetchGoodGroups } from '../../services/api';
import type {
  ReportData,
  ReportTypeItem,
  ResolvedReportTemplateDto,
  ReportPeriodItem,
  SheetLayout,
  SheetLayoutPair,
  SheetLayoutLineEntry,
} from '../../services/api';
import { LegacyReportPdfModal } from './LegacyReportPdfModal';
import {
  ProductProfitFiltersBar,
  ProductProfitTable,
  DEFAULT_PROFIT_FILTERS,
  type ProductProfitFilterState,
} from './ProductProfitView';
import {
  UnifiedSalesReportView,
  DEFAULT_UNIFIED_SALES_FILTERS,
  type UnifiedSalesFilterState,
} from './UnifiedSalesReportView';
import {
  IncidentExecutiveFiltersBar,
  IncidentExecutiveReportView,
  DEFAULT_INCIDENT_EXEC_FILTERS,
  type IncidentExecFilterState,
} from './IncidentExecutiveReportView';
import { openIncidentExecutivePrint } from '../../utils/incidentExecutivePrint';
import {ReportContext} from './ReportContext';
import {ReportGroupHeading} from './ReportGroupHeading';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { SearchableSelect } from '../ui/SearchableSelect';
import { appAlert } from '../ui/AppAlert';
import { bangkokDate } from '../../utils/date';
import { isActiveCustomerOption, isActiveGoodOption } from '../../utils/activeRecords';
import {
  formatReportCell,
  isColumnNumeric,
  calculateReportTotals,
  formatReportTotal
} from '../../utils/reportFormatter';

const CATEGORY_MAP: Record<string, string> = {
  all: 'ทั้งหมด',
  sales: 'งานขาย',
  logistics: 'คลัง/เอกสาร',
  weighing: 'การชั่ง',
  rebate: 'รีเบท',
  finance: 'การเงิน/บัญชี',
  accounting: 'ต้นทุน/บัญชี',
  audit: 'ตรวจสอบ/Audit',
};

function formatSheetMoney(val: number): string {
  return Number(val || 0).toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function renderSheetPriceCell(cell?: { price: number; lineStatus: string; marker?: string } | null) {
  if (!cell) return <span className="text-gray-300">—</span>;
  if (cell.lineStatus === 'SUSPENDED') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded bg-rose-100 text-rose-800 font-bold text-[11px]">
        งดขาย
      </span>
    );
  }
  return (
    <span className="inline-flex items-center justify-end gap-1 font-bold tabular-nums text-gray-900">
      <span>{formatSheetMoney(cell.price)}</span>
      {cell.lineStatus === 'DISCONTINUING' && (
        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-extrabold" title="กำลังยกเลิกจำหน่าย">
          ***
        </span>
      )}
    </span>
  );
}

function SheetSideBySideSection({
  title,
  pairs,
  priceHeaderLabel,
  accentClass,
}: {
  title: string;
  pairs: SheetLayoutPair[];
  priceHeaderLabel: string;
  accentClass: string;
}) {
  if (!pairs.length) return null;
  const renderHalf = (entry: SheetLayoutLineEntry | null, isRight: boolean) => {
    const borderCls = isRight ? 'border-l-2 border-gray-300' : '';
    if (!entry) {
      return (
        <>
          <td className={`px-2 py-2 ${borderCls}`} />
          <td className="px-3 py-2" />
          <td className="px-3 py-2" />
        </>
      );
    }
    return (
      <>
        <td className={`px-2 py-2 text-center text-xs text-gray-500 tabular-nums ${borderCls}`}>
          {entry.no}
        </td>
        <td className="px-3 py-2 text-xs text-gray-800">
          <div className="font-semibold text-gray-900 flex items-center gap-1.5 flex-wrap">
            <span>{entry.goodName}</span>
            {entry.lineStatus === 'DISCONTINUING' && (
              <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1 rounded">***</span>
            )}
          </div>
          {entry.remark && <div className="text-[10px] text-gray-500 mt-0.5">{entry.remark}</div>}
        </td>
        <td className="px-3 py-2 text-right text-xs whitespace-nowrap">
          {renderSheetPriceCell(entry)}
        </td>
      </>
    );
  };

  return (
    <div className="border border-gray-300 rounded-xl overflow-hidden">
      <div className={`px-4 py-2 text-xs font-extrabold tracking-wide ${accentClass}`}>
        {title}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-gray-100 text-gray-700 font-bold border-b border-gray-300">
              <th className="px-2 py-2 w-12 text-center">ลำดับ</th>
              <th className="px-3 py-2 text-left">รายการ / สูตรปุ๋ย</th>
              <th className="px-3 py-2 w-32 text-right">{priceHeaderLabel}</th>
              <th className="px-2 py-2 w-12 text-center border-l-2 border-gray-300">ลำดับ</th>
              <th className="px-3 py-2 text-left">รายการ / สูตรปุ๋ย</th>
              <th className="px-3 py-2 w-32 text-right">{priceHeaderLabel}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {pairs.map((pair, idx) => (
              <tr key={idx} className="hover:bg-blue-50/30">
                {renderHalf(pair.left, false)}
                {renderHalf(pair.right, true)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SheetReportPreview({ layout }: { layout: SheetLayout }) {
  const isCost = layout.kind === 'costlist';
  const accentClass = isCost
    ? 'bg-rose-900 text-white'
    : 'bg-[#0C447C] text-white';

  return (
    <div className="p-4 sm:p-6 space-y-5 bg-white">
      {/* Official Sheet Title Header */}
      <div className="border-b-2 border-gray-800 pb-3 flex flex-col sm:flex-row sm:items-end justify-between gap-2">
        <div>
          <div className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
            บริษัท เวิลด์ เฟอร์ติไลเซอร์ จำกัด (WORLD FERT CO., LTD.)
          </div>
          <h3 className={`text-lg font-black mt-0.5 ${isCost ? 'text-rose-900' : 'text-[#0C447C]'}`}>
            {layout.title}
          </h3>
          <div className="text-xs font-semibold text-gray-700 mt-1">{layout.periodSubtitle}</div>
        </div>
        <div className="text-xs text-gray-500 text-right">
          <div>พิมพ์เมื่อ: <span className="font-medium text-gray-700">{layout.generatedAt}</span></div>
          <div className="mt-0.5 text-[11px]">หน่วย: บาท / ตัน</div>
        </div>
      </div>

      {layout.granularity === 'month' || (layout.monthGroups && layout.monthGroups.length > 0) ? (
        <div className="border border-gray-300 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-gray-100 text-gray-700 font-bold border-b border-gray-300">
                  <th rowSpan={2} className="px-3 py-2.5 text-left w-28 align-middle">หมวด</th>
                  <th rowSpan={2} className="px-2 py-2.5 text-center w-12 align-middle">ลำดับ</th>
                  <th rowSpan={2} className="px-3 py-2.5 text-left align-middle">รายการ / สูตรปุ๋ย</th>
                  {(layout.monthGroups || []).map(mg => (
                    <th
                      key={mg.periodKey}
                      colSpan={mg.columns.length}
                      className={`px-3 py-2 text-center border-l-2 border-gray-300 whitespace-nowrap ${
                        mg.isCurrent ? 'bg-blue-100/80 text-[#0C447C]' : ''
                      }`}
                    >
                      {layout.mode === 'compare' ? (
                        <div>{mg.offsetLabel} · {mg.label}</div>
                      ) : (
                        <div>{mg.label} <span className="text-[10px] font-normal text-gray-600">({mg.bookCount} ลิสต์)</span></div>
                      )}
                    </th>
                  ))}
                </tr>
                <tr className="bg-gray-50 text-gray-700 font-semibold border-b border-gray-300">
                  {(layout.monthGroups || []).flatMap(mg =>
                    mg.columns.map((mc, mIdx) => (
                      <th
                        key={mc.key}
                        className={`px-2.5 py-1.5 text-right whitespace-nowrap text-[11px] ${
                          mIdx === 0 ? 'border-l-2 border-gray-300' : 'border-l border-gray-200'
                        } ${
                          mc.isAverage
                            ? 'bg-amber-50/90 text-amber-900 font-bold'
                            : mg.isCurrent
                            ? 'bg-blue-50/70 text-[#0C447C]'
                            : ''
                        }`}
                      >
                        {mc.label}
                      </th>
                    ))
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {(layout.products || []).map((prod, idx) => {
                  const monthGroups = layout.monthGroups || [];
                  return (
                    <tr key={`${prod.goodCode}-${idx}`} className="hover:bg-blue-50/20">
                      <td className="px-3 py-2 text-[11px] font-medium text-gray-600 whitespace-nowrap">
                        {prod.goodGroupName || (prod.groupType === 'SINGLE' ? 'ปุ๋ยเดี่ยว/แม่ปุ๋ย' : 'ปุ๋ยสูตร')}
                      </td>
                      <td className="px-2 py-2 text-center text-gray-500 tabular-nums">{idx + 1}</td>
                      <td className="px-3 py-2 font-semibold text-gray-900">
                        {prod.goodName}
                      </td>
                      {monthGroups.flatMap(mg =>
                        mg.columns.map((mc, mIdx) => (
                          <td
                            key={mc.key}
                            className={`px-2.5 py-2 text-right whitespace-nowrap ${
                              mIdx === 0 ? 'border-l-2 border-gray-200' : 'border-l border-gray-100'
                            } ${
                              mc.isAverage
                                ? 'bg-amber-50/40 font-bold'
                                : mg.isCurrent
                                ? 'bg-blue-50/40'
                                : ''
                            }`}
                          >
                            {renderSheetPriceCell(prod.byColumn?.[mc.key])}
                          </td>
                        ))
                      )}
                    </tr>
                  );
                })}
                {(layout.products || []).length === 0 && (
                  <tr>
                    <td
                      colSpan={3 + (layout.monthGroups || []).reduce((s, g) => s + g.columns.length, 0)}
                      className="py-12 text-center text-gray-400"
                    >
                      ไม่มีข้อมูลสินค้าในช่วงที่เลือก
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : layout.mode === 'current' ? (
        <div className="space-y-5">
          <SheetSideBySideSection
            title="ปุ๋ยสูตร (Compound Fertilizer)"
            pairs={layout.compoundPairs || []}
            priceHeaderLabel={layout.priceHeaderLabel || 'ราคา/ตัน'}
            accentClass={accentClass}
          />
          <SheetSideBySideSection
            title="ปุ๋ยเดี่ยว / แม่ปุ๋ย (Straight / Raw Materials)"
            pairs={layout.singlePairs || []}
            priceHeaderLabel={layout.priceHeaderLabel || 'ราคา/ตัน'}
            accentClass={accentClass}
          />
          {(layout.compoundPairs?.length || 0) === 0 && (layout.singlePairs?.length || 0) === 0 && (
            <div className="py-12 text-center text-gray-400 text-xs border border-dashed border-gray-200 rounded-xl">
              ไม่มีรายการสินค้าในรอบราคาที่เลือก
            </div>
          )}
        </div>
      ) : (
        <div className="border border-gray-300 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-gray-100 text-gray-700 font-bold border-b border-gray-300">
                  <th className="px-3 py-2.5 text-left w-28">หมวด</th>
                  <th className="px-2 py-2.5 text-center w-12">ลำดับ</th>
                  <th className="px-3 py-2.5 text-left">รายการ / สูตรปุ๋ย</th>
                  {(layout.selectedPeriods || []).map(sp => (
                    <th
                      key={sp.key}
                      className={`px-3 py-2.5 text-right whitespace-nowrap ${
                        sp.isCurrent ? 'bg-blue-100/80 text-[#0C447C]' : ''
                      }`}
                    >
                      <div>{sp.offsetLabel}</div>
                      <div className="text-[10px] font-normal text-gray-600">{sp.shortLabel}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {(layout.products || []).map((prod, idx) => {
                  const periods = layout.selectedPeriods || [];
                  return (
                    <tr key={`${prod.goodCode}-${idx}`} className="hover:bg-blue-50/20">
                      <td className="px-3 py-2 text-[11px] font-medium text-gray-600 whitespace-nowrap">
                        {prod.goodGroupName || (prod.groupType === 'SINGLE' ? 'ปุ๋ยเดี่ยว/แม่ปุ๋ย' : 'ปุ๋ยสูตร')}
                      </td>
                      <td className="px-2 py-2 text-center text-gray-500 tabular-nums">{idx + 1}</td>
                      <td className="px-3 py-2 font-semibold text-gray-900">{prod.goodName}</td>
                      {periods.map(sp => (
                        <td
                          key={sp.key}
                          className={`px-3 py-2 text-right whitespace-nowrap ${
                            sp.isCurrent ? 'bg-blue-50/50' : ''
                          }`}
                        >
                          {renderSheetPriceCell(prod.byPeriod[sp.key])}
                        </td>
                      ))}
                    </tr>
                  );
                })}
                {(layout.products || []).length === 0 && (
                  <tr>
                    <td colSpan={3 + (layout.selectedPeriods?.length || 0)} className="py-12 text-center text-gray-400">
                      ไม่มีข้อมูลสินค้าในช่วงที่เลือก
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Special Prices Section (Pricelist only) */}
      {layout.kind === 'pricelist' && (layout.specialPrices || []).length > 0 && (
        <div className="border border-blue-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2 bg-blue-50 text-[#0C447C] text-xs font-bold">
            ราคาพิเศษเฉพาะร้านค้า (Special Price) ({(layout.specialPrices || []).length} รายการ)
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="px-3 py-2 text-left">ร้านค้า</th>
                  <th className="px-3 py-2 text-left">สูตรปุ๋ย</th>
                  <th className="px-3 py-2 text-right">ราคาพิเศษ/ตัน</th>
                  <th className="px-3 py-2 text-center">สถานะ</th>
                  <th className="px-3 py-2 text-left">เหตุผล</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {(layout.specialPrices || []).map((sp, i) => (
                  <tr key={i}>
                    <td className="px-3 py-2 font-medium text-gray-800">
                      <span className="font-mono text-gray-500 mr-1.5">[{sp.custId}]</span>
                      {sp.custName}
                    </td>
                    <td className="px-3 py-2 text-gray-800">{sp.goodName}</td>
                    <td className="px-3 py-2 text-right font-bold tabular-nums text-[#0C447C]">
                      {formatSheetMoney(sp.price)}
                    </td>
                    <td className="px-3 py-2 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        sp.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                      }`}>
                        {sp.status === 'APPROVED' ? 'อนุมัติแล้ว' : 'รออนุมัติ'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-gray-600">{sp.reasonText || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Footnote & Signatures */}
      <div className="pt-4 border-t border-gray-200 space-y-5">
        {layout.footnote && (
          <div className={`text-xs font-medium px-3 py-2 rounded-lg ${
            isCost ? 'bg-rose-50 text-rose-800 border border-rose-200' : 'bg-gray-50 text-gray-600'
          }`}>
            {layout.footnote}
          </div>
        )}
        {layout.kind === 'pricelist' ? (
          <div className="grid grid-cols-2 gap-8 pt-2 max-w-2xl mx-auto text-center text-xs text-gray-700">
            <div className="space-y-1.5">
              <div className="border-b border-dotted border-gray-400 pt-8 mb-2" />
              <div className="font-bold">
                ( {layout.signatures?.leftName || '.........................'} )
              </div>
              <div className="text-[11px] text-gray-500">วันที่ ____/____/____</div>
            </div>
            <div className="space-y-1.5">
              <div className="border-b border-dotted border-gray-400 pt-8 mb-2" />
              <div className="font-bold">
                ( {layout.signatures?.rightName || '.........................'} )
              </div>
              <div className="text-[11px] text-gray-500">วันที่ ____/____/____</div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-8 pt-2 max-w-2xl mx-auto text-center text-xs text-gray-700">
            <div className="space-y-8">
              <div className="border-b border-dotted border-gray-400 pt-8" />
              <div className="font-bold">({layout.signatures?.leftLabel || 'ฝ่ายขาย'})</div>
            </div>
            <div className="space-y-8">
              <div className="border-b border-dotted border-gray-400 pt-8" />
              <div className="font-bold">({layout.signatures?.rightLabel || 'ผู้อนุมัติ'})</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function MultiSelectGoodGroupDropdown({
  options,
  selectedIds,
  onChange,
}: {
  options: Array<{ id: string; name: string }>;
  selectedIds: string[];
  onChange: (nextIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      o => o.name.toLowerCase().includes(q) || o.id.toLowerCase().includes(q)
    );
  }, [options, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const buttonLabel = useMemo(() => {
    if (selectedIds.length === 0) return 'ทุกกลุ่มสินค้า';
    const first = options.find(o => o.id === selectedIds[0])?.name || selectedIds[0];
    if (selectedIds.length === 1) return first;
    return `${first} (+${selectedIds.length - 1})`;
  }, [options, selectedIds]);

  const toggleId = (id: string) => {
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter(x => x !== id));
    } else {
      onChange([...selectedIds, id]);
    }
  };

  const handleSelectAll = () => {
    const next = new Set(selectedIds);
    for (const o of filteredOptions) next.add(o.id);
    onChange(Array.from(next));
  };

  const handleClearAll = () => {
    onChange([]);
  };

  return (
    <div ref={containerRef} className="relative w-52">
      <button
        type="button"
        aria-label="กลุ่มสินค้า"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className={`w-full h-10 px-3 rounded-xl border text-xs bg-white flex items-center justify-between gap-2 transition-colors cursor-pointer ${
          selectedIds.length > 0
            ? 'border-[#0C447C] text-[#0C447C] font-semibold'
            : 'border-gray-200 text-gray-700 hover:border-gray-300'
        }`}
        title={
          selectedIds.length > 0
            ? selectedIds.map(id => options.find(o => o.id === id)?.name || id).join(', ')
            : 'ทุกกลุ่มสินค้า'
        }
      >
        <span className="truncate text-left">{buttonLabel}</span>
        <span className="flex items-center gap-1 shrink-0">
          {selectedIds.length > 0 && (
            <span
              role="button"
              tabIndex={0}
              aria-label="ล้างกลุ่มสินค้า"
              onClick={e => {
                e.stopPropagation();
                handleClearAll();
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  handleClearAll();
                }
              }}
              className="p-0.5 rounded hover:bg-blue-50 text-gray-400 hover:text-gray-700"
            >
              <X size={13} />
            </span>
          )}
          <ChevronDown size={14} className={`text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>

      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute left-0 right-0 sm:right-auto sm:w-72 mt-1 z-50 bg-white border border-gray-200 rounded-xl shadow-lg overflow-hidden"
        >
          {options.length > 6 && (
            <div className="p-2 border-b border-gray-100">
              <div className="relative">
                <Search size={13} className="absolute left-2.5 top-2.5 text-gray-400" />
                <input
                  type="text"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="ค้นหากลุ่มสินค้า..."
                  className="w-full pl-8 pr-2.5 py-1.5 text-xs border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
              </div>
            </div>
          )}

          <div className="px-2.5 py-1.5 bg-gray-50 border-b border-gray-100 flex items-center justify-between text-[11px]">
            <span className="text-gray-500">เลือกแล้ว {selectedIds.length}/{options.length}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSelectAll}
                className="font-semibold text-[#0C447C] hover:underline cursor-pointer"
              >
                เลือกทั้งหมด
              </button>
              <button
                type="button"
                onClick={handleClearAll}
                className="font-semibold text-gray-500 hover:text-gray-800 hover:underline cursor-pointer"
              >
                ล้างทั้งหมด
              </button>
            </div>
          </div>

          <div className="max-h-60 overflow-y-auto py-1 custom-scrollbar">
            {filteredOptions.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-gray-400">
                {options.length === 0 ? 'ไม่พบข้อมูลกลุ่มสินค้า' : 'ไม่พบกลุ่มสินค้าที่ตรงคำค้นหา'}
              </div>
            ) : (
              filteredOptions.map(opt => {
                const checked = selectedSet.has(opt.id);
                return (
                  <label
                    key={opt.id}
                    className={`px-3 py-2 flex items-center gap-2.5 text-xs cursor-pointer hover:bg-blue-50/60 transition-colors ${
                      checked ? 'bg-blue-50/40 text-[#0C447C] font-medium' : 'text-gray-700'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleId(opt.id)}
                      className="sr-only"
                    />
                    <span
                      className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                        checked
                          ? 'bg-[#0C447C] border-[#0C447C] text-white'
                          : 'bg-white border-gray-300'
                      }`}
                    >
                      {checked && <Check size={11} strokeWidth={3} />}
                    </span>
                    <span className="truncate">{opt.name}</span>
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ReportsPage() {
  const currentUser = useAuthStore(s => s.user);
  const initialReportKey = useAppStore(s => s.initialReportKey);
  const setInitialReportKey = useAppStore(s => s.setInitialReportKey);
  const isAdmin = currentUser?.role === 'ADMIN' || (Array.isArray(currentUser?.roles) && currentUser.roles.includes('ADMIN'));

  const [types, setTypes] = useState<ReportTypeItem[]>([]);
  const [active, setActive] = useState<string>('');
  const [data, setData] = useState<ReportData | null>(null);
  const [activeTemplate, setActiveTemplate] = useState<ResolvedReportTemplateDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedRequest,setLoadedRequest] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [showPdfModal, setShowPdfModal] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');

  const [templateError, setTemplateError] = useState<string | null>(null);

  const refreshReportTypes = useCallback(() => {
    fetchReportTypes()
      .then(t => {
        setTypes(t);
        if (t.length > 0 && !t.some(x => x.key === active)) {
          setActive(t[0].key);
        }
      })
      .catch(console.error);
  }, [active]);

  // Guard against stale asynchronous responses
  const activeReqIdRef = useRef(0);

  // Default to today in Bangkok timezone (YYYY-MM-DD) and 60 days ago for from date
  const [from, setFrom] = useState(() => bangkokDate(60));
  const [to, setTo] = useState(() => bangkokDate(0));
  const userEditedDateRef = useRef(false);
  const salesPerfDateInitializedRef = useRef(false);
  const handleFromChange = useCallback((v: string) => {
    userEditedDateRef.current = true;
    setFrom(v);
  }, []);
  const handleToChange = useCallback((v: string) => {
    userEditedDateRef.current = true;
    setTo(v);
  }, []);
  const isSheetReport = active === 'pricelist_sheet' || active === 'costlist_sheet';
  const needsDateRange = !isSheetReport;

  const [sheetHideSuspended,setSheetHideSuspended] = useState(true);
  const [sheetSort,setSheetSort] = useState('group-code');
  const [sheetDirection,setSheetDirection] = useState('asc');
  const [sheetGroup,setSheetGroup] = useState('');
  const [sheetSearch,setSheetSearch] = useState('');
  const [sheetPeriodError,setSheetPeriodError] = useState<string|null>(null);
  const [sheetMode, setSheetMode] = useState<'current' | 'compare'>('current');
  const [sheetGranularity, setSheetGranularity] = useState<'week' | 'month'>('week');
  const [sheetPeriods, setSheetPeriods] = useState<ReportPeriodItem[]>([]);
  const [selectedPeriodState, setSelectedPeriodState] = useState<{
    kind: 'pricelist' | 'costlist';
    granularity: 'week' | 'month';
    keys: string[];
  }>({ kind: 'pricelist', granularity: 'week', keys: [] });

  const CUST_FILTER_REPORTS = ['customer-dispatch'];
  const needsCustFilter = CUST_FILTER_REPORTS.includes(active);
  const [custCode, setCustCode] = useState('');

  // บันทึกเอกสาร WinSpeed: เลือกสาย I (บัญชี 1) หรือ K (บัญชี 2) ได้
  const BOOK_FILTER_REPORTS = ['native-documents'];
  const needsBookFilter = BOOK_FILTER_REPORTS.includes(active);
  const [book, setBook] = useState('');
  const isInvoiceReport = ['daily-invoice','net-sales-detail','cn-returns'].includes(active);
  const isNetSalesReport = active === 'net-sales-detail' || active === 'cn-returns';
  const isArAgingReport = active === 'ar-aging-summary';
  const isUnbilled103Report = active === 'unbilled-103-by-trip';
  const isRemainDeliveryReport = active === 'remain-delivery-as-of';
  const isFinanceReport = ['ar-receipt-history','cq-cheque-register'].includes(active);
  const isUnifiedSalesReport = active === 'sales-performance';
  const isIncidentExecReport = active === 'rule-incidents';
  const isProductProfitReport = active === 'product-profit-analysis';
  const [unifiedSalesFilters, setUnifiedSalesFilters] = useState<UnifiedSalesFilterState>(DEFAULT_UNIFIED_SALES_FILTERS);
  const [incidentExecFilters, setIncidentExecFilters] = useState<IncidentExecFilterState>(DEFAULT_INCIDENT_EXEC_FILTERS);
  const [profitFilters, setProfitFilters] = useState<ProductProfitFilterState>(DEFAULT_PROFIT_FILTERS);
  const canEditProfitExpenses = Boolean(
    currentUser && (
      ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(currentUser.role) ||
      currentUser.capabilities?.actions?.includes('reports.manage')
    )
  );
  const [invoiceFilters,setInvoiceFilters] = useState<Record<string,string>>({});
  const [invoiceGoodGroupIds, setInvoiceGoodGroupIds] = useState<string[]>([]);
  const [netViewMode, setNetViewMode] = useState<'document-date' | 'matched-invoice'>('document-date');
  const [includeAccountingAdjustments, setIncludeAccountingAdjustments] = useState(false);
  const [arSalesFilter, setArSalesFilter] = useState('');
  const [unbilled103Filters, setUnbilled103Filters] = useState<{ custCode: string; sales: string }>({ custCode: '', sales: '' });
  const [remainAsOfDate, setRemainAsOfDate] = useState(() => bangkokDate(0));
  const [remainFilters, setRemainFilters] = useState<{ custCode: string; goodCode: string; sales: string; docNo: string }>({
    custCode: '',
    goodCode: '',
    sales: '',
    docNo: '',
  });
  const [filterSalespeople, setFilterSalespeople] = useState<Array<{ value: string; label: string; keywords?: string }>>([]);
  const [filterCustomers, setFilterCustomers] = useState<Array<{ value: string; label: string; keywords?: string }>>([]);
  const [filterGoods, setFilterGoods] = useState<Array<{ value: string; label: string; keywords?: string }>>([]);
  const [filterGoodGroups, setFilterGoodGroups] = useState<Array<{ id: string; name: string }>>([]);
  const [financeFilters,setFinanceFilters] = useState<Record<string,string>>({});
  const isBudgetReport = ['budget-annual-estimate','budget-plan-approval','budget-project-register'].includes(active);
  const [budgetYear,setBudgetYear] = useState(new Date().getFullYear()+543);
  const [budgetPlanId,setBudgetPlanId] = useState('');
  const [budgetBranches,setBudgetBranches]=useState<{PositionCode:string;PositionName:string}[]>([]);
  useEffect(()=>{let active=true;if(isBudgetReport)req<{data:{PositionCode:string;PositionName:string}[]}>('/budget/branches').then(r=>{if(active)setBudgetBranches(r.data||[]);}).catch(()=>{if(active)setBudgetBranches([]);});return()=>{active=false;};},[isBudgetReport]);
  const loadedOptionsRef = useRef({ sales: false, customers: false, goods: false, goodGroups: false });
  const reportAbortRef = useRef<AbortController | null>(null);
  const needsSalesOptions = isArAgingReport || isNetSalesReport || isUnbilled103Report || isRemainDeliveryReport || isProductProfitReport || active === 'ar-receipt-history' || active === 'daily-invoice';
  const needsCustomerOptions = isNetSalesReport || isUnbilled103Report || isRemainDeliveryReport || isFinanceReport || needsCustFilter || isProductProfitReport || active === 'daily-invoice';
  const needsGoodOptions = isNetSalesReport || isRemainDeliveryReport || isProductProfitReport || active === 'daily-invoice';
  const needsGoodGroupOptions = isInvoiceReport;
  useEffect(() => {
    const fetchSalesNow = needsSalesOptions && !loadedOptionsRef.current.sales;
    const fetchCustomersNow = needsCustomerOptions && !loadedOptionsRef.current.customers;
    const fetchGoodsNow = needsGoodOptions && !loadedOptionsRef.current.goods;
    const fetchGoodGroupsNow = needsGoodGroupOptions && !loadedOptionsRef.current.goodGroups;
    if (!fetchSalesNow && !fetchCustomersNow && !fetchGoodsNow && !fetchGoodGroupsNow) return;
    let alive = true;
    if (fetchSalesNow) {
      fetchEmployees()
        .then(list => {
          if (!alive || !Array.isArray(list)) return;
          loadedOptionsRef.current.sales = true;
          setFilterSalespeople(
            list
              .filter(e => e?.EmpName && e.IsActive !== 0)
              .map(e => ({
                value: String(e.EmpCode || e.EmpID || e.EmpName),
                label: e.EmpName,
                keywords: `${e.EmpName} ${e.EmpCode || ''}`,
              }))
              .sort((a, b) => a.label.localeCompare(b.label, 'th'))
          );
        })
        .catch(() => {});
    }
    if (fetchCustomersNow) {
      fetchCustomers({ limit: 2000 })
        .then(list => {
          if (!alive || !Array.isArray(list)) return;
          loadedOptionsRef.current.customers = true;
          setFilterCustomers(
            list
              .filter(isActiveCustomerOption)
              .map(c => ({
                value: String(c.CustCode || c.CustName),
                label: c.CustName,
                keywords: `${c.CustName} ${c.CustCode || ''}`,
              }))
              .sort((a, b) => a.label.localeCompare(b.label, 'th'))
          );
        })
        .catch(() => {});
    }
    if (fetchGoodsNow) {
      fetchGoods()
        .then(list => {
          if (!alive || !Array.isArray(list)) return;
          loadedOptionsRef.current.goods = true;
          setFilterGoods(
            list
              .filter(isActiveGoodOption)
              .map(g => ({
                value: String(g.GoodCode || g.GoodName),
                label: g.GoodName,
                keywords: `${g.GoodName} ${g.GoodCode || ''}`,
              }))
              .sort((a, b) => a.label.localeCompare(b.label, 'th'))
          );
        })
        .catch(() => {});
    }
    if (fetchGoodGroupsNow) {
      fetchGoodGroups()
        .then(list => {
          if (!alive || !Array.isArray(list)) return;
          loadedOptionsRef.current.goodGroups = true;
          setFilterGoodGroups(
            list
              .filter(g => g && g.GoodGroupID != null)
              .map(g => ({
                id: String(g.GoodGroupID),
                name: String(g.GoodGroupName || g.GoodGroupCode || g.GoodGroupID).trim(),
              }))
              .sort((a, b) => a.name.localeCompare(b.name, 'th'))
          );
        })
        .catch(() => {});
    }
    return () => { alive = false; };
  }, [needsSalesOptions, needsCustomerOptions, needsGoodOptions, needsGoodGroupOptions]);
  const [budgetFilters,setBudgetFilters]=useState({channel:'',branchPositionCode:'',region:'',category:'',status:'APPROVED'});

  useEffect(() => {
    fetchReportTypes()
      .then(t => {
        setTypes(t);
        const requested = useAppStore.getState().initialReportKey;
        if (requested && t.some(x => x.key === requested)) {
          setActive(requested);
          setSelectedCategory('all');
          setSearchTerm('');
          setInitialReportKey(null);
        } else if (t[0]) {
          setActive(t[0].key);
        }
      })
      .catch(err => {
        console.error('Failed to load report types:', err);
        setError('ไม่สามารถดึงรายการรายงานได้');
      });
  }, [setInitialReportKey]);

  // Deep-link support (e.g. CostBookManager "รายงาน Costlist" -> costlist_sheet)
  useEffect(() => {
    if (!initialReportKey || types.length === 0) return;
    if (types.some(x => x.key === initialReportKey)) {
      setActive(initialReportKey);
      setSelectedCategory('all');
      setSearchTerm('');
      setInitialReportKey(null);
    }
  }, [initialReportKey, types, setInitialReportKey]);

  // Auto-initialize sales-performance to last 30 days inclusive the first time selected (unless user already edited dates)
  useEffect(() => {
    if (active === 'sales-performance' && !salesPerfDateInitializedRef.current) {
      salesPerfDateInitializedRef.current = true;
      if (!userEditedDateRef.current) {
        setFrom(bangkokDate(29));
        setTo(bangkokDate(0));
      }
    }
  }, [active]);

  useEffect(() => {
    if (!isSheetReport) return;
    const kind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
    let cancelled = false;
    setSheetPeriodError(null);
    setSheetPeriods([]);
    fetchReportPeriods(kind, sheetGranularity)
      .then(res => {
        if (cancelled) return;
        const periods = res.periods || [];
        setSheetPeriods(periods);
        const cur = periods.find(p => p.isCurrent) || periods[periods.length - 1];
        const centered = periods.filter(p => p.offset >= -2 && p.offset <= 2).slice(0, 5);
        const defaultCompare = centered.length > 0 ? centered : periods.slice(-5);
        setSelectedPeriodState({
          kind,
          granularity: sheetGranularity,
          keys: sheetMode === 'current'
            ? (cur ? [cur.key] : [])
            : defaultCompare.map(p => p.key),
        });
      })
      .catch(err => {
        if (!cancelled) {setSheetPeriods([]);setSheetPeriodError((err as Error).message || 'ไม่สามารถโหลดรอบตารางได้');}
      });
    return () => { cancelled = true; };
  }, [isSheetReport, active, sheetGranularity, sheetMode]);

  const reportParams = useCallback((): Record<string, string> | undefined => {
    const p: Record<string, string> = {};
    if (isSheetReport) {
      const kind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
      p.hideSuspended=String(sheetHideSuspended);p.sortBy=sheetSort;p.sortDirection=sheetDirection;
      if(sheetGroup)p.groupId=sheetGroup;if(sheetSearch.trim())p.search=sheetSearch.trim();
      p.mode = sheetMode;
      p.granularity = sheetGranularity;
      if (
        selectedPeriodState.kind === kind &&
        selectedPeriodState.granularity === sheetGranularity &&
        selectedPeriodState.keys.length > 0
      ) {
        p.periodIds = sheetMode === 'current'
          ? selectedPeriodState.keys[0]
          : selectedPeriodState.keys.join(',');
      }
      return p;
    }
    if (isRemainDeliveryReport) {
      if (remainAsOfDate) p.asOfDate = remainAsOfDate;
      if (remainFilters.custCode.trim()) p.custCode = remainFilters.custCode.trim();
      if (remainFilters.goodCode.trim()) p.goodCode = remainFilters.goodCode.trim();
      if (remainFilters.docNo.trim()) p.docNo = remainFilters.docNo.trim();
      if (remainFilters.sales.trim()) {
        const val = remainFilters.sales.trim();
        p.sales = val;
        const matched = filterSalespeople.find(o => o.value === val)?.label?.trim();
        if (matched) p.salesName = matched;
      }
      return p;
    }
    if (from) p.from = from;
    if (to) p.to = to;
    if (CUST_FILTER_REPORTS.includes(active) && custCode.trim()) {
      p.custCode = custCode.trim();
    }
    if (BOOK_FILTER_REPORTS.includes(active) && book) {
      p.book = book;
    }
    if (isArAgingReport && arSalesFilter.trim()) {
      const val = arSalesFilter.trim();
      p.sales = val;
      const matched = filterSalespeople.find(o => o.value === val)?.label?.trim();
      if (matched) p.salesName = matched;
    }
    if (isUnbilled103Report) {
      if (unbilled103Filters.custCode.trim()) p.custCode = unbilled103Filters.custCode.trim();
      if (unbilled103Filters.sales.trim()) {
        const val = unbilled103Filters.sales.trim();
        p.sales = val;
        const matched = filterSalespeople.find(o => o.value === val)?.label?.trim();
        if (matched) p.salesName = matched;
      }
    }
    if (isInvoiceReport) {
      Object.entries(invoiceFilters).forEach(([k, v]) => {
        if (!v.trim()) return;
        if (isNetSalesReport && !['custCode', 'empCode', 'goodCode'].includes(k)) return;
        if (active !== 'daily-invoice' && ['book', 'plate'].includes(k)) return;
        p[k] = v.trim();
      });
      if (isNetSalesReport && invoiceFilters.empCode?.trim()) {
        const val = invoiceFilters.empCode.trim();
        const matched = filterSalespeople.find(o => o.value === val)?.label?.trim();
        if (matched) p.salesName = matched;
      }
      if (invoiceGoodGroupIds.length > 0) {
        p.goodGroupIds = invoiceGoodGroupIds.join(',');
      }
      if (active === 'net-sales-detail') {
        p.viewMode = netViewMode;
      }
      if (isNetSalesReport && includeAccountingAdjustments) {
        p.includeAccountingAdjustments = 'true';
      }
    }
    if (isFinanceReport) {
      const keys=active==='ar-receipt-history'?['docFrom','docTo','custCode','empCode','receiptType']:['docFrom','docTo','custCode','bankCode','chequeNo','status'];
      for(const k of keys)if(financeFilters[k]?.trim())p[k]=financeFilters[k].trim();
      if (financeFilters.empCode?.trim()) {
        const val = financeFilters.empCode.trim();
        const matched = filterSalespeople.find(o => o.value === val)?.label?.trim();
        if (matched) p.salesName = matched;
      }
    }
    if (isUnifiedSalesReport) {
      if (unifiedSalesFilters.orgGroup.trim()) p.orgGroup = unifiedSalesFilters.orgGroup.trim();
      if (unifiedSalesFilters.empCode.trim()) p.empCode = unifiedSalesFilters.empCode.trim();
      if (unifiedSalesFilters.customerSearch.trim()) p.customerSearch = unifiedSalesFilters.customerSearch.trim();
    }
    if (isIncidentExecReport) {
      if (incidentExecFilters.allDates) p.allDates = 'true';
      if (incidentExecFilters.status) p.status = incidentExecFilters.status;
      if (incidentExecFilters.incidentType) p.incidentType = incidentExecFilters.incidentType;
      if (incidentExecFilters.severity) p.severity = incidentExecFilters.severity;
      if (incidentExecFilters.empId) p.empId = incidentExecFilters.empId;
      if (incidentExecFilters.regionCode) p.regionCode = incidentExecFilters.regionCode;
      if (incidentExecFilters.groupBy) p.groupBy = incidentExecFilters.groupBy;
      if (incidentExecFilters.excludeNoise) p.excludeNoise = 'true';
      if (incidentExecFilters.search.trim()) p.search = incidentExecFilters.search.trim();
    }
    if (isBudgetReport){Object.assign(p,budgetFilters);p.year=String(budgetYear);if(active==='budget-plan-approval'&&budgetPlanId)p.planId=budgetPlanId;}
    if (isProductProfitReport) {
      Object.entries(profitFilters).forEach(([k, v]) => {
        if (String(v ?? '').trim()) p[k] = String(v).trim();
      });
    }
    return Object.keys(p).length ? p : undefined;
  }, [sheetHideSuspended,sheetSort,sheetDirection,sheetGroup,sheetSearch,active, isSheetReport, sheetMode, sheetGranularity, selectedPeriodState, from, to, custCode, book, isArAgingReport, arSalesFilter, isUnbilled103Report, unbilled103Filters, isRemainDeliveryReport, remainAsOfDate, remainFilters, isInvoiceReport, isNetSalesReport, invoiceFilters, invoiceGoodGroupIds, netViewMode, includeAccountingAdjustments, isBudgetReport,budgetYear,budgetPlanId,budgetFilters,isFinanceReport,financeFilters, isUnifiedSalesReport, unifiedSalesFilters, isIncidentExecReport, incidentExecFilters, isProductProfitReport, profitFilters, filterSalespeople]);

  const load = useCallback(async (type: string, range?: Record<string, string>) => {
    if (!type) return;
    reportAbortRef.current?.abort();
    const controller = new AbortController();
    reportAbortRef.current = controller;
    const reqId = ++activeReqIdRef.current;
    setLoading(true);
    setError(null);
    setTemplateError(null);
    if(type==='budget-plan-approval' && !range?.planId) {setData(null);setLoading(false);return;}

    try {
      const [res, tplRes] = await Promise.allSettled([
        fetchReport(type, range, { signal: controller.signal }),
        fetchReportTemplate(type),
      ]);
      if (activeReqIdRef.current === reqId) {
        if (res.status === 'fulfilled') {
          setData(res.value);
          setLoadedRequest(JSON.stringify([type,range || {}]));
          setError(null);
        } else if ((res.reason as Error)?.name !== 'AbortError') {
          setError((res.reason as Error)?.message || 'โหลดรายงานไม่สำเร็จ');
          setData(null);
        }
        if (tplRes.status === 'fulfilled') {
          setActiveTemplate(tplRes.value.template);
          setTemplateError(null);
        } else {
          setActiveTemplate(null);
          setTemplateError((tplRes.reason as Error)?.message || 'ไม่สามารถโหลดแม่แบบรายงานทางการได้');
        }
      }
    } catch (e: unknown) {
      if ((e as Error)?.name === 'AbortError') return;
      if (activeReqIdRef.current === reqId) {
        const msg = (e as Error)?.message || 'โหลดรายงานไม่สำเร็จ';
        setError(msg);
        setData(null);
      }
    } finally {
      if (activeReqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, []);

  // Clear stale report data immediately whenever switching active report
  useEffect(() => {
    reportAbortRef.current?.abort();
    setData(null);
    setError(null);
    setShowPdfModal(false);
  }, [active]);

  useEffect(() => {
    const timer=setTimeout(()=>load(active,reportParams()),350);
    return ()=>clearTimeout(timer);
  }, [active, load, reportParams]);

  useEffect(() => {
    return () => { reportAbortRef.current?.abort(); };
  }, []);

  async function doExport() {
    if (!active || exporting || loading) return;
    setExporting(true);
    try {
      await exportReport(active, reportParams());
    } catch (e) {
      void appAlert((e as Error).message, 'error');
    } finally {
      setExporting(false);
    }
  }

  function handleSelectSinglePeriod(key: string) {
    if (!key) return;
    const kind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
    setSelectedPeriodState({
      kind,
      granularity: sheetGranularity,
      keys: [key],
    });
  }

  function handleTogglePeriod(target: ReportPeriodItem) {
    if (sheetMode === 'current') return;
    const kind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
    const curKeys =
      selectedPeriodState.kind === kind && selectedPeriodState.granularity === sheetGranularity
        ? selectedPeriodState.keys
        : [];
    const exists = curKeys.includes(target.key);
    const nextKeys = exists ? curKeys.filter(k => k !== target.key) : [...curKeys, target.key];
    if (nextKeys.length === 0) {
      void appAlert('ต้องเลือกอย่างน้อย 1 รอบสำหรับเปรียบเทียบ', 'info');
      return;
    }
    if (nextKeys.length > 5) {
      void appAlert('เลือกเปรียบเทียบได้สูงสุด 5 รอบต่อเนื่องเท่านั้น', 'info');
      return;
    }
    const chosen = sheetPeriods
      .filter(p => nextKeys.includes(p.key))
      .sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < chosen.length; i++) {
      if (chosen[i].offset - chosen[i - 1].offset !== 1) {
        void appAlert('กรุณาเลือกรอบเปรียบเทียบที่เรียงต่อเนื่องกัน (ห้ามข้ามรอบ เช่น -1 แล้วไป +1)', 'info');
        return;
      }
    }
    setSelectedPeriodState({
      kind,
      granularity: sheetGranularity,
      keys: chosen.map(p => p.key),
    });
  }

  function applyContiguousPreset(filterFn: (p: ReportPeriodItem) => boolean, takeLast?: number) {
    const kind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
    let chosen = sheetPeriods.filter(filterFn).sort((a, b) => a.offset - b.offset);
    if (takeLast && chosen.length > takeLast) {
      chosen = chosen.slice(-takeLast);
    } else if (chosen.length > 5) {
      chosen = chosen.slice(-5);
    }
    if (!chosen.length) return;
    setSelectedPeriodState({
      kind,
      granularity: sheetGranularity,
      keys: chosen.map(p => p.key),
    });
  }

  // Filtered reports for sidebar
  const filteredTypes = useMemo(() => {
    return types.filter(t => {
      const matchesSearch = t.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
                            t.key.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesCat = selectedCategory === 'all' || t.category === selectedCategory;
      return matchesSearch && matchesCat;
    });
  }, [types, searchTerm, selectedCategory]);

  // Summary totals for table
  const safeRows = useMemo(() => (Array.isArray(data?.rows) ? data.rows : []), [data]);
  const safeColumns = useMemo(() => (Array.isArray(data?.columns) ? data.columns : []), [data]);
  const dataMatchesActive = Boolean(data && (!data.type || data.type === active));

  const totals = useMemo(() => {
    if (!safeColumns.length || !safeRows.length) return {};
    return calculateReportTotals(safeColumns, safeRows);
  }, [safeColumns, safeRows]);

  const matchesCurrentRequest = loadedRequest===JSON.stringify([active,reportParams() || {}]);

  const hasTotals = useMemo(() => {
    return safeColumns.some(c => c.aggregation === 'sum');
  }, [safeColumns]);

  const activeSalesFilterRaw = useMemo(() => {
    if (isArAgingReport) return arSalesFilter.trim();
    if (isUnbilled103Report) return unbilled103Filters.sales.trim();
    if (isInvoiceReport) return (invoiceFilters.empCode || '').trim();
    if (isFinanceReport) return (financeFilters.empCode || '').trim();
    if (isUnifiedSalesReport) return unifiedSalesFilters.empCode.trim();
    return '';
  }, [isArAgingReport, arSalesFilter, isUnbilled103Report, unbilled103Filters.sales, isInvoiceReport, invoiceFilters.empCode, isFinanceReport, financeFilters.empCode, isUnifiedSalesReport, unifiedSalesFilters.empCode]);

  const unifiedScope = useMemo(() => {
    const s = data?.meta?.scope;
    return s && typeof s === 'object' ? s : null;
  }, [data?.meta?.scope]);
  const isSelfOnlySales = isUnifiedSalesReport && Boolean(unifiedScope?.isSelfOnly);

  const resolvedSalespersonName = useMemo(() => {
    if (isSelfOnlySales) return '';
    const fromMeta = String(data?.meta?.salespersonName || '').trim();
    if (fromMeta) return fromMeta;
    const raw = activeSalesFilterRaw || String(data?.meta?.filters?.sales || data?.meta?.filters?.empCode || '').trim();
    if (!raw) return '';
    const fromOption = filterSalespeople.find(o => o.value === raw || o.label === raw)?.label?.trim();
    if (fromOption) return fromOption;
    const distinctRows = Array.from(
      new Set(
        (data?.rows || [])
          .map(r => String(r.SalesName || '').trim())
          .filter(n => n && n !== 'ไม่ระบุ' && n !== 'ไม่ระบุพนักงานขาย')
      )
    );
    if (distinctRows.length === 1) return distinctRows[0];
    if (!/^EMP[-_]?\d+$/i.test(raw) && !/^\d+$/.test(raw)) return raw;
    return '';
  }, [data, activeSalesFilterRaw, filterSalespeople, isSelfOnlySales]);

  const headerCountBadgeText = useMemo(() => {
    if (!isUnifiedSalesReport) {
      return `${safeRows.length.toLocaleString('th-TH')} แถว`;
    }
    const fallbackUnassigned = safeRows.filter(
      r => Boolean(r.isUnassigned) || String(r.SalesName || '') === 'ไม่ระบุพนักงานขาย'
    ).length;
    const salespersonCount =
      data?.meta?.salespersonCount != null
        ? Number(data.meta.salespersonCount)
        : Math.max(0, safeRows.length - fallbackUnassigned);
    const unassignedRowCount =
      data?.meta?.unassignedRowCount != null
        ? Number(data.meta.unassignedRowCount)
        : fallbackUnassigned;
    if (unassignedRowCount > 0) {
      return salespersonCount > 0
        ? `${salespersonCount.toLocaleString('th-TH')} คน + ไม่ระบุ`
        : 'ไม่ระบุพนักงานขาย';
    }
    if (unifiedScope?.isSelfOnly && salespersonCount === 1) {
      return '1 คน (เฉพาะตนเอง)';
    }
    return `${salespersonCount.toLocaleString('th-TH')} คน`;
  }, [isUnifiedSalesReport, safeRows, data?.meta?.salespersonCount, data?.meta?.unassignedRowCount, unifiedScope?.isSelfOnly]);

  const filterLabels = useMemo(() => {
    const out: Record<string, string> = {};
    const cRaw = String(data?.meta?.filters?.custCode || invoiceFilters.custCode || unbilled103Filters.custCode || financeFilters.custCode || custCode || '').trim();
    if (cRaw) {
      const cLabel = filterCustomers.find(o => o.value === cRaw || o.label === cRaw)?.label?.trim();
      if (cLabel) out.custCode = cLabel;
    }
    const gRaw = String(data?.meta?.filters?.goodCode || invoiceFilters.goodCode || '').trim();
    if (gRaw) {
      const gLabel = filterGoods.find(o => o.value === gRaw || o.label === gRaw)?.label?.trim();
      if (gLabel) out.goodCode = gLabel;
    }
    const ggMetaNames = Array.isArray(data?.meta?.selectedGoodGroupNames)
      ? data.meta.selectedGoodGroupNames.filter(Boolean)
      : [];
    const ggRaw = String(data?.meta?.filters?.goodGroupIds || (isInvoiceReport ? invoiceGoodGroupIds.join(',') : '')).trim();
    if (ggRaw) {
      const ids = ggRaw.split(',').map(s => s.trim()).filter(Boolean);
      const mappedNames = ids
        .map(id => filterGoodGroups.find(g => g.id === id)?.name)
        .filter((n): n is string => Boolean(n));
      if (ggMetaNames.length > 0 && data?.meta?.filters?.goodGroupIds === ggRaw) {
        out.goodGroupIds = ggMetaNames.join(', ');
      } else if (mappedNames.length > 0) {
        out.goodGroupIds = mappedNames.join(', ');
      }
    }
    if (resolvedSalespersonName) {
      out.sales = resolvedSalespersonName;
      out.empCode = resolvedSalespersonName;
    }
    const mapFilterVal = (key: string, list: Array<{ value: string; label: string }>) => {
      const raw = String(data?.meta?.filters?.[key] || '').trim();
      if (!raw) return;
      const found = list.find(o => o.value === raw || o.label === raw)?.label?.trim();
      if (found) out[key] = found;
    };
    mapFilterVal('custFrom', filterCustomers);
    mapFilterVal('custTo', filterCustomers);
    mapFilterVal('goodFrom', filterGoods);
    mapFilterVal('goodTo', filterGoods);
    mapFilterVal('empFrom', filterSalespeople);
    mapFilterVal('empTo', filterSalespeople);
    return out;
  }, [data, isInvoiceReport, invoiceFilters.custCode, invoiceFilters.goodCode, invoiceGoodGroupIds, unbilled103Filters.custCode, financeFilters.custCode, custCode, filterCustomers, filterGoods, filterGoodGroups, filterSalespeople, resolvedSalespersonName]);

  const hideSalesColumn = Boolean(resolvedSalespersonName)
    && !isUnifiedSalesReport
    && safeColumns.length > 1
    && safeColumns[0]?.key !== 'SalesName';
  const hideTripGroupCol = Boolean(data?.meta?.groupBy?.includes('TripGroup'));

  const visibleColumns = useMemo(
    () => safeColumns.filter(c => !(hideSalesColumn && c.key === 'SalesName') && !(hideTripGroupCol && c.key === 'TripGroup')),
    [safeColumns, hideSalesColumn, hideTripGroupCol]
  );

  return (
    <div className="h-full flex flex-col" style={{ background: '#F1EFE8' }}>
      {showPdfModal && data && dataMatchesActive && (
        <LegacyReportPdfModal
          data={data}
          template={activeTemplate}
          salespersonName={resolvedSalespersonName}
          filterLabels={filterLabels}
          onClose={() => setShowPdfModal(false)}
        />
      )}

      {/* Top Header */}
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
            <BarChart3 className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> รายงาน (Reports)
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">
            ศูนย์รายงาน {types.length} ฉบับ · พิมพ์ตามแม่แบบ / ส่งออก Excel
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              if (isIncidentExecReport && data) {
                openIncidentExecutivePrint(data, activeTemplate, true);
              } else {
                setShowPdfModal(true);
              }
            }}
            disabled={!data || !matchesCurrentRequest || data.type!==active || (active==='budget-plan-approval'&&!budgetPlanId) || loading || exporting || !activeTemplate}
            className="px-3 py-2 rounded-lg text-white text-sm font-semibold flex items-center gap-1.5 disabled:opacity-50 hover:bg-red-700 transition-colors shadow-sm cursor-pointer disabled:cursor-not-allowed"
            style={{ background: '#E53935' }}
            title={!activeTemplate ? 'ไม่สามารถพิมพ์ได้เนื่องจากไม่พบแม่แบบรายงานทางการ (Authoritative Master Required)' : 'พิมพ์ / Export PDF'}
          >
            <FileText size={16} /> พิมพ์ / Export PDF
          </button>

          <button
            onClick={doExport}
            disabled={!data || !matchesCurrentRequest || data.type!==active || (active==='budget-plan-approval'&&!budgetPlanId) || loading || exporting}
            className="px-3 py-2 rounded-lg text-white text-sm font-semibold flex items-center gap-1.5 disabled:opacity-50 hover:bg-green-800 transition-colors cursor-pointer disabled:cursor-not-allowed"
            style={{ background: '#3B6D11' }}
          >
            <Download size={16} /> {exporting ? 'กำลังส่งออก...' : 'Export Excel'}
          </button>

          {needsCustFilter && (
            <div className="w-56">
              <SearchableSelect
                options={filterCustomers}
                value={custCode}
                onChange={val => setCustCode(val)}
                placeholder="ลูกค้าทั้งหมด"
                searchPlaceholder="ค้นหาลูกค้า..."
                allowClear
                className="h-10 text-xs"
              />
            </div>
          )}

          {needsBookFilter && (
            <select
              value={book}
              onChange={e => setBook(e.target.value)}
              title="สายเอกสาร"
              className="h-10 px-2 rounded-xl border border-gray-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">ทุกสาย</option>
              <option value="I">สาย I (บัญชี 1)</option>
              <option value="K">สาย K (บัญชี 2)</option>
            </select>
          )}

          {needsDateRange && !isBudgetReport && !isProductProfitReport && !isRemainDeliveryReport && (
            <div className="flex items-center gap-1.5">
              <div className="w-[8.5rem]">
                <ThaiDatePicker
                  value={from}
                  max={to}
                  onChange={handleFromChange}
                  className="h-10 px-2 rounded-xl border border-gray-200 bg-white text-sm w-full"
                  placeholder="ตั้งแต่วันที่"
                />
              </div>
              <span className="text-gray-400 text-sm">ถึง</span>
              <div className="w-[8.5rem]">
                <ThaiDatePicker
                  value={to}
                  min={from}
                  onChange={handleToChange}
                  className="h-10 px-2 rounded-xl border border-gray-200 bg-white text-sm w-full"
                  placeholder="ถึงวันที่"
                />
              </div>
            </div>
          )}

          {isBudgetReport&&<div className="flex gap-2 items-center"><label>ปี พ.ศ. <input aria-label="ปีรายงานงบประมาณ" type="number" className="border rounded px-2 py-2 w-28" value={budgetYear} onChange={e=>setBudgetYear(Number(e.target.value))}/></label>{active==='budget-plan-approval'&&<input aria-label="เลขแผนงบประมาณ" type="number" min="1" className="border rounded px-2 py-2 w-32" placeholder="เลขแผน" value={budgetPlanId} onChange={e=>setBudgetPlanId(e.target.value)}/>}</div>}
          {isBudgetReport&&<div className="flex flex-wrap gap-2"><select aria-label="สายงานรายงานงบประมาณ" className="border rounded-lg px-2 py-2" value={budgetFilters.branchPositionCode} onChange={e=>setBudgetFilters(f=>({...f,branchPositionCode:e.target.value}))}><option value="">รวมทุกสายงานที่มีสิทธิ์</option>{budgetBranches.map(b=><option key={b.PositionCode} value={b.PositionCode}>{b.PositionName}</option>)}</select><select aria-label="ช่องทางรายงานงบประมาณ" className="border rounded-lg px-2 py-2" value={budgetFilters.channel} onChange={e=>setBudgetFilters(f=>({...f,channel:e.target.value}))}><option value="">ทุกช่องทาง</option><option>ทั่วไป</option><option>โรงงานน้ำตาล</option></select>{(['region','category'] as const).map(k=><input key={k} aria-label={k==='region'?'ภาครายงานงบประมาณ':'หมวดรายงานงบประมาณ'} placeholder={k==='region'?'ภาค / หน่วยงาน':'หมวดโครงการ'} className="border rounded-lg px-2 py-2 w-40" value={budgetFilters[k]} onChange={e=>setBudgetFilters(f=>({...f,[k]:e.target.value}))}/>)}{active==='budget-project-register'&&<select aria-label="สถานะรายงานโครงการ" className="border rounded-lg px-2" value={budgetFilters.status} onChange={e=>setBudgetFilters(f=>({...f,status:e.target.value}))}>{['ALL','DRAFT','PENDING','REJECTED','APPROVED','CLOSED'].map(v=><option key={v}>{v}</option>)}</select>}</div>}
          {isFinanceReport&&<div className="flex gap-2 flex-wrap items-center">
            {active==='ar-receipt-history' ? (
              <>
                <div className="w-52">
                  <SearchableSelect
                    options={filterCustomers}
                    value={financeFilters.custCode || ''}
                    onChange={val => setFinanceFilters(p => ({ ...p, custCode: val }))}
                    placeholder="ลูกค้าทั้งหมด"
                    searchPlaceholder="ค้นหาลูกค้า..."
                    allowClear
                    className="h-10 text-xs"
                  />
                </div>
                <div className="w-48">
                  <SearchableSelect
                    options={filterSalespeople}
                    value={financeFilters.empCode || ''}
                    onChange={val => setFinanceFilters(p => ({ ...p, empCode: val }))}
                    placeholder="พนักงานขายทั้งหมด (Sale)"
                    searchPlaceholder="ค้นหาพนักงานขาย..."
                    allowClear
                    className="h-10 text-xs"
                  />
                </div>
                <input aria-label="เลขที่รับชำระตั้งแต่" placeholder="เลขที่รับชำระตั้งแต่" maxLength={100} className="w-36 h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" value={financeFilters.docFrom||''} onChange={e=>setFinanceFilters(p=>({...p,docFrom:e.target.value}))}/>
                <input aria-label="เลขที่รับชำระถึง" placeholder="เลขที่รับชำระถึง" maxLength={100} className="w-36 h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" value={financeFilters.docTo||''} onChange={e=>setFinanceFilters(p=>({...p,docTo:e.target.value}))}/>
                <select aria-label="ประเภทรับชำระ" className="h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" value={financeFilters.receiptType||'ALL'} onChange={e=>setFinanceFilters(p=>({...p,receiptType:e.target.value}))}><option value="ALL">รับชำระหนี้และขายสด</option><option value="DEBT">รับชำระหนี้</option><option value="CASH">รับจากขายสด</option></select>
              </>
            ) : (
              <>
                <div className="w-52">
                  <SearchableSelect
                    options={filterCustomers}
                    value={financeFilters.custCode || ''}
                    onChange={val => setFinanceFilters(p => ({ ...p, custCode: val }))}
                    placeholder="ลูกค้าทั้งหมด"
                    searchPlaceholder="ค้นหาลูกค้า..."
                    allowClear
                    className="h-10 text-xs"
                  />
                </div>
                {[['docFrom','เอกสารรับเช็คตั้งแต่'],['docTo','เอกสารรับเช็คถึง'],['bankCode','ธนาคาร'],['chequeNo','เลขที่เช็ค']].map(([key,label])=><input key={key} aria-label={label} placeholder={label} maxLength={100} className="w-36 h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" value={financeFilters[key]||''} onChange={e=>setFinanceFilters(p=>({...p,[key]:e.target.value}))}/>)}
                <select aria-label="สถานะเช็ค ณ วันสิ้นสุด" className="h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" value={financeFilters.status||'OPEN'} onChange={e=>setFinanceFilters(p=>({...p,status:e.target.value}))}>{[['OPEN','ยังไม่ผ่าน / ไม่ยกเลิก'],['ALL','ทุกสถานะ'],['H','เช็คในมือ'],['B','เช็คฝาก'],['S','ขายลดเช็ค'],['R','เช็คคืน'],['P','เช็คผ่าน'],['C','ยกเลิกเช็ค']].map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
              </>
            )}
          </div>}
          {isArAgingReport && (
            <div className="w-56">
              <SearchableSelect
                options={filterSalespeople}
                value={arSalesFilter}
                onChange={val => setArSalesFilter(val)}
                placeholder="พนักงานขายทั้งหมด (Sale)"
                searchPlaceholder="ค้นหาพนักงานขาย..."
                allowClear
                className="h-10 text-xs"
              />
            </div>
          )}
          {isUnbilled103Report && (
            <div className="flex gap-2 flex-wrap items-center">
              <div className="w-52">
                <SearchableSelect
                  options={filterCustomers}
                  value={unbilled103Filters.custCode}
                  onChange={val => setUnbilled103Filters(p => ({ ...p, custCode: val }))}
                  placeholder="ลูกค้าทั้งหมด"
                  searchPlaceholder="ค้นหาลูกค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <div className="w-48">
                <SearchableSelect
                  options={filterSalespeople}
                  value={unbilled103Filters.sales}
                  onChange={val => setUnbilled103Filters(p => ({ ...p, sales: val }))}
                  placeholder="พนักงานขายทั้งหมด (Sale)"
                  searchPlaceholder="ค้นหาพนักงานขาย..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
            </div>
          )}
          {isRemainDeliveryReport && (
            <div className="flex gap-2 flex-wrap items-center">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-gray-600">ณ วันที่</span>
                <div className="w-[8.5rem]">
                  <ThaiDatePicker
                    value={remainAsOfDate}
                    onChange={setRemainAsOfDate}
                    className="h-10 px-2 rounded-xl border border-gray-200 bg-white text-sm w-full"
                    placeholder="ณ วันที่"
                  />
                </div>
              </div>
              <div className="w-52">
                <SearchableSelect
                  options={filterCustomers}
                  value={remainFilters.custCode}
                  onChange={val => setRemainFilters(p => ({ ...p, custCode: val }))}
                  placeholder="ลูกค้าทั้งหมด"
                  searchPlaceholder="ค้นหาลูกค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <div className="w-48">
                <SearchableSelect
                  options={filterGoods}
                  value={remainFilters.goodCode}
                  onChange={val => setRemainFilters(p => ({ ...p, goodCode: val }))}
                  placeholder="สินค้าทั้งหมด"
                  searchPlaceholder="ค้นหาสินค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <div className="w-44">
                <SearchableSelect
                  options={filterSalespeople}
                  value={remainFilters.sales}
                  onChange={val => setRemainFilters(p => ({ ...p, sales: val }))}
                  placeholder="พนักงานขายทั้งหมด (Sale)"
                  searchPlaceholder="ค้นหาพนักงานขาย..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <input
                aria-label="เลขที่ D/O"
                placeholder="เลขที่ D/O"
                maxLength={100}
                value={remainFilters.docNo}
                onChange={e => setRemainFilters(p => ({ ...p, docNo: e.target.value }))}
                className="w-36 h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white"
              />
            </div>
          )}
          {isNetSalesReport ? (
            <div className="flex gap-2 flex-wrap items-center">
              <div className="w-52">
                <SearchableSelect
                  options={filterCustomers}
                  value={invoiceFilters.custCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, custCode: val }))}
                  placeholder="ลูกค้าทั้งหมด"
                  searchPlaceholder="ค้นหาลูกค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <div className="w-48">
                <SearchableSelect
                  options={filterSalespeople}
                  value={invoiceFilters.empCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, empCode: val }))}
                  placeholder="พนักงานขายทั้งหมด (Sale)"
                  searchPlaceholder="ค้นหาพนักงานขาย..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <MultiSelectGoodGroupDropdown
                options={filterGoodGroups}
                selectedIds={invoiceGoodGroupIds}
                onChange={setInvoiceGoodGroupIds}
              />
              <div className="w-48">
                <SearchableSelect
                  options={filterGoods}
                  value={invoiceFilters.goodCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, goodCode: val }))}
                  placeholder="สินค้าทั้งหมด"
                  searchPlaceholder="ค้นหาสินค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              {active === 'net-sales-detail' && (
                <div className="inline-flex h-10 p-0.5 rounded-xl border border-gray-200 bg-gray-100 text-xs" role="group" aria-label="รูปแบบการนับยอดขายสุทธิ">
                  <button
                    type="button"
                    onClick={() => setNetViewMode('document-date')}
                    className={`px-2.5 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      netViewMode === 'document-date'
                        ? 'bg-[#0C447C] text-white shadow-xs'
                        : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    ตามวันที่เอกสาร
                  </button>
                  <button
                    type="button"
                    onClick={() => setNetViewMode('matched-invoice')}
                    className={`px-2.5 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      netViewMode === 'matched-invoice'
                        ? 'bg-[#0C447C] text-white shadow-xs'
                        : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    จับคู่สุทธิตามบิลอ้างอิง
                  </button>
                </div>
              )}
              <label className="inline-flex items-center gap-1.5 h-10 px-3 rounded-xl border border-gray-200 bg-white text-xs text-gray-700 cursor-pointer select-none whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={includeAccountingAdjustments}
                  onChange={e => setIncludeAccountingAdjustments(e.target.checked)}
                  className="rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                />
                รวมคืนตั๋วปุ๋ย/เพิ่มหนี้บัญชี
              </label>
            </div>
          ) : isInvoiceReport && (
            <div className="flex gap-2 flex-wrap items-center">
              <div className="w-52">
                <SearchableSelect
                  options={filterCustomers}
                  value={invoiceFilters.custCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, custCode: val }))}
                  placeholder="ลูกค้าทั้งหมด"
                  searchPlaceholder="ค้นหาลูกค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <div className="w-48">
                <SearchableSelect
                  options={filterSalespeople}
                  value={invoiceFilters.empCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, empCode: val }))}
                  placeholder="พนักงานขายทั้งหมด (Sale)"
                  searchPlaceholder="ค้นหาพนักงานขาย..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              <MultiSelectGoodGroupDropdown
                options={filterGoodGroups}
                selectedIds={invoiceGoodGroupIds}
                onChange={setInvoiceGoodGroupIds}
              />
              <div className="w-48">
                <SearchableSelect
                  options={filterGoods}
                  value={invoiceFilters.goodCode || ''}
                  onChange={val => setInvoiceFilters(p => ({ ...p, goodCode: val }))}
                  placeholder="สินค้าทั้งหมด"
                  searchPlaceholder="ค้นหาสินค้า..."
                  allowClear
                  className="h-10 text-xs"
                />
              </div>
              {[['docFrom','เอกสารตั้งแต่'],['docTo','เอกสารถึง'],...(active==='daily-invoice'?[['plate','ทะเบียนรถ']]:[])].map(([key,label])=>
                <input key={key} aria-label={label} placeholder={label} maxLength={100} value={invoiceFilters[key]||''} onChange={e=>setInvoiceFilters(p=>({...p,[key]:e.target.value}))} className="w-36 h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white" />)}
              {active==='daily-invoice' && <select aria-label="ชุดเอกสาร Invoice" value={invoiceFilters.book||''} onChange={e=>setInvoiceFilters(p=>({...p,book:e.target.value}))} className="h-10 border border-gray-200 rounded-xl px-2.5 text-xs bg-white"><option value="">ทุกชุด J/N</option><option value="J">J</option><option value="N">N</option></select>}
            </div>
          )}
          <button
            onClick={() => load(active, reportParams())}
            disabled={loading}
            title="รีเฟรชข้อมูล"
            className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50 transition-colors cursor-pointer"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-600'} />
          </button>
        </div>
      </div>

      {templateError && (
        <div className="mx-6 mt-3 p-3 bg-amber-50 border border-amber-200 text-amber-900 text-xs rounded-xl flex items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2 font-medium">
            <AlertCircle size={16} className="text-amber-600 shrink-0" />
            <span>ไม่สามารถโหลดแม่แบบรายงานทางการ: <b>{templateError}</b> (ระบบระงับการพิมพ์ PDF ชั่วคราวเพื่อป้องกันการพิมพ์เอกสารผิดมาตรฐาน)</span>
          </div>
          <button
            onClick={() => load(active, reportParams())}
            className="px-3 py-1 bg-amber-200 hover:bg-amber-300 text-amber-950 rounded-lg font-semibold text-xs transition-colors shrink-0 cursor-pointer"
          >
            ลองโหลดใหม่
          </button>
        </div>
      )}

      <div className="flex-1 overflow-hidden flex flex-col md:flex-row">
        {/* Mobile Dropdown */}
        <div className="md:hidden p-3 bg-white border-b border-gray-200 shrink-0 space-y-2">
          <SearchableSelect
            value={active}
            onChange={(val) => { if (val) setActive(val); }}
            placeholder="เลือกรายงาน..."
            searchPlaceholder="ค้นหารายงาน..."
            options={types.map(t => ({
              value: t.key,
              label: t.title,
              badge: t.category ? (CATEGORY_MAP[t.category] || t.category) : undefined,
            }))}
          />
        </div>

        {/* Desktop Sidebar */}
        <div className="hidden md:flex flex-col w-72 border-r border-gray-200 bg-white/70 backdrop-blur shrink-0 overflow-hidden">
          {/* Search Box */}
          <div className="p-3 border-b border-gray-200 bg-white/40">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-gray-400" />
              <input
                type="text"
                placeholder="ค้นหารายงาน..."
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-gray-200 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
              />
            </div>
            {/* Category Filter Pills */}
            <div className="flex gap-1 overflow-x-auto custom-scrollbar mt-2 pt-1 pb-0.5">
              {Object.entries(CATEGORY_MAP).map(([catKey, catLabel]) => (
                <button
                  key={catKey}
                  onClick={() => setSelectedCategory(catKey)}
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap transition-colors ${
                    selectedCategory === catKey
                      ? 'bg-[#0C447C] text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {catLabel}
                </button>
              ))}
            </div>
          </div>

          {/* Report List */}
          <div className="flex-1 overflow-y-auto p-2 space-y-1 custom-scrollbar">
            {filteredTypes.length === 0 ? (
              <p className="text-xs text-center text-gray-400 py-6">ไม่พบรายงานที่ตรงกับคำค้นหา</p>
            ) : (
              filteredTypes.map(t => (
                <button
                  key={t.key}
                  onClick={() => {
                    if (t.key !== active) {
                      setData(null);
                      setError(null);
                      setShowPdfModal(false);
                    }
                    setActive(t.key);
                  }}
                  className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                    active === t.key
                      ? 'bg-[#0C447C] text-white shadow-sm'
                      : t.enabled === false
                      ? 'text-gray-400 bg-gray-50 hover:bg-gray-100/80 opacity-75'
                      : 'text-gray-700 hover:bg-gray-100/80'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <FileSpreadsheet size={15} className="shrink-0 opacity-80" />
                    <span className="truncate">{t.title}</span>
                  </div>
                  {isAdmin && t.enabled === false && (
                    <span className="text-[9px] bg-rose-100 text-rose-700 px-1.5 py-0.5 rounded font-bold shrink-0">
                      ปิด
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
          <div className="p-2 border-t border-gray-200 bg-white/30 text-[11px] text-gray-400 text-center">
            {filteredTypes.length} จากทั้งหมด {types.length} ฉบับ
          </div>
        </div>

        {/* Report Content Area */}
        <div className="flex-1 overflow-auto p-2 sm:p-6 custom-scrollbar">
          {active==='budget-plan-approval' && !budgetPlanId ? (
            <div role="status" className="py-20 text-center text-gray-700">
              <h3 className="font-bold">เลือกแผนงบประมาณที่ต้องการพิมพ์</h3>
              <p className="text-sm mt-2">ระบุเลขแผนจากหน้า Budget Plan ในช่องด้านบน เพื่อแสดงคำขออนุมัติของแผนนั้น</p>
            </div>
          ) : loading ? (
            <div className="py-24 flex flex-col items-center justify-center gap-3">
              <RefreshCw size={32} className="animate-spin text-[#0C447C]" />
              <p className="text-xs text-gray-500 font-medium">กำลังโหลดรายงาน...</p>
            </div>
          ) : error ? (
            <div className="py-20 flex flex-col items-center justify-center text-center max-w-md mx-auto">
              <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center text-red-600 mb-3">
                {error.includes('สิทธิ์') ? <ShieldAlert size={24} /> : <AlertCircle size={24} />}
              </div>
              <h3 className="text-base font-bold text-gray-800 mb-1">
                {error.includes('สิทธิ์') ? 'ไม่มีสิทธิ์เข้าถึงรายงานนี้' : 'เกิดข้อผิดพลาดในการโหลดข้อมูล'}
              </h3>
              <p className="text-xs text-gray-500 mb-4">{error}</p>
              <button
                onClick={() => load(active, reportParams())}
                className="px-4 py-2 bg-[#0C447C] text-white text-xs font-semibold rounded-lg hover:bg-blue-900 transition-colors flex items-center gap-1.5 cursor-pointer shadow-sm"
              >
                <RefreshCw size={13} /> ลองใหม่
              </button>
            </div>
          ) : !data || !dataMatchesActive ? (
            <div className="py-20 text-center text-sm text-gray-400">
              {active ? 'กำลังเตรียมข้อมูลรายงาน...' : 'เลือกรายงานที่ต้องการดูจากเมนูด้านซ้าย'}
            </div>
          ) : (
            <div className="bg-white rounded-none sm:rounded-2xl border border-gray-200 shadow-sm overflow-visible flex flex-col">
              {/* Report Header Card */}
              <div className="px-5 py-4 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-r from-gray-50 to-white sm:rounded-t-2xl">
                <div>
                  <h2 className="text-base font-bold text-gray-800">{data.title}</h2>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {resolvedSalespersonName && (
                    <span className="text-xs font-bold px-3 py-1 rounded-full bg-emerald-50 text-emerald-900 border border-emerald-200">
                      พนักงานขาย: {resolvedSalespersonName}
                    </span>
                  )}
                  {data.meta?.isTruncated && (
                    <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                      แสดงข้อมูลบางส่วน
                    </span>
                  )}
                  <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-blue-50 text-blue-800 border border-blue-100">
                    {headerCountBadgeText}
                  </span>
                </div>
              </div>
              <div className="px-5 pt-3 empty:hidden">
                <ReportContext data={data} hideSalesFilter={Boolean(resolvedSalespersonName) || isSelfOnlySales} filterLabels={filterLabels} />
              </div>

              {/* Truncation Warning Banner */}
              {data.meta?.isTruncated && (
                <div className="mx-5 my-3 p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-xl flex items-center justify-between gap-3 text-xs shadow-xs">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertCircle size={16} className="text-amber-600 shrink-0" />
                    <span>
                      <b>⚠️ ข้อมูลแสดงบางส่วน (Partial Display):</b> รายงานถูกจำกัดที่ {data.meta.voucherCount || safeRows.length} ใบสำคัญ (จากทั้งหมด {data.meta.totalMatchingVouchers || 'หลาย'} ใบสำคัญ){data.meta.page ? ` [หน้า ${data.meta.page}${data.meta.totalPages ? `/${data.meta.totalPages}` : ''}]` : ''} กรุณาระบุช่วงวันที่ให้แคบลง หรือใช้ตัวกรองเพื่อดูข้อมูลครบถ้วน
                    </span>
                  </div>
                  <span className="px-2.5 py-1 bg-amber-200 text-amber-950 font-bold rounded-lg text-[11px] shrink-0">
                    จำกัดสูงสุด {(data.meta.voucherLimit || 10000).toLocaleString('th-TH')} ใบ
                  </span>
                </div>
              )}

              {Boolean(data.meta?.missingDetailCount && data.meta.missingDetailCount > 0) && (
                <div className="mx-5 my-2 p-3 bg-red-50 border border-red-200 text-red-900 rounded-xl flex items-center justify-between gap-3 text-xs shadow-xs">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertCircle size={16} className="text-red-600 shrink-0" />
                    <span>
                      <b>⚠️ ข้อมูลรายละเอียดไม่สมบูรณ์:</b> พบ {data.meta?.missingDetailCount} เอกสารที่ไม่มีบรรทัด{isInvoiceReport?'สินค้า (SOInvDT)':'บัญชีแยกประเภท (GLDT)'} ในฐานข้อมูล
                    </span>
                  </div>
                  <span className="px-2.5 py-1 bg-red-100 text-red-800 font-bold rounded-lg text-[11px] shrink-0 font-mono">
                    {data.meta?.missingDetailVouchers?.map(v => v.JournalNo).filter(Boolean).slice(0, 3).join(', ')}
                    {(data.meta?.missingDetailVouchers?.length || 0) > 3 ? '...' : ''}
                  </span>
                </div>
              )}

              {/* Sheet Controls (Full History Single/Backtrack & Up to 5-Period Compare Picker) for Pricelist / Costlist */}
              {isSheetReport && (() => {
                const activeKind: 'pricelist' | 'costlist' = active === 'costlist_sheet' ? 'costlist' : 'pricelist';
                const currentPeriodObj = sheetPeriods.find(p => p.isCurrent) || sheetPeriods[sheetPeriods.length - 1] || null;
                const selectedSingleKey =
                  selectedPeriodState.kind === activeKind &&
                  selectedPeriodState.granularity === sheetGranularity &&
                  selectedPeriodState.keys[0]
                    ? selectedPeriodState.keys[0]
                    : (currentPeriodObj?.key || '');
                const selectedSingleIdx = sheetPeriods.findIndex(p => p.key === selectedSingleKey);
                const selectedSingleObj = selectedSingleIdx >= 0 ? sheetPeriods[selectedSingleIdx] : currentPeriodObj;
                const hasLatest5 = sheetPeriods.length > 0;
                const hasLatest3 = sheetPeriods.length > 0;
                const hasPast2To0 = sheetPeriods.some(p => p.offset >= -2 && p.offset <= 0);
                const hasAroundCur = sheetPeriods.some(p => p.offset >= -1 && p.offset <= 1);
                return (
                <div className="px-5 py-3 bg-slate-50 border-b border-gray-200 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="inline-flex rounded-xl bg-white border border-gray-200 p-0.5 shadow-xs">
                        <button
                          type="button"
                          onClick={() => setSheetMode('current')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            sheetMode === 'current'
                              ? 'bg-[#0C447C] text-white'
                              : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          ดูรอบเดียว / ย้อนหลัง
                        </button>
                        <button
                          type="button"
                          onClick={() => setSheetMode('compare')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            sheetMode === 'compare'
                              ? 'bg-[#0C447C] text-white'
                              : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          เปรียบเทียบ (สูงสุด 5 รอบ)
                        </button>
                      </div>

                      <div className="inline-flex rounded-xl bg-white border border-gray-200 p-0.5 shadow-xs">
                        <button
                          type="button"
                          onClick={() => setSheetGranularity('week')}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                            sheetGranularity === 'week'
                              ? 'bg-emerald-700 text-white'
                              : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          รายสัปดาห์ / รอบตาราง
                        </button>
                        <button
                          type="button"
                          onClick={() => setSheetGranularity('month')}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                            sheetGranularity === 'month'
                              ? 'bg-emerald-700 text-white'
                              : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          รายเดือน
                        </button>
                      </div>
                    </div>

                    {sheetMode === 'compare' && sheetPeriods.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="text-gray-500 font-medium">ชุดด่วน:</span>
                        <button
                          type="button"
                          disabled={!hasLatest5}
                          onClick={() => applyContiguousPreset(() => true, 5)}
                          className="px-2 py-1 rounded-lg bg-white border border-gray-200 hover:border-blue-400 text-gray-700 font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          ล่าสุด 5 รอบ
                        </button>
                        <button
                          type="button"
                          disabled={!hasLatest3}
                          onClick={() => applyContiguousPreset(() => true, 3)}
                          className="px-2 py-1 rounded-lg bg-white border border-gray-200 hover:border-blue-400 text-gray-700 font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          ล่าสุด 3 รอบ
                        </button>
                        {hasPast2To0 && (
                          <button
                            type="button"
                            onClick={() => applyContiguousPreset(p => p.offset >= -2 && p.offset <= 0)}
                            className="px-2 py-1 rounded-lg bg-white border border-gray-200 hover:border-blue-400 text-gray-700 font-semibold cursor-pointer"
                          >
                            ย้อนหลัง (-2..0)
                          </button>
                        )}
                        {hasAroundCur && (
                          <button
                            type="button"
                            onClick={() => applyContiguousPreset(p => p.offset >= -1 && p.offset <= 1)}
                            className="px-2 py-1 rounded-lg bg-white border border-gray-200 hover:border-blue-400 text-gray-700 font-semibold cursor-pointer"
                          >
                            รอบปัจจุบัน (-1..+1)
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Single-period easy historical selector */}
                  {sheetMode === 'current' && sheetPeriods.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <button
                        type="button"
                        disabled={selectedSingleIdx <= 0}
                        onClick={() => {
                          if (selectedSingleIdx > 0) handleSelectSinglePeriod(sheetPeriods[selectedSingleIdx - 1].key);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-gray-200 hover:border-[#0C447C] text-gray-700 font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <ChevronLeft size={14} /> ก่อนหน้า
                      </button>
                      <select
                        aria-label="เลือกรอบหรือเดือนย้อนหลัง"
                        value={selectedSingleKey}
                        onChange={e => handleSelectSinglePeriod(e.target.value)}
                        className="px-3 py-1.5 rounded-lg bg-white border border-gray-300 text-gray-800 font-semibold min-w-[220px] max-w-full focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                      >
                        {[...sheetPeriods].reverse().map(p => (
                          <option key={p.key} value={p.key}>
                            {p.label}
                            {p.isCurrent ? ' (ปัจจุบัน)' : ''}
                            {sheetGranularity === 'month' && (p.books?.length || 0) > 1
                              ? ` (${p.books!.length} ลิสต์)`
                              : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={selectedSingleIdx < 0 || selectedSingleIdx >= sheetPeriods.length - 1}
                        onClick={() => {
                          if (selectedSingleIdx >= 0 && selectedSingleIdx < sheetPeriods.length - 1) {
                            handleSelectSinglePeriod(sheetPeriods[selectedSingleIdx + 1].key);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-gray-200 hover:border-[#0C447C] text-gray-700 font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        ถัดไป <ChevronRight size={14} />
                      </button>
                      {currentPeriodObj && selectedSingleObj && !selectedSingleObj.isCurrent && (
                        <button
                          type="button"
                          onClick={() => handleSelectSinglePeriod(currentPeriodObj.key)}
                          className="px-2.5 py-1.5 rounded-lg bg-blue-50 border border-blue-200 hover:bg-blue-100 text-[#0C447C] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <RotateCcw size={13} /> กลับรอบปัจจุบัน
                        </button>
                      )}
                      <span className="text-[11px] text-gray-500">
                        ทั้งหมด {sheetPeriods.length.toLocaleString('th-TH')} {sheetGranularity === 'month' ? 'เดือน' : 'รอบ'}
                      </span>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-3 items-center text-xs">
                    <label className="flex items-center gap-1"><input type="checkbox" checked={sheetHideSuspended} onChange={e=>setSheetHideSuspended(e.target.checked)}/>ไม่แสดงสินค้างดขาย</label>
                    <label>เรียงตาม <select aria-label="เรียงตารางราคา" value={sheetSort} onChange={e=>setSheetSort(e.target.value)} className="border rounded p-1.5 bg-white"><option value="group-code">กลุ่มสินค้า → รหัสสินค้า</option><option value="group-id">กลุ่มสินค้า → ID สินค้า</option><option value="group-name">กลุ่มสินค้า → ชื่อสินค้า</option></select></label>
                    <select aria-label="ทิศทางเรียงตารางราคา" value={sheetDirection} onChange={e=>setSheetDirection(e.target.value)} className="border rounded p-1.5 bg-white"><option value="asc">น้อยไปมาก</option><option value="desc">มากไปน้อย</option></select>
                    <select aria-label="กลุ่มสินค้าในตารางราคา" value={sheetGroup} onChange={e=>setSheetGroup(e.target.value)} className="border rounded p-1.5 bg-white"><option value="">ทุกกลุ่มสินค้า</option>{data?.meta?.groups?.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select>
                    <input aria-label="ค้นหาสินค้าในตารางราคา" value={sheetSearch} onChange={e=>setSheetSearch(e.target.value)} placeholder="รหัส / ID / ชื่อสินค้า" className="border rounded p-1.5"/>
                  </div>
                  {sheetPeriodError && <p role="alert" className="text-red-700 text-xs">{sheetPeriodError}</p>}
                  {data?.meta?.comparisonNotice && <p role="status" className="text-amber-800 text-xs">{data.meta.comparisonNotice}</p>}
                  {sheetMode === 'compare' && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-semibold text-gray-600">
                        เลือกรอบต่อเนื่อง (สูงสุด 5 รอบ จากประวัติทั้งหมด {sheetPeriods.length.toLocaleString('th-TH')} {sheetGranularity === 'month' ? 'เดือน' : 'รอบ'}):
                      </div>
                      <div className="flex items-center gap-1.5 overflow-x-auto flex-nowrap pb-1.5 custom-scrollbar">
                        {sheetPeriods.length === 0 ? (
                          <span className="text-xs text-gray-400">ไม่มีรอบข้อมูลสำหรับเปรียบเทียบ</span>
                        ) : (
                          sheetPeriods.map(p => {
                            const isChecked =
                              selectedPeriodState.kind === activeKind &&
                              selectedPeriodState.granularity === sheetGranularity &&
                              selectedPeriodState.keys.includes(p.key);
                            return (
                              <button
                                key={p.key}
                                type="button"
                                onClick={() => handleTogglePeriod(p)}
                                className={`shrink-0 whitespace-nowrap px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer flex items-center gap-1.5 ${
                                  isChecked
                                    ? p.isCurrent
                                      ? 'bg-[#0C447C] text-white border-[#0C447C] shadow-xs'
                                      : 'bg-blue-50 text-blue-900 border-blue-400'
                                    : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-100'
                                }`}
                              >
                                <span className={`px-1 rounded text-[10px] font-mono ${
                                  isChecked ? 'bg-black/15' : 'bg-gray-100 text-gray-600'
                                }`}>
                                  {p.offsetLabel}
                                </span>
                                <span>{p.shortLabel || p.label}</span>
                                {sheetGranularity === 'month' && (p.books?.length || 0) > 1 && (
                                  <span className={`text-[10px] px-1 rounded ${isChecked ? 'bg-white/20' : 'bg-gray-100 text-gray-600'}`}>
                                    ({p.books!.length})
                                  </span>
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
                );
              })()}

              {isIncidentExecReport && (
                <IncidentExecutiveFiltersBar
                  filters={incidentExecFilters}
                  onChange={setIncidentExecFilters}
                  filterOptions={((data?.meta as Record<string, unknown> | undefined)?.executiveSummary as { filterOptions?: Record<string, unknown> } | undefined)?.filterOptions as never}
                />
              )}

              {isProductProfitReport && (
                <ProductProfitFiltersBar
                  from={from}
                  to={to}
                  onChangeFrom={setFrom}
                  onChangeTo={setTo}
                  filters={profitFilters}
                  onChangeFilters={setProfitFilters}
                  customers={filterCustomers}
                  goods={filterGoods}
                  salespeople={filterSalespeople}
                  canEditExpenses={canEditProfitExpenses}
                  expenseSummary={data.meta?.profitExpenseSummary}
                  onExpensesSaved={() => { void load(active, reportParams()); }}
                />
              )}

              {/* Sheet Layout Preview OR Unified Sales OR Profit Table OR Standard Data Table */}
              {dataMatchesActive && data.meta?.sheetLayout ? (
                <SheetReportPreview layout={data.meta.sheetLayout} />
              ) : dataMatchesActive && isUnifiedSalesReport ? (
                <UnifiedSalesReportView
                  data={data}
                  filters={unifiedSalesFilters}
                  onChangeFilters={setUnifiedSalesFilters}
                  onReload={() => { void load(active, reportParams()); }}
                />
              ) : dataMatchesActive && isIncidentExecReport ? (
                <IncidentExecutiveReportView data={data} template={activeTemplate} />
              ) : dataMatchesActive && isProductProfitReport ? (
                <ProductProfitTable data={data} />
              ) : (
                <div className="overflow-x-auto custom-scrollbar">
                  <table className="w-full text-sm min-w-full">
                    <thead className="bg-gray-50 text-xs font-semibold text-gray-600 border-b border-gray-200 whitespace-nowrap">
                      <tr>
                        {visibleColumns.map(c => {
                          const isNum = isColumnNumeric(c);
                          const isIdent = c.type === 'identifier';
                          return (
                            <th
                              key={c.key}
                              className={`px-4 py-3 ${isNum ? 'text-right' : 'text-left'} ${isIdent ? 'font-mono' : ''}`}
                            >
                              {c.label}
                            </th>
                          );
                        })}
                      </tr>
                    </thead>

                    <tbody className="divide-y divide-gray-100">
                      {safeRows.map((row, i) => {
                        const prevRow = safeRows[i - 1];
                        const isSameBookingContinuation =
                          isUnbilled103Report &&
                          Boolean(prevRow) &&
                          prevRow.DocuNo === row.DocuNo &&
                          prevRow.TripGroup === row.TripGroup;
                        const headerOnlyKeys = new Set(['DocuNo', 'AppvDocuNo', 'DocuDate', 'CustName', 'SalesName', 'TruckPlate', 'Status']);
                        const nowrapKeys = new Set(['DocuNo', 'AppvDocuNo', 'DocuDate', 'TruckPlate', 'Status']);
                        return (
                        <Fragment key={i}><ReportGroupHeading data={data} row={row} previous={prevRow} colSpan={visibleColumns.length}/><tr className="hover:bg-blue-50/30 transition-colors">
                          {visibleColumns.map(c => {
                            const isNum = isColumnNumeric(c);
                            const isIdent = c.type === 'identifier';
                            const isMultiDocCol = c.key === 'CreditDocNo' || c.key === 'DebitDocNo' || c.key === 'RefDocNo' || c.key === 'ChequeRefs';
                            const blankContinuation = isSameBookingContinuation && headerOnlyKeys.has(c.key);
                            const adjDocText = isNetSalesReport
                              ? c.key === 'CreditAmount' && Number(row.CreditAmount) > 0
                                ? String(row.CreditDocNo || '').trim()
                                : c.key === 'ReturnAmount' && Number(row.ReturnAmount) > 0
                                  ? String(row.ReturnDocNo || '').trim()
                                  : c.key === 'DebitAmount' && Number(row.DebitAmount) > 0
                                    ? String(row.DebitDocNo || '').trim()
                                    : ''
                              : '';
                            return (
                              <td
                                key={c.key}
                                className={`${isUnbilled103Report ? 'px-2.5 py-1.5' : 'px-4 py-2.5'} text-xs ${
                                  isNum ? 'text-right tabular-nums font-medium text-gray-800 whitespace-nowrap' : 'text-left text-gray-700'
                                } ${isIdent ? 'font-mono text-gray-900 font-semibold' : ''} ${
                                  isUnbilled103Report && nowrapKeys.has(c.key) ? 'whitespace-nowrap' : ''
                                }`}
                              >
                                <div className={isMultiDocCol ? 'whitespace-pre-line leading-snug' : undefined}>
                                  {blankContinuation ? '' : formatReportCell(row[c.key], c)}
                                </div>
                                {adjDocText && (
                                  <div className="text-[10px] text-slate-500 font-normal mt-0.5 leading-tight break-words whitespace-pre-line">
                                    {adjDocText}
                                  </div>
                                )}
                              </td>
                            );
                          })}
                        </tr></Fragment>
                        );
                      })}
                      {safeRows.length === 0 && (
                        <tr>
                          <td colSpan={Math.max(1, visibleColumns.length)} className="py-14 text-center text-gray-400 whitespace-nowrap">
                            ไม่มีข้อมูลในช่วงที่เลือก
                          </td>
                        </tr>
                      )}
                    </tbody>

                    {/* Summary / Total Footer */}
                    {hasTotals && safeRows.length > 0 && (
                      <tfoot className="bg-amber-50/70 border-t-2 border-amber-200 text-xs font-bold text-gray-800">
                        <tr>
                          {visibleColumns.map((c, colIdx) => {
                            const isNum = isColumnNumeric(c);
                            if (colIdx === 0) {
                              return (
                                <td key={c.key} className="px-4 py-3 text-left font-bold text-amber-900">
                                  รวมทั้งสิ้น (Total)
                                </td>
                              );
                            }
                            if (isNetSalesReport && c.key === 'AmountPerTon' && Number(totals.QtyTon) > 0) {
                              const avgNetPerTon = Number(totals.Amount) / Number(totals.QtyTon);
                              return (
                                <td key={c.key} className="px-4 py-3 text-right tabular-nums text-amber-950 whitespace-nowrap">
                                  {formatSheetMoney(avgNetPerTon)}
                                </td>
                              );
                            }
                            if (c.aggregation === 'sum') {
                              return (
                                <td key={c.key} className={`px-4 py-3 ${isNum ? 'text-right tabular-nums' : 'text-left'} text-amber-950`}>
                                  {formatReportTotal(totals[c.key], c)}
                                </td>
                              );
                            }
                            return <td key={c.key} className="px-4 py-3"></td>;
                          })}
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
