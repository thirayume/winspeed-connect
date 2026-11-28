/**
 * กระดาน Sale Trip — แสดงผลแบบการ์ด 3 คอลัมน์มาตรฐานเดียวกับ Sale Portal
 * รวมข้อมูลเอกสาร 103 ที่ยังเปิดอยู่ทั้งหมด (ทั้งแบบผูก Sale Trip และใบสั่งจอง 103 นอกทริป)
 * แยก 103 ที่รออนุมัติ AI ออกจาก 103+AI ที่พร้อมจัดส่งเสมอ
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Truck, RefreshCw, Search, ChevronRight, ChevronDown, AlertTriangle,
  Package, Gift, Layers, ClipboardList, Ticket, X, Info, CircleAlert,
  PauseOctagon, Calendar, Clock, Activity, ExternalLink,
} from 'lucide-react';
import {
  fetchTripBoard, fetchLoadingPlan, acknowledgeLoadPlan,
  type TripBoardRow, type TripBooking, type TripLine, type LoadingPlan,
  type HoldCapability,
} from '../../services/api';
import {
  useHoldCapability, HoldCapabilityBanner, HoldScopeChip,
} from '../common/HoldCapabilityBanner';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { useCan } from '../../utils/capabilities';
import { useSocketEvent } from '../../hooks/useSocket';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { DocumentDate } from '../common/DocumentDate';
import { SOStatusBadge } from './SOStatusBadge';
import { displayStatus } from '../../constants/soStatus';

const NAVY = '#0C447C';

const ton = (v: unknown) =>
  Number(v ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 3 });

const thDate = (v?: string | null) => {
  if (!v) return '—';
  const out = formatThaiDate(v);
  return out === '-' ? '—' : out;
};

/** สีของแต่ละขั้นการชั่งน้ำหนัก (dbo.WGHD) */
const PHASE_STYLE: Record<string, string> = {
  PLANNED:    'bg-gray-100 text-gray-600 border-gray-200',
  REGISTERED: 'bg-sky-50 text-sky-800 border-sky-200',
  LOADING:    'bg-amber-50 text-amber-900 border-amber-200',
  PARTIAL:    'bg-orange-50 text-orange-900 border-orange-200',
  SHIPPED:    'bg-emerald-50 text-emerald-800 border-emerald-200',
};

/** เล่มเอกสาร — I และ K แยกสีกัน */
const prefixClass = (p?: string | null) =>
  p === 'K' ? 'bg-violet-50 text-violet-800 border-violet-200'
            : 'bg-blue-50 text-blue-800 border-blue-200';

