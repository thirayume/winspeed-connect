import { useEffect, useState } from 'react';
import { X, Lock, Unlock, Truck, Package, FileText, CalendarClock, CheckCircle2, Clock3, ShieldCheck, Calendar, Ticket, PauseOctagon, Bell } from 'lucide-react';
import { cn } from '../ui/Base';
import { displayStatus } from '../../constants/soStatus';
import { SOStatusBadge } from './SOStatusBadge';
import { DocStageChip } from './DocStageChip';
import { useErpStore } from '../../store/erp-store';
import { approveGiveawayLine, confirmSO, cancelSO, shipSO, moveToPicking, fetchEditRequests, type EditRequestRow } from '../../services/api';
import { appAlert, appPrompt } from '../ui/AppAlert';
import { EditRequestModal } from './EditRequestModal';
import { SOCancelDeleteModal } from '../common/SOCancelDeleteModal';
import { useAuthStore } from '../../store/auth-store';
import { useCan } from '../../utils/capabilities';
import { isDirectEditable103 } from '../../utils/doc103';
import { canViewRebateAmounts, isManagerOrAbove } from '../../utils/permissions';
import { formatThaiDate, formatThaiShortDateTime } from '../../utils/date';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
import {DocumentDate} from '../common/DocumentDate';
import { RecordTracePopover, SaleOwnerBadge } from '../common/RecordTracePopover';
import { formatTraceActorLabel, hasMeaningfulUpdate, isCreatedOnBehalf } from '../../utils/recordTrace';
import { formatGiveawayQty, isFertilizerGiveaway } from '../../utils/giveaway';
import type { SalesOrder } from '../../types';
import { isControlTicketPlate } from '../../utils/plate';
import { NativeAiApprovalButton } from './NativeAiApprovalButton';
import { NativeDeliveryButton } from './NativeDeliveryButton';

function formatDateTime(value?: string | null) {
  if (!value) return '-';
  return formatThaiDate(value, true);
}

