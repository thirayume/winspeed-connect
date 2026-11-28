import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Bell, PauseOctagon, Save, ShieldAlert, X } from 'lucide-react';
import {
  createEditRequest,
  fetchEditReasons,
  fetchEditStage,
  type EditReason,
  type EditStageInfo,
} from '../../services/api';

interface EditRequestModalProps {
  isOpen: boolean;
  soid: string | number | null;
  extraSoids?: Array<string | number>;
  wfRef: string;
  deliveryNo?: string | null;
  initialType?: 'EDIT' | 'CANCEL';
  onClose: () => void;
  onSubmitted: (result: { holdTruck: boolean; message: string; requestType: 'EDIT' | 'CANCEL' }) => void;
}

export function EditRequestModal({
  isOpen,
  soid,
  extraSoids = [],
  wfRef,
  deliveryNo,
  initialType = 'EDIT',
  onClose,
  onSubmitted,
}: EditRequestModalProps) {
  const [requestType, setRequestType] = useState<'EDIT' | 'CANCEL'>(initialType);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stageInfo, setStageInfo] = useState<EditStageInfo | null>(null);
  const [allReasons, setAllReasons] = useState<EditReason[]>([]);
  const [selectedCode, setSelectedCode] = useState<string>('');
  const [detail, setDetail] = useState<string>('');

  useEffect(() => {
    if (!isOpen || !soid) return;
    let cancelled = false;
    setRequestType(initialType);
    setSelectedCode('');
    setDetail('');
    setError(null);
    setLoading(true);
    Promise.all([fetchEditStage(soid), fetchEditReasons()])
      .then(([st, rs]) => {
        if (cancelled) return;
        setStageInfo(st);
        setAllReasons(rs.data || []);
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message || 'โหลดข้อมูลคำขอปลดล็อกไม่สำเร็จ');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, soid, initialType]);

  const reasons = useMemo(() => {
    if (!stageInfo) return [];
    const currentStage = stageInfo.stage;
    return allReasons.filter(r => {
      const applies = String(r.appliesTo || '').split(',').map(s => s.trim()).filter(Boolean);
      if (applies.includes(currentStage)) return true;
      return requestType === 'CANCEL' && r.reasonCode === 'SO_CANCELLED';
    });
  }, [allReasons, stageInfo, requestType]);

  const selectedReason = useMemo(
    () => reasons.find(r => r.reasonCode === selectedCode) || null,
    [reasons, selectedCode]
  );

  useEffect(() => {
    if (selectedCode && !reasons.some(r => r.reasonCode === selectedCode)) {
      setSelectedCode('');
    }
  }, [reasons, selectedCode]);

  if (!isOpen || !soid) return null;

  const activeDeliveryNo = stageInfo?.issuedDeliveryNo || deliveryNo || null;
  const is104 = Boolean(activeDeliveryNo || Number(stageInfo?.docuType) === 104);
  const isHoldFor = (r: EditReason) =>
    is104 || Boolean((r.requiresHold || requestType === 'CANCEL') && stageInfo?.stage !== 'CONFIRMED');

  const willHold = selectedReason ? isHoldFor(selectedReason) : false;
  const needsDetail = selectedReason?.reasonCode === 'OTHER';
  const canSubmit = Boolean(
    stageInfo?.editable &&
      !stageInfo?.pendingRequest &&
      selectedReason &&
      (!needsDetail || detail.trim().length >= 5) &&
      !submitting
  );

  const handleSubmit = async () => {
    if (!canSubmit || !selectedReason) return;
    setSubmitting(true);
    setError(null);
    try {
      const targetSoids = [soid, ...extraSoids.filter(x => String(x) !== String(soid))];
      const results = await Promise.all(
        targetSoids.map(targetId =>
          createEditRequest({
            soid: targetId,
            reasonCode: selectedReason.reasonCode,
            reasonDetail: detail.trim() || undefined,
            requestType,
          })
        )
      );
      const primary = results[0];
      onSubmitted({
        holdTruck: results.some(r => r.holdTruck),
        message: results.length > 1
          ? `ส่งคำขอทั้ง ${results.length} บิลแล้ว — ${primary.message}`
          : primary.message,
        requestType,
      });
      onClose();
    } catch (e: unknown) {
      setError((e as Error).message || 'ส่งคำขอปลดล็อกไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div
          className={`px-5 py-3.5 border-b flex items-center justify-between text-white shrink-0 ${
            requestType === 'CANCEL' ? 'bg-red-600' : 'bg-[#0C447C]'
          }`}
        >
          <div className="min-w-0">
            <h2 className="font-bold text-base truncate">
              {requestType === 'CANCEL' ? 'ขอยกเลิก / ปลดล็อกเอกสาร' : 'ขอแก้ไข / ปลดล็อกเอกสาร'} {wfRef}
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-white/90">
              {activeDeliveryNo && (
                <span className="font-mono bg-white/20 px-1.5 py-0.5 rounded font-bold">
                  104: {activeDeliveryNo}
                </span>
              )}
              {stageInfo?.stageLabel && (
                <span className="bg-black/20 px-1.5 py-0.5 rounded">{stageInfo.stageLabel}</span>
              )}
            </div>
          </div>
          <button onClick={onClose} className="hover:bg-black/20 p-1 rounded-full shrink-0" aria-label="ปิดหน้าต่าง">
            <X size={20} />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-gray-100 p-1 text-xs font-bold">
            <button
              type="button"
              onClick={() => setRequestType('EDIT')}
              className={`py-2 rounded-lg transition-colors ${
                requestType === 'EDIT' ? 'bg-white text-[#0C447C] shadow-sm' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              ขอแก้ไขข้อมูล
            </button>
            <button
              type="button"
              onClick={() => setRequestType('CANCEL')}
              className={`py-2 rounded-lg transition-colors ${
                requestType === 'CANCEL' ? 'bg-red-600 text-white shadow-sm' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              ขอยกเลิกเอกสาร
            </button>
          </div>

          {is104 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <ShieldAlert size={14} className="shrink-0 text-amber-700" />
                เอกสารเข้าขั้นตอน 104 / คลังสินค้าแล้ว — ต้องขออนุมัติปลดล็อกตามสายการบังคับบัญชา
              </div>
              <p className="text-amber-800">
                เมื่อส่งคำขอ คลังสินค้าจะได้รับการแจ้งเตือนเหตุผลทันทีเพื่อให้ทราบว่าต้อง <strong>Hold การโหลดสินค้า</strong> หรือไม่
                และหลังผู้อนุมัติอนุมัติแล้ว การแก้ไข/ยกเลิกใบ 104 ({activeDeliveryNo || 'WinSpeed'}) จะดำเนินการใน WinSpeed เพื่อความปลอดภัยทางบัญชี
              </p>
            </div>
          )}

          {loading ? (
            <div className="py-8 text-center text-sm text-gray-400">กำลังตรวจสอบขั้นตอนเอกสาร...</div>
          ) : stageInfo && !stageInfo.editable ? (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
              เอกสารนี้อยู่ในขั้น <strong>{stageInfo.stageLabel}</strong> ปิดการขอแก้ไขแล้ว
            </div>
          ) : stageInfo?.pendingRequest ? (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 space-y-1">
              <div className="font-bold">ใบนี้มีคำขอรออนุมัติอยู่แล้ว (#{stageInfo.pendingRequest.id})</div>
              <div>
                เหตุผล: {stageInfo.pendingRequest.reasonText || stageInfo.pendingRequest.reasonCode}
                {stageInfo.pendingRequest.reasonDetail ? ` — ${stageInfo.pendingRequest.reasonDetail}` : ''}
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <label className="block text-xs font-bold text-gray-700">
                  เลือกเหตุผลประกอบคำขอ ({requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'}) <span className="text-red-500">*</span>
                </label>
                <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                  {reasons.map(r => {
                    const hold = isHoldFor(r);
                    const checked = selectedCode === r.reasonCode;
                    return (
                      <label
                        key={r.reasonCode}
                        className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border cursor-pointer transition-colors ${
                          checked
                            ? hold
                              ? 'border-red-500 bg-red-50/70'
                              : 'border-[#0C447C] bg-blue-50/70'
                            : 'border-gray-200 hover:bg-gray-50'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="radio"
                            name="edit_request_reason"
                            checked={checked}
                            onChange={() => setSelectedCode(r.reasonCode)}
                            className="w-4 h-4 shrink-0"
                          />
                          <span className="text-xs sm:text-sm font-medium text-gray-800">{r.reasonText}</span>
                        </span>
                        {hold ? (
                          <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-red-100 text-red-700 border border-red-200 px-2 py-0.5 text-[10px] font-bold">
                            <PauseOctagon size={11} /> HOLD โหลดสินค้า
                          </span>
                        ) : (
                          <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-sky-50 text-sky-700 border border-sky-200 px-2 py-0.5 text-[10px] font-semibold">
                            <Bell size={11} /> ไม่ Hold รถ
                          </span>
                        )}
                      </label>
                    );
                  })}
                  {reasons.length === 0 && (
                    <div className="text-xs text-gray-400 py-4 text-center border rounded-xl">
                      ไม่พบเหตุผลสำหรับขั้นตอนนี้
                    </div>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">
                  รายละเอียดเพิ่มเติม {needsDetail ? <span className="text-red-500">* (อย่างน้อย 5 ตัวอักษร)</span> : '(ไม่บังคับ)'}
                </label>
                <textarea
                  rows={2}
                  value={detail}
                  onChange={e => setDetail(e.target.value)}
                  placeholder="ระบุสิ่งที่ต้องการแก้ไข/ยกเลิก เช่น ทะเบียนรถใหม่ จำนวน หรือหมายเหตุแจ้งคลัง..."
                  className="w-full rounded-xl border border-gray-300 px-3 py-2 text-xs sm:text-sm focus:outline-none focus:border-[#0C447C]"
                />
              </div>

              {selectedReason && (
                <div
                  className={`rounded-xl border p-3 text-xs font-medium flex items-start gap-2 ${
                    willHold ? 'border-red-300 bg-red-50 text-red-800' : 'border-blue-200 bg-blue-50 text-blue-900'
                  }`}
                >
                  {willHold ? (
                    <PauseOctagon size={15} className="shrink-0 mt-0.5 text-red-600" />
                  ) : (
                    <Bell size={15} className="shrink-0 mt-0.5 text-blue-600" />
                  )}
                  <div>
                    {willHold
                      ? 'ระบบจะแจ้งเตือนฝ่ายคลังสินค้าทันทีให้ HOLD การโหลดสินค้าไว้ก่อนจนกว่าหัวหน้าตามสายงานจะอนุมัติ'
                      : 'ระบบจะแจ้งเตือนฝ่ายคลังสินค้าทราบเหตุผล (ไม่ต้อง Hold การโหลดรถ) และส่งให้หัวหน้าตามสายงานอนุมัติ'}
                  </div>
                </div>
              )}
            </>
          )}

          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 flex items-center gap-2">
              <AlertTriangle size={14} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t bg-gray-50 flex justify-end gap-2 shrink-0">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-4 py-2 text-xs sm:text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-xl hover:bg-gray-50"
          >
            ปิด
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={handleSubmit}
            className={`px-4 py-2 text-xs sm:text-sm font-bold text-white rounded-xl flex items-center gap-1.5 disabled:opacity-50 ${
              requestType === 'CANCEL' ? 'bg-red-600 hover:bg-red-700' : 'bg-[#0C447C] hover:bg-[#093663]'
            }`}
          >
            <Save size={15} />
            {submitting ? 'กำลังส่งคำขอ...' : 'ยืนยันส่งคำขอปลดล็อก'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
