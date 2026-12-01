import { useEffect, useState, useCallback, useMemo } from 'react';
import { ShieldCheck, RefreshCw, Plus, Trash2, Power, Info, CheckCircle2, Archive } from 'lucide-react';
import { fetchPolicies, createPolicy, updatePolicy, deletePolicy, type ApprovalPolicy } from '../../services/api';
import { appAlert, appConfirm } from '../ui/AppAlert';
import { formatThaiDate } from '../../utils/date';
import { formatMoney } from '../../utils/number';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';

const ACTIVE_CASES = ['CREDIT_OVERRIDE', 'MULTI_CUST_TRIP'];
const ROLES = ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'ACCOUNTING', 'APPROVER', 'MANAGER', 'C_LEVEL', 'ADMIN'];
const CASE_LABEL: Record<string, string> = {
  CREDIT_OVERRIDE: 'ข้ามเครดิต (Credit Hold)',
  MULTI_CUST_TRIP: 'เปิดทริปหลายลูกค้า (Multi-Customer Trip)',
  UNLOCK: 'ปลดล็อกบิล',
  REBATE_CLAIM: 'เคลมรีเบท',
  REBATE_OVER_LIMIT: 'ลดราคาเกินเกณฑ์ (Rebate Pool)',
  PRICE_CHANGE: 'เปลี่ยนราคา / Price Book',
  GIVEAWAY_OVERRUN: 'ของแถมเกินงบ',
};

const LEGACY_REDIRECT_INFO: Record<string, string> = {
  UNLOCK: 'ควบคุมด้วยสิทธิ์ so.unlock และสายงานองค์กรใน Role Management',
  REBATE_CLAIM: 'ควบคุมด้วยระบบ Rebate Pool FIFO และสิทธิ์ใน Role Management',
  REBATE_OVER_LIMIT: 'ควบคุมด้วยค่าลดราคา (200/300 บาท/ตัน) ใน App Settings › ขาย · ราคา · เครดิต',
  PRICE_CHANGE: 'ควบคุมด้วยตำแหน่งผู้จัดทำ/ผู้อนุมัติใน App Settings › ขาย · ราคา · เครดิต',
  GIVEAWAY_OVERRUN: 'ควบคุมด้วยนโยบายของแถมใน App Settings › ขาย · ราคา · เครดิต และสิทธิ์งบของแถม',
};

const fmt = (n: number | null) => n == null ? '—' : `฿${formatMoney(n)}`;

