import { useMemo, useState } from 'react';
import { AlertTriangle, Award, CheckCircle2, Clock, Filter, Printer, ShieldAlert, X } from 'lucide-react';
import type { ReportData, ResolvedReportTemplateDto, SalesComplianceRow } from '../../services/api';
import { formatThaiDate } from '../../utils/date';
import { openIncidentExecutivePrint } from '../../utils/incidentExecutivePrint';

export interface IncidentExecFilterState {
  allDates: boolean;
  status: 'ALL' | 'OPEN' | 'ACK';
  incidentType: string;
  severity: string;
  empId: string;
  regionCode: string;
  groupBy: 'type' | 'salesperson' | 'region' | 'customer' | 'month' | 'week';
  excludeNoise: boolean;
  search: string;
}

export const DEFAULT_INCIDENT_EXEC_FILTERS: IncidentExecFilterState = {
  allDates: false,
  status: 'ALL',
  incidentType: '',
  severity: '',
  empId: '',
  regionCode: '',
  groupBy: 'type',
  excludeNoise: false,
  search: '',
};

interface BucketRow {
  key: string;
  label: string;
  severity?: string;
  empCode?: string;
  total: number;
  open: number;
  ack: number;
  highTotal: number;
  highOpen: number;
  netOperationalTotal: number;
  netOperationalOpen: number;
  noiseTotal: number;
  falsePositiveCount: number;
  cutoverCount: number;
  ackRatePct: number;
  sharePct: number;
}

export function IncidentExecutiveFiltersBar({
  filters,
  onChange,
  filterOptions,
}: {
  filters: IncidentExecFilterState;
  onChange: (next: IncidentExecFilterState) => void;
  filterOptions?: {
    incidentTypes?: Array<{ type: string; label: string; severity: string }>;
    regions?: Array<{ code: string; name: string }>;
    salespeople?: Array<{ empId: number; empCode: string; name: string }>;
    groupByOptions?: Array<{ key: string; label: string }>;
  };
}) {
  const incidentTypes = filterOptions?.incidentTypes || [];
  const regions = filterOptions?.regions || [];
  const salespeople = filterOptions?.salespeople || [];
  const groupOptions = filterOptions?.groupByOptions || [
    { key: 'type', label: 'ตามประเภทเหตุการณ์' },
    { key: 'salesperson', label: 'ตามพนักงานขาย' },
    { key: 'region', label: 'ตามภาค/สายงาน' },
    { key: 'customer', label: 'ตามลูกค้า' },
    { key: 'month', label: 'รายเดือน' },
    { key: 'week', label: 'รายสัปดาห์' },
  ];

  return (
    <div className="px-4 py-3 border-b border-gray-200 bg-slate-50/80 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-gray-600">
        <span className="inline-flex items-center gap-1 text-[#0C447C]"><Filter size={13} /> ตัวกรองรายงานผู้บริหาร</span>
        <button
          type="button"
          onClick={() => onChange({ ...filters, allDates: !filters.allDates })}
          className={`px-2.5 py-1 rounded-full border text-xs font-bold transition-colors ${
            filters.allDates
              ? 'bg-[#0C447C] text-white border-[#0C447C]'
              : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-100'
          }`}
        >
          {filters.allDates ? '✓ แสดงตั้งแต่เริ่มเก็บข้อมูลทั้งหมด' : 'ตั้งแต่เริ่มเก็บข้อมูลทั้งหมด'}
        </button>
        <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-amber-300 bg-amber-50 text-amber-900 cursor-pointer">
          <input
            type="checkbox"
            checked={filters.excludeNoise}
            onChange={e => onChange({ ...filters, excludeNoise: e.target.checked })}
          />
          ซ่อนรายการ False Positive / Cutover
        </label>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2">
        <select
          value={filters.status}
          onChange={e => onChange({ ...filters, status: e.target.value as IncidentExecFilterState['status'] })}
          aria-label="สถานะ"
          className="h-9 rounded-lg border border-gray-200 bg-white px-2.5 text-xs"
        >
          <option value="ALL">สถานะ: ทั้งหมด</option>
          <option value="OPEN">เฉพาะรอตรวจ (OPEN)</option>
          <option value="ACK">เฉพาะตรวจแล้ว (ACK)</option>
        </select>
        <select
          value={filters.severity}
          onChange={e => onChange({ ...filters, severity: e.target.value })}
          aria-label="ระดับความรุนแรง"
          className="h-9 rounded-lg border border-gray-200 bg-white px-2.5 text-xs"
        >
          <option value="">ทุกระดับความรุนแรง</option>
          <option value="HIGH">สูง (HIGH)</option>
          <option value="WARN">เตือน (WARN)</option>
          <option value="INFO">แจ้งทราบ (INFO)</option>
        </select>
        <select
          value={filters.incidentType}
          onChange={e => onChange({ ...filters, incidentType: e.target.value })}
          aria-label="ประเภทเหตุการณ์"
          className="h-9 rounded-lg border border-gray-200 bg-white px-2.5 text-xs"
        >
          <option value="">ทุกประเภทเหตุการณ์</option>
          {incidentTypes.map(t => (
            <option key={t.type} value={t.type}>{t.label}</option>
          ))}
        </select>
        <select
          value={filters.empId}
          onChange={e => onChange({ ...filters, empId: e.target.value })}
          aria-label="พนักงานขาย"
          className="h-9 rounded-lg border border-gray-200 bg-white px-2.5 text-xs"
        >
          <option value="">พนักงานขายทั้งหมด</option>
          {salespeople.map(s => (
            <option key={s.empId} value={String(s.empId)}>{s.name}</option>
          ))}
        </select>
        <select
          value={filters.regionCode}
          onChange={e => onChange({ ...filters, regionCode: e.target.value })}
          aria-label="ภาค/สายงาน"
          className="h-9 rounded-lg border border-gray-200 bg-white px-2.5 text-xs"
        >
          <option value="">ทุกภาค/สายงาน</option>
          {regions.map(r => (
            <option key={r.code} value={r.code}>{r.name}</option>
          ))}
        </select>
        <select
          value={filters.groupBy}
          onChange={e => onChange({ ...filters, groupBy: e.target.value as IncidentExecFilterState['groupBy'] })}
          aria-label="จัดกลุ่มข้อมูล"
          className="h-9 rounded-lg border border-blue-200 bg-blue-50 px-2.5 text-xs font-bold text-[#0C447C]"
        >
          {groupOptions.map(g => (
            <option key={g.key} value={g.key}>จัดกลุ่ม: {g.label}</option>
          ))}
        </select>
      </div>
    </div>
  );
}

