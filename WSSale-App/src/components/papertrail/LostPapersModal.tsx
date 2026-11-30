import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, FileCheck2, Search, X } from 'lucide-react';
import { scanPaper } from '../../services/api';
import type { PaperCopy } from '../../types';
import { formatThaiDate } from '../../utils/date';
import { formatNumber } from '../../utils/number';
import { appAlert } from '../ui/AppAlert';

const COPY_COLOR_STYLE: Record<string, string> = {
  WHITE: 'bg-gray-100 text-gray-800 border-gray-300',
  BLUE: 'bg-blue-50 text-blue-800 border-blue-200',
  PINK: 'bg-pink-50 text-pink-800 border-pink-200',
  GREEN: 'bg-emerald-50 text-emerald-800 border-emerald-200',
};

const COPY_STATUS_META: Record<string, { label: string; style: string }> = {
  LOST: { label: 'แจ้งหาย', style: 'bg-red-100 text-red-800 border-red-200' },
  IN_TRANSIT: { label: 'กำลังส่ง', style: 'bg-amber-100 text-amber-800 border-amber-200' },
  PRINTED: { label: 'พิมพ์แล้ว', style: 'bg-gray-100 text-gray-700 border-gray-200' },
};

export function LostPapersModal({
  isOpen,
  items,
  canManage,
  onClose,
  onChanged,
}: {
  isOpen: boolean;
  items: PaperCopy[];
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [busyNonce, setBusyNonce] = useState<string | null>(null);

  const summary = useMemo(() => {
    const bills = new Set(items.map(i => (i.WfRef || i.SoId || '').trim()).filter(Boolean));
    const lost = items.filter(i => i.Status === 'LOST').length;
    const stuck = items.length - lost;
    return { total: items.length, bills: bills.size, lost, stuck };
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(i =>
      [i.WfRef, i.SoId, i.CopyLabel, i.CopyColor, i.QrNonce, i.HolderName]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(q)),
    );
  }, [items, query]);

  if (!isOpen) return null;

  async function handleAction(item: PaperCopy, action: 'FOUND' | 'FILE') {
    if (busyNonce) return;
    setBusyNonce(item.QrNonce);
    try {
      await scanPaper(item.QrNonce, action);
      await onChanged();
    } catch (e) {
      void appAlert((e as Error).message || 'อัปเดตสถานะเอกสารไม่สำเร็จ', 'error');
    } finally {
      setBusyNonce(null);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[70] bg-black/50 flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="รายการใบเอกสารค้าง / แจ้งหาย"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl w-[96vw] max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-gray-200 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-gray-900 flex items-center gap-2">
              <AlertTriangle size={18} className="text-red-600 shrink-0" />
              รายการใบเอกสารค้าง / แจ้งหาย
            </h2>
            <p className="text-xs text-gray-600 mt-0.5">
              สำเนาเอกสารกระดาษ 4 สี (QR) ที่ถูกแจ้งหาย (LOST) หรือค้างสถานะพิมพ์แล้ว/กำลังส่งเกิน 3 วัน โดยยังไม่ได้สแกนเซ็นรับหรือจัดเก็บ
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่าง"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100"
          >
            <X size={18} />
          </button>
        </div>

        <div className="px-5 py-3 bg-gray-50 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-full bg-red-100 text-red-800 font-bold border border-red-200 tabular-nums">
              ทั้งหมด {formatNumber(summary.total, 0)} ใบ
            </span>
            <span className="px-2.5 py-1 rounded-full bg-blue-50 text-[#0C447C] font-semibold border border-blue-200 tabular-nums">
              จาก {formatNumber(summary.bills, 0)} บิล
            </span>
            <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 font-semibold border border-amber-200 tabular-nums">
              ค้างเกิน 3 วัน {formatNumber(summary.stuck, 0)} ใบ
            </span>
            <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-800 font-semibold border border-rose-200 tabular-nums">
              แจ้งหาย {formatNumber(summary.lost, 0)} ใบ
            </span>
          </div>

          <div className="relative w-full sm:w-72">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="ค้นหาเลขบิล, สีสำเนา, รหัส QR, ผู้ถือ..."
              className="w-full h-8 pl-8 pr-7 rounded-lg border border-gray-300 bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#0C447C]/30"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4">
          {filtered.length === 0 ? (
            <div className="py-12 text-center text-sm text-gray-500">
              {items.length === 0 ? 'ไม่มีใบเอกสารค้างหรือแจ้งหาย' : 'ไม่พบรายการที่ตรงกับคำค้นหา'}
            </div>
          ) : (
            <div className="border border-gray-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-600 whitespace-nowrap">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-semibold">เลขบิล</th>
                    <th className="px-3 py-2.5 text-left font-semibold">สำเนา</th>
                    <th className="px-3 py-2.5 text-left font-semibold">สถานะ</th>
                    <th className="px-3 py-2.5 text-right font-semibold">ค้าง (วัน)</th>
                    <th className="px-3 py-2.5 text-left font-semibold">ผู้ถือล่าสุด</th>
                    <th className="px-3 py-2.5 text-left font-semibold">วันที่พิมพ์</th>
                    <th className="px-3 py-2.5 text-left font-semibold">รหัส QR</th>
                    {canManage && <th className="px-3 py-2.5 text-right font-semibold">จัดการ</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filtered.map(item => {
                    const colorStyle = COPY_COLOR_STYLE[item.CopyColor] || 'bg-gray-100 text-gray-700 border-gray-200';
                    const statusMeta = COPY_STATUS_META[item.Status] || {
                      label: item.Status,
                      style: 'bg-gray-100 text-gray-700 border-gray-200',
                    };
                    const isBusy = busyNonce === item.QrNonce;
                    return (
                      <tr key={item.Id} className="hover:bg-gray-50/80">
                        <td className="px-3 py-2.5 font-mono font-bold text-[#0C447C] whitespace-nowrap">
                          {item.WfRef || item.SoId}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-md border font-semibold ${colorStyle}`}>
                            {item.CopyLabel || item.CopyColor}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-md border font-semibold ${statusMeta.style}`}>
                            {statusMeta.label}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold text-red-700 tabular-nums whitespace-nowrap">
                          {formatNumber(item.DaysStuck ?? 0, 0)}
                        </td>
                        <td className="px-3 py-2.5 text-gray-700 whitespace-nowrap">
                          {item.HolderName || '—'}
                        </td>
                        <td className="px-3 py-2.5 text-gray-600 tabular-nums whitespace-nowrap">
                          {item.PrintedAt ? formatThaiDate(item.PrintedAt, true) : '—'}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-gray-600 whitespace-nowrap">
                          {item.QrNonce}
                        </td>
                        {canManage && (
                          <td className="px-3 py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {item.Status === 'LOST' && (
                                <button
                                  type="button"
                                  disabled={!!busyNonce}
                                  onClick={() => handleAction(item, 'FOUND')}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-blue-200 bg-blue-50 text-[#0C447C] font-semibold hover:bg-blue-100 disabled:opacity-50"
                                >
                                  <CheckCircle2 size={12} />
                                  {isBusy ? 'กำลังบันทึก...' : 'พบแล้ว'}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={!!busyNonce}
                                onClick={() => handleAction(item, 'FILE')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-200 bg-emerald-50 text-emerald-800 font-semibold hover:bg-emerald-100 disabled:opacity-50"
                              >
                                <FileCheck2 size={12} />
                                {isBusy ? 'กำลังบันทึก...' : 'จัดเก็บแล้ว'}
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg border border-gray-300 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-100"
          >
            ปิด
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
