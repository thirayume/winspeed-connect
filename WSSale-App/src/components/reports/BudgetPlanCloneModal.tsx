import { useMemo, useState } from 'react';
import { AlertTriangle, Copy, Info, X } from 'lucide-react';
import { req } from '../../services/api';
import {
  beYear,
  findBudgetPlanSlotConflict,
  suggestClonedPlanTitle,
} from '../../utils/budgetPlan';

const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'ร่าง',
  PENDING: 'รอตรวจสอบ / อนุมัติ',
  REJECTED: 'ส่งคืนแก้ไข',
  APPROVED: 'อนุมัติแล้ว',
  CLOSED: 'ยกเลิก / ปิดแผน',
};

const CHANNEL_OPTIONS = ['ทั่วไป', 'โรงงานน้ำตาล'];

export interface BudgetPlanCloneModalProps {
  sourcePlan: any;
  branches: Array<{ PositionCode: string; PositionName?: string }>;
  existingPlans: any[];
  database?: string;
  onClose: () => void;
  onCloned: (clonedPlan: any, sourcePlanId: number) => void;
}

export function BudgetPlanCloneModal({
  sourcePlan,
  branches,
  existingPlans,
  database,
  onClose,
  onCloned,
}: BudgetPlanCloneModalProps) {
  const sourcePlanId = Number(sourcePlan.planId ?? sourcePlan.PlanId);
  const sourceRawYear = Number(sourcePlan.periodYear ?? sourcePlan.PeriodYear);
  const sourceBe = beYear(sourceRawYear);
  const sourceTitle = String(sourcePlan.title ?? sourcePlan.Title ?? '');
  const sourceBranch = String(sourcePlan.branchPositionCode ?? sourcePlan.BranchPositionCode ?? '').trim();
  const sourceBranchName =
    String(sourcePlan.branchName ?? sourcePlan.BranchName ?? '').trim() ||
    branches.find(b => b.PositionCode === sourceBranch)?.PositionName ||
    sourceBranch ||
    'แผนเดิมยังไม่ระบุสายงาน';
  const sourceChannel = String(sourcePlan.channel ?? sourcePlan.Channel ?? 'ทั่วไป').trim() || 'ทั่วไป';
  const sourceStatus = String(sourcePlan.status ?? sourcePlan.Status ?? 'DRAFT');

  const initialTargetBe = Math.min(2640, Math.max(2565, sourceBe + 1));
  const [targetBeYear, setTargetBeYear] = useState<number>(initialTargetBe);
  const [title, setTitle] = useState<string>(() =>
    suggestClonedPlanTitle(sourceTitle, sourceBe, initialTargetBe)
  );
  const [titleEdited, setTitleEdited] = useState(false);
  const [branchCode, setBranchCode] = useState<string>(
    sourceBranch || branches[0]?.PositionCode || ''
  );
  const [channel, setChannel] = useState<string>(
    CHANNEL_OPTIONS.includes(sourceChannel) ? sourceChannel : 'ทั่วไป'
  );
  const [copyAmounts, setCopyAmounts] = useState(true);
  const [promoBreakdownMode, setPromoBreakdownMode] = useState<'full' | 'structure' | 'none'>('full');
  const [reason, setReason] = useState<string>(
    `คัดลอกแผนจากแผน #${sourcePlanId} (ปี พ.ศ. ${sourceBe}) ไปยังปี พ.ศ. ${initialTargetBe}`
  );
  const [reasonEdited, setReasonEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const effectivePbMode: 'full' | 'structure' | 'none' =
    !copyAmounts && promoBreakdownMode === 'full' ? 'structure' : promoBreakdownMode;

  const conflictPlan = useMemo(
    () => findBudgetPlanSlotConflict(existingPlans, targetBeYear, branchCode, channel),
    [existingPlans, targetBeYear, branchCode, channel]
  );

  const handleYearChange = (val: string) => {
    const num = parseInt(val, 10);
    if (!Number.isFinite(num)) {
      setTargetBeYear(0);
      return;
    }
    setTargetBeYear(num);
    setError('');
    if (!titleEdited) {
      setTitle(suggestClonedPlanTitle(sourceTitle, sourceBe, num));
    }
    if (!reasonEdited) {
      setReason(`คัดลอกแผนจากแผน #${sourcePlanId} (ปี พ.ศ. ${sourceBe}) ไปยังปี พ.ศ. ${num}`);
    }
  };

  const handleCopyAmountsChange = (next: boolean) => {
    setCopyAmounts(next);
    if (!next && promoBreakdownMode === 'full') {
      setPromoBreakdownMode('structure');
    }
  };

  const canSubmit =
    !busy &&
    !conflictPlan &&
    Number.isInteger(targetBeYear) &&
    targetBeYear >= 2565 &&
    targetBeYear <= 2640 &&
    Boolean(branchCode) &&
    Boolean(title.trim());

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const cloned = await req<any>(`/budget/plans/${sourcePlanId}/clone`, {
        method: 'POST',
        body: JSON.stringify({
          periodYear: targetBeYear,
          title: title.trim(),
          branchPositionCode: branchCode,
          channel,
          copyAmounts,
          promoBreakdownMode: effectivePbMode,
          includeProjects: true,
          reason: reason.trim() || `คัดลอกแผนจากแผน #${sourcePlanId} (ปี พ.ศ. ${sourceBe}) ไปยังปี พ.ศ. ${targetBeYear}`,
          expectedDatabase: database,
        }),
      });
      onCloned(cloned, sourcePlanId);
    } catch (err: any) {
      setError(err?.message || 'ไม่สามารถ Clone แผนงบประมาณได้');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Clone แผนงบประมาณประจำปี"
        className="w-full max-w-xl max-h-[88vh] flex flex-col overflow-hidden rounded-2xl bg-white shadow-2xl border border-slate-200"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 bg-slate-50 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Copy size={18} className="text-[#0C447C] shrink-0" />
            <h2 className="text-base font-bold text-[#0C447C] truncate">
              Clone แผนงบประมาณประจำปี
            </h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="ปิดหน้าต่าง"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 disabled:opacity-40"
          >
            <X size={18} />
          </button>
        </div>

        {/* Scrollable body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-sm">
          {/* Source Summary */}
          <div className="rounded-xl border border-blue-200 bg-blue-50/70 px-4 py-3 space-y-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-[#0C447C]">
                แผนต้นทาง #{sourcePlanId} · ปี พ.ศ. {sourceBe}
              </span>
              <span className="rounded-full bg-white border border-blue-200 px-2 py-0.5 font-semibold text-blue-800">
                {STATUS_LABEL[sourceStatus] || sourceStatus}
              </span>
            </div>
            <div className="font-semibold text-slate-800">{sourceTitle}</div>
            <div className="text-slate-600">
              สายงาน: {sourceBranchName} · ช่องทาง: {sourceChannel}
            </div>
          </div>

          {/* Target Year / Branch / Channel */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                ปีเป้าหมาย (พ.ศ.) *
              </label>
              <input
                type="number"
                min={2565}
                max={2640}
                value={targetBeYear || ''}
                onChange={e => handleYearChange(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-bold text-[#0C447C] focus:border-[#0C447C] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                สายงาน (Branch) *
              </label>
              <select
                value={branchCode}
                onChange={e => {
                  setBranchCode(e.target.value);
                  setError('');
                }}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white focus:border-[#0C447C] focus:outline-none"
              >
                <option value="">-- เลือกสายงาน --</option>
                {branches.map(b => (
                  <option key={b.PositionCode} value={b.PositionCode}>
                    {b.PositionName || b.PositionCode}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                ช่องทาง (Channel) *
              </label>
              <select
                value={channel}
                onChange={e => {
                  setChannel(e.target.value);
                  setError('');
                }}
                disabled={busy}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white focus:border-[#0C447C] focus:outline-none"
              >
                {CHANNEL_OPTIONS.map(ch => (
                  <option key={ch} value={ch}>
                    {ch}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Slot conflict warning */}
          {conflictPlan && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
            >
              <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-700" />
              <div>
                <strong>มีแผนงบประมาณอยู่แล้วในปี พ.ศ. {targetBeYear} / สายงาน / ช่องทางนี้</strong>
                <div className="mt-0.5">
                  แผน #{conflictPlan.planId ?? conflictPlan.PlanId} ({conflictPlan.title ?? conflictPlan.Title}) · สถานะ:{' '}
                  {conflictPlan.deletedAt || conflictPlan.DeletedAt
                    ? 'ลบร่างแล้ว'
                    : STATUS_LABEL[String(conflictPlan.status ?? conflictPlan.Status)] ||
                      (conflictPlan.status ?? conflictPlan.Status)}
                </div>
              </div>
            </div>
          )}

          {/* New Plan Title */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              ชื่อแผนใหม่ *
            </label>
            <input
              type="text"
              maxLength={200}
              value={title}
              onChange={e => {
                setTitle(e.target.value);
                setTitleEdited(true);
                setError('');
              }}
              disabled={busy}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-[#0C447C] focus:outline-none"
              placeholder="แผนงบประมาณประจำปี พ.ศ. ..."
            />
          </div>

          {/* Section 1 Copy Options */}
          <fieldset className="rounded-xl border border-slate-200 p-3.5 space-y-2">
            <legend className="px-1.5 text-xs font-bold text-slate-800">
              ส่วนที่ 1: แผนงบประมาณประจำปี (8 หมวด + เขต)
            </legend>
            <label className="flex items-start gap-2.5 text-xs cursor-pointer">
              <input
                type="radio"
                name="copyAmounts"
                checked={copyAmounts}
                onChange={() => handleCopyAmountsChange(true)}
                disabled={busy}
                className="mt-0.5"
              />
              <span>
                <strong>คัดลอกยอดงบเดิมทั้งหมด</strong>
                <span className="block text-slate-500">
                  นำยอดงบปี พ.ศ. {sourceBe} มาตั้งต้นและบันทึกไว้ใน prevYearAmount อัตโนมัติ
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-xs cursor-pointer">
              <input
                type="radio"
                name="copyAmounts"
                checked={!copyAmounts}
                onChange={() => handleCopyAmountsChange(false)}
                disabled={busy}
                className="mt-0.5"
              />
              <span>
                <strong>คัดลอกเฉพาะโครงสร้างและผู้กำกับดูแล (รีเซ็ตยอดเป็น 0)</strong>
                <span className="block text-slate-500">
                  เก็บชื่อหมวด ผู้กำกับดูแล หมายเหตุ และเก็บยอดปีเดิมไว้เทียบใน prevYearAmount
                </span>
              </span>
            </label>
          </fieldset>

          {/* Section 2 Copy Options */}
          <fieldset className="rounded-xl border border-slate-200 p-3.5 space-y-2">
            <legend className="px-1.5 text-xs font-bold text-slate-800">
              ส่วนที่ 2: ตารางแตกย่อยงบส่งเสริมการขาย (Promo Breakdown)
            </legend>
            <label className={`flex items-start gap-2.5 text-xs ${!copyAmounts ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}>
              <input
                type="radio"
                name="promoBreakdownMode"
                checked={effectivePbMode === 'full'}
                disabled={busy || !copyAmounts}
                onChange={() => setPromoBreakdownMode('full')}
                className="mt-0.5"
              />
              <span>
                <strong>คัดลอกครบทั้งหมด (รายการ + จำนวน + ยอดเงิน)</strong>
                {!copyAmounts && (
                  <span className="block text-amber-700">ปิดอัตโนมัติเมื่อรีเซ็ตยอดส่วนที่ 1 เป็น 0</span>
                )}
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-xs cursor-pointer">
              <input
                type="radio"
                name="promoBreakdownMode"
                checked={effectivePbMode === 'structure'}
                disabled={busy}
                onChange={() => setPromoBreakdownMode('structure')}
                className="mt-0.5"
              />
              <span>
                <strong>คัดลอกเฉพาะโครงสร้างรายการ (รีเซ็ตจำนวน/ยอดเป็น 0)</strong>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-xs cursor-pointer">
              <input
                type="radio"
                name="promoBreakdownMode"
                checked={effectivePbMode === 'none'}
                disabled={busy}
                onChange={() => setPromoBreakdownMode('none')}
                className="mt-0.5"
              />
              <span>
                <strong>ไม่คัดลอกส่วนที่ 2</strong>
              </span>
            </label>
          </fieldset>

          {/* Info Note */}
          <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
            <Info size={15} className="shrink-0 mt-0.5 text-[#0C447C]" />
            <span>
              ส่วนที่ 3 (PV ตัดคุมงบ) ไม่ถูกคัดลอก · สถานะเริ่มต้นเป็นร่าง (DRAFT) · ปรับปีหมวด 6 (
              <strong>พ.ศ. {Number.isFinite(targetBeYear) && targetBeYear > 0 ? targetBeYear + 1 : '—'}</strong>
              ) และดึงผู้ลงนาม 3 ท่านล่าสุดจากผังองค์กรให้อัตโนมัติ
            </span>
          </div>

          {/* Reason */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              เหตุผลการคัดลอก (บันทึก Audit Log)
            </label>
            <input
              type="text"
              maxLength={400}
              value={reason}
              onChange={e => {
                setReason(e.target.value);
                setReasonEdited(true);
              }}
              disabled={busy}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-[#0C447C] focus:outline-none"
            />
          </div>

          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* Footer Buttons */}
          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              ยกเลิก
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0C447C] px-4 py-2 text-xs font-bold text-white hover:bg-[#093561] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Copy size={14} /> {busy ? 'กำลัง Clone แผน...' : 'ยืนยัน Clone แผน'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
