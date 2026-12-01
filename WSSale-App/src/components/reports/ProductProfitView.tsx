import { Fragment, useEffect, useMemo, useState } from 'react';
import { Calculator, SlidersHorizontal, ChevronDown, ChevronUp, X } from 'lucide-react';
import {
  fetchProductProfitOptions,
  type ProductProfitOptionsResponse,
  type ReportColumn,
  type ReportData,
} from '../../services/api';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { ProductProfitExpenseModal } from './ProductProfitExpenseModal';
import { formatReportCell } from '../../utils/reportFormatter';

export type ProductProfitFilterState = {
  reportOption: string;
  dateOption: string;
  custFrom: string;
  custTo: string;
  goodFrom: string;
  goodTo: string;
  inveFrom: string;
  inveTo: string;
  goodTypeFrom: string;
  goodTypeTo: string;
  goodCateFrom: string;
  goodCateTo: string;
  goodGroupFrom: string;
  goodGroupTo: string;
  goodBrandFrom: string;
  goodBrandTo: string;
  empFrom: string;
  empTo: string;
  tradeDiscount: 'exclude' | 'include';
  stockEffect: 'all' | 'yes' | 'no';
  refOriginalInv: 'all' | 'yes' | 'no';
};

export const DEFAULT_PROFIT_FILTERS: ProductProfitFilterState = {
  reportOption: 'good_group',
  dateOption: 'docu_date',
  custFrom: '',
  custTo: '',
  goodFrom: '',
  goodTo: '',
  inveFrom: '',
  inveTo: '',
  goodTypeFrom: '',
  goodTypeTo: '',
  goodCateFrom: '',
  goodCateTo: '',
  goodGroupFrom: '',
  goodGroupTo: '',
  goodBrandFrom: '',
  goodBrandTo: '',
  empFrom: '',
  empTo: '',
  tradeDiscount: 'exclude',
  stockEffect: 'all',
  refOriginalInv: 'all',
};

const FALLBACK_REPORT_OPTIONS = [
  { key: 'good_code', label: 'เรียงตามรหัสสินค้า' },
  { key: 'cust_code', label: 'เรียงตามรหัสลูกค้า' },
  { key: 'cust_group', label: 'เรียงตามรหัสลูกค้าและกลุ่มสินค้า' },
  { key: 'emp_code', label: 'เรียงตามพนักงานขาย' },
  { key: 'emp_cust', label: 'เรียงตามพนักงานขายและลูกค้า' },
  { key: 'good_group', label: 'เรียงตามกลุ่มสินค้า' },
  { key: 'good_cate', label: 'เรียงตามหมวดสินค้า' },
];

const FALLBACK_DATE_OPTIONS = [
  { key: 'docu_date', label: 'วันที่เอกสาร (DocuDate)' },
  { key: 'inv_date', label: 'วันที่ใบกำกับ (InvDate)' },
  { key: 'ship_date', label: 'วันที่ส่งสินค้า (ShipDate)' },
];

function accentBgClass(accent?: string, isSummary = false): string {
  if (accent === 'app-so' || accent === 'expense') {
    return isSummary ? 'bg-amber-200/80' : 'bg-yellow-100/80';
  }
  if (accent === 'net') {
    return isSummary ? 'bg-amber-300/70' : 'bg-yellow-200/70';
  }
  return '';
}

