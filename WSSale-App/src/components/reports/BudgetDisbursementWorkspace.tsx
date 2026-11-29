import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  FileSpreadsheet,
  ListChecks,
  Pencil,
  Plus,
  Printer,
  Receipt,
  RefreshCw,
  Table2,
  Trash2,
} from 'lucide-react';
import { exportBudget, req } from '../../services/api';
import { appConfirm } from '../ui/AppAlert';
import {
  beYear,
  formatReportNumber,
  formatThaiMoney,
  normalizePromoBreakdown,
  sortPromoAllocations,
} from '../../utils/budgetPlan';
import {
  DISBURSEMENT_SCOPE_DEFS,
  PROMO_CATEGORY_DEFS,
  THAI_MONTHS_FULL,
  THAI_MONTHS_SHORT,
  buildAnnualSectionMatrix,
  buildBagItemMatrix,
  buildCustomerMatrix,
  buildPromoCategoryMatrix,
  computeDisbursementRollup,
  type BudgetDisbursement,
  type DisbursementScopeType,
} from '../../utils/budgetDisbursement';
import { BudgetDisbursementFormModal } from './BudgetDisbursementFormModal';
import { BudgetDisbursementPrintModal } from './BudgetDisbursementPrintModal';

type MatrixLens = 'customer' | 'annual' | 'promo_category' | 'bag_item';
type WorkspaceSubTab = 'matrix' | 'register' | 'summary';

interface BudgetDisbursementWorkspaceProps {
  plan: any;
  allocations: { Region: string; Amount: number }[];
  canEdit: boolean;
  database?: string;
  onChanged?: () => void;
}