export function SODetailsPanel({
  so,
  onClose,
  onUpdate,
  onEdit,
  isInline = false,
}: {
  so: SalesOrder | null;
  onClose?: () => void;
  onUpdate: () => void;
  onEdit?: () => void;
  isInline?: boolean;
}) {
  const unlockRequests = useErpStore(s => s.unlockRequests);
  const currentUser = useAuthStore(s => s.user);
  const can = useCan();
  const canSeeRebate = canViewRebateAmounts(currentUser);
  const canApproveGiveaway = isManagerOrAbove(currentUser);
  const [busy, setBusy] = useState(false);
  const [requestModalConfig, setRequestModalConfig] = useState<{ isOpen: boolean; type: 'EDIT' | 'CANCEL' }>({ isOpen: false, type: 'EDIT' });
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [billEditRequests, setBillEditRequests] = useState<EditRequestRow[]>([]);

  useEffect(() => {
    if (!so?.id || !/^\d+$/.test(String(so.id))) {
      setBillEditRequests([]);
      return;
    }
    let cancelled = false;
    fetchEditRequests({ soid: String(so.id) })
      .then(res => { if (!cancelled) setBillEditRequests(res.data || []); })
      .catch(() => { if (!cancelled) setBillEditRequests([]); });
    return () => { cancelled = true; };
  }, [so?.id, so?.status, so?.deliveryNo]);

  if (!so) {
    if (isInline) {
      return (
        <div className="flex flex-col items-center justify-center h-full opacity-20 text-center">
          <Package size={64} className="mb-4" />
          <p className="font-semibold">เลือกบิลจากรายการ</p>
        </div>
      );
    }
    return null;
  }

  const pendingReq = unlockRequests.find(r => r.SoId === so.id);
  const activePendingEditReq = billEditRequests.find(r => r.status === 'PENDING') || null;
  const approved104EditReq = !activePendingEditReq && (so.deliveryNo || Number(so.docuType) === 104)
    ? billEditRequests.find(r => r.status === 'APPROVED') || null
    : null;
  const isInvoiced107 = ['INVOICED', 'INVOICED_PARTLY'].includes(String(so.docStage?.code || ''));
  const winspeedInvoices = so.winspeedInvoices || [];
  const firstInvoice = winspeedInvoices[0];
  const isWinspeedPosted = !!so.isWinspeedPosted || winspeedInvoices.length > 0;
  const totalAmt   = (so.lines || []).filter(l => !l.isGiveaway && !(l as any).isCouponDrawn && !(l as any).couponReservationId && l.pricePerTon > 0).reduce((s, l) => s + l.qtyTon * l.pricePerTon, 0);
  const totalTon   = (so.lines || []).filter(l => !l.isGiveaway).reduce((s, l) => s + l.qtyTon, 0);
  const totalRebate = canSeeRebate
    ? (so.lines || []).filter(l => !l.isGiveaway && (l.rebateAmount || 0) > 0).reduce((s, l) => s + (l.rebateAmount || 0), 0)
    : 0;

  async function doAction(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); onUpdate(); }
    catch (e: unknown) { await appAlert((e as Error).message || 'เกิดข้อผิดพลาด', 'error'); }
    finally { setBusy(false); }
  }

  async function approveLine(lineNum: number) {
    if (!so) return; // narrowing from the early return above does not reach this closure
    const note = await appPrompt('หมายเหตุการอนุมัติของแถม (ไม่บังคับ):') || undefined;
    await doAction(() => approveGiveawayLine(so.id!, lineNum, note));
  }

  const content = (
    <div className={cn('flex flex-col h-full bg-white', !isInline && 'w-full max-w-md shadow-2xl border-l border-gray-200')}>
      {/* Header */}
      <div className="flex items-center justify-between border-b border-gray-100 px-6 py-4">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-bold" style={{ color: '#0C447C' }}>
              <span className="text-sm px-1.5 py-0.5 rounded bg-blue-100 text-[#0C447C] mr-2">{so.soPrefix}</span>
              {so.importedDocuNo || so.wfRef || `#${so.id}`}
            </h2>
            <SOStatusBadge status={displayStatus(so)} isUnlockRequested={!!pendingReq || !!activePendingEditReq} />
            {so.deliveryNo && (
              <span className="inline-flex items-center rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-mono font-bold text-emerald-800">
                104: {so.deliveryNo}
              </span>
            )}
            {so.aiNo && (
              <span className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-mono font-bold text-[#0C447C]">
                {so.aiNo}
              </span>
            )}
            {isWinspeedPosted && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                <ShieldCheck size={11} /> WINSpeed Posted
              </span>
            )}
          </div>
          <p className="text-xs text-gray-400 mt-0.5">{so.custName}</p><DocumentDate date={so.docuDate} draftDate={so.createdAt} isDraft={so.docuType === 0}/>
          <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
            <SaleOwnerBadge
              salesName={so.salesName}
              variant="pill"
              createdOnBehalf={isCreatedOnBehalf(
                so.salesUserId,
                so.createdByUserId ?? so.enteredByUserId ?? so.createdBy,
                so.salesName,
                so.createdByName,
              )}
            />
            <RecordTracePopover
              mode="bill"
              align="left"
              salesUserId={so.salesUserId ?? null}
              salesName={so.salesName ?? null}
              customerPrimarySalesName={so.customerPrimarySalesName ?? null}
              empIdSource={so.empIdSource ?? null}
              createdByUserId={so.createdByUserId ?? so.enteredByUserId ?? so.createdBy ?? null}
              createdByName={so.createdByName ?? null}
              createdByActorName={so.createdByActorName ?? null}
              createdAt={so.createdAt ?? null}
              updatedByUserId={so.updatedByUserId ?? so.updatedBy ?? null}
              updatedByName={so.updatedByName ?? null}
              updatedByActorName={so.updatedByActorName ?? null}
              updatedAt={so.updatedAt ?? null}
            />
          </div>
          {/* which WinSpeed document this bill has reached, with the tonnes on its tickets */}
          <DocStageChip stage={so.docStage} showQuantities className="mt-1.5" />
        </div>
        {!isInline && (
          <button onClick={onClose} className="rounded-full p-2 text-gray-400 hover:bg-gray-100">
            <X size={18} />
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 sm:space-y-5">
        {/* Info cards */}
        <div className="grid grid-cols-2 gap-3 text-sm">
          {(() => {
            const creatorId = so.createdByUserId ?? so.enteredByUserId ?? so.createdBy ?? null;
            const updaterId = so.updatedByUserId ?? so.updatedBy ?? null;
            const createdLabel = formatTraceActorLabel(so.createdByName, so.createdByActorName);
            const createdTime = so.createdAt ? formatThaiShortDateTime(so.createdAt) : '';
            const showUpdated = hasMeaningfulUpdate({
              createdAt: so.createdAt,
              updatedAt: so.updatedAt,
              createdByUserId: creatorId,
              updatedByUserId: updaterId,
              createdByName: so.createdByName,
              updatedByName: so.updatedByName,
            });
            const updatedLabel = showUpdated ? formatTraceActorLabel(so.updatedByName, so.updatedByActorName) : '';
            const updatedTime = showUpdated && so.updatedAt ? formatThaiShortDateTime(so.updatedAt) : '';
            const onBehalf = isCreatedOnBehalf(so.salesUserId, creatorId, so.salesName, so.createdByName);
            if (!so.salesName && !createdLabel && !showUpdated) return null;
            return (
              <div className="col-span-2 rounded-xl bg-gray-50 border border-gray-100 p-3 text-xs space-y-1">
                {so.salesName && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-gray-400">ผู้ขาย:</span>
                    <span className="font-semibold text-gray-800">{so.salesName}</span>
                    {onBehalf && (
                      <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] font-bold text-amber-800">
                        สร้างแทน
                      </span>
                    )}
                  </div>
                )}
                {(createdLabel || (createdTime && createdTime !== '-')) && (
                  <div className="flex items-center gap-1.5 flex-wrap text-gray-600">
                    <span className="text-gray-400">สร้างโดย:</span>
                    {createdLabel && <span className="font-medium text-gray-700">{createdLabel}</span>}
                    {createdLabel && createdTime && createdTime !== '-' && <span className="text-gray-300">·</span>}
                    {createdTime && createdTime !== '-' && <span className="font-mono text-[11px] text-gray-500">{createdTime}</span>}
                  </div>
                )}
                {showUpdated && (
                  <div className="flex items-center gap-1.5 flex-wrap text-gray-600">
                    <span className="text-gray-400">แก้ไขล่าสุด:</span>
                    <span className="font-medium text-gray-700">{updatedLabel}</span>
                    {updatedTime && updatedTime !== '-' && (
                      <>
                        <span className="text-gray-300">·</span>
                        <span className="font-mono text-[11px] text-gray-500">{updatedTime}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
          {(so.truckPlate || so.truckTypeName) && (
            <div className="col-span-2 flex items-center justify-between gap-2 p-3 rounded-xl bg-gray-50 border border-gray-100 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <Truck size={15} className="text-gray-400 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-gray-400">ทะเบียนรถ</p>
                  <p className="font-mono font-bold text-gray-700">{so.truckPlate || '—'}</p>
                </div>
              </div>
              {so.truckTypeName && (
                <div className="flex items-center gap-1.5 flex-wrap justify-end">
                  <span className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-[#0C447C]">
                    ประเภทรถ: {so.truckTypeName}
                  </span>
                  {(so.truckTypeVerifiedByWarehouse || so.warehouseAckAt) && (
                    <span className="inline-flex items-center gap-0.5 rounded-md border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                      ✓ คลังยืนยันแล้ว
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          {so.controlTicketNo && (
            <div className="flex items-center gap-2 p-3 rounded-xl bg-gray-50 border border-gray-100">
              <FileText size={15} className="text-gray-400 shrink-0" />
              <div>
                <p className="text-xs text-gray-400">ตั๋วคุม</p>
                <p className="font-mono text-xs font-bold text-gray-700">{so.controlTicketNo}</p>
              </div>
            </div>
          )}
          {so.pickupDueDate && (
            <div className="col-span-2 flex items-center justify-between p-3 rounded-xl bg-blue-50/70 border border-blue-100">
              <div className="flex items-center gap-2">
                <Calendar size={15} className="text-[#0C447C] shrink-0" />
                <div>
                  <p className="text-xs text-gray-500">กำหนดรับสินค้า (Pickup Due)</p>
                  <p className="font-bold text-xs text-gray-800">
                    {formatThaiDate(so.pickupDueDate)}
                    <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-100 text-[#0C447C]">
                      {so.pickupDueType === 'EXPLICIT' ? 'กำหนดเอง' : 'ค่าเริ่มต้น 7 วัน'}
                    </span>
                  </p>
                </div>
              </div>
              {so.pickupEvaluation && (
                <div className="text-right">
                  {so.pickupEvaluation.in?.status && so.pickupEvaluation.in.status !== 'UNKNOWN' && (
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      so.pickupEvaluation.in.status === 'ON_TIME' ? 'bg-emerald-100 text-emerald-700' :
                      so.pickupEvaluation.in.status === 'EARLY' ? 'bg-amber-100 text-amber-800' :
                      'bg-red-100 text-red-700'
                    }`}>
                      ชั่งเข้า: {so.pickupEvaluation.in.status === 'ON_TIME' ? 'ตรงเวลา' :
                               so.pickupEvaluation.in.status === 'EARLY' ? `ก่อนกำหนด ${Math.abs(so.pickupEvaluation.in.deltaDays!)} วัน` :
                               `ล่าช้า ${so.pickupEvaluation.in.deltaDays} วัน`}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          {so.requestedAt && (
            <div className="col-span-2 flex items-center gap-2 p-3 rounded-xl bg-blue-50 border border-blue-100">
              <CalendarClock size={15} className="text-blue-500 shrink-0" />
              <div>
                <p className="text-xs text-blue-500">วันที่แจ้ง/เวลานัด</p>
                <p className="font-bold text-blue-900">{formatThaiDate(so.requestedAt, true)}</p>
              </div>
            </div>
          )}
          {(so.isOwnTruck || so.noTruckRequired || so.pSling) && (
            <div className="col-span-2 flex flex-wrap gap-1.5">
              {so.isOwnTruck && <span className="inline-flex items-center gap-1 text-[10px] font-bold text-gray-700 bg-gray-100 rounded-full px-2 py-1"><CheckCircle2 size={11} /> ขึ้นรถตัวเอง</span>}
              {so.noTruckRequired && <span className="inline-flex items-center gap-1 text-[10px] font-bold text-gray-700 bg-gray-100 rounded-full px-2 py-1"><CheckCircle2 size={11} /> ไม่ต้องระบุรถ</span>}
              {so.pSling && <span className="inline-flex items-center gap-1 text-[10px] font-bold text-gray-700 bg-gray-100 rounded-full px-2 py-1"><CheckCircle2 size={11} /> P-Sling</span>}
            </div>
          )}
          <div className="flex items-center gap-2 p-3 rounded-xl bg-gray-50 border border-gray-100">
            <Package size={15} className="text-gray-400 shrink-0" />
            <div>
              <p className="text-xs text-gray-400">น้ำหนัก</p>
              <p className="font-bold text-gray-700 tabular-nums">{formatQty(totalTon, 3)} ตัน</p>
            </div>
          </div>
        </div>

        {/* Lock / Edit-Request banners */}
        {(pendingReq || activePendingEditReq) && (
          <div className={`flex items-start gap-3 rounded-xl border p-3 text-xs ${
            activePendingEditReq?.holdTruck ? 'border-red-300 bg-red-50' : 'border-amber-200 bg-amber-50'
          }`}>
            {activePendingEditReq?.holdTruck ? (
              <PauseOctagon className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
            ) : activePendingEditReq ? (
              <Bell className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
            ) : (
              <Unlock className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
            )}
            <div>
              <p className={`font-bold ${activePendingEditReq?.holdTruck || pendingReq ? 'text-red-700' : 'text-amber-900'}`}>
                {activePendingEditReq
                  ? activePendingEditReq.holdTruck
                    ? `รออนุมัติปลดล็อก (HOLD การโหลดสินค้า) #${activePendingEditReq.id}`
                    : `รออนุมัติปลดล็อก (แจ้งเตือนคลังแล้ว ไม่ Hold รถ) #${activePendingEditReq.id}`
                  : 'รอการอนุมัติปลดล็อก'}
              </p>
              {activePendingEditReq ? (
                <p className="mt-0.5 text-gray-700">
                  {activePendingEditReq.requestType === 'CANCEL' ? 'ขอยกเลิก' : 'ขอแก้ไข'} · เหตุผล:{' '}
                  {activePendingEditReq.reasonText || activePendingEditReq.reasonCode}
                  {activePendingEditReq.reasonDetail ? ` — ${activePendingEditReq.reasonDetail}` : ''}
                </p>
              ) : (
                <p className="text-red-500 mt-0.5">รอผู้มีสิทธิ์อนุมัติปลดล็อกก่อนจึงแก้ไขได้</p>
              )}
            </div>
          </div>
        )}
        {approved104EditReq && (
          <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs">
            <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-emerald-800">
                อนุมัติคำขอ{approved104EditReq.requestType === 'CANCEL' ? 'ยกเลิก' : 'แก้ไข'}แล้ว (#{approved104EditReq.id})
              </p>
              <p className="text-emerald-700 mt-0.5">
                เอกสาร 104 ({so.deliveryNo || so.importedDocuNo}) ออกใน WinSpeed แล้ว กรุณาดำเนินการแก้ไข/ยกเลิกใน WinSpeed
              </p>
            </div>
          </div>
        )}
        {!pendingReq && !activePendingEditReq && !isDirectEditable103(so) && so.status !== 'DRAFT' && so.status !== 'IMPORTED' && so.status !== 'CANCELLED' && (
          <div className="flex items-start gap-3 rounded-xl border border-gray-100 bg-gray-50 p-3 text-xs">
            <Lock className="h-4 w-4 text-gray-400 shrink-0 mt-0.5" />
            <p className="text-gray-500">
              {so.deliveryNo
                ? `ออก 104 (${so.deliveryNo}) แล้ว — คลังกำลังดำเนินการ (หากต้องการแก้ไข/ยกเลิกต้องส่งคำขออนุมัติปลดล็อกพร้อมเหตุผล)`
                : 'บิล locked — คลังกำลังดำเนินการ'}
            </p>
          </div>
        )}
        {isWinspeedPosted && (
          <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs">
            <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-emerald-700">ออกใบส่งของ (107) ใน WinSpeed แล้ว บิลนี้ถูกล็อก</p>
              <p className="text-emerald-600 mt-0.5">
                {firstInvoice?.docuNo || firstInvoice?.soInvID || 'พบ invoice ใน WINSpeed'}
                {firstInvoice?.docuDate ? ` · ${formatDateTime(firstInvoice.docuDate)}` : ''}
                {firstInvoice?.postID ? ` · PostID ${firstInvoice.postID}` : ''}
              </p>
              <p className="text-emerald-700/80 mt-1">หลังพบ invoice แล้ว app จะไม่อนุญาตให้แก้ไข/ปลดล็อก/ยกเลิก SO เพื่อให้ข้อมูลตรงกับบัญชีและ GL</p>
            </div>
          </div>
        )}

        {so.statusTimeline && so.statusTimeline.length > 0 && (
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wide text-gray-400 mb-2 flex items-center gap-1.5">
              <Clock3 size={13} /> เวลาสถานะ
            </h3>
            <div className="rounded-xl border border-gray-100 overflow-hidden bg-white">
              {so.statusTimeline.map((item, idx) => {
                const reached = !!item.at;
                const isCurrent = item.status === so.status;
                return (
                  <div key={`${item.status}-${idx}`} className={`flex items-start gap-3 px-3 py-2.5 border-b border-gray-50 last:border-b-0 ${isCurrent ? 'bg-blue-50/60' : ''}`}>
                    <div className={`mt-0.5 h-2.5 w-2.5 rounded-full shrink-0 ${reached ? 'bg-[#0C447C]' : 'bg-gray-200'}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-xs font-bold ${reached ? 'text-gray-800' : 'text-gray-400'}`}>{item.label}</span>
                        <span className={`text-[10px] font-mono whitespace-nowrap ${reached ? 'text-gray-600' : 'text-gray-300'}`}>{formatDateTime(item.at)}</span>
                      </div>
                      {item.source === 'weigh_ticket' && (
                        <div className="text-[9px] text-emerald-600 font-bold mt-0.5">เวลาออกจากข้อมูลชั่ง</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Line items table */}
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-gray-400 mb-2">รายการสินค้า</h3>
          <div className="rounded-xl border border-gray-100 overflow-hidden">
            <table className="w-full text-sm min-w-full">
              <thead className="bg-gray-50 border-b border-gray-100 whitespace-nowrap">
                <tr>
                  <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-500 whitespace-nowrap">สินค้า</th>
                  <th className="px-3 py-2.5 text-right text-xs font-semibold text-gray-500 whitespace-nowrap">ตัน</th>
                  <th className="px-3 py-2.5 text-right text-xs font-semibold text-gray-500 whitespace-nowrap">ยอด</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {(() => {
                  const whConfirmed = Boolean(
                    so.truckTypeVerifiedByWarehouse ||
                    so.warehouseAckAt ||
                    ['WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(String(so.loadPlanStatus || '')) ||
                    so.isLoaded ||
                    ['PICKING', 'LOADED', 'SHIPPED'].includes(String(so.status || '')),
                  );
                  const showSplitDetails = Boolean(
                    (so.isTrailerTruck && whConfirmed) ||
                    so.splitSpecified ||
                    (so.lines || []).some(line => Number(line.childQty || 0) > 0),
                  );
                  return (so.lines || []).map((l, i) => {
                  const lineNum = (l as any).lineNum || l.lineNo || i + 1;
                  const giveawayStatus = l.giveawayApprovalStatus || (l.isGiveaway ? 'PENDING' : null);
                  const giveawayApproved = giveawayStatus === 'APPROVED';
                  return (
                    <tr key={i} className={l.isGiveaway ? 'bg-green-50/50' : ''}>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="font-medium text-gray-800 text-xs">{l.goodCode}</div>
                        <div className="text-[10px] text-gray-400 truncate max-w-[140px]">{l.goodName}</div>
                        {showSplitDetails && (!l.isGiveaway || isFertilizerGiveaway(l)) && (
                          <div className="mt-1">
                            <span className="inline-flex items-center rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-800 tabular-nums">
                              ตัวแม่ {formatQty(l.masterQty ?? l.qtyTon ?? 0, 2)} / ตัวลูก {formatQty(l.childQty ?? 0, 2)} ตัน
                            </span>
                          </div>
                        )}
                        {l.isGiveaway && (() => {
                          const isFertGw = isFertilizerGiveaway(l);
                          return (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            {isFertGw ? (
                              <span className="rounded-full border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[9px] font-bold text-blue-700">
                                แถมปุ๋ย · ออกบิล 103→107 (฿0)
                              </span>
                            ) : (
                              <span className="text-[9px] text-green-600 font-bold">ของแถม</span>
                            )}
                            <span className={`rounded border px-1.5 py-0.5 text-[9px] font-bold ${
                              giveawayApproved
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-amber-200 bg-amber-50 text-amber-700'
                            }`}>
                              {giveawayApproved ? 'อนุมัติแล้ว' : 'รออนุมัติ'}
                            </span>
                            {canApproveGiveaway && !giveawayApproved && (
                              <button
                                type="button"
                                onClick={() => approveLine(lineNum)}
                                disabled={busy}
                                className="rounded border border-emerald-200 bg-white px-1.5 py-0.5 text-[9px] font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                              >
                                อนุมัติ
                              </button>
                            )}
                            {isFertGw && !giveawayApproved && (
                              <div className="w-full text-[9px] font-semibold text-amber-700 whitespace-normal">
                                รออนุมัติผู้จัดการ/ผู้บริหารก่อนยืนยันและออก 103→107
                              </div>
                            )}
                          </div>
                          );
                        })()}
                        {l.isGiveaway && giveawayApproved && (l.giveawayApprovedByName || l.giveawayApprovedAt) && (
                          <div className="mt-0.5 text-[9px] text-gray-400">
                            {l.giveawayApprovedByName || 'Manager'} {l.giveawayApprovedAt ? formatDateTime(l.giveawayApprovedAt) : ''}
                          </div>
                        )}
                        {canSeeRebate && (l.rebatePerTon || 0) > 0 && (
                          <div className="text-[9px] text-orange-500 tabular-nums">รีเบท ฿{formatMoney(l.rebatePerTon || 0)}/ตัน</div>
                        )}
                        {((l as any).isCouponDrawn || (l as any).couponReservationId) && (
                          <div className="mt-1 text-[10px] text-blue-700 bg-blue-50/80 border border-blue-200/60 rounded px-1.5 py-0.5 space-y-0.5 whitespace-normal">
                            <div className="font-semibold flex items-center justify-between gap-1 flex-wrap">
                              <span className="flex items-center gap-1">
                                <Ticket size={10} className="text-blue-600 shrink-0" />
                                ตัดตั๋วคูปอง: <span className="font-mono">{(l as any).refCouponDocuNo || '-'}</span>
                              </span>
                              <span className="rounded bg-blue-100 text-blue-800 px-1.5 py-0.2 text-[9px] font-bold">
                                ✓ ไม่ต้องอนุมัติราคา (เบิกตั๋วปุ๋ย)
                              </span>
                            </div>
                            {(l as any).beneficiaryCustName && (
                              <div className="text-[9px] text-blue-900 truncate">
                                สมาชิกผู้รับ: <span className="font-medium">{(l as any).beneficiaryCustName}</span> ({(l as any).beneficiaryCustCode || (l as any).beneficiaryCustId})
                              </div>
                            )}
                            {(l as any).ownerCustName && (
                              <div className="text-[9px] text-blue-800 truncate">
                                เจ้าของตั๋ว: <span className="font-medium">{(l as any).ownerCustName}</span> ({(l as any).ownerCustCode || (l as any).ownerCustId})
                              </div>
                            )}
                            {((l as any).couponExpireDate || (l as any).refCouponExpireDate) && (() => {
                              const expStr = (l as any).couponExpireDate || (l as any).refCouponExpireDate;
                              const daysLeft = Math.ceil((new Date(expStr).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
                              return (
                                <div className="text-[9px] text-gray-600 flex items-center gap-1.5 pt-0.5 border-t border-blue-100">
                                  <span>หมดอายุ: {formatThaiDate(expStr)}</span>
                                  <span className={`px-1 py-0.2 rounded font-bold ${daysLeft <= 0 ? 'bg-red-100 text-red-700' : daysLeft <= 30 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'}`}>
                                    {daysLeft <= 0 ? 'หมดอายุแล้ว' : `เหลือ ${daysLeft} วัน`}
                                  </span>
                                </div>
                              );
                            })()}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right text-xs text-gray-600 tabular-nums whitespace-nowrap">{l.isGiveaway ? formatGiveawayQty(l) : formatQty(l.qtyTon, 3)}</td>
                      <td className="px-3 py-2.5 text-right text-xs font-medium text-gray-800 tabular-nums whitespace-nowrap">
                        {l.isGiveaway ? '–' : ((l as any).isCouponDrawn || (l as any).couponReservationId || l.pricePerTon === 0) ? (
                          <div>
                            <span className="text-gray-500 font-bold">฿0.00</span>
                            <div className="text-[9px] text-blue-600 font-semibold">เบิกตั๋วปุ๋ย</div>
                          </div>
                        ) : `฿${formatMoney(l.qtyTon * l.pricePerTon)}`}
                      </td>
                    </tr>
                  );
                  });
                })()}
              </tbody>
            </table>
          </div>
        </div>

        {/* Totals */}
        <div className="space-y-1.5 pt-3 border-t border-gray-100">
          <div className="flex justify-between text-sm text-gray-500">
            <span>ยอดรวมสินค้า</span>
            <span className="font-bold text-gray-800 tabular-nums">฿{formatMoney(totalAmt)}</span>
          </div>
          {so.importedDocuNo && (
            <div className="flex justify-between text-xs text-emerald-600">
              <span>WINSpeed DocuNo</span>
              <span className="font-mono font-bold">{so.importedDocuNo}</span>
            </div>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="border-t border-gray-100 p-4 space-y-2.5">
        {(so.status === 'PENDING_APPROVAL' || (so.status === 'CONFIRMED' && (so.awaitingAi || so.docStage?.code === 'BOOKING_WAITING_APPROVAL'))) && so.id && <NativeAiApprovalButton key={so.id} soid={so.id} onApproved={onUpdate} />}
        {so.status === 'CONFIRMED' && !so.awaitingAi && so.docStage?.code !== 'BOOKING_WAITING_APPROVAL' && so.id && <NativeDeliveryButton key={`104-${so.id}`} soid={so.id} onCreated={onUpdate} />}
        {so.status === 'DRAFT' && (
          <div className="flex flex-col gap-2">
            {so.tripId && Number(so.tripId) > 0 && so.truckPlate !== 'ตั๋วคุม' ? (
              <div className="py-2.5 px-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold flex items-center justify-center gap-2">
                <Truck size={14} className="text-amber-600 shrink-0" />
                บิลนี้อยู่ในเที่ยวรถ — ต้องยืนยันพร้อมกันทั้งคัน (ไม่อนุญาตให้ยืนยันรายบิล)
              </div>
            ) : (
              <div className="flex gap-2">
                {can('so.confirm') && (
                  <button
                    disabled={busy}
                    onClick={() => doAction(() => confirmSO(so.id!))}
                    className="flex-1 py-2.5 rounded-xl text-white text-sm font-bold disabled:opacity-60 transition-opacity shadow-sm"
                    style={{ background: '#0C447C' }}
                  >
                    {busy ? 'กำลังยืนยัน...' : (isControlTicketPlate(so.truckPlate) ? 'ยืนยันตั๋วคุม (บิลเดี่ยว)' : 'ยืนยันบิล')}
                  </button>
                )}
                {onEdit && can('so.edit') && (
                  <button
                    disabled={busy}
                    onClick={onEdit}
                    className="flex-1 py-2.5 rounded-xl border border-blue-200 text-blue-700 bg-blue-50 hover:bg-blue-100 text-sm font-bold disabled:opacity-60 transition-colors"
                  >
                    แก้ไขข้อมูล
                  </button>
                )}
              </div>
            )}
            {so.tripId && Number(so.tripId) > 0 && !isControlTicketPlate(so.truckPlate) && onEdit && can('so.edit') && (
              <button
                disabled={busy}
                onClick={onEdit}
                className="w-full py-2 rounded-xl border border-blue-200 text-blue-700 bg-blue-50 hover:bg-blue-100 text-xs font-bold disabled:opacity-60 transition-colors"
              >
                แก้ไขข้อมูล
              </button>
            )}
          </div>
        )}
        {so.status === 'CONFIRMED' && !pendingReq && (
          <button
            disabled={busy}
            onClick={() => doAction(() => moveToPicking(so.id!))}
            className="w-full py-2.5 rounded-xl text-white text-sm font-bold disabled:opacity-60"
            style={{ background: '#F59E0B' }}
          >
            เริ่มรับสินค้า (Picking)
          </button>
        )}
        
        {isDirectEditable103(so) && so.status !== 'DRAFT' && !pendingReq && (can('so.edit') || can('so.cancel')) && (
          <div className="flex gap-2">
            {onEdit && can('so.edit') && (
              <button
                disabled={busy}
                onClick={onEdit}
                className="flex-1 py-2 rounded-xl border border-blue-200 text-[#0C447C] bg-blue-50 hover:bg-blue-100 text-sm font-bold transition-colors disabled:opacity-50"
              >
                แก้ไขข้อมูล
              </button>
            )}
            {can('so.cancel') && (
              <button
                disabled={busy}
                onClick={() => setShowCancelModal(true)}
                className="flex-1 py-2 rounded-xl border border-red-200 text-red-600 bg-red-50 hover:bg-red-100 text-sm font-bold transition-colors disabled:opacity-50"
              >
                ยกเลิกบิล
              </button>
            )}
          </div>
        )}

        {!isDirectEditable103(so) && ['CONFIRMED', 'PICKING', 'LOADED', 'IMPORTED'].includes(so.status) && !pendingReq && !activePendingEditReq && !isWinspeedPosted && !isInvoiced107 && (
          <div className="flex gap-2">
            <button
              disabled={busy}
              onClick={() => setRequestModalConfig({ isOpen: true, type: 'EDIT' })}
              className="flex-1 py-2 rounded-xl border border-amber-300 text-amber-700 bg-amber-50 hover:bg-amber-100 text-sm font-medium transition-colors"
            >
              ขอแก้ไข (ปลดล็อก)
            </button>
            <button
              disabled={busy}
              onClick={() => setRequestModalConfig({ isOpen: true, type: 'CANCEL' })}
              className="flex-1 py-2 rounded-xl border border-red-300 text-red-600 bg-red-50 hover:bg-red-100 text-sm font-medium transition-colors"
            >
              ขอยกเลิก (ปลดล็อก)
            </button>
          </div>
        )}
        {so.status === 'PICKING' && (
          <button
            disabled={busy}
            onClick={() => doAction(() => shipSO(so.id!))}
            className="w-full py-2.5 rounded-xl text-white text-sm font-bold disabled:opacity-60"
            style={{ background: '#059669' }}
          >
            ส่งออก + สร้างไฟล์ WINSpeed
          </button>
        )}
        {so.status === 'DRAFT' && can('so.cancel') && (
          <button
            disabled={busy}
            onClick={() => setShowCancelModal(true)}
            className="w-full py-2 rounded-xl border border-red-200 text-red-600 text-sm font-medium hover:bg-red-50 disabled:opacity-50"
          >
            ยกเลิกเอกสารร่าง
          </button>
        )}
      </div>

      <SOCancelDeleteModal
        isOpen={showCancelModal}
        mode="CANCEL"
        targetTitle={so.wfRef || `SO #${so.id}`}
        onClose={() => setShowCancelModal(false)}
        onConfirm={async (reasonCode, reasonText) => {
          await doAction(() => cancelSO(so.id!, { reasonCode, reasonText }));
        }}
      />

      <EditRequestModal
        isOpen={requestModalConfig.isOpen}
        soid={so.id ?? null}
        wfRef={so.importedDocuNo || so.wfRef || `#${so.id}`}
        deliveryNo={so.deliveryNo}
        initialType={requestModalConfig.type}
        onClose={() => setRequestModalConfig({ isOpen: false, type: 'EDIT' })}
        onSubmitted={async (res) => {
          await appAlert(res.message, 'success');
          onUpdate();
        }}
      />
    </div>
  );

  if (isInline) return content;

  return (
    <div className="fixed inset-0 z-[70] bg-black/20 flex justify-end" onClick={onClose}>
      <div className="h-full w-full max-w-md" onClick={e => e.stopPropagation()}>
        {content}
      </div>
    </div>
  );
}
