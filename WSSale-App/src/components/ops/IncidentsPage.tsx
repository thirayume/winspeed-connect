import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BarChart3, Calendar, CheckCircle2, ChevronLeft, ChevronRight, Download, ExternalLink, PlayCircle, RefreshCw, Search, X } from 'lucide-react';
import {
  ackIncident,
  bulkAckIncidents,
  fetchBookingReconcilePreview,
  fetchEmployees,
  fetchIncident,
  fetchIncidentTypes,
  fetchIncidentsPaged,
  reconcileBookingSnapshot,
  runIncidentAutoVerify,
  shipSO,
  type BookingReconcilePreview,
  type IncidentDetail,
  type IncidentGroupSummaryItem,
  type IncidentRow,
  type IncidentType,
  type OriginSource,
  type ResolutionCode,
  type TriageTier,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { useSocketEvents } from '../../hooks/useSocket';
import { appAlert } from '../ui/AppAlert';
import { exportToCsv } from '../../utils/exportUtils';
import { formatThaiDate } from '../../utils/date';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';

const REVIEW_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];
const MANAGER_ROLES = ['MANAGER', 'C_LEVEL', 'ADMIN'];
const AUTO_VERIFY_ROLES = ['ADMIN', 'MANAGER'];
const SHIP_ROLES = ['WAREHOUSE', 'MANAGER', 'C_LEVEL', 'ADMIN'];
// the record did not close the bill by itself, so a person decides
const NEEDS_DECISION = ['WEIGHT_OUT_OF_TOLERANCE', 'PLATE_MISMATCH', 'SCALE_TONS_MISMATCH'];

const ORIGIN_META: Record<OriginSource, { label: string; className: string }> = {
  SALE_APP_UNCONFIRMED_DRAFT: { label: 'ร่าง Sale-App ไม่กดยืนยัน', className: 'bg-rose-100 text-rose-800 border-rose-200' },
  WINSPEED_DIRECT: { label: 'คีย์ตรง WinSpeed', className: 'bg-amber-100 text-amber-800 border-amber-200' },
  SALE_APP_CONFIRMED: { label: 'Sale-App ยืนยันแล้ว', className: 'bg-slate-100 text-slate-700 border-slate-200' },
};

const RESOLUTION_META: Record<ResolutionCode, { label: string; className: string }> = {
  RESOLVED_BEFORE_WEIGH: { label: 'แก้ทันก่อนชั่ง', className: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  AUTO_CONFIRMED_VIOLATION: { label: 'ยืนยันผิดกฎอัตโนมัติ', className: 'bg-orange-100 text-orange-800 border-orange-200' },
  AUTO_VERIFIED_DOC_FLOW: { label: 'เอกสารครบอัตโนมัติ', className: 'bg-sky-100 text-sky-800 border-sky-200' },
  AUTO_RECORDED_STAT: { label: 'บันทึกสถิติ', className: 'bg-slate-100 text-slate-700 border-slate-200' },
  FALSE_POSITIVE: { label: 'False Positive', className: 'bg-teal-100 text-teal-800 border-teal-200' },
  CUTOVER_LEGACY: { label: 'Cutover เดิม', className: 'bg-zinc-200 text-zinc-800 border-zinc-300' },
  CANCELLED_DOC: { label: 'ยกเลิกก่อนชั่ง', className: 'bg-gray-100 text-gray-700 border-gray-200' },
  MANUAL_ACK: { label: 'ตรวจแล้วโดยคน', className: 'bg-indigo-100 text-indigo-800 border-indigo-200' },
  COMPLETED_HISTORY: { label: 'ประวัติที่จบแล้ว', className: 'bg-gray-100 text-gray-600 border-gray-200' },
};

function OriginBadge({ origin }: { origin?: OriginSource | null }) {
  if (!origin || !ORIGIN_META[origin]) return null;
  const meta = ORIGIN_META[origin];
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${meta.className}`}>
      {meta.label}
    </span>
  );
}

function ResolutionBadge({ code }: { code?: ResolutionCode | null }) {
  if (!code || !RESOLUTION_META[code]) return null;
  const meta = RESOLUTION_META[code];
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${meta.className}`}>
      {meta.label}
    </span>
  );
}

const when = (v?: string | null) => (v ? formatThaiDate(v, true) : '-');

