import { Fragment, useEffect, useMemo, useState } from 'react';
import { Calculator, SlidersHorizontal, ChevronDown, ChevronUp } from 'lucide-react';
import {
  fetchProductProfitOptions,
  type ProductProfitOptionsResponse,
  type ReportColumn,
  type ReportData,
} from '../../services/api';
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

type RangeInputRowProps = {
  label: string;
  fromVal: string;
  toVal: string;
  onChangeFrom: (v: string) => void;
  onChangeTo: (v: string) => void;
  listId?: string;
  options?: Array<{ code: string; name: string }>;
};

function RangeInputRow({ label, fromVal, toVal, onChangeFrom, onChangeTo, listId, options }: RangeInputRowProps) {
  return (
    <div className="grid grid-cols-12 gap-2 items-center text-xs">
      <div className="col-span-4 text-gray-700 font-medium truncate">{label}</div>
      <div className="col-span-3">
        <input
          type="text"
          list={listId}
          value={fromVal}
          onChange={e => onChangeFrom(e.target.value)}
          placeholder="ทั้งหมด"
          className="w-full h-8 px-2 border border-gray-300 rounded-lg bg-white text-xs"
        />
      </div>
      <div className="col-span-2 text-center text-gray-500">ถึง</div>
      <div className="col-span-3">
        <input
          type="text"
          list={listId}
          value={toVal}
          onChange={e => onChangeTo(e.target.value)}
          placeholder="ทั้งหมด"
          className="w-full h-8 px-2 border border-gray-300 rounded-lg bg-white text-xs"
        />
      </div>
      {listId && options && options.length > 0 && (
        <datalist id={listId}>
          {options.map(o => (
            <option key={o.code} value={o.code}>
              {o.code} — {o.name}
            </option>
          ))}
        </datalist>
      )}
    </div>
  );
}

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

  const reportOptions = opts?.reportOptions || FALLBACK_REPORT_OPTIONS;
  const dateOptions = opts?.dateOptions || FALLBACK_DATE_OPTIONS;
  const initialYear = Number((from || '').slice(0, 4)) || new Date().getFullYear();

  const custOptions = useMemo(
    () => customers.map(c => ({ code: c.value, name: c.label })),
    [customers]
  );
  const goodOptions = useMemo(
    () => goods.map(g => ({ code: g.value, name: g.label })),
    [goods]
  );
  const empOptions = useMemo(
    () => salespeople.map(s => ({ code: s.value, name: s.label })),
    [salespeople]
  );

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
          <label className="text-xs font-semibold text-gray-700">
            รูปแบบรายงาน (Report Options)
            <select
              aria-label="Report Options"
              value={filters.reportOption}
              onChange={e => onChangeFilters(p => ({ ...p, reportOption: e.target.value }))}
              className="mt-1 block h-9 px-2.5 rounded-lg border border-gray-300 bg-white text-xs font-medium min-w-[230px]"
            >
              {reportOptions.map(o => (
                <option key={o.key} value={o.key}>{o.label}</option>
              ))}
            </select>
          </label>

          <label className="text-xs font-semibold text-gray-700">
            อ้างอิงวันที่ (Date Options)
            <select
              aria-label="Date Options"
              value={filters.dateOption}
              onChange={e => onChangeFilters(p => ({ ...p, dateOption: e.target.value }))}
              className="mt-1 block h-9 px-2.5 rounded-lg border border-gray-300 bg-white text-xs font-medium"
            >
              {dateOptions.map(o => (
                <option key={o.key} value={o.key}>{o.label}</option>
              ))}
            </select>
          </label>

          <div className="text-xs font-semibold text-gray-700">
            <div>จากวันที่ – ถึงวันที่</div>
            <div className="mt-1 flex items-center gap-1.5">
              <div className="w-32">
                <ThaiDatePicker
                  value={from}
                  max={to}
                  onChange={onChangeFrom}
                  className="h-9 px-2 rounded-lg border border-gray-300 bg-white text-xs w-full"
                />
              </div>
              <span className="text-gray-400">ถึง</span>
              <div className="w-32">
                <ThaiDatePicker
                  value={to}
                  min={from}
                  onChange={onChangeTo}
                  className="h-9 px-2 rounded-lg border border-gray-300 bg-white text-xs w-full"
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
            <span>
              <b>ตันที่ผลิตทั้งหมด (DocuType 705/กำหนด):</b> {fmtMoney(expenseSummary.totalProducedTons)} ตัน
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
          <div className="lg:col-span-8 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2">
            <RangeInputRow
              label="จากรหัสลูกค้า"
              fromVal={filters.custFrom}
              toVal={filters.custTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, custFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, custTo: v }))}
              listId="profit-cust-list"
              options={custOptions}
            />
            <RangeInputRow
              label="จากรหัสสินค้า"
              fromVal={filters.goodFrom}
              toVal={filters.goodTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodTo: v }))}
              listId="profit-good-list"
              options={goodOptions}
            />
            <RangeInputRow
              label="จากรหัสคลังสินค้า"
              fromVal={filters.inveFrom}
              toVal={filters.inveTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, inveFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, inveTo: v }))}
              listId="profit-inve-list"
              options={opts?.warehouses}
            />
            <RangeInputRow
              label="จากรหัสประเภทสินค้า"
              fromVal={filters.goodTypeFrom}
              toVal={filters.goodTypeTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodTypeFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodTypeTo: v }))}
              listId="profit-type-list"
              options={opts?.goodTypes}
            />
            <RangeInputRow
              label="จากรหัสหมวดสินค้า"
              fromVal={filters.goodCateFrom}
              toVal={filters.goodCateTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodCateFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodCateTo: v }))}
              listId="profit-cate-list"
              options={opts?.goodCategories}
            />
            <RangeInputRow
              label="จากรหัสกลุ่มสินค้า"
              fromVal={filters.goodGroupFrom}
              toVal={filters.goodGroupTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodGroupFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodGroupTo: v }))}
              listId="profit-group-list"
              options={opts?.goodGroups}
            />
            <RangeInputRow
              label="จากรหัสยี่ห้อสินค้า"
              fromVal={filters.goodBrandFrom}
              toVal={filters.goodBrandTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, goodBrandFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, goodBrandTo: v }))}
              listId="profit-brand-list"
              options={opts?.goodBrands}
            />
            <RangeInputRow
              label="จากรหัสพนักงานขาย"
              fromVal={filters.empFrom}
              toVal={filters.empTo}
              onChangeFrom={v => onChangeFilters(p => ({ ...p, empFrom: v }))}
              onChangeTo={v => onChangeFilters(p => ({ ...p, empTo: v }))}
              listId="profit-emp-list"
              options={empOptions}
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
  const cols = data.columns || [];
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
                      <td className="px-3 py-2 border-x border-gray-200 font-mono">{grp.code || '—'}</td>
                      <td colSpan={cols.length - 1} className="px-3 py-2 border-x border-gray-200">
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
                            } ${c.key === 'ItemCode' ? 'font-mono text-gray-900 whitespace-nowrap' : ''} ${
                              accentBgClass(c.accent, false)
                            }`}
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
                        if (idx === 1 || idx === 2) {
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
                  return (
                    <td key={c.key} className="px-2.5 py-2.5 border-x border-amber-200 whitespace-nowrap">
                      รวมทั้งสิ้น
                    </td>
                  );
                }
                if (idx === 1) {
                  const summaryLabel = isFlat
                    ? `${meta.grandTotal!.itemCount} รายการ`
                    : `${meta.grandTotal!.groupCount} กลุ่ม · ${meta.grandTotal!.itemCount} รายการ`;
                  return (
                    <td key={c.key} className="px-2.5 py-2.5 border-x border-amber-200 whitespace-nowrap">
                      {summaryLabel}
                    </td>
                  );
                }
                if (idx === 2) {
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
