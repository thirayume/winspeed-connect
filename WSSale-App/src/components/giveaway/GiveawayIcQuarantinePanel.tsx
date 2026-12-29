import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert, UserRoundPen, X } from 'lucide-react';
import {
  fetchGiveawayIcQuarantine,
  fetchGiveawayOrgRoster,
  resolveGiveawayIcQuarantine,
} from '../../services/api';
import type { GiveawayIcQuarantineItem, GiveawayIcQuarantineSummary, GiveawayOrgRoster } from '../../types';
import { useAuthStore } from '../../store/auth-store';
import { formatThaiDate } from '../../utils/date';
import { appAlert } from '../ui/AppAlert';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';

const RESOLVER_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];

type ResolveAction = 'APPLY_TO_QUOTA' | 'REASSIGN_USER' | 'ACK_SOURCE_CANCELLED';

const ACTION_META: Record<ResolveAction, { label: string; desc: string; buttonCls: string }> = {
  APPLY_TO_QUOTA: {
    label: 'ตัดเข้าโควต้าผู้ถือเดิม',
    desc: 'ยืนยันให้นำยอดพักตัดออกจากโควต้าของผู้ถือรายการเดิม (ใช้เมื่อมีการเติมงบ/อนุมัติยืมครบแล้ว)',
    buttonCls: 'bg-[#0C447C] hover:bg-[#093561] text-white',
  },
  REASSIGN_USER: {
    label: 'โอนยอดไปให้พนักงานอื่น',
    desc: 'ย้ายรายการเบิก WinSpeed นี้ไปยังพนักงานขายที่ถูกต้องตามข้อเท็จจริง',
    buttonCls: 'bg-indigo-600 hover:bg-indigo-700 text-white',
  },
  ACK_SOURCE_CANCELLED: {
    label: 'รับทราบเอกสารต้นทางยกเลิก',
    desc: 'ปิดรายการพักยอดเนื่องจากเอกสารถูกยกเลิกหรือลบออกจาก WinSpeed แล้ว',
    buttonCls: 'bg-emerald-600 hover:bg-emerald-700 text-white',
  },
};