export function IncidentsPage() {
  const role = useAuthStore(s => s.user?.role) || '';
  const canReview = REVIEW_ROLES.includes(role);
  const canRunAutoVerify = AUTO_VERIFY_ROLES.includes(role);
  const [rows, setRows] = useState<IncidentRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [countsByStatus, setCountsByStatus] = useState({ open: 0, ack: 0, total: 0 });
  const [countsByTier, setCountsByTier] = useState({ manualOpen: 0, autoOpen: 0, statTotal: 0, allOpen: 0 });
  const [groupSummary, setGroupSummary] = useState<IncidentGroupSummaryItem[]>([]);
  const [page, setPage] = useState(1);
  const pageSize = 200;
  const [types, setTypes] = useState<IncidentType[]>([]);
  const [salesOptions, setSalesOptions] = useState<Array<{ empId: string; label: string }>>([]);
  const [tier, setTier] = useState<'' | TriageTier>('MANUAL_REVIEW');
  const [status, setStatus] = useState('OPEN');
  const [type, setType] = useState('');
  const [severity, setSeverity] = useState('');
  const [originSource, setOriginSource] = useState<'' | OriginSource>('');
  const [resolutionCodeFilter, setResolutionCodeFilter] = useState<'' | ResolutionCode>('');
  const [sales, setSales] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [autoVerifyRunning, setAutoVerifyRunning] = useState(false);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [note, setNote] = useState('');
  const [manual, setManual] = useState({ gross: '', tare: '', reason: '', photo: '' });
  const [message, setMessage] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkNote, setBulkNote] = useState('');
  const [bulkError, setBulkError] = useState('');
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [bulkResolutionCode, setBulkResolutionCode] = useState<'MANUAL_ACK' | 'FALSE_POSITIVE' | 'CUTOVER_LEGACY'>('MANUAL_ACK');
  const [bulkSelectAllByType, setBulkSelectAllByType] = useState<{ type: string; label: string; count: number } | null>(null);
  const [reconcilePreview, setReconcilePreview] = useState<BookingReconcilePreview | null>(null);
  const [reconcileLoading, setReconcileLoading] = useState(false);
  const [reconcileSubmitting, setReconcileSubmitting] = useState(false);
  const [reconcileReason, setReconcileReason] = useState('');
  const [reconcileError, setReconcileError] = useState('');
  const [reconcileOverrides, setReconcileOverrides] = useState<Record<number, { mode: 'POOL' | 'CASH'; sellingPrice?: number }>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetchIncidentsPaged({
        tier: tier || undefined,
        status: status || undefined,
        type: type || undefined,
        severity: severity || undefined,
        originSource: originSource || undefined,
        resolutionCode: resolutionCodeFilter || undefined,
        sales: sales || undefined,
        from: from || undefined,
        to: to || undefined,
        search: search.trim() || undefined,
        page,
        limit: pageSize,
      });
      setRows(resp.rows || []);
      setTotalCount(Number(resp.totalCount || 0));
      setCountsByStatus(resp.countsByStatus || { open: 0, ack: 0, total: 0 });
      if (resp.countsByTier) {
        setCountsByTier(resp.countsByTier);
      }
      setGroupSummary(Array.isArray(resp.groupSummary) ? resp.groupSummary : []);
      setSelectedIds(new Set());
    } catch (e) {
      setMessage((e as Error).message);
    }
    setLoading(false);
  }, [tier, status, type, severity, originSource, resolutionCodeFilter, sales, from, to, search, page]);

  useEffect(() => {
    fetchIncidentTypes().then(setTypes).catch(console.error);
    fetchEmployees()
      .then(list => setSalesOptions(
        list
          .filter(e => e.EmpID)
          .map(e => ({ empId: String(e.EmpID), label: String((e as unknown as { EmpName?: string }).EmpName || e.EmpCode || e.EmpID).trim() }))
          .sort((a, b) => a.label.localeCompare(b.label, 'th'))
      ))
      .catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [tier, status, type, severity, originSource, resolutionCodeFilter, sales, from, to, search]);

  useSocketEvents(
    ['incident_updated', 'incident_weekly_alert'],
    load,
    { minJitterMs: 1000, maxJitterMs: 2500 },
  );

  const visibleGroupSummary = useMemo(() => {
    const byTier = tier ? groupSummary.filter(g => g.triageTier === tier) : groupSummary;
    const filtered = status === 'OPEN'
      ? byTier.filter(g => g.openCount > 0 || g.type === type)
      : byTier.filter(g => g.totalCount > 0 || g.type === type);
    return [...filtered].sort((a, b) => b.openCount - a.openCount || b.totalCount - a.totalCount);
  }, [groupSummary, tier, status, type]);

  const typeSelectOptions = useMemo<SearchableSelectOption[]>(() => {
    const scoped = tier ? types.filter(t => !t.triageTier || t.triageTier === tier) : types;
    return [
      { value: '', label: 'ทุกเรื่อง' },
      ...scoped.map(t => ({ value: t.type, label: t.label })),
    ];
  }, [types, tier]);

  const salesSelectOptions = useMemo<SearchableSelectOption[]>(() => [
    { value: '', label: 'พนักงานขายทั้งหมด' },
    ...salesOptions.map(s => ({ value: s.empId, label: s.label })),
  ], [salesOptions]);

  const hasActiveFilters = Boolean(from || to || severity || originSource || resolutionCodeFilter || sales || type || search);

  const switchTierTab = (nextTier: '' | TriageTier) => {
    setTier(nextTier);
    setType('');
    setPage(1);
    if (nextTier === 'MANUAL_REVIEW') setStatus('OPEN');
    else setStatus('');
  };

  async function handleRunAutoVerify() {
    if (autoVerifyRunning) return;
    setAutoVerifyRunning(true);
    try {
      const res = await runIncidentAutoVerify(false);
      const byRuleText = Object.entries(res.autoVerify?.byRule || {})
        .filter(([, cnt]) => cnt > 0)
        .map(([k, cnt]) => `- ${k}: ${cnt}`)
        .join('\n');
      const checked = res.autoVerify?.checked ?? 0;
      const closedCount = res.autoVerify?.closedCount ?? 0;
      const remaining = Math.max(0, checked - closedCount);
      const lines = [
        `รัน Auto-Verify เรียบร้อยแล้ว`,
        `ตรวจสอบเงื่อนไข: ${checked} รายการ · ปิดอัตโนมัติได้: ${closedCount} รายการ`,
        ...(remaining > 0
          ? [`ยังไม่ครบเงื่อนไขปิดอัตโนมัติ: ${remaining} รายการ (รอเอกสารครบ Flow: AI / 104 / 116 / 107 หรือรอกำหนดวันนัดรับก่อนเข้าชั่ง)`]
          : []),
        `ซ่อม SOID ว่าง: ${res.repairedNullSoid ?? 0} · ลบซ้ำ: ${res.dedupedDuplicates ?? 0}`,
        `ปรับ FP 990000005: ${res.reclassifiedFalsePositive990000005 ?? 0} · เติม Origin: ${res.backfilledOriginSource ?? 0}`,
        ...(byRuleText ? [`\nแยกตามกฎ:\n${byRuleText}`] : []),
      ];
      await appAlert(lines.join('\n'), 'success');
      await load();
    } catch (e) {
      await appAlert((e as Error).message || 'รัน Auto-Verify ไม่สำเร็จ', 'error');
    } finally {
      setAutoVerifyRunning(false);
    }
  }

  const selectableRows = useMemo(
    () => rows.filter(r => r.Status === 'OPEN' && r.IncidentType !== 'BOOKING_CHANGED_IN_WINSPEED'),
    [rows],
  );
  const allOnPageSelected = selectableRows.length > 0 && selectableRows.every(r => selectedIds.has(r.Id));

  function toggleRow(id: number) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllOnPage() {
    if (allOnPageSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(selectableRows.map(r => r.Id)));
    }
  }

  const selectedBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (selectedIds.has(r.Id)) {
        counts.set(r.TypeLabel, (counts.get(r.TypeLabel) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [rows, selectedIds]);

  async function submitBulkAck() {
    const clean = bulkNote.trim();
    if (clean.length < 5) {
      setBulkError('กรุณาระบุผลการตรวจสอบอย่างน้อย 5 ตัวอักษร');
      return;
    }
    setBulkError('');
    setBulkSubmitting(true);
    try {
      const res = bulkSelectAllByType
        ? await bulkAckIncidents([], clean, {
          resolutionCode: bulkResolutionCode,
          selectAllByType: true,
          incidentType: bulkSelectAllByType.type,
        })
        : await bulkAckIncidents([...selectedIds], clean, {
          resolutionCode: bulkResolutionCode,
        });
      setBulkModalOpen(false);
      setBulkNote('');
      setBulkSelectAllByType(null);
      setBulkResolutionCode('MANUAL_ACK');
      setSelectedIds(new Set());
      const extra = res.skippedReconcileRequired > 0
        ? ` (ข้ามเคสแก้ใน WinSpeed ${res.skippedReconcileRequired} รายการ)`
        : '';
      setMessage(`ตรวจรับแบบกลุ่มสำเร็จ ${res.ackedCount} รายการ${extra}`);
      await load();
    } catch (e) {
      setBulkError((e as Error).message);
    } finally {
      setBulkSubmitting(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const startIdx = totalCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(totalCount, page * pageSize);

  async function open(id: number) {
    setMessage(''); setNote(''); setManual({ gross: '', tare: '', reason: '', photo: '' });
    try { setDetail(await fetchIncident(id)); } catch (e) { setMessage((e as Error).message); }
  }

  async function ack() {
    if (!detail) return;
    try { await ackIncident(detail.Id, note.trim()); setDetail(null); await load(); }
    catch (e) { setMessage((e as Error).message); }
  }

  async function confirmFromScale() {
    if (!detail?.SOID) return;
    try { await shipSO(detail.SOID); setMessage('บันทึกส่งออกตามบันทึกชั่งแล้ว'); await open(detail.Id); }
    catch (e) { setMessage((e as Error).message); }
  }

  async function shipByHand() {
    if (!detail?.SOID) return;
    try {
      await shipSO(detail.SOID, Number(manual.gross), {
        tareKg: Number(manual.tare), overrideReason: manual.reason.trim(), evidencePhotoUrl: manual.photo.trim(),
      });
      setMessage('บันทึกน้ำหนักด้วยตนเองแล้ว');
      await open(detail.Id);
    } catch (e) { setMessage((e as Error).message); }
  }

  async function openReconcile(soId: number) {
    setReconcileError('');
    setReconcileReason('');
    setReconcileOverrides({});
    setReconcileLoading(true);
    try {
      const preview = await fetchBookingReconcilePreview(soId);
      setReconcilePreview(preview);
    } catch (e) {
      setMessage((e as Error).message);
      setReconcilePreview(null);
    } finally {
      setReconcileLoading(false);
    }
  }

  async function submitReconcile() {
    if (!reconcilePreview) return;
    const cleanReason = reconcileReason.trim();
    if (cleanReason.length < 3) {
      setReconcileError('กรุณาระบุเหตุผลการซิงค์/ตรึง Snapshot อย่างน้อย 3 ตัวอักษร');
      return;
    }
    setReconcileError('');
    setReconcileSubmitting(true);
    try {
      const result = await reconcileBookingSnapshot(reconcilePreview.booking.soId, {
        reason: cleanReason,
        lineOverrides: reconcileOverrides,
      });
      setReconcilePreview(null);
      setDetail(null);
      setMessage(
        `ซิงค์/ตรึง Snapshot สำเร็จ (${result.docuNo}: Rev ${result.priorSnapshotRevision ?? '-'} → Rev ${result.newSnapshotRevision ?? '-'} · ปิดเหตุการณ์ ${result.ackedIncidentIds.length} รายการ)`
      );
      await load();
    } catch (e) {
      setReconcileError((e as Error).message);
    } finally {
      setReconcileSubmitting(false);
    }
  }

  const exportRows = () => exportToCsv('RuleIncidents', [
    { key: 'OccurredAt', label: 'เกิดเมื่อ', formatter: (v: string) => when(v) },
    { key: 'TypeLabel', label: 'เรื่อง' },
    { key: 'DocuNo', label: 'เอกสาร' },
    { key: 'CustName', label: 'ลูกค้า' },
    { key: 'SalesName', label: 'พนักงานขาย' },
    { key: 'Detail', label: 'รายละเอียด' },
    { key: 'Status', label: 'สถานะ', formatter: (v: string) => (v === 'ACK' ? 'ตรวจแล้ว' : 'รอตรวจ') },
    { key: 'AckByName', label: 'ผู้ตรวจ' },
    { key: 'AckNote', label: 'ผลการตรวจ' },
  ], rows);

  return (
    <div className="h-full flex flex-col" style={{ background: '#F1EFE8' }}>
      <div className="px-4 py-2.5 sm:px-6 border-b border-gray-200 bg-white flex flex-col md:flex-row md:items-center md:justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-lg sm:text-xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
            <AlertTriangle className="w-5 h-5 shrink-0" /> เหตุการณ์ผิดกฎ
          </h1>
          <p className="text-[11px] text-gray-500 mt-0.5 truncate">งานที่ไม่เป็นไปตามขั้นตอน ไม่ได้หยุดงาน แต่บันทึกไว้เพื่อตรวจสอบและป้องกัน</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {canRunAutoVerify && (
            <button
              type="button"
              disabled={autoVerifyRunning}
              onClick={handleRunAutoVerify}
              className="h-9 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
            >
              <PlayCircle size={14} className={autoVerifyRunning ? 'animate-spin' : ''} />
              {autoVerifyRunning ? 'กำลังรัน...' : 'รัน Auto-Verify'}
            </button>
          )}
          <button
            type="button"
            onClick={() => useAppStore.getState().navigate('reports', { reportKey: 'rule-incidents' })}
            className="h-9 px-3 rounded-lg bg-[#0C447C] hover:bg-[#093561] text-white text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <BarChart3 size={14} /> รายงานผู้บริหาร
          </button>
          <button
            type="button"
            onClick={exportRows}
            disabled={!rows.length}
            className="h-9 px-3 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-xs font-bold text-[#0C447C] inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
          >
            <Download size={14} /> Export
          </button>
          <button
            type="button"
            onClick={load}
            aria-label="รีเฟรช"
            title="รีเฟรช"
            className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white hover:bg-gray-50"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin text-gray-400' : 'text-gray-600'} />
          </button>
        </div>
      </div>

      {/* Compact Unified Filter Card */}
      <div className="bg-white border-b border-gray-200 px-4 py-2.5 sm:px-6 space-y-2 shadow-xs">
        {/* Row 1: Triage Tier Tabs + Inline Pagination */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'MANUAL_REVIEW' as const, label: 'รอตรวจรับรอง (Tier 1)', count: countsByTier.manualOpen, activeCls: 'bg-[#0C447C] text-white border-[#0C447C]', badgeCls: 'bg-white/20 text-white', idleBadgeCls: 'bg-rose-100 text-rose-800' },
              { id: 'AUTO_VERIFY' as const, label: 'ตรวจอัตโนมัติ (Tier 2)', count: countsByTier.autoOpen, activeCls: 'bg-sky-700 text-white border-sky-700', badgeCls: 'bg-white/20 text-white', idleBadgeCls: 'bg-sky-100 text-sky-800' },
              { id: 'STAT_ONLY' as const, label: 'บันทึกสถิติ (Tier 3)', count: countsByTier.statTotal, activeCls: 'bg-slate-700 text-white border-slate-700', badgeCls: 'bg-white/20 text-white', idleBadgeCls: 'bg-slate-200 text-slate-700' },
              { id: '' as const, label: 'ทั้งหมด (ค้าง)', count: countsByTier.allOpen, activeCls: 'bg-gray-900 text-white border-gray-900', badgeCls: 'bg-white/20 text-white', idleBadgeCls: 'bg-gray-200 text-gray-700' },
            ].map(t => {
              const isActive = tier === t.id;
              return (
                <button
                  key={t.id || 'ALL'}
                  type="button"
                  onClick={() => switchTierTab(t.id)}
                  className={`h-8 inline-flex items-center gap-1.5 px-2.5 rounded-lg border text-xs font-bold transition-colors whitespace-nowrap ${
                    isActive ? t.activeCls : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <span>{t.label}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-black tabular-nums leading-none ${isActive ? t.badgeCls : t.idleBadgeCls}`}>
                    {Number(t.count || 0).toLocaleString('en-US')}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2 text-xs text-gray-600 shrink-0">
            <span className="tabular-nums whitespace-nowrap">แสดง <strong>{startIdx}–{endIdx}</strong> / <strong>{totalCount.toLocaleString('en-US')}</strong> รายการ</span>
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage(p => Math.max(1, p - 1))}
                className="h-7 w-7 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 inline-flex items-center justify-center disabled:opacity-40"
                aria-label="หน้าก่อนหน้า"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="px-1.5 tabular-nums font-bold whitespace-nowrap">{page} / {totalPages}</span>
              <button
                type="button"
                disabled={page >= totalPages || loading}
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                className="h-7 w-7 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 inline-flex items-center justify-center disabled:opacity-40"
                aria-label="หน้าถัดไป"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* Row 2: Compact Rule-Type Group Summary Pills (only open/active when status=OPEN) */}
        {visibleGroupSummary.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-gray-100">
            {visibleGroupSummary.map(g => {
              const isActive = type === g.type;
              const isBatchable = canReview && g.openCount > 0 && g.type !== 'BOOKING_CHANGED_IN_WINSPEED';
              const isStatTier = g.triageTier === 'STAT_ONLY';
              return (
                <div
                  key={g.type}
                  className={`inline-flex items-center rounded-lg border text-xs overflow-hidden max-w-full ${
                    isActive ? 'border-[#0C447C] bg-blue-50' : 'border-gray-200 bg-gray-50/70'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setType(isActive ? '' : g.type)}
                    title={g.label}
                    className={`px-2 py-1 inline-flex items-center gap-1.5 font-medium hover:bg-blue-50/80 min-w-0 ${
                      isActive ? 'text-[#0C447C] font-bold' : 'text-gray-700'
                    }`}
                  >
                    <span className="max-w-[20rem] sm:max-w-[26rem] truncate">{g.label}</span>
                    {isStatTier ? (
                      <span className="tabular-nums font-bold text-slate-600 shrink-0">{g.totalCount}</span>
                    ) : (
                      <span className="inline-flex items-center gap-0.5 shrink-0 tabular-nums">
                        <span className={`font-bold ${g.openCount > 0 ? 'text-amber-700' : 'text-gray-400'}`}>{g.openCount}</span>
                        <span className="text-gray-400">/ {g.totalCount}</span>
                      </span>
                    )}
                  </button>
                  {isBatchable && (
                    <button
                      type="button"
                      onClick={() => {
                        setBulkError('');
                        setBulkNote('');
                        setBulkResolutionCode('MANUAL_ACK');
                        setBulkSelectAllByType({ type: g.type, label: g.label, count: g.openCount });
                        setBulkModalOpen(true);
                      }}
                      className="px-2 py-1 border-l border-gray-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-bold whitespace-nowrap shrink-0"
                      title={`ตรวจรับทั้งกลุ่ม ${g.label}`}
                    >
                      เลือกทั้งกลุ่ม (Batch)
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Row 3: Compact Standard Controls (flex-wrap, all h-9 rounded-lg border-gray-300 text-xs) */}
        <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-gray-100">
          <select
            value={status}
            onChange={e => setStatus(e.target.value)}
            aria-label="สถานะ"
            className="h-9 rounded-lg border border-gray-300 bg-white px-2.5 text-xs font-medium text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
          >
            <option value="OPEN">รอตรวจ ({countsByStatus.open})</option>
            <option value="ACK">ตรวจแล้ว ({countsByStatus.ack})</option>
            <option value="">ทั้งหมด ({countsByStatus.total})</option>
          </select>

          <SearchableSelect
            options={typeSelectOptions}
            value={type}
            onChange={val => setType(val)}
            placeholder="ทุกเรื่อง"
            searchPlaceholder="ค้นหาเรื่อง..."
            allowClear
            ariaLabel="เรื่อง"
            className="w-56 sm:w-64 [&>button]:h-9"
            dropdownClassName="w-80 sm:w-96"
          />

          <select
            value={severity}
            onChange={e => setSeverity(e.target.value)}
            aria-label="ระดับความรุนแรง"
            className="h-9 rounded-lg border border-gray-300 bg-white px-2.5 text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
          >
            <option value="">ทุกระดับ</option>
            <option value="CRITICAL">วิกฤต (CRITICAL)</option>
            <option value="HIGH">สูง (HIGH)</option>
            <option value="WARN">เตือน (WARN)</option>
            <option value="INFO">แจ้งทราบ (INFO)</option>
          </select>

          <select
            value={originSource}
            onChange={e => setOriginSource(e.target.value as '' | OriginSource)}
            aria-label="แหล่งที่มา"
            className="h-9 rounded-lg border border-gray-300 bg-white px-2.5 text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
          >
            <option value="">ทุกแหล่งที่มา</option>
            <option value="SALE_APP_CONFIRMED">Sale-App ยืนยันแล้ว</option>
            <option value="SALE_APP_UNCONFIRMED_DRAFT">ร่าง Sale-App ไม่กดยืนยัน</option>
            <option value="WINSPEED_DIRECT">คีย์ตรง WinSpeed</option>
          </select>

          <select
            value={resolutionCodeFilter}
            onChange={e => setResolutionCodeFilter(e.target.value as '' | ResolutionCode)}
            aria-label="ผลการปิดรายการ"
            className="h-9 rounded-lg border border-gray-300 bg-white px-2.5 text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
          >
            <option value="">ทุกผลการปิด</option>
            {(Object.keys(RESOLUTION_META) as ResolutionCode[]).map(k => (
              <option key={k} value={k}>{RESOLUTION_META[k].label}</option>
            ))}
          </select>

          <SearchableSelect
            options={salesSelectOptions}
            value={sales}
            onChange={val => setSales(val)}
            placeholder="พนักงานขายทั้งหมด"
            searchPlaceholder="ค้นหาพนักงานขาย..."
            allowClear
            ariaLabel="พนักงานขาย"
            className="w-48 [&>button]:h-9"
          />

          {/* Unified Compact Date Range (AccountingPage standard) */}
          <div className="inline-flex items-center gap-1.5 h-9 rounded-lg border border-gray-300 bg-white px-2.5 shrink-0 focus-within:ring-2 focus-within:ring-[#0C447C]/25 focus-within:border-[#0C447C]">
            <Calendar size={13} className="text-gray-400 shrink-0" />
            <div className="w-[7.75rem]">
              <ThaiDatePicker
                value={from}
                onChange={setFrom}
                placeholder="จากวันที่"
                ariaLabel="จากวันที่"
                className="w-full border-0 bg-transparent py-1 text-xs text-gray-800 focus:outline-none"
              />
            </div>
            <span className="text-gray-400 text-xs shrink-0">–</span>
            <div className="w-[7.75rem]">
              <ThaiDatePicker
                value={to}
                onChange={setTo}
                placeholder="ถึงวันที่"
                ariaLabel="ถึงวันที่"
                className="w-full border-0 bg-transparent py-1 text-xs text-gray-800 focus:outline-none"
              />
            </div>
          </div>

          <div className="relative flex-1 min-w-[14rem]">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="ค้นหาเลขเอกสาร ลูกค้า พนักงาน หรือรายละเอียด"
              aria-label="ค้นหาเหตุการณ์"
              className="h-9 w-full rounded-lg border border-gray-300 bg-white pl-8 pr-3 text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
            />
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                setFrom(''); setTo(''); setSeverity(''); setOriginSource('');
                setResolutionCodeFilter(''); setSales(''); setType(''); setSearch('');
              }}
              className="h-9 px-2.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-xs font-medium text-gray-600 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <X size={13} /> ล้างตัวกรอง
            </button>
          )}
        </div>
      </div>

      {canReview && selectedIds.size > 0 && (
        <div className="mx-4 sm:mx-6 mt-2 rounded-lg bg-blue-50 border border-blue-200 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-bold text-[#0C447C]">
            เลือกแล้ว {selectedIds.size} รายการ
            <span className="ml-2 text-xs font-normal text-blue-800">(เคสแก้ใบจองใน WinSpeed จะไม่ถูกเลือก ต้องกดซิงค์ Snapshot รายใบ)</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="px-3 py-1.5 rounded-lg border border-blue-200 bg-white text-xs font-bold text-gray-700"
            >
              ยกเลิกการเลือก
            </button>
            <button
              type="button"
              data-testid="open-bulk-ack-btn"
              onClick={() => {
                setBulkError('');
                setBulkNote('');
                setBulkResolutionCode('MANUAL_ACK');
                setBulkSelectAllByType(null);
                setBulkModalOpen(true);
              }}
              className="px-3 py-1.5 rounded-lg bg-green-700 hover:bg-green-800 text-white text-xs font-bold"
            >
              ตรวจรับที่เลือก ({selectedIds.size})
            </button>
          </div>
        </div>
      )}

      {message && !detail && <div className="mx-4 sm:mx-6 mb-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">{message}</div>}

      <div className="flex-1 overflow-auto px-4 sm:px-6 py-2.5">
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-x-auto">
          <table className="w-full text-sm min-w-[56rem]">
            <thead className="bg-gray-50 text-gray-500 text-xs text-left whitespace-nowrap">
              <tr>
                {canReview && (
                  <th className="px-3 py-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="เลือกทั้งหมดในหน้านี้"
                      checked={allOnPageSelected}
                      disabled={!selectableRows.length}
                      onChange={toggleAllOnPage}
                    />
                  </th>
                )}
                <th className="px-3 py-2">เกิดเมื่อ</th><th className="px-3 py-2">ระดับ</th><th className="px-3 py-2">เรื่อง</th><th className="px-3 py-2">เอกสาร</th>
                <th className="px-3 py-2">ลูกค้า</th><th className="px-3 py-2">พนักงานขาย</th><th className="px-3 py-2">รายละเอียด</th><th className="px-3 py-2">สถานะ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.length === 0 && <tr><td colSpan={canReview ? 9 : 8} className="px-4 py-10 text-center text-gray-400">{loading ? 'กำลังโหลด...' : 'ไม่มีรายการ'}</td></tr>}
              {rows.map(r => {
                const isReconcileOnly = r.IncidentType === 'BOOKING_CHANGED_IN_WINSPEED';
                const canSelect = canReview && r.Status === 'OPEN' && !isReconcileOnly;
                return (
                <tr key={r.Id} data-testid={`incident-${r.Id}`} onClick={() => open(r.Id)} className="cursor-pointer hover:bg-blue-50/40">
                  {canReview && (
                    <td className="px-3 py-2" onClick={e => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`เลือกเหตุการณ์ ${r.Id}`}
                        checked={selectedIds.has(r.Id)}
                        disabled={!canSelect}
                        title={isReconcileOnly ? 'ต้องซิงค์/ตรึง Snapshot ในรายละเอียด' : undefined}
                        onChange={() => toggleRow(r.Id)}
                      />
                    </td>
                  )}
                  <td className="px-3 py-2 whitespace-nowrap text-gray-600">{when(r.OccurredAt)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                      r.Severity === 'CRITICAL' ? 'bg-red-600 text-white ring-1 ring-red-700' :
                      r.Severity === 'HIGH' ? 'bg-rose-100 text-rose-800' :
                      r.Severity === 'WARN' ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'
                    }`}>{r.Severity}</span>
                  </td>
                  <td className="px-3 py-2 font-medium text-gray-800">
                    <div>
                      {r.TypeLabel || (
                        r.IncidentType === 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL'
                          ? 'ใบเบิกของแถม (SP*) ใน WinSpeed คีย์สินค้าผิดหมวด (ไม่ใช่ 1005)'
                          : r.IncidentType === 'GIVEAWAY_IC_OVER_QUOTA'
                            ? 'ใบเบิกของแถม IC เกินโควต้า (พักยอด)'
                            : r.IncidentType
                      )}
                    </div>
                    {(r.OriginSource || r.ResolutionCode || r.IncidentType === 'GIVEAWAY_IC_OVER_QUOTA' || r.IncidentType === 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL') && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {(r.IncidentType === 'GIVEAWAY_IC_OVER_QUOTA' || r.IncidentType === 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL') && (
                          <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                            r.IncidentType === 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL'
                              ? 'bg-red-50 text-red-800 border-red-300'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}>
                            MANUAL_REVIEW
                          </span>
                        )}
                        <OriginBadge origin={r.OriginSource} />
                        <ResolutionBadge code={r.ResolutionCode} />
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-[#0C447C] whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span>{r.SourceHidden ? 'ซ่อนข้อมูลต้นทาง' : (r.DocuNo || '-')}</span>
                      {r.SOID && !r.SourceHidden && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            if (r.SOID != null) {
                              useAppStore.getState().navigate('sales', { soId: r.SOID });
                            }
                          }}
                          title="เปิดบิลในหน้าขาย"
                          className="p-0.5 rounded hover:bg-blue-100 text-[#0C447C]"
                        >
                          <ExternalLink size={12} />
                        </button>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-gray-700">{r.CustName || '-'}</td>
                  <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{r.SalesName || '-'}</td>
                  <td className="px-3 py-2 text-gray-600">{r.Detail || '-'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {r.Status === 'ACK'
                      ? <span className="inline-flex items-center gap-1 text-xs font-bold text-green-700"><CheckCircle2 size={13} /> ตรวจแล้ว</span>
                      : <span className="text-xs font-bold text-amber-700">รอตรวจ</span>}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {bulkModalOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4" onClick={() => { if (!bulkSubmitting) { setBulkModalOpen(false); setBulkSelectAllByType(null); } }}>
          <div role="dialog" aria-label="ยืนยันตรวจรับเหตุการณ์แบบกลุ่ม" className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-5 space-y-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between">
              <div>
                <div className="text-base font-black text-gray-900">
                  {bulkSelectAllByType
                    ? `ยืนยันตรวจรับทั้งกลุ่ม "${bulkSelectAllByType.label}" (${bulkSelectAllByType.count} รายการ)`
                    : `ยืนยันตรวจรับพร้อมกัน ${selectedIds.size} รายการ`}
                </div>
                <div className="text-xs text-gray-500 mt-0.5">ระบบจะบันทึก ChangeEvent ตรวจสอบย้อนหลังได้ทุกรายการ</div>
              </div>
              <button type="button" onClick={() => { if (!bulkSubmitting) { setBulkModalOpen(false); setBulkSelectAllByType(null); } }} aria-label="ปิด" className="p-1 text-gray-500 hover:bg-gray-100 rounded-lg"><X size={18} /></button>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 max-h-40 overflow-auto space-y-1 text-xs">
              {bulkSelectAllByType ? (
                <div className="flex justify-between gap-2">
                  <span className="text-gray-700 font-semibold">{bulkSelectAllByType.label}</span>
                  <strong className="tabular-nums text-[#0C447C]">{bulkSelectAllByType.count} รายการ (ทั้งกลุ่ม OPEN)</strong>
                </div>
              ) : selectedBreakdown.map(([label, cnt]) => (
                <div key={label} className="flex justify-between gap-2">
                  <span className="text-gray-700">{label}</span>
                  <strong className="tabular-nums text-[#0C447C]">{cnt} รายการ</strong>
                </div>
              ))}
            </div>
            <label className="text-xs font-bold text-gray-700 block">
              ประเภทผลการปิดรายการ (Disposition)
              <select
                value={bulkResolutionCode}
                onChange={e => setBulkResolutionCode(e.target.value as 'MANUAL_ACK' | 'FALSE_POSITIVE' | 'CUTOVER_LEGACY')}
                className="mt-1 h-9 w-full rounded-lg border border-gray-300 bg-white px-2.5 text-xs font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
              >
                <option value="MANUAL_ACK">ตรวจรับรองปกติ [MANUAL_ACK]</option>
                <option value="FALSE_POSITIVE">False Positive [FALSE_POSITIVE]</option>
                <option value="CUTOVER_LEGACY">Cutover Legacy [CUTOVER_LEGACY]</option>
              </select>
            </label>
            <label className="text-xs font-bold text-gray-700 block">
              เหตุผล/ผลการตรวจสอบ (บังคับอย่างน้อย 5 ตัวอักษร)
              <textarea
                value={bulkNote}
                onChange={e => setBulkNote(e.target.value)}
                rows={3}
                placeholder="เช่น ตรวจสอบย้อนหลังเรียบร้อยแล้ว เอกสารส่งมอบจบครบถ้วน"
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-xs font-normal text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
              />
            </label>
            {bulkError && <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-800">{bulkError}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={bulkSubmitting} onClick={() => { setBulkModalOpen(false); setBulkSelectAllByType(null); }} className="px-4 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-700">ยกเลิก</button>
              <button
                type="button"
                disabled={bulkSubmitting}
                data-testid="confirm-bulk-ack-btn"
                onClick={submitBulkAck}
                className="px-4 py-2 rounded-xl bg-green-700 hover:bg-green-800 text-white text-xs font-bold disabled:opacity-50"
              >
                {bulkSubmitting
                  ? 'กำลังบันทึก...'
                  : bulkSelectAllByType
                    ? `ยืนยันตรวจรับทั้งกลุ่ม (${bulkSelectAllByType.count} รายการ)`
                    : `ยืนยันตรวจรับ (${selectedIds.size} รายการ)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={() => setDetail(null)}>
          <div role="dialog" aria-label="รายละเอียดเหตุการณ์" className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-gray-200">
              <div>
                <div className="font-bold text-gray-900 flex flex-wrap items-center gap-2">
                  <span>{detail.TypeLabel}</span>
                  <OriginBadge origin={detail.OriginSource} />
                  <ResolutionBadge code={detail.ResolutionCode} />
                </div>
                <div className="text-sm text-gray-500 mt-0.5 flex flex-wrap items-center gap-2">
                  <span>{detail.DocuNo || '-'} · {when(detail.OccurredAt)}</span>
                  {detail.SOID && (
                    <button
                      type="button"
                      onClick={() => {
                        const soId = detail.SOID;
                        setDetail(null);
                        if (soId != null) {
                          useAppStore.getState().navigate('sales', { soId });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 hover:bg-blue-100 px-2 py-0.5 text-xs font-bold text-[#0C447C]"
                    >
                      <ExternalLink size={12} /> เปิดบิลในหน้าขาย
                    </button>
                  )}
                </div>
                {detail.SourceHidden && <div className="text-sm text-gray-500 mt-1">ซ่อนข้อมูลต้นทางที่เก่ากว่าวันเริ่มข้อมูลหรือไม่ทราบวันที่</div>}
                {detail.Detail && <div className="text-sm text-gray-700 mt-1">{detail.Detail}</div>}
              </div>
              <button onClick={() => setDetail(null)} aria-label="ปิด" className="p-1 text-gray-500 hover:bg-gray-100 rounded-lg"><X size={18} /></button>
            </div>
            <div className="overflow-auto px-5 py-4 space-y-4">
              {(detail.timeline.booking || detail.timeline.deliveries.length > 0 || detail.timeline.invoices.length > 0) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-sm">
                  {detail.timeline.booking && <>
                    <div><span className="text-gray-500">ลูกค้า: </span>{detail.timeline.booking.CustName || '-'}</div>
                    <div><span className="text-gray-500">พนักงานขาย: </span>{detail.timeline.booking.SalesName || '-'}</div>
                    <div><span className="text-gray-500">ใบสั่งจอง (103): </span>{detail.timeline.booking.DocuNo || '-'}</div>
                    <div><span className="text-gray-500">ใบอนุมัติ (AI): </span>{detail.timeline.booking.AppvDocuNo || 'ยังไม่อนุมัติ'}{detail.timeline.booking.ApproverName ? ` · ${detail.timeline.booking.ApproverName}` : ''}</div>
                  </>}
                  <div><span className="text-gray-500">ใบสั่งขาย (104): </span>{detail.timeline.deliveries.map(d => d.DocuNo).join(', ') || '-'}</div>
                  <div><span className="text-gray-500">ใบส่งของ (107): </span>{detail.timeline.invoices.filter(i => Number(i.Docutype) === 107).map(i => i.DocuNo).join(', ') || '-'}</div>
                </div>
              )}
              <div>
                <div className="text-xs font-bold text-gray-500 mb-2">ลำดับการทำงาน ตั้งแต่ต้นทางจนจบ</div>
                {detail.timeline.steps.length === 0 && <div className="text-sm text-gray-400">ไม่พบบันทึกการทำงาน</div>}
                <ol className="space-y-1.5">
                  {detail.timeline.steps.map((s, i) => (
                    <li key={i} className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-2 text-sm">
                      <span className="text-gray-500 whitespace-nowrap">{when(s.at)}</span>
                      <span className="text-gray-800">{s.step}{s.doc ? ` · ${s.doc}` : ''}{s.who ? ` · ${s.who}` : ''}{s.note ? ` · ${s.note}` : ''}</span>
                    </li>
                  ))}
                </ol>
              </div>
              {detail.Status === 'ACK' && (
                <div className="rounded-xl bg-green-50 border border-green-200 px-3 py-2 text-sm text-green-800">ตรวจแล้วเมื่อ {when(detail.AckAt)}: {detail.AckNote}</div>
              )}
              {detail.SOID && NEEDS_DECISION.includes(detail.IncidentType) && SHIP_ROLES.includes(role) && (
                <div className="rounded-xl border border-gray-200 p-3 space-y-2">
                  <div className="text-sm font-bold text-gray-700">ระบบไม่ปิดบิลนี้ให้อัตโนมัติ ต้องให้คนตัดสิน</div>
                  <button onClick={confirmFromScale} className="px-3 py-2 rounded-xl bg-[#0C447C] text-white text-sm font-bold">ยืนยันส่งออกตามบันทึกชั่ง</button>
                  {MANAGER_ROLES.includes(role) && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      <label className="text-xs text-gray-500">น้ำหนักรถพร้อมของ (กก.)<ThaiNumberInput decimals={0} min={0} value={manual.gross} onChange={val => setManual({ ...manual, gross: val })} className="mt-1 h-9 w-full rounded-lg border border-gray-300 px-2.5 text-xs text-right tabular-nums" /></label>
                      <label className="text-xs text-gray-500">น้ำหนักรถเปล่า (กก.)<ThaiNumberInput decimals={0} min={0} value={manual.tare} onChange={val => setManual({ ...manual, tare: val })} className="mt-1 h-9 w-full rounded-lg border border-gray-300 px-2.5 text-xs text-right tabular-nums" /></label>
                      <label className="text-xs text-gray-500">เหตุผลที่บันทึกชั่งไม่ถูกต้อง<input value={manual.reason} onChange={e => setManual({ ...manual, reason: e.target.value })} className="mt-1 h-9 w-full rounded-lg border border-gray-300 px-2.5 text-xs" /></label>
                      <label className="text-xs text-gray-500">ลิงก์รูปหลักฐาน<input value={manual.photo} onChange={e => setManual({ ...manual, photo: e.target.value })} className="mt-1 h-9 w-full rounded-lg border border-gray-300 px-2.5 text-xs" /></label>
                      <button onClick={shipByHand} className="sm:col-span-2 px-3 py-2 rounded-xl border border-[#0C447C] text-[#0C447C] text-sm font-bold">บันทึกน้ำหนักด้วยตนเอง</button>
                    </div>
                  )}
                </div>
              )}
              {detail.Status === 'OPEN' && detail.SOID && detail.IncidentType === 'BOOKING_CHANGED_IN_WINSPEED' && REVIEW_ROLES.includes(role) && (
                <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <div className="text-sm text-blue-950">
                    <div className="font-bold">ใบจองถูกแก้ไขตรงใน WinSpeed</div>
                    <div className="text-xs text-blue-800 mt-0.5">ตรวจสอบส่วนต่างแล้วตรึง Snapshot ใหม่ (Append-Only Revision) พร้อมซิงค์รายการโหลดรถและปิดเหตุการณ์นี้</div>
                  </div>
                  <button
                    type="button"
                    data-testid="open-reconcile-btn"
                    disabled={reconcileLoading}
                    onClick={() => openReconcile(detail.SOID!)}
                    className="shrink-0 px-3 py-2 rounded-xl bg-[#0C447C] hover:bg-[#093561] text-white text-sm font-bold disabled:opacity-50"
                  >
                    {reconcileLoading ? 'กำลังโหลด...' : 'ซิงค์/ตรึง Snapshot จาก WinSpeed'}
                  </button>
                </div>
              )}
              {detail.Status === 'OPEN' && REVIEW_ROLES.includes(role) && (
                <div className="space-y-2">
                  <label className="text-xs font-bold text-gray-500 block">ผลการตรวจสอบ
                    <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} className="mt-1 w-full rounded-xl border border-gray-200 px-3 py-2 text-sm font-normal text-gray-800" />
                  </label>
                  <button onClick={ack} className="px-3 py-2 rounded-xl bg-green-700 text-white text-sm font-bold">บันทึกว่าตรวจแล้ว</button>
                </div>
              )}
              {message && <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">{message}</div>}
            </div>
          </div>
        </div>
      )}
      {reconcilePreview && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={() => !reconcileSubmitting && setReconcilePreview(null)}>
          <div role="dialog" aria-label="ซิงค์และตรึง Snapshot จาก WinSpeed" className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-gray-200">
              <div>
                <div className="font-black text-gray-900 text-base">ซิงค์/ตรึง Snapshot จาก WinSpeed — {reconcilePreview.booking.docuNo}</div>
                <div className="text-xs text-gray-500 mt-1 flex flex-wrap items-center gap-2">
                  <span>ลูกค้า: {reconcilePreview.booking.custName}</span>
                  <span>· วันที่บิล: {reconcilePreview.booking.saleDate || '-'}</span>
                  <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-bold">
                    Snapshot Rev {reconcilePreview.priorSnapshotRevision ?? '-'} → Rev {reconcilePreview.nextSnapshotRevision ?? '-'}
                  </span>
                  {reconcilePreview.hasDocuNoDrift && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold">
                      เลขเอกสารเปลี่ยน: {reconcilePreview.booking.wfRef} → {reconcilePreview.booking.docuNo}
                    </span>
                  )}
                  {reconcilePreview.hasLineExtDrift && (
                    <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 font-bold">
                      จะซิงค์ข้อมูลโหลดรถ (LineExt)
                    </span>
                  )}
                </div>
              </div>
              <button type="button" onClick={() => !reconcileSubmitting && setReconcilePreview(null)} aria-label="ปิด" className="p-1 text-gray-500 hover:bg-gray-100 rounded-lg"><X size={18} /></button>
            </div>

            <div className="overflow-auto px-5 py-4 space-y-4">
              {!reconcilePreview.canReconcile && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800 font-medium">
                  ไม่สามารถดำเนินการได้: {reconcilePreview.blockReason}
                </div>
              )}

              {reconcilePreview.hasSnapshotDrift ? (
                <div className="text-xs text-gray-600">
                  พบส่วนต่างระหว่าง Snapshot เดิมกับ WinSpeed ปัจจุบัน (Rev เดิมจะถูกเก็บเป็นประวัติแบบ Immutable และสร้าง Rev {reconcilePreview.nextSnapshotRevision} ใหม่)
                </div>
              ) : (
                <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-sm text-emerald-800">
                  ข้อมูลใน WinSpeed ตรงกับ Snapshot Rev {reconcilePreview.priorSnapshotRevision} แล้ว — การยืนยันจะซิงค์ข้อมูลโหลดรถ (หากต่าง) และปิดเหตุการณ์ที่ค้างอยู่โดยไม่สร้าง Revision ซ้ำ
                </div>
              )}

              <div className="border border-gray-200 rounded-xl overflow-x-auto">
                <table className="w-full text-xs min-w-[46rem]">
                  <thead className="bg-gray-50 text-gray-600 text-left whitespace-nowrap">
                    <tr>
                      <th className="px-3 py-2">บรรทัด</th>
                      <th className="px-3 py-2">สินค้า</th>
                      <th className="px-3 py-2">สถานะ</th>
                      <th className="px-3 py-2 text-right">ตัน (เดิม → ใหม่)</th>
                      <th className="px-3 py-2 text-right">ราคาประกาศ</th>
                      <th className="px-3 py-2 text-right">ราคาบิล (เดิม → ใหม่)</th>
                      <th className="px-3 py-2">โหมด</th>
                      <th className="px-3 py-2 text-right">รีเบท/ตัน (เดิม → ใหม่)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {reconcilePreview.proposedLines.map(line => {
                      const ov = reconcileOverrides[line.lineNo];
                      return (
                        <tr key={line.lineNo} className={line.status === 'ADDED' ? 'bg-blue-50/40' : line.status === 'CHANGED' ? 'bg-amber-50/40' : ''}>
                          <td className="px-3 py-2 font-mono">{line.lineNo}</td>
                          <td className="px-3 py-2">
                            <div className="font-medium text-gray-900">{line.goodCode || line.goodId}</div>
                            <div className="text-[11px] text-gray-500">{line.goodName}</div>
                            {line.error && <div className="text-[11px] text-red-700 font-bold mt-0.5">Error: {line.error}</div>}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {line.status === 'ADDED' && <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 font-bold">เพิ่มใหม่</span>}
                            {line.status === 'CHANGED' && <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">เปลี่ยนแปลง</span>}
                            {line.status === 'UNCHANGED' && <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">เหมือนเดิม</span>}
                            {line.status === 'TICKET_OR_ZERO' && <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">ตั๋ว/ราคา 0</span>}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                            {line.priorLineQtyTon != null ? `${line.priorLineQtyTon} → ` : ''}{line.quantityTon}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                            {line.basePrice != null ? line.basePrice.toLocaleString('en-US', { minimumFractionDigits: 2 }) : '-'}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                            {line.priorLineInvoicePrice != null ? `${line.priorLineInvoicePrice.toLocaleString('en-US', { minimumFractionDigits: 2 })} → ` : ''}
                            {line.invoicePrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {line.ambiguousPoolDiscount && !line.isNonCommercial ? (
                              <select
                                value={ov?.mode === 'POOL' && ov.sellingPrice != null ? 'KEEP_PRIOR_POOL' : 'AT_BASE'}
                                onChange={e => {
                                  const val = e.target.value;
                                  setReconcileOverrides(prev => {
                                    const next = { ...prev };
                                    if (val === 'KEEP_PRIOR_POOL' && line.priorSellingPrice != null) {
                                      next[line.lineNo] = { mode: 'POOL', sellingPrice: line.priorSellingPrice };
                                    } else {
                                      delete next[line.lineNo];
                                    }
                                    return next;
                                  });
                                }}
                                className="border border-amber-300 bg-amber-50 rounded px-1.5 py-0.5 text-[11px]"
                              >
                                <option value="AT_BASE">ตามราคาบิล ({line.invoicePrice.toLocaleString()})</option>
                                <option value="KEEP_PRIOR_POOL">คงส่วนลด POOL เดิม ({line.priorSellingPrice?.toLocaleString()})</option>
                              </select>
                            ) : (
                              <span>{line.mode || '-'}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                            {line.priorLineRebatePerTon != null ? `${line.priorLineRebatePerTon.toLocaleString('en-US', { minimumFractionDigits: 2 })} → ` : ''}
                            {line.rebatePerTon != null ? line.rebatePerTon.toLocaleString('en-US', { minimumFractionDigits: 2 }) : '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="text-xs text-gray-600">
                จะปิดเหตุการณ์ `BOOKING_CHANGED_IN_WINSPEED` ที่ค้างอยู่ทั้งหมด: <strong>{reconcilePreview.openIncidents.length}</strong> รายการ
              </div>

              <label className="text-xs font-bold text-gray-700 block">
                เหตุผลการซิงค์/ตรึง Snapshot (บังคับระบุ)
                <textarea
                  data-testid="reconcile-reason-input"
                  value={reconcileReason}
                  onChange={e => setReconcileReason(e.target.value)}
                  rows={2}
                  placeholder="เช่น ตรวจสอบการแก้ไขใน WinSpeed และยืนยันยอดตรงตามเอกสารจริงแล้ว"
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-xs font-normal text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/25 focus:border-[#0C447C]"
                />
              </label>

              {reconcileError && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800">{reconcileError}</div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
                <button
                  type="button"
                  disabled={reconcileSubmitting}
                  onClick={() => setReconcilePreview(null)}
                  className="px-4 py-2 rounded-xl border border-gray-200 text-sm font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  ยกเลิก
                </button>
                <button
                  type="button"
                  data-testid="confirm-reconcile-btn"
                  disabled={!reconcilePreview.canReconcile || reconcileSubmitting || reconcileReason.trim().length < 3}
                  onClick={submitReconcile}
                  className="px-4 py-2 rounded-xl bg-[#0C447C] hover:bg-[#093561] text-white text-sm font-bold disabled:opacity-50"
                >
                  {reconcileSubmitting ? 'กำลังบันทึก...' : 'ยืนยันซิงค์และตรึง Snapshot'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