function HorizontalBarList({ title, rows, barColor }: { title: string; rows: BucketRow[]; barColor: string }) {
  const maxVal = Math.max(1, ...rows.map(r => r.total));
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="text-sm font-black text-gray-800 mb-3">{title}</div>
      {rows.length === 0 ? (
        <div className="text-xs text-gray-400 py-6 text-center">ไม่มีข้อมูล</div>
      ) : (
        <div className="space-y-2.5">
          {rows.slice(0, 10).map(r => (
            <div key={r.key} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium text-gray-700" title={r.label}>{r.label}</span>
                <span className="shrink-0 tabular-nums text-gray-600">
                  <strong className="text-gray-900">{r.total.toLocaleString('en-US')}</strong>
                  {' '}({r.sharePct.toFixed(1)}%)
                  {r.open > 0 && <span className="ml-1.5 text-amber-700 font-bold">ค้าง {r.open}</span>}
                </span>
              </div>
              <div className="h-2 rounded-full bg-gray-100 overflow-hidden">
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${Math.max(2, (r.total / maxVal) * 100)}%`, background: barColor }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function IncidentExecutiveReportView({
  data,
  template,
}: {
  data: ReportData;
  template?: ResolvedReportTemplateDto | null;
}) {
  const [tab, setTab] = useState<'overview' | 'grouped' | 'compliance' | 'detail'>('overview');
  const [detailSearch, setDetailSearch] = useState('');
  const [complianceSort, setComplianceSort] = useState<'totalViolations' | 'violationRatePct'>('totalViolations');
  const [complianceTrendMode, setComplianceTrendMode] = useState<'none' | 'week' | 'month'>('none');
  const [drilldown, setDrilldown] = useState<{
    row: SalesComplianceRow;
    ruleKey: string;
    ruleLabel: string;
  } | null>(null);

  const metaRec = (data.meta || {}) as Record<string, unknown>;
  const summary = (metaRec.executiveSummary || {}) as {
    kpis?: {
      total: number; open: number; ack: number; highTotal: number; highOpen: number;
      ackRatePct: number; netOperationalTotal: number; netOperationalOpen: number;
      noiseTotal: number; falsePositiveCount: number; cutoverCount: number;
      excludedNoiseActive?: boolean; avgAckHours: number | null; openOver7Days: number; openOver30Days: number;
    };
    byType?: BucketRow[];
    bySalesperson?: BucketRow[];
    byRegion?: BucketRow[];
    byPeriod?: { month?: BucketRow[]; week?: BucketRow[] };
    groupedRows?: BucketRow[];
    groupByLabel?: string;
    salesComplianceLeaderboard?: SalesComplianceRow[];
  };
  const kpis = summary.kpis || {
    total: 0, open: 0, ack: 0, highTotal: 0, highOpen: 0, ackRatePct: 0,
    netOperationalTotal: 0, netOperationalOpen: 0, noiseTotal: 0, falsePositiveCount: 0,
    cutoverCount: 0, avgAckHours: null, openOver7Days: 0, openOver30Days: 0,
  };
  const byType = summary.byType || [];
  const bySalesperson = summary.bySalesperson || [];
  const byMonth = summary.byPeriod?.month || [];
  const groupedRows = summary.groupedRows || [];

  const rawLeaderboard = (
    Array.isArray(metaRec.salesComplianceLeaderboard)
      ? metaRec.salesComplianceLeaderboard
      : Array.isArray(summary.salesComplianceLeaderboard)
        ? summary.salesComplianceLeaderboard
        : []
  ) as SalesComplianceRow[];

  const sortedLeaderboard = useMemo(() => {
    const copy = [...rawLeaderboard];
    copy.sort((a, b) => {
      if (complianceSort === 'violationRatePct') {
        if (b.violationRatePct !== a.violationRatePct) return b.violationRatePct - a.violationRatePct;
        return b.totalViolations - a.totalViolations;
      }
      if (b.totalViolations !== a.totalViolations) return b.totalViolations - a.totalViolations;
      return b.violationRatePct - a.violationRatePct;
    });
    return copy;
  }, [rawLeaderboard, complianceSort]);

  const detailRows = useMemo(() => {
    if (Array.isArray(metaRec.detailRows)) return metaRec.detailRows as Record<string, unknown>[];
    return (data.rows || []) as Record<string, unknown>[];
  }, [metaRec.detailRows, data.rows]);

  const filteredDetails = (data.rows || []).filter(r => {
    if (!detailSearch.trim()) return true;
    const q = detailSearch.trim().toLowerCase();
    return `${r.DocuNo || ''} ${r.CustName || ''} ${r.SalesName || ''} ${r.TypeLabel || ''} ${r.Detail || ''} ${r.AckNote || ''}`
      .toLowerCase()
      .includes(q);
  });

  const drilldownRows = useMemo(() => {
    if (!drilldown) return [];
    const target = drilldown.row;
    const excludedCategories = new Set([
      'FALSE_POSITIVE',
      'CUTOVER_LEGACY',
      'RESOLVED_BEFORE_WEIGH',
      'CANCELLED_DOC',
    ]);
    const priceTypes = new Set([
      'BOOKING_PRICE_OVER_MAX',
      'BOOKING_PRICE_NEEDS_APPROVAL',
      'BOOKING_PRICE_OFF_STEP',
    ]);
    const matchRule = (r: Record<string, unknown>): boolean => {
      const incType = String(r.IncidentType || '').toUpperCase();
      const resCode = String(r.ResolutionCode || '').toUpperCase();
      const auditCat = String(r.AuditCategory || '').toUpperCase();
      const origin = String(r.OriginSource || '').toUpperCase();
      const detail = String(r.Detail || '');
      const isResolvedBeforeWeigh = auditCat === 'RESOLVED_BEFORE_WEIGH' || resCode === 'RESOLVED_BEFORE_WEIGH';
      const isExcluded = excludedCategories.has(auditCat) || excludedCategories.has(resCode);
      switch (drilldown.ruleKey) {
        case 'all':
          return !isExcluded;
        case 'missingPickupViolation':
          return incType === 'CONFIRM_WITHOUT_PICKUP_DATE' && !isExcluded;
        case 'missingPickupFixed':
          return incType === 'CONFIRM_WITHOUT_PICKUP_DATE' && isResolvedBeforeWeigh;
        case 'shortLeadTime':
          return incType === 'BOOKING_SHORT_LEAD_TIME' && !isExcluded;
        case 'afterArrival':
          return incType === 'BOOKING_AFTER_TRUCK_ARRIVAL' && !isExcluded;
        case 'draftBypass':
          return !isExcluded && (origin === 'SALE_APP_UNCONFIRMED_DRAFT' || detail.includes('[ร่าง Sale-App ไม่กดยืนยัน'));
        case 'priceViolation':
          return !isExcluded && priceTypes.has(incType);
        default:
          return !isExcluded;
      }
    };
    return detailRows.filter(r => {
      const rowEmpId = r.EmpID ?? r.EmpId ?? r.empId ?? null;
      const rowSalesName = String(r.SalesName || '').trim();
      const rowEmpCode = String(r.EmpCode || '').trim();
      let matchesPerson = false;
      if (target.empId != null && rowEmpId != null) {
        matchesPerson = String(rowEmpId) === String(target.empId);
      } else if (target.empCode && rowEmpCode) {
        matchesPerson = rowEmpCode === target.empCode;
      } else {
        matchesPerson = Boolean(target.salesName) && rowSalesName === target.salesName;
      }
      return matchesPerson && matchRule(r);
    });
  }, [drilldown, detailRows]);

  const openDrilldown = (row: SalesComplianceRow, ruleKey: string, ruleLabel: string, count: number) => {
    if (ruleKey !== 'all' && count <= 0) return;
    setDrilldown({ row, ruleKey, ruleLabel });
  };

  return (
    <div className="p-4 space-y-4">
      {/* 5 Executive KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="rounded-xl border border-blue-100 bg-blue-50/70 p-3.5">
          <div className="text-xs font-bold text-[#0C447C] flex items-center gap-1.5"><AlertTriangle size={14} /> เหตุการณ์ทั้งหมด</div>
          <div className="text-2xl font-black text-[#0C447C] mt-1 tabular-nums">{kpis.total.toLocaleString('en-US')}</div>
          <div className="text-[11px] text-blue-900/70 mt-0.5">ระดับสูง (HIGH) รวม {kpis.highTotal.toLocaleString('en-US')} รายการ</div>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5">
          <div className="text-xs font-bold text-amber-800 flex items-center gap-1.5"><ShieldAlert size={14} /> รอตรวจ (OPEN)</div>
          <div className="text-2xl font-black text-amber-700 mt-1 tabular-nums">{kpis.open.toLocaleString('en-US')}</div>
          <div className="text-[11px] text-amber-800 mt-0.5">HIGH ค้าง <strong>{kpis.highOpen.toLocaleString('en-US')}</strong> รายการ</div>
        </div>
        <div className="rounded-xl border border-green-200 bg-green-50/80 p-3.5">
          <div className="text-xs font-bold text-green-800 flex items-center gap-1.5"><CheckCircle2 size={14} /> ตรวจแล้ว (ACK)</div>
          <div className="text-2xl font-black text-green-700 mt-1 tabular-nums">{kpis.ack.toLocaleString('en-US')}</div>
          <div className="text-[11px] text-green-800 mt-0.5">อัตราปิดงาน <strong>{kpis.ackRatePct.toFixed(1)}%</strong></div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="text-xs font-bold text-slate-700">สุทธิปฏิบัติการจริง</div>
          <div className="text-2xl font-black text-slate-900 mt-1 tabular-nums">{kpis.netOperationalTotal.toLocaleString('en-US')}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {kpis.excludedNoiseActive ? 'ซ่อนอยู่ ' : 'Noise (FP/Cutover) '}
            <strong>{kpis.noiseTotal.toLocaleString('en-US')}</strong>
            {' '}(FP {kpis.falsePositiveCount} · Cutover {kpis.cutoverCount})
          </div>
        </div>
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3.5">
          <div className="text-xs font-bold text-rose-800 flex items-center gap-1.5"><Clock size={14} /> ค้างเกิน 7 วัน</div>
          <div className="text-2xl font-black text-rose-700 mt-1 tabular-nums">{kpis.openOver7Days.toLocaleString('en-US')}</div>
          <div className="text-[11px] text-rose-800/80 mt-0.5">
            เฉลี่ยปิดงาน {kpis.avgAckHours == null ? '-' : `${kpis.avgAckHours.toFixed(1)} ชม.`} · เกิน 30 วัน {kpis.openOver30Days}
          </div>
        </div>
      </div>

      {/* Sub-Tabs + Print shortcut */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap rounded-xl bg-gray-100 p-1 gap-1">
          {[
            { id: 'overview', label: 'ภาพรวมผู้บริหาร' },
            { id: 'compliance', label: `จัดอันดับวินัยพนักงานขาย (Compliance)${rawLeaderboard.length > 0 ? ` (${rawLeaderboard.length})` : ''}` },
            { id: 'grouped', label: `ตารางจัดกลุ่ม (${groupedRows.length})` },
            { id: 'detail', label: `รายการละเอียดทั้งหมด (${(data.rows || []).length})` },
          ].map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as 'overview' | 'grouped' | 'compliance' | 'detail')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                tab === t.id ? 'bg-white text-[#0C447C] shadow-sm' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => openIncidentExecutivePrint(data, template, true)}
          className="px-3 py-1.5 rounded-lg bg-[#0C447C] hover:bg-[#093561] text-white text-xs font-bold inline-flex items-center gap-1.5"
        >
          <Printer size={14} /> พิมพ์รายงานผู้บริหาร (A4 แนวนอน)
        </button>
      </div>

      {tab === 'compliance' && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-black text-sm text-gray-800 flex items-center gap-1.5">
                <Award size={16} className="text-[#0C447C]" /> จัดอันดับวินัยพนักงานขาย (Compliance Leaderboard)
              </div>
              <div className="text-[11px] text-gray-500 mt-0.5">
                คลิกที่แถวพนักงานขายหรือตัวเลขช่องที่มีค่า เพื่อเปิดรายการเอกสารละเอียด (Drill-Down)
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-50 p-0.5">
                <button
                  type="button"
                  onClick={() => setComplianceSort('totalViolations')}
                  className={`px-2.5 py-1 rounded-md font-bold transition-colors ${
                    complianceSort === 'totalViolations' ? 'bg-[#0C447C] text-white' : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  เรียง: จำนวนผิดกฎ
                </button>
                <button
                  type="button"
                  onClick={() => setComplianceSort('violationRatePct')}
                  className={`px-2.5 py-1 rounded-md font-bold transition-colors ${
                    complianceSort === 'violationRatePct' ? 'bg-[#0C447C] text-white' : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  เรียง: อัตราผิดกฎ %
                </button>
              </div>
              <div className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-50 p-0.5">
                {[
                  { key: 'none', label: 'ซ่อนแนวโน้ม' },
                  { key: 'week', label: 'รายสัปดาห์' },
                  { key: 'month', label: 'รายเดือน' },
                ].map(opt => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setComplianceTrendMode(opt.key as 'none' | 'week' | 'month')}
                    className={`px-2.5 py-1 rounded-md font-bold transition-colors ${
                      complianceTrendMode === opt.key ? 'bg-white text-[#0C447C] shadow-xs' : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs min-w-[74rem]">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <th className="px-3 py-2 text-left">พนักงานขาย</th>
                  <th className="px-3 py-2 text-left">ภาค</th>
                  <th className="px-3 py-2 text-right">บิลทั้งหมด</th>
                  <th className="px-3 py-2 text-right">ผิดกฎรวม</th>
                  <th className="px-3 py-2 text-right">อัตราผิดกฎ (%)</th>
                  <th className="px-3 py-2 text-right">ข้อ 2 ไม่นัดรับ (ผิดกฎ)</th>
                  <th className="px-3 py-2 text-right">ข้อ 2 แก้ทันก่อนชั่ง</th>
                  <th className="px-3 py-2 text-right">ข้อ 3 &lt;15 นาที</th>
                  <th className="px-3 py-2 text-right">เปิดหลังเข้าชั่ง</th>
                  <th className="px-3 py-2 text-right">ร่างไม่ยืนยัน</th>
                  <th className="px-3 py-2 text-right">ราคาต่ำกว่าเกณฑ์</th>
                  {complianceTrendMode !== 'none' && (
                    <th className="px-3 py-2 text-left">
                      แนวโน้ม{complianceTrendMode === 'week' ? 'รายสัปดาห์' : 'รายเดือน'}
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {sortedLeaderboard.length === 0 ? (
                  <tr>
                    <td colSpan={complianceTrendMode !== 'none' ? 12 : 11} className="px-4 py-8 text-center text-gray-400">
                      ยังไม่มีข้อมูลจัดอันดับวินัยพนักงานขายในช่วงเวลานี้
                    </td>
                  </tr>
                ) : sortedLeaderboard.map((row, idx) => {
                  const trendItems = complianceTrendMode === 'week'
                    ? (row.byWeek || [])
                    : complianceTrendMode === 'month'
                      ? (row.byMonth || [])
                      : [];
                  const renderRuleCell = (
                    val: number,
                    ruleKey: string,
                    ruleLabel: string,
                    colorClass: string,
                  ) => (
                    <td
                      className={`px-3 py-2 text-right tabular-nums ${
                        val > 0 ? `${colorClass} font-bold underline decoration-dotted cursor-pointer hover:bg-blue-50` : 'text-gray-400'
                      }`}
                      onClick={e => {
                        if (val <= 0) return;
                        e.stopPropagation();
                        openDrilldown(row, ruleKey, ruleLabel, val);
                      }}
                    >
                      {val.toLocaleString('en-US')}
                    </td>
                  );

                  return (
                    <tr
                      key={`${row.empId ?? row.empCode ?? row.salesName}-${idx}`}
                      className="hover:bg-blue-50/40 cursor-pointer"
                      onClick={() => openDrilldown(row, 'all', 'ทั้งหมด', row.totalViolations)}
                    >
                      <td className="px-3 py-2 font-bold text-gray-900 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="text-[10px] font-mono text-gray-400 w-5">{idx + 1}.</span>
                          <span>{row.salesName || '-'}</span>
                          {row.empCode && (
                            <span className="text-[10px] font-mono text-gray-400 font-normal">({row.empCode})</span>
                          )}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-gray-600 whitespace-nowrap">{row.regionName || '-'}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-700">{row.totalBookings.toLocaleString('en-US')}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-black text-rose-700">{row.totalViolations.toLocaleString('en-US')}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        <span className={`inline-flex px-1.5 py-0.5 rounded text-[11px] font-bold ${
                          row.violationRatePct >= 20
                            ? 'bg-rose-100 text-rose-800'
                            : row.violationRatePct >= 10
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-emerald-50 text-emerald-700'
                        }`}>
                          {row.violationRatePct.toFixed(1)}%
                        </span>
                      </td>
                      {renderRuleCell(row.missingPickupViolationCount, 'missingPickupViolation', 'ข้อ 2 ไม่นัดรับ (ผิดกฎ)', 'text-rose-700')}
                      {renderRuleCell(row.missingPickupFixedInTimeCount, 'missingPickupFixed', 'ข้อ 2 แก้ทันก่อนชั่ง', 'text-emerald-700')}
                      {renderRuleCell(row.shortLeadTimeCount, 'shortLeadTime', 'ข้อ 3 <15 นาที', 'text-amber-700')}
                      {renderRuleCell(row.afterArrivalCount, 'afterArrival', 'เปิดหลังเข้าชั่ง', 'text-orange-700')}
                      {renderRuleCell(row.draftBypassCount, 'draftBypass', 'ร่างไม่ยืนยัน', 'text-rose-700')}
                      {renderRuleCell(row.priceViolationCount, 'priceViolation', 'ราคาต่ำกว่าเกณฑ์', 'text-indigo-700')}
                      {complianceTrendMode !== 'none' && (
                        <td className="px-3 py-2">
                          {trendItems.length === 0 ? (
                            <span className="text-gray-400">-</span>
                          ) : (
                            <div className="flex flex-wrap gap-1 max-w-xs">
                              {trendItems.slice(-6).map(ti => (
                                <span
                                  key={ti.key}
                                  className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 tabular-nums"
                                >
                                  <span>{ti.label}</span>
                                  <strong className={ti.count > 0 ? 'text-rose-700' : 'text-gray-400'}>{ti.count}</strong>
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'overview' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <HorizontalBarList title="Top ประเภทเหตุการณ์ผิดกฎ" rows={byType} barColor="#0C447C" />
            <HorizontalBarList title="Top พนักงานขายที่มีรายการ" rows={bySalesperson} barColor="#2563EB" />
          </div>
          <div className="rounded-xl border border-gray-200 bg-white overflow-x-auto">
            <div className="px-4 py-2.5 border-b border-gray-100 font-black text-sm text-gray-800">แนวโน้มรายเดือน</div>
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <th className="px-3 py-2 text-left">เดือน</th>
                  <th className="px-3 py-2 text-right">ทั้งหมด</th>
                  <th className="px-3 py-2 text-right">รอตรวจ</th>
                  <th className="px-3 py-2 text-right">ตรวจแล้ว</th>
                  <th className="px-3 py-2 text-right">HIGH</th>
                  <th className="px-3 py-2 text-right">ปฏิบัติการสุทธิ</th>
                  <th className="px-3 py-2 text-right">Noise (FP/Cutover)</th>
                  <th className="px-3 py-2 text-right">ปิดงาน (%)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {byMonth.length === 0 ? (
                  <tr><td colSpan={8} className="px-4 py-6 text-center text-gray-400">ไม่มีข้อมูล</td></tr>
                ) : byMonth.map(m => (
                  <tr key={m.key} className="hover:bg-blue-50/30">
                    <td className="px-3 py-2 font-bold text-gray-800">{m.label}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.total.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-amber-700 font-bold">{m.open.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-green-700 font-bold">{m.ack.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-rose-700">{m.highTotal.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.netOperationalTotal.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-500">{m.noiseTotal.toLocaleString('en-US')}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.ackRatePct.toFixed(1)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'grouped' && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-x-auto">
          <div className="px-4 py-2.5 border-b border-gray-100 font-black text-sm text-gray-800">
            สรุป{summary.groupByLabel || 'ตามประเภทเหตุการณ์'}
          </div>
          <table className="w-full text-xs">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left">กลุ่ม</th>
                <th className="px-3 py-2 text-right">ทั้งหมด</th>
                <th className="px-3 py-2 text-right">รอตรวจ</th>
                <th className="px-3 py-2 text-right">ตรวจแล้ว</th>
                <th className="px-3 py-2 text-right">HIGH ค้าง</th>
                <th className="px-3 py-2 text-right">ปฏิบัติการสุทธิ</th>
                <th className="px-3 py-2 text-right">Noise</th>
                <th className="px-3 py-2 text-right">ปิดงาน (%)</th>
                <th className="px-3 py-2 text-right">สัดส่วน (%)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {groupedRows.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-6 text-center text-gray-400">ไม่มีข้อมูล</td></tr>
              ) : groupedRows.map(g => (
                <tr key={g.key} className="hover:bg-blue-50/30">
                  <td className="px-3 py-2 font-medium text-gray-800">{g.label}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-bold">{g.total.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-amber-700 font-bold">{g.open.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-green-700">{g.ack.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-rose-700 font-bold">{g.highOpen.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{g.netOperationalTotal.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500">{g.noiseTotal.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{g.ackRatePct.toFixed(1)}%</td>
                  <td className="px-3 py-2 text-right tabular-nums">{g.sharePct.toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'detail' && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
            <span className="font-black text-sm text-gray-800">รายการละเอียดทั้งหมด ({filteredDetails.length})</span>
            <input
              value={detailSearch}
              onChange={e => setDetailSearch(e.target.value)}
              placeholder="กรองในตาราง (เลขเอกสาร, ลูกค้า, เรื่อง...)"
              className="h-8 px-3 rounded-lg border border-gray-200 text-xs w-64"
            />
          </div>
          <div className="overflow-x-auto max-h-[560px]">
            <table className="w-full text-xs min-w-[70rem]">
              <thead className="bg-gray-50 text-gray-600 sticky top-0">
                <tr>
                  <th className="px-3 py-2 text-left">เกิดเมื่อ</th>
                  <th className="px-3 py-2 text-left">ระดับ</th>
                  <th className="px-3 py-2 text-left">เรื่อง</th>
                  <th className="px-3 py-2 text-left">เอกสาร</th>
                  <th className="px-3 py-2 text-left">ลูกค้า</th>
                  <th className="px-3 py-2 text-left">พนักงานขาย</th>
                  <th className="px-3 py-2 text-left">ภาค/สายงาน</th>
                  <th className="px-3 py-2 text-left">สถานะ</th>
                  <th className="px-3 py-2 text-left">หมวด</th>
                  <th className="px-3 py-2 text-left">ผู้ตรวจ / ผลการตรวจ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredDetails.slice(0, 500).map((r, idx) => (
                  <tr key={String(r.Id ?? idx)} className="hover:bg-blue-50/30">
                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{r.OccurredAt ? formatThaiDate(String(r.OccurredAt), true) : '-'}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
                        r.Severity === 'HIGH' ? 'bg-rose-100 text-rose-800' :
                        r.Severity === 'WARN' ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'
                      }`}>{String(r.Severity || '-')}</span>
                    </td>
                    <td className="px-3 py-2 font-medium text-gray-800">{String(r.TypeLabel || r.IncidentType)}</td>
                    <td className="px-3 py-2 font-mono text-[#0C447C] whitespace-nowrap">{String(r.DocuNo || '-')}</td>
                    <td className="px-3 py-2 text-gray-700">{String(r.CustName || '-')}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-gray-700">{String(r.SalesName || '-')}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{String(r.RegionName || '-')}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className={`font-bold ${r.Status === 'ACK' ? 'text-green-700' : 'text-amber-700'}`}>
                        {String(r.StatusLabel || r.Status)}
                      </span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-gray-600">{String(r.AuditCategoryLabel || '-')}</td>
                    <td className="px-3 py-2 text-gray-600 max-w-xs truncate" title={String(r.AckNote || '')}>
                      {[r.AckByName, r.AckNote].filter(Boolean).join(': ') || '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filteredDetails.length > 500 && (
              <div className="px-4 py-2 text-xs text-gray-500 bg-gray-50 border-t">
                แสดง 500 จาก {filteredDetails.length} รายการ (กด Export Excel เพื่อดูครบทั้งหมด)
              </div>
            )}
          </div>
        </div>
      )}

      {drilldown && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-2 sm:p-4"
          onClick={() => setDrilldown(null)}
        >
          <div
            role="dialog"
            aria-label="รายละเอียดเหตุการณ์รายบุคคล"
            className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-gray-200 bg-slate-50">
              <div>
                <div className="font-black text-base text-[#0C447C]">
                  {drilldown.row.salesName || '-'} · {drilldown.ruleLabel}
                </div>
                <div className="text-xs text-gray-500 mt-0.5">
                  ภาค: {drilldown.row.regionName || '-'} · พบรายการละเอียด {drilldownRows.length} รายการ
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrilldown(null)}
                aria-label="ปิด"
                className="p-1 text-gray-500 hover:bg-gray-200 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-auto">
              <table className="w-full text-xs min-w-[54rem]">
                <thead className="bg-gray-50 text-gray-600 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left">DocuNo</th>
                    <th className="px-3 py-2 text-left">วันที่</th>
                    <th className="px-3 py-2 text-left">ลูกค้า</th>
                    <th className="px-3 py-2 text-left">ประเภทกฎ</th>
                    <th className="px-3 py-2 text-left">รายละเอียด</th>
                    <th className="px-3 py-2 text-left">ผลการตรวจ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {drilldownRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-gray-400">
                        ไม่พบเอกสารละเอียดที่ตรงกับเงื่อนไขนี้ในชุดข้อมูลปัจจุบัน
                      </td>
                    </tr>
                  ) : drilldownRows.map((r, idx) => (
                    <tr key={String(r.Id ?? idx)} className="hover:bg-blue-50/30">
                      <td className="px-3 py-2 font-mono font-bold text-[#0C447C] whitespace-nowrap">{String(r.DocuNo || '-')}</td>
                      <td className="px-3 py-2 whitespace-nowrap text-gray-600">{r.OccurredAt ? formatThaiDate(String(r.OccurredAt), true) : '-'}</td>
                      <td className="px-3 py-2 text-gray-700">{String(r.CustName || '-')}</td>
                      <td className="px-3 py-2 font-medium text-gray-800">{String(r.TypeLabel || r.IncidentType || '-')}</td>
                      <td className="px-3 py-2 text-gray-600">{String(r.Detail || '-')}</td>
                      <td className="px-3 py-2 text-gray-600">
                        {[r.StatusLabel || r.Status, r.AckByName, r.AckNote].filter(Boolean).join(' · ') || '-'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-5 py-3 border-t border-gray-100 bg-gray-50 flex justify-end">
              <button
                type="button"
                onClick={() => setDrilldown(null)}
                className="px-4 py-1.5 rounded-lg border border-gray-200 bg-white text-xs font-bold text-gray-700 hover:bg-gray-100"
              >
                ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
