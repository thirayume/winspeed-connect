import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  Coins,
  RefreshCw,
  ArrowLeft,
  X,
  Info,
  Download,
  Users,
  FileCheck2,
  ArrowRightLeft,
  Calculator,
  ClipboardCheck,
  History,
} from 'lucide-react';
import {
  fetchRebatePools, fetchRebateLedger, fetchRebateClaims,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { useExport } from '../../hooks/useExport';
import { useCan } from '../../utils/capabilities';
import { canViewRebateAmounts } from '../../utils/permissions';
import type { RebatePool, RebateLedger, RebateClaim } from '../../types';
import { ClaimDetailDialog } from './RebateClaimForm';
import { RebatePoolPanel, type RebatePoolTab } from './RebatePoolPanel';
import { formatThaiDate } from '../../utils/date';
import { formatMoney, formatQty } from '../../utils/number';

type RebateTab = RebatePoolTab | 'legacy';

const CLAIM_STATUS: Record<string, string> = {
  DRAFT: 'ร่าง', PENDING: 'รอดำเนินการ',
  TIER2_PENDING: 'รอผู้จัดการภาค', TIER3_PENDING: 'รอฝ่ายตลาด', TIER4_PENDING: 'รอกรรมการ',
  APPROVED: 'อนุมัติแล้ว', REJECTED: 'ไม่อนุมัติ', CANCELLED: 'ยกเลิก', CN_ISSUED: 'ออกใบลดหนี้',
};
const STATUS_TONE: Record<string, string> = {
  APPROVED: 'bg-green-50 text-green-700', CN_ISSUED: 'bg-green-50 text-green-700',
  REJECTED: 'bg-red-50 text-red-700',
  CANCELLED: 'bg-gray-100 text-gray-600',
};

export function RebatePage() {
  const user = useAuthStore(s => s.user);
  const can = useCan();
  const role = user?.role;
  const [activeTab, setActiveTab] = useState<RebateTab>('customers');
  const [poolRefreshSignal, setPoolRefreshSignal] = useState(0);

  const canRequest = can('rebate.conversion.request');
  const canApprove = can('rebate.conversion.approve');
  const canVerifyEvidence = can('rebate.evidence.verify');

  const tabs = useMemo(() => {
    const list: { key: RebateTab; label: string; icon: typeof Users }[] = [
      { key: 'customers', label: 'กองรีเบทลูกค้า', icon: Users },
    ];
    if (canRequest || canApprove) {
      list.push({ key: 'requests', label: 'คำขอแปลงตั๋ว', icon: FileCheck2 });
    }
    list.push(
      { key: 'fifo', label: 'คิว FIFO · ราคา 31 ต.ค.', icon: ArrowRightLeft },
      { key: 'calculator', label: 'ทดลองคำนวณราคา', icon: Calculator },
    );
    if (canVerifyEvidence) {
      list.push({ key: 'evidence', label: 'คิวตรวจหลักฐาน', icon: ClipboardCheck });
    }
    list.push({ key: 'legacy', label: 'ประวัติและคำขอเดิม', icon: History });
    return list;
  }, [canRequest, canApprove, canVerifyEvidence]);

  useEffect(() => {
    if (!tabs.some(t => t.key === activeTab)) {
      setActiveTab('customers');
    }
  }, [tabs, activeTab]);
  // owner 2026-10-09: a salesperson sees no rebate amount here either; the server sends none
  const seeMoney = canViewRebateAmounts(role);
  const [pools, setPools]       = useState<RebatePool[]>([]);
  const [claims, setClaims]     = useState<RebateClaim[]>([]);
  const [selectedPool, setSelectedPool] = useState<RebatePool | null>(null);
  const [ledger, setLedger]     = useState<RebateLedger[]>([]);
  const [loading, setLoading]   = useState(true);
  const [showInfo, setShowInfo] = useState(false);
  const [detailId, setDetailId] = useState<number | null>(null);
  const legacyRequest = useRef(0);
  const { exportData } = useExport();

  const handleExportClaims = () => {
    const rows = claims.map(c => ({
      id: c.Id,
      cnDocuNo: c.CnDocuNo || `RBD-${c.Id}`,
      salesName: c.SalesName || c.CustName || '',
      period: `${String(c.PeriodMonth).padStart(2, '0')}/${Number(c.PeriodYear) < 2400 ? Number(c.PeriodYear) + 543 : c.PeriodYear}`,
      claimAmt: Number(c.ClaimAmt) || 0,
      customerAmt: Number((c as any).CustomerAmount) || 0,
      retainedAmt: Number((c as any).RetainedAmount) || 0,
      status: CLAIM_STATUS[String(c.Status)] || c.Status,
      createdAt: c.CreatedAt ? formatThaiDate(c.CreatedAt) : '',
    }));

    exportData('excel', 'Rebate_Claims_Export', [
      { key: 'cnDocuNo', label: 'เลขที่เอกสาร' },
      { key: 'salesName', label: 'ผู้เสนอ / ลูกค้า' },
      { key: 'period', label: 'งวดเดือน/ปี' },
      ...(seeMoney ? [
        {
          key: 'claimAmt',
          label: 'ยอดเคลมรวม (บาท)',
          aggregation: 'sum' as const,
          numFormat: '#,##0.00',
          formula: ({ rowNumber, colLetter, row }: { rowNumber: number; colLetter: (k: string) => string; row: any }) =>
            Math.abs((Number(row.customerAmt || 0) + Number(row.retainedAmt || 0)) - Number(row.claimAmt || 0)) <= 0.02 &&
            Number(row.claimAmt || 0) > 0
              ? `${colLetter('customerAmt')}${rowNumber}+${colLetter('retainedAmt')}${rowNumber}`
              : null,
        },
        { key: 'customerAmt', label: 'ยอดคืนลูกค้า (บาท)', aggregation: 'sum' as const, numFormat: '#,##0.00' },
        { key: 'retainedAmt', label: 'ยอดสะสมบริษัท (บาท)', aggregation: 'sum' as const, numFormat: '#,##0.00' },
      ] : []),
      { key: 'status', label: 'สถานะ' },
      { key: 'createdAt', label: 'วันที่ยื่น' },
    ], rows, 'RebateClaims');
  };

  const load = useCallback(async () => {
    const seq=++legacyRequest.current;
    if(activeTab!=='legacy'){setLoading(false);return;}
    setLoading(true);
    try {
      const [p, c] = await Promise.all([fetchRebatePools(), fetchRebateClaims()]);
      if(seq!==legacyRequest.current)return;
      setPools(p);
      setClaims(c);
    } catch (e) { if(seq===legacyRequest.current){setPools([]);setClaims([]);console.error(e);} }
    if(seq===legacyRequest.current)setLoading(false);
  }, [activeTab,user?.id,user?.actorId]);
  useEffect(() => {setSelectedPool(null);setLedger([]);setDetailId(null);void load();return()=>{legacyRequest.current++;};}, [load]);

  async function openPool(pool: RebatePool) {
    const seq=legacyRequest.current;
    setSelectedPool(pool);
    try {const rows=await fetchRebateLedger({ poolId: pool.Id });if(seq===legacyRequest.current)setLedger(rows);}
    catch (e) { if(seq===legacyRequest.current){console.error(e);setLedger([]);} }
  }

  const monthLabel = (p: RebatePool) => `${p.PeriodMonth}/${p.PeriodYear < 2500 ? p.PeriodYear + 543 : p.PeriodYear}`;

  return (
    <div className="h-full flex flex-col" style={{ background: '#F1EFE8' }}>
      <div className="px-4 py-3 sm:px-6 sm:pt-4 sm:pb-0 border-b border-gray-200 bg-white shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
              <Coins className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> รีเบท (Rebate)
            </h1>
            <p className="text-xs sm:text-sm text-gray-500 mt-0.5">Rebate ลูกค้า · คำขอแปลงตั๋วปุ๋ย · คิว FIFO · ราคา 31 ต.ค. · รายการเดิม</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {activeTab === 'legacy' ? (
              <>
                <button onClick={handleExportClaims} disabled={claims.length === 0}
                  className="px-3 py-2 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-bold text-[#0C447C] flex items-center gap-1.5 shadow-sm disabled:opacity-50">
                  <Download size={14} /> ส่งออกคำขอ (Excel)
                </button>
                <button onClick={() => setShowInfo(true)} className="h-9 w-9 flex items-center justify-center rounded-xl border border-blue-200 bg-blue-50 text-blue-600" title="วิธีทำงาน">
                  <Info size={17} />
                </button>
                <button onClick={load} className="h-9 w-9 flex items-center justify-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50" title="รีเฟรช">
                  <RefreshCw size={15} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setPoolRefreshSignal(n => n + 1)}
                className="px-3 py-1.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-semibold text-gray-600 flex items-center gap-1.5"
              >
                <RefreshCw size={13} /> รีเฟรช
              </button>
            )}
          </div>
        </div>

        {/* Unified Top Navigation Tabs */}
        <div role="tablist" aria-label="หมวดงานรีเบท" className="mt-3 flex items-center gap-1 overflow-x-auto pb-2 sm:pb-0">
          {tabs.map(t => {
            const Icon = t.icon;
            const active = activeTab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(t.key)}
                className={`whitespace-nowrap px-3.5 py-2.5 text-xs font-bold flex items-center gap-1.5 border-b-2 transition-colors ${
                  active
                    ? 'border-[#0C447C] text-[#0C447C] bg-blue-50/50 rounded-t-lg'
                    : 'border-transparent text-gray-600 hover:text-gray-900 hover:bg-gray-50 rounded-t-lg'
                }`}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex-1 overflow-hidden flex flex-col">
        {activeTab !== 'legacy' ? (
          <RebatePoolPanel
            activeTab={activeTab}
            onTabChange={t => setActiveTab(t)}
            refreshSignal={poolRefreshSignal}
          />
        ) : (
        <div className="flex-1 overflow-hidden flex mt-2 lg:mt-4">
          {/* Left: Pools + Claims */}
          <div className={`w-full lg:max-w-md flex flex-col lg:border-r border-gray-200 overflow-y-auto px-4 pb-4 space-y-5 ${selectedPool ? 'hidden lg:flex' : 'flex'}`}>
            <div>
              <h2 className="text-xs font-bold uppercase text-gray-400 mb-2">กองรีเบทรายเดือน (ประวัติเดิม)</h2>
              {pools.length === 0 ? (
                <p className="text-xs text-gray-400 py-4 text-center">ไม่มีกองรายเดือนเดิม รายการใหม่ให้ยื่นใช้ Rebate ในหน้ากองรายลูกค้า</p>
              ) : pools.map(p => {
                const avail = p.AvailableAmt !== undefined ? Number(p.AvailableAmt) : (Number(p.AccruedAmt) - Number(p.ClaimedAmt) - Number(p.UsedAmt || 0));
                const isSel = selectedPool?.Id === p.Id;
                return (
                  <div key={p.Id} onClick={() => openPool(p)}
                    data-testid={`pool-card-${p.Id}`}
                    className={`p-3 rounded-xl border cursor-pointer mb-2 transition-all ${isSel ? 'border-blue-700 bg-white shadow-md' : 'border-gray-100 bg-white hover:border-gray-200'}`}>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm font-bold text-gray-700">{p.SalesName}</span>
                      <span className="text-xs text-gray-400">{monthLabel(p)}</span>
                    </div>
                    {seeMoney ? <div className="grid grid-cols-3 gap-2 text-center">
                      <div><div className="text-[10px] text-gray-400">สะสม</div><div className="text-xs font-bold tabular-nums text-gray-600">฿{formatMoney(p.AccruedAmt)}</div></div>
                      <div><div className="text-[10px] text-gray-400">เคลม</div><div className="text-xs font-bold tabular-nums text-gray-400">฿{formatMoney(p.ClaimedAmt)}</div></div>
                      <div><div className="text-[10px] text-gray-400">คงเหลือกองเดิม</div><div className="text-xs font-bold tabular-nums" style={{color:'#059669'}}>฿{formatMoney(avail)}</div></div>
                    </div> : <div className="text-[11px] text-gray-400">ดูรายการขนและยื่นเคลมได้ · ยอดเงินแสดงเฉพาะฝ่ายบัญชีและผู้จัดการ</div>}
                  </div>
                );
              })}
            </div>

            <div>
              <h2 className="text-xs font-bold uppercase text-gray-400 mb-2">เคลมล่าสุด</h2>
              {claims.length === 0 ? (
                <p className="text-xs text-gray-400 py-3 text-center">ยังไม่มีเคลม</p>
              ) : claims.slice(0, 10).map(c => (
                <button key={c.Id} onClick={() => setDetailId(Number(c.Id))} type="button"
                  data-testid={`claim-card-${c.Id}`}
                  className="w-full text-left flex items-center justify-between p-2.5 rounded-lg bg-white border border-gray-100 mb-1.5 hover:border-blue-300 hover:bg-blue-50/40 transition">
                  <div>
                    <div className="text-xs font-bold tabular-nums text-gray-700">{seeMoney ? `฿${formatMoney(c.ClaimAmt)}` : (c.CnDocuNo || `ใบขอเคลียร์ #${c.Id}`)}</div>
                    <div className="text-[10px] text-gray-400">{c.SalesName} · #{c.Id} {c.CnDocuNo ? `(Ref ${c.CnDocuNo})` : ''}</div>
                  </div>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${STATUS_TONE[String(c.Status)] || 'bg-amber-50 text-amber-700'}`}>
                    {CLAIM_STATUS[String(c.Status)] || c.Status}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Right: Ledger */}
          <div className={`flex-1 flex-col overflow-hidden bg-white ${selectedPool ? 'flex' : 'hidden lg:flex'}`}>
            {selectedPool ? (
              <>
                <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2 mb-1 lg:hidden">
                      <button onClick={() => setSelectedPool(null)} className="p-1 -ml-2 text-gray-500 hover:bg-gray-100 rounded-lg">
                        <ArrowLeft size={20} />
                      </button>
                      <h2 className="font-bold text-gray-800">{selectedPool.SalesName}</h2>
                    </div>
                    <h2 className="font-bold text-gray-800 hidden lg:block">{selectedPool.SalesName} · {monthLabel(selectedPool)}</h2>
                    <p className="text-xs text-gray-400"><span className="lg:hidden">{monthLabel(selectedPool)} · </span>ตัดจากรายการเก่าสุดก่อน</p>
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto p-4">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs min-w-full">
                      <thead className="whitespace-nowrap">
                      <tr className="text-gray-400 border-b border-gray-100">
                        <th className="text-left py-2 px-3 whitespace-nowrap">สินค้า</th>
                        <th className="text-right py-2 px-3 whitespace-nowrap">ตัน</th>
                        {seeMoney && <>
                        <th className="text-right py-2 px-3 whitespace-nowrap">รีเบท/ตัน</th>
                        <th className="text-right py-2 px-3 whitespace-nowrap">ยอดรีเบท</th>
                        <th className="text-right py-2 px-3 whitespace-nowrap">คงเหลือ</th>
                        </>}
                        <th className="text-center py-2 px-3 whitespace-nowrap">สถานะ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {ledger.map(l => (
                        <tr key={l.Id}>
                          <td className="py-2 px-3 whitespace-nowrap text-gray-700">{l.GoodCode}</td>
                          <td className="py-2 px-3 whitespace-nowrap text-right tabular-nums text-gray-600">{formatQty(l.QtyTon, 2)}</td>
                          {seeMoney && <>
                          <td className="py-2 px-3 whitespace-nowrap text-right tabular-nums text-gray-600">฿{formatMoney(l.RebatePerTon)}</td>
                          <td className="py-2 px-3 whitespace-nowrap text-right tabular-nums text-gray-700">฿{formatMoney(l.RebateAmount)}</td>
                          <td className="py-2 px-3 whitespace-nowrap text-right tabular-nums font-bold" style={{color: Number(l.RemainingAmt)>0?'#059669':'#9CA3AF'}}>฿{formatMoney(l.RemainingAmt)}</td>
                          </>}
                          <td className="py-2 px-3 whitespace-nowrap text-center">
                            <span className={`text-[10px] px-2 py-0.5 rounded-full ${l.Status==='CLAIMED'?'bg-gray-100 text-gray-500':'bg-blue-50 text-blue-700'}`}>{({ PENDING: 'ยังไม่เคลียร์', PARTIAL: 'เคลียร์บางส่วน', CLAIMED: 'เคลียร์แล้ว' } as Record<string, string>)[l.Status] || l.Status}</span>
                          </td>
                        </tr>
                      ))}
                      {ledger.length === 0 && (
                        <tr><td colSpan={seeMoney ? 6 : 3} className="py-8 text-center text-gray-300 whitespace-nowrap">ไม่มีรายการใน pool นี้</td></tr>
                      )}
                    </tbody>
                  </table>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-gray-300">
                <Coins size={56} className="mb-3" />
                <p className="text-sm">เลือกกองรีเบทเพื่อดูรายการ</p>
              </div>
            )}
          </div>
        </div>
        )}
      </div>

      {detailId != null && (
        <ClaimDetailDialog claimId={detailId} onClose={() => setDetailId(null)}
          onChanged={() => { load(); if (selectedPool) openPool(selectedPool); }} />
      )}

      {showInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setShowInfo(false)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold flex items-center gap-2 text-blue-800">
                <Info size={20} /> วิธีทำงาน (Rebate)
              </h2>
              <button onClick={() => setShowInfo(false)} className="text-gray-400 hover:text-gray-600"><X size={20} /></button>
            </div>
            <div className="text-sm text-gray-600 space-y-3">
              <p>แท็บนี้เก็บประวัติและคำขอเดิมเพื่อให้ติดตามรายการที่ยังค้างอยู่ได้</p>
              <p>รายการใหม่ให้ใช้หน้ากอง Rebate รายลูกค้า: ยื่นคำขอ จองยอด รอผู้มีสิทธิ์อนุมัติ และรับตั๋วไปใช้ในบิลของลูกค้ารายนั้น</p>
              <p>ยอดสะสมใหม่มาจากการขนส่งที่ตรวจหลักฐานแล้ว รายการที่ข้อมูลไม่ครบจะอยู่ในคิวรอตรวจและยังใช้ยอดไม่ได้</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
