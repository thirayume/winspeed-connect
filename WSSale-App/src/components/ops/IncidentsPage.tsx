import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, RefreshCw, Search, X } from 'lucide-react';
import {
  ackIncident,
  fetchBookingReconcilePreview,
  fetchIncident,
  fetchIncidentTypes,
  fetchIncidents,
  reconcileBookingSnapshot,
  shipSO,
  type BookingReconcilePreview,
  type IncidentDetail,
  type IncidentRow,
  type IncidentType,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { exportToCsv } from '../../utils/exportUtils';
import { formatThaiDate } from '../../utils/date';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';

const REVIEW_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];
const MANAGER_ROLES = ['MANAGER', 'C_LEVEL', 'ADMIN'];
const SHIP_ROLES = ['WAREHOUSE', 'MANAGER', 'C_LEVEL', 'ADMIN'];
// the record did not close the bill by itself, so a person decides
const NEEDS_DECISION = ['WEIGHT_OUT_OF_TOLERANCE', 'PLATE_MISMATCH', 'SCALE_TONS_MISMATCH'];

const when = (v?: string | null) => (v ? formatThaiDate(v, true) : '-');

export function IncidentsPage() {
  const role = useAuthStore(s => s.user?.role) || '';
  const [rows, setRows] = useState<IncidentRow[]>([]);
  const [types, setTypes] = useState<IncidentType[]>([]);
  const [status, setStatus] = useState('OPEN');
  const [type, setType] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [note, setNote] = useState('');
  const [manual, setManual] = useState({ gross: '', tare: '', reason: '', photo: '' });
  const [message, setMessage] = useState('');
  const [reconcilePreview, setReconcilePreview] = useState<BookingReconcilePreview | null>(null);
  const [reconcileLoading, setReconcileLoading] = useState(false);
  const [reconcileSubmitting, setReconcileSubmitting] = useState(false);
  const [reconcileReason, setReconcileReason] = useState('');
  const [reconcileError, setReconcileError] = useState('');
  const [reconcileOverrides, setReconcileOverrides] = useState<Record<number, { mode: 'POOL' | 'CASH'; sellingPrice?: number }>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await fetchIncidents({ status: status || undefined, type: type || undefined, search: search.trim() || undefined })); }
    catch (e) { setMessage((e as Error).message); }
    setLoading(false);
  }, [status, type, search]);

  useEffect(() => { fetchIncidentTypes().then(setTypes).catch(console.error); }, []);
  useEffect(() => { load(); }, [load]);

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
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-sm flex flex-col md:flex-row md:items-center md:justify-between gap-2">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2" style={{ color: '#0C447C' }}>
            <AlertTriangle className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" /> เหตุการณ์ผิดกฎ
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1">งานที่ไม่เป็นไปตามขั้นตอน ไม่ได้หยุดงาน แต่บันทึกไว้เพื่อตรวจสอบและป้องกัน</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={exportRows} disabled={!rows.length} className="px-3 py-2 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-bold text-[#0C447C] flex items-center gap-1.5 disabled:opacity-50">
            <Download size={14} /> Export (Excel)
          </button>
          <button onClick={load} aria-label="รีเฟรช" className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 bg-white">
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
        </div>
      </div>

      <div className="px-4 py-3 sm:px-6 grid grid-cols-1 sm:grid-cols-[10rem_minmax(0,18rem)_minmax(0,1fr)] gap-2">
        <select value={status} onChange={e => setStatus(e.target.value)} aria-label="สถานะ" className="h-10 rounded-xl border border-gray-200 bg-white px-3 text-sm">
          <option value="OPEN">รอตรวจ</option>
          <option value="ACK">ตรวจแล้ว</option>
          <option value="">ทั้งหมด</option>
        </select>
        <select value={type} onChange={e => setType(e.target.value)} aria-label="เรื่อง" className="h-10 rounded-xl border border-gray-200 bg-white px-3 text-sm">
          <option value="">ทุกเรื่อง</option>
          {types.map(t => <option key={t.type} value={t.type}>{t.label}</option>)}
        </select>
        <div className="relative">
          <Search size={15} className="absolute left-3 top-3 text-gray-400" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="ค้นหาเลขเอกสาร ลูกค้า หรือรายละเอียด" className="h-10 w-full rounded-xl border border-gray-200 bg-white pl-9 pr-3 text-sm" />
        </div>
      </div>

      {message && !detail && <div className="mx-4 sm:mx-6 mb-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">{message}</div>}

      <div className="flex-1 overflow-auto px-4 sm:px-6 pb-4">
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-x-auto">
          <table className="w-full text-sm min-w-[52rem]">
            <thead className="bg-gray-50 text-gray-500 text-xs text-left whitespace-nowrap">
              <tr>
                <th className="px-3 py-2">เกิดเมื่อ</th><th className="px-3 py-2">เรื่อง</th><th className="px-3 py-2">เอกสาร</th>
                <th className="px-3 py-2">ลูกค้า</th><th className="px-3 py-2">พนักงานขาย</th><th className="px-3 py-2">รายละเอียด</th><th className="px-3 py-2">สถานะ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">{loading ? 'กำลังโหลด...' : 'ไม่มีรายการ'}</td></tr>}
              {rows.map(r => (
                <tr key={r.Id} data-testid={`incident-${r.Id}`} onClick={() => open(r.Id)} className="cursor-pointer hover:bg-blue-50/40">
                  <td className="px-3 py-2 whitespace-nowrap text-gray-600">{when(r.OccurredAt)}</td>
                  <td className="px-3 py-2 font-medium text-gray-800">{r.TypeLabel}</td>
                  <td className="px-3 py-2 text-[#0C447C] whitespace-nowrap">{r.SourceHidden ? 'ซ่อนข้อมูลต้นทาง' : (r.DocuNo || '-')}</td>
                  <td className="px-3 py-2 text-gray-700">{r.CustName || '-'}</td>
                  <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{r.SalesName || '-'}</td>
                  <td className="px-3 py-2 text-gray-600">{r.Detail || '-'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {r.Status === 'ACK'
                      ? <span className="inline-flex items-center gap-1 text-xs font-bold text-green-700"><CheckCircle2 size={13} /> ตรวจแล้ว</span>
                      : <span className="text-xs font-bold text-amber-700">รอตรวจ</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={() => setDetail(null)}>
          <div role="dialog" aria-label="รายละเอียดเหตุการณ์" className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-gray-200">
              <div>
                <div className="font-bold text-gray-900">{detail.TypeLabel}</div>
                <div className="text-sm text-gray-500 mt-0.5">{detail.DocuNo || '-'} · {when(detail.OccurredAt)}</div>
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
                      <label className="text-xs text-gray-500">น้ำหนักรถพร้อมของ (กก.)<ThaiNumberInput decimals={0} min={0} value={manual.gross} onChange={val => setManual({ ...manual, gross: val })} className="mt-1 h-10 w-full rounded-xl border border-gray-200 px-3 text-sm text-right tabular-nums" /></label>
                      <label className="text-xs text-gray-500">น้ำหนักรถเปล่า (กก.)<ThaiNumberInput decimals={0} min={0} value={manual.tare} onChange={val => setManual({ ...manual, tare: val })} className="mt-1 h-10 w-full rounded-xl border border-gray-200 px-3 text-sm text-right tabular-nums" /></label>
                      <label className="text-xs text-gray-500">เหตุผลที่บันทึกชั่งไม่ถูกต้อง<input value={manual.reason} onChange={e => setManual({ ...manual, reason: e.target.value })} className="mt-1 h-10 w-full rounded-xl border border-gray-200 px-3 text-sm" /></label>
                      <label className="text-xs text-gray-500">ลิงก์รูปหลักฐาน<input value={manual.photo} onChange={e => setManual({ ...manual, photo: e.target.value })} className="mt-1 h-10 w-full rounded-xl border border-gray-200 px-3 text-sm" /></label>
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
                  className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2 text-sm font-normal text-gray-800"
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
