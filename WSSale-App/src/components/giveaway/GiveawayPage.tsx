import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Gift, RefreshCw, Plus, X, Package, ChevronLeft, Search, Link2, UserCheck, ShieldAlert, ClipboardCheck } from 'lucide-react';
import {
  fetchGiveawayRegions,
  fetchGiveawayBudgetLines,
  fetchGiveawayWithdrawals,
  fetchGiveawayWithdrawalsDateReview,
  fetchGiveawayItems,
  createGiveawayWithdrawal,
  fetchGiveawayQuotaLoans,
  fetchGiveawayQuotaLoanLenders,
  fetchGiveawayIcQuarantine,
  fetchGiveawayHandoutQueue,
  syncGiveawayWinSpeedIc,
  fetchGiveawayStockReconcile,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { useCan } from '../../utils/capabilities';
import { GiveawayQuotaSettings } from './GiveawayQuotaSettings';
import { GiveawayQuotaLoansPanel } from './GiveawayQuotaLoansPanel';
import { GiveawayIcQuarantinePanel } from './GiveawayIcQuarantinePanel';
import { GiveawayHandoutQueuePanel } from './GiveawayHandoutQueuePanel';
import { GiveawayBorrowModal } from '../sales/GiveawayBorrowModal';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { formatThaiDate } from '../../utils/date';
import { appAlert } from '../ui/AppAlert';
import {
  evaluateGiveawayAvailability,
  resolveGiveawayCentralNet,
  resolveGiveawayPersonalNet,
} from '../../utils/giveaway';
import type {
  GiveawayRegion,
  GiveawayBudgetLine,
  GiveawayWithdrawal,
  GiveawayItem,
  GiveawayStockReconcileResponse,
  GiveawayIcQuarantineSummary,
} from '../../types';

const TH_MONTHS = ['', 'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const TYPE_LABEL: Record<string, string> = { BAG: 'กระเป๋า(สูตร)', SHIRT: 'เสื้อ', BANNER: 'แบนเนอร์', OTHER: 'อื่นๆ' };
const QUARANTINE_RESOLVER_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];
const QUARANTINE_VIEWER_ROLES = ['SALES', 'COUNTER_SALES', 'APPROVER', ...QUARANTINE_RESOLVER_ROLES];

export function GiveawayPage() {
  const user = useAuthStore(s => s.user);
  const role = user?.role || '';
  const canWithdraw = ['SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'APPROVER', 'C_LEVEL'].includes(role);
  const canSyncIc = ['ADMIN', 'ACCOUNTING', 'MANAGER', 'C_LEVEL'].includes(role);
  const canResolveQuarantine = QUARANTINE_RESOLVER_ROLES.includes(role);
  const canViewQuarantine = QUARANTINE_VIEWER_ROLES.includes(role);

  const [regions, setRegions] = useState<GiveawayRegion[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [selected, setSelected] = useState<GiveawayRegion | null>(null);
  const [lines, setLines] = useState<GiveawayBudgetLine[]>([]);
  const [log, setLog] = useState<GiveawayWithdrawal[]>([]);
  const [dateReview, setDateReview] = useState<GiveawayWithdrawal[] | null>([]);
  const detailRequest = useRef(0);
  const loadRequestRef = useRef(0);
  const [pendingLoanCount, setPendingLoanCount] = useState(0);
  const [quarantineSummary, setQuarantineSummary] = useState<GiveawayIcQuarantineSummary>({
    pendingCount: 0,
    pendingQty: 0,
    sourceCancelledCount: 0,
    clearedCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [syncingIc, setSyncingIc] = useState(false);
  const [showReconcile, setShowReconcile] = useState(false);
  const [showQuarantineTop, setShowQuarantineTop] = useState(false);
  const [showHandoutTop, setShowHandoutTop] = useState(false);
  const [handoutPendingCount, setHandoutPendingCount] = useState(0);
  const [reconcileData, setReconcileData] = useState<GiveawayStockReconcileResponse | null>(null);
  const [reconcileLoading, setReconcileLoading] = useState(false);
  const [reconcileSearch, setReconcileSearch] = useState('');
  const [tab, setTab] = useState<'budget' | 'log' | 'requests' | 'handout' | 'quarantine' | 'settings'>('budget');
  const can = useCan();
  const canBorrow = can('giveaway.borrow');
  const [showWd, setShowWd] = useState(false);
  const [showLoans, setShowLoans] = useState(false);
  const [borrowFromWd, setBorrowFromWd] = useState<{
    goodId: string;
    brand: string;
    itemName: string;
    requiredQty: number;
  } | null>(null);

  const periodYear = new Date().getFullYear() + 543;

  const loadReconcile = useCallback(async () => {
    setReconcileLoading(true);
    try {
      const data = await fetchGiveawayStockReconcile(periodYear);
      setReconcileData(data);
      if (data?.quarantineSummary) {
        setQuarantineSummary(prev => ({
          ...prev,
          pendingCount: data.quarantineSummary!.pendingCount,
          pendingQty: data.quarantineSummary!.pendingQty,
          sourceCancelledCount: data.quarantineSummary!.sourceCancelledCount,
        }));
      }
    } catch (e) {
      console.error(e);
    } finally {
      setReconcileLoading(false);
    }
  }, [periodYear]);

  const load = useCallback(async () => {
    const reqId = ++loadRequestRef.current;
    setLoading(true);
    try {
      const [regList, loanRes, qRes, hRes] = await Promise.all([
        fetchGiveawayRegions(),
        canBorrow
          ? fetchGiveawayQuotaLoans().catch(() => null)
          : Promise.resolve(null),
        canViewQuarantine
          ? fetchGiveawayIcQuarantine({ year: periodYear, status: 'PENDING' }).catch(() => null)
          : Promise.resolve(null),
        fetchGiveawayHandoutQueue({ tab: 'PENDING', year: periodYear }).catch(() => null),
      ]);
      if (reqId !== loadRequestRef.current) return;
      setRegions(regList);
      if (loanRes?.items) {
        setPendingLoanCount(loanRes.items.filter(i => i.status === 'PENDING').length);
      }
      if (qRes?.summary) {
        setQuarantineSummary(qRes.summary);
      }
      if (hRes?.summary) {
        setHandoutPendingCount(Number(hRes.summary.pendingCount || 0));
      }
    } catch (e) {
      if (reqId !== loadRequestRef.current) return;
      console.error(e);
    } finally {
      if (reqId === loadRequestRef.current) {
        setLoading(false);
      }
    }
  }, [canBorrow, canViewQuarantine, periodYear]);

  useEffect(() => {
    void load();
  }, [load]);

  const openRegion = useCallback(async (r: GiveawayRegion) => {
    const requestId = ++detailRequest.current;
    setSelected(r);
    setLines([]);
    setLog([]);
    setDateReview([]);
    try {
      const [bl, wl, uncertain] = await Promise.all([
        fetchGiveawayBudgetLines(r.Region, undefined, {
          salesUserId: r.SalesUserId ?? undefined,
          regionCode: r.RegionCode ?? undefined,
        }),
        fetchGiveawayWithdrawals(r.Region, undefined, r.SalesUserId ?? undefined),
        fetchGiveawayWithdrawalsDateReview(r.Region, undefined, r.SalesUserId ?? undefined).catch(() => null),
      ]);
      if (detailRequest.current !== requestId) return;
      setLines(bl);
      setLog(wl);
      setDateReview(uncertain);
    } catch (e) {
      if (detailRequest.current !== requestId) return;
      console.error(e);
      setLines([]);
      setLog([]);
      setDateReview(null);
    }
  }, []);

  const groupedRegions = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const filtered = !q
      ? regions
      : regions.filter(r =>
          [
            r.Region,
            r.RegionLabel,
            r.RegionCode,
            r.DisplayName,
            r.EmpName,
            r.EmpCode,
            r.PositionName,
            r.PositionCode,
            r.OrgUnit,
          ]
            .filter(Boolean)
            .some(v => String(v).toLowerCase().includes(q))
        );
    return Object.entries(
      filtered.reduce((acc, r) => {
        const groupKey = r.RegionCode ? `${r.RegionLabel || r.Region} [${r.RegionCode}]` : (r.RegionLabel || r.Region);
        if (!acc[groupKey]) acc[groupKey] = [];
        acc[groupKey].push(r);
        return acc;
      }, {} as Record<string, GiveawayRegion[]>)
    );
  }, [regions, searchTerm]);

  const orphanIcList = reconcileData?.orphanIcWithdrawals || [];
  const totalOrphanQty = useMemo(
    () => orphanIcList.reduce((sum, r) => sum + Number(r.Qty || 0), 0),
    [orphanIcList]
  );

  return (
    <div className="h-full flex flex-col" style={{ background: '#F1EFE8' }}>
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
            <Gift className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> ของแถม (Giveaway)
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">
            งบส่งเสริมการขายรายเขต & พนักงานขายตามผังองค์กร ปี {periodYear} · คุมสต็อคกลางสุทธิ (ห้ามติดลบ)
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const next = !showReconcile;
              setShowReconcile(next);
              if (next) {
                setShowQuarantineTop(false);
                setShowHandoutTop(false);
                void loadReconcile();
              }
            }}
            className={`rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${showReconcile ? 'bg-[#0C447C] text-white border-[#0C447C]' : 'border-blue-200 bg-white text-[#0C447C] hover:bg-blue-50'}`}
          >
            เทียบสต็อกคลัง vs โควตา
          </button>
          <button
            type="button"
            onClick={() => {
              const next = !showHandoutTop;
              setShowHandoutTop(next);
              if (next) {
                setShowReconcile(false);
                setShowQuarantineTop(false);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
              showHandoutTop
                ? 'bg-emerald-700 text-white border-emerald-700'
                : 'border-emerald-300 bg-white text-emerald-800 hover:bg-emerald-50'
            }`}
          >
            <ClipboardCheck size={13} />
            คิวจ่ายของแถม (703)
            {handoutPendingCount > 0 && (
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-black leading-none ${showHandoutTop ? 'bg-white/25 text-white' : 'bg-emerald-600 text-white'}`}>
                {handoutPendingCount}
              </span>
            )}
          </button>
          {canViewQuarantine && (
            <button
              type="button"
              onClick={() => {
                const next = !showQuarantineTop;
                setShowQuarantineTop(next);
                if (next) {
                  setShowReconcile(false);
                  setShowHandoutTop(false);
                }
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
                showQuarantineTop
                  ? 'bg-amber-600 text-white border-amber-600'
                  : 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
              }`}
            >
              <ShieldAlert size={13} />
              คิวพัก IC เกินโควต้า
              {quarantineSummary.pendingCount > 0 && (
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-black leading-none ${showQuarantineTop ? 'bg-white/25 text-white' : 'bg-amber-600 text-white'}`}>
                  {quarantineSummary.pendingCount}
                </span>
              )}
            </button>
          )}
          {canSyncIc && (
            <button
              type="button"
              disabled={syncingIc}
              onClick={async () => {
                setSyncingIc(true);
                try {
                  const res = await syncGiveawayWinSpeedIc();
                  await appAlert(
                    `ซิงค์ใบเบิก WinSpeed (703/704) สำเร็จ\n• เพิ่มใหม่: ${res.inserted} รายการ\n• จับคู่หักล้าง SaleApp: ${res.settledApp} รายการ\n• อัปเดต: ${res.updated} รายการ\n• ยกเลิกใน WinSpeed: ${res.cancelled} รายการ\n• ข้าม (ไม่เปลี่ยน): ${res.skippedRows} รายการ`,
                    'success'
                  );
                  await load();
                  if (selected) await openRegion(selected);
                  if (showReconcile) await loadReconcile();
                } catch (e) {
                  await appAlert((e as Error).message || 'ซิงค์ใบเบิกไม่สำเร็จ', 'error');
                } finally {
                  setSyncingIc(false);
                }
              }}
              className="flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
            >
              <RefreshCw size={13} className={syncingIc ? 'animate-spin' : ''} />
              {syncingIc ? 'กำลังซิงค์...' : 'ซิงค์ใบเบิก WinSpeed'}
            </button>
          )}
          {canBorrow && (
            <button
              type="button"
              onClick={() => setShowLoans(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-[#0C447C] hover:bg-blue-50"
            >
              ยืม/คืนโควต้า
              {pendingLoanCount > 0 && (
                <span className="rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-bold text-white leading-none">
                  {pendingLoanCount}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void load();
              if (showReconcile) void loadReconcile();
            }}
            className="h-9 w-9 flex items-center justify-center rounded-lg border border-gray-200 bg-white"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
        </div>
      </div>

      {showHandoutTop && (
        <div className="border-b border-gray-200 bg-white px-4 py-3 sm:px-6 max-h-[60vh] overflow-y-auto shadow-inner">
          <div className="flex justify-end mb-1">
            <button
              type="button"
              onClick={() => setShowHandoutTop(false)}
              className="p-1 text-gray-400 hover:text-gray-600 rounded"
              aria-label="ปิดคิวจ่ายของแถม"
            >
              <X size={16} />
            </button>
          </div>
          <GiveawayHandoutQueuePanel
            year={periodYear}
            onChanged={() => {
              void load();
              if (selected) void openRegion(selected);
              if (showReconcile) void loadReconcile();
            }}
          />
        </div>
      )}

      {showQuarantineTop && (
        <div className="border-b border-gray-200 bg-white px-4 py-3 sm:px-6 max-h-[55vh] overflow-y-auto shadow-inner">
          <div className="flex justify-end mb-1">
            <button
              type="button"
              onClick={() => setShowQuarantineTop(false)}
              className="p-1 text-gray-400 hover:text-gray-600 rounded"
              aria-label="ปิดคิวพัก IC"
            >
              <X size={16} />
            </button>
          </div>
          <GiveawayIcQuarantinePanel
            year={periodYear}
            filterUserId={canResolveQuarantine ? undefined : user?.id}
            onResolved={() => {
              void load();
              if (selected) void openRegion(selected);
              if (showReconcile) void loadReconcile();
            }}
          />
        </div>
      )}

      {showReconcile && (
        <div className="border-b border-gray-200 bg-white px-4 py-3 sm:px-6 max-h-[55vh] overflow-y-auto shadow-inner space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-[#0C447C] flex flex-wrap items-center gap-2">
                <span>เทียบสต็อกคลังจริง WinSpeed vs สต็อคกลางสุทธิ vs โควตา (ปี {reconcileData?.periodYear || periodYear})</span>
                {(reconcileData?.quarantineSummary?.pendingCount ?? 0) > 0 && (
                  <span className="rounded-full bg-amber-100 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                    พักยอด IC รอตรวจ {reconcileData!.quarantineSummary!.pendingCount} รายการ ({Number(reconcileData!.quarantineSummary!.pendingQty || 0).toLocaleString()} ชิ้น)
                  </span>
                )}
              </h2>
              <p className="text-[11px] text-gray-500">
                จุดตัดใบเบิกทั่วไป: {reconcileData?.cutoffDate || '-'} · ปฏิทิน PM00015: {reconcileData?.calendarCutoffDate || '-'}
                {reconcileData?.lastSyncedAt ? ` · ซิงค์ล่าสุด: ${formatThaiDate(reconcileData.lastSyncedAt, true)}` : ''}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  value={reconcileSearch}
                  onChange={e => setReconcileSearch(e.target.value)}
                  placeholder="ค้นหารหัส/ชื่อสินค้า..."
                  className="pl-8 pr-3 py-1 text-xs border border-gray-200 rounded-lg focus:outline-none focus:border-[#0C447C]"
                />
              </div>
              <button
                type="button"
                onClick={() => setShowReconcile(false)}
                className="p-1 text-gray-400 hover:text-gray-600 rounded"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {reconcileLoading ? (
            <p className="text-xs text-gray-400 py-4 text-center">กำลังโหลดข้อมูล...</p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] leading-tight">
                  <thead>
                    <tr className="text-gray-500 border-b border-gray-200 align-bottom">
                      <th className="text-left py-1.5 px-1.5">รหัส /<br />รายการสินค้า</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">สต็อกคลัง<br />WinSpeed</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">APP<br />รอตัด</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">Draft<br />ค้าง</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight text-[#0C447C]">สต็อคกลาง<br />สุทธิ</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">โควตา<br />ตั้งต้น</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">เบิกแล้ว<br />รวม</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">IC ไม่มี<br />แถวโควต้า</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">โควตา<br />คงเหลือรวม</th>
                      <th className="text-right py-1.5 px-1.5 leading-tight">ผลต่าง<br />(คลัง-โควตา)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {(reconcileData?.rows || [])
                      .filter(r => !reconcileSearch.trim() || `${r.GoodCode} ${r.GoodName}`.toLowerCase().includes(reconcileSearch.trim().toLowerCase()))
                      .map(r => {
                        const centralNet = resolveGiveawayCentralNet(r);
                        const orphanQty = Number(r.OrphanIcQty || 0);
                        return (
                          <tr key={r.GoodId} className={r.WarehouseStockQty < r.TotalRemainingQuota ? 'bg-amber-50/40' : ''}>
                            <td className="py-1.5 px-1.5 text-gray-700 min-w-[180px]">
                              <span className="font-mono text-[10px] mr-1 text-[#0C447C]">{r.GoodCode}</span>
                              {r.GoodName}
                            </td>
                            <td className={`py-1.5 px-1.5 text-right tabular-nums font-semibold whitespace-nowrap ${r.WarehouseStockQty <= 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                              {Number(r.WarehouseStockQty).toLocaleString()}
                            </td>
                            <td className="py-1.5 px-1.5 text-right tabular-nums text-gray-500 whitespace-nowrap">
                              {r.UnmatchedAppQty != null ? Number(r.UnmatchedAppQty).toLocaleString() : '-'}
                            </td>
                            <td className="py-1.5 px-1.5 text-right tabular-nums text-gray-500 whitespace-nowrap">
                              {r.OpenDraftQty != null ? Number(r.OpenDraftQty).toLocaleString() : '-'}
                            </td>
                            <td
                              className={`py-1.5 px-1.5 text-right tabular-nums font-bold whitespace-nowrap ${centralNet != null && centralNet <= 0 ? 'text-red-600' : 'text-[#0C447C]'}`}
                              title={`WinSpeed ${Number(r.WarehouseStockQty).toLocaleString()} − APP รอตัด ${Number(r.UnmatchedAppQty || 0).toLocaleString()} − Draft ค้าง ${Number(r.OpenDraftQty || 0).toLocaleString()}`}
                            >
                              {centralNet != null ? centralNet.toLocaleString() : '-'}
                            </td>
                            <td className="py-1.5 px-1.5 text-right tabular-nums text-gray-600 whitespace-nowrap">{Number(r.TotalBudgetQty).toLocaleString()}</td>
                            <td className="py-1.5 px-1.5 text-right tabular-nums text-gray-600 whitespace-nowrap">{Number(r.TotalWithdrawnQty).toLocaleString()}</td>
                            <td className={`py-1.5 px-1.5 text-right tabular-nums font-semibold whitespace-nowrap ${orphanQty > 0 ? 'text-amber-700' : 'text-gray-300'}`}>
                              {orphanQty > 0 ? orphanQty.toLocaleString() : '-'}
                            </td>
                            <td className="py-1.5 px-1.5 text-right tabular-nums font-semibold text-gray-800 whitespace-nowrap">
                              {Number(r.TotalRemainingQuota).toLocaleString()}
                            </td>
                            <td className={`py-1.5 px-1.5 text-right tabular-nums font-bold whitespace-nowrap ${r.StockVsQuotaDiff < 0 ? 'text-amber-700' : r.StockVsQuotaDiff === 0 ? 'text-emerald-600' : 'text-slate-600'}`}>
                              {r.StockVsQuotaDiff > 0 ? `+${Number(r.StockVsQuotaDiff).toLocaleString()}` : Number(r.StockVsQuotaDiff).toLocaleString()}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>

              {orphanIcList.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-bold text-amber-900">
                        รายการเบิก IC เดือนก่อนที่ไม่มีแถวโควต้า ({orphanIcList.length} กลุ่ม · รวม {totalOrphanQty.toLocaleString()} ชิ้น)
                      </h3>
                      <p className="text-[11px] text-amber-800/80">
                        รายการเหล่านี้ถูกตัดใน WinSpeed แล้วแต่ยังไม่มีแถวโควต้าของผู้เบิก จึงไม่ถูกหักในยอดโควต้าคงเหลือรวม (เป็นสาเหตุหลักที่โควต้าคงเหลือรวมสูงกว่าสต็อกคลัง WinSpeed)
                      </p>
                    </div>
                  </div>
                  <div className="overflow-x-auto rounded-lg border border-amber-200/80 bg-white">
                    <table className="w-full text-[11px]">
                      <thead>
                        <tr className="border-b border-amber-100 bg-amber-50/60 text-amber-900/80 whitespace-nowrap">
                          <th className="px-2.5 py-1.5 text-left">รหัส / สินค้า</th>
                          <th className="px-2.5 py-1.5 text-left">ผู้เบิก / รหัส</th>
                          <th className="px-2.5 py-1.5 text-left">ภาค</th>
                          <th className="px-2.5 py-1.5 text-left">เอกสาร WinSpeed</th>
                          <th className="px-2.5 py-1.5 text-right">จำนวนเอกสาร</th>
                          <th className="px-2.5 py-1.5 text-right">จำนวนชิ้น</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-amber-50">
                        {orphanIcList.map((o, idx) => {
                          const docText = Array.isArray(o.DocuNos) ? o.DocuNos.join(', ') : (o.DocuNos || '-');
                          return (
                            <tr key={`${o.GoodId}-${o.SalesUserId ?? o.EmpCode ?? idx}`}>
                              <td className="px-2.5 py-1.5 text-gray-800 whitespace-nowrap">
                                <span className="font-mono text-[10px] mr-1 text-[#0C447C]">{o.GoodCode}</span>
                                {o.GoodName}
                              </td>
                              <td className="px-2.5 py-1.5 text-gray-600 whitespace-nowrap">{o.EmpCode || (o.SalesUserId ? `User #${o.SalesUserId}` : '-')}</td>
                              <td className="px-2.5 py-1.5 text-gray-600 whitespace-nowrap">{o.Region || '-'}</td>
                              <td className="px-2.5 py-1.5 font-mono text-[10px] text-gray-600">{docText}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums text-gray-600">{Number(o.Count || 0).toLocaleString()}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums font-bold text-amber-800">{Number(o.Qty || 0).toLocaleString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {showLoans && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="ยืมคืนโควต้าของแถม"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => {
            setShowLoans(false);
            void load();
            if (selected) void openRegion(selected);
          }}
        >
          <div
            className="w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-gray-100 flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <h2 className="text-base font-bold text-[#0C447C] truncate">ยืม/คืนโควต้าของแถม (ขาย & ส่งเสริมการขาย)</h2>
                <p className="text-xs text-gray-500 truncate">
                  ยืมได้ทั้งในภาคเดียวกัน ต่างภาค และข้ามทีมขาย/ส่งเสริมการขาย โดยต้องมีสต็อคกลางคงเหลือสุทธิเพียงพอ
                </p>
              </div>
              <button
                type="button"
                aria-label="ปิดยืม/คืน"
                onClick={() => {
                  setShowLoans(false);
                  void load();
                  if (selected) void openRegion(selected);
                }}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg hover:bg-gray-100 shrink-0"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4">
              <GiveawayQuotaLoansPanel
                initialYear={periodYear}
                hideHeader
                onChanged={() => {
                  void load();
                  if (selected) void openRegion(selected);
                }}
              />
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-hidden flex">
        {/* Region / Org roster sidebar */}
        <div className={`${selected ? 'hidden lg:block' : 'w-full'} lg:w-full lg:max-w-xs border-r border-gray-200 overflow-y-auto p-4`}>
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-xs font-bold uppercase text-gray-400">เขตการขาย / พนักงาน ({regions.length})</h2>
          </div>
          <div className="relative mb-3">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              placeholder="ค้นหาภาค / พนักงาน / ตำแหน่ง..."
              className="w-full pl-8 pr-7 py-1.5 text-xs bg-white border border-gray-200 rounded-lg focus:outline-none focus:border-[#0C447C]"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {groupedRegions.length === 0 ? (
            <p className="text-xs text-gray-400 py-6 text-center">ไม่พบข้อมูลเขตการขายหรือพนักงานที่ตรงกัน</p>
          ) : (
            groupedRegions.map(([regionLabel, items]) => (
              <div key={regionLabel} className="mb-4">
                <h3 className="text-[11px] font-black uppercase text-gray-500 mb-2 tracking-wider px-1 border-l-2 border-[#0C447C] pl-2">
                  {regionLabel}
                </h3>
                <div className="space-y-2">
                  {items.map(r => {
                    const isSel =
                      selected?.SalesUserId != null && r.SalesUserId != null
                        ? selected.SalesUserId === r.SalesUserId && selected.Region === r.Region
                        : selected?.Region === r.Region && selected?.EmpCode === r.EmpCode;
                    const pct = r.TotalBudget ? (r.TotalWithdrawn / r.TotalBudget) * 100 : 0;
                    const empDisplay = r.DisplayName || r.EmpName || r.EmpCode || 'งบส่วนกลางประจำภาค';
                    const noQuotaYet = r.HasQuota === false || Number(r.ItemCount || 0) === 0;

                    return (
                      <div
                        key={`${r.RegionCode || r.Region}-${r.SalesUserId ?? r.EmpCode ?? 'region'}`}
                        onClick={() => void openRegion(r)}
                        className={`p-3 rounded-xl border cursor-pointer transition-all ${isSel ? 'border-blue-700 bg-blue-50 shadow-md' : 'border-gray-100 bg-white hover:border-blue-300'}`}
                      >
                        <div className="flex items-start justify-between gap-1.5 mb-0.5">
                          <div className="min-w-0">
                            <div className="text-sm font-bold text-[#0C447C] truncate">{empDisplay}</div>
                            {(r.PositionName || r.EmpCode) && (
                              <div className="text-[10px] text-gray-500 truncate mt-0.5">
                                {[r.PositionName, r.EmpCode ? `รหัส ${r.EmpCode}` : null].filter(Boolean).join(' · ')}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-col items-end gap-1 shrink-0">
                            {r.OverCount > 0 && (
                              <span
                                title={`มีรายการรอตรวจสอบ/พักยอดเดิม ${r.OverCount} รายการ`}
                                className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 font-bold whitespace-nowrap"
                              >
                                รอตรวจ {r.OverCount}
                              </span>
                            )}
                            {noQuotaYet && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200 font-semibold whitespace-nowrap">
                                ยังไม่ตั้งโควต้า
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="h-1.5 bg-gray-200 rounded-full overflow-hidden mb-1 mt-2">
                          <div
                            className="h-full rounded-full transition-all duration-500"
                            style={{ width: `${Math.min(100, pct)}%`, background: r.OverCount > 0 ? '#D97706' : '#0C447C' }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px] text-gray-500 mt-1">
                          <span>เบิก {Number(r.TotalWithdrawn).toLocaleString()} / {Number(r.TotalBudget).toLocaleString()}</span>
                          <span>{r.ItemCount} รายการ</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Detail */}
        <div className={`${!selected ? 'hidden' : 'flex'} lg:flex flex-1 flex-col overflow-hidden bg-white w-full`}>
          {selected ? (
            <>
              <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2 overflow-x-auto">
                <div className="flex items-center gap-1 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => setSelected(null)}
                    className="lg:hidden p-1.5 mr-1 -ml-2 text-gray-500 rounded-lg hover:bg-gray-100"
                  >
                    <ChevronLeft size={20} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('budget')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${tab === 'budget' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                    style={tab === 'budget' ? { background: '#0C447C' } : {}}
                  >
                    งบ + คงเหลือ
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('log')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${tab === 'log' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                    style={tab === 'log' ? { background: '#0C447C' } : {}}
                  >
                    ประวัติเบิก ({log.length})
                  </button>
                  {canBorrow && (
                    <button
                      type="button"
                      onClick={() => setTab('requests')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${tab === 'requests' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                      style={tab === 'requests' ? { background: '#0C447C' } : {}}
                    >
                      คำขอยืมโควต้า{pendingLoanCount > 0 ? ` (${pendingLoanCount})` : ''}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setTab('handout')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 ${tab === 'handout' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                    style={tab === 'handout' ? { background: '#047857' } : {}}
                  >
                    คิวจ่ายของแถม (703)
                    {handoutPendingCount > 0 && (
                      <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${tab === 'handout' ? 'bg-white/25 text-white' : 'bg-emerald-100 text-emerald-800'}`}>
                        {handoutPendingCount}
                      </span>
                    )}
                  </button>
                  {canViewQuarantine && (
                    <button
                      type="button"
                      onClick={() => setTab('quarantine')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 ${tab === 'quarantine' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                      style={tab === 'quarantine' ? { background: '#B45309' } : {}}
                    >
                      คิวพัก IC
                      {quarantineSummary.pendingCount > 0 && (
                        <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${tab === 'quarantine' ? 'bg-white/25 text-white' : 'bg-amber-100 text-amber-800'}`}>
                          {quarantineSummary.pendingCount}
                        </span>
                      )}
                    </button>
                  )}
                  {can('giveaway.budget') && (
                    <button
                      type="button"
                      onClick={() => setTab('settings')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${tab === 'settings' ? 'text-white' : 'text-gray-500 hover:bg-gray-100'}`}
                      style={tab === 'settings' ? { background: '#0C447C' } : {}}
                    >
                      ตั้งค่าโควต้า
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2 ml-auto">
                  <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700">
                    <UserCheck size={13} className="text-[#0C447C]" />
                    <span className="font-semibold">{selected.DisplayName || selected.EmpName || 'ส่วนกลางภาค'}</span>
                    <span className="text-slate-400">·</span>
                    <span>{selected.Region}</span>
                    {selected.PositionName && <span className="text-slate-400 text-[11px]">({selected.PositionName})</span>}
                  </div>
                  {canWithdraw && (
                    <button
                      type="button"
                      onClick={() => setShowWd(true)}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-white text-xs font-semibold"
                      style={{ background: '#0C447C' }}
                    >
                      <Plus size={14} /> บันทึกการเบิก
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4">
                {tab === 'budget' ? (
                  <table className="w-full text-xs min-w-full">
                    <thead className="whitespace-nowrap">
                      <tr className="text-gray-400 border-b border-gray-100">
                        <th className="text-left py-2 pr-2 whitespace-nowrap">ตรา</th>
                        <th className="text-left py-2 px-2 whitespace-nowrap">รหัส / รายการสินค้า</th>
                        <th className="text-left py-2 px-2 whitespace-nowrap">ผู้ถือโควต้า</th>
                        <th className="text-right py-2 px-2 whitespace-nowrap">งบ</th>
                        <th className="text-right py-2 px-2 whitespace-nowrap">เบิกแล้ว</th>
                        <th className="text-right py-2 px-2 whitespace-nowrap">คงเหลือสุทธิ</th>
                        <th className="text-right py-2 px-2 whitespace-nowrap">สต็อกคลัง (WinSpeed)</th>
                        <th className="text-right py-2 pl-2 whitespace-nowrap text-[#0C447C]">สต็อคกลางสุทธิ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {lines.map(l => {
                        const netAvail = resolveGiveawayPersonalNet(l);
                        const quarantined = Number(l.QuarantinedQty || 0);
                        const wsStock = l.WarehouseStockQty != null ? Number(l.WarehouseStockQty) : null;
                        const centralNet = resolveGiveawayCentralNet(l);
                        const wsLow = wsStock != null && wsStock < netAvail;
                        const wsEmpty = wsStock != null && wsStock <= 0;
                        const centralEmpty = centralNet != null && centralNet <= 0;
                        const labelName = l.GoodName || l.ItemName;
                        const centralTooltip =
                          wsStock != null
                            ? `WinSpeed: ${wsStock.toLocaleString()} − APP รอตัด: ${Number(l.UnmatchedAppQty || 0).toLocaleString()} − Draft ค้าง: ${Number(l.OpenDraftQty || 0).toLocaleString()}`
                            : undefined;
                        return (
                          <tr key={l.Id} className={quarantined > 0 ? 'bg-amber-50/30' : ''}>
                            <td className="py-2 pr-2 text-gray-500 whitespace-nowrap">{l.Brand}</td>
                            <td className="py-2 px-2 text-gray-700">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {l.GoodCode && (
                                  <span className="inline-flex items-center gap-0.5 font-mono text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-[#0C447C] border border-blue-100">
                                    <Link2 size={10} /> {l.GoodCode}
                                  </span>
                                )}
                                <span className="font-medium">{labelName}</span>
                                {quarantined > 0 && (
                                  <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 whitespace-nowrap">
                                    พักยอด {quarantined.toLocaleString()}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 px-2 text-gray-500 whitespace-nowrap">
                              {l.SalesUserName || <span className="text-gray-400 italic">ส่วนกลางภาค</span>}
                            </td>
                            <td className="py-2 px-2 text-right tabular-nums text-gray-600 whitespace-nowrap">
                              {Number(l.BudgetQty).toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right tabular-nums text-gray-600 whitespace-nowrap">
                              {Number(l.WithdrawnQty).toLocaleString()}
                            </td>
                            <td
                              className={`py-2 px-2 text-right tabular-nums font-bold whitespace-nowrap ${netAvail <= 0 ? 'text-amber-700' : 'text-emerald-700'}`}
                              title={Number(l.OwnOpenDraftQty || 0) > 0 ? `คงเหลือ ${Number(l.RemainingQty).toLocaleString()} − Draft ของผู้ถือ ${Number(l.OwnOpenDraftQty).toLocaleString()}` : undefined}
                            >
                              {netAvail.toLocaleString()}
                            </td>
                            <td
                              className={`py-2 px-2 text-right tabular-nums font-semibold whitespace-nowrap ${wsStock == null ? 'text-gray-300' : wsEmpty ? 'text-red-600' : wsLow ? 'text-amber-600' : 'text-gray-700'}`}
                            >
                              {wsStock == null ? '-' : wsStock.toLocaleString()}
                            </td>
                            <td
                              className={`py-2 pl-2 text-right tabular-nums font-bold whitespace-nowrap ${centralNet == null ? 'text-gray-300' : centralEmpty ? 'text-red-600' : centralNet < netAvail ? 'text-amber-600' : 'text-[#0C447C]'}`}
                              title={centralTooltip}
                            >
                              {centralNet == null ? '-' : centralNet.toLocaleString()}
                            </td>
                          </tr>
                        );
                      })}
                      {lines.length === 0 && (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-gray-300 whitespace-nowrap">
                            ยังไม่มีรายการโควต้า — ไปที่แท็บ &quot;ตั้งค่าโควต้า&quot; หรือ &quot;คำขอยืมโควต้า&quot; เพื่อรับโควต้า
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                ) : tab === 'log' ? (
                  <div>
                    {dateReview === null && (
                      <p role="status" className="mb-3 text-xs text-amber-700">
                        โหลดรายการรอตรวจวันที่ไม่สำเร็จ กรุณาลองเปิดเขตอีกครั้ง
                      </p>
                    )}
                    <table className="w-full text-xs min-w-full">
                      <thead className="whitespace-nowrap">
                        <tr className="text-gray-400 border-b border-gray-100">
                          <th className="text-left py-2 whitespace-nowrap">วันที่</th>
                          <th className="text-left py-2 whitespace-nowrap">เลขที่เอกสาร / หมายเหตุ</th>
                          <th className="text-left py-2 whitespace-nowrap">ตรา</th>
                          <th className="text-left py-2 whitespace-nowrap">รายการ</th>
                          <th className="text-right py-2 whitespace-nowrap">จ่ายออก</th>
                          <th className="text-center py-2 whitespace-nowrap">ที่มา / สถานะ</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {log.map(w => {
                          const isSettledApp = w.Source === 'APP' && w.ReconciledStatus === 'SETTLED';
                          const isVoidedNative = w.ReconciledStatus === 'VOIDED_IN_APP';
                          const isNativeIc = w.Source === 'APP_NATIVE_IC';
                          const isCancelledWs = w.ReconciledStatus === 'CANCELLED_IN_WS' || w.ReconciledStatus === 'DELETED_IN_WS';
                          const isWsReturn = w.Source === 'WINSPEED_IC' && Number(w.WinSpeedDocuType) === 704;
                          const isWsIssue = w.Source === 'WINSPEED_IC' && !isWsReturn;
                          const isMatchedWs = (isWsIssue || isNativeIc) && w.ReconciledStatus === 'MATCHED_APP';
                          const quarantined = Number(w.QuarantinedQty || 0);
                          const rowCls = (isCancelledWs || isVoidedNative) ? 'opacity-50 line-through' : isSettledApp ? 'opacity-65 bg-slate-50/70' : '';
                          const dateLabel = w.IssueDate
                            ? formatThaiDate(w.IssueDate)
                            : (w.IssueMonth ? TH_MONTHS[w.IssueMonth] : '-');
                          return (
                            <tr key={w.Id} className={rowCls}>
                              <td className="py-2 text-gray-500 whitespace-nowrap">{dateLabel}</td>
                              <td className="py-2 text-gray-500 whitespace-nowrap">
                                {w.WinSpeedDocuNo ? (
                                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 mr-1">
                                    {w.WinSpeedDocuNo}
                                  </span>
                                ) : null}
                                <span className="text-[11px]">{w.Note || '-'}</span>
                              </td>
                              <td className="py-2 text-gray-500 whitespace-nowrap">{w.Brand}</td>
                              <td className="py-2 text-gray-700 whitespace-nowrap">
                                {w.GoodCode && <span className="font-mono text-[10px] mr-1.5 text-[#0C447C]">[{w.GoodCode}]</span>}
                                {w.GoodName || w.ItemName}
                              </td>
                              <td className={`py-2 text-right tabular-nums whitespace-nowrap font-semibold ${isWsReturn ? 'text-emerald-700' : 'text-gray-700'}`}>
                                {Number(w.Qty).toLocaleString()}
                              </td>
                              <td className="py-2 text-center whitespace-nowrap">
                                <div className="inline-flex items-center gap-1">
                                  {quarantined > 0 && w.QuarantineStatus === 'PENDING' && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 font-bold">
                                      พักยอด {quarantined.toLocaleString()}
                                    </span>
                                  )}
                                  {isVoidedNative ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-700 font-semibold">
                                      ยกเลิกใบ 703 แล้ว
                                    </span>
                                  ) : isCancelledWs ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 font-semibold">
                                      ยกเลิกใน WinSpeed
                                    </span>
                                  ) : isNativeIc ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 font-semibold">
                                      ออก 703 จากระบบ
                                    </span>
                                  ) : isWsReturn ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">
                                      รับคืน WinSpeed (704)
                                    </span>
                                  ) : isWsIssue ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-blue-100 text-blue-800 font-semibold">
                                      ใบเบิก WinSpeed (703)
                                    </span>
                                  ) : isSettledApp ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-200 text-slate-700 font-semibold">
                                      SaleApp (จับคู่ 703 แล้ว · ไม่หักซ้ำ)
                                    </span>
                                  ) : w.Source === 'IMPORT' ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-500">
                                      IMPORT
                                    </span>
                                  ) : (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-800 font-semibold">
                                      SaleApp
                                    </span>
                                  )}
                                  {isMatchedWs && !isCancelledWs && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                                      จับคู่ SaleApp
                                    </span>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                        {log.length === 0 && (
                          <tr>
                            <td colSpan={6} className="py-8 text-center text-gray-300 whitespace-nowrap">
                              ยังไม่มีการเบิก
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                    {dateReview && dateReview.length > 0 && (
                      <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-3">
                        <p className="font-semibold text-amber-800">รอตรวจวันที่ ({dateReview.length} รายการที่โหลด)</p>
                        <p className="mt-1 text-xs text-amber-800">
                          ข้อมูลมีเพียงปีและเดือน จึงยังระบุไม่ได้ว่าอยู่ก่อนหรือหลังวันเริ่มข้อมูล แสดงสูงสุด 300 รายการ; ยอดคงเหลือยังคำนวณรวมรายการเหล่านี้
                        </p>
                        <ul className="mt-2 space-y-1 text-xs text-amber-900">
                          {dateReview.map(w => (
                            <li key={w.Id}>
                              #{w.Id} · {(w.IssueMonth != null && TH_MONTHS[w.IssueMonth]) || 'เดือนผิดปกติหรือไม่ระบุ'} · {w.GoodName || w.ItemName} · {Number(w.Qty).toLocaleString()} · {w.Source}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ) : tab === 'requests' ? (
                  <GiveawayQuotaLoansPanel
                    initialYear={periodYear}
                    borrowerUserId={selected.SalesUserId ?? undefined}
                    onChanged={() => {
                      void load();
                      void openRegion(selected);
                    }}
                  />
                ) : tab === 'handout' ? (
                  <GiveawayHandoutQueuePanel
                    year={periodYear}
                    onChanged={() => {
                      void load();
                      void openRegion(selected);
                      if (showReconcile) void loadReconcile();
                    }}
                  />
                ) : tab === 'quarantine' ? (
                  <GiveawayIcQuarantinePanel
                    year={periodYear}
                    filterUserId={canResolveQuarantine ? (selected.SalesUserId ?? undefined) : user?.id}
                    onResolved={() => {
                      void load();
                      void openRegion(selected);
                      if (showReconcile) void loadReconcile();
                    }}
                  />
                ) : tab === 'settings' ? (
                  <GiveawayQuotaSettings
                    region={selected.Region}
                    regionCode={selected.RegionCode}
                    selectedSalesUserId={selected.SalesUserId}
                    selectedSalesName={selected.DisplayName || selected.EmpName}
                    empId={selected.EmpId}
                    empCode={selected.EmpCode || undefined}
                    lines={lines}
                    onSaved={() => {
                      void load();
                      void openRegion(selected);
                    }}
                  />
                ) : null}
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-gray-300">
              <Package size={56} className="mb-3" />
              <p className="text-sm">เลือกภาคหรือพนักงานเพื่อดูงบของแถม</p>
            </div>
          )}
        </div>
      </div>

      {showWd && selected && (
        <WithdrawDialog
          region={selected.Region}
          salesUserId={selected.SalesUserId}
          salesName={selected.DisplayName || selected.EmpName}
          periodYear={periodYear}
          budgetLines={lines}
          onClose={() => setShowWd(false)}
          onDone={() => {
            setShowWd(false);
            void load();
            void openRegion(selected);
          }}
          onRequestBorrow={info => {
            setShowWd(false);
            setBorrowFromWd(info);
          }}
        />
      )}

      {borrowFromWd && (
        <GiveawayBorrowModal
          isOpen={true}
          onClose={() => setBorrowFromWd(null)}
          goodId={borrowFromWd.goodId}
          borrowerUserId={selected?.SalesUserId ?? user?.id}
          brand={borrowFromWd.brand}
          itemName={borrowFromWd.itemName}
          requiredQty={borrowFromWd.requiredQty}
          periodYear={periodYear}
          onSuccess={() => {
            setBorrowFromWd(null);
            void load();
            if (selected) void openRegion(selected);
          }}
        />
      )}
    </div>
  );
}

function WithdrawDialog({
  region,
  salesUserId,
  salesName,
  periodYear,
  budgetLines,
  onClose,
  onDone,
  onRequestBorrow,
}: {
  region: string;
  salesUserId?: number | null;
  salesName?: string | null;
  periodYear: number;
  budgetLines: GiveawayBudgetLine[];
  onClose: () => void;
  onDone: () => void;
  onRequestBorrow: (info: { goodId: string; brand: string; itemName: string; requiredQty: number }) => void;
}) {
  const [items, setItems] = useState<GiveawayItem[]>([]);
  const [brandFilter, setBrandFilter] = useState('');
  const [goodId, setGoodId] = useState('');
  const [qty, setQty] = useState(1);
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [serverCanBorrow, setServerCanBorrow] = useState(false);
  const [liveCentralStock, setLiveCentralStock] = useState<number | null>(null);
  const [checkingLive, setCheckingLive] = useState(false);

  useEffect(() => {
    fetchGiveawayItems().then(setItems).catch(() => {});
  }, []);

  const brands = useMemo(() => Array.from(new Set(items.map(i => i.Brand))), [items]);
  const selectedItem = useMemo(
    () => items.find(i => String(i.GoodID || i.Id) === goodId),
    [items, goodId]
  );

  const matchedBudget = useMemo(
    () =>
      goodId
        ? budgetLines.find(
            l =>
              String(l.GoodId || '') === String(goodId) &&
              (salesUserId == null || Number(l.SalesUserId) === Number(salesUserId))
          ) || null
        : null,
    [budgetLines, goodId, salesUserId]
  );

  // Fetch live central stock when selected item changes
  useEffect(() => {
    setLiveCentralStock(null);
    setServerCanBorrow(false);
    if (!goodId) return;
    let cancelled = false;
    setCheckingLive(true);
    fetchGiveawayQuotaLoanLenders({
      goodId,
      periodYear,
      excludeUserId: salesUserId ?? undefined,
    })
      .then(res => {
        if (cancelled) return;
        const val = res?.centralStock?.centralNetAvailable;
        if (typeof val === 'number' && Number.isFinite(val)) {
          setLiveCentralStock(val);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setCheckingLive(false);
      });
    return () => {
      cancelled = true;
    };
  }, [goodId, periodYear, salesUserId]);

  const personalNet = matchedBudget ? resolveGiveawayPersonalNet(matchedBudget) : 0;
  const centralNet =
    liveCentralStock != null
      ? liveCentralStock
      : resolveGiveawayCentralNet(matchedBudget) ?? resolveGiveawayCentralNet(selectedItem);

  const availability = useMemo(
    () =>
      selectedItem
        ? evaluateGiveawayAvailability({
            requestedQty: Math.max(0, qty),
            personalNetAvailable: personalNet,
            centralNetStock: centralNet,
          })
        : null,
    [selectedItem, qty, personalNet, centralNet]
  );

  const itemOptions: SearchableSelectOption[] = useMemo(() => {
    const filtered = brandFilter ? items.filter(i => i.Brand === brandFilter) : items;
    return filtered.map(i => {
      const gid = String(i.GoodID || i.Id);
      const name = i.GoodName || i.ItemName;
      const bl = budgetLines.find(l => String(l.GoodId || '') === gid);
      const quotaHint = bl ? `โควต้าสุทธิ ${resolveGiveawayPersonalNet(bl).toLocaleString()} ชิ้น` : 'ยังไม่มีแถวโควต้า';
      return {
        value: gid,
        label: i.GoodCode ? `[${i.GoodCode}] ${name}` : name,
        sublabel: `ตรา: ${i.Brand} · ${TYPE_LABEL[i.ItemType] || i.ItemType} · ${quotaHint}`,
        badge: i.Brand,
        keywords: `${i.GoodCode || ''} ${name} ${i.ItemName} ${i.Brand}`,
      };
    });
  }, [items, brandFilter, budgetLines]);

  async function submit() {
    if (!selectedItem || qty < 1) {
      setErr('เลือกรายการของแถมและระบุจำนวนให้ถูกต้อง');
      return;
    }
    if (availability && !availability.allowed) {
      setErr(availability.message);
      return;
    }
    setBusy(true);
    setErr('');
    setServerCanBorrow(false);
    try {
      await createGiveawayWithdrawal({
        region,
        goodId: String(selectedItem.GoodID || selectedItem.Id),
        goodCode: selectedItem.GoodCode || undefined,
        goodName: selectedItem.GoodName || selectedItem.ItemName,
        brand: selectedItem.Brand,
        itemName: selectedItem.ItemName || selectedItem.GoodName,
        salesUserId: salesUserId ?? undefined,
        qty,
        issueMonth: month,
        periodYear,
      });
      onDone();
    } catch (e: unknown) {
      const errObj = e as { message?: string; data?: { code?: string; canBorrow?: boolean } };
      const code = errObj?.data?.code;
      setErr(errObj?.message || 'บันทึกไม่สำเร็จ');
      setServerCanBorrow(
        Boolean(errObj?.data?.canBorrow) ||
          code === 'GIVEAWAY_QUOTA_INSUFFICIENT' ||
          code === 'GIVEAWAY_NO_BUDGET_LINE'
      );
    } finally {
      setBusy(false);
    }
  }

  const canOfferBorrow =
    selectedItem &&
    availability?.tier !== 'CENTRAL_STOCK_SHORT' &&
    (availability?.tier === 'PERSONAL_QUOTA_SHORT' || serverCanBorrow);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div>
            <h2 className="text-lg font-bold flex items-center gap-2" style={{ color: '#0C447C' }}>
              <Gift size={18} /> บันทึกการเบิก — {region}
            </h2>
            {salesName && (
              <p className="text-xs text-gray-500 mt-0.5">
                พนักงาน: <span className="font-semibold text-gray-700">{salesName}</span>
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3 text-sm">
          {brands.length > 1 && (
            <div>
              <label className="text-xs font-semibold text-gray-500 block mb-1">กรองตามตรา (ไม่บังคับ)</label>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setBrandFilter('')}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${!brandFilter ? 'bg-[#0C447C] text-white border-[#0C447C]' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}
                >
                  ทั้งหมด ({items.length})
                </button>
                {brands.map(b => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => setBrandFilter(b)}
                    className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${brandFilter === b ? 'bg-[#0C447C] text-white border-[#0C447C]' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}
                  >
                    {b}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="text-xs font-semibold text-gray-500 block mb-1">รายการของแถม ({items.length} รายการ) *</label>
            <SearchableSelect
              options={itemOptions}
              value={goodId}
              onChange={val => {
                setGoodId(val);
                setErr('');
                setServerCanBorrow(false);
              }}
              placeholder="-- ค้นหาชื่อหรือรหัสของแถม --"
              searchPlaceholder="พิมพ์รหัสสินค้า หรือชื่อของแถม..."
              allowClear
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-semibold text-gray-500 block mb-1">จำนวน (ชิ้น) *</label>
              <ThaiNumberInput
                decimals={0}
                min={1}
                value={qty}
                onChange={val => {
                  setQty(parseInt(val, 10) || 0);
                  setErr('');
                }}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-right tabular-nums"
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-gray-500 block mb-1">เดือน</label>
              <select
                value={month}
                onChange={e => setMonth(parseInt(e.target.value, 10))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
              >
                {TH_MONTHS.map((m, i) => (i > 0 ? <option key={i} value={i}>{m}</option> : null))}
              </select>
            </div>
          </div>

          {selectedItem && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-gray-600">โควต้าส่วนตัวสุทธิ:</span>
                <span className={`font-bold tabular-nums ${personalNet < qty ? 'text-amber-700' : 'text-emerald-700'}`}>
                  {matchedBudget ? `${personalNet.toLocaleString()} ชิ้น` : '0 ชิ้น (ยังไม่มีแถวโควต้า)'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">สต็อคกลางคงเหลือสุทธิ:</span>
                <span className={`font-bold tabular-nums ${centralNet != null && centralNet < qty ? 'text-red-600' : 'text-[#0C447C]'}`}>
                  {checkingLive ? 'กำลังตรวจ...' : centralNet != null ? `${centralNet.toLocaleString()} ชิ้น` : '-'}
                </span>
              </div>
            </div>
          )}

          {availability && !availability.allowed && (
            <p
              role="alert"
              className={`text-xs rounded-lg border px-3 py-2 font-semibold ${
                availability.tier === 'CENTRAL_STOCK_SHORT'
                  ? 'text-red-700 bg-red-50 border-red-200'
                  : 'text-amber-800 bg-amber-50 border-amber-200'
              }`}
            >
              {availability.message}
            </p>
          )}

          {err && (!availability || availability.allowed) && (
            <p role="alert" className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-lg px-3 py-2">
              {err}
            </p>
          )}

          <div className="space-y-2 pt-1">
            <button
              type="button"
              disabled={busy || checkingLive || !selectedItem || qty < 1 || (availability != null && !availability.allowed)}
              onClick={submit}
              className="w-full py-2.5 rounded-xl text-white text-sm font-bold disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: '#0C447C' }}
            >
              {busy ? 'กำลังบันทึก...' : 'บันทึกการเบิก'}
            </button>

            {canOfferBorrow && selectedItem && (
              <button
                type="button"
                onClick={() =>
                  onRequestBorrow({
                    goodId: String(selectedItem.GoodID || selectedItem.Id),
                    brand: selectedItem.Brand,
                    itemName: selectedItem.GoodName || selectedItem.ItemName,
                    requiredQty: availability?.tier === 'PERSONAL_QUOTA_SHORT' ? Math.max(1, availability.shortage) : Math.max(1, qty),
                  })
                }
                className="w-full py-2 rounded-xl border border-blue-300 bg-blue-50 text-[#0C447C] text-xs font-bold hover:bg-blue-100"
              >
                ขอยืมโควต้าแทน
              </button>
            )}
          </div>

          <p className="text-[11px] text-gray-500 text-center">
            ระบบไม่อนุญาตให้เบิกเกินสต็อคกลางสุทธิหรือเกินโควต้าส่วนตัว (ห้ามติดลบทุกกรณี)
          </p>
        </div>
      </div>
    </div>
  );
}
