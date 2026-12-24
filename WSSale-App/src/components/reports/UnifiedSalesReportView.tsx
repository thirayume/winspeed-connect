import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  Users,
  UserCheck,
  Search,
  Building2,
  Target,
  TrendingUp,
  FileText,
  Layers,
  ListChecks,
  ChevronRight,
  RotateCcw,
  Shield,
  Lock,
} from 'lucide-react';
import type {
  ReportData,
  UnifiedSalesGroup,
  UnifiedSalesMetrics,
  UnifiedSalesPersonPage,
  UnifiedSalesScope,
} from '../../services/api';
import { SearchableSelect } from '../ui/SearchableSelect';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
import { formatThaiDate } from '../../utils/date';

export interface UnifiedSalesFilterState {
  orgGroup: string;
  empCode: string;
  customerSearch: string;
}

export const DEFAULT_UNIFIED_SALES_FILTERS: UnifiedSalesFilterState = {
  orgGroup: '',
  empCode: '',
  customerSearch: '',
};

interface Props {
  data: ReportData;
  filters: UnifiedSalesFilterState;
  onChangeFilters: (next: UnifiedSalesFilterState) => void;
  onReload?: () => void;
}

type ViewMode = 'summary' | 'detail';

function formatPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return '—';
  return `${Number(pct).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

function getAchievedBadgeClass(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
    return 'bg-slate-100 text-slate-500 border-slate-200';
  }
  if (pct >= 100) return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  if (pct >= 75) return 'bg-blue-100 text-blue-800 border-blue-200';
  if (pct >= 50) return 'bg-amber-100 text-amber-800 border-amber-200';
  return 'bg-rose-100 text-rose-800 border-rose-200';
}

const UNASSIGNED_SALES_NAME = 'ไม่ระบุพนักงานขาย';
const DEFAULT_UNASSIGNED_NOTE = 'รายการที่คีย์ตรงใน WinSpeed โดยไม่ได้ระบุพนักงานขาย';

function isRowUnassigned(row: Record<string, unknown>): boolean {
  return Boolean(row.isUnassigned) || String(row.SalesName || '') === UNASSIGNED_SALES_NAME;
}

function isPersonUnassigned(person: UnifiedSalesPersonPage): boolean {
  return Boolean(person.isUnassigned) || String(person.salesName || '') === UNASSIGNED_SALES_NAME;
}

function formatHeadcount(
  realCount: number,
  hasUnassigned: boolean,
  unit = 'คน',
  compactUnassigned = false,
): string {
  const unassignedLabel = compactUnassigned ? 'ไม่ระบุ' : UNASSIGNED_SALES_NAME;
  if (hasUnassigned && realCount > 0) return `${realCount} ${unit} + ${unassignedLabel}`;
  if (hasUnassigned && realCount === 0) return UNASSIGNED_SALES_NAME;
  return `${realCount} ${unit}`;
}

function resolveScope(scope: ReportData['meta'] extends infer M ? M extends { scope?: infer S } ? S : unknown : unknown): UnifiedSalesScope | null {
  if (scope && typeof scope === 'object' && 'scopeLabel' in scope) {
    return scope as UnifiedSalesScope;
  }
  return null;
}

export function UnifiedSalesReportView({ data, filters, onChangeFilters }: Props) {
  const [viewMode, setViewMode] = useState<ViewMode>('summary');
  const [focusedPersonKey, setFocusedPersonKey] = useState<string | null>(null);
  const personCardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const meta = data?.meta;
  const safeRows = useMemo(() => (Array.isArray(data?.rows) ? data.rows : []), [data?.rows]);
  const scopeInfo = resolveScope(meta?.scope);
  const targetSummary = meta?.targetSummary;
  const filterOptions = meta?.filterOptions;
  const orgGroups = Array.isArray(filterOptions?.orgGroups) ? filterOptions.orgGroups : [];
  const allSalespeople = useMemo(
    () => (Array.isArray(filterOptions?.salespeople) ? filterOptions.salespeople : []),
    [filterOptions?.salespeople],
  );
  const salespersonPages: UnifiedSalesPersonPage[] = useMemo(
    () => (Array.isArray(meta?.salespersonPages) ? meta.salespersonPages : []),
    [meta?.salespersonPages],
  );

  const isSingleTeamLocked = orgGroups.length === 1;
  const isSelfOnly = Boolean(scopeInfo?.isSelfOnly) || (!scopeInfo?.seesAll && allSalespeople.length === 1);
  const effectiveOrgGroup = isSingleTeamLocked ? orgGroups[0].code : filters.orgGroup;

  const selfSalespersonDisplay = useMemo(() => {
    const sp = allSalespeople[0];
    if (sp) {
      return {
        salesName: sp.salesName,
        empCode: sp.empCode || '',
        positionName: sp.positionName || '',
      };
    }
    const page = salespersonPages[0];
    if (page && !isPersonUnassigned(page)) {
      return {
        salesName: page.salesName,
        empCode: page.empCode || '',
        positionName: page.positionName || '',
      };
    }
    const row = safeRows.find(r => !isRowUnassigned(r));
    if (row) {
      return {
        salesName: String(row.SalesName || ''),
        empCode: String(row.EmpCode || ''),
        positionName: String(row.PositionName || ''),
      };
    }
    return {
      salesName: 'ข้อมูลพนักงานขายของคุณ',
      empCode: '',
      positionName: scopeInfo?.viewerPositionName || '',
    };
  }, [allSalespeople, salespersonPages, safeRows, scopeInfo?.viewerPositionName]);

  const rowUnassignedCount = useMemo(() => safeRows.filter(isRowUnassigned).length, [safeRows]);
  const totalRealSalesCount =
    meta?.salespersonCount != null
      ? Number(meta.salespersonCount)
      : Math.max(0, safeRows.length - rowUnassignedCount);
  const totalHasUnassigned =
    meta?.unassignedRowCount != null
      ? Number(meta.unassignedRowCount) > 0
      : rowUnassignedCount > 0;

  const detailUnassignedCount = useMemo(
    () => salespersonPages.filter(isPersonUnassigned).length,
    [salespersonPages],
  );
  const detailRealSalesCount = Math.max(0, salespersonPages.length - detailUnassignedCount);
  const detailHasUnassigned = detailUnassignedCount > 0;

  // Cascade salespeople options to selected orgGroup
  const salespersonOptions = useMemo(() => {
    const filtered = effectiveOrgGroup
      ? allSalespeople.filter(s => s.orgGroupCode === effectiveOrgGroup)
      : allSalespeople;
    return filtered.map(s => ({
      value: String(s.empCode || s.empId || s.salesName),
      label: s.salesName,
      sublabel: s.positionName || s.empCode || undefined,
      keywords: `${s.salesName} ${s.empCode || ''} ${s.positionName || ''}`,
    }));
  }, [allSalespeople, effectiveOrgGroup]);

  // Build grouped summary sections preserving server org-chart order
  const groupedSections = useMemo(() => {
    const rawGroups = (Array.isArray(meta?.groups) ? meta.groups : []) as UnifiedSalesGroup[];
    const rowsByGroup = new Map<string, Record<string, unknown>[]>();
    for (const r of safeRows) {
      const k = String(r._groupKey || 'UNASSIGNED');
      if (!rowsByGroup.has(k)) rowsByGroup.set(k, []);
      rowsByGroup.get(k)!.push(r);
    }

    const seen = new Set<string>();
    const sections: Array<{
      groupKey: string;
      groupName: string;
      headPositionCode?: string | null;
      tier?: number | null;
      rows: Record<string, unknown>[];
      salespersonCount: number;
      hasUnassigned: boolean;
      subtotal?: UnifiedSalesMetrics;
    }> = [];

    for (const g of rawGroups) {
      const k = String(g.groupKey || '');
      if (!k) continue;
      const rows = rowsByGroup.get(k) || [];
      if (rows.length === 0) continue;
      seen.add(k);
      const secUnassigned = rows.filter(isRowUnassigned).length;
      sections.push({
        groupKey: k,
        groupName: g.groupName || k,
        headPositionCode: g.headPositionCode,
        tier: g.tier,
        rows,
        salespersonCount: g.salespersonCount != null ? Number(g.salespersonCount) : Math.max(0, rows.length - secUnassigned),
        hasUnassigned: g.hasUnassigned != null ? Boolean(g.hasUnassigned) : secUnassigned > 0,
        subtotal: g.subtotal,
      });
    }

    for (const [k, rows] of rowsByGroup.entries()) {
      if (seen.has(k) || rows.length === 0) continue;
      const secUnassigned = rows.filter(isRowUnassigned).length;
      sections.push({
        groupKey: k,
        groupName: String(rows[0]?.OrgGroupName || k),
        rows,
        salespersonCount: Math.max(0, rows.length - secUnassigned),
        hasUnassigned: secUnassigned > 0,
      });
    }

    return sections;
  }, [safeRows, meta?.groups]);

  const isSingleSelfSummary = isSelfOnly && groupedSections.length === 1 && safeRows.length === 1;

  // Compute grand total fallback if meta.grandTotal absent
  const grandTotal = useMemo<UnifiedSalesMetrics>(() => {
    const gt = meta?.grandTotal;
    if (gt && typeof gt.ActualAmt === 'number') {
      return {
        InvoiceCount: Number(gt.InvoiceCount || 0),
        ActualTon: Number(gt.ActualTon || 0),
        ActualBag: Number(gt.ActualBag || 0),
        ActualAmt: Number(gt.ActualAmt || 0),
        SoCount: Number(gt.SoCount || 0),
        SoTon: Number(gt.SoTon || 0),
        SoBag: Number(gt.SoBag || 0),
        SoAmt: Number(gt.SoAmt || 0),
        TargetAmt: gt.TargetAmt ?? null,
        AchievedPct: gt.AchievedPct ?? null,
      };
    }
    let InvoiceCount = 0, ActualTon = 0, ActualBag = 0, ActualAmt = 0;
    let SoCount = 0, SoTon = 0, SoBag = 0, SoAmt = 0;
    let targetSum = 0, hasTarget = false;
    for (const r of safeRows) {
      InvoiceCount += Number(r.InvoiceCount || 0);
      ActualTon += Number(r.ActualTon || 0);
      ActualBag += Number(r.ActualBag || 0);
      ActualAmt += Number(r.ActualAmt || 0);
      SoCount += Number(r.SoCount || 0);
      SoTon += Number(r.SoTon || 0);
      SoBag += Number(r.SoBag || 0);
      SoAmt += Number(r.SoAmt || 0);
      if (r.TargetAmt !== null && r.TargetAmt !== undefined && r.TargetAmt !== '') {
        const t = Number(r.TargetAmt);
        if (Number.isFinite(t)) {
          targetSum += t;
          hasTarget = true;
        }
      }
    }
    const TargetAmt = hasTarget ? targetSum : null;
    const AchievedPct = TargetAmt && TargetAmt > 0 ? Math.round((ActualAmt / TargetAmt) * 10000) / 100 : null;
    return { InvoiceCount, ActualTon, ActualBag, ActualAmt, SoCount, SoTon, SoBag, SoAmt, TargetAmt, AchievedPct };
  }, [safeRows, meta?.grandTotal]);

  // Smooth jump to a salesperson's detail card when clicked in the summary table
  useEffect(() => {
    if (viewMode === 'detail' && focusedPersonKey) {
      const el = personCardRefs.current[focusedPersonKey];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }, [viewMode, focusedPersonKey]);

  const jumpToSalesperson = (row: Record<string, unknown>) => {
    const key = isRowUnassigned(row) ? 'UNASSIGNED' : String(row.EmpCode || row.SalesName || '');
    setFocusedPersonKey(key);
    setViewMode('detail');
  };

  const hasActiveFilters = Boolean(
    (!isSingleTeamLocked && !isSelfOnly && filters.orgGroup) ||
    (!isSelfOnly && filters.empCode) ||
    filters.customerSearch.trim()
  );

  const targetModeBadgeClass =
    targetSummary?.mode === 'EXACT_PERIOD'
      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
      : targetSummary?.mode === 'PRORATED'
        ? 'bg-amber-50 text-amber-800 border-amber-200'
        : 'bg-slate-100 text-slate-600 border-slate-200';

  return (
    <div className="space-y-4 p-4 sm:p-5 bg-slate-50/40">
      {/* Scope Banner & Filter Bar */}
      <div className="bg-white rounded-2xl border border-gray-200 p-3.5 sm:p-4 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {scopeInfo && (
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${
                  scopeInfo.seesAll
                    ? 'bg-blue-50 text-[#0C447C] border-blue-200'
                    : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                }`}
              >
                <Shield size={13} />
                <span>ขอบเขตสิทธิ์: {scopeInfo.scopeLabel}</span>
              </span>
            )}
            {meta?.from && meta?.to && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-700 border border-gray-200">
                ช่วงวันที่ {formatThaiDate(meta.from)} – {formatThaiDate(meta.to)}
              </span>
            )}
            {targetSummary && (
              <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border ${targetModeBadgeClass}`}>
                <Target size={12} />
                <span>{targetSummary.label}</span>
              </span>
            )}
          </div>

          {/* View Mode Toggle */}
          <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200">
            <button
              type="button"
              onClick={() => setViewMode('summary')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                viewMode === 'summary'
                  ? 'bg-[#0C447C] text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Layers size={14} />
              <span>สรุปภาพรวมทั้งทีม (ตามผังองค์กร)</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('detail')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                viewMode === 'detail'
                  ? 'bg-[#0C447C] text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ListChecks size={14} />
              <span>รายละเอียดรายบุคคล ({formatHeadcount(detailRealSalesCount, detailHasUnassigned, 'คน', true)})</span>
            </button>
          </div>
        </div>

        {/* In-Report Filter Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end pt-1 border-t border-gray-100">
          {/* Org Team Dropdown */}
          <div className="sm:col-span-4">
            <label className="block text-[11px] font-semibold text-gray-500 mb-1">
              สายงาน / ทีม (ตามผังองค์กร)
            </label>
            <div className="relative">
              <Building2 size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <select
                aria-label="กรองตามสายงาน / ทีม"
                value={effectiveOrgGroup}
                disabled={isSingleTeamLocked || isSelfOnly}
                onChange={e => {
                  const nextOrg = e.target.value;
                  // Reset empCode if currently selected salesperson is not in the newly chosen orgGroup
                  const empStillValid = !nextOrg || !filters.empCode || allSalespeople.some(
                    s => String(s.empCode || s.empId || s.salesName) === filters.empCode && s.orgGroupCode === nextOrg
                  );
                  onChangeFilters({
                    ...filters,
                    orgGroup: nextOrg,
                    empCode: empStillValid ? filters.empCode : '',
                  });
                }}
                className="w-full h-9 pl-8 pr-3 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/30 disabled:bg-slate-50 disabled:text-slate-600"
              >
                {!isSingleTeamLocked && <option value="">ทั้งหมด ({orgGroups.length} สายงาน)</option>}
                {orgGroups.map(g => (
                  <option key={g.code} value={g.code}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Salesperson Searchable Dropdown (or read-only locked box when self-only) */}
          <div className="sm:col-span-4">
            <label className="block text-[11px] font-semibold text-gray-500 mb-1">
              {isSelfOnly ? 'พนักงานขาย (เฉพาะตนเอง)' : `พนักงานขาย (${salespersonOptions.length} คน)`}
            </label>
            {isSelfOnly ? (
              <div
                aria-label="พนักงานขายเฉพาะตนเอง"
                className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-slate-50 text-xs text-slate-700 flex items-center gap-2"
              >
                <Lock size={13} className="text-slate-400 shrink-0" />
                <span className="font-semibold truncate">{selfSalespersonDisplay.salesName}</span>
                {selfSalespersonDisplay.empCode && (
                  <span className="text-[10px] font-mono text-slate-500 shrink-0">
                    ({selfSalespersonDisplay.empCode})
                  </span>
                )}
              </div>
            ) : (
              <SearchableSelect
                options={salespersonOptions}
                value={filters.empCode}
                onChange={val => onChangeFilters({ ...filters, empCode: val })}
                placeholder="พนักงานขายทั้งหมดในสายงาน"
                searchPlaceholder="พิมพ์ชื่อหรือรหัสพนักงาน..."
                allowClear
                className="h-9 text-xs"
              />
            )}
          </div>

          {/* Customer Search Input */}
          <div className="sm:col-span-3">
            <label className="block text-[11px] font-semibold text-gray-500 mb-1">
              ค้นหาลูกค้า (รหัส / ชื่อ)
            </label>
            <div className="relative">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                aria-label="ค้นหาลูกค้า"
                value={filters.customerSearch}
                onChange={e => onChangeFilters({ ...filters, customerSearch: e.target.value })}
                placeholder="กรองรหัสหรือชื่อลูกค้า..."
                className="w-full h-9 pl-8 pr-3 rounded-xl border border-gray-200 bg-white text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/30"
              />
            </div>
          </div>

          {/* Reset button */}
          <div className="sm:col-span-1 flex justify-end">
            <button
              type="button"
              disabled={!hasActiveFilters}
              onClick={() => onChangeFilters({ ...DEFAULT_UNIFIED_SALES_FILTERS })}
              className="h-9 px-2.5 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-600 hover:bg-gray-100 disabled:opacity-40 flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
              title="ล้างตัวกรอง"
            >
              <RotateCcw size={13} />
              <span className="sm:hidden md:inline">ล้าง</span>
            </button>
          </div>
        </div>

        {filters.customerSearch.trim() && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-[11px] text-amber-900">
            กำลังกรองยอดขายตามลูกค้าที่ตรงกับ <strong>&quot;{filters.customerSearch.trim()}&quot;</strong> (ยอดสรุปและรายการลูกค้าด้านล่างคำนวณเฉพาะลูกค้าที่ตรงเงื่อนไข)
          </div>
        )}
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {/* Card 1: Net Actual Sales */}
        <div className="bg-white rounded-2xl border border-blue-200/80 p-4 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-blue-900 mb-1.5">
            <span className="flex items-center gap-1.5">
              <TrendingUp size={15} className="text-[#0C447C]" />
              ยอดขายสุทธิจริง (บิล 107/108 − 109 + 110)
            </span>
            <span className="px-2 py-0.5 rounded-full bg-blue-50 text-[#0C447C] text-[10px] font-bold">
              {formatNumber(grandTotal.InvoiceCount)} บิล
            </span>
          </div>
          <div className="text-2xl font-black text-[#0C447C] tabular-nums">
            ฿{formatMoney(grandTotal.ActualAmt)}
          </div>
          <div className="mt-1.5 flex items-center gap-3 text-xs text-gray-600 tabular-nums">
            <span>น้ำหนัก: <strong className="text-gray-900">{formatQty(grandTotal.ActualTon, 3)}</strong> ตัน</span>
            <span className="text-gray-300">|</span>
            <span>จำนวน: <strong className="text-gray-900">{formatNumber(grandTotal.ActualBag, 0)}</strong> กระสอบ</span>
          </div>
        </div>

        {/* Card 2: SO 103 Bookings */}
        <div className="bg-white rounded-2xl border border-indigo-200/80 p-4 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-indigo-900 mb-1.5">
            <span className="flex items-center gap-1.5">
              <FileText size={15} className="text-indigo-700" />
              ยอดจองสั่งขาย (SO 103)
            </span>
            <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 text-[10px] font-bold">
              {formatNumber(grandTotal.SoCount)} ใบสั่งขาย
            </span>
          </div>
          <div className="text-2xl font-black text-indigo-800 tabular-nums">
            ฿{formatMoney(grandTotal.SoAmt)}
          </div>
          <div className="mt-1.5 flex items-center gap-3 text-xs text-gray-600 tabular-nums">
            <span>ยอดจอง: <strong className="text-gray-900">{formatQty(grandTotal.SoTon, 3)}</strong> ตัน</span>
            <span className="text-gray-300">|</span>
            <span>จำนวน: <strong className="text-gray-900">{formatNumber(grandTotal.SoBag, 0)}</strong> กระสอบ</span>
          </div>
        </div>

        {/* Card 3: WinSpeed Target & % Achieved */}
        <div className="bg-white rounded-2xl border border-emerald-200/80 p-4 shadow-2xs">
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-900 mb-1.5">
            <span className="flex items-center gap-1.5">
              <Target size={15} className="text-emerald-700" />
              เป้ายอดขาย WinSpeed &amp; % บรรลุเป้า
            </span>
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${getAchievedBadgeClass(grandTotal.AchievedPct)}`}>
              {formatPct(grandTotal.AchievedPct)}
            </span>
          </div>
          <div className="text-2xl font-black text-emerald-800 tabular-nums">
            {grandTotal.TargetAmt != null ? `฿${formatMoney(grandTotal.TargetAmt)}` : 'ยังไม่กำหนดเป้า'}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-gray-600">
            <span className="truncate">{targetSummary?.label || 'เทียบเป้างวด WinSpeed'}</span>
            {grandTotal.AchievedPct != null && (
              <div className="w-24 h-2 rounded-full bg-gray-100 overflow-hidden shrink-0">
                <div
                  className={`h-full rounded-full ${grandTotal.AchievedPct >= 100 ? 'bg-emerald-600' : grandTotal.AchievedPct >= 75 ? 'bg-blue-600' : 'bg-amber-500'}`}
                  style={{ width: `${Math.min(100, Math.max(0, grandTotal.AchievedPct))}%` }}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main Content: Summary Table OR Per-Salesperson Customer Breakdown */}
      {viewMode === 'summary' ? (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-2xs overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 bg-white">
            <div className="flex items-center gap-2 text-sm font-bold text-[#0C447C]">
              <Users size={16} />
              <span>ตารางสรุปยอดขายและเทียบเป้าหมายตามผังองค์กร ({formatHeadcount(totalRealSalesCount, totalHasUnassigned, 'พนักงานขาย')})</span>
            </div>
            <span className="text-[11px] text-gray-500">
              คลิกที่ชื่อพนักงานขายเพื่อเปิดดูรายละเอียดแยกรายลูกค้า
            </span>
          </div>

          <div className="overflow-x-auto custom-scrollbar">
            <table className="w-full text-xs min-w-[980px] border-collapse">
              <thead className="bg-[#1F3864] text-white font-semibold whitespace-nowrap">
                <tr>
                  <th className="px-3 py-2.5 text-left">พนักงานขาย / ตำแหน่ง</th>
                  <th className="px-2.5 py-2.5 text-right">บิลขาย</th>
                  <th className="px-2.5 py-2.5 text-right">ขายจริง (ตัน)</th>
                  <th className="px-2.5 py-2.5 text-right">กระสอบ</th>
                  <th className="px-3 py-2.5 text-right bg-[#244478]">ยอดขายสุทธิ (฿)</th>
                  <th className="px-2.5 py-2.5 text-right">จำนวน SO</th>
                  <th className="px-2.5 py-2.5 text-right">ยอดจอง (ตัน)</th>
                  <th className="px-3 py-2.5 text-right">มูลค่า SO (฿)</th>
                  <th className="px-3 py-2.5 text-right">เป้ายอดขาย (฿)</th>
                  <th className="px-3 py-2.5 text-right">% บรรลุเป้า</th>
                  <th className="px-2 py-2.5 text-center w-8" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {groupedSections.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="py-14 text-center text-gray-400">
                      ไม่พบข้อมูลยอดขายในช่วงวันที่และเงื่อนไขที่เลือก
                    </td>
                  </tr>
                ) : (
                  groupedSections.map(section => (
                    <Fragment key={section.groupKey}>
                      {/* Org-Chart Team Banner */}
                      <tr className="bg-slate-100 border-y border-slate-200">
                        <td colSpan={11} className="px-3.5 py-2 font-bold text-[#0C447C]">
                          <div className="flex items-center justify-between">
                            <span className="flex items-center gap-2">
                              <Building2 size={14} className="text-[#0C447C]" />
                              <span>{section.groupName}</span>
                              {section.headPositionCode && (
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-500">
                                  {section.headPositionCode}
                                </span>
                              )}
                            </span>
                            <span className="text-[11px] font-semibold text-slate-500">
                              {formatHeadcount(section.salespersonCount, section.hasUnassigned, 'พนักงาน')}
                            </span>
                          </div>
                        </td>
                      </tr>

                      {/* Salesperson Rows */}
                      {section.rows.map((row, idx) => {
                        const pct = row.AchievedPct != null && row.AchievedPct !== '' ? Number(row.AchievedPct) : null;
                        const targetAmt = row.TargetAmt != null && row.TargetAmt !== '' ? Number(row.TargetAmt) : null;
                        const unassigned = isRowUnassigned(row);
                        const empCodeText = String(row.EmpCode || '').trim();
                        const showEmpCode = !unassigned && Boolean(empCodeText) && empCodeText !== 'UNASSIGNED';
                        const unassignedNote = typeof row.unassignedNote === 'string' && row.unassignedNote.trim()
                          ? row.unassignedNote.trim()
                          : DEFAULT_UNASSIGNED_NOTE;
                        return (
                          <tr
                            key={`${section.groupKey}_${unassigned ? 'UNASSIGNED' : (empCodeText || idx)}`}
                            onClick={() => jumpToSalesperson(row)}
                            className="hover:bg-blue-50/50 transition-colors cursor-pointer group"
                          >
                            <td className="px-3 py-2.5">
                              <div className="font-semibold text-gray-900 group-hover:text-[#0C447C] flex flex-wrap items-center gap-1.5">
                                <span>{String(row.SalesName || '-')}</span>
                                {showEmpCode && (
                                  <span className="text-[10px] font-mono text-gray-400">
                                    ({empCodeText})
                                  </span>
                                )}
                                {unassigned && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-900 border border-amber-200">
                                    WinSpeed โดยตรง · ไม่ระบุเซลล์
                                  </span>
                                )}
                              </div>
                              {unassigned ? (
                                <div className="text-[11px] text-amber-800/90 mt-0.5">{unassignedNote}</div>
                              ) : (
                                Boolean(row.PositionName) && (
                                  <div className="text-[11px] text-gray-500">{String(row.PositionName)}</div>
                                )
                              )}
                            </td>
                            <td className="px-2.5 py-2.5 text-right tabular-nums text-gray-700">
                              {formatNumber(Number(row.InvoiceCount || 0))}
                            </td>
                            <td className="px-2.5 py-2.5 text-right tabular-nums font-medium text-gray-800">
                              {formatQty(Number(row.ActualTon || 0), 3)}
                            </td>
                            <td className="px-2.5 py-2.5 text-right tabular-nums text-gray-700">
                              {formatNumber(Number(row.ActualBag || 0))}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums font-bold text-[#0C447C] bg-blue-50/20">
                              {formatMoney(Number(row.ActualAmt || 0))}
                            </td>
                            <td className="px-2.5 py-2.5 text-right tabular-nums text-gray-700">
                              {formatNumber(Number(row.SoCount || 0))}
                            </td>
                            <td className="px-2.5 py-2.5 text-right tabular-nums text-gray-700">
                              {formatQty(Number(row.SoTon || 0), 3)}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums font-medium text-indigo-800">
                              {formatMoney(Number(row.SoAmt || 0))}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums text-gray-700">
                              {targetAmt != null ? formatMoney(targetAmt) : <span className="text-gray-400">—</span>}
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums">
                              <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-bold border ${getAchievedBadgeClass(pct)}`}>
                                {formatPct(pct)}
                              </span>
                            </td>
                            <td className="px-2 py-2.5 text-center text-gray-400 group-hover:text-[#0C447C]">
                              <ChevronRight size={14} />
                            </td>
                          </tr>
                        );
                      })}

                      {/* Team Subtotal Row */}
                      {section.subtotal && !isSingleSelfSummary && (
                        <tr className="bg-blue-50/60 font-bold text-gray-900 border-t border-blue-200">
                          <td className="px-3 py-2 text-[#0C447C]">
                            รวมทีม {section.groupName} ({formatHeadcount(section.salespersonCount, section.hasUnassigned, 'คน')})
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">
                            {formatNumber(section.subtotal.InvoiceCount)}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">
                            {formatQty(section.subtotal.ActualTon, 3)}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">
                            {formatNumber(section.subtotal.ActualBag)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-[#0C447C]">
                            {formatMoney(section.subtotal.ActualAmt)}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">
                            {formatNumber(section.subtotal.SoCount)}
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">
                            {formatQty(section.subtotal.SoTon, 3)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-indigo-900">
                            {formatMoney(section.subtotal.SoAmt)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {section.subtotal.TargetAmt != null ? formatMoney(section.subtotal.TargetAmt) : '—'}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-bold border ${getAchievedBadgeClass(section.subtotal.AchievedPct)}`}>
                              {formatPct(section.subtotal.AchievedPct)}
                            </span>
                          </td>
                          <td />
                        </tr>
                      )}
                    </Fragment>
                  ))
                )}
              </tbody>

              {safeRows.length > 0 && !isSingleSelfSummary && (
                <tfoot className="bg-amber-50 border-t-2 border-amber-300 font-bold text-amber-950">
                  <tr>
                    <td className="px-3 py-3 text-sm">รวมทั้งสิ้น ({formatHeadcount(totalRealSalesCount, totalHasUnassigned, 'พนักงานขาย')})</td>
                    <td className="px-2.5 py-3 text-right tabular-nums">{formatNumber(grandTotal.InvoiceCount)}</td>
                    <td className="px-2.5 py-3 text-right tabular-nums">{formatQty(grandTotal.ActualTon, 3)}</td>
                    <td className="px-2.5 py-3 text-right tabular-nums">{formatNumber(grandTotal.ActualBag)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-sm text-[#0C447C]">{formatMoney(grandTotal.ActualAmt)}</td>
                    <td className="px-2.5 py-3 text-right tabular-nums">{formatNumber(grandTotal.SoCount)}</td>
                    <td className="px-2.5 py-3 text-right tabular-nums">{formatQty(grandTotal.SoTon, 3)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-indigo-900">{formatMoney(grandTotal.SoAmt)}</td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {grandTotal.TargetAmt != null ? formatMoney(grandTotal.TargetAmt) : '—'}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-bold border ${getAchievedBadgeClass(grandTotal.AchievedPct)}`}>
                        {formatPct(grandTotal.AchievedPct)}
                      </span>
                    </td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      ) : (
        /* Per-Salesperson Detail Cards */
        <div className="space-y-4">
          {salespersonPages.length === 0 ? (
            <div className="bg-white rounded-2xl border border-gray-200 py-14 text-center text-sm text-gray-400">
              ไม่พบข้อมูลรายละเอียดพนักงานขายในช่วงที่เลือก
            </div>
          ) : (
            salespersonPages.map((person, pIdx) => {
              const unassigned = isPersonUnassigned(person);
              const pKey = unassigned ? 'UNASSIGNED' : String(person.empCode || person.salesName || pIdx);
              const showPersonEmpCode = !unassigned && Boolean(person.empCode) && person.empCode !== 'UNASSIGNED';
              const unassignedNote = typeof person.unassignedNote === 'string' && person.unassignedNote.trim()
                ? person.unassignedNote.trim()
                : DEFAULT_UNASSIGNED_NOTE;
              const isFocused = focusedPersonKey === pKey;
              const personCustomers = Array.isArray(person.customers) ? person.customers : [];
              const personSummary = person.summary || {
                InvoiceCount: 0, ActualTon: 0, ActualBag: 0, ActualAmt: 0,
                SoCount: 0, SoTon: 0, SoBag: 0, SoAmt: 0, TargetAmt: null, AchievedPct: null,
              };
              return (
                <div
                  key={pKey}
                  ref={el => { personCardRefs.current[pKey] = el; }}
                  className={`bg-white rounded-2xl border shadow-2xs overflow-hidden transition-all ${
                    isFocused ? 'border-[#0C447C] ring-2 ring-[#0C447C]/20' : 'border-gray-200'
                  }`}
                >
                  {/* Salesperson Card Header */}
                  <div className="px-4 py-3 bg-gradient-to-r from-slate-50 to-blue-50/40 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className={`h-9 w-9 rounded-xl text-white flex items-center justify-center font-bold text-sm shrink-0 ${unassigned ? 'bg-amber-600' : 'bg-[#0C447C]'}`}>
                        <UserCheck size={17} />
                      </div>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-gray-900">{person.salesName}</h3>
                          {showPersonEmpCode && (
                            <span className="text-[11px] font-mono text-gray-500">({person.empCode})</span>
                          )}
                          {unassigned && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-900 border border-amber-200">
                              WinSpeed โดยตรง · ไม่ระบุเซลล์
                            </span>
                          )}
                          <span className="px-2 py-0.5 rounded-full bg-blue-100 text-[#0C447C] text-[10px] font-bold">
                            {person.orgGroupName}
                          </span>
                          {!unassigned && person.positionName && (
                            <span className="text-[11px] text-gray-500">{person.positionName}</span>
                          )}
                        </div>
                        <div className="text-[11px] text-gray-500 mt-0.5">
                          {unassigned ? (
                            <span className="text-amber-800">{unassignedNote} · </span>
                          ) : null}
                          ลูกค้าที่มีรายการ {personCustomers.length} ราย · กดพิมพ์ PDF จะแยกหน้า A4 แนวนอนให้พนักงานแต่ละคนอัตโนมัติ
                        </div>
                      </div>
                    </div>

                    {/* Compact Net Sales vs Target Strip */}
                    <div className="flex flex-wrap items-center gap-3 text-xs bg-white px-3 py-1.5 rounded-xl border border-gray-200">
                      <div>
                        <span className="text-gray-500">ขายจริง: </span>
                        <strong className="text-[#0C447C] tabular-nums">฿{formatMoney(personSummary.ActualAmt)}</strong>
                        <span className="text-gray-400 ml-1 tabular-nums">({formatQty(personSummary.ActualTon, 3)} ตัน)</span>
                      </div>
                      <span className="text-gray-200">|</span>
                      <div>
                        <span className="text-gray-500">จอง SO: </span>
                        <strong className="text-indigo-800 tabular-nums">฿{formatMoney(personSummary.SoAmt)}</strong>
                      </div>
                      <span className="text-gray-200">|</span>
                      <div className="flex items-center gap-1.5">
                        <span className="text-gray-500">เป้า: </span>
                        <strong className="text-gray-800 tabular-nums">
                          {personSummary.TargetAmt != null ? `฿${formatMoney(personSummary.TargetAmt)}` : '—'}
                        </strong>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${getAchievedBadgeClass(personSummary.AchievedPct)}`}>
                          {formatPct(personSummary.AchievedPct)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Customer Breakdown Table */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs min-w-[820px] border-collapse">
                      <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200 whitespace-nowrap">
                        <tr>
                          <th className="px-3 py-2 text-center w-10">#</th>
                          <th className="px-3 py-2 text-left">ลูกค้า</th>
                          <th className="px-2.5 py-2 text-right">บิลขาย</th>
                          <th className="px-2.5 py-2 text-right">ขายจริง (ตัน)</th>
                          <th className="px-2.5 py-2 text-right">กระสอบ</th>
                          <th className="px-3 py-2 text-right">ยอดขายสุทธิ (฿)</th>
                          <th className="px-2.5 py-2 text-right">จำนวน SO</th>
                          <th className="px-2.5 py-2 text-right">ยอดจอง (ตัน)</th>
                          <th className="px-3 py-2 text-right">มูลค่า SO (฿)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {personCustomers.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="py-6 text-center text-gray-400">
                              ไม่มีรายการแยกรายลูกค้าในช่วงเวลาที่เลือก
                            </td>
                          </tr>
                        ) : (
                          personCustomers.map((c, cIdx) => (
                            <tr key={`${pKey}_c_${String(c.CustId || c.CustCode || cIdx)}`} className="hover:bg-blue-50/30">
                              <td className="px-3 py-2 text-center text-gray-400 tabular-nums">{cIdx + 1}</td>
                              <td className="px-3 py-2">
                                <span className="font-semibold text-gray-800">{c.CustName}</span>
                                {c.CustCode && (
                                  <span className="ml-1.5 text-[10px] font-mono text-gray-400">({c.CustCode})</span>
                                )}
                              </td>
                              <td className="px-2.5 py-2 text-right tabular-nums text-gray-700">{formatNumber(c.InvoiceCount)}</td>
                              <td className="px-2.5 py-2 text-right tabular-nums font-medium text-gray-800">{formatQty(c.ActualTon, 3)}</td>
                              <td className="px-2.5 py-2 text-right tabular-nums text-gray-700">{formatNumber(c.ActualBag)}</td>
                              <td className="px-3 py-2 text-right tabular-nums font-bold text-[#0C447C]">{formatMoney(c.ActualAmt)}</td>
                              <td className="px-2.5 py-2 text-right tabular-nums text-gray-700">{formatNumber(c.SoCount)}</td>
                              <td className="px-2.5 py-2 text-right tabular-nums text-gray-700">{formatQty(c.SoTon, 3)}</td>
                              <td className="px-3 py-2 text-right tabular-nums font-medium text-indigo-800">{formatMoney(c.SoAmt)}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                      <tfoot className="bg-slate-50 border-t-2 border-slate-200 font-bold text-gray-900">
                        <tr>
                          <td colSpan={2} className="px-3 py-2 text-[#0C447C]">
                            รวมยอดของ {person.salesName} ({personCustomers.length} ลูกค้า)
                          </td>
                          <td className="px-2.5 py-2 text-right tabular-nums">{formatNumber(personSummary.InvoiceCount)}</td>
                          <td className="px-2.5 py-2 text-right tabular-nums">{formatQty(personSummary.ActualTon, 3)}</td>
                          <td className="px-2.5 py-2 text-right tabular-nums">{formatNumber(personSummary.ActualBag)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-[#0C447C]">{formatMoney(personSummary.ActualAmt)}</td>
                          <td className="px-2.5 py-2 text-right tabular-nums">{formatNumber(personSummary.SoCount)}</td>
                          <td className="px-2.5 py-2 text-right tabular-nums">{formatQty(personSummary.SoTon, 3)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-indigo-900">{formatMoney(personSummary.SoAmt)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
