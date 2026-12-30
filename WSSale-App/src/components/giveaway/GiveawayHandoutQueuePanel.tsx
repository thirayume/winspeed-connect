import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCheck,
  Info,
  Printer,
  RefreshCw,
  Ban,
  X,
  AlertTriangle,
} from 'lucide-react';
import {
  fetchGiveawayHandoutQueue,
  issueNativeGiveaway703,
  voidNativeGiveaway703,
} from '../../services/api';
import type {
  GiveawayHandoutPendingRow,
  GiveawayHandoutQueueResponse,
  GiveawayHandoutReceiptRow,
} from '../../types';
import { useCan } from '../../utils/capabilities';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { appAlert } from '../ui/AppAlert';
import { NativeGiveaway703PrintModal } from './NativeGiveaway703PrintModal';

type QueueTab = 'PENDING' | 'ISSUED' | 'VOIDED';

export function GiveawayHandoutQueuePanel({
  year,
  soId,
  onChanged,
}: {
  year?: number;
  soId?: number | string | null;
  onChanged?: () => void;
}) {
  const can = useCan();
  const canIssueCap = can('giveaway.issue-native-703');

  const [tab, setTab] = useState<QueueTab>('PENDING');
  const [data, setData] = useState<GiveawayHandoutQueueResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Issue 703 modal
  const [issueRow, setIssueRow] = useState<GiveawayHandoutPendingRow | null>(null);
  const [issueRequestId, setIssueRequestId] = useState('');
  const [issueDocuDate, setIssueDocuDate] = useState(() => bangkokDate());
  const [issueRemark, setIssueRemark] = useState('');
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState('');

  // Void 703 modal
  const [voidRow, setVoidRow] = useState<GiveawayHandoutReceiptRow | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState('');

  // Print modal
  const [printDocuId, setPrintDocuId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchGiveawayHandoutQueue({
        tab,
        soId: soId ?? undefined,
        year,
      });
      setData(res);
    } catch (e) {
      setError((e as Error).message || 'โหลดคิวจ่ายของแถม (703) ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [tab, soId, year]);

  useEffect(() => {
    void load();
  }, [load]);

  const featureReady = Boolean(data?.featureEnabled && data?.isNativeTarget);
  const allowIssueAction = Boolean(canIssueCap && (data?.canIssueNative703 ?? true) && featureReady);

  const openIssueModal = (row: GiveawayHandoutPendingRow) => {
    setIssueRow(row);
    setIssueRequestId(crypto.randomUUID());
    setIssueDocuDate(bangkokDate());
    setIssueRemark(row.Note || (row.WfRef ? `จ่ายของแถมตามบิล ${row.WfRef}` : ''));
    setIssueError('');
  };

  const submitIssue = async () => {
    if (!issueRow) return;
    setIssueBusy(true);
    setIssueError('');
    try {
      const res = await issueNativeGiveaway703({
        requestId: issueRequestId || crypto.randomUUID(),
        sourceKind: issueRow.SourceKind,
        pairedAppWithdrawalId: issueRow.WithdrawalId,
        soId: issueRow.SoId ?? undefined,
        quotaOwnerUserId: issueRow.QuotaOwnerUserId,
        lines: [{ goodId: issueRow.GoodId, qty: Number(issueRow.Qty) }],
        remark: issueRemark.trim() || undefined,
        docuDate: issueDocuDate || bangkokDate(),
      });
      setIssueRow(null);
      await appAlert(`ออกใบเบิก 703 สำเร็จ: ${res.docuNo}`, 'success');
      await load();
      onChanged?.();
      if (res.docuId) setPrintDocuId(res.docuId);
    } catch (e) {
      setIssueError((e as Error).message || 'ไม่สามารถออกใบเบิก 703 ได้');
    } finally {
      setIssueBusy(false);
    }
  };

  const openVoidModal = (row: GiveawayHandoutReceiptRow) => {
    setVoidRow(row);
    setVoidReason('');
    setVoidError('');
  };

  const submitVoid = async () => {
    if (!voidRow) return;
    if (!voidReason.trim()) {
      setVoidError('กรุณาระบุเหตุผลการยกเลิกใบเบิก 703');
      return;
    }
    setVoidBusy(true);
    setVoidError('');
    try {
      const res = await voidNativeGiveaway703(voidRow.DocuId, { reason: voidReason.trim() });
      setVoidRow(null);
      await appAlert(`ยกเลิกใบเบิก ${res.docuNo} เรียบร้อยแล้ว`, 'success');
      await load();
      onChanged?.();
    } catch (e) {
      setVoidError((e as Error).message || 'ไม่สามารถยกเลิกใบเบิก 703 ได้');
    } finally {
      setVoidBusy(false);
    }
  };

  const pendingList = data?.pending || [];
  const issuedList = data?.issued || [];
  const voidedList = data?.voided || [];
  const summary = data?.summary || { pendingCount: 0, issuedCount: 0, voidedCount: 0 };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#0C447C]">
            <ClipboardCheck size={16} />
            คิวจ่ายของแถม & ออกใบเบิก WinSpeed (IC 703)
            {soId != null && <span className="text-xs font-mono text-gray-500">· SO #{soId}</span>}
          </h3>
          <p className="text-[11px] text-gray-500">
            จ่ายของแถมหมวด 1005 แบบ 2 ขั้นตอน: อนุมัติ/จองในระบบ → คลังกดยืนยันจ่ายและออกใบ 703 (SPyymm-NNN) ใน WinSpeed โดยตรง
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> รีเฟรช
        </button>
      </div>

      {data && (!data.featureEnabled || !data.isNativeTarget) && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900"
        >
          <Info size={15} className="mt-0.5 shrink-0 text-amber-700" />
          <div>
            <strong>โหมดออกใบเบิก 703 อัตโนมัติยังปิดใช้งานอยู่</strong>
            <div className="text-[11px] text-amber-800/90 mt-0.5">
              {!data.isNativeTarget
                ? 'ฐานข้อมูลปัจจุบันไม่ใช่เป้าหมายสำหรับเขียนเอกสาร WinSpeed โดยตรง (Native Writer target disabled)'
                : 'สวิตช์ NATIVE_GIVEAWAY_IC_703_ENABLED ยังไม่ถูกเปิดใช้งานบนสภาพแวดล้อมนี้ — สามารถดูคิวรายการได้ แต่ไม่สามารถกดออกใบ 703 จากระบบได้'}
            </div>
          </div>
        </div>
      )}

      {/* 3 Sub-tabs */}
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => setTab('PENDING')}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-semibold transition-colors ${
            tab === 'PENDING'
              ? 'border-[#0C447C] bg-[#0C447C] text-white'
              : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
          }`}
        >
          <span>รอจ่ายออก 703</span>
          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${tab === 'PENDING' ? 'bg-white/25 text-white' : 'bg-amber-100 text-amber-800'}`}>
            {summary.pendingCount}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setTab('ISSUED')}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-semibold transition-colors ${
            tab === 'ISSUED'
              ? 'border-emerald-700 bg-emerald-700 text-white'
              : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
          }`}
        >
          <span>ออกใบ 703 แล้ว</span>
          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${tab === 'ISSUED' ? 'bg-white/25 text-white' : 'bg-emerald-100 text-emerald-800'}`}>
            {summary.issuedCount}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setTab('VOIDED')}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-semibold transition-colors ${
            tab === 'VOIDED'
              ? 'border-gray-700 bg-gray-700 text-white'
              : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
          }`}
        >
          <span>ยกเลิกแล้ว</span>
          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${tab === 'VOIDED' ? 'bg-white/25 text-white' : 'bg-gray-200 text-gray-700'}`}>
            {summary.voidedCount}
          </span>
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
          {error}
        </div>
      )}

      {tab === 'PENDING' ? (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50 text-gray-500 whitespace-nowrap">
                <th className="px-3 py-2 text-left">วันที่ / อ้างอิง</th>
                <th className="px-3 py-2 text-left">เจ้าของโควต้า / ภาค</th>
                <th className="px-3 py-2 text-left">สินค้า (หมวด 1005)</th>
                <th className="px-3 py-2 text-right">จำนวน</th>
                <th className="px-3 py-2 text-right">สต็อคกลางสุทธิ</th>
                <th className="px-3 py-2 text-right">จัดการ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {loading ? (
                <tr><td colSpan={6} className="py-8 text-center text-gray-400">กำลังโหลด...</td></tr>
              ) : pendingList.length === 0 ? (
                <tr><td colSpan={6} className="py-8 text-center text-gray-400">ไม่มีรายการของแถมรอจ่ายออก 703</td></tr>
              ) : pendingList.map(row => {
                const stockShort = row.CentralNetStock != null && Number(row.CentralNetStock) < Number(row.Qty);
                return (
                  <tr key={row.WithdrawalId} className={stockShort ? 'bg-red-50/30' : ''}>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="font-mono text-[11px] font-bold text-[#0C447C]">
                        {row.WfRef || row.DocuNo || `#${row.WithdrawalId}`}
                      </div>
                      <div className="text-[10px] text-gray-500">
                        {row.IssueDate ? formatThaiDate(row.IssueDate) : '-'} · {row.SourceKind === 'SO_LINKED' ? 'ผูกบิลขาย' : 'เบิกตรง'}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-semibold text-gray-800">{row.QuotaOwnerName || row.QuotaOwnerEmpCode || '-'}</div>
                      <div className="text-[10px] text-gray-500">
                        {[row.QuotaOwnerEmpCode, row.Region].filter(Boolean).join(' · ') || '-'}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-medium text-gray-800">
                        {row.GoodCode && <span className="mr-1 font-mono text-[10px] text-[#0C447C]">[{row.GoodCode}]</span>}
                        {row.GoodName || row.ItemName}
                      </div>
                      {row.Note && <div className="text-[10px] text-gray-400 truncate max-w-[240px]" title={row.Note}>{row.Note}</div>}
                    </td>
                    <td className="px-3 py-2 text-right font-bold tabular-nums text-gray-800">
                      {Number(row.Qty || 0).toLocaleString()}
                    </td>
                    <td className={`px-3 py-2 text-right font-semibold tabular-nums ${stockShort ? 'text-red-600' : 'text-emerald-700'}`}>
                      {row.CentralNetStock != null ? Number(row.CentralNetStock).toLocaleString() : '-'}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      {canIssueCap ? (
                        <button
                          type="button"
                          disabled={!allowIssueAction}
                          onClick={() => openIssueModal(row)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#0C447C] px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-[#093561] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <CheckCircle2 size={12} /> ยืนยันจ่าย & ออกใบ 703 (SP)
                        </button>
                      ) : (
                        <span className="text-[10px] text-gray-400">รอคลังจ่ายออก</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50 text-gray-500 whitespace-nowrap">
                <th className="px-3 py-2 text-left">เลขที่ใบ 703 / วันที่</th>
                <th className="px-3 py-2 text-left">อ้างอิง / ผู้เบิก</th>
                <th className="px-3 py-2 text-left">ผู้จ่ายออกคลัง</th>
                <th className="px-3 py-2 text-left">รายการสินค้า</th>
                <th className="px-3 py-2 text-center">สถานะ</th>
                <th className="px-3 py-2 text-right">จัดการ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {loading ? (
                <tr><td colSpan={6} className="py-8 text-center text-gray-400">กำลังโหลด...</td></tr>
              ) : (tab === 'ISSUED' ? issuedList : voidedList).length === 0 ? (
                <tr><td colSpan={6} className="py-8 text-center text-gray-400">
                  {tab === 'ISSUED' ? 'ยังไม่มีรายการออกใบ 703' : 'ยังไม่มีรายการที่ยกเลิก'}
                </td></tr>
              ) : (tab === 'ISSUED' ? issuedList : voidedList).map(row => (
                <tr key={row.ReceiptId} className={row.Status === 'VOIDED' ? 'bg-gray-50/70' : ''}>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <div className="font-mono text-[11px] font-bold text-[#0C447C]">{row.DocuNo}</div>
                    <div className="text-[10px] text-gray-500">{row.DocuDate ? formatThaiDate(row.DocuDate) : '-'}</div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="font-semibold text-gray-800">{row.QuotaOwnerName || row.QuotaOwnerEmpCode || '-'}</div>
                    <div className="text-[10px] text-gray-500">
                      {row.WfRef ? `บิล ${row.WfRef}` : 'เบิกตรง'}
                      {row.QuotaOwnerEmpCode ? ` · ${row.QuotaOwnerEmpCode}` : ''}
                    </div>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <div className="text-gray-800">{row.IssuerName || row.IssuerEmpCode || '-'}</div>
                    {row.IssuerEmpCode && <div className="text-[10px] text-gray-500">{row.IssuerEmpCode}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <ul className="space-y-0.5">
                      {(row.Lines || []).map((l, idx) => (
                        <li key={`${l.ListNo}-${idx}`} className="text-[11px] text-gray-700">
                          {l.GoodCode && <span className="font-mono text-[10px] text-[#0C447C] mr-1">[{l.GoodCode}]</span>}
                          {l.GoodName} · <strong className="tabular-nums">{Number(l.Qty).toLocaleString()}</strong> {l.UnitName || 'ชิ้น'}
                        </li>
                      ))}
                    </ul>
                    {row.Status === 'VOIDED' && row.VoidReason && (
                      <div className="mt-1 text-[10px] text-red-700">เหตุผลยกเลิก: {row.VoidReason}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-center whitespace-nowrap">
                    {row.Status === 'VOIDED' ? (
                      <span className="inline-flex rounded-full bg-gray-200 px-2 py-0.5 text-[10px] font-bold text-gray-700">
                        ยกเลิกใบ 703 แล้ว
                      </span>
                    ) : (
                      <span className="inline-flex rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                        ออก 703 จากระบบ
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setPrintDocuId(row.DocuId)}
                        className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2 py-1 text-[10px] font-bold text-[#0C447C] hover:bg-blue-100"
                      >
                        <Printer size={11} /> พิมพ์ใบเบิก 703
                      </button>
                      {row.Status === 'ISSUED' && canIssueCap && (
                        <button
                          type="button"
                          disabled={!featureReady}
                          onClick={() => openVoidModal(row)}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1 text-[10px] font-bold text-red-700 hover:bg-red-100 disabled:opacity-40"
                        >
                          <Ban size={11} /> ยกเลิกใบ 703
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Issue Native 703 Modal */}
      {issueRow && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
          onClick={() => !issueBusy && setIssueRow(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="ยืนยันจ่ายของแถมและออกใบเบิก 703"
            className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-[#0C447C]">ยืนยันจ่าย & ออกใบ 703 (SP)</h4>
                <p className="mt-0.5 text-[11px] text-gray-500">
                  ระบบจะสร้างเอกสาร IC 703/6 ลง WinSpeed โดยอัตโนมัติและจับคู่หักล้างรายการนี้อย่างปลอดภัย
                </p>
              </div>
              <button type="button" onClick={() => !issueBusy && setIssueRow(null)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>

            <div className="rounded-xl border border-blue-100 bg-blue-50/70 p-3 space-y-1 text-xs">
              <div><strong>สินค้า:</strong> {issueRow.GoodCode ? `[${issueRow.GoodCode}] ` : ''}{issueRow.GoodName || issueRow.ItemName}</div>
              <div><strong>จำนวนจ่ายออก:</strong> <span className="font-bold text-[#0C447C]">{Number(issueRow.Qty).toLocaleString()}</span> ชิ้น</div>
              <div><strong>เจ้าของโควต้า:</strong> {issueRow.QuotaOwnerName || issueRow.QuotaOwnerEmpCode || '-'} ({issueRow.Region || '-'})</div>
              {issueRow.WfRef && <div><strong>อ้างอิงบิลขาย:</strong> <span className="font-mono">{issueRow.WfRef}</span></div>}
            </div>

            <div className="space-y-3">
              <div>
                <label className="mb-1 block font-semibold text-gray-700">วันที่เอกสาร (DocuDate)</label>
                <ThaiDatePicker value={issueDocuDate} onChange={setIssueDocuDate} />
              </div>
              <div>
                <label className="mb-1 block font-semibold text-gray-700">หมายเหตุบนใบเบิก (ไม่บังคับ)</label>
                <input
                  type="text"
                  maxLength={250}
                  value={issueRemark}
                  onChange={e => setIssueRemark(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs focus:border-[#0C447C] focus:outline-none"
                  placeholder="ระบุหมายเหตุ..."
                />
              </div>
            </div>

            {issueError && (
              <div role="alert" className="flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" /> <span>{issueError}</span>
              </div>
            )}

            <div className="flex justify-end gap-2 border-t border-gray-100 pt-3">
              <button
                type="button"
                disabled={issueBusy}
                onClick={() => setIssueRow(null)}
                className="rounded-lg border border-gray-200 px-3.5 py-2 font-semibold text-gray-600 hover:bg-gray-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={issueBusy}
                onClick={() => void submitIssue()}
                className="rounded-lg bg-[#0C447C] px-4 py-2 font-bold text-white hover:bg-[#093561] disabled:opacity-40"
              >
                {issueBusy ? 'กำลังออกใบ 703...' : 'ยืนยันออกใบ 703'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Void Native 703 Modal */}
      {voidRow && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
          onClick={() => !voidBusy && setVoidRow(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="ยกเลิกใบเบิก 703"
            className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-red-700">ยกเลิกใบเบิก 703 ({voidRow.DocuNo})</h4>
                <p className="mt-0.5 text-[11px] text-gray-500">
                  ระบบจะลบเอกสาร 703 ออกจาก WinSpeed ตามขั้นตอนเดียวกับ Desktop และคืนโควต้ากลับให้เจ้าของเดิม
                </p>
              </div>
              <button type="button" onClick={() => !voidBusy && setVoidRow(null)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>

            <div>
              <label className="mb-1 block font-semibold text-gray-700">เหตุผลการยกเลิก *</label>
              <textarea
                rows={3}
                maxLength={500}
                value={voidReason}
                onChange={e => {
                  setVoidReason(e.target.value);
                  setVoidError('');
                }}
                placeholder="ระบุเหตุผลที่ต้องยกเลิกใบเบิก 703 นี้..."
                className="w-full rounded-lg border border-gray-300 p-2 text-xs focus:border-red-500 focus:outline-none"
              />
            </div>

            {voidError && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
                {voidError}
              </div>
            )}

            <div className="flex justify-end gap-2 border-t border-gray-100 pt-3">
              <button
                type="button"
                disabled={voidBusy}
                onClick={() => setVoidRow(null)}
                className="rounded-lg border border-gray-200 px-3.5 py-2 font-semibold text-gray-600 hover:bg-gray-50"
              >
                ปิด
              </button>
              <button
                type="button"
                disabled={voidBusy || !voidReason.trim()}
                onClick={() => void submitVoid()}
                className="rounded-lg bg-red-600 px-4 py-2 font-bold text-white hover:bg-red-700 disabled:opacity-40"
              >
                {voidBusy ? 'กำลังยกเลิก...' : 'ยืนยันยกเลิกใบ 703'}
              </button>
            </div>
          </div>
        </div>
      )}

      <NativeGiveaway703PrintModal
        docuId={printDocuId}
        onClose={() => setPrintDocuId(null)}
      />
    </div>
  );
}