export function ApprovalPolicyPage({ embedded = false }: { embedded?: boolean }) {
  const [rows, setRows] = useState<ApprovalPolicy[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ caseType: 'CREDIT_OVERRIDE', minAmount: '', maxAmount: '', requiredRole: 'MANAGER', note: '' });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await fetchPolicies()); } catch (e) { console.error(e); }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const { enforcedRows, legacyRows } = useMemo(() => {
    const enforced: ApprovalPolicy[] = [];
    const legacy: ApprovalPolicy[] = [];
    for (const r of rows) {
      if (ACTIVE_CASES.includes(r.CaseType)) enforced.push(r);
      else legacy.push(r);
    }
    return { enforcedRows: enforced, legacyRows: legacy };
  }, [rows]);

  async function add() {
    setSaving(true);
    try {
      await createPolicy({
        caseType: form.caseType, requiredRole: form.requiredRole,
        minAmount: form.minAmount ? Number(form.minAmount) : null,
        maxAmount: form.maxAmount ? Number(form.maxAmount) : null,
        note: form.note || undefined,
      });
      setForm({ ...form, minAmount: '', maxAmount: '', note: '' });
      await load();
    } catch (e: unknown) { await appAlert((e as Error).message, 'error'); }
    finally { setSaving(false); }
  }
  async function toggle(p: ApprovalPolicy) { try { await updatePolicy(p.Id, { isActive: !p.IsActive }); await load(); } catch (e: unknown) { await appAlert((e as Error).message, 'error'); } }
  async function remove(p: ApprovalPolicy) { if (!await appConfirm('ปิดใช้งานนโยบายนี้?')) return; try { await deletePolicy(p.Id); await load(); } catch (e: unknown) { await appAlert((e as Error).message, 'error'); } }

  return (
    <div className={embedded ? 'space-y-4' : 'h-full flex flex-col'} style={embedded ? undefined : { background: '#F1EFE8' }}>
      {!embedded && (
        <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}><ShieldCheck className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> นโยบายการอนุมัติ</h1>
            <p className="text-xs sm:text-sm text-gray-500 mt-1 truncate">กำหนดอำนาจอนุมัติตาม case + วงเงิน · FR-028</p>
          </div>
          <button onClick={load} className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50">
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
        </div>
      )}

      <div className={embedded ? 'space-y-4' : 'flex-1 overflow-y-auto p-0 sm:p-6 space-y-2 sm:space-y-6'}>
        <div className="rounded-2xl border border-blue-200 bg-blue-50/70 p-4 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs sm:text-sm text-blue-950">
            <Info size={18} className="text-[#0C447C] shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-[#0C447C]">ศูนย์ตั้งค่าอำนาจอนุมัติตาม Case (FR-028)</div>
              <div className="text-blue-900/90 mt-0.5">
                ตารางนี้มีผลบังคับใช้จริงกับ <b>ข้ามเครดิต (CREDIT_OVERRIDE)</b> และ <b>เปิดทริปหลายลูกค้า (MULTI_CUST_TRIP)</b> ส่วนการตั้งค่านโยบายราคา รีเบท ปลดล็อก และของแถม ย้ายไปคุมในแท็บ App Settings และ Role Management แล้ว
              </div>
            </div>
          </div>
          <button onClick={load} title="รีเฟรช" className="h-9 w-9 flex items-center justify-center rounded-xl border border-blue-200 bg-white hover:bg-blue-50 shrink-0">
            <RefreshCw size={15} className={loading ? 'animate-spin text-gray-400' : 'text-[#0C447C]'} />
          </button>
        </div>

        {/* Add form for active cases */}
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-4">
          <div className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-1.5"><Plus size={15} /> เพิ่มเกณฑ์การอนุมัติที่บังคับใช้จริง</div>
          <div className="grid grid-cols-2 md:grid-cols-6 gap-2 items-end">
            <label className="text-xs text-gray-500 col-span-2 md:col-span-1">Case<select value={form.caseType} onChange={e => setForm({ ...form, caseType: e.target.value })} className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm bg-white">{ACTIVE_CASES.map(c => <option key={c} value={c}>{CASE_LABEL[c]}</option>)}</select></label>
            <label className="text-xs text-gray-500">วงเงินต่ำสุด<ThaiNumberInput decimals={2} min={0} value={form.minAmount} onChange={val => setForm({ ...form, minAmount: val })} placeholder="ว่าง=ไม่จำกัด" className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm text-right tabular-nums" /></label>
            <label className="text-xs text-gray-500">วงเงินสูงสุด<ThaiNumberInput decimals={2} min={0} value={form.maxAmount} onChange={val => setForm({ ...form, maxAmount: val })} placeholder="ว่าง=ไม่จำกัด" className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm text-right tabular-nums" /></label>
            <label className="text-xs text-gray-500">ผู้อนุมัติ<select value={form.requiredRole} onChange={e => setForm({ ...form, requiredRole: e.target.value })} className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm bg-white">{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select></label>
            <label className="text-xs text-gray-500">หมายเหตุ<input value={form.note} onChange={e => setForm({ ...form, note: e.target.value })} className="mt-1 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
            <button onClick={add} disabled={saving} className="px-3 py-2 rounded-lg text-sm font-semibold bg-[#0C447C] text-white hover:opacity-90 disabled:opacity-40 cursor-pointer">เพิ่ม</button>
          </div>
        </div>

        {/* Active enforced policies */}
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 bg-emerald-50/60 flex items-center justify-between">
            <span className="text-xs sm:text-sm font-bold text-emerald-900 flex items-center gap-1.5">
              <CheckCircle2 size={15} className="text-emerald-600" /> นโยบายที่บังคับใช้จริงในระบบ ({enforcedRows.length})
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-full">
              <thead className="whitespace-nowrap"><tr className="bg-gray-50 text-gray-500 text-xs uppercase">
                <th className="text-left px-4 py-3 whitespace-nowrap">Case</th><th className="text-right px-4 py-3 whitespace-nowrap">วงเงิน</th>
                <th className="text-left px-4 py-3 whitespace-nowrap">ผู้อนุมัติ</th><th className="text-left px-4 py-3 whitespace-nowrap">มีผล</th>
                <th className="text-left px-4 py-3 whitespace-nowrap">หมายเหตุ</th><th className="text-center px-4 py-3 whitespace-nowrap">สถานะ</th><th className="text-right px-4 py-3 whitespace-nowrap"></th>
              </tr></thead>
              <tbody className="divide-y divide-gray-50">
                {!loading && enforcedRows.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-400 whitespace-nowrap">ยังไม่มีนโยบายที่บังคับใช้</td></tr>}
                {enforcedRows.map(p => (
                  <tr key={p.Id} className={p.IsActive ? '' : 'opacity-50'}>
                    <td className="px-4 py-3 font-semibold text-gray-800 whitespace-nowrap">{CASE_LABEL[p.CaseType] || p.CaseType}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-gray-600 whitespace-nowrap">{fmt(p.MinAmount)} – {fmt(p.MaxAmount)}</td>
                    <td className="px-4 py-3 whitespace-nowrap"><span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-100 text-blue-700">{p.RequiredRole}</span></td>
                    <td className="px-4 py-3 text-xs text-gray-500 whitespace-nowrap">{p.EffectiveFrom ? formatThaiDate(p.EffectiveFrom) : '-'}{p.EffectiveTo ? ` – ${formatThaiDate(p.EffectiveTo)}` : ''}</td>
                    <td className="px-4 py-3 text-gray-500 text-xs whitespace-nowrap">{p.Note}</td>
                    <td className="px-4 py-3 text-center whitespace-nowrap">{p.IsActive ? <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-green-100 text-green-700">บังคับใช้จริง</span> : <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-gray-100 text-gray-500">ปิด</span>}</td>
                    <td className="px-4 py-3 whitespace-nowrap"><div className="flex justify-end gap-1">
                      <button onClick={() => toggle(p)} title="เปิด/ปิด" className="p-1.5 rounded-md hover:bg-gray-100 text-gray-500"><Power size={15} /></button>
                      <button onClick={() => remove(p)} title="ปิดใช้งาน" className="p-1.5 rounded-md hover:bg-red-50 text-red-500"><Trash2 size={15} /></button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Legacy / superseded rows for transparency */}
        {legacyRows.length > 0 && (
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 bg-slate-50 flex items-center justify-between">
              <span className="text-xs sm:text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                <Archive size={15} className="text-slate-500" /> รายการเดิมที่ย้ายไปตั้งค่าใน App Settings / Role Management แล้ว ({legacyRows.length})
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm min-w-full">
                <thead className="whitespace-nowrap"><tr className="bg-gray-50 text-gray-500 text-xs uppercase">
                  <th className="text-left px-4 py-2.5">Case เดิม</th>
                  <th className="text-right px-4 py-2.5">วงเงินเดิม</th>
                  <th className="text-left px-4 py-2.5">ผู้อนุมัติเดิม</th>
                  <th className="text-left px-4 py-2.5">สถานะปัจจุบัน</th>
                </tr></thead>
                <tbody className="divide-y divide-gray-100">
                  {legacyRows.map(p => (
                    <tr key={p.Id} className="text-gray-500">
                      <td className="px-4 py-2.5 font-medium text-gray-700 whitespace-nowrap">{CASE_LABEL[p.CaseType] || p.CaseType}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{fmt(p.MinAmount)} – {fmt(p.MaxAmount)}</td>
                      <td className="px-4 py-2.5 whitespace-nowrap"><span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-100 text-slate-600">{p.RequiredRole}</span></td>
                      <td className="px-4 py-2.5 text-xs text-slate-500">{LEGACY_REDIRECT_INFO[p.CaseType] || p.Note || 'ย้ายไปคุมด้วยระบบสิทธิ์ปัจจุบันแล้ว'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