function LineRow({ l }: { l: TripLine }) {
  const split = Number(l.masterQty ?? 0) > 0 || Number(l.childQty ?? 0) > 0;
  return (
    <tr className="border-t border-gray-100 hover:bg-gray-50/60">
      <td className="px-2 py-1.5 text-center text-gray-400 tabular-nums">
        {l.loadSequence ?? '—'}
      </td>
      <td className="px-2 py-1.5 font-mono text-[11px] text-gray-600">{l.goodCode || '—'}</td>
      <td className="px-2 py-1.5">
        <span className="text-gray-800">{l.goodName || '—'}</span>
        <span className="ml-1.5 inline-flex flex-wrap gap-1 align-middle">
          {!!l.isGiveaway && (
            <span className="inline-flex items-center gap-0.5 rounded border border-pink-200 bg-pink-50 px-1 py-px text-[10px] text-pink-700">
              <Gift size={9} /> ของแถม
            </span>
          )}
          {split && (
            <span className="inline-flex items-center gap-0.5 rounded border border-indigo-200 bg-indigo-50 px-1 py-px text-[10px] text-indigo-700">
              <Layers size={9} /> แม่ {ton(l.masterQty)} / ลูก {ton(l.childQty)}
            </span>
          )}
          {l.refControlTicketNo && (
            <span className="inline-flex items-center gap-0.5 rounded border border-teal-200 bg-teal-50 px-1 py-px text-[10px] text-teal-700">
              <Ticket size={9} /> {l.refControlTicketNo}
            </span>
          )}
        </span>
      </td>
      <td className="px-2 py-1.5 text-right tabular-nums text-gray-800">{l.isGiveaway ? '—' : ton(l.qtyTon)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">
        {l.qtyBag ? `${Number(l.qtyBag).toLocaleString('th-TH')}${l.isGiveaway ? ' ชิ้น' : ''}` : '—'}
      </td>
    </tr>
  );
}

function BookingCard({
  b,
  custName,
  showCustName,
  hideAmount,
}: {
  b: TripBooking;
  custName?: string | null;
  showCustName?: boolean;
  hideAmount: boolean;
}) {
  const [open, setOpen] = useState(false);
  const weighStatus = b.weighing.length
    ? Math.max(...b.weighing.map(w => Number(w.status) || 0))
    : 0;
  const weighLabel = ['ยังไม่เข้าชั่ง', 'ลงทะเบียน', 'กำลังโหลด', 'ชั่งออกแล้ว'][weighStatus] || '—';
  const nonGiveawayLines = b.lines.filter(l => !l.isGiveaway).length;
  const hasGiveaway = b.lines.some(l => l.isGiveaway);
  const bookingAmt = Number(
    b.totalAmt ?? b.lines.reduce((s, l) => s + (l.isGiveaway ? 0 : (Number(l.lineAmount) || Number(l.qtyTon || 0) * Number(l.pricePerTon || 0))), 0),
  );

  return (
    <div className="rounded-xl border border-gray-200 bg-white transition-colors hover:border-blue-200">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="w-full p-2.5 text-left"
      >
        <div className="flex items-start justify-between gap-2 mb-1">
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            {open ? <ChevronDown size={13} className="text-gray-400 shrink-0" />
                  : <ChevronRight size={13} className="text-gray-400 shrink-0" />}
            <span className="font-mono text-xs font-black text-gray-800 truncate">
              {b.docuNo || '(ยังไม่มีเลขที่)'}
            </span>
            <span className={`rounded border px-1.5 py-px text-[10px] font-semibold ${prefixClass(b.soPrefix)}`}>
              เล่ม {b.soPrefix || '?'}
            </span>
            {b.memberKind === 'DRAFT' && (
              <span className="rounded border border-gray-300 bg-gray-50 px-1.5 py-px text-[10px] text-gray-600">
                ฉบับร่าง
              </span>
            )}
            {(b.pendingRequests?.length ?? 0) > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] text-amber-900">
                <PauseOctagon size={9} /> รอแก้ไข {b.pendingRequests.length}
              </span>
            )}
          </div>
          <span className="text-xs font-bold text-[#0C447C] shrink-0 tabular-nums">
            {!hideAmount && bookingAmt > 0
              ? `฿${bookingAmt.toLocaleString('th-TH', { maximumFractionDigits: 0 })}`
              : `${ton(b.totalTon)} ตัน`}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pl-4 mb-1">
          {b.status === 'PENDING_APPROVAL' && (
            <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] font-semibold text-amber-800">
              ใบสั่งจอง (103) · รออนุมัติ AI
            </span>
          )}
          {b.status === 'CONFIRMED' && (
            <span className="inline-flex items-center rounded border border-blue-200 bg-blue-50 px-1.5 py-px text-[10px] font-semibold text-blue-700">
              ใบสั่งจอง (103) · รอจัดส่ง
            </span>
          )}
          {showCustName && custName && (
            <span className="text-[11px] font-medium text-gray-600 truncate max-w-[180px]" title={custName}>
              {custName}
            </span>
          )}
        </div>

        <div className="pl-4 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
          <div className="flex items-center gap-2 flex-wrap">
            <DocumentDate date={b.docuDate} draftDate={b.createdAt} isDraft={b.memberKind === 'DRAFT'} />
            <span className="flex items-center gap-1 font-medium">
              <Package size={11} className="text-gray-400" /> {nonGiveawayLines || b.lines.length} รายการ
            </span>
            {!hideAmount && <span className="tabular-nums font-medium text-gray-600">{ton(b.totalTon)} ตัน</span>}
            {hasGiveaway && (
              <span className="inline-flex items-center gap-0.5 text-emerald-600 bg-emerald-50 border border-emerald-100 px-1.5 py-px rounded text-[10px] font-bold">
                <Gift size={10} /> ของแถม
              </span>
            )}
          </div>
          <span className={`font-medium ${weighStatus === 3 ? 'text-emerald-700' : weighStatus ? 'text-amber-700' : 'text-gray-400'}`}>
            {weighLabel}
          </span>
        </div>
      </button>

      {open && (
        <div className="border-t border-gray-100 px-2.5 pb-2 pt-1.5 bg-gray-50/40 rounded-b-xl">
          {b.lines.length === 0 ? (
            <p className="py-2 text-xs text-gray-400">ไม่มีรายการสินค้าในใบจองนี้</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-gray-400">
                  <th className="px-2 py-1 text-center font-medium">ลำดับ</th>
                  <th className="px-2 py-1 text-left font-medium">รหัส</th>
                  <th className="px-2 py-1 text-left font-medium">สินค้า</th>
                  <th className="px-2 py-1 text-right font-medium">ตัน</th>
                  <th className="px-2 py-1 text-right font-medium">กระสอบ</th>
                </tr>
              </thead>
              <tbody>{b.lines.map(l => <LineRow key={`${l.memberId}-${l.listNo}`} l={l} />)}</tbody>
            </table>
          )}

          {b.weighing.length > 0 && (
            <div className="mt-2 rounded border border-gray-100 bg-white px-2 py-1.5">
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                ใบชั่งจาก WINSpeed (dbo.WGHD)
              </p>
              {b.weighing.map(w => (
                <div key={w.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-gray-600">
                  <span className="font-mono">{w.docuNo || w.moveBill || `#${w.id}`}</span>
                  <span>ทะเบียน {w.carNo || '—'}</span>
                  <span>สถานะ {w.status}</span>
                  <span className="tabular-nums">
                    เข้า {ton(w.weightIn)} · ออก {ton(w.weightOut)} · สุทธิ {ton(w.weightNet)} กก.
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function LoadingPlanPanel({ tripId, onClose }: { tripId: number | string; onClose: () => void }) {
  const [data, setData] = useState<LoadingPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ackBusy, setAckBusy] = useState(false);
  const [ackMsg, setAckMsg] = useState<string | null>(null);
  const role = useAuthStore(s => s.user?.role);
  const canAck = ['WAREHOUSE', 'MANAGER', 'ADMIN', 'C_LEVEL'].includes(String(role || ''));
  const planStatus = (data?.trip as any)?.loadPlanStatus as string | undefined;
  const planRevision = Number((data?.trip as any)?.loadPlanRevision || 1);

  const load = useCallback(() => {
    let alive = true;
    fetchLoadingPlan(tripId)
      .then(d => { if (alive) setData(d); })
      .catch(e => { if (alive) setErr(e?.message || 'โหลดผังการจัดของไม่สำเร็จ'); });
    return () => { alive = false; };
  }, [tripId]);
  useEffect(() => load(), [load]);

  const acknowledge = async () => {
    setAckBusy(true); setAckMsg(null);
    try {
      const r = await acknowledgeLoadPlan(tripId, { expectedPlanRevision: planRevision, note: 'คลังรับทราบแผนจัดของจากกระดาน Sale Trip' });
      setAckMsg(r.message || 'ฝ่ายคลังรับทราบแผนจัดของเรียบร้อยแล้ว');
      load();
    } catch (e: unknown) { setAckMsg('การรับทราบแผนล้มเหลว: ' + ((e as Error).message || 'ข้อผิดพลาด')); }
    finally { setAckBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto">
      <div className="w-full max-w-3xl rounded-lg bg-white shadow-xl">
        <div className="flex items-center gap-2 border-b border-gray-200 px-4 py-3">
          <ClipboardList size={16} style={{ color: NAVY }} />
          <h3 className="font-semibold" style={{ color: NAVY }}>ผังการจัดของ</h3>
          {data && (
            <span className="text-sm text-gray-500">
              {data.trip.tripCode} · {data.trip.transRegistration || '—'}
            </span>
          )}
          <button type="button" onClick={onClose} className="ml-auto rounded p-1 hover:bg-gray-100">
            <X size={16} className="text-gray-500" />
          </button>
        </div>

        <div className="px-4 py-3">
          {err && <p className="text-sm text-red-600">{err}</p>}
          {!data && !err && <p className="text-sm text-gray-400">กำลังโหลด…</p>}

          {data && (
            <>
              {data.alerts.length > 0 && (
                <div className="mb-3 space-y-1">
                  {data.alerts.map((a, i) => {
                    const style = a.level === 'error' ? 'border-red-200 bg-red-50 text-red-800'
                      : a.level === 'warn' ? 'border-amber-200 bg-amber-50 text-amber-900'
                      : 'border-sky-200 bg-sky-50 text-sky-900';
                    const Icon = a.level === 'info' ? Info : a.level === 'warn' ? AlertTriangle : CircleAlert;
                    return (
                      <div key={i} className={`flex items-start gap-2 rounded border px-2.5 py-1.5 text-xs ${style}`}>
                        <Icon size={13} className="mt-px shrink-0" />
                        <span>{a.text}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {planStatus && (
                <div className={`mb-3 flex flex-wrap items-center gap-2 rounded border px-2.5 py-2 text-xs ${planStatus === 'SALE_CONFIRMED' ? 'border-amber-200 bg-amber-50 text-amber-900' : planStatus === 'WAREHOUSE_ACK' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-gray-50 text-gray-600'}`}>
                  <span>แผนจัดของ Revision {planRevision} · {planStatus === 'SALE_CONFIRMED' ? 'รอคลังรับทราบแผน' : planStatus === 'WAREHOUSE_ACK' ? 'คลังรับทราบแล้ว' : planStatus}</span>
                  {planStatus === 'SALE_CONFIRMED' && canAck && (
                    <button type="button" disabled={ackBusy} onClick={acknowledge}
                      className="ml-auto rounded px-3 py-1 font-semibold text-white disabled:opacity-50" style={{ background: NAVY }}>
                      {ackBusy ? 'กำลังบันทึก…' : 'คลังรับทราบแผนจัดของ'}
                    </button>
                  )}
                  {ackMsg && <span className="w-full">{ackMsg}</span>}
                </div>
              )}

              <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
                <span>รวม <b className={data.totals.over ? 'text-red-600' : ''}>{ton(data.totals.totalTon)}</b> ตัน</span>
                <span>ความจุสูงสุด {ton(data.totals.maxTon)} ตัน</span>
                <span>{data.totals.lineCount} รายการ</span>
              </div>

              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-gray-200 text-[10px] uppercase tracking-wide text-gray-400">
                    <th className="px-2 py-1.5 text-center font-medium">ขั้นที่</th>
                    <th className="px-2 py-1.5 text-left font-medium">ใบจอง</th>
                    <th className="px-2 py-1.5 text-left font-medium">ลูกค้า</th>
                    <th className="px-2 py-1.5 text-left font-medium">สินค้า</th>
                    <th className="px-2 py-1.5 text-right font-medium">ตัน</th>
                  </tr>
                </thead>
                <tbody>
                  {data.plan.map(r => (
                    <tr key={`${r.memberId}-${r.listNo}`} className="border-b border-gray-100">
                      <td className="px-2 py-1.5 text-center">
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-gray-100 text-[10px] font-semibold text-gray-700">
                          {r.step}
                        </span>
                      </td>
                      <td className="px-2 py-1.5">
                        <span className={`mr-1 rounded border px-1 py-px text-[10px] ${prefixClass(r.soPrefix)}`}>
                          {r.soPrefix || '?'}
                        </span>
                        <span className="font-mono text-[11px]">{r.docuNo || '—'}</span>
                      </td>
                      <td className="px-2 py-1.5 text-gray-600">{r.custName || '—'}</td>
                      <td className="px-2 py-1.5">
                        {r.goodName || r.goodCode || '—'}
                        {!!r.isGiveaway && (
                          <span className="ml-1 inline-flex items-center gap-0.5 rounded border border-pink-200 bg-pink-50 px-1 text-[10px] text-pink-700">
                            <Gift size={9} /> ของแถม
                          </span>
                        )}
                        {r.split && (
                          <span className="ml-1 inline-flex items-center gap-0.5 rounded border border-indigo-200 bg-indigo-50 px-1 text-[10px] text-indigo-700">
                            <Layers size={9} /> แม่ {ton(r.split.masterQty)} / ลูก {ton(r.split.childQty)}
                          </span>
                        )}
                        {r.preSling && (
                          <span className="ml-1 rounded border border-orange-200 bg-orange-50 px-1 text-[10px] text-orange-800">
                            Pre-Sling
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{r.isGiveaway ? `${r.qtyPiece} ชิ้น` : ton(r.qtyTon)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {data.plan.length === 0 && (
                <p className="py-4 text-center text-sm text-gray-400">ยังไม่มีรายการสินค้าในเที่ยวนี้</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function TripCard({
  t,
  cap,
  hideAmount,
  canOpenSales,
  onOpenBill,
}: {
  t: TripBoardRow;
  cap: HoldCapability | null;
  hideAmount: boolean;
  canOpenSales: boolean;
  onOpenBill: (soId: number | string) => void;
}) {
  const [planFor, setPlanFor] = useState<number | string | null>(null);
  const phase = PHASE_STYLE[t.weighing.phase] || PHASE_STYLE.PLANNED;

  const allBookings = t.customers.flatMap(c => c.bookings.map(b => ({ ...b, custName: c.custName, custCode: c.custCode })));
  const firstBooking = allBookings[0];
  const firstSoId = firstBooking?.soid ?? firstBooking?.memberId;
  const cardStatus = displayStatus({ status: t.status || firstBooking?.status || 'CONFIRMED' });

  const dueIso = t.pickupDueDate ? String(t.pickupDueDate).slice(0, 10) : '';
  const todayIso = bangkokDate();
  const dueBadgeStyle = !dueIso
    ? 'bg-gray-100 text-gray-500 border-gray-200'
    : dueIso < todayIso
      ? 'bg-red-50 text-red-700 border-red-200'
      : dueIso === todayIso
        ? 'bg-amber-50 text-amber-800 border-amber-200'
        : 'bg-blue-50 text-[#0C447C] border-blue-100/70';

  const plannedTon = Number(t.capacity.plannedTon || 0);
  const ratedCap = Number(t.capacity.capacityTon || 0);
  const maxCap = Number(t.capacity.maxTon || ratedCap || 0);
  const fallbackCap = plannedTon > 16 ? 32 : 16;
  const capacityPct = maxCap > 0
    ? Math.round((plannedTon / maxCap) * 100)
    : Math.min(100, Math.round((plannedTon / fallbackCap) * 100));
  const barColor = maxCap > 0 && t.capacity.over
    ? 'bg-red-500'
    : maxCap > 0 && capacityPct > 90
      ? 'bg-amber-500'
      : capacityPct < 50
        ? 'bg-blue-400'
        : 'bg-[#0C447C]';

  const singleCust = t.customers.length === 1 ? t.customers[0] : null;
  const custSubtitle = singleCust
    ? `${singleCust.custCode ? `[${singleCust.custCode}] ` : ''}${singleCust.custName || '(ไม่ระบุชื่อ)'}`
    : t.customers.length > 1
      ? `${t.customers.length} จุดหมาย · ${allBookings.length} ใบจอง`
      : 'ยังไม่มีใบจองผูกอยู่';
  const custTooltip = t.customers.map(c => c.custName || c.custId).filter(Boolean).join(' · ');

  const totalAmt = Number(
    t.totalAmt ?? allBookings.reduce((s, b) => s + Number(b.totalAmt || 0), 0),
  );

  return (
    <div className="rounded-2xl border border-gray-200/80 shadow-sm bg-white flex flex-col overflow-hidden hover:shadow-md transition-shadow">
      {/* Header matching SaleTripManager */}
      <div className="px-4 py-3 border-b border-gray-100 bg-gradient-to-r from-gray-50 to-white flex flex-col gap-2 shrink-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <SOStatusBadge status={cardStatus} />
            <div className={`text-[11px] font-bold flex items-center gap-1 px-2 py-0.5 rounded-md border ${dueBadgeStyle}`}>
              <Clock size={10} /> {dueIso ? `นัดรับ ${thDate(t.pickupDueDate)}` : 'ยังไม่กำหนดวันนัดรับ'}
            </div>
            <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${phase}`}>
              {t.weighing.label}
            </span>
            {!!t.preSlingRequired && (
              <span className="rounded-md border border-orange-200 bg-orange-50 px-1.5 py-0.5 text-[10px] font-semibold text-orange-800">
                Pre-Sling
              </span>
            )}
            {t.hold?.held && (
              <span className="inline-flex items-center gap-1">
                <span className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">
                  <PauseOctagon size={11} /> รถถูก Hold
                </span>
                <HoldScopeChip cap={cap} />
              </span>
            )}
            {!t.hold?.held && (t.hold?.pendingCount ?? 0) > 0 && (
              <span className="rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                คำขอแก้ไข {t.hold.pendingCount}
              </span>
            )}
          </div>
          <div className="text-sm font-black text-[#0C447C] shrink-0 tabular-nums">
            {!hideAmount && totalAmt > 0
              ? `฿${totalAmt.toLocaleString('th-TH', { maximumFractionDigits: 0 })}`
              : `${ton(plannedTon)} ตัน`}
          </div>
        </div>

        {/* Truck & Action row */}
        <div className="flex items-center gap-3 mt-0.5">
          <div className="bg-gradient-to-br from-[#1F2937] to-gray-800 text-white p-2 rounded-xl shrink-0 shadow-sm">
            <Truck size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-bold text-sm text-gray-900 truncate flex items-center gap-1.5 flex-wrap">
              <span>{t.tripCode ? `[${t.tripCode}] ` : ''}{t.transRegistration || 'ยังไม่ระบุรถ'}</span>
              {t.isStandalone && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                  103 นอกทริป
                </span>
              )}
              {t.driverName && <span className="text-xs font-normal text-gray-500">· {t.driverName}</span>}
            </div>
            <div className="text-xs text-gray-500 truncate mt-0.5" title={custTooltip}>
              {t.customers.length > 1
                ? <span className="font-semibold text-blue-700">{custSubtitle}</span>
                : custSubtitle}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {!t.isStandalone && (
              <button
                type="button"
                onClick={() => setPlanFor(t.tripId)}
                className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 shadow-xs transition-colors"
                title="ดูผังการจัดของ"
              >
                <ClipboardList size={13} /> ผังจัดของ
              </button>
            )}
            {canOpenSales && firstSoId && (
              <button
                type="button"
                onClick={() => onOpenBill(firstSoId)}
                className="inline-flex items-center gap-1 text-xs text-white font-semibold px-3 py-1.5 bg-[#0C447C] rounded-lg hover:bg-blue-800 transition-all shadow-sm active:scale-95"
              >
                {t.isStandalone ? 'เปิดบิล' : 'จัดการทริป'}
                <ExternalLink size={11} />
              </button>
            )}
          </div>
        </div>

        {/* Multi-customer approval pill if relevant */}
        {t.multiCustApproval?.requiresApproval && (
          <div className="flex items-center gap-1.5">
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
              t.multiCustApproval.approvalStatus === 'APPROVED'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : t.multiCustApproval.approvalStatus === 'PENDING'
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : t.multiCustApproval.approvalStatus === 'REJECTED'
                    ? 'bg-red-50 text-red-700 border-red-200'
                    : 'bg-indigo-50 text-indigo-700 border-indigo-200'
            }`}>
              {t.multiCustApproval.approvalStatus === 'APPROVED' ? 'อนุมัติหลายลูกค้าแล้ว'
                : t.multiCustApproval.approvalStatus === 'PENDING' ? 'รออนุมัติทริปหลายลูกค้า'
                : t.multiCustApproval.approvalStatus === 'REJECTED' ? 'ปฏิเสธทริปหลายลูกค้า'
                : 'ต้องขออนุมัติหลายลูกค้า'}
            </span>
          </div>
        )}

        {/* Capacity Bar matching SaleTripManager */}
        {t.transRegistration !== 'ตั๋วคุม' && (
          <div className="mt-1 space-y-1">
            <div className="flex justify-between text-[10px] font-bold">
              <span className="text-gray-500 flex items-center gap-1"><Activity size={10} /> น้ำหนักรวม</span>
              <span className={t.capacity.over ? 'text-red-600' : 'text-gray-700'}>
                {maxCap > 0
                  ? `${ton(plannedTon)} / ${ton(maxCap)} ตัน (${capacityPct}%)`
                  : `${ton(plannedTon)} ตัน (ยังไม่ระบุพิกัดรถ)`}
              </span>
            </div>
            <div className="h-2 w-full bg-gray-100 rounded-full overflow-hidden shadow-inner">
              <div
                className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                style={{ width: `${Math.min(100, capacityPct)}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Hold details alert inside card when held */}
      {(t.hold?.requests?.length ?? 0) > 0 && (
        <div className="mx-3 mt-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] text-amber-900">
          {t.hold.requests.map(q => (
            <div key={String(q.id)} className="flex flex-wrap items-center gap-x-1.5">
              <PauseOctagon size={11} className="text-amber-700 shrink-0" />
              <span className="font-semibold">{q.reasonText || q.reasonCode}</span>
              {q.reasonDetail && <span>— {q.reasonDetail}</span>}
              {!!q.holdTruck && (
                <span className="rounded border border-red-300 bg-red-50 px-1 font-semibold text-red-700">
                  ห้ามเคลื่อนรถ
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Orders List matching SaleTripManager */}
      <div className="p-3 space-y-2 overflow-y-auto custom-scrollbar flex-1 min-h-[100px] max-h-[260px] bg-gray-50/30">
        {allBookings.length === 0 ? (
          <div className="flex items-center justify-center h-full text-xs text-gray-400 font-medium py-4">
            ไม่มีบิล 103 ในรายการนี้
          </div>
        ) : (
          allBookings.map(b => (
            <BookingCard
              key={`${b.memberKind}-${b.memberId}`}
              b={b}
              custName={b.custName}
              showCustName={t.customers.length > 1}
              hideAmount={hideAmount}
            />
          ))
        )}
      </div>

      {planFor !== null && <LoadingPlanPanel tripId={planFor} onClose={() => setPlanFor(null)} />}
    </div>
  );
}

export function SaleTripBoardPage() {
  const userRole = useAuthStore(s => s.user?.role);
  const navigate = useAppStore(s => s.navigate);
  const can = useCan();
  const canOpenSales = can('so.view');
  const hideAmount = userRole === 'WAREHOUSE' || userRole === 'WEIGHBRIDGE';

  const [rows, setRows] = useState<TripBoardRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [phaseFilter, setPhaseFilter] = useState('');
  const loadSequence = useRef(0);
  const cap = useHoldCapability();

  const load = useCallback(async () => {
    const requestSequence = ++loadSequence.current;
    setLoading(true); setErr(null);
    try {
      const r = await fetchTripBoard({
        status: statusFilter || undefined,
        search: q.trim() || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        includeStandalone103: true,
      });
      if (requestSequence !== loadSequence.current) return;
      setRows(r.data || []);
    } catch (e: any) {
      if (requestSequence !== loadSequence.current) return;
      // A denied or failed cross-database read must not leave the prior
      // database's trip cards visible under the newly selected database.
      setRows([]);
      setErr(e?.message || 'โหลดกระดานไม่สำเร็จ');
    }
    if (requestSequence === loadSequence.current) setLoading(false);
  }, [q, statusFilter, dateFrom, dateTo]);

  useEffect(() => { load(); return () => { loadSequence.current++; }; }, [load]);
  useSocketEvent('so_updated', load);
  useSocketEvent('trip_updated', load);

  const setQuickRange = (daysAhead: number | null) => {
    if (daysAhead === null) {
      setDateFrom('');
      setDateTo('');
      return;
    }
    const today = bangkokDate();
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + daysAhead);
    setDateFrom(today);
    setDateTo(d.toISOString().slice(0, 10));
  };

  const shown = useMemo(
    () => (phaseFilter ? rows.filter(r => r.weighing.phase === phaseFilter) : rows),
    [rows, phaseFilter],
  );

  const tally = useMemo(() => {
    const t = { total: rows.length, bills: 0, over: 0, loading: 0, shipped: 0, ton: 0 };
    for (const r of rows) {
      t.bills += Number(r.orderCount || 0);
      if (r.capacity.over) t.over++;
      if (r.weighing.phase === 'LOADING') t.loading++;
      if (r.weighing.phase === 'SHIPPED') t.shipped++;
      t.ton += Number(r.capacity.plannedTon || 0);
    }
    return t;
  }, [rows]);

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="flex items-center gap-2 text-lg font-bold" style={{ color: NAVY }}>
          <Truck size={19} /> กระดาน Sale Trip · รายการใบสั่งจอง (103)
        </h2>
        <span className="rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-[11px] font-semibold text-[#0C447C]">
          เรียงตามวันนัดรับ: เก่า → ใหม่
        </span>
        {!err && (
          <span className="text-xs text-gray-500">
            {tally.total} เที่ยว/กลุ่ม · {tally.bills} ใบจอง 103 · {ton(tally.ton)} ตัน · กำลังโหลด {tally.loading} · ชั่งออกแล้ว {tally.shipped}
            {tally.over > 0 && (
              <span className="ml-2 font-semibold text-red-600">เกินความจุ {tally.over} เที่ยว</span>
            )}
          </span>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') load(); }}
              placeholder="ค้นหา ทะเบียนรถ / ลูกค้า / รหัสลูกค้า / เลขที่เอกสาร / ทริป..."
              className="w-72 rounded-xl border border-gray-200 bg-white py-1.5 pl-8 pr-7 text-xs focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
            />
            {q && (
              <button type="button" onClick={() => setQ('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </div>
          <select
            aria-label="สถานะเที่ยวรถ"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="rounded-xl border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium"
          >
            <option value="">103 ทั้งหมด (ร่าง + รอ AI + รอจัดส่ง)</option>
            <option value="PENDING_APPROVAL">รออนุมัติ AI (103)</option>
            <option value="CONFIRMED">รอจัดส่ง (103 ยืนยันแล้ว)</option>
            <option value="DRAFT">ร่าง (103 ฉบับร่าง)</option>
          </select>
          <select
            aria-label="สถานะการชั่ง"
            value={phaseFilter}
            onChange={e => setPhaseFilter(e.target.value)}
            className="rounded-xl border border-gray-200 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="">ทุกสถานะชั่ง</option>
            <option value="PLANNED">ยังไม่เข้าชั่ง</option>
            <option value="REGISTERED">รถลงทะเบียนแล้ว</option>
            <option value="LOADING">กำลังโหลดสินค้า</option>
            <option value="PARTIAL">ชั่งออกบางส่วน</option>
            <option value="SHIPPED">ชั่งออกครบทุกใบ</option>
          </select>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> รีเฟรช
          </button>
        </div>
      </div>

      {/* Pickup date range bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs shadow-xs">
        <span className="font-semibold text-gray-600 flex items-center gap-1">
          <Calendar size={13} className="text-[#0C447C]" /> ช่วงวันนัดรับสินค้า:
        </span>
        <div className="w-36">
          <ThaiDatePicker
            value={dateFrom}
            onChange={setDateFrom}
            ariaLabel="จากวันนัดรับ"
            placeholder="จากวันที่"
            className="w-full rounded-lg border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
          />
        </div>
        <span className="text-gray-400">ถึง</span>
        <div className="w-36">
          <ThaiDatePicker
            value={dateTo}
            onChange={setDateTo}
            ariaLabel="ถึงวันนัดรับ"
            placeholder="ถึงวันที่"
            className="w-full rounded-lg border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#0C447C]"
          />
        </div>
        <button
          type="button"
          onClick={() => setQuickRange(0)}
          className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]"
        >
          วันนี้
        </button>
        <button
          type="button"
          onClick={() => setQuickRange(7)}
          className="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-medium text-gray-700 hover:bg-blue-50 hover:text-[#0C447C]"
        >
          7 วันข้างหน้า
        </button>
        {(dateFrom || dateTo) && (
          <button
            type="button"
            onClick={() => setQuickRange(null)}
            className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-600 hover:bg-red-100"
          >
            ล้างวันที่
          </button>
        )}
      </div>

      {err && (
        <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          <AlertTriangle size={15} /> {err}
        </div>
      )}

      {shown.some(t => t.hold?.held) && <HoldCapabilityBanner cap={cap} />}

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 auto-rows-max">
        {loading ? (
          Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-52 bg-white rounded-2xl animate-pulse border border-gray-100 shadow-sm" />
          ))
        ) : shown.length === 0 && !err ? (
          <div className="py-16 flex flex-col items-center justify-center text-center col-span-full rounded-2xl border border-dashed border-gray-300 bg-white">
            <div className="bg-gray-100 p-4 rounded-full mb-3 text-gray-400">
              <Package size={36} />
            </div>
            <p className="font-bold text-gray-500 text-base">ยังไม่มีรายการ 103 ที่ตรงกับเงื่อนไข</p>
            <p className="text-xs text-gray-400 mt-1">ลองปรับตัวกรองสถานะ หรือช่วงวันนัดรับสินค้า</p>
          </div>
        ) : (
          shown.map(t => (
            <TripCard
              key={String(t.tripId)}
              t={t}
              cap={cap}
              hideAmount={hideAmount}
              canOpenSales={canOpenSales}
              onOpenBill={(soId) => navigate('sales', { soId, action: 'view' })}
            />
          ))
        )}
      </div>
    </div>
  );
}

export default SaleTripBoardPage;
