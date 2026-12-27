import { canDo } from '../../utils/capabilities';
import { AccountBooksPanel } from './AccountBooksPanel';
import { WinspeedSyncPanel } from './WinspeedSyncPanel';
import { NativeCutReviewQueue } from './NativeCutReviewQueue';
import { CouponBridgeQueue } from './CouponBridgePanel';
import { NativeEditApprovalForm } from './NativeEditApprovalForm';
import { useEffect, useState, useCallback, useRef } from 'react';
import { Scale, RefreshCw, AlertTriangle, CheckCircle, ShieldCheck, FileCheck2, Info, Ticket, CheckCircle2, AlertCircle, X, Search, Clock } from 'lucide-react';
import {
  fetchReconCases, fetchReconSummary, resolveReconCase,
  fetchCouponSettlementQueue, settleCouponCuts, manualSettleCouponCut, manualSettleCouponDocument, cancelCouponReservation, verifyRedemptionDocument,
  type CouponSettlementResult,
  type CouponSettlementQueueResult,
  type UnmatchedCut,
  type AmbiguousCut,
  type StaleDraftReservation,
  type NativeEditTarget,
  type ReconCase, type ReconSummary, type ReconCheck,
} from '../../services/api';
import { useSocketEvent } from '../../hooks/useSocket';
import { appAlert, appConfirm, appPrompt } from '../ui/AppAlert';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { formatThaiDate, formatThaiDateTime } from '../../utils/date';
import { formatMoney, formatQty } from '../../utils/number';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';

const UNMATCHED_REASON_LABEL: Record<string, { label: string; badgeClass: string }> = {
  CUT_BEFORE_CONFIRM: {
    label: 'วันที่ตัดตั๋วก่อนวันยืนยันการจอง (WinSpeed ข้ามเที่ยงคืน)',
    badgeClass: 'bg-rose-100 text-rose-800 border-rose-200',
  },
  QTY_MISMATCH: {
    label: 'จำนวนตัดตั๋วไม่ตรงกับยอดจองคงเหลือ',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-200',
  },
  AUTHORITATIVE_LINK_REQUIRED: {
    label: 'ยังไม่มีหลักฐานเชื่อมใบขนกับรายการจอง กรุณาตรวจสอบ',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-200',
  },
  RECEIVER_MISMATCH: {
    label: 'ผู้รับไม่ตรงกับการจอง',
    badgeClass: 'bg-purple-100 text-purple-800 border-purple-200',
  },
  NO_CANDIDATE: {
    label: 'ไม่พบรายการจองที่ตรงกัน',
    badgeClass: 'bg-gray-100 text-gray-700 border-gray-200',
  },
};

const WEIGH_LABEL: Record<ReconCase['weigh'], string> = {
  MATCHED: 'ตรงกัน', VARIANCE: 'น้ำหนักต่าง', NO_WEIGH: 'ไม่มีตั๋วชั่ง',
  UNLINKED: 'ไม่ผูก movebill', TS_NOT_FOUND: 'ไม่พบใน TruckScale', TS_UNAVAILABLE: 'TruckScale ไม่พร้อม',
  CANDIDATE_MATCH: 'จับคู่ด้วยทะเบียน/วัน (Candidate)',
};

const INVOICE_STATUS_LABEL: Record<ReconCase['invoiceStatus'], string> = {
  INVOICE_FOUND: 'พบใบกำกับ',
  PARTIAL_INVOICED: 'ใบกำกับบางส่วน',
  NO_INVOICE: 'ยังไม่มีใบกำกับ',
  CANCELLED: 'ใบกำกับยกเลิก',
  CANDIDATE_INVOICE: 'พบ Candidate',
};

const GL_STATUS_LABEL: Record<ReconCase['verifiedGlStatus'], string> = {
  VERIFIED_GL: 'GL ลงบัญชีแล้ว',
  UNPOSTED_GL: 'ยังไม่ Post GL',
  FLAGGED_BUT_NO_GL: 'PostGL=Y แต่ไม่พบ Journal',
  INCONSISTENT: 'สถานะ GL ขัดแย้ง',
  NO_GL: 'ไม่มี GL',
  PARTIAL_GL: 'GL บางส่วน',
};

function badge(kind: 'ok' | 'warn' | 'exc' | 'muted' | 'resolved' | 'info') {
  return {
    ok: 'bg-green-100 text-green-700 border border-green-200',
    warn: 'bg-amber-100 text-amber-700 border border-amber-200',
    exc: 'bg-red-100 text-red-600 border border-red-200',
    muted: 'bg-gray-100 text-gray-500 border border-gray-200',
    resolved: 'bg-blue-100 text-blue-700 border border-blue-200',
    info: 'bg-cyan-100 text-cyan-700 border border-cyan-200',
  }[kind];
}

function weighKind(s: ReconCase['weigh']) {
  if (s === 'MATCHED') return 'ok';
  if (s === 'CANDIDATE_MATCH') return 'warn';
  if (s === 'VARIANCE' || s === 'TS_NOT_FOUND' || s === 'NO_WEIGH') return 'exc';
  return 'muted';
}

function glKind(s: ReconCase['verifiedGlStatus']) {
  if (s === 'VERIFIED_GL') return 'ok';
  if (s === 'UNPOSTED_GL') return 'muted';
  if (s === 'INCONSISTENT' || s === 'FLAGGED_BUT_NO_GL') return 'exc';
  if (s === 'PARTIAL_GL') return 'warn';
  return 'muted';
}

