/**
 * RebateClaimForm.tsx — ใบขอเคลียร์รายการส่งเสริมการขาย (R6-06)
 *
 * แทนแบบฟอร์มกระดาษ RBD68-019 ทั้งใบ ซึ่งมี **สองตาราง** ไม่ใช่ตารางเดียว
 *
 *   คืนรีเบท     เทียบ ราคาขาย กับ ราคาสุทธิที่โปรโมชั่นกำหนด
 *   คืนส่วนต่าง  เทียบ ราคาขาย กับ ราคาขายใน Pricelist ของเดือนนั้น
 *
 * รูปคำนวณเดียวกัน ต่างที่ "ราคาที่ใช้เทียบ" จึงใช้ตารางฐานข้อมูลเดียวแยกด้วย LineType
 * แต่หัวคอลัมน์บนหน้าจอต้องต่างกัน ไม่งั้นผู้ใช้อ่านผิดว่าเทียบกับอะไร
 *
 * คอลัมน์แรกของทั้งสองตารางคือ "เลขที่ INV" — ใบกำกับผูกรายบรรทัด
 */
import { useEffect, useMemo, useState } from 'react';
import { Scissors, X, Plus, Trash2, Printer, Check, Ban, Loader2, Download } from 'lucide-react';
import {
  createRebateClaim, fetchRebateClaimDetail, approveRebateClaim, rejectRebateClaim,
  fetchRebateAccrualLots, fetchRebateOpeningBalances, fetchNextRbNo, fetchSystemSettings, applyRebateClaimToBill,
  fetchSalesOrders,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { canViewRebateAmounts } from '../../utils/permissions';
import type { RebatePool, RebateAccrualLot, RebateOpeningBalance } from '../../types';
import { formatThaiDate } from '../../utils/date';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';

const NAVY = '#0C447C';
const baht = (n: unknown) => Number(n ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ton = (n: unknown) => Number(n ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 3 });

type Kind = 'REBATE' | 'DIFF';

/** หัวคอลัมน์ที่ต่างกันระหว่างสองตาราง — ชื่อเดียวกันทั้งคู่จะทำให้อ่านผิดว่าเทียบกับอะไร */
const TABLE: Record<Kind, { title: string; compare: string; rate: string; amount: string; hint: string }> = {
  REBATE: {
    title: 'คืนรีเบท', compare: 'ราคาสุทธิ', rate: 'คืนรีเบท', amount: 'รวมเป็นเงิน',
    hint: 'เทียบกับราคาสุทธิที่โปรโมชั่นกำหนด',
  },
  DIFF: {
    title: 'คืนส่วนต่าง', compare: 'ราคาขาย (Pricelist)', rate: 'ส่วนต่าง', amount: 'จำนวนเงินที่ได้',
    hint: 'เทียบกับราคาขายใน Pricelist ของเดือนนั้น',
  },
};

// sourceSOID/sourceListNo = บรรทัดใบส่งของที่บรรทัดนี้ตัดสิทธิ์ — ผูกไว้เมื่อผู้ใช้
// เลือกจากรายการยอดขนจริง · ถ้าไม่ผูก เซิร์ฟเวอร์จะตัด FIFO ให้เองจากใบเก่าสุด
type Line = {
  invoiceNo: string; goodCode: string; qtyTon: string; pricePerTon: string; netPricePerTon: string;
  sourceSOID?: number; sourceListNo?: number;
  openingBalance?: boolean;
  openingAvailableTon?: number;
  openingPreviewAmount?: number | null;
};
const emptyLine = (): Line => ({ invoiceNo: '', goodCode: '', qtyTon: '', pricePerTon: '', netPricePerTon: '' });

const calc = (l: Line) => {
  const qty = Number(l.qtyTon) || 0;
  const price = Number(l.pricePerTon) || 0;
  const compare = Number(l.netPricePerTon) || 0;
  const perTon = price - compare;
  const fullOpening = l.openingBalance && Math.abs(qty - Number(l.openingAvailableTon)) < 0.0001;
  const amount = fullOpening && l.openingPreviewAmount != null ? l.openingPreviewAmount : Math.round(qty * perTon * 100) / 100;
  return { qty, price, compare, perTon, amount };
};
const sum = (rows: Line[]) => rows.reduce((s, l) => s + calc(l).amount, 0);

// ─────────────────────────────────────────────────────────────
// ยื่นใบขอเคลียร์
// ─────────────────────────────────────────────────────────────
export function ClaimDialog({ pool, onClose, onDone }:
  { pool?: RebatePool | null; onClose: () => void; onDone: () => void }) {

  // owner 2026-10-09: a salesperson files by tons only; the server prices each line from its delivery lot
  const seeMoney = canViewRebateAmounts(useAuthStore(s => s.user));
  const [custId, setCustId] = useState('');
  const [note, setNote] = useState('');
  const [rebate, setRebate] = useState<Line[]>([emptyLine()]);
  const [diff, setDiff] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [lots, setLots] = useState<RebateAccrualLot[] | null>(null);
  const [openingBalances, setOpeningBalances] = useState<RebateOpeningBalance[]>([]);
  const [lotsBusy, setLotsBusy] = useState(false);
  
  // Ratio & Policy states (Rebate policy: Customer 100% / WF 0% default)
  const [customerRatio, setCustomerRatio] = useState<number>(100);

  useEffect(() => {
    fetchSystemSettings()
      .then(res => {
        if (res?.settings?.CUSTOMER_RATIO !== undefined) {
          setCustomerRatio(Number(res.settings.CUSTOMER_RATIO));
        }
      })
      .catch(() => {});
  }, []);

  // ยอดขนจริงมาจาก WINSpeed ตรง ๆ (ใบส่งของ/ใบกำกับ DocuType 104) ไม่ใช่สำเนาในแอป
  // เรียงเก่าก่อน = ลำดับเดียวกับที่เซิร์ฟเวอร์ตัด FIFO ผู้ใช้จึงเห็นสิ่งที่จะเกิดขึ้นจริง
  async function loadLots() {
    const cid = custId.trim();
    if (!cid) { setErr('กรอกรหัสลูกค้าก่อน จึงจะดึงยอดขนจริงได้'); return; }
    setLotsBusy(true); setErr('');
    try {
      const [current, opening] = await Promise.all([fetchRebateAccrualLots(cid, { lineType: 'REBATE' }), fetchRebateOpeningBalances(cid)]);
      setLots(current); setOpeningBalances(opening);
    } catch (e: unknown) { setErr((e as Error).message || 'ดึงยอดขนจริงไม่สำเร็จ'); }
    finally { setLotsBusy(false); }
  }

  function useOpening(balance: RebateOpeningBalance) {
    const row: Line = { invoiceNo: 'ยอดยกมา', goodCode: balance.GoodCode, qtyTon: String(balance.RemainingTon),
      pricePerTon: '', netPricePerTon: '', openingBalance: true,
      openingAvailableTon: Number(balance.RemainingTon), openingPreviewAmount: balance.RemainingAmt };
    setRebate(prev => {
      const blank = prev.findIndex(l => !l.goodCode && !l.qtyTon);
      if (blank >= 0) return prev.map((l, i) => (i === blank ? row : l));
      return [...prev, row];
    });
  }

  /** เติมล็อตลงตารางคืนรีเบท พร้อมผูกบรรทัดใบส่งของต้นทางไว้ */
  function useLot(lot: RebateAccrualLot) {
    const row: Line = {
      invoiceNo: lot.SourceDocuNo,
      goodCode: lot.GoodCode,
      qtyTon: String(lot.RemainingTon),
      pricePerTon: String(lot.ListPricePerTon ?? ''),
      // ราคาสุทธิเว้นว่างได้ ถ้ายังไม่มีแบบขออนุมัติรายการส่งเสริมการขายครอบคลุมล็อตนี้
      netPricePerTon: lot.NetPricePerTon === null || lot.NetPricePerTon === undefined ? '' : String(lot.NetPricePerTon),
      sourceSOID: lot.SourceSOID,
      sourceListNo: lot.SourceListNo,
    };
    setRebate(prev => {
      const blank = prev.findIndex(l => !l.goodCode && !l.qtyTon);
      if (blank >= 0) return prev.map((l, i) => (i === blank ? row : l));
      return [...prev, row];
    });
  }

  const totals = useMemo(() => ({ rebate: sum(rebate), diff: sum(diff) }), [rebate, diff]);
  const grand = totals.rebate + totals.diff;
  const hasOpening = rebate.some(row => row.openingBalance && Number(row.qtyTon) > 0);
  const hasUnpricedOpening = rebate.some(row => row.openingBalance && Number(row.qtyTon) > 0 &&
    (row.openingPreviewAmount == null || Math.abs(Number(row.qtyTon) - Number(row.openingAvailableTon)) >= 0.0001));

  const activeCustomerRatio = customerRatio;
  const companyRatio = 100 - activeCustomerRatio;
  const customerAmount = Math.round(grand * (activeCustomerRatio / 100) * 100) / 100;
  const retainedAmount = Math.round(grand * (companyRatio / 100) * 100) / 100;

  async function submit() {
    const below = seeMoney && [...rebate, ...diff].find(l => !l.openingBalance && calc(l).qty > 0 && calc(l).perTon < 0);
    if (below) { setErr(`${below.goodCode || below.invoiceNo || 'บรรทัด'}: ราคาขายต่ำกว่าราคาสุทธิ ไม่มีส่วนต่างให้เคลียร์`); return; }
    const pack = (rows: Line[], lineType: Kind) => rows
      .filter(l => calc(l).qty > 0 && (l.openingBalance || !seeMoney || calc(l).perTon !== 0))
      .map(l => ({
        lineType,
        invoiceNo: l.invoiceNo.trim() || undefined,
        goodCode: l.goodCode.trim() || 'GENERAL',
        qtyTon: calc(l).qty,
        pricePerTon: calc(l).price,
        netPricePerTon: calc(l).compare,
        sourceSOID: l.sourceSOID,
        sourceListNo: l.sourceListNo,
        openingBalance: l.openingBalance === true,
      }));
    const lines = [...pack(rebate, 'REBATE'), ...(seeMoney ? pack(diff, 'DIFF') : [])];
    if (!lines.length) { setErr(seeMoney ? 'ต้องมีรายการอย่างน้อย 1 บรรทัดที่มียอดขนและส่วนต่างราคา' : 'ต้องมีรายการอย่างน้อย 1 บรรทัดที่มียอดขน'); return; }

    setBusy(true); setErr('');
    try {
      await createRebateClaim({
        custId: custId.trim(),
        note: note.trim() || undefined,
        lines,
        customerRatio: activeCustomerRatio,
        companyRatio,
        customerAmount,
        retainedAmount,
        isSelfClaim: false,
      });
      onDone();
    } catch (e: unknown) { setErr((e as Error).message || 'บันทึกไม่สำเร็จ'); }
    finally { setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
          <div>
            <h2 className="text-lg font-bold flex items-center gap-2" style={{ color: NAVY }}>
              <Scissors size={18} /> แบบขออนุมัติเคลียร์รายการส่งเสริมการขาย
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {pool?.SalesName ? `${pool.SalesName} · ` : ''}ใช้ยอดคงเหลือของลูกค้า รวมยอดยกมา ระบบตรวจสอบยอดอีกครั้งเมื่อยื่น
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={20} /></button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          <div className="flex flex-wrap items-end gap-3">
            <label className="block max-w-xs flex-1 min-w-[200px]">
              <span className="text-xs font-semibold text-gray-500">รหัสลูกค้า</span>
              <input data-testid="claim-cust-id-input" value={custId} onChange={e => { setCustId(e.target.value); setLots(null); setOpeningBalances([]); setRebate([emptyLine()]); setDiff([]); }} placeholder="เช่น 0592004"
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              <span className="text-[11px] text-gray-400">ใช้อนุมานภาคเพื่อส่งอนุมัติชั้นที่ 2 และดึงยอดขนจริง</span>
            </label>
            <button data-testid="fetch-lots-button" onClick={loadLots} disabled={lotsBusy || !custId.trim()}
              className="px-3 py-2 rounded-lg border border-gray-200 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 flex items-center gap-1.5">
              {lotsBusy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              ดึงยอดขนจริง
            </button>
          </div>

          {lots !== null && <LotPicker lots={lots} onUse={useLot} seeMoney={seeMoney} />}
          {lots !== null && openingBalances.length > 0 && <section className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-2">
            <h3 className="text-sm font-bold text-amber-900">ยอดยกมาก่อนวันเริ่มข้อมูล</h3>
            <p className="text-xs text-amber-800">แสดงรวมตามสินค้า ระบบเลือกล็อต FIFO และคำนวณราคาจริงเมื่อบันทึก</p>
            {openingBalances.map(item => <div key={item.GoodCode} className="flex items-center justify-between gap-3 text-sm">
              <span>{item.GoodName || item.GoodCode} · {ton(item.RemainingTon)} ตัน</span>
              <button type="button" onClick={() => useOpening(item)} className="px-2 py-1 border rounded bg-white">ใช้ยอดยกมา</button>
            </div>)}
          </section>}

          <LineTable kind="REBATE" rows={rebate} setRows={setRebate} total={totals.rebate} seeMoney={seeMoney} />
          {hasOpening && <p className="text-xs text-amber-800">{hasUnpricedOpening
            ? 'ยอดยกมาบางส่วนจะคำนวณจากล็อตจริงเมื่อบันทึก ยอดด้านล่างยังไม่รวมส่วนนี้'
            : 'ยอดยกมาเป็นประมาณการจากล็อตจริง ระบบตรวจยอดอีกครั้งเมื่อบันทึก'}</p>}
          {seeMoney && <LineTable kind="DIFF" rows={diff} setRows={setDiff} total={totals.diff} seeMoney />}
          {!seeMoney && (
            <p className="text-[11px] text-gray-500 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2">
              เลือกใบส่งของจากยอดขนจริง แล้วระบุจำนวนตันที่ขอเคลียร์ · ราคาและยอดเงินคำนวณโดยระบบ · ตารางคืนส่วนต่างให้ฝ่ายบัญชีหรือผู้จัดการยื่น
            </p>
          )}

          {/* Rebate Policy Distribution Section (SO-02: 100/0 Rule) */}
          {seeMoney && <>
          <div className="bg-blue-50/60 border border-blue-100 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#0C447C]">สัดส่วนการคืนเงินตามนโยบายระบบ (Rebate Policy Distribution)</span>
              <span className="text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                นโยบายคืนลูกค้า 100% (ปิด Self Claim ตามกฎ)
              </span>
            </div>

            <div className="flex items-center justify-between text-xs text-gray-600 font-medium">
              <span>สัดส่วนลูกค้า: <strong className="text-[#0C447C]">{customerRatio}%</strong></span>
              <span>สะสมบริษัท: <strong className="text-gray-500">{companyRatio}%</strong></span>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1 text-xs">
              <div className="bg-white p-2.5 rounded-lg border border-blue-100 shadow-xs">
                <div className="text-gray-500 font-medium">ยอดคืนลูกค้า ({activeCustomerRatio}%)</div>
                <div className="text-base font-bold text-[#0C447C]">฿{baht(customerAmount)}</div>
              </div>
              <div className="bg-white p-2.5 rounded-lg border border-gray-100 shadow-xs">
                <div className="text-gray-400 font-medium">สะสมเข้าบริษัท ({companyRatio}%)</div>
                <div className="text-base font-bold text-gray-500">฿{baht(retainedAmount)}</div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-4 border-t-2 border-gray-200 pt-3">
            <span className="text-sm text-gray-500">ยอดรวมทั้งใบ</span>
            <span className="text-xl font-black tabular-nums" style={{ color: NAVY }}>
              ฿{baht(grand)}
            </span>
          </div>
          </>}

          <label className="block">
            <span className="text-xs font-semibold text-gray-500">หมายเหตุ</span>
            <textarea data-testid="claim-note-input" value={note} onChange={e => setNote(e.target.value)} rows={2}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>

          {err && <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-2">{err}</p>}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between gap-3">
          <p className="text-[11px] text-gray-400">ยื่นแล้วจะเข้าสู่การอนุมัติชั้นที่ 2 (ผู้จัดการภาค)</p>
          <button data-testid="submit-claim-button" disabled={busy} onClick={submit}
            className="px-5 py-2.5 rounded-xl text-white text-sm font-bold disabled:opacity-50" style={{ background: NAVY }}>
            {busy ? 'กำลังบันทึก…' : 'ยื่นใบขอเคลียร์'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * ยอดขนจริงคงเหลือของลูกค้า เรียงเก่าก่อน — ลำดับเดียวกับที่เซิร์ฟเวอร์ตัด FIFO
 *
 * อ่านจาก WINSpeed โดยตรง (ใบส่งของ/ใบกำกับ DocuType 104) ไม่มีสำเนาในแอป
 * ตันที่ยังไม่มีแผนส่งเสริมการขายครอบคลุมจะไม่มีราคาสุทธิ ต้องกรอกเองหรือรออนุมัติแผนก่อน
 */
function LotPicker({ lots, onUse, seeMoney }: { lots: RebateAccrualLot[]; onUse: (lot: RebateAccrualLot) => void; seeMoney: boolean }) {
  const totalTon = lots.reduce((s, l) => s + Number(l.RemainingTon || 0), 0);
  // a salesperson gets no prices, so the plan number tells which lots can be claimed
  const noPlan = lots.filter(l => (seeMoney ? l.RebatePerTon == null : l.PlanId == null)).length;

  if (!lots.length) {
    return (
      <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
        ไม่พบล็อตคงเหลือในช่วงวันที่แสดง หากมียอดยกมาให้เลือกจากส่วนด้านล่าง
      </p>
    );
  }

  return (
    <section className="border border-gray-200 rounded-xl overflow-hidden">
      <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-bold" style={{ color: NAVY }}>ยอดขนจริงคงเหลือ (WINSpeed)</h3>
        <span className="text-[11px] text-gray-500">
          {lots.length} ใบ · {ton(totalTon)} ตัน{noPlan ? ` · ${noPlan} ใบยังไม่มี${seeMoney ? 'ราคาสุทธิจาก' : ''}แผนส่งเสริมการขาย${seeMoney ? '' : ' (ยื่นได้เฉพาะใบที่มีแผน)'}` : ''}
        </span>
      </div>
      <div className="overflow-x-auto max-h-56 overflow-y-auto">
        <table className={`w-full text-sm ${seeMoney ? 'min-w-[720px]' : ''}`}>
          <thead className="bg-white text-gray-500 text-xs sticky top-0">
            <tr className="text-left">
              <th className="px-2 py-1.5">วันที่</th>
              <th className="px-2 py-1.5">เลขที่ INV</th>
              <th className="px-2 py-1.5">สูตรปุ๋ย</th>
              <th className="px-2 py-1.5 text-right">คงเหลือ (ตัน)</th>
              {!seeMoney && <th className="px-2 py-1.5">แผนส่งเสริมการขาย</th>}
              {seeMoney && <>
              <th className="px-2 py-1.5 text-right">ราคาขาย</th>
              <th className="px-2 py-1.5 text-right">ราคาสุทธิ</th>
              <th className="px-2 py-1.5 text-right">คืนรีเบท/ตัน</th>
              </>}
              <th className="px-2 py-1.5 w-16"></th>
            </tr>
          </thead>
          <tbody>
            {lots.map(l => (
              <tr key={`${l.SourceSOID}-${l.SourceListNo}`} className="border-t border-gray-100 hover:bg-blue-50/40">
                <td className="px-2 py-1.5 text-gray-500 whitespace-nowrap">{formatThaiDate(l.SourceDocuDate)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{l.SourceDocuNo}</td>
                <td className="px-2 py-1.5 text-gray-700">{l.GoodName || l.GoodCode}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{ton(l.RemainingTon)}</td>
                {!seeMoney && <td className="px-2 py-1.5 whitespace-nowrap text-gray-500">{l.PlanId == null ? 'ยังไม่มีแผน' : (l.PlanNo || `แผน #${l.PlanId}`)}</td>}
                {seeMoney && <>
                <td className="px-2 py-1.5 text-right tabular-nums">{baht(l.ListPricePerTon)}</td>
                <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">
                  {l.NetPricePerTon === null || l.NetPricePerTon === undefined ? '—' : baht(l.NetPricePerTon)}
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums font-semibold">
                  {l.RebatePerTon === null || l.RebatePerTon === undefined ? '—' : baht(l.RebatePerTon)}
                </td>
                </>}
                <td className="px-2 py-1.5 text-right">
                  <button data-testid="use-lot-button" onClick={() => onUse(l)} className="px-2 py-1 text-xs rounded-lg border border-gray-200 hover:bg-white">
                    ใช้
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function LineTable({ kind, rows, setRows, total, seeMoney }:
  { kind: Kind; rows: Line[]; setRows: (r: Line[]) => void; total: number; seeMoney: boolean }) {

  const t = TABLE[kind];
  const setLine = (i: number, patch: Partial<Line>) => setRows(rows.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  return (
    <section>
      <div className="flex items-baseline gap-2 mb-1.5">
        <h3 className="text-sm font-bold" style={{ color: NAVY }}>{t.title}</h3>
        <span className="text-[11px] text-gray-400">{t.hint}</span>
      </div>

      {rows.length === 0 ? (
        <button onClick={() => setRows([emptyLine()])}
          className="w-full py-2.5 rounded-xl border border-dashed border-gray-300 text-sm text-gray-500 hover:bg-gray-50">
          + เพิ่มรายการ{t.title}
        </button>
      ) : (
        <>
          <div className="border border-gray-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className={`w-full text-sm ${seeMoney ? 'min-w-[800px]' : 'min-w-[520px]'}`}>
                <thead className="bg-gray-50 text-gray-600">
                  <tr className="text-left">
                    <th className="px-2 py-2 w-9">ที่</th>
                    <th className="px-2 py-2 w-36">เลขที่ INV</th>
                    <th className="px-2 py-2">รายการสูตรปุ๋ย</th>
                    <th className="px-2 py-2 w-24 text-right">ยอดขน (ตัน)</th>
                    {seeMoney && <>
                    <th className="px-2 py-2 w-28 text-right">ราคาขาย</th>
                    <th className="px-2 py-2 w-32 text-right">{t.compare}</th>
                    <th className="px-2 py-2 w-24 text-right bg-blue-50/60">{t.rate}</th>
                    <th className="px-2 py-2 w-32 text-right bg-blue-50/60">{t.amount}</th>
                    </>}
                    <th className="px-2 py-2 w-9"></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((l, i) => {
                    const c = calc(l);
                    return (
                      <tr key={i} className="border-t border-gray-100">
                        <td className="px-2 py-1.5 text-gray-400">{i + 1}</td>
                        <td className="px-2 py-1.5">
                          <input value={l.invoiceNo} onChange={e => setLine(i, { invoiceNo: e.target.value })}
                            disabled={l.openingBalance}
                            placeholder="I68-01781" className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm" />
                        </td>
                        <td className="px-2 py-1.5">
                          <input value={l.goodCode} onChange={e => setLine(i, { goodCode: e.target.value })}
                            disabled={l.openingBalance}
                            placeholder="18-4-5" className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm" />
                        </td>
                        {(seeMoney ? (['qtyTon', 'pricePerTon', 'netPricePerTon'] as const) : (['qtyTon'] as const)).map(field => (
                          <td key={field} className="px-2 py-1.5">
                            <ThaiNumberInput
                              decimals="auto"
                              maxDecimals={field === 'qtyTon' ? 3 : 2}
                              min={0}
                              value={l[field]}
                              disabled={l.openingBalance && field !== 'qtyTon'}
                              data-testid={`line-${field}-${i}`}
                              onChange={val => setLine(i, { [field]: val } as Partial<Line>)}
                              className="w-full border border-gray-200 rounded px-2 py-1.5 text-sm text-right tabular-nums"
                            />
                          </td>
                        ))}
                        {seeMoney && <>
                        <td className="px-2 py-1.5 text-right bg-blue-50/60 tabular-nums text-gray-700">
                          {l.openingBalance ? 'ระบบคำนวณ' : c.perTon ? baht(c.perTon) : '—'}
                        </td>
                        <td className="px-2 py-1.5 text-right bg-blue-50/60 tabular-nums font-semibold" style={{ color: NAVY }}>
                          {l.openingBalance ? (c.amount ? `ประมาณ ${baht(c.amount)}` : 'ระบบคำนวณ') : c.amount ? baht(c.amount) : '—'}
                        </td>
                        </>}
                        <td className="px-2 py-1.5">
                          <button onClick={() => setRows(rows.filter((_, idx) => idx !== i))}
                            className="text-gray-300 hover:text-red-500" aria-label="ลบบรรทัด"><Trash2 size={15} /></button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-gray-200 bg-gray-50 font-bold">
                    <td colSpan={3} className="px-2 py-2">รวม{t.title}</td>
                    <td className="px-2 py-2 text-right tabular-nums">
                      {ton(rows.reduce((s, l) => s + calc(l).qty, 0))}
                    </td>
                    {seeMoney && <>
                    <td colSpan={3}></td>
                    <td className="px-2 py-2 text-right tabular-nums" style={{ color: NAVY }}>฿{baht(total)}</td>
                    </>}
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
          {rows.length < 6 && (
            <button onClick={() => setRows([...rows, emptyLine()])}
              className="mt-1.5 inline-flex items-center gap-1.5 text-sm font-semibold px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50"
              style={{ color: NAVY }}>
              <Plus size={15} /> เพิ่มรายการ ({rows.length}/6)
            </button>
          )}
        </>
      )}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────
// รายละเอียด + สายอนุมัติ 4 ชั้น + พิมพ์
// ─────────────────────────────────────────────────────────────
const TIER_LABEL: Record<number, string> = {
  1: 'ผู้แทนขาย (ผู้ยื่น)', 2: 'ผู้จัดการภาค', 3: 'ผู้จัดการฝ่ายตลาด', 4: 'กรรมการบริหาร',
};
const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'ร่าง', PENDING: 'รอดำเนินการ',
  TIER2_PENDING: 'รอผู้จัดการภาค', TIER3_PENDING: 'รอผู้จัดการฝ่ายตลาด', TIER4_PENDING: 'รอกรรมการบริหาร',
  APPROVED: 'อนุมัติแล้ว', REJECTED: 'ไม่อนุมัติ', CN_ISSUED: 'ออกใบลดหนี้แล้ว',
};

export function ClaimDetailDialog({ claimId, onClose, onChanged }:
  { claimId: number; onClose: () => void; onChanged: () => void }) {

  const isoStampLabel = useDocumentIsoStamp('rebate-claim-form');
  const user = useAuthStore(s => s.user);
  const role = user?.role;
  const seeMoney = canViewRebateAmounts(user);
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [docuNo, setDocuNo] = useState('');
  const [reason, setReason] = useState('');
  const [rbHint, setRbHint] = useState('');
  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [targetSoId, setTargetSoId] = useState('');
  const [candidateBills, setCandidateBills] = useState<any[]>([]);
  const [applyDiscount, setApplyDiscount] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyErr, setApplyErr] = useState('');
  const [applySuccess, setApplySuccess] = useState('');

  const load = async () => {
    try { setData(await fetchRebateClaimDetail(claimId)); }
    catch (e) { setErr((e as Error).message); }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [claimId]);

  if (!data) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
        <div className="bg-white rounded-2xl p-6 max-w-sm w-full text-center shadow-2xl" onClick={e => e.stopPropagation()}>
          {err ? (
            <>
              <p className="text-sm font-bold text-red-600 mb-2">ไม่สามารถโหลดข้อมูลได้</p>
              <p className="text-xs text-gray-500 mb-4">{err}</p>
              <button onClick={onClose} data-testid="close-claim-detail" className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-xs font-semibold rounded-lg text-gray-700">ปิด</button>
            </>
          ) : (
            <div className="flex flex-col items-center gap-2 py-4">
              <Loader2 className="animate-spin text-blue-800" size={32} />
              <p className="text-xs text-gray-500">กำลังโหลดข้อมูล…</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  const { claim, lines, approvals, invoices, totals, suggestedRbNo } = data;
  const tier = Number(claim.CurrentTier || 0);
  const isOpen = !['APPROVED', 'REJECTED', 'CN_ISSUED'].includes(String(claim.Status));
  const isSubmitter = Number(claim.SalesUserId) === Number(user?.id);
  const canAct = isOpen && (!isSubmitter || ['ADMIN', 'C_LEVEL'].includes(String(role))) && ['MANAGER', 'MARKETING', 'APPROVER', 'ACCOUNTING', 'ADMIN', 'C_LEVEL'].includes(String(role));
  const canApplyToBill = String(claim.Status) === 'APPROVED' && ['ACCOUNTING', 'ADMIN', 'C_LEVEL'].includes(String(role));

  async function handleApplyToBill() {
    if (!targetSoId.trim()) { setApplyErr('กรุณาระบุเลขที่บิล'); return; }
    setApplying(true); setApplyErr(''); setApplySuccess('');
    try {
      const res = await applyRebateClaimToBill(claimId, targetSoId.trim(), Number(applyDiscount) || undefined);
      setApplySuccess(res.message || 'หักลดในบิล สำเร็จ');
      await load(); onChanged();
      setTimeout(() => { setApplyModalOpen(false); }, 1500);
    } catch (e: any) {
      setApplyErr(e.message || 'การตัดยอดเข้าบิลล้มเหลว');
    } finally {
      setApplying(false);
    }
  }

  async function act(kind: 'approve' | 'reject') {
    if (kind === 'reject' && !reason.trim()) { setErr('การตีกลับต้องระบุเหตุผล'); return; }
    setBusy(true); setErr('');
    try {
      if (kind === 'approve') {
        const r = await approveRebateClaim(claimId, docuNo.trim() || undefined);
        // เตือนอย่างเดียว ไม่บล็อก — บัญชีคีย์ใบลดหนี้เข้า WINSpeed หลังอนุมัติ
        // ตอนอนุมัติจึงมักยังไม่มีใบนั้น การบังคับจะทำให้อนุมัติไม่ได้เลย
        setRbHint(((r as { warnings?: string[] }).warnings || []).join(' · '));
      } else await rejectRebateClaim(claimId, reason.trim());
      await load(); onChanged();
    } catch (e: unknown) { setErr((e as Error).message || 'ดำเนินการไม่สำเร็จ'); }
    finally { setBusy(false); }
  }

  const section = (kind: Kind) => {
    const rows = (lines || []).filter((l: any) => (l.LineType || 'REBATE') === kind);
    if (!rows.length) return null;
    const t = TABLE[kind];
    const amt = kind === 'REBATE' ? totals?.RebateAmt : totals?.DiffAmt;
    const tons = kind === 'REBATE' ? totals?.RebateTon : totals?.DiffTon;
    return (
      <div key={kind}>
        <h3 className="text-sm font-bold mb-1.5" style={{ color: NAVY }}>{t.title}</h3>
        <div className="overflow-x-auto border border-gray-200 rounded-xl">
          <table className={`w-full text-sm ${seeMoney ? 'min-w-[680px]' : ''}`}>
            <thead className="bg-gray-50 text-gray-600 text-left">
              <tr>
                <th className="px-3 py-2 w-9">ที่</th>
                <th className="px-3 py-2">เลขที่ INV</th>
                <th className="px-3 py-2">รายการสูตรปุ๋ย</th>
                <th className="px-3 py-2 text-right">ยอดขน (ตัน)</th>
                {seeMoney && <>
                <th className="px-3 py-2 text-right">ราคาขาย</th>
                <th className="px-3 py-2 text-right">{t.compare}</th>
                <th className="px-3 py-2 text-right">{t.rate}</th>
                <th className="px-3 py-2 text-right">{t.amount}</th>
                </>}
              </tr>
            </thead>
            <tbody>
              {rows.map((l: any, i: number) => (
                <tr key={l.LineId} className="border-t border-gray-100">
                  <td className="px-3 py-2 text-gray-400">{i + 1}</td>
                  <td className="px-3 py-2">{l.InvoiceNo || '—'}</td>
                  <td className="px-3 py-2">{l.GoodCode}{l.GoodName ? ` · ${l.GoodName}` : ''}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{ton(l.QtyTon)}</td>
                  {seeMoney && <>
                  <td className="px-3 py-2 text-right tabular-nums">{baht(l.PricePerTon)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{baht(l.NetPricePerTon)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{baht(l.RebatePerTon)}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">{baht(l.LineAmount)}</td>
                  </>}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-gray-200 bg-gray-50 font-bold">
                <td colSpan={3} className="px-3 py-2">รวม{t.title}</td>
                <td className="px-3 py-2 text-right tabular-nums">{ton(tons)}</td>
                {seeMoney && <>
                <td colSpan={3}></td>
                <td className="px-3 py-2 text-right tabular-nums" style={{ color: NAVY }}>฿{baht(amt)}</td>
                </>}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div data-testid="claim-detail-dialog" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4 print:static print:bg-white print:p-0"
      onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col print:max-h-none print:shadow-none print:rounded-none"
        onClick={e => e.stopPropagation()}>

        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 print:hidden">
          <h2 data-testid="claim-detail-title" className="text-lg font-bold" style={{ color: NAVY }}>ใบขอเคลียร์รีเบท #{claim.Id}</h2>
          <div className="flex items-center gap-2">
            {seeMoney && (
              <button onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50">
                <Printer size={15} /> พิมพ์
              </button>
            )}
            <button onClick={onClose} data-testid="close-claim-detail" aria-label="close-modal" className="text-gray-400 hover:text-gray-600"><X size={20} /></button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 print:overflow-visible">
          {/*
            เลขที่บนใบพิมพ์ต้องเป็นเลขสาย RB จริง (RB<รหัสผู้ขอ><ปี พ.ศ.>-<ลำดับ>)
            เดิมพิมพ์ 'RBD-{Id}' ซึ่ง hardcode ตัว D ให้ทุกคนและใช้ Id ภายในของแอป
            ทำให้ใบที่ส่งไปเซ็นมีเลขที่ไม่มีอยู่ในระบบบัญชี ตามรอยกลับไม่ได้

            CnDocuNo จะมีค่าหลังอนุมัติเท่านั้น ก่อนหน้านั้นใช้ SuggestedRbNo
            ที่ backend คำนวณจากรหัสผู้ขอของเจ้าของใบ และติดป้ายว่ายังไม่ยืนยัน
          */}
          <div className="text-center print:block hidden">
            <h1 className="text-xl font-bold">แบบขออนุมัติเคลียร์รายการส่งเสริมการขาย</h1>
            <p className="text-sm text-gray-600">
              เลขที่ {claim.CnDocuNo || suggestedRbNo || '—'}
              {!claim.CnDocuNo && suggestedRbNo && (
                <span className="text-xs text-gray-500"> (เลขที่จะใช้ · ยืนยันเมื่ออนุมัติ)</span>
              )}
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            {[
              ['ลูกค้า', claim.CustName || claim.CustId || '—'],
              ['ภาค', claim.RegionCode || '—'],
              ['สถานะ', STATUS_LABEL[String(claim.Status)] || claim.Status],
              ['เลขใบลดหนี้', claim.CnDocuNo || '—'],
            ].map(([k, v]) => (
              <div key={k as string} className="bg-gray-50 rounded-lg px-3 py-2 border border-gray-100">
                <div className="text-[11px] text-gray-500">{k}</div>
                <div className="font-semibold text-gray-800">{v as string}</div>
              </div>
            ))}
          </div>

          {section('REBATE')}
          {section('DIFF')}

          {seeMoney && (
            <div className="flex items-center justify-end gap-4 border-t-2 border-gray-200 pt-3">
              <span className="text-sm text-gray-500">ยอดรวมทั้งใบ</span>
              <span className="text-xl font-black tabular-nums" style={{ color: NAVY }}>฿{baht(claim.ClaimAmt)}</span>
            </div>
          )}

          {canApplyToBill && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl space-y-2 print:hidden">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-xs font-bold text-emerald-900">นำไปหักลดในบิล (สำหรับฝ่ายบัญชี/ผู้บริหาร)</div>
                  <div className="text-[11px] text-emerald-700">
                    {claim.AppliedDraftSoId ? `ผูกเข้าบิล #${claim.AppliedDraftSoId} แล้ว (สถานะ APPROVED จะเปลี่ยนเป็น CN_ISSUED เมื่อบิลยืนยัน)` : 'สามารถนำยอดเคลมที่ได้รับอนุมัตินี้ ไปเป็นส่วนลดในบิล SO'}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="btn-toggle-apply-so"
                  onClick={() => {
                    const nextOpen = !applyModalOpen;
                    setApplyModalOpen(nextOpen);
                    if (nextOpen) {
                      setTargetSoId(claim.AppliedDraftSoId ? String(claim.AppliedDraftSoId) : '');
                      setApplyDiscount(String(claim.ClaimAmt || ''));
                      if (claim.CustId) {
                        fetchSalesOrders({ status: 'DRAFT', custId: String(claim.CustId), silent: true })
                          .then(res => setCandidateBills(res.data || []))
                          .catch(() => setCandidateBills([]));
                      }
                    }
                  }}
                  className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-xs font-bold transition-colors"
                >
                  {applyModalOpen ? 'ปิดฟอร์ม' : (claim.AppliedDraftSoId ? 'แก้ไขการผูกบิล' : 'หักลดในบิล')}
                </button>
              </div>

              {applyModalOpen && (
                <div className="pt-2 border-t border-emerald-200 space-y-2">
                  {candidateBills.length > 0 && (
                    <div>
                      <label className="text-[10px] font-bold text-emerald-900 block mb-1">เลือกจากใบสั่งขายร่างของลูกค้า:</label>
                      <select
                        className="w-full border border-emerald-300 rounded px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-emerald-500 font-mono"
                        onChange={e => { if (e.target.value) setTargetSoId(e.target.value); }}
                        value={candidateBills.some(b => String(b.id) === targetSoId || b.wfRef === targetSoId) ? targetSoId : ''}
                      >
                        <option value="">-- เลือกใบสั่งขายร่างของลูกค้านี้ --</option>
                        {candidateBills.map((b: any) => (
                          <option key={b.id} value={String(b.id)}>
                            บิล #{b.id} {b.wfRef ? `· ${b.wfRef}` : ''} {b.totalAmount ? `(฿${Number(b.totalAmount).toLocaleString()})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] font-bold text-emerald-900 block mb-1">เลขที่บิลหรือเลขที่เอกสาร:</label>
                      <input
                        type="text"
                        placeholder="เช่น 117 หรือ I69-04233 หรือ WF69I-00117"
                        value={targetSoId}
                        onChange={e => setTargetSoId(e.target.value)}
                        className="w-full border border-emerald-300 rounded px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-emerald-500 font-mono"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-bold text-emerald-900 block mb-1">ยอดส่วนลดที่ต้องการหัก (บาท):</label>
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        placeholder="ยอดเงิน (บาท)"
                        value={applyDiscount}
                        onChange={setApplyDiscount}
                        className="w-full border border-emerald-300 rounded px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-emerald-500 font-mono text-right tabular-nums"
                      />
                    </div>
                  </div>
                  {applyErr && <p className="text-xs text-red-600 font-medium">{applyErr}</p>}
                  {applySuccess && <p className="text-xs text-emerald-700 font-bold">{applySuccess}</p>}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={applying}
                      data-testid="btn-confirm-apply-so"
                      onClick={handleApplyToBill}
                      className="px-4 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-xs font-bold disabled:opacity-50"
                    >
                      {applying ? 'กำลังบันทึก...' : 'ยืนยันหักลดในบิล'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {invoices?.length > 0 && (
            <p className="text-sm text-gray-600">
              <span className="font-semibold">ใบกำกับที่ตัดเคลียร์ร่วมทั้งใบ: </span>
              {invoices.map((v: any) => v.DocuNo).join(', ')}
            </p>
          )}

          <div>
            <h3 className="text-sm font-bold mb-2" style={{ color: NAVY }}>ลำดับการอนุมัติ</h3>
            <div className="space-y-2">
              {[1, 2, 3, 4].map(t => {
                const a = (approvals || []).find((x: any) => Number(x.Tier) === t);
                const isCurrent = isOpen && tier === t;
                return (
                  <div key={t}
                    className={`flex items-center justify-between gap-3 rounded-lg px-3 py-2 border text-sm
                      ${a?.Decision === 'APPROVED' ? 'bg-emerald-50 border-emerald-100'
                        : a?.Decision === 'REJECTED' ? 'bg-red-50 border-red-100'
                        : isCurrent ? 'bg-amber-50 border-amber-200' : 'bg-gray-50 border-gray-100'}`}>
                    <div>
                      <div className="font-semibold text-gray-800">ชั้นที่ {t} · {TIER_LABEL[t]}</div>
                      {a?.Reason && <div className="text-[11px] text-gray-500 mt-0.5">{a.Reason}</div>}
                    </div>
                    <div className="text-right shrink-0">
                      <div className="font-semibold">
                        {a?.Decision === 'APPROVED' ? 'อนุมัติ' : a?.Decision === 'REJECTED' ? 'ไม่อนุมัติ' : isCurrent ? 'รออนุมัติ' : '—'}
                      </div>
                      <div className="text-[11px] text-gray-500">
                        {a?.DecidedByName || ''}{a?.DecidedAt ? ` · ${formatThaiDate(a.DecidedAt)}` : ''}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="hidden print:grid grid-cols-4 gap-4 pt-10 text-center text-xs">
            {[1, 2, 3, 4].map(t => (
              <div key={t}>
                <div className="border-t border-gray-400 pt-1 mt-10">{TIER_LABEL[t]}</div>
                <div className="text-gray-500">วันที่ ......../......../........</div>
              </div>
            ))}
          </div>

          {isoStampLabel && (
            <div
              data-testid="doc-iso-stamp"
              className="mt-4 text-right text-[10px] font-mono text-gray-500"
            >
              {isoStampLabel}
            </div>
          )}

          {err && !canAct && <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-2 print:hidden">{err}</p>}
        </div>

        {canAct && (
          <div className="px-5 py-3 border-t border-gray-200 space-y-2 print:hidden">
            {/* next to the buttons: at the foot of the scrolled body the refusal was out of sight and the button
                seemed to do nothing (UAT full loop 2026-10-09, same approver on two tiers) */}
            {err && <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-2">{err}</p>}
            {tier === 4 && (
              <div className="space-y-1">
                <div className="flex gap-2">
                  <input value={docuNo} onChange={e => setDocuNo(e.target.value)}
                    placeholder="เลขที่ใบคืนรีเบท เช่น RBD69-050"
                    className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                  <button type="button"
                    onClick={async () => {
                      // ลำดับล่าสุดอ่านจาก WINSpeed ตรง ๆ จึงไม่เดินคนละทางกับใบที่คีย์ในโปรแกรมเดิม
                      try {
                        const n = await fetchNextRbNo(claim.SalesUserId);
                        setDocuNo(n.suggested);
                        setRbHint(`ใบล่าสุดของรหัส ${n.docCode} คือ ${n.lastDocuNo || '(ยังไม่มี)'}`);
                      } catch (e) { setRbHint((e as Error).message); }
                    }}
                    className="px-3 py-2 rounded-lg border border-gray-200 text-sm text-gray-700 hover:bg-gray-50 whitespace-nowrap">
                    เสนอเลขที่ถัดไป
                  </button>
                </div>
                {rbHint && <p className="text-[11px] text-amber-700">{rbHint}</p>}
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-2">
              <input value={reason} onChange={e => setReason(e.target.value)}
                data-testid="reject-reason-input"
                placeholder="เหตุผล (บังคับกรอกเมื่อตีกลับ)"
                className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              <button disabled={busy} onClick={() => act('reject')}
                data-testid="reject-claim-button"
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl border border-red-200 text-red-700 text-sm font-bold disabled:opacity-50">
                <Ban size={15} /> ตีกลับ
              </button>
              <button disabled={busy} onClick={() => act('approve')}
                data-testid="approve-claim-button"
                className="inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl text-white text-sm font-bold disabled:opacity-50"
                style={{ background: '#059669' }}>
                <Check size={15} /> อนุมัติชั้นที่ {tier}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
