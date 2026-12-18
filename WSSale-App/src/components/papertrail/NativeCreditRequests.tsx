import { useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, RefreshCw, ShieldCheck } from 'lucide-react';
import { req } from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { useCan, useFeature } from '../../utils/capabilities';
import { isManagerOrAbove } from '../../utils/permissions';
import { formatThaiDate } from '../../utils/date';
import { formatMoney } from '../../utils/number';
import { deliveryError } from '../sales/NativeDeliveryButton';
import { NativeCreditSummary } from '../sales/NativeCreditSummary';
import type { CustomerCreditStatus } from '../../types';

export type NativeCreditRequestRow = {
  soid: number;
  requestId: string;
  fingerprint?: string;
  docuNo: string;
  aiNo: string;
  amount: string;
  status?: string;
  requestedAt?: string;
  approvalTier?: 'MANAGER' | 'EXECUTIVE';
  requiredPositions?: string | null;
  canApprove?: boolean;
  blockReason?: string | null;
};

export function nativeCreditErrorMessage(e: unknown): string {
  const code = (e as { data?: { code?: string }; message?: string })?.data?.code || '';
  if (code === 'ND_TARGET_NOT_READY') {
    return 'ฐานข้อมูลนี้ยังไม่เปิดใช้ระบบออกใบสั่งขายอัตโนมัติ (104)';
  }
  if (code === 'ND_ACTOR_FORBIDDEN') {
    return 'บทบาทของคุณไม่มีสิทธิ์อนุมัติเกินวงเงิน';
  }
  return deliveryError(e);
}

export async function fetchNativeCreditRequests(
  operational: boolean,
  silent = false,
): Promise<NativeCreditRequestRow[]> {
  return req<NativeCreditRequestRow[]>(
    operational ? '/native-documents/credit-requests' : '/so/native-delivery/requests',
    { silent },
  );
}