export function BudgetDisbursementWorkspace({
  plan,
  allocations,
  canEdit,
  database,
  onChanged,
}: BudgetDisbursementWorkspaceProps) {
  const sortedAllocs = useMemo(() => sortPromoAllocations(allocations || []), [allocations]);
  const regions = useMemo(() => sortedAllocs.map(a => String(a.Region)).filter(Boolean), [sortedAllocs]);
  const pb = useMemo(() => normalizePromoBreakdown(plan?.document?.promoBreakdown, regions), [plan, regions]);

  const [disbursements, setDisbursements] = useState<BudgetDisbursement[]>([]);
  const [tableReady, setTableReady] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [subTab, setSubTab] = useState<WorkspaceSubTab>('matrix');
  const [lens, setLens] = useState<MatrixLens>('customer');
  const [selectedRegion, setSelectedRegion] = useState<string>(() => {
    const withEvents = regions.find(r => pb.salesEvents.some(e => e.region === r));
    return withEvents || regions[0] || '';
  });

  // Register filters
  const [monthFilter, setMonthFilter] = useState<string>('');
  const [scopeFilter, setScopeFilter] = useState<string>('');
  const [regionFilter, setRegionFilter] = useState<string>('');
  const [pvSearch, setPvSearch] = useState<string>('');

  // Modals
  const [formState, setFormState] = useState<{
    open: boolean;
    edit?: BudgetDisbursement | null;
    preset?: {
      scopeType?: DisbursementScopeType;
      region?: string;
      targetKey?: string;
      description?: string;
    } | null;
  }>({ open: false });
  const [showPrint, setShowPrint] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (regions.length === 0) return;
    if (lens === 'customer' && (!selectedRegion || selectedRegion === 'ALL' || !regions.includes(selectedRegion))) {
      const withEvents = regions.find(r => pb.salesEvents.some(e => e.region === r));
      setSelectedRegion(withEvents || regions[0]);
    }
  }, [lens, regions, selectedRegion, pb.salesEvents]);

  const loadDisbursements = useCallback(async () => {
    if (!plan?.PlanId) return;
    setLoading(true);
    setError('');
    try {
      const res = await req<{ data: BudgetDisbursement[]; tableReady: boolean }>(
        `/budget/plans/${plan.PlanId}/disbursements`,
      );
      setDisbursements(Array.isArray(res?.data) ? res.data : []);
      setTableReady(res?.tableReady !== false);
    } catch (e) {
      setError((e as Error).message || 'โหลดรายการตัดคุมงบไม่สำเร็จ');
      setDisbursements([]);
    } finally {
      setLoading(false);
    }
  }, [plan?.PlanId]);

  useEffect(() => {
    void loadDisbursements();
  }, [loadDisbursements]);

  const isPlanClosed = Boolean(plan?.DeletedAt) || plan?.Status === 'CLOSED';
  const editable = canEdit && !isPlanClosed;

  const rollup = useMemo(
    () => computeDisbursementRollup(plan, sortedAllocs, disbursements),
    [plan, sortedAllocs, disbursements],
  );

  const matrixModel = useMemo(() => {
    if (lens === 'annual') return buildAnnualSectionMatrix(plan, disbursements);
    if (lens === 'promo_category') {
      return buildPromoCategoryMatrix(plan, sortedAllocs, selectedRegion || 'ALL', disbursements);
    }
    if (lens === 'bag_item') {
      return buildBagItemMatrix(plan, sortedAllocs, selectedRegion || 'ALL', disbursements);
    }
    const targetRegion = selectedRegion && selectedRegion !== 'ALL' ? selectedRegion : regions[0] || '';
    return buildCustomerMatrix(plan, targetRegion, disbursements);
  }, [lens, plan, sortedAllocs, selectedRegion, regions, disbursements]);

  const filteredRegister = useMemo(() => {
    const q = pvSearch.trim().toLowerCase();
    return disbursements.filter(d => {
      if (monthFilter && String(d.disburseMonth) !== monthFilter) return false;
      if (scopeFilter && d.scopeType !== scopeFilter) return false;
      if (regionFilter && d.region !== regionFilter && !(d.items || []).some(it => it.region === regionFilter)) {
        return false;
      }
      if (q) {
        const hay = `${d.pvNumber} ${d.description} ${d.remark} ${(d.items || []).map(i => i.targetLabel).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [disbursements, monthFilter, scopeFilter, regionFilter, pvSearch]);

  const handleVoid = async (d: BudgetDisbursement) => {
    if (
      !(await appConfirm(
        `ต้องการยกเลิกรายการ "${d.description}"${d.pvNumber ? ` (${d.pvNumber})` : ''} ยอด ${formatThaiMoney(d.totalAmount)} บาท หรือไม่?`,
      ))
    ) {
      return;
    }
    setError('');
    setNotice('');
    try {
      await req(`/budget/plans/${plan.PlanId}/disbursements/${d.disbursementId}`, {
        method: 'DELETE',
        body: JSON.stringify({
          expectedDatabase: database,
          reason: `ยกเลิกรายการตัดคุมงบ ${d.pvNumber || d.description}`,
        }),
      });
      setNotice('ยกเลิกรายการตัดคุมงบเรียบร้อยแล้ว');
      await loadDisbursements();
      onChanged?.();
    } catch (e) {
      setError((e as Error).message || 'ไม่สามารถยกเลิกรายการได้');
    }
  };

  const handleExportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    setError('');
    try {
      const periodBe = beYear(Number(plan?.PeriodYear || new Date().getFullYear()));
      const qs = new URLSearchParams();
      qs.set('mode', lens);
      if (selectedRegion && lens !== 'annual') {
        qs.set('exportRegion', selectedRegion);
      }
      const queryStr = `?${qs.toString()}`;
      await exportBudget(
        `plans/${plan.PlanId}/disbursements/export${queryStr}`,
        `budget-disbursement-${periodBe}.xlsx`,
      );
    } catch (e) {
      setError((e as Error).message || 'ส่งออกไฟล์ Excel ไม่สำเร็จ');
    } finally {
      setExporting(false);
    }
  };

  const openNewWithLensPreset = () => {
    const scopeType: DisbursementScopeType =
      lens === 'annual'
        ? 'ANNUAL_SECTION'
        : lens === 'promo_category'
          ? 'PROMO_CATEGORY'
          : lens === 'bag_item'
            ? 'PROMO_BAG_ITEM'
            : 'PROMO_CUSTOMER';
    setFormState({
      open: true,
      edit: null,
      preset: {
        scopeType,
        region: selectedRegion === 'ALL' ? regions[0] : selectedRegion,
        description: lens === 'customer' ? 'จัดงานขาย' : lens === 'bag_item' ? 'จัดทำกระเป๋ากระสอบ' : '',
      },
    });
  };

  const overallPct =
    rollup.totalAnnualBudget > 0
      ? Math.round((rollup.totalAnnualSpent / rollup.totalAnnualBudget) * 1000) / 10
      : 0;

  return (
    <div className="space-y-4">
      {!tableReady && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle size={16} className="shrink-0 mt-0.5 text-amber-600" />
          <div>
            <strong>ยังไม่พบตารางตัดคุมงบในฐานข้อมูล (`wf.BudgetDisbursement`)</strong> — กรุณารัน{' '}
            <code className="bg-amber-100 px-1 rounded">backend\migrate-local.bat</code> (Migration 297) ก่อนบันทึกรายการจริง
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 font-medium">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 font-medium">
          {notice}
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
          <div className="text-[11px] font-semibold text-slate-500">งบประมาณประจำปีรวม (1–8)</div>
          <div className="text-xl font-black text-[#0C447C] tabular-nums mt-0.5">
            {formatThaiMoney(rollup.totalAnnualBudget)} บาท
          </div>
        </div>
        <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3.5">
          <div className="text-[11px] font-semibold text-slate-600">เบิกใช้ / ตัดคุมงบสะสมแล้ว</div>
          <div className="text-xl font-black text-blue-700 tabular-nums mt-0.5">
            {formatThaiMoney(rollup.totalAnnualSpent)} บาท
          </div>
        </div>
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3.5">
          <div className="text-[11px] font-semibold text-slate-600">สุทธิคงเหลือทั้งแผน</div>
          <div
            className={`text-xl font-black tabular-nums mt-0.5 ${
              rollup.totalAnnualRemaining < 0 ? 'text-red-600' : 'text-emerald-700'
            }`}
          >
            {formatThaiMoney(rollup.totalAnnualRemaining)} บาท
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-[11px] font-semibold text-slate-500">อัตราการใช้งบรวม · เอกสาร PV</div>
          <div className="flex items-baseline justify-between mt-0.5">
            <span className={`text-xl font-black tabular-nums ${overallPct > 100 ? 'text-red-600' : 'text-slate-800'}`}>
              {overallPct}%
            </span>
            <span className="text-xs font-semibold text-slate-500">{rollup.voucherCount} ใบเบิกจ่าย</span>
          </div>
          <div className="h-1.5 w-full bg-slate-100 rounded-full mt-1.5 overflow-hidden">
            <div
              className={`h-full ${overallPct > 100 ? 'bg-red-500' : overallPct > 85 ? 'bg-amber-500' : 'bg-[#0C447C]'}`}
              style={{ width: `${Math.min(100, overallPct)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Action & View Sub-Tabs Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
        <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-bold">
          <button
            type="button"
            onClick={() => setSubTab('matrix')}
            className={`px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 ${
              subTab === 'matrix' ? 'bg-[#0C447C] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Table2 size={14} /> ตารางรายงานตัดคุมงบ
          </button>
          <button
            type="button"
            onClick={() => setSubTab('register')}
            className={`px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 ${
              subTab === 'register' ? 'bg-[#0C447C] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ListChecks size={14} /> ทะเบียน PV ({disbursements.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('summary')}
            className={`px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 ${
              subTab === 'summary' ? 'bg-[#0C447C] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BarChart3 size={14} /> ภาพรวมคงเหลือ 1–8 / รายภาค
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {editable && (
            <button
              type="button"
              disabled={!tableReady}
              onClick={openNewWithLensPreset}
              className="px-3.5 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold inline-flex items-center gap-1.5 hover:opacity-95 disabled:opacity-50"
            >
              <span className="inline-flex">
                <Plus size={14} />
              </span>
              <span>บันทึกตัดงบ / PV</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPrint(true)}
            className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-slate-100"
          >
            <Printer size={14} /> พิมพ์รายงาน (A4 แนวนอน)
          </button>
          <button
            type="button"
            disabled={exporting}
            onClick={handleExportExcel}
            className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-emerald-100 disabled:opacity-60"
          >
            <FileSpreadsheet size={14} /> {exporting ? 'กำลังส่งออก...' : 'Export Excel (.xlsx)'}
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadDisbursements()}
            className="p-1.5 rounded-lg border border-slate-300 bg-white text-slate-600 hover:bg-slate-100"
            title="โหลดข้อมูลใหม่"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* SubTab 1: Report Matrix View (Matches Paper Form) */}
      {subTab === 'matrix' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold text-slate-700">มุมมองรายงาน:</span>
              {(
                [
                  ['customer', 'รายชื่อลูกค้าจัดงานขาย (1.3)'],
                  ['promo_category', 'งบแตกยอด 1.1–3 (แยกภาค)'],
                  ['bag_item', 'รายสูตรกระเป๋ากระสอบ (1.1)'],
                  ['annual', 'งบตามแผนรายปี (หมวด 1–8)'],
                ] as [MatrixLens, string][]
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setLens(k)}
                  className={`px-3 py-1 rounded-lg border font-semibold ${
                    lens === k
                      ? 'bg-blue-50 border-[#0C447C] text-[#0C447C]'
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {lens !== 'annual' && (
              <div className="flex items-center gap-2">
                <label className="font-bold text-slate-700">ภาค / หน่วยงาน:</label>
                <select
                  value={selectedRegion}
                  onChange={e => setSelectedRegion(e.target.value)}
                  className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-semibold text-[#0C447C] bg-white"
                >
                  {lens !== 'customer' && <option value="ALL">ทุกภาค / หน่วยงาน</option>}
                  {regions.map(r => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-300 rounded-xl overflow-hidden shadow-xs">
            <div className="px-4 py-2.5 bg-slate-50 border-b flex items-center justify-between gap-2">
              <div className="font-bold text-sm text-slate-800">{matrixModel.title}</div>
              {editable ? (
                <button
                  type="button"
                  disabled={!tableReady}
                  onClick={openNewWithLensPreset}
                  title="คลิกเพื่อเปิดฟอร์มบันทึกตัดคุมงบ / ตัดใช้ (PV)"
                  className="text-xs font-bold text-[#0C447C] bg-blue-50 border border-blue-300 hover:bg-[#0C447C] hover:text-white hover:border-[#0C447C] px-3 py-1 rounded-full shrink-0 inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Receipt size={13} />
                  <span>{matrixModel.badgeText}</span>
                </button>
              ) : (
                <span className="text-xs font-semibold text-slate-500 shrink-0">
                  {matrixModel.badgeText}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[780px]">
                <thead>
                  <tr className="bg-slate-100 text-slate-800">
                    <th rowSpan={2} className="border border-slate-300 p-2 text-center w-48">
                      รายการ
                    </th>
                    <th
                      colSpan={1 + matrixModel.columns.length}
                      className="border border-slate-300 p-2 text-center bg-amber-100/80 text-slate-900 font-bold"
                    >
                      {matrixModel.groupHeader}
                    </th>
                    <th rowSpan={2} className="border border-slate-300 p-2 text-center w-36">
                      หมายเหตุ
                    </th>
                  </tr>
                  <tr className="bg-slate-50 text-slate-700">
                    <th className="border border-slate-300 p-1.5 text-right min-w-[96px]">รวม</th>
                    {matrixModel.columns.map(col => (
                      <th
                        key={col.key}
                        className={`border border-slate-300 p-1.5 text-center min-w-[96px] ${
                          col.isOther ? 'bg-amber-100/70' : ''
                        }`}
                      >
                        <div className="leading-tight">{col.label}</div>
                        {col.subLabel && (
                          <div className="text-[10px] font-normal text-slate-500 mt-0.5">{col.subLabel}</div>
                        )}
                      </th>
                    ))}
                  </tr>
                  <tr className="bg-orange-50/70 font-bold text-slate-900">
                    <td className="border border-slate-300 p-2 bg-amber-100/80">{matrixModel.budgetRowLabel}</td>
                    <td className="border border-slate-300 p-2 text-right tabular-nums text-[#0C447C]">
                      {formatThaiMoney(matrixModel.totalBudget)}
                    </td>
                    {matrixModel.columns.map(col => (
                      <td key={col.key} className="border border-slate-300 p-2 text-right tabular-nums">
                        {col.hasColumnBudget ? formatThaiMoney(col.budget) : '-'}
                      </td>
                    ))}
                    <td className="border border-slate-300 p-2 text-center text-slate-400">งบตั้งต้น</td>
                  </tr>
                </thead>
                <tbody>
                  {matrixModel.months.length === 0 ? (
                    <tr>
                      <td
                        colSpan={3 + matrixModel.columns.length}
                        className="border border-slate-300 p-8 text-center text-slate-500"
                      >
                        <div>
                          ยังไม่มีรายการตัดคุมงบในมุมมองนี้ · กดปุ่ม &quot;+ บันทึกตัดงบ / PV&quot; เพื่อบันทึกใบเบิกจ่ายรายเดือน
                        </div>
                        {editable && (
                          <div className="mt-3">
                            <button
                              type="button"
                              disabled={!tableReady}
                              onClick={openNewWithLensPreset}
                              className="px-3.5 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold inline-flex items-center gap-1.5 hover:opacity-95 disabled:opacity-50"
                            >
                              <Receipt size={13} />
                              <span>บันทึกตัดคุมงบ / ตัดใช้</span>
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ) : (
                    matrixModel.months.map(m => (
                      <Fragment key={`m-grp-${m.month}`}>
                        <tr className="bg-slate-50/90 font-semibold text-slate-700">
                          <td className="border border-slate-300 p-1.5 pl-2">{m.monthLabel}</td>
                          <td className="border border-slate-300 p-1.5 text-right text-slate-400">-</td>
                          {matrixModel.columns.map(c => (
                            <td key={c.key} className="border border-slate-300 p-1.5 text-right text-slate-400">
                              -
                            </td>
                          ))}
                          <td className="border border-slate-300 p-1.5"></td>
                        </tr>
                        {m.rows.map(r => {
                          const srcDisbursement = disbursements.find(d => d.disbursementId === r.disbursementId);
                          return (
                            <tr
                              key={`tx-${r.disbursementId}`}
                              className="hover:bg-blue-50/40 group transition-colors"
                            >
                              <td className="border border-slate-300 p-1.5 pl-3 text-slate-800">
                                <div className="flex items-center justify-between gap-1">
                                  <span>{r.description}</span>
                                  {editable && srcDisbursement && (
                                    <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 shrink-0 transition-opacity">
                                      <button
                                        type="button"
                                        onClick={() => setFormState({ open: true, edit: srcDisbursement })}
                                        className="p-0.5 text-blue-600 hover:text-blue-800"
                                        title="แก้ไข"
                                      >
                                        <Pencil size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleVoid(srcDisbursement)}
                                        className="p-0.5 text-red-500 hover:text-red-700"
                                        title="ยกเลิก"
                                      >
                                        <Trash2 size={11} />
                                      </button>
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="border border-slate-300 p-1.5 text-right tabular-nums font-medium text-slate-700">
                                {r.totalAmount > 0 ? formatThaiMoney(r.totalAmount) : '-'}
                              </td>
                              {matrixModel.columns.map(c => {
                                const val = r.amountsByCol[c.key] || 0;
                                const qty = r.qtyByCol?.[c.key] || 0;
                                return (
                                  <td key={c.key} className="border border-slate-300 p-1.5 text-right tabular-nums">
                                    {val > 0 ? (
                                      <div>
                                        <span>{formatThaiMoney(val)}</span>
                                        {qty > 0 && (
                                          <div className="text-[10px] text-slate-500">
                                            ({formatReportNumber(qty)} ใบ)
                                          </div>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-slate-300">-</span>
                                    )}
                                  </td>
                                );
                              })}
                              <td className="border border-slate-300 p-1.5 text-center font-mono text-[11px] text-slate-700">
                                {r.remark || <span className="text-slate-300">—</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </Fragment>
                    ))
                  )}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-100 font-bold text-slate-900">
                    <td className="border border-slate-300 p-2 text-center">รวมค่าใช้จ่าย</td>
                    <td className="border border-slate-300 p-2 text-right tabular-nums underline">
                      {formatThaiMoney(matrixModel.totalSpent)}
                    </td>
                    {matrixModel.columns.map(c => (
                      <td key={c.key} className="border border-slate-300 p-2 text-right tabular-nums underline">
                        {formatThaiMoney(matrixModel.spentByCol[c.key] || 0)}
                      </td>
                    ))}
                    <td className="border border-slate-300 p-2"></td>
                  </tr>
                  <tr className="bg-blue-50/70 font-black text-slate-900">
                    <td className="border border-slate-300 p-2 text-center">สุทธิคงเหลืองบประมาณ</td>
                    <td
                      className={`border border-slate-300 p-2 text-right tabular-nums underline decoration-double ${
                        matrixModel.totalRemaining < 0 ? 'text-red-600' : 'text-emerald-700'
                      }`}
                    >
                      {formatThaiMoney(matrixModel.totalRemaining)}
                    </td>
                    {matrixModel.columns.map(c => {
                      const rem = matrixModel.remainingByCol[c.key];
                      if (rem == null) {
                        return (
                          <td key={c.key} className="border border-slate-300 p-2 text-right text-slate-400">
                            -
                          </td>
                        );
                      }
                      return (
                        <td
                          key={c.key}
                          className={`border border-slate-300 p-2 text-right tabular-nums underline decoration-double ${
                            rem < 0 ? 'text-red-600' : 'text-emerald-700'
                          }`}
                        >
                          {formatThaiMoney(rem)}
                        </td>
                      );
                    })}
                    <td className="border border-slate-300 p-2"></td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="px-4 py-2 bg-slate-50 border-t text-xs font-semibold text-slate-600">
              {matrixModel.footnote}
            </div>
          </div>
        </div>
      )}

      {/* SubTab 2: PV Register */}
      {subTab === 'register' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 bg-white border border-slate-200 rounded-xl p-3 text-xs">
            <select
              value={monthFilter}
              onChange={e => setMonthFilter(e.target.value)}
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 bg-white"
            >
              <option value="">ทุกเดือน</option>
              {THAI_MONTHS_FULL.map((m, idx) => (
                <option key={idx + 1} value={String(idx + 1)}>
                  {idx + 1}. {m}
                </option>
              ))}
            </select>
            <select
              value={scopeFilter}
              onChange={e => setScopeFilter(e.target.value)}
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 bg-white"
            >
              <option value="">ทุกประเภทงบ</option>
              {DISBURSEMENT_SCOPE_DEFS.map(s => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
            <select
              value={regionFilter}
              onChange={e => setRegionFilter(e.target.value)}
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 bg-white"
            >
              <option value="">ทุกภาค / หน่วยงาน</option>
              {regions.map(r => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={pvSearch}
              onChange={e => setPvSearch(e.target.value)}
              placeholder="ค้นหาเลข PV / ชื่อรายการ / ลูกค้า..."
              className="flex-1 min-w-[200px] rounded-lg border border-slate-300 px-3 py-1.5"
            />
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b">
                <tr>
                  <th className="p-2.5 text-center w-16">เดือน</th>
                  <th className="p-2.5 text-left w-24">วันที่</th>
                  <th className="p-2.5 text-left w-32">เลข PV</th>
                  <th className="p-2.5 text-left w-44">ประเภทการตัด</th>
                  <th className="p-2.5 text-left w-28">ภาค/หน่วยงาน</th>
                  <th className="p-2.5 text-left">รายการ &amp; เป้าหมายย่อย</th>
                  <th className="p-2.5 text-right w-32">ยอดรวม (บาท)</th>
                  {editable && <th className="p-2.5 text-center w-24">จัดการ</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRegister.length === 0 ? (
                  <tr>
                    <td colSpan={editable ? 8 : 7} className="p-8 text-center text-slate-400">
                      ไม่พบรายการตัดคุมงบที่ตรงเงื่อนไข
                    </td>
                  </tr>
                ) : (
                  filteredRegister.map(d => (
                    <tr key={d.disbursementId} className="hover:bg-slate-50 align-top">
                      <td className="p-2.5 text-center font-bold text-[#0C447C]">
                        {THAI_MONTHS_SHORT[d.disburseMonth - 1] || d.disburseMonth}
                      </td>
                      <td className="p-2.5 text-slate-600 tabular-nums">{d.disburseDate || '—'}</td>
                      <td className="p-2.5 font-mono font-semibold text-slate-800">{d.pvNumber || '—'}</td>
                      <td className="p-2.5 text-slate-600">
                        {DISBURSEMENT_SCOPE_DEFS.find(s => s.key === d.scopeType)?.label || d.scopeType}
                      </td>
                      <td className="p-2.5 text-slate-700">{d.region || 'ส่วนกลาง / ทั้งแผน'}</td>
                      <td className="p-2.5">
                        <div className="font-bold text-slate-800">{d.description}</div>
                        <div className="flex flex-wrap gap-1 mt-1">
                          {d.items.map(it => (
                            <span
                              key={it.itemId || `${it.targetKey}-${it.targetLabel}`}
                              className="inline-flex items-center gap-1 rounded bg-slate-100 border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-700"
                            >
                              <span>{it.targetLabel}</span>
                              {it.quantity != null && it.quantity > 0 && (
                                <span className="text-slate-500">({formatReportNumber(it.quantity)} ใบ)</span>
                              )}
                              <strong className="text-[#0C447C] tabular-nums">
                                {formatThaiMoney(it.amount)}
                              </strong>
                            </span>
                          ))}
                        </div>
                        {d.remark && <div className="text-[11px] text-slate-500 mt-1">หมายเหตุ: {d.remark}</div>}
                      </td>
                      <td className="p-2.5 text-right font-black text-[#0C447C] tabular-nums">
                        {formatThaiMoney(d.totalAmount)}
                      </td>
                      {editable && (
                        <td className="p-2.5 text-center">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setFormState({ open: true, edit: d })}
                              className="p-1.5 rounded border border-slate-200 text-blue-700 hover:bg-blue-50"
                              title="แก้ไข"
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleVoid(d)}
                              className="p-1.5 rounded border border-slate-200 text-red-600 hover:bg-red-50"
                              title="ยกเลิกรายการ"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SubTab 3: Overall Remaining Summary (Sections 1-8 & Region Categories 1.1-3) */}
      {subTab === 'summary' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b font-bold text-xs text-[#0C447C] flex items-center gap-1.5">
              <Receipt size={15} /> สรุปคงเหลืองบประมาณรายปี หมวด 1–8
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-slate-50 text-slate-600 border-b">
                  <tr>
                    <th className="p-2.5 text-center w-12">ข้อ</th>
                    <th className="p-2.5 text-left">หมวดงบประมาณ</th>
                    <th className="p-2.5 text-right w-32">งบตั้งไว้ (บาท)</th>
                    <th className="p-2.5 text-right w-32">ตัดใช้แล้ว (บาท)</th>
                    <th className="p-2.5 text-right w-32">คงเหลือ (บาท)</th>
                    <th className="p-2.5 text-center w-36">% การใช้</th>
                    {editable && <th className="p-2.5 text-center w-24">ดำเนินการ</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {Object.values(rollup.bySection)
                    .sort((a, b) => a.sectionNo - b.sectionNo)
                    .map(s => (
                      <tr key={s.key} className="hover:bg-slate-50">
                        <td className="p-2.5 text-center font-bold text-slate-600">{s.sectionNo}</td>
                        <td className="p-2.5 font-medium text-slate-800">{s.title}</td>
                        <td className="p-2.5 text-right tabular-nums">{formatThaiMoney(s.budget)}</td>
                        <td className="p-2.5 text-right tabular-nums font-bold text-blue-700">
                          {formatThaiMoney(s.spent)}
                        </td>
                        <td
                          className={`p-2.5 text-right tabular-nums font-bold ${
                            s.remaining < 0 ? 'text-red-600' : 'text-emerald-700'
                          }`}
                        >
                          {formatThaiMoney(s.remaining)}
                        </td>
                        <td className="p-2.5">
                          <div className="flex items-center gap-2">
                            <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                              <div
                                className={`h-full ${
                                  s.pct > 100 ? 'bg-red-500' : s.pct > 85 ? 'bg-amber-500' : 'bg-[#0C447C]'
                                }`}
                                style={{ width: `${Math.min(100, s.pct)}%` }}
                              />
                            </div>
                            <span className="w-11 text-right tabular-nums font-semibold">{s.pct}%</span>
                          </div>
                        </td>
                        {editable && (
                          <td className="p-2.5 text-center">
                            <button
                              type="button"
                              disabled={!tableReady}
                                onClick={() =>
                                  setFormState({
                                    open: true,
                                    edit: null,
                                    preset: {
                                      scopeType: s.key === 'promo_gifts' ? 'PROMO_CATEGORY' : 'ANNUAL_SECTION',
                                      targetKey: s.key,
                                      region: regions[0],
                                      description: s.key === 'promo_gifts' ? '' : s.title,
                                    },
                                  })
                                }
                              className="px-2 py-1 rounded border border-blue-200 bg-blue-50 text-[#0C447C] font-semibold hover:bg-blue-100 disabled:opacity-40"
                            >
                              + ตัดงบ
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b font-bold text-xs text-[#0C447C]">
              สรุปคงเหลืองบส่งเสริมการขาย (หมวด 1) แยกภาค / หน่วยงาน (1.1–3)
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-slate-50 text-slate-600 border-b">
                  <tr>
                    <th className="p-2.5 text-left">ภาค / หน่วยงาน</th>
                    <th className="p-2.5 text-right">วงเงินปี (บาท)</th>
                    <th className="p-2.5 text-right">ใช้จ่ายรวม (บาท)</th>
                    <th className="p-2.5 text-right">คงเหลือเทียบวงเงิน (บาท)</th>
                    {PROMO_CATEGORY_DEFS.map(def => (
                      <th key={def.key} className="p-2.5 text-right">
                        {def.shortTitle} (ใช้/ตั้ง)
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {regions.map(r => {
                    const regStat = rollup.byRegion[r] || { budget: 0, spent: 0, remaining: 0 };
                    return (
                      <tr key={r} className="hover:bg-slate-50">
                        <td className="p-2.5 font-bold text-slate-800">{r}</td>
                        <td className="p-2.5 text-right tabular-nums">{formatThaiMoney(regStat.budget)}</td>
                        <td className="p-2.5 text-right tabular-nums font-bold text-blue-700">
                          {formatThaiMoney(regStat.spent)}
                        </td>
                        <td
                          className={`p-2.5 text-right tabular-nums font-bold ${
                            regStat.remaining < 0 ? 'text-red-600' : 'text-emerald-700'
                          }`}
                        >
                          {formatThaiMoney(regStat.remaining)}
                        </td>
                        {PROMO_CATEGORY_DEFS.map(def => {
                          const catStat = rollup.byRegionCategory[`${r}::${def.key}`] || {
                            plannedBudget: 0,
                            spent: 0,
                          };
                          return (
                            <td key={def.key} className="p-2.5 text-right tabular-nums text-[11px]">
                              <span className="font-bold text-blue-700">
                                {formatThaiMoney(catStat.spent)}
                              </span>
                              <span className="text-slate-400"> / {formatThaiMoney(catStat.plannedBudget)}</span>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {formState.open && (
        <BudgetDisbursementFormModal
          plan={plan}
          allocations={sortedAllocs}
          existingDisbursements={disbursements}
          database={database}
          initialEdit={formState.edit}
          initialPreset={formState.preset}
          onSaved={() => {
            setFormState({ open: false });
            setNotice(formState.edit ? 'แก้ไขรายการตัดคุมงบเรียบร้อยแล้ว' : 'บันทึกรายการตัดคุมงบเรียบร้อยแล้ว');
            void loadDisbursements();
            onChanged?.();
          }}
          onClose={() => setFormState({ open: false })}
        />
      )}

      {showPrint && (
        <BudgetDisbursementPrintModal model={matrixModel} onClose={() => setShowPrint(false)} />
      )}
    </div>
  );
}