function fmtMoney(n: unknown): string {
  const num = Number(n ?? 0);
  return num.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function toSelectOptions(
  items?: Array<{ code?: string; name?: string; value?: string; label?: string }> | null
): SearchableSelectOption[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const out: SearchableSelectOption[] = [];
  for (const item of items) {
    const code = String(item.code ?? item.value ?? '').trim();
    if (!code || seen.has(code)) continue;
    const rawName = String(item.name ?? item.label ?? '').trim();
    if (!rawName && item.name === '') continue;
    seen.add(code);
    const label = rawName || code;
    out.push({
      value: code,
      label,
      sublabel: undefined,
      keywords: `${code} ${rawName}`,
    });
  }
  return out;
}

type RangeSelectRowProps = {
  label: string;
  fromVal: string;
  toVal: string;
  onChangeFrom: (v: string) => void;
  onChangeTo: (v: string) => void;
  options: SearchableSelectOption[];
  alignToDropdownRight?: boolean;
};

function RangeSelectRow({
  label,
  fromVal,
  toVal,
  onChangeFrom,
  onChangeTo,
  options,
  alignToDropdownRight = false,
}: RangeSelectRowProps) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <div className="w-32 shrink-0 text-gray-700 font-medium truncate" title={label}>{label}</div>
      <div className="flex-1 min-w-0">
        <SearchableSelect
          options={options}
          value={fromVal}
          onChange={v => onChangeFrom(v)}
          placeholder="ทั้งหมด"
          searchPlaceholder="ค้นหา..."
          allowClear
          ariaLabel={`${label} ตั้งแต่`}
          dropdownClassName="w-72"
        />
      </div>
      <span className="text-gray-400 shrink-0">ถึง</span>
      <div className="flex-1 min-w-0">
        <SearchableSelect
          options={options}
          value={toVal}
          onChange={v => onChangeTo(v)}
          placeholder="ทั้งหมด"
          searchPlaceholder="ค้นหา..."
          allowClear
          ariaLabel={`${label} ถึง`}
          dropdownClassName={alignToDropdownRight ? 'w-72 right-0 left-auto' : 'w-72'}
        />
      </div>
    </div>
  );
}

const RANGE_FILTER_KEYS: Array<keyof ProductProfitFilterState> = [
  'custFrom', 'custTo',
  'goodFrom', 'goodTo',
  'inveFrom', 'inveTo',
  'goodTypeFrom', 'goodTypeTo',
  'goodCateFrom', 'goodCateTo',
  'goodGroupFrom', 'goodGroupTo',
  'goodBrandFrom', 'goodBrandTo',
  'empFrom', 'empTo',
];