export function NativeCreditRequestsPanel({
  rows,
  loading,
  error,
  operational,
  onReload,
  onApproved,
}: {
  rows: NativeCreditRequestRow[];
  loading: boolean;
  error?: string | null;
  operational: boolean;
  onReload: () => void | Promise<void>;
  onApproved: () => void | Promise<void>;
}) {
  const user = useAuthStore(s => s.user);
  const isMgrPlus = isManagerOrAbove(user);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [selected, setSelected] = useState<NativeCreditRequestRow | null>(null);
  const [reason, setReason] = useState('');
  const [credit, setCredit] = useState<CustomerCreditStatus | null>(null);

  async function select(row: NativeCreditRequestRow) {
    setSelected(null);
    setCredit(null);
    setReason('');
    setActionError('');
    if (!operational) {
      setSelected(row);
      return;
    }
    setBusy(true);
    try {
      const c = await req<{ credit: CustomerCreditStatus }>(`/native-documents/booking/${row.soid}`);
      setCredit(c.credit);
      setSelected(row);
    } catch (e) {
      setActionError(nativeCreditErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!selected || busy || reason.trim().length < 5) return;
    setBusy(true);
    setActionError('');
    try {
      await req(
        operational
          ? `/native-documents/104/${selected.soid}/approve`
          : `/so/${selected.soid}/native-delivery/requests/${selected.requestId}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            requestId: selected.requestId,
            fingerprint: selected.fingerprint,
            reason: reason.trim(),
          }),
        },
      );
      setSelected(null);
      setCredit(null);
      setReason('');
      await onApproved();
    } catch (e) {
      setActionError(nativeCreditErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const combinedError = actionError || error || '';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
        <span>
          อนุมัติได้รวมคำขอของตนเอง ระบบบันทึกผู้ขอและผู้อนุมัติจริงพร้อมผู้ใช้ที่ Access As คำอนุมัติมีอายุ 30 นาที และใช้ได้เมื่อข้อมูลเอกสารยังตรงกัน
        </span>
        <button
          type="button"
          onClick={() => void onReload()}
          disabled={loading || busy}
          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-50 disabled:opacity-50"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> โหลดใหม่
        </button>
      </div>

      {combinedError && (
        <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          <AlertTriangle size={14} className="shrink-0" /> {combinedError}
        </div>
      )}

      {loading && rows.length === 0 ? (
        <div className="py-10 flex justify-center">
          <RefreshCw size={22} className="animate-spin text-gray-300" />
        </div>
      ) : !loading && rows.length === 0 && !combinedError ? (
        <div className="rounded-lg border border-dashed border-gray-300 bg-white px-4 py-10 text-center text-sm text-gray-500">
          ไม่มีคำขออนุมัติเกินวงเงินใบสั่งขายที่รออนุมัติ
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map(row => {
            const isSelected = selected?.requestId === row.requestId;
            return (
              <button
                key={row.requestId}
                type="button"
                disabled={busy}
                onClick={() => void select(row)}
                className={`w-full rounded-xl border p-3 text-left transition-colors flex flex-wrap items-center justify-between gap-2 ${
                  isSelected
                    ? 'border-[#0C447C] bg-blue-50/60 ring-1 ring-[#0C447C]'
                    : 'border-gray-200 bg-white hover:bg-gray-50'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono font-bold text-[#0C447C]">{row.docuNo}</span>
                  {row.aiNo && <span className="text-xs text-gray-500">· AI: {row.aiNo}</span>}
                  {row.approvalTier === 'EXECUTIVE' ? (
                    <span className="rounded border border-orange-300 bg-orange-50 px-1.5 py-0.5 text-[10px] font-bold text-orange-800">
                      ระดับ กรรมการบริหารฝ่ายขาย{row.requiredPositions ? ` (${row.requiredPositions})` : ' (EXEC-SALE+)'}
                    </span>
                  ) : row.approvalTier === 'MANAGER' ? (
                    <span className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-bold text-blue-800">
                      ระดับ ผจก.
                    </span>
                  ) : null}
                  {row.requestedAt && (
                    <span className="text-xs text-gray-400">· {formatThaiDate(row.requestedAt, true)}</span>
                  )}
                </div>
                <span className="font-bold text-sm text-gray-900 tabular-nums">
                  {formatMoney(row.amount)} บาท
                </span>
              </button>
            );
          })}
        </div>
      )}

      {selected && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm space-y-3">
          {operational && <NativeCreditSummary credit={credit} />}
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-gray-900">ยืนยันอนุมัติเกินวงเงิน: {selected.docuNo}</span>
            {selected.approvalTier === 'EXECUTIVE' && (
              <span className="rounded border border-orange-300 bg-orange-50 px-2 py-0.5 text-[11px] font-bold text-orange-800">
                ระดับ กรรมการบริหารฝ่ายขาย{selected.requiredPositions ? ` (${selected.requiredPositions})` : ' (EXEC-SALE+)'}
              </span>
            )}
          </div>
          {(!isMgrPlus || selected.canApprove === false) && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-900">
              <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-600" />
              <span>
                {selected.blockReason ||
                  (!isMgrPlus
                    ? 'บทบาทของคุณไม่มีสิทธิ์อนุมัติเกินวงเงิน (เฉพาะ MANAGER / C_LEVEL / ADMIN)'
                    : 'รายการนี้เกินเพดานผู้จัดการ — ต้องให้ผู้บริหาร (EXEC-SALE ขึ้นไป) เป็นผู้อนุมัติ')}
              </span>
            </div>
          )}
          <label className="block text-xs font-semibold text-gray-700">
            เหตุผลอนุมัติเกินวงเงิน (อย่างน้อย 5 ตัวอักษร)
            <textarea
              value={reason}
              onChange={e => setReason(e.target.value)}
              maxLength={300}
              rows={2}
              disabled={busy || !isMgrPlus || selected.canApprove === false}
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white p-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:bg-gray-100"
            />
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || !isMgrPlus || selected.canApprove === false || reason.trim().length < 5}
              onClick={() => void approve()}
              className="rounded-lg bg-amber-800 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-900 disabled:opacity-50"
            >
              {busy ? 'กำลังบันทึก...' : 'ยืนยันอนุมัติวงเงิน'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSelected(null);
                setCredit(null);
                setReason('');
              }}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50"
            >
              ยกเลิก
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function NativeCreditRequests({
  onApproved,
  asMenuItem = false,
  onOpen,
}: {
  onApproved: () => void;
  asMenuItem?: boolean;
  onOpen?: () => void;
}) {
  const user = useAuthStore(s => s.user);
  const can = useCan();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operational = useFeature()('native-documents-v3');
  const [rows, setRows] = useState<NativeCreditRequestRow[]>([]);

  if (!isManagerOrAbove(user) || !can('credit.approve-native')) return null;

  async function load() {
    onOpen?.();
    setOpen(true);
    setBusy(true);
    setError('');
    try {
      setRows(await fetchNativeCreditRequests(operational));
    } catch (e) {
      setError(nativeCreditErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => void load()}
        className={
          asMenuItem
            ? 'w-full text-left px-3 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-50 flex items-center gap-2 rounded-lg disabled:opacity-50'
            : 'whitespace-nowrap rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900'
        }
      >
        {asMenuItem && <ShieldCheck size={14} className="shrink-0 text-amber-700" />}
        อนุมัติเกินวงเงินใบสั่งขาย
      </button>
      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Account อนุมัติเกินวงเงิน ใบสั่งขาย (104)"
          >
            <div className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-xl bg-white p-6 shadow-xl">
              <h2 className="text-lg font-bold text-[#0C447C] mb-3">Account อนุมัติเกินวงเงิน ใบสั่งขาย (104)</h2>
              <NativeCreditRequestsPanel
                rows={rows}
                loading={busy}
                error={error}
                operational={operational}
                onReload={load}
                onApproved={async () => {
                  await load();
                  onApproved();
                }}
              />
              <div className="mt-4 flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setOpen(false)}
                  className="rounded-lg border px-3 py-2 text-sm"
                >
                  ปิด
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