export function ReconciliationPage() {
  const navParams = useAppStore(s => s.navParams);
  const clearNavParams = useAppStore(s => s.clearNavParams);
  const initialQuery = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const queryTab = initialQuery?.get('tab');
  const queryCouponNo = initialQuery?.get('couponNo') || '';
  const resolvedInitialTab: 'SO_WEIGH' | 'COUPON_SETTLEMENT' | 'WINSPEED_SYNC' =
    navParams?.reconTab ||
    (queryTab === 'COUPON_SETTLEMENT' || queryTab === 'WINSPEED_SYNC' || queryTab === 'SO_WEIGH' ? queryTab : 'SO_WEIGH');

  const [cases, setCases]     = useState<ReconCase[]>([]);
  const [summary, setSummary] = useState<ReconSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [days, setDays]       = useState(7);
  const [filter, setFilter]   = useState<'' | 'EXCEPTION' | 'RESOLVED' | 'OK' | 'AMBIGUOUS'>('');
  const [busy, setBusy]       = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'SO_WEIGH' | 'COUPON_SETTLEMENT' | 'WINSPEED_SYNC'>(resolvedInitialTab);
  const initialCouponFilter = navParams?.couponNo || queryCouponNo;
  const [couponSearch, setCouponSearch] = useState<string>(initialCouponFilter);
  const [serverCouponFilter, setServerCouponFilter] = useState<string>(initialCouponFilter);
  const [queueData, setQueueData] = useState<CouponSettlementQueueResult | null>(null);
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [releasingDraftId, setReleasingDraftId] = useState<number | null>(null);
  const [settleResult, setSettleResult] = useState<CouponSettlementResult | null>(null);
  const [settling, setSettling] = useState(false);
  const [verifyNumber, setVerifyNumber] = useState('');
  const [verifyBusy, setVerifyBusy] = useState(false);
  const verifyGeneration = useRef(0);
  const [verifyResult, setVerifyResult] = useState<{ number: string; status: 'PRESENT' | 'NOT_VERIFIED'; lineCount?: number; editTarget?: NativeEditTarget } | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const currentUser = useAuthStore(s => s.user);
  const sessionRevision = useAuthStore(s => s.sessionRevision);
  // O-3 / R12 item 6: ADMIN, MANAGER, C_LEVEL and ACCOUNTING (shared capability 'coupon.settle')
  const canSettle = canDo(currentUser, 'coupon.settle');

  useEffect(() => {
    if (!navParams?.reconTab && !navParams?.couponNo) return;
    if (navParams.reconTab) setActiveTab(navParams.reconTab);
    if (navParams.couponNo) {
      setCouponSearch(navParams.couponNo);
      setServerCouponFilter(navParams.couponNo);
    }
    clearNavParams();
  }, [navParams, clearNavParams]);

  const loadSettlementQueue = useCallback(async (couponNoOverride?: string) => {
    if (!canSettle) return;
    const effectiveCouponNo = (couponNoOverride !== undefined ? couponNoOverride : serverCouponFilter).trim();
    setQueueLoading(true);
    setQueueError(null);
    try {
      const data = await fetchCouponSettlementQueue(
        effectiveCouponNo ? { couponNo: effectiveCouponNo } : undefined,
        { silent: true },
      );
      setQueueData(data);
    } catch (err: unknown) {
      setQueueError((err as Error).message || 'ไม่สามารถโหลดคิวกระทบยอดตั๋วได้');
    } finally {
      setQueueLoading(false);
    }
  }, [canSettle, serverCouponFilter]);

  useEffect(() => {
    if (activeTab === 'COUPON_SETTLEMENT' && canSettle) {
      void loadSettlementQueue();
    }
  }, [activeTab, canSettle, loadSettlementQueue]);

  useEffect(() => {
    verifyGeneration.current++;
    setVerifyResult(null);
    setVerifyError(null);
    setVerifyBusy(false);
  }, [sessionRevision]);

  async function handleVerifyRedemption() {
    const number = verifyNumber.trim();
    if (!number || verifyBusy) return;
    const generation = ++verifyGeneration.current;
    setVerifyBusy(true); setVerifyResult(null); setVerifyError(null);
    try {
      const result = await verifyRedemptionDocument(number, canSettle);
      if (generation === verifyGeneration.current) setVerifyResult({ number, ...result });
    } catch (err: unknown) {
      if (generation === verifyGeneration.current) setVerifyError((err as Error).message || 'ไม่สามารถตรวจใบขนได้ กรุณาลองใหม่');
    } finally { if (generation === verifyGeneration.current) setVerifyBusy(false); }
  }

  async function handleSettleCuts() {
    setSettling(true);
    try {
      const res = await settleCouponCuts();
      setSettleResult(res);
      await loadSettlementQueue();
    } catch (err: unknown) {
      void appAlert((err as Error).message || 'ไม่สามารถตรวจการตัดตั๋วได้', 'error');
    } finally {
      setSettling(false);
    }
  }

  async function handleReleaseStaleDraft(draft: StaleDraftReservation) {
    const label = draft.couponNo ? `ตั๋ว ${draft.couponNo}` : `ตั๋ว #${draft.couponId}`;
    const confirmed = await appConfirm(
      `ยืนยันปล่อยยอดจอง DRAFT ค้างลอย #${draft.id} (${label} · ${formatQty(draft.remainingReservedQty ?? draft.reservedQty, 3)} ตัน)?`,
    );
    if (!confirmed) return;
    const reason = await appPrompt(
      `ระบุเหตุผลการปล่อยใบจอง DRAFT ค้างลอย #${draft.id}:`,
      'ปล่อยใบจองร่างค้างลอยที่ไม่ได้บันทึกบิล',
    );
    if (reason === null) return;
    if (!reason.trim()) {
      void appAlert('กรุณาระบุเหตุผลการปล่อยยอดจอง', 'warning');
      return;
    }
    setReleasingDraftId(draft.id);
    try {
      await cancelCouponReservation(draft.id, reason.trim());
      void appAlert(`ปล่อยยอดจอง #${draft.id} เรียบร้อยแล้ว`, 'success');
      await loadSettlementQueue();
    } catch (err: unknown) {
      void appAlert((err as Error).message || 'ไม่สามารถปล่อยยอดจองได้', 'error');
    } finally {
      setReleasingDraftId(null);
    }
  }

  const [manualCut, setManualCut] = useState<UnmatchedCut | null>(null);
  const [manualResId, setManualResId] = useState<string>('');
  const [manualReason, setManualReason] = useState<string>('');
  const [manualQty, setManualQty] = useState<string>('');
  const [manualOverridePlate, setManualOverridePlate] = useState(false);
  const [manualOverrideBeneficiary, setManualOverrideBeneficiary] = useState(false);
  const [manualOverrideBeneficiaryReason, setManualOverrideBeneficiaryReason] = useState('');
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [documentCuts, setDocumentCuts] = useState<UnmatchedCut[]>([]);
  const [documentSelections, setDocumentSelections] = useState<Record<string, string>>({});
  const [documentReason, setDocumentReason] = useState('');
  const [documentOverridePlate, setDocumentOverridePlate] = useState(false);
  const [documentBusy, setDocumentBusy] = useState(false);
  const [documentError, setDocumentError] = useState<string | null>(null);

  function openDocumentReview(cuts: UnmatchedCut[]) {
    setDocumentCuts(cuts); setDocumentSelections({}); setDocumentReason('');
    setDocumentOverridePlate(false); setDocumentError(null);
  }

  async function submitDocumentReview() {
    if (!documentCuts.length || documentReason.trim().length < 10 ||
        documentCuts.some(cut => !cut.couponId || !documentSelections[String(cut.couponId)])) return;
    setDocumentBusy(true); setDocumentError(null);
    try {
      await manualSettleCouponDocument({ redemptionId:documentCuts[0].redemptionId, reason:documentReason.trim(),
        items:documentCuts.map(cut => ({ couponId:cut.couponId!, reservationId:documentSelections[String(cut.couponId)],
          qty:cut.goodQty, overridePlate:documentOverridePlate || undefined })) });
      setDocumentCuts([]); await handleSettleCuts();
    } catch (e: unknown) { setDocumentError((e as Error).message || 'ไม่สามารถจับคู่ใบขนได้'); }
    finally { setDocumentBusy(false); }
  }

  function openManualSettle(cut: UnmatchedCut) {
    setManualCut(cut);
    setManualReason('');
    setManualOverridePlate(false);
    setManualOverrideBeneficiary(false);
    setManualOverrideBeneficiaryReason('');
    setManualError(null);
    setManualQty(cut.goodQty ? String(cut.goodQty) : '');
    if (cut.candidateReservations && cut.candidateReservations.length > 0) {
      setManualResId(String(cut.candidateReservations[0].id));
    } else {
      setManualResId('');
    }
  }

  function openManualSettleFromAmbiguous(amb: AmbiguousCut) {
    if (amb.redemptionId == null) return;
    const candidates = amb.candidateReservations && amb.candidateReservations.length > 0
      ? amb.candidateReservations
      : (amb.candidateReservationIds || []).map(id => ({ id }));
    openManualSettle({
      redemptionId: amb.redemptionId,
      couponId: amb.couponId,
      couponNo: amb.couponNo,
      docuNo: amb.docuNo || '-',
      docuDate: amb.docuDate || '',
      goodQty: amb.goodQty ?? amb.qty ?? 0,
      receiver: amb.receiver,
      plate: amb.plate,
      reason: amb.reason || 'AMBIGUOUS',
      candidateReservations: candidates,
    });
  }

  async function submitManualSettle() {
    if (!manualCut || !manualResId || manualReason.trim().length < 10) return;
    if (manualOverrideBeneficiary && !manualOverrideBeneficiaryReason.trim()) return;
    setManualSubmitting(true);
    setManualError(null);
    try {
      const selectedCand = manualCut.candidateReservations?.find(c => String(c.id) === String(manualResId));
      await manualSettleCouponCut({
        reservationId: manualResId,
        redemptionId: manualCut.redemptionId,
        reason: manualReason.trim(),
        qty: manualQty ? Number(manualQty) : undefined,
        beneficiaryCustId: selectedCand?.beneficiaryCustId,
        overridePlate: manualOverridePlate || undefined,
        overrideBeneficiary: manualOverrideBeneficiary || undefined,
        overrideBeneficiaryReason: manualOverrideBeneficiary ? manualOverrideBeneficiaryReason.trim() : undefined,
      });
      setManualCut(null);
      await handleSettleCuts();
    } catch (e: unknown) {
      setManualError((e as Error).message || 'บันทึกการตัดตั๋วไม่สำเร็จ');
    } finally {
      setManualSubmitting(false);
    }
  }

  const load = useCallback(async (d = days, f = filter, fresh = false) => {
    setLoading(true);
    try {
      const [s, c] = await Promise.all([fetchReconSummary(d, fresh), fetchReconCases(d, f || undefined, fresh)]);
      setSummary(s);
      setCases(Array.isArray(c) ? c : []);
    } catch (e) { console.error(e); setCases([]); }
    setLoading(false);
  }, [days, filter]);

  useEffect(() => { load(days, filter); /* eslint-disable-next-line */ }, [days, filter]);
  useSocketEvent('so_updated', () => load(days, filter));

  async function doResolve(c: ReconCase, checkType: ReconCheck, action: 'RESOLVE' | 'IGNORE') {
    const verb = action === 'IGNORE' ? 'ละเว้น (ไม่ถือเป็นปัญหา)' : 'แก้ไขแล้ว';
    const docLabel = c.soDocuNo || c.wsDocuNo || c.wfRef || c.soId;
    const note = await appPrompt(`บันทึกเหตุผลการ${verb} — ${docLabel} (${checkType === 'WEIGH' ? 'น้ำหนัก' : 'ใบกำกับ'}):`);
    if (note === null) return;
    setBusy(`${c.soId}|${checkType}`);
    try { await resolveReconCase(c.soId, { checkType, action, note: note || undefined, wfRef: c.wfRef }); await load(days, filter); }
    catch (e: unknown) { void appAlert((e as Error).message, 'error'); }
    finally { setBusy(null); }
  }

  const card = (icon: React.ReactNode, label: string, value: number | string, tone: string) => (
    <div className="bg-white rounded-none sm:rounded-2xl border-y sm:border border-gray-100 shadow-sm p-4 flex items-center gap-3">
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${tone}`}>{icon}</div>
      <div><div className="text-xs text-gray-400">{label}</div><div className="text-2xl font-bold text-gray-800">{value}</div></div>
    </div>
  );

  const ResolveBtns = ({ c, type, info }: { c: ReconCase; type: ReconCheck; info: ReconCase['weighResolution'] }) => {
    if (info) return <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge('resolved')}`} title={info.note || ''}>{info.status === 'IGNORED' ? 'ละเว้น' : 'แก้แล้ว'}</span>;
    const k = `${c.soId}|${type}`;
    return (
      <div className="flex gap-1">
        <button disabled={busy === k} onClick={() => doResolve(c, type, 'RESOLVE')}
          className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-[#0C447C] text-white hover:opacity-90 disabled:opacity-40">แก้แล้ว</button>
        <button disabled={busy === k} onClick={() => doResolve(c, type, 'IGNORE')}
          className="px-2 py-0.5 rounded-md text-[11px] font-semibold border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-40">ละเว้น</button>
      </div>
    );
  };

  return (
    <div className="h-full flex flex-col w-full overflow-hidden max-w-full" style={{ background: '#F1EFE8' }}>
      <div className="px-4 py-3 sm:px-6 sm:py-5 border-b border-gray-200 bg-white shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
            <ShieldCheck className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> กระทบยอด (Reconciliation Workbench)
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">ส่งสินค้า · ตรวจชั่งน้ำหนัก · สอบทานใบกำกับ WINSpeed · ตรวจสอบสมุดรายวัน GL จริง · FR-027</p>
        </div>
        <div className="flex items-center justify-between sm:justify-end gap-2 w-full sm:w-auto">
          <select value={days} onChange={e => setDays(Number(e.target.value))}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C] flex-1 sm:flex-none">
            <option value={7}>7 วันล่าสุด</option><option value={14}>14 วัน</option><option value={30}>30 วัน</option><option value={60}>60 วัน</option>
          </select>
          <button onClick={() => load(days, filter, true)} title="อ่านข้อมูลล่าสุดจาก WinSpeed" className="h-10 w-10 shrink-0 flex items-center justify-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50">
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
        </div>
      </div>

      <div className="px-4 py-2 border-b border-gray-100 bg-gray-50 flex gap-2">
        <button
          onClick={() => setActiveTab('SO_WEIGH')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors ${
            activeTab === 'SO_WEIGH'
              ? 'bg-[#0C447C] text-white shadow-sm'
              : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
          }`}
        >
          กระทบยอดขายและชั่งน้ำหนัก
        </button>
        <button
          onClick={() => setActiveTab('COUPON_SETTLEMENT')}
          className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors ${
            activeTab === 'COUPON_SETTLEMENT'
              ? 'bg-[#0C447C] text-white shadow-sm'
              : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
          }`}
        >
          <Ticket size={14} />
          กระทบยอดการตัดตั๋วปุ๋ย (Coupon Settlement & Audit)
        </button>
        <button
          onClick={() => setActiveTab('WINSPEED_SYNC')}
          data-testid="tab-winspeed-sync"
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors ${
            activeTab === 'WINSPEED_SYNC'
              ? 'bg-[#0C447C] text-white shadow-sm'
              : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
          }`}
        >
          ของแถมและ Rebate ตรงกับ WinSpeed
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4 sm:space-y-6">
        {activeTab === 'WINSPEED_SYNC' ? (
          <WinspeedSyncPanel />
        ) : activeTab === 'COUPON_SETTLEMENT' ? (
          <div className="space-y-4 sm:space-y-6">
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-gray-800 flex items-center gap-2">
                  <Ticket className="text-[#0C447C]" size={18} />
                  ระบบกระทบยอดและตรวจการตัดตั๋วคูปอง (Coupon Settlement)
                </h2>
                <p className="text-xs text-gray-500 mt-1">
                  ตรวจสอบการตัดตั๋วปุ๋ยจาก WINSpeed (WFRedemtion) เทียบกับการจองคูปอง (wf.CouponReservation) และหลักฐานตราชั่ง (WGHD)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={queueLoading || !canSettle}
                  onClick={() => void loadSettlementQueue()}
                  className="px-3.5 py-2.5 rounded-xl border border-gray-200 bg-white text-xs font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  <RefreshCw size={14} className={queueLoading ? 'animate-spin' : ''} />
                  โหลดคิวล่าสุด
                </button>
                <button
                  disabled={settling || !canSettle}
                  onClick={handleSettleCuts}
                  className="px-4 py-2.5 rounded-xl text-white text-xs font-bold bg-[#0C447C] hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2 shrink-0 shadow-sm transition-opacity"
                  data-testid="btn-settle-cuts"
                >
                  <RefreshCw size={14} className={settling ? 'animate-spin' : ''} />
                  {settling ? 'กำลังซิงค์และจับคู่...' : 'ซิงค์และจับคู่ตัดตั๋วอัตโนมัติ (Settle Cuts)'}
                </button>
              </div>
            </div>

            {queueError && (
              <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                <AlertCircle size={15} className="shrink-0" />
                <span>{queueError}</span>
              </div>
            )}

            {(() => {
              const rawUnmatched = queueData?.unmatched ?? settleResult?.unmatched ?? [];
              const rawAmbiguous = queueData?.ambiguous ?? settleResult?.ambiguous ?? [];
              const rawStaleDrafts = queueData?.staleDraftReservations ?? [];
              const q = couponSearch.trim().toLowerCase();

              const matchesQuery = (fields: Array<string | number | null | undefined>) =>
                !q || fields.some(f => f != null && String(f).toLowerCase().includes(q));

              const filteredUnmatched = rawUnmatched.filter(cut =>
                matchesQuery([
                  cut.couponNo,
                  cut.couponId,
                  cut.docuNo,
                  cut.plate,
                  cut.receiver,
                  ...(cut.candidateReservations || []).flatMap(c => [c.carrierDocuNo, c.plate, c.beneficiaryName]),
                ]),
              );
              const filteredAmbiguous = rawAmbiguous.filter(amb =>
                matchesQuery([
                  amb.couponNo,
                  amb.couponId,
                  amb.docuNo,
                  amb.plate,
                  amb.receiver,
                  ...(amb.candidateReservations || []).flatMap(c => [c.carrierDocuNo, c.plate, c.beneficiaryName]),
                ]),
              );
              const filteredStaleDrafts = rawStaleDrafts.filter(d =>
                matchesQuery([d.couponNo, d.couponId, d.carrierDocuNo, d.carrierSoId, d.tripNo, d.tripPlate, d.beneficiaryName]),
              );

              const cancelledWsCount =
                settleResult?.staleCleanup?.cancelledWinSpeedCount ??
                settleResult?.staleCleanup?.cancelledWinspeed103?.length ??
                0;
              const expiredDraftCount =
                settleResult?.staleCleanup?.expiredDraftCount ??
                settleResult?.staleCleanup?.expiredDrafts?.length ??
                0;
              const staleCleanupTotal =
                settleResult?.staleCleanup?.totalCancelled ??
                (cancelledWsCount + expiredDraftCount);

              return (queueData || settleResult || queueLoading) ? (
                <div className="space-y-4">
                  {/* Search / Filter bar */}
                  <div className="bg-white rounded-2xl border border-gray-100 shadow-sm px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                    <div className="relative flex-1 min-w-[240px]">
                      <Search size={15} className="absolute left-3 top-2.5 text-gray-400" />
                      <input
                        type="text"
                        value={couponSearch}
                        onChange={e => {
                          const v = e.target.value;
                          setCouponSearch(v);
                          if (!v.trim() && serverCouponFilter) {
                            setServerCouponFilter('');
                          }
                        }}
                        placeholder="กรองตามเลขตั๋ว (CouponNo), เลขใบขน (116) หรือทะเบียนรถ..."
                        className="w-full rounded-xl border border-gray-200 bg-gray-50/70 py-2 pl-9 pr-8 text-xs focus:bg-white focus:border-[#0C447C] focus:outline-none focus:ring-2 focus:ring-[#0C447C]/20"
                        data-testid="input-recon-coupon-search"
                      />
                      {couponSearch && (
                        <button
                          type="button"
                          onClick={() => {
                            setCouponSearch('');
                            if (serverCouponFilter) setServerCouponFilter('');
                          }}
                          aria-label="ล้างคำค้นหา"
                          className="absolute right-2.5 top-2 text-gray-400 hover:text-gray-600"
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>
                    {serverCouponFilter && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-blue-50 text-[#0C447C] border border-blue-200">
                        โหลดเฉพาะตั๋ว: {serverCouponFilter}
                        <button
                          type="button"
                          onClick={() => {
                            setServerCouponFilter('');
                            setCouponSearch('');
                          }}
                          className="underline hover:text-blue-900"
                        >
                          แสดงทั้งหมด
                        </button>
                      </span>
                    )}
                    {queueData && queueData.autoMatchableCount > 0 && (
                      <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        พร้อมจับคู่อัตโนมัติ (WGHD): {queueData.autoMatchableCount} รายการ
                      </span>
                    )}
                  </div>

                  {settleResult && (
                    <div className={`p-4 rounded-xl border text-sm flex items-start gap-3 ${
                      settleResult.partial || (settleResult.ambiguous?.length ?? 0) > 0 || (settleResult.unmatched?.length ?? 0) > 0
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : settleResult.settledCount > 0 || staleCleanupTotal > 0
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-blue-50 border-blue-200 text-blue-800'
                    }`}>
                      {settleResult.partial || (settleResult.ambiguous?.length ?? 0) > 0 || (settleResult.unmatched?.length ?? 0) > 0
                        ? <AlertTriangle size={18} className="mt-0.5 shrink-0" />
                        : <CheckCircle2 size={18} className="mt-0.5 shrink-0" />}
                      <div>
                        <div className="font-bold">
                          {settleResult.partial
                            ? `ตรวจไม่สำเร็จ ${settleResult.failedCoupons ?? 0} ใบ · บันทึกตัดตั๋วสำเร็จ ${settleResult.settledCount} รายการ`
                            : settleResult.settledCount > 0
                            ? `ตัดตั๋วสำเร็จ ${settleResult.settledCount} รายการ (จากตั๋วที่มีการจอง ${settleResult.processedCoupons ?? 0} ใบ)`
                            : (settleResult.ambiguous?.length ?? 0) > 0 || (settleResult.unmatched?.length ?? 0) > 0
                            ? 'พบรายการตัดตั๋วที่ต้องตรวจหลักฐานก่อนจับคู่'
                            : `ตรวจสอบเรียบร้อย — ไม่พบการตัดตั๋วใหม่ที่ต้องบันทึก (ตรวจไป ${settleResult.processedCoupons ?? 0} ใบ)`}
                          {staleCleanupTotal > 0 && (
                            <span className="ml-2 font-semibold">
                              · ล้างใบจองค้างอัตโนมัติ {staleCleanupTotal} รายการ
                              {(cancelledWsCount > 0 || expiredDraftCount > 0)
                                ? ` (103 ยกเลิก ${cancelledWsCount} · DRAFT หมดอายุ ${expiredDraftCount})`
                                : ''}
                            </span>
                          )}
                        </div>
                        {settleResult.note && (
                          <div className="text-xs mt-1 text-gray-600">{settleResult.note}</div>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {card(<Ticket size={20} />, 'ตั๋วที่ตรวจสอบ', queueData?.checkedCoupons ?? settleResult?.processedCoupons ?? 0, 'bg-blue-50 text-blue-600')}
                    {card(
                      <CheckCircle size={20} />,
                      settleResult ? 'บันทึกตัดตั๋วสำเร็จ' : 'พร้อมจับคู่อัตโนมัติ',
                      settleResult ? settleResult.settledCount : (queueData?.autoMatchableCount ?? 0),
                      'bg-emerald-50 text-emerald-600',
                    )}
                    {card(<AlertTriangle size={20} />, 'ตัดตั๋วกำกวมต้องตรวจ', filteredAmbiguous.length, 'bg-amber-50 text-amber-600')}
                    {card(<AlertCircle size={20} />, 'ตัดตั๋วที่จับคู่ไม่ได้', filteredUnmatched.length, 'bg-rose-50 text-rose-600')}
                  </div>

                  {/* Unmatched cuts table (FR-1) */}
                  <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                    <div className="px-5 py-4 border-b border-gray-100 bg-rose-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-bold text-rose-900 flex items-center gap-2">
                          <AlertCircle size={16} className="text-rose-600" />
                          รายการตัดตั๋วที่จับคู่ไม่ได้ (Unmatched Ticket Cuts)
                        </h3>
                        <p className="text-xs text-rose-700/80 mt-0.5">
                          รายการตัดตั๋วจาก WINSpeed ที่ยังไม่สามารถจับคู่อัตโนมัติได้ — บัญชี/ผู้จัดการสามารถตรวจสอบและเลือกจับคู่แบบแมนนวล (Manual Settle) ได้ตามสิทธิ์
                        </p>
                      </div>
                      {filteredUnmatched.length > 0 && (
                        <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-rose-100 text-rose-800 border border-rose-200 self-start sm:self-auto">
                          {filteredUnmatched.length} รายการ
                        </span>
                      )}
                    </div>
                    {queueLoading && !queueData && !settleResult ? (
                      <div className="py-8 flex justify-center">
                        <RefreshCw size={20} className="animate-spin text-gray-300" />
                      </div>
                    ) : filteredUnmatched.length === 0 ? (
                      <div className="py-8 text-center text-xs text-gray-400">
                        {q ? 'ไม่พบรายการตัดตั๋วที่ตรงกับคำค้นหา' : 'ไม่พบรายการตัดตั๋วที่จับคู่ไม่ได้'}
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm min-w-full">
                          <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                            <tr>
                              <th className="px-4 py-3 text-left">เลขตั๋ว (CouponNo)</th>
                              <th className="px-4 py-3 text-left">เลขที่ตัดตั๋ว (116) / ID</th>
                              <th className="px-4 py-3 text-left">วันที่ตัดตั๋ว</th>
                              <th className="px-4 py-3 text-right">จำนวนตัด (ตัน)</th>
                              <th className="px-4 py-3 text-left">ผู้รับ (Receiver)</th>
                              <th className="px-4 py-3 text-left">ทะเบียนรถ (Plate)</th>
                              <th className="px-4 py-3 text-left">สาเหตุที่ไม่จับคู่</th>
                              <th className="px-4 py-3 text-left">รายการจองที่เกี่ยวข้อง (Candidates)</th>
                              <th className="px-4 py-3 text-center">จัดการ</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50">
                            {filteredUnmatched.map((cut, idx) => {
                              const sameDocument = filteredUnmatched.filter(row => String(row.redemptionId) === String(cut.redemptionId));
                              const wholeDocumentOffered = sameDocument.length > 1 && sameDocument[0] === cut &&
                                sameDocument.every(row => row.couponId && row.goodQty > 0 && row.candidateReservations?.length) &&
                                new Set(sameDocument.map(row => row.couponId)).size === sameDocument.length;
                              const reasonMeta = UNMATCHED_REASON_LABEL[cut.reason] || {
                                label: cut.reason,
                                badgeClass: 'bg-gray-100 text-gray-700 border-gray-200',
                              };
                              return (
                                <tr key={`${cut.redemptionId}-${cut.couponId ?? idx}`} className="hover:bg-rose-50/20">
                                  <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">
                                    <div className="font-bold text-[#0C447C]">{cut.couponNo || (cut.couponId ? `#${cut.couponId}` : '-')}</div>
                                    {cut.couponId && cut.couponNo && <div className="text-[10px] text-gray-400">#{cut.couponId}</div>}
                                  </td>
                                  <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">
                                    <div className="font-semibold text-gray-800">{cut.docuNo || '-'}</div>
                                    <div className="text-[11px] text-gray-400">ID: {cut.redemptionId}</div>
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-600 whitespace-nowrap">
                                    {cut.docuDate ? formatThaiDate(cut.docuDate) : '-'}
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-bold text-gray-800 tabular-nums whitespace-nowrap">
                                    {cut.goodQty != null ? formatQty(cut.goodQty, 3) : '-'}
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-700 max-w-[140px] truncate" title={cut.receiver || ''}>
                                    {cut.receiver || '-'}
                                  </td>
                                  <td className="px-4 py-2.5 font-mono text-xs text-gray-700 whitespace-nowrap">
                                    {cut.plate || '-'}
                                  </td>
                                  <td className="px-4 py-2.5 text-xs whitespace-nowrap">
                                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${reasonMeta.badgeClass}`}>
                                      {reasonMeta.label}
                                    </span>
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-600">
                                    {cut.candidateReservations && cut.candidateReservations.length > 0 ? (
                                      <div className="space-y-1 max-w-[260px]">
                                        {cut.candidateReservations.map(c => (
                                          <div key={c.id} className="bg-gray-50 p-1.5 rounded border border-gray-100 text-[11px] leading-tight">
                                            <span className="font-bold text-gray-700">จอง #{c.id}</span>
                                            {(c.carrierDocuNo || c.carrierSoId) && (
                                              <span className="ml-1 font-mono text-[#0C447C]">({c.carrierDocuNo || c.carrierSoId})</span>
                                            )}
                                            <div>ทะเบียน: {c.plate || '-'} | เหลือ: {formatQty(c.remainingReservedQty ?? c.reservedQty ?? 0, 3)} ตัน</div>
                                            {c.beneficiaryName && <div className="text-gray-500 truncate">ผู้รับสิทธิ์: {c.beneficiaryName}</div>}
                                            {(c.confirmDate || c.createdAt) && (
                                              <div className="text-gray-400 text-[10px]">
                                                {c.confirmDate ? `ยืนยัน: ${formatThaiDate(c.confirmDate)}` : `จอง: ${formatThaiDateTime(c.createdAt)}`}
                                              </div>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    ) : (
                                      <span className="text-gray-400 italic text-[11px]">ไม่พบรายการจอง</span>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5 text-center whitespace-nowrap">
                                    <button
                                      disabled={!canSettle}
                                      onClick={() => openManualSettle(cut)}
                                      title={canSettle ? 'เลือกจับคู่การตัดตั๋วนี้แบบแมนนวล' : 'เฉพาะบทบาท ADMIN, MANAGER, C_LEVEL, ACCOUNTING เท่านั้น'}
                                      className="px-3 py-1 rounded-lg text-xs font-semibold bg-[#0C447C] text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm transition"
                                    >
                                      ตัดตั๋วแบบแมนนวล
                                    </button>
                                    {wholeDocumentOffered && <button type="button" disabled={!canSettle}
                                      onClick={() => openDocumentReview(sameDocument)}
                                      className="ml-2 px-3 py-1 rounded-lg text-xs font-semibold border border-[#0C447C] text-[#0C447C] disabled:opacity-40">
                                      ตรวจและจับคู่ทั้งใบ
                                    </button>}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Ambiguous cuts table (now actionable with Manual Settle) */}
                  <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                    <div className="px-5 py-4 border-b border-gray-100 bg-amber-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-bold text-amber-900 flex items-center gap-2">
                          <AlertTriangle size={16} className="text-amber-600" />
                          รายการตัดตั๋วกำกวม (Ambiguous Cuts) — รอการตรวจสอบ
                        </h3>
                        <p className="text-xs text-amber-700/80 mt-0.5">
                          รายการตัดตั๋วจาก WINSpeed ที่ยอดไม่ตรง หรือมีการจองที่ตรงกันหลายใบ ระบบปฏิเสธการตัดอัตโนมัติ — สามารถตรวจหลักฐานและจับคู่ด้วยมือได้
                        </p>
                      </div>
                      {filteredAmbiguous.length > 0 && (
                        <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-200 self-start sm:self-auto">
                          {filteredAmbiguous.length} รายการ
                        </span>
                      )}
                    </div>
                    {filteredAmbiguous.length === 0 ? (
                      <div className="py-8 text-center text-xs text-gray-400">
                        {q ? 'ไม่พบรายการตัดตั๋วกำกวมที่ตรงกับคำค้นหา' : 'ไม่พบรายการตัดตั๋วกำกวม'}
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm min-w-full">
                          <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                            <tr>
                              <th className="px-4 py-3 text-left">เลขตั๋ว (CouponNo)</th>
                              <th className="px-4 py-3 text-left">เลขที่ตัดตั๋ว (116) / ID</th>
                              <th className="px-4 py-3 text-left">วันที่ตัดตั๋ว</th>
                              <th className="px-4 py-3 text-right">จำนวนตัน</th>
                              <th className="px-4 py-3 text-left">สาเหตุที่ระบบไม่ตัดอัตโนมัติ</th>
                              <th className="px-4 py-3 text-left">รายการจองที่เกี่ยวข้อง (Candidates)</th>
                              <th className="px-4 py-3 text-center">จัดการ</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50">
                            {filteredAmbiguous.map((amb, idx) => (
                              <tr key={`${amb.redemptionId ?? idx}-${amb.couponId ?? idx}`} className="hover:bg-amber-50/30">
                                <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">
                                  <div className="font-bold text-[#0C447C]">{amb.couponNo || (amb.couponId ? `#${amb.couponId}` : '-')}</div>
                                  {amb.couponId && amb.couponNo && <div className="text-[10px] text-gray-400">#{amb.couponId}</div>}
                                </td>
                                <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">
                                  <div className="font-semibold text-gray-800">{amb.docuNo ?? '-'}</div>
                                  <div className="text-[11px] text-gray-400">ID: {amb.redemptionId ?? '-'}</div>
                                </td>
                                <td className="px-4 py-2.5 text-xs text-gray-600 whitespace-nowrap">
                                  {amb.docuDate ? formatThaiDate(amb.docuDate) : '-'}
                                </td>
                                <td className="px-4 py-2.5 text-right font-bold text-gray-800 tabular-nums whitespace-nowrap">
                                  {(amb.goodQty ?? amb.qty) != null ? `${formatQty(amb.goodQty ?? amb.qty ?? 0, 3)} ตัน` : '-'}
                                </td>
                                <td className="px-4 py-2.5 text-xs text-amber-800 font-medium">
                                  {amb.reason === 'MULTIPLE_CANDIDATE_RESERVATIONS'
                                    ? 'พบการจองที่อาจตรงกันหลายรายการ กรุณาตรวจหลักฐาน'
                                    : amb.reason === 'CUT_EXCEEDS_RESERVATION'
                                      ? 'ยอดใบขนเกินยอดจอง กรุณาตรวจหลักฐาน'
                                      : amb.reason === 'AUTHORITATIVE_LINK_REQUIRED'
                                        ? 'ยังไม่มีหลักฐานเชื่อมใบขนกับรายการจอง กรุณาตรวจสอบ'
                                      : amb.reason || 'ยอดไม่ตรงหรือพบการจองตรงกันหลายรายการ'}
                                </td>
                                <td className="px-4 py-2.5 text-xs text-gray-600">
                                  {amb.candidateReservations && amb.candidateReservations.length > 0 ? (
                                    <div className="space-y-1 max-w-[260px]">
                                      {amb.candidateReservations.map(c => (
                                        <div key={c.id} className="bg-gray-50 p-1.5 rounded border border-gray-100 text-[11px] leading-tight">
                                          <span className="font-bold text-gray-700">จอง #{c.id}</span>
                                          {(c.carrierDocuNo || c.carrierSoId) && (
                                            <span className="ml-1 font-mono text-[#0C447C]">({c.carrierDocuNo || c.carrierSoId})</span>
                                          )}
                                          <div>ทะเบียน: {c.plate || '-'} | เหลือ: {formatQty(c.remainingReservedQty ?? c.reservedQty ?? 0, 3)} ตัน</div>
                                          {c.beneficiaryName && <div className="text-gray-500 truncate">ผู้รับสิทธิ์: {c.beneficiaryName}</div>}
                                        </div>
                                      ))}
                                    </div>
                                  ) : amb.candidateReservationIds && amb.candidateReservationIds.length > 0 ? (
                                    <div className="flex flex-wrap gap-1">
                                      {amb.candidateReservationIds.map(id => (
                                        <span key={id} className="px-1.5 py-0.5 rounded bg-gray-100 font-mono text-[11px] text-gray-700">#{id}</span>
                                      ))}
                                    </div>
                                  ) : (
                                    <span className="text-gray-400 italic text-[11px]">ไม่พบรายการจอง</span>
                                  )}
                                </td>
                                <td className="px-4 py-2.5 text-center whitespace-nowrap">
                                  <button
                                    type="button"
                                    disabled={!canSettle || amb.redemptionId == null}
                                    onClick={() => openManualSettleFromAmbiguous(amb)}
                                    title={canSettle ? 'ตรวจหลักฐานและจับคู่รายการนี้ด้วยมือ' : 'เฉพาะบทบาท ADMIN, MANAGER, C_LEVEL, ACCOUNTING เท่านั้น'}
                                    className="px-3 py-1 rounded-lg text-xs font-semibold bg-[#0C447C] text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm transition"
                                    data-testid={`btn-manual-settle-amb-${amb.redemptionId ?? idx}`}
                                  >
                                    จับคู่ด้วยมือ (Manual Settle)
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Stale Orphan DRAFT Reservations Section */}
                  {rawStaleDrafts.length > 0 && (
                    <div className="bg-white rounded-2xl border border-amber-200 shadow-sm overflow-hidden" data-testid="stale-draft-reservations-section">
                      <div className="px-5 py-4 border-b border-amber-100 bg-amber-50/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-bold text-amber-900 flex items-center gap-2">
                            <Clock size={16} className="text-amber-600" />
                            ใบจอง DRAFT ค้างลอย (Stale Orphan Draft Reservations)
                          </h3>
                          <p className="text-xs text-amber-800/80 mt-0.5">
                            รายการจองตั๋วที่สร้างไว้ในหน้าเปิดบิลร่างแต่ไม่ได้บันทึกเป็นเอกสาร — สามารถตรวจสอบและปล่อยยอดจองคืนตั๋วได้
                          </p>
                        </div>
                        <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-200 self-start sm:self-auto">
                          {filteredStaleDrafts.length} รายการ
                        </span>
                      </div>
                      {filteredStaleDrafts.length === 0 ? (
                        <div className="py-6 text-center text-xs text-gray-400">
                          ไม่พบใบจอง DRAFT ค้างลอยที่ตรงกับคำค้นหา
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm min-w-full">
                            <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                              <tr>
                                <th className="px-4 py-3 text-left">ID / ใบจอง</th>
                                <th className="px-4 py-3 text-left">เลขตั๋ว (CouponNo)</th>
                                <th className="px-4 py-3 text-left">ทริป / ทะเบียนรถ</th>
                                <th className="px-4 py-3 text-left">ผู้รับสิทธิ์</th>
                                <th className="px-4 py-3 text-left">วันที่สร้าง</th>
                                <th className="px-4 py-3 text-right">ยอดจองค้าง (ตัน)</th>
                                <th className="px-4 py-3 text-center">จัดการ</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-50">
                              {filteredStaleDrafts.map(draft => {
                                const ageHrs = draft.ageHours ?? (draft.ageMinutes != null ? draft.ageMinutes / 60 : null);
                                return (
                                <tr key={draft.id} className="hover:bg-amber-50/20">
                                  <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap">
                                    <div className="font-bold text-gray-800">#{draft.id}</div>
                                    <div className="text-[11px] text-amber-700">{draft.carrierDocuNo || draft.carrierSoId || 'DRAFT'}</div>
                                  </td>
                                  <td className="px-4 py-2.5 text-xs whitespace-nowrap">
                                    <div className="font-mono font-bold text-[#0C447C]">{draft.couponNo || `#${draft.couponId}`}</div>
                                    {draft.goodName && <div className="text-[11px] text-gray-500 max-w-[160px] truncate" title={draft.goodName}>{draft.goodName}</div>}
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-700 whitespace-nowrap">
                                    <div>{draft.tripPlate || '-'}</div>
                                    {(draft.tripNo || draft.tripId) && (
                                      <div className="text-[11px] font-mono text-gray-400">{draft.tripNo || `ทริป #${draft.tripId}`}</div>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-700 max-w-[160px] truncate" title={draft.beneficiaryName || draft.beneficiaryCustId || ''}>
                                    {draft.beneficiaryName || draft.beneficiaryCustId || '-'}
                                  </td>
                                  <td className="px-4 py-2.5 text-xs text-gray-600 whitespace-nowrap tabular-nums">
                                    <div>{draft.createdAt ? formatThaiDateTime(draft.createdAt) : '-'}</div>
                                    <div className="flex items-center gap-1.5 mt-0.5">
                                      {ageHrs != null && (
                                        <span className="text-[10px] text-amber-700">ค้างประมาณ {Math.round(ageHrs)} ชม.</span>
                                      )}
                                      {draft.isExpired && (
                                        <span className="px-1.5 py-0.2 rounded bg-rose-100 text-rose-700 text-[10px] font-semibold">หมดอายุแล้ว</span>
                                      )}
                                    </div>
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-bold text-amber-700 tabular-nums whitespace-nowrap">
                                    {formatQty(draft.remainingReservedQty ?? draft.reservedQty, 3)}
                                  </td>
                                  <td className="px-4 py-2.5 text-center whitespace-nowrap">
                                    <button
                                      type="button"
                                      disabled={!canSettle || releasingDraftId === draft.id}
                                      onClick={() => void handleReleaseStaleDraft(draft)}
                                      className="px-3 py-1 rounded-lg text-xs font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
                                      data-testid={`btn-release-stale-draft-${draft.id}`}
                                    >
                                      {releasingDraftId === draft.id ? 'กำลังปล่อย...' : 'ปล่อยยอดจอง'}
                                    </button>
                                  </td>
                                </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Settled cuts table */}
                  {settleResult?.settlements && settleResult.settlements.length > 0 && (
                    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                      <div className="px-5 py-4 border-b border-gray-100 bg-emerald-50/50">
                        <h3 className="text-sm font-bold text-emerald-900 flex items-center gap-2">
                          <CheckCircle size={16} className="text-emerald-600" />
                          รายการตัดตั๋วสำเร็จในรอบนี้ (Settled / Consumed)
                        </h3>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm min-w-full">
                          <thead className="bg-gray-50 text-xs text-gray-500 uppercase whitespace-nowrap">
                            <tr>
                              <th className="px-4 py-3 text-left">Reservation ID</th>
                              <th className="px-4 py-3 text-left">Redemption ID</th>
                              <th className="px-4 py-3 text-left">เลขที่เอกสารตัดตั๋ว</th>
                              <th className="px-4 py-3 text-right">จำนวนตัน</th>
                              <th className="px-4 py-3 text-center">สถานะ</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50">
                            {settleResult.settlements.map((st, idx) => (
                              <tr key={idx} className="hover:bg-emerald-50/30">
                                <td className="px-4 py-2.5 font-mono text-xs font-semibold text-gray-700 whitespace-nowrap">
                                  #{st.reservationId}
                                </td>
                                <td className="px-4 py-2.5 font-mono text-xs text-gray-600 whitespace-nowrap">
                                  {st.redemptionId}
                                </td>
                                <td className="px-4 py-2.5 font-mono text-xs text-[#0C447C] whitespace-nowrap">
                                  {st.redemptionDocuNo || st.nativeDocuNo || st.docuNo || '-'}
                                </td>
                                <td className="px-4 py-2.5 text-right font-bold text-gray-800 tabular-nums whitespace-nowrap">
                                  {(st.matchedQty ?? st.settledQty ?? st.qty) != null
                                    ? `${formatQty(st.matchedQty ?? st.settledQty ?? st.qty, 3)} ตัน`
                                    : '-'}
                                </td>
                                <td className="px-4 py-2.5 text-center whitespace-nowrap">
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">
                                    CONSUMED
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              ) : null;
            })()}

            <AccountBooksPanel />

            <NativeCutReviewQueue canReview={canSettle} />
            <CouponBridgeQueue />

            <section className="bg-white rounded-2xl border border-gray-200 p-4 sm:p-5" aria-labelledby="verify-116-title">
              <h3 id="verify-116-title" className="text-sm font-bold text-gray-800">ตรวจใบขนหลังบันทึกใน WinSpeed</h3>
              <p className="text-xs text-gray-600 mt-1">หาก WinSpeed เปิดหน้าพิมพ์โดยไม่แสดงผลบันทึก ให้ตรวจเลขใบขนก่อนทำรายการซ้ำ</p>
              <div className="flex flex-wrap gap-2 mt-3">
                <label className="sr-only" htmlFor="verify-116-number">เลขใบขน 116</label>
                <input id="verify-116-number" value={verifyNumber} maxLength={25}
                  onChange={e => { verifyGeneration.current++; setVerifyNumber(e.target.value); setVerifyResult(null); setVerifyError(null); setVerifyBusy(false); }}
                  placeholder="เลขใบขน 116" className="border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                <button type="button" disabled={!canSettle || verifyBusy || !verifyNumber.trim()}
                  onClick={handleVerifyRedemption} className="px-4 py-2 rounded-lg bg-[#0C447C] text-white text-sm font-bold disabled:opacity-50">
                  {verifyBusy ? 'กำลังตรวจ...' : 'ตรวจใบขน'}
                </button>
              </div>
              {verifyError && <p role="alert" className="text-sm text-red-700 mt-3">{verifyError}</p>}
              {verifyResult && <div role="status" className={`mt-3 rounded-lg p-3 text-sm ${verifyResult.status === 'PRESENT' ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
                {verifyResult.status === 'PRESENT'
                  ? `พบใบขน ${verifyResult.number} และรายละเอียด ${verifyResult.lineCount} บรรทัด ณ เวลาตรวจ กรุณาตรวจสถานะและยอดก่อนดำเนินการต่อ`
                  : `ยังไม่พบใบขน ${verifyResult.number} ที่ยืนยันได้ในช่วงข้อมูลและสิทธิ์ของคุณ กรุณาตรวจสอบกับผู้ดูแลก่อนบันทึกซ้ำ`}
              </div>}
              {canSettle && verifyResult?.editTarget && <NativeEditApprovalForm target={verifyResult.editTarget} />}
            </section>

            {/* Manual settle dialog modal (FR-1) */}
            {documentCuts.length > 0 && (
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                <div role="dialog" aria-modal="true" aria-labelledby="document-settlement-title"
                  className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white shadow-xl">
                  <div className="border-b px-6 py-4">
                    <h3 id="document-settlement-title" className="font-bold text-[#0C447C]">ตรวจหลักฐานและจับคู่ใบขนทั้งใบ</h3>
                    <p className="mt-1 text-sm text-gray-600">ใบขน {documentCuts[0].docuNo} บันทึกใน WinSpeed แล้ว กรุณาตรวจหลักฐานและเลือกรายการจองสำหรับตั๋วทุกบรรทัด</p>
                  </div>
                  <div className="space-y-4 p-6">
                    {documentCuts.map(cut => (
                      <label key={cut.couponId} className="block rounded-xl border border-gray-200 p-3 text-sm">
                        <span className="font-semibold">ตั๋ว {cut.couponNo || `#${cut.couponId}`} · {cut.goodQty} ตัน</span>
                        <select value={documentSelections[String(cut.couponId)] || ''} disabled={documentBusy}
                          onChange={e => setDocumentSelections(old => ({...old,[String(cut.couponId)]:e.target.value}))}
                          className="mt-2 w-full rounded-lg border border-gray-300 p-2">
                          <option value="">เลือกรายการจองหลังตรวจหลักฐาน</option>
                          {cut.candidateReservations.map(c => <option key={c.id} value={String(c.id)}>
                            จอง #{c.id} · คงเหลือ {c.remainingReservedQty ?? c.reservedQty} ตัน
                          </option>)}
                        </select>
                      </label>
                    ))}
                    <label className="block text-sm font-semibold">เหตุผลและหลักฐานที่ตรวจ (อย่างน้อย 10 ตัวอักษร)
                      <textarea value={documentReason} onChange={e => setDocumentReason(e.target.value)} maxLength={500}
                        disabled={documentBusy} className="mt-2 w-full rounded-lg border border-gray-300 p-2" rows={3} />
                    </label>
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input type="checkbox" checked={documentOverridePlate} disabled={documentBusy}
                        onChange={e => setDocumentOverridePlate(e.target.checked)} />
                      ยืนยันยกเว้นทะเบียนรถสำหรับรายการในใบนี้ โดยบันทึกเหตุผลไว้ใน audit
                    </label>
                    {documentError && <p role="alert" className="text-sm text-red-700">{documentError}</p>}
                  </div>
                  <div className="flex justify-end gap-2 border-t bg-gray-50 px-6 py-4">
                    <button type="button" disabled={documentBusy} onClick={() => setDocumentCuts([])} className="rounded-lg border px-4 py-2 text-sm">ยกเลิก</button>
                    <button type="button" onClick={submitDocumentReview}
                      disabled={documentBusy || documentReason.trim().length < 10 || documentCuts.some(cut => !documentSelections[String(cut.couponId)])}
                      className="rounded-lg bg-[#0C447C] px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">
                      {documentBusy ? 'กำลังบันทึก...' : 'ยืนยันจับคู่ทั้งใบ'}
                    </button>
                  </div>
                </div>
              </div>
            )}
            {manualCut && (
              <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
                <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-gray-100 overflow-hidden flex flex-col max-h-[90vh]">
                  <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-[#0C447C] text-white">
                    <h3 className="font-bold text-base flex items-center gap-2">
                      <Ticket size={18} /> จับคู่ตัดตั๋วแบบแมนนวล (Manual Settle)
                    </h3>
                    <button onClick={() => setManualCut(null)} className="text-white/80 hover:text-white">
                      <X size={18} />
                    </button>
                  </div>

                  <div className="p-6 space-y-4 overflow-y-auto flex-1">
                    {manualError && (
                      <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
                        <AlertCircle size={16} className="shrink-0 mt-0.5" />
                        <span>{manualError}</span>
                      </div>
                    )}

                    <div className="bg-gray-50 rounded-xl p-3.5 border border-gray-100 space-y-1.5 text-xs text-gray-700">
                      <div className="font-bold text-gray-800 text-sm">ข้อมูลการตัดตั๋วจาก WINSpeed</div>
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <div><span className="text-gray-400">เลขตั๋ว:</span> <span className="font-mono font-bold text-[#0C447C]">{manualCut.couponNo || (manualCut.couponId ? `#${manualCut.couponId}` : '-')}</span></div>
                        <div><span className="text-gray-400">เลขที่เอกสาร:</span> <span className="font-mono font-bold">{manualCut.docuNo}</span></div>
                        <div><span className="text-gray-400">Redemption ID:</span> <span className="font-mono">{manualCut.redemptionId}</span></div>
                        <div><span className="text-gray-400">วันที่ตัดตั๋ว:</span> <span>{manualCut.docuDate ? formatThaiDate(manualCut.docuDate) : '-'}</span></div>
                        <div><span className="text-gray-400">จำนวนตัด:</span> <span className="font-bold text-emerald-700">{manualCut.goodQty} ตัน</span></div>
                        <div><span className="text-gray-400">ทะเบียนรถ:</span> <span className="font-mono">{manualCut.plate || '-'}</span></div>
                        <div className="col-span-2"><span className="text-gray-400">ผู้รับ (IssueName):</span> <span>{manualCut.receiver || '-'}</span></div>
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        เลือกรายการจองคูปอง (Reservation) <span className="text-red-500">*</span>
                      </label>
                      {manualCut.candidateReservations && manualCut.candidateReservations.length > 0 ? (
                        <select
                          value={manualResId}
                          onChange={e => setManualResId(e.target.value)}
                          className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                        >
                          <option value="">-- เลือกรายการจอง --</option>
                          {manualCut.candidateReservations.map(c => (
                            <option key={c.id} value={String(c.id)}>
                              จอง #{c.id} - บิล: {c.carrierDocuNo || c.carrierSoId || '-'} | ทะเบียน: {c.plate || '-'} | ยอดคงเหลือ: {c.remainingReservedQty ?? c.reservedQty} ตัน {c.beneficiaryName ? `(${c.beneficiaryName})` : ''}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          placeholder="ระบุ Reservation ID เช่น 18"
                          value={manualResId}
                          onChange={e => setManualResId(e.target.value)}
                          className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                        />
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        จำนวนตัดที่บันทึก (ตัน)
                      </label>
                      <ThaiNumberInput
                        decimals="auto"
                        maxDecimals={3}
                        min={0}
                        value={manualQty}
                        onChange={setManualQty}
                        className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-xs font-bold text-gray-700">
                          เหตุผลการจับคู่แบบแมนนวล <span className="text-red-500">*</span>
                        </label>
                        <span className={`text-[11px] ${manualReason.trim().length >= 10 ? 'text-emerald-600 font-bold' : 'text-gray-400'}`}>
                          {manualReason.trim().length}/10 ตัวอักษร
                        </span>
                      </div>
                      <textarea
                        rows={3}
                        value={manualReason}
                        onChange={e => setManualReason(e.target.value)}
                        placeholder="ระบุเหตุผล เช่น วันที่ตัดตั๋วบันทึกก่อนยืนยันเนื่องจาก WinSpeed ตัดรอบข้ามเที่ยงคืน ตรวจสอบทะเบียนและผู้รับสิทธิ์ตรงกัน ได้รับอนุมัติจากผู้จัดการแล้ว"
                        className="w-full border border-gray-300 rounded-xl p-3 text-xs focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                      />
                      {manualReason.trim().length > 0 && manualReason.trim().length < 10 && (
                        <p className="text-[11px] text-amber-600 mt-1">
                          เหตุผลต้องมีความยาวอย่างน้อย 10 ตัวอักษร (เพื่อความถูกต้องในการตรวจสอบย้อนหลัง)
                        </p>
                      )}
                    </div>

                    <label className="flex items-start gap-2 text-xs text-gray-700">
                      <input
                        type="checkbox"
                        checked={manualOverridePlate}
                        onChange={e => setManualOverridePlate(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        ยืนยันจับคู่แม้ทะเบียนรถในใบตัดตั๋วไม่ตรงกับทะเบียนของเที่ยวที่จอง
                        <span className="block text-[11px] text-gray-400">ระบบจะบันทึกว่าเป็นการยกเว้นทะเบียนไว้ในหลักฐาน</span>
                      </span>
                    </label>

                    <div className="space-y-2 rounded-xl border border-amber-200/80 bg-amber-50/40 p-3">
                      <label className="flex items-start gap-2 text-xs text-gray-700">
                        <input
                          type="checkbox"
                          checked={manualOverrideBeneficiary}
                          onChange={e => {
                            setManualOverrideBeneficiary(e.target.checked);
                            if (!e.target.checked) setManualOverrideBeneficiaryReason('');
                          }}
                          className="mt-0.5"
                          data-testid="checkbox-override-beneficiary"
                        />
                        <span>
                          ยกเว้นการตรวจชื่อผู้รับ (IssueName)
                          <span className="block text-[11px] text-gray-500">ใช้เมื่อใบตัดตั๋ว WinSpeed ไม่ระบุชื่อผู้รับ หรือชื่อผู้รับไม่ตรงกับชื่อผู้รับสิทธิ์ในระบบ</span>
                        </span>
                      </label>
                      {manualOverrideBeneficiary && (
                        <div>
                          <label className="block text-[11px] font-bold text-amber-900 mb-1">
                            เหตุผลที่ยกเว้นการตรวจชื่อผู้รับ <span className="text-red-500">*</span>
                          </label>
                          <input
                            type="text"
                            maxLength={200}
                            value={manualOverrideBeneficiaryReason}
                            onChange={e => setManualOverrideBeneficiaryReason(e.target.value)}
                            placeholder="ระบุเหตุผล เช่น ใบตัดตั๋ว 116 ใน WinSpeed ไม่กรอก IssueName และตรวจเอกสารตราชั่งตรงกันแล้ว"
                            className="w-full border border-amber-300 bg-white rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-amber-400"
                            data-testid="input-override-beneficiary-reason"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setManualCut(null)}
                      className="px-4 py-2 rounded-xl text-xs font-semibold border border-gray-300 text-gray-600 hover:bg-gray-100"
                    >
                      ยกเลิก
                    </button>
                    <button
                      type="button"
                      disabled={
                        manualSubmitting ||
                        !manualResId ||
                        manualReason.trim().length < 10 ||
                        (manualOverrideBeneficiary && !manualOverrideBeneficiaryReason.trim())
                      }
                      onClick={submitManualSettle}
                      className="px-4 py-2 rounded-xl text-xs font-bold bg-[#0C447C] text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm flex items-center gap-1.5"
                    >
                      {manualSubmitting ? <RefreshCw size={14} className="animate-spin" /> : <CheckCircle size={14} />}
                      {manualSubmitting ? 'กำลังบันทึก...' : 'ยืนยันการตัดตั๋ว'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {summary && !summary.tsAvailable && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex gap-3 text-sm text-amber-700">
                <Info size={18} className="mt-0.5 shrink-0" /> TruckScale ไม่พร้อมใช้งาน — การกระทบยอดน้ำหนักจะแสดงเป็น "ไม่พร้อม" จนกว่าจะเชื่อมต่อได้
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-6 gap-4">
              {card(<Scale size={20} />, 'ใบสั่งขายทั้งหมด (SOHD)', summary !== null ? summary.total : '–', 'bg-blue-50 text-blue-600')}
              {card(<FileCheck2 size={20} />, 'ผ่านเกณฑ์ปฏิบัติการ', summary !== null ? (summary.operationallyQualified ?? '–') : '–', 'bg-cyan-50 text-cyan-600')}
              {card(<FileCheck2 size={20} />, 'พบใบกำกับ', summary !== null ? ((summary.invoiceFound ?? summary.postedInvoice ?? 0) + (summary.partialInvoiced ?? 0)) : '–', 'bg-amber-50 text-amber-600')}
              {card(<CheckCircle size={20} />, 'GL ยืนยันแล้ว', summary !== null ? (summary.glVerified ?? '–') : '–', 'bg-green-50 text-green-600')}
              {card(<AlertTriangle size={20} />, 'ต้องตรวจ / กำกวม', summary !== null ? ((summary.exception ?? 0) + (summary.ambiguous ?? 0)) : '–', 'bg-red-50 text-red-500')}
              {card(<CheckCircle size={20} />, 'ปกติ (OK)', summary !== null ? summary.ok : '–', 'bg-emerald-50 text-emerald-600')}
            </div>

            <div className="flex flex-wrap gap-2">
              {([['', 'ทั้งหมด'], ['EXCEPTION', 'ต้องตรวจ'], ['AMBIGUOUS', 'กำกวม (Candidate)'], ['RESOLVED', 'จัดการแล้ว'], ['OK', 'ปกติ']] as const).map(([v, l]) => (
                <button key={v} onClick={() => setFilter(v)}
                  className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition ${filter === v ? 'bg-[#0C447C] text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'}`}>{l}</button>
              ))}
            </div>

            <div className="bg-white rounded-none sm:rounded-lg sm:rounded-2xl border-y sm:border border-gray-100 shadow-sm sm:shadow-sm shadow-none overflow-hidden">
              <div className="overflow-x-auto w-full scrollbar-hide">
              <table className="w-full text-sm min-w-full">
                <thead className="whitespace-nowrap">
                  <tr className="bg-gray-50 text-gray-500 text-xs uppercase">
                    <th className="text-left px-4 py-3 whitespace-nowrap">บิล / วันที่</th>
                    <th className="text-left px-4 py-3 whitespace-nowrap">ลูกค้า / ทะเบียน</th>
                    <th className="text-left px-4 py-3 whitespace-nowrap">น้ำหนัก (App ↔ TS)</th>
                    <th className="text-left px-4 py-3 whitespace-nowrap">ใบกำกับ & Native GL</th>
                    <th className="text-left px-4 py-3 whitespace-nowrap">เกณฑ์ปฏิบัติการ</th>
                    <th className="text-right px-4 py-3 whitespace-nowrap">การจัดการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {loading && <tr><td colSpan={6} className="px-4 py-10 text-center text-gray-400 whitespace-nowrap">กำลังโหลด…</td></tr>}
                  {!loading && cases.length === 0 && <tr><td colSpan={6} className="px-4 py-10 text-center text-gray-400 whitespace-nowrap">ไม่พบรายการ</td></tr>}
                  {!loading && cases.map(c => (
                    <tr key={c.soId} className={c.overall === 'EXCEPTION' ? 'bg-red-50/40' : (c.overall === 'AMBIGUOUS' ? 'bg-amber-50/30' : '')}>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-semibold text-gray-800">{c.soDocuNo || c.wsDocuNo || c.wfRef || c.soId}</div>
                        <div className="text-xs text-gray-400">{c.shipDate}</div>
                        {c.wfRef && c.wfRef !== (c.soDocuNo || c.wsDocuNo) && (
                          <div className="text-[10px] text-gray-400">Ref: {c.wfRef}</div>
                        )}
                        {c.fulfillmentStatus === 'UNKNOWN' && (
                          <span className="text-[10px] text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">หลักฐานส่งไม่ครบ</span>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="text-gray-700 font-medium">{c.custName}</div>
                        <div className="text-xs text-gray-400">{c.truckPlate || '–'} · movebill {c.movebill || '–'}</div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge(weighKind(c.weigh) as 'ok' | 'exc' | 'muted' | 'warn')}`}>{WEIGH_LABEL[c.weigh]}</span>
                        <div className="text-xs text-gray-500 mt-1">
                          {c.netApp != null ? `${c.netApp.toLocaleString()} kg` : '–'}
                          {c.netTs != null && <> ↔ {c.netTs.toLocaleString()} kg</>}
                          {c.variance != null && c.variance !== 0 && <span className={Math.abs(c.variance) > 50 ? 'text-red-500 font-semibold' : 'text-gray-400'}> ({c.variance > 0 ? '+' : ''}{c.variance})</span>}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge(c.invoiceStatus === 'INVOICE_FOUND' ? 'info' : (c.invoiceStatus === 'PARTIAL_INVOICED' ? 'warn' : (c.invoiceStatus === 'CANCELLED' ? 'exc' : 'muted')))}`}>
                            {INVOICE_STATUS_LABEL[c.invoiceStatus] || c.invoiceStatus}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge(glKind(c.verifiedGlStatus) as 'ok' | 'exc' | 'muted' | 'warn')}`}>
                            {GL_STATUS_LABEL[c.verifiedGlStatus] || c.verifiedGlStatus}
                          </span>
                        </div>
                        {c.invoices && c.invoices.length > 0 ? (
                          <div className="text-xs text-gray-500 mt-1 space-y-0.5">
                            {c.invoices.map((inv, idx) => (
                              <div key={idx} className="font-mono text-[11px] flex items-center gap-1">
                                <span className={inv.docuStatus === 'C' ? 'line-through text-red-500' : ''}>{inv.docuNo}</span>
                                {inv.docuStatus === 'C' && (
                                  <span className="text-[10px] px-1 py-0.2 rounded bg-red-100 text-red-700 font-sans">ยกเลิก</span>
                                )}
                                {inv.provenance === 'CANDIDATE_FALLBACK' && (
                                  <span className="text-[10px] px-1 py-0.2 rounded bg-amber-100 text-amber-700 font-sans">Candidate</span>
                                )}
                                {inv.provenance === 'HEADER_SO_REF_UNALLOCATED' && (
                                  <span className="text-[10px] px-1 py-0.2 rounded bg-gray-100 text-gray-600 font-sans">ยอดไม่ระบุบรรทัด</span>
                                )}
                                {inv.lineQty != null ? ` · ${formatQty(inv.lineQty, 3)} ตัน` : ''}
                                {inv.lineAmnt != null ? ` · ฿${formatMoney(inv.lineAmnt)}` : ''}
                                {inv.postGL ? ` · GL:${inv.postGL}` : ''}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="text-xs text-gray-400 mt-1">ยังไม่มีเอกสารใบกำกับ</div>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge(c.operationalReadiness === 'QUALIFIED' ? 'ok' : 'muted')}`}>
                          {c.operationalReadiness === 'QUALIFIED' ? 'ผ่านเกณฑ์ปฏิบัติการ' : 'ยังไม่พร้อม'}
                        </span>
                        {c.readinessReasons && c.readinessReasons.length > 0 && (
                          <div className="text-[11px] text-amber-700 mt-1 max-w-[200px] truncate" title={c.readinessReasons.join(' | ')}>
                            {c.readinessReasons[0]}{c.readinessReasons.length > 1 ? ` (+${c.readinessReasons.length - 1})` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex flex-col items-end gap-1.5">
                          {(['VARIANCE', 'TS_NOT_FOUND', 'NO_WEIGH', 'UNLINKED', 'TS_UNAVAILABLE', 'CANDIDATE_MATCH'].includes(c.weigh) || c.weighResolution) &&
                            <div className="flex items-center gap-1"><span className="text-[10px] text-gray-400">น้ำหนัก</span><ResolveBtns c={c} type="WEIGH" info={c.weighResolution} /></div>}
                          {(c.invoiceStatus === 'NO_INVOICE' || c.invoiceStatus === 'CANCELLED' || c.invoiceResolution) &&
                            <div className="flex items-center gap-1"><span className="text-[10px] text-gray-400">ใบกำกับ</span><ResolveBtns c={c} type="INVOICE" info={c.invoiceResolution} /></div>}
                          {c.overall === 'OK' && <CheckCircle size={16} className="text-green-500" />}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