export function ProductProfitFiltersBar({
  from,
  to,
  onChangeFrom,
  onChangeTo,
  filters,
  onChangeFilters,
  customers,
  goods,
  salespeople,
  canEditExpenses,
  expenseSummary,
  onExpensesSaved,
}: {
  from: string;
  to: string;
  onChangeFrom: (v: string) => void;
  onChangeTo: (v: string) => void;
  filters: ProductProfitFilterState;
  onChangeFilters: (updater: (prev: ProductProfitFilterState) => ProductProfitFilterState) => void;
  customers: Array<{ value: string; label: string }>;
  goods: Array<{ value: string; label: string }>;
  salespeople: Array<{ value: string; label: string }>;
  canEditExpenses: boolean;
  expenseSummary?: NonNullable<ReportData['meta']>['profitExpenseSummary'];
  onExpensesSaved: () => void;
}) {
  const [opts, setOpts] = useState<ProductProfitOptionsResponse | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(true);
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchProductProfitOptions()
      .then(res => { if (alive) setOpts(res); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const reportSelectOptions = useMemo<SearchableSelectOption[]>(
    () => (opts?.reportOptions || FALLBACK_REPORT_OPTIONS).map(o => ({
      value: o.key,
      label: o.label.replace(/รหัส/g, '').trim(),
    })),
    [opts]
  );
  const dateSelectOptions = useMemo<SearchableSelectOption[]>(
    () => (opts?.dateOptions || FALLBACK_DATE_OPTIONS).map(o => ({
      value: o.key,
      label: o.label.replace(/\s*\([^)]*\)\s*$/, '').trim(),
    })),
    [opts]
  );
  const initialYear = Number((from || '').slice(0, 4)) || new Date().getFullYear();

  const custOptions = useMemo(
    () => toSelectOptions(customers.map(c => ({ code: c.value, name: c.label }))),
    [customers]
  );
  const goodOptions = useMemo(
    () => toSelectOptions(goods.map(g => ({ code: g.value, name: g.label }))),
    [goods]
  );
  const empOptions = useMemo(
    () => toSelectOptions(salespeople.map(s => ({ code: s.value, name: s.label }))),
    [salespeople]
  );
  const warehouseOptions = useMemo(() => toSelectOptions(opts?.warehouses), [opts?.warehouses]);
  const goodTypeOptions = useMemo(() => toSelectOptions(opts?.goodTypes), [opts?.goodTypes]);
  const goodCateOptions = useMemo(() => toSelectOptions(opts?.goodCategories), [opts?.goodCategories]);
  const goodGroupOptions = useMemo(() => toSelectOptions(opts?.goodGroups), [opts?.goodGroups]);
  const goodBrandOptions = useMemo(() => toSelectOptions(opts?.goodBrands), [opts?.goodBrands]);

  const hasRangeFilter = useMemo(
    () => RANGE_FILTER_KEYS.some(k => Boolean(String(filters[k] || '').trim())),
    [filters]
  );

  const clearRangeFilters = () => {
    onChangeFilters(prev => ({
      ...prev,
      custFrom: '',
      custTo: '',
      goodFrom: '',
      goodTo: '',
      inveFrom: '',
      inveTo: '',
      goodTypeFrom: '',
      goodTypeTo: '',
      goodCateFrom: '',
      goodCateTo: '',
      goodGroupFrom: '',
      goodGroupTo: '',
      goodBrandFrom: '',
      goodBrandTo: '',
      empFrom: '',
      empTo: '',
    }));
  };

  return (
    <div className="px-5 py-4 bg-slate-50/90 border-b border-gray-200 space-y-3">
      <ProductProfitExpenseModal
        isOpen={expenseModalOpen}
        initialYear={initialYear}
        onClose={() => setExpenseModalOpen(false)}
        onSaved={onExpensesSaved}
      />

      {/* Top row: Report Option, Date Option, Date Range, Buttons */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="text-xs font-semibold text-gray-700">
            <div>รูปแบบรายงาน</div>
            <SearchableSelect
              ariaLabel="Report Options"
              options={reportSelectOptions}
              value={filters.reportOption}
              onChange={val => { if (val) onChangeFilters(p => ({ ...p, reportOption: val })); }}
              placeholder="เลือกรูปแบบรายงาน"
              searchPlaceholder="ค้นหารูปแบบรายงาน..."
              allowClear={false}
              className="mt-1 min-w-[250px]"
            />
          </div>

          <div className="text-xs font-semibold text-gray-700">
            <div>อ้างอิงวันที่</div>
            <SearchableSelect
              ariaLabel="Date Options"
              options={dateSelectOptions}
              value={filters.dateOption}
              onChange={val => { if (val) onChangeFilters(p => ({ ...p, dateOption: val })); }}
              placeholder="เลือกตัวเลือกวันที่"
              searchPlaceholder="ค้นหาตัวเลือกวันที่..."
              allowClear={false}
              className="mt-1 min-w-[210px]"
            />
          </div>

          <div className="text-xs font-semibold text-gray-700">
            <div>จากวันที่ – ถึงวันที่</div>
            <div className="mt-1 flex items-center gap-1.5">
              <div className="w-32">
                <ThaiDatePicker
                  value={from}
                  max={to}
                  onChange={onChangeFrom}
                  className="h-8 px-2 rounded-lg border border-gray-300 bg-white text-xs w-full"
                />
              </div>
              <span className="text-gray-400">ถึง</span>
              <div className="w-32">
                <ThaiDatePicker
                  value={to}
                  min={from}
                  onChange={onChangeTo}
                  className="h-8 px-2 rounded-lg border border-gray-300 bg-white text-xs w-full"
                />
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canEditExpenses && (
            <button
              type="button"
              onClick={() => setExpenseModalOpen(true)}
              className="h-9 px-3 rounded-lg bg-amber-500 hover:bg-amber-600 text-amber-950 font-bold text-xs flex items-center gap-1.5 shadow-2xs cursor-pointer"
            >
              <Calculator size={14} /> ตั้งค่าค่าใช้จ่ายรายงวด (ขาย / บริหาร / อื่น)
            </button>
          )}
          {hasRangeFilter && (
            <button
              type="button"
              onClick={clearRangeFilters}
              className="h-9 px-3 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold text-xs flex items-center gap-1 cursor-pointer"
            >
              <X size={14} /> ล้างตัวกรอง
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowAdvanced(v => !v)}
            className="h-9 px-3 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <SlidersHorizontal size={14} /> ตัวกรองเพิ่มเติม
            {showAdvanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {/* Expense rate strip */}
      {expenseSummary && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50/90 border border-amber-200 text-xs text-amber-950">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {expenseSummary.expenseSyncMode && (
              <span
                className={`px-2 py-0.5 rounded-full font-bold text-[11px] ${
                  expenseSummary.expenseSyncMode === 'AUTO_GL'
                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                    : expenseSummary.expenseSyncMode === 'MIXED'
                      ? 'bg-blue-100 text-blue-800 border border-blue-300'
                      : 'bg-amber-200 text-amber-950 border border-amber-300'
                }`}
              >
                {expenseSummary.expenseSyncMode === 'AUTO_GL'
                  ? 'ซิงค์ WinSpeed GL อัตโนมัติ'
                  : expenseSummary.expenseSyncMode === 'MIXED'
                    ? 'ซิงค์ GL + กำหนดเอง'
                    : 'กำหนดเองใน App-So'}
              </span>
            )}
            <span>
              <b>ตันที่ผลิตทั้งหมด:</b> {fmtMoney(expenseSummary.totalProducedTons)} ตัน
            </span>
            <span>
              <b>ค่าใช้จ่ายขาย:</b> {fmtMoney(expenseSummary.totalSellingExpense)} บ. ({fmtMoney(expenseSummary.sellingPerTon)}/ตัน)
            </span>
            <span>
              <b>ค่าใช้จ่ายบริหาร:</b> {fmtMoney(expenseSummary.totalAdminExpense)} บ. ({fmtMoney(expenseSummary.adminPerTon)}/ตัน)
            </span>
            <span>
              <b>ค่าใช้จ่ายอื่น:</b> {fmtMoney(expenseSummary.totalOtherExpense)} บ. ({fmtMoney(expenseSummary.otherPerTon)}/ตัน)
            </span>
          </div>
        </div>
      )}

      {/* WinSpeed Image 1 Range Filters & Net Sales Radio Options */}
      {showAdvanced && (
        <div className="bg-white rounded-xl border border-gray-200 p-3.5 grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-8 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2.5">
            <RangeSelectRow
              label="จากลูกค้า"
              fromVal={filters.custFrom}
              toVal={filters.custTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, custFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, custTo: v }))}
              options={custOptions}
            />
            <RangeSelectRow
              label="จากสินค้า"
              fromVal={filters.goodFrom}
              toVal={filters.goodTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodTo: v }))}
              options={goodOptions}
              alignToDropdownRight
            />
            <RangeSelectRow
              label="จากคลังสินค้า"
              fromVal={filters.inveFrom}
              toVal={filters.inveTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, inveFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, inveTo: v }))}
              options={warehouseOptions}
            />
            <RangeSelectRow
              label="จากประเภทสินค้า"
              fromVal={filters.goodTypeFrom}
              toVal={filters.goodTypeTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodTypeFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodTypeTo: v }))}
              options={goodTypeOptions}
              alignToDropdownRight
            />
            <RangeSelectRow
              label="จากหมวดสินค้า"
              fromVal={filters.goodCateFrom}
              toVal={filters.goodCateTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodCateFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodCateTo: v }))}
              options={goodCateOptions}
            />
            <RangeSelectRow
              label="จากกลุ่มสินค้า"
              fromVal={filters.goodGroupFrom}
              toVal={filters.goodGroupTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodGroupFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodGroupTo: v }))}
              options={goodGroupOptions}
              alignToDropdownRight
            />
            <RangeSelectRow
              label="จากยี่ห้อสินค้า"
              fromVal={filters.goodBrandFrom}
              toVal={filters.goodBrandTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodBrandFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodBrandTo: v }))}
              options={goodBrandOptions}
            />
            <RangeSelectRow
              label="จากพนักงานขาย"
              fromVal={filters.empFrom}
              toVal={filters.empTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, empFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, empTo: v }))}
              options={empOptions}
              alignToDropdownRight
            />
          </div>

          <div className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-gray-200 pt-3 lg:pt-0 lg:pl-4 space-y-2.5 text-xs">
            <div className="font-bold text-gray-700">เงื่อนไขขายสุทธิ :</div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="w-28 text-gray-600 font-medium">หักส่วนลดการค้า</span>
              {[
                { val: 'include', label: 'หักส่วนลด' },
                { val: 'exclude', label: 'ไม่หักส่วนลด' },
              ].map(opt => (
                <label key={opt.val} className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="radio"
                    name="profitTradeDiscount"
                    checked={filters.tradeDiscount === opt.val}
                    onChange={() => onChangeFilters(p => ({ ...p, tradeDiscount: opt.val as 'exclude' | 'include' }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="w-28 text-gray-600 font-medium">ผลต่อสต็อค</span>
              {[
                { val: 'yes', label: 'มีผล' },
                { val: 'no', label: 'ไม่มีผล' },
                { val: 'all', label: 'ทั้งหมด' },
              ].map(opt => (
                <label key={opt.val} className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="radio"
                    name="profitStockEffect"
                    checked={filters.stockEffect === opt.val}
                    onChange={() => onChangeFilters(p => ({ ...p, stockEffect: opt.val as 'all' | 'yes' | 'no' }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="w-28 text-gray-600 font-medium">อ้างอิงใบกำกับเดิม</span>
              {[
                { val: 'yes', label: 'อ้างอิง' },
                { val: 'no', label: 'ไม่อ้างอิง' },
                { val: 'all', label: 'ทั้งหมด' },
              ].map(opt => (
                <label key={opt.val} className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="radio"
                    name="profitRefOrig"
                    checked={filters.refOriginalInv === opt.val}
                    onChange={() => onChangeFilters(p => ({ ...p, refOriginalInv: opt.val as 'all' | 'yes' | 'no' }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Two-tier grouped table view matching Image 2 + App-So extension columns. */
export function ProductProfitTable({ data }: { data: ReportData }) {
  const cols = useMemo(
    () => (data.columns || []).filter(c => c.key !== 'ItemCode'),
    [data.columns]
  );
  const meta = data.meta || {};
  const groups = meta.groups || [];
  const isFlat = meta.filters?.reportOption === 'good_code' || (groups.length <= 1 && groups[0]?.key === 'ALL');

  // Build top header spans
  const tier1Spans = useMemo(() => {
    const out: Array<{ key: string; label: string; colSpan: number; rowSpan: number; col?: ReportColumn }> = [];
    let i = 0;
    while (i < cols.length) {
      const gh = cols[i].groupHeader;
      if (!gh) {
        out.push({ key: cols[i].key, label: cols[i].label, colSpan: 1, rowSpan: 2, col: cols[i] });
        i += 1;
        continue;
      }
      let j = i;
      while (j + 1 < cols.length && cols[j + 1].groupHeader === gh) j += 1;
      out.push({ key: `grp_${i}_${gh}`, label: gh, colSpan: j - i + 1, rowSpan: 1, col: cols[i] });
      i = j + 1;
    }
    return out;
  }, [cols]);

  const rowsByGroup = useMemo(() => {
    const map = new Map<string, Record<string, unknown>[]>();
    for (const r of data.rows || []) {
      const gk = String(r._groupKey || 'ALL');
      if (!map.has(gk)) map.set(gk, []);
      map.get(gk)!.push(r);
    }
    return map;
  }, [data.rows]);

  const renderGroupList = groups.length > 0
    ? groups
    : [{ id: 'ALL', key: 'ALL', code: '', name: 'ทุกรายการสินค้า', title: '', itemCount: (data.rows || []).length, totals: meta.grandTotal?.totals || {} }];

  return (
    <div className="overflow-x-auto custom-scrollbar">
      <table className="w-full text-xs min-w-[1400px] border-collapse">
        <thead className="bg-gray-100 text-gray-800 border-b-2 border-gray-300 sticky top-0 z-10">
          <tr>
            {tier1Spans.map(s => (
              <th
                key={s.key}
                colSpan={s.colSpan}
                rowSpan={s.rowSpan}
                className={`px-2.5 py-2 border border-gray-300 font-bold text-center whitespace-nowrap ${accentBgClass(s.col?.accent, true)}`}
              >
                {s.label}
              </th>
            ))}
          </tr>
          <tr>
            {cols.filter(c => Boolean(c.groupHeader)).map(c => (
              <th
                key={c.key}
                className={`px-2.5 py-1.5 border border-gray-300 font-semibold text-right whitespace-nowrap ${accentBgClass(c.accent, true)}`}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>

        <tbody className="divide-y divide-gray-200">
          {(data.rows || []).length === 0 ? (
            <tr>
              <td colSpan={cols.length} className="py-14 text-center text-gray-400">
                ไม่มีข้อมูลในช่วงและเงื่อนไขที่เลือก
              </td>
            </tr>
          ) : (
            renderGroupList.map((grp, gIdx) => {
              const gKey = grp.key || grp.id || 'ALL';
              const grpRows = rowsByGroup.get(gKey) || [];
              const subTotals = grp.totals || {};

              return (
                <Fragment key={`${gKey}_${gIdx}`}>
                  {!isFlat && gKey !== 'ALL' && (
                    <tr className="bg-slate-100 font-bold text-slate-900">
                      <td colSpan={cols.length} className="px-3 py-2 border-x border-gray-200">
                        {grp.name}
                      </td>
                    </tr>
                  )}

                  {grpRows.map((row, rIdx) => (
                    <tr key={`${gKey}_r_${rIdx}`} className="hover:bg-blue-50/40 transition-colors">
                      {cols.map(c => {
                        const isNum = ['money', 'quantity', 'integer', 'percent'].includes(c.type || '');
                        return (
                          <td
                            key={c.key}
                            className={`px-2.5 py-1.5 border-x border-gray-100 ${
                              isNum ? 'text-right tabular-nums whitespace-nowrap' : 'text-left'
                            } ${accentBgClass(c.accent, false)}`}
                          >
                            {formatReportCell(row[c.key], c)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}

                  {!isFlat && grpRows.length > 0 && (
                    <tr className="bg-gray-100/90 border-t border-b-2 border-gray-300 font-bold text-gray-900">
                      {cols.map((c, idx) => {
                        if (idx === 0) {
                          return (
                            <td key={c.key} className="px-2.5 py-2 border-x border-gray-200 whitespace-nowrap">
                              รวม {grpRows.length} รายการ
                            </td>
                          );
                        }
                        if (idx === 1) {
                          return <td key={c.key} className="px-2.5 py-2 border-x border-gray-200" />;
                        }
                        return (
                          <td
                            key={c.key}
                            className={`px-2.5 py-2 border-x border-gray-200 text-right tabular-nums whitespace-nowrap ${accentBgClass(c.accent, true)}`}
                          >
                            {formatReportCell(subTotals[c.key] ?? 0, c)}
                          </td>
                        );
                      })}
                    </tr>
                  )}
                </Fragment>
              );
            })
          )}
        </tbody>

        {(data.rows || []).length > 0 && meta.grandTotal && (
          <tfoot className="bg-amber-100/80 border-t-2 border-amber-400 font-extrabold text-gray-950">
            <tr>
              {cols.map((c, idx) => {
                if (idx === 0) {
                  const summaryLabel = isFlat
                    ? `${meta.grandTotal!.itemCount} รายการ`
                    : `${meta.grandTotal!.groupCount} กลุ่ม · ${meta.grandTotal!.itemCount} รายการ`;
                  return (
                    <td key={c.key} className="px-2.5 py-2.5 border-x border-amber-200 whitespace-nowrap">
                      รวมทั้งสิ้น ({summaryLabel})
                    </td>
                  );
                }
                if (idx === 1) {
                  return <td key={c.key} className="px-2.5 py-2.5 border-x border-amber-200" />;
                }
                return (
                  <td
                    key={c.key}
                    className={`px-2.5 py-2.5 border-x border-amber-200 text-right tabular-nums whitespace-nowrap ${accentBgClass(c.accent, true)}`}
                  >
                    {formatReportCell(meta.grandTotal!.totals?.[c.key] ?? 0, c)}
                  </td>
                );
              })}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