export function GiveawayIcQuarantinePanel({
  year = 2569,
  filterUserId,
  onResolved,
}: {
  year?: number;
  filterUserId?: number | null;
  onResolved?: () => void;
}) {
  const user = useAuthStore(s => s.user);
  const role = user?.role || '';
  const canResolve = RESOLVER_ROLES.includes(role);

  const [statusFilter, setStatusFilter] = useState<'PENDING' | 'SOURCE_CANCELLED' | 'CLEARED' | 'ALL'>('PENDING');
  const [items, setItems] = useState<GiveawayIcQuarantineItem[]>([]);
  const [summary, setSummary] = useState<GiveawayIcQuarantineSummary>({
    pendingCount: 0,
    pendingQty: 0,
    sourceCancelledCount: 0,
    clearedCount: 0,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [roster, setRoster] = useState<GiveawayOrgRoster>({ regions: [], staff: [] });

  const [activeRow, setActiveRow] = useState<GiveawayIcQuarantineItem | null>(null);
  const [resolveAction, setResolveAction] = useState<ResolveAction>('APPLY_TO_QUOTA');
  const [targetUserId, setTargetUserId] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchGiveawayIcQuarantine({
        year,
        status: statusFilter === 'ALL' ? undefined : statusFilter,
      });
      const all = Array.isArray(res?.items) ? res.items : [];
      setItems(
        filterUserId != null
          ? all.filter(i => Number(i.SalesUserId) === Number(filterUserId))
          : all
      );
      if (res?.summary) setSummary(res.summary);
    } catch (e) {
      setError((e as Error).message || 'โหลดคิวพัก IC เกินโควต้าไม่สำเร็จ');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [year, statusFilter, filterUserId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!canResolve) return;
    fetchGiveawayOrgRoster()
      .then(data => setRoster(data || { regions: [], staff: [] }))
      .catch(() => setRoster({ regions: [], staff: [] }));
  }, [canResolve]);

  const staffOptions: SearchableSelectOption[] = useMemo(
    () =>
      roster.staff.map(s => ({
        value: String(s.UserId),
        label: `${s.DisplayName}${s.EmpCode ? ` (${s.EmpCode})` : ''}`,
        sublabel: [s.PositionName, s.RegionName].filter(Boolean).join(' · '),
        badge: s.PositionCode || undefined,
        keywords: `${s.DisplayName} ${s.EmpCode || ''} ${s.PositionName || ''} ${s.RegionName}`,
      })),
    [roster.staff]
  );

  const openResolve = (row: GiveawayIcQuarantineItem, action: ResolveAction) => {
    setActiveRow(row);
    setResolveAction(action);
    setTargetUserId('');
    setNote('');
    setModalError('');
  };

  const submitResolve = async () => {
    if (!activeRow) return;
    if (!note.trim()) {
      setModalError('กรุณาระบุหมายเหตุ/เหตุผลการดำเนินการ');
      return;
    }
    if (resolveAction === 'REASSIGN_USER' && !targetUserId) {
      setModalError('กรุณาเลือกพนักงานที่จะรับโอนยอด');
      return;
    }
    setSubmitting(true);
    setModalError('');
    try {
      await resolveGiveawayIcQuarantine(activeRow.Id, {
        action: resolveAction,
        ...(resolveAction === 'REASSIGN_USER' ? { targetUserId: Number(targetUserId) } : {}),
        note: note.trim(),
      });
      setActiveRow(null);
      await appAlert('บันทึกรายการจัดการคิวพัก IC เรียบร้อยแล้ว', 'success');
      await load();
      onResolved?.();
    } catch (e) {
      setModalError((e as Error).message || 'ไม่สามารถบันทึกรายการได้');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#0C447C]">
            <ShieldAlert size={15} className="text-amber-600" />
            คิวพักใบเบิก IC เกินโควต้า (ปี {year})
          </h3>
          <p className="text-[11px] text-gray-500">
            {canResolve
              ? 'ใบเบิก WinSpeed (703) ที่เกินโควต้าหรือถูกแก้ไขหลังซิงค์ จะถูกพักยอดไว้เพื่อไม่ให้โควต้าติดลบ กรุณาตรวจสอบและเลือกวิธีเคลียร์'
              : 'แสดงรายการเบิกของคุณที่ถูกพักยอดรอผู้จัดการ/บัญชีตรวจสอบ (อ่านอย่างเดียว)'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-800">
            รอตรวจ: {summary.pendingCount.toLocaleString()} รายการ ({Number(summary.pendingQty || 0).toLocaleString()} ชิ้น)
          </span>
          {summary.sourceCancelledCount > 0 && (
            <span className="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-800">
              ต้นทางยกเลิก: {summary.sourceCancelledCount.toLocaleString()}
            </span>
          )}
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-gray-600 hover:bg-gray-50"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> รีเฟรช
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {([
          ['PENDING', `รอตรวจสอบ (${summary.pendingCount})`],
          ['SOURCE_CANCELLED', `ต้นทางยกเลิก (${summary.sourceCancelledCount})`],
          ['CLEARED', `ปิดรายการแล้ว${summary.clearedCount != null ? ` (${summary.clearedCount})` : ''}`],
          ['ALL', 'ทั้งหมด'],
        ] as const).map(([val, label]) => (
          <button
            key={val}
            type="button"
            onClick={() => setStatusFilter(val)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              statusFilter === val
                ? 'border-[#0C447C] bg-[#0C447C] text-white'
                : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
          {error}
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-gray-100 bg-gray-50 text-gray-500 whitespace-nowrap">
              <th className="px-3 py-2 text-left">วันที่ / เอกสาร WS</th>
              <th className="px-3 py-2 text-left">ผู้เบิก / ภาค</th>
              <th className="px-3 py-2 text-left">สินค้า</th>
              <th className="px-3 py-2 text-right">เบิกจริง</th>
              <th className="px-3 py-2 text-right">พักยอด</th>
              <th className="px-3 py-2 text-right">คงเหลือปัจจุบัน</th>
              <th className="px-3 py-2 text-center">สถานะ</th>
              {canResolve && <th className="px-3 py-2 text-right">จัดการ</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading ? (
              <tr>
                <td colSpan={canResolve ? 8 : 7} className="py-8 text-center text-gray-400">
                  กำลังโหลด...
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={canResolve ? 8 : 7} className="py-8 text-center text-gray-400">
                  ไม่มีรายการในคิวพักสำหรับสถานะที่เลือก
                </td>
              </tr>
            ) : (
              items.map(row => {
                const isPending = row.QuarantineStatus === 'PENDING' || row.QuarantineStatus === 'SOURCE_CANCELLED';
                const isCancelled = row.QuarantineStatus === 'SOURCE_CANCELLED' || row.ReconciledStatus === 'CANCELLED_IN_WS' || row.ReconciledStatus === 'DELETED_IN_WS';
                return (
                  <tr key={row.Id} className={isCancelled ? 'bg-rose-50/30' : isPending ? 'bg-amber-50/20' : ''}>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="font-mono text-[11px] font-bold text-[#0C447C]">
                        {row.WinSpeedDocuNo || `#${row.WinSpeedDocuId || row.Id}`}
                        {row.WinSpeedListNo != null ? ` (L${row.WinSpeedListNo})` : ''}
                      </div>
                      <div className="text-[10px] text-gray-500">
                        {row.IssueDate ? formatThaiDate(row.IssueDate) : '-'}
                        {row.QuarantineIncidentId ? ` · Incident #${row.QuarantineIncidentId}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-semibold text-gray-800">{row.DisplayName || row.EmpName || row.EmpCode || '-'}</div>
                      <div className="text-[10px] text-gray-500">{row.Region || '-'}</div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-medium text-gray-800">
                        {row.GoodCode && <span className="mr-1 font-mono text-[10px] text-[#0C447C]">[{row.GoodCode}]</span>}
                        {row.GoodName || row.ItemName}
                      </div>
                      {row.Brand && <div className="text-[10px] text-gray-400">{row.Brand}</div>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                      {Number(row.Qty || 0).toLocaleString()}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-bold text-amber-700">
                      {Number(row.QuarantinedQty || 0).toLocaleString()}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-700">
                      {row.CurrentRemainingQty != null ? Number(row.CurrentRemainingQty).toLocaleString() : '-'}
                    </td>
                    <td className="px-3 py-2 text-center whitespace-nowrap">
                      {isCancelled ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                          <AlertTriangle size={10} /> ต้นทางยกเลิก
                        </span>
                      ) : row.QuarantineStatus === 'PENDING' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                          รอตรวจพักยอด
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                          <CheckCircle2 size={10} /> ปิดแล้ว
                        </span>
                      )}
                      {row.QuarantineResolutionNote && !isPending && (
                        <div className="mt-0.5 max-w-[160px] truncate text-[10px] text-gray-400" title={row.QuarantineResolutionNote}>
                          {row.QuarantineResolutionNote}
                        </div>
                      )}
                    </td>
                    {canResolve && (
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {isPending ? (
                          <div className="inline-flex flex-wrap justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => openResolve(row, 'APPLY_TO_QUOTA')}
                              className="rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[10px] font-bold text-[#0C447C] hover:bg-blue-100"
                            >
                              ตัดเข้าโควต้า
                            </button>
                            <button
                              type="button"
                              onClick={() => openResolve(row, 'REASSIGN_USER')}
                              className="inline-flex items-center gap-0.5 rounded border border-indigo-200 bg-indigo-50 px-2 py-1 text-[10px] font-bold text-indigo-700 hover:bg-indigo-100"
                            >
                              <UserRoundPen size={10} /> โอนคน
                            </button>
                            <button
                              type="button"
                              onClick={() => openResolve(row, 'ACK_SOURCE_CANCELLED')}
                              className="rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[10px] font-bold text-emerald-700 hover:bg-emerald-100"
                            >
                              ยกเลิกแล้ว
                            </button>
                          </div>
                        ) : (
                          <span className="text-[10px] text-gray-400">
                            {row.QuarantineResolvedAt ? formatThaiDate(row.QuarantineResolvedAt) : 'จัดการแล้ว'}
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {activeRow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => !submitting && setActiveRow(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="จัดการคิวพักใบเบิก IC"
            className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-[#0C447C]">{ACTION_META[resolveAction].label}</h4>
                <p className="mt-0.5 text-[11px] text-gray-500">
                  {activeRow.WinSpeedDocuNo || `#${activeRow.Id}`} · {activeRow.GoodName || activeRow.ItemName} · พักยอด{' '}
                  <strong>{Number(activeRow.QuarantinedQty || 0).toLocaleString()} ชิ้น</strong>
                </p>
              </div>
              <button type="button" onClick={() => !submitting && setActiveRow(null)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>

            <p className="rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-[11px] text-blue-900">
              {ACTION_META[resolveAction].desc}
            </p>

            {resolveAction === 'REASSIGN_USER' && (
              <div>
                <label className="mb-1 block font-semibold text-gray-700">เลือกพนักงานผู้รับยอด *</label>
                <SearchableSelect
                  options={staffOptions}
                  value={targetUserId}
                  onChange={val => {
                    setTargetUserId(val);
                    setModalError('');
                  }}
                  placeholder="-- ค้นหาชื่อพนักงานขาย --"
                  searchPlaceholder="พิมพ์ชื่อ, รหัสพนักงาน หรือภาค..."
                />
              </div>
            )}

            <div>
              <label className="mb-1 block font-semibold text-gray-700">หมายเหตุการตรวจสอบ / เหตุผล *</label>
              <textarea
                rows={3}
                maxLength={500}
                value={note}
                onChange={e => {
                  setNote(e.target.value);
                  setModalError('');
                }}
                placeholder="ระบุเหตุผลเพื่อบันทึกเป็นหลักฐานตรวจสอบ..."
                className="w-full rounded-lg border border-gray-300 p-2 text-xs focus:border-[#0C447C] focus:outline-none"
              />
            </div>

            {modalError && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
                {modalError}
              </div>
            )}

            <div className="flex justify-end gap-2 border-t border-gray-100 pt-3">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setActiveRow(null)}
                className="rounded-lg border border-gray-200 px-3.5 py-2 font-semibold text-gray-600 hover:bg-gray-50"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitResolve()}
                className={`rounded-lg px-4 py-2 font-bold disabled:opacity-40 ${ACTION_META[resolveAction].buttonCls}`}
              >
                {submitting ? 'กำลังบันทึก...' : 'ยืนยันดำเนินการ'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
