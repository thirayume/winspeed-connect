import { bookingNoteError } from '../../utils/bookingNotes';
import { useState, useEffect, useRef } from 'react';
import { X, Truck, MapPin, AlertTriangle } from 'lucide-react';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { fetchTruckPlates, fetchTruckStats, fetchTruckTypes, createTrip, updateTrip } from '../../services/api';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { unsavedMessage } from '../../utils/unsaved-changes';
import { appConfirm } from '../ui/AppAlert';
import { bangkokDate } from '../../utils/date';
import type { TruckType } from '../../types';

export type TripSetupData = {
  tripId?: number;
  tripCode?: string;
  expectedRevision?: number;
  truckPlate?: string;
  truckTypeId?: string;
  deliveryDate: string;
  pickupDueDate?: string | null;
  pSling?: boolean;
  loadInOrder?: boolean;
  remark?: string;
  customerIds?: string[];
  // bills of a window that has no trip yet: a new trip takes them in (without them the trip was created empty and
  // the plate was lost when the window reloaded — UAT 2026-10-09, quotation bill I69-04237)
  orderIds?: (number | string)[];
};

export function TripSetupModal({
  isOpen,
  onClose,
  onConfirm,
  initialData,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (data: TripSetupData) => void;
  initialData?: TripSetupData;
}) {
  const [truckPlates, setTruckPlates] = useState<string[]>([]);
  const [truckPlate, setTruckPlate] = useState(initialData?.truckPlate || '');
  const [truckTypes, setTruckTypes] = useState<TruckType[]>([]);
  const [truckTypeId, setTruckTypeId] = useState(initialData?.truckTypeId || '');
  const [isTruckOpen, setIsTruckOpen] = useState(false);

  const [deliveryDate, setDeliveryDate] = useState(initialData?.pickupDueDate ?? initialData?.deliveryDate ?? '');

  const [pSling, setPSling] = useState(initialData?.pSling || false);
  const [loadInOrder, setLoadInOrder] = useState(initialData?.loadInOrder || false);
  const [remark, setRemark] = useState(initialData?.remark || '');

  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [baseline, setBaseline] = useState<string | null>(null);
  // Keep the revision that the editor actually opened, even if its parent refreshes.
  const openedData = useRef(initialData);
  const snapshot = JSON.stringify([truckPlate, truckTypeId, deliveryDate, pSling, loadInOrder, remark]);
  const dirty = isOpen && baseline !== null && snapshot !== baseline;
  const releaseGuard = useUnsavedChanges(dirty || (isOpen && submitting));

  const wasOpen = useRef(false);
  useEffect(() => {
    const opening = isOpen && !wasOpen.current;
    wasOpen.current = isOpen;
    if (opening) {
      openedData.current = initialData;
      const plate = ['ยังไม่ระบุรถ', 'ตั๋วคุม', 'ไม่ระบุทะเบียนรถ'].includes(initialData?.truckPlate || '') ? '' : initialData?.truckPlate || '';
      const date = (initialData?.pickupDueDate ?? initialData?.deliveryDate ?? '').slice(0, 10);
      const tTypeId = initialData?.truckTypeId || '';
      setTruckPlate(plate);
      setTruckTypeId(tTypeId);
      setDeliveryDate(date);
      setPSling(initialData?.pSling || false);
      setLoadInOrder(initialData?.loadInOrder || false);
      setRemark(initialData?.remark || '');
      setError('');
      setSubmitting(false);
      setBaseline(JSON.stringify([plate, tTypeId, date, initialData?.pSling || false, initialData?.loadInOrder || false, initialData?.remark || '']));

      const custIds = (initialData?.customerIds || []).filter(Boolean);
      if (custIds.length > 0) {
        fetchTruckPlates(custIds).then(setTruckPlates).catch(console.error);
      } else {
        fetchTruckStats().then(stats => {
          setTruckPlates(stats.map(s => s.truckPlate).filter(Boolean));
        }).catch(console.error);
      }
      fetchTruckTypes().then(types => setTruckTypes((types || []).filter(t => t.IsActive !== false))).catch(() => {});
    }
  }, [isOpen, initialData]);

  const handleClose = async () => {
    if (submitting) return;
    if (dirty && !await appConfirm(unsavedMessage)) return;
    releaseGuard();
    onClose();
  };

  const handleConfirm = async () => {
    if (submitting) return;
    const noteError = bookingNoteError(remark);
    if (noteError) { setError(noteError); return; }
    setSubmitting(true);
    setError('');
    try {
      const plate = (!truckPlate.trim() || ['ยังไม่ระบุรถ', 'ตั๋วคุม', 'ไม่ระบุทะเบียนรถ'].includes(truckPlate.trim())) ? null : truckPlate.trim();
      const original = openedData.current;
      const cleanDate = deliveryDate ? deliveryDate.slice(0, 10) : '';
      const res = original?.tripId
        ? await updateTrip(original.tripId, {
            transRegistration: plate,
            truckTypeId: truckTypeId || null,
            pickupDueDate: cleanDate || null,
            pSling,
            loadInOrder,
            remark,
            expectedRevision: original.expectedRevision!
          })
        : await createTrip({
            transRegistration: plate,
            truckTypeId: truckTypeId || null,
            deliveryDate: cleanDate || undefined,
            truckCapacityTon: 30,
            pSling,
            remark,
            ...(original?.orderIds?.length ? { orderIds: original.orderIds } : {}),
          });

      setBaseline(snapshot);
      releaseGuard();
      onConfirm({
        expectedRevision: 'documentRevision' in res ? res.documentRevision : undefined,
        tripId: res.tripId,
        tripCode: res.tripCode,
        truckPlate: plate || undefined,
        truckTypeId: truckTypeId || undefined,
        deliveryDate: cleanDate,
        pickupDueDate: cleanDate || null,
        pSling,
        loadInOrder,
        remark
      });
    } catch (e: any) {
      setError(e.message || 'สร้างเที่ยวรถไม่สำเร็จ');
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div data-testid="trip-setup-dialog" role="dialog" aria-label="ข้อมูลการจัดส่ง" aria-modal="true" className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden flex flex-col max-h-full">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 bg-[#0C447C] text-white">
          <h2 className="text-xl font-bold flex items-center gap-2">
            <MapPin size={22} /> ข้อมูลการจัดส่ง (Trip)
          </h2>
          <button onClick={handleClose} disabled={submitting} aria-label="ปิดข้อมูลการจัดส่ง" className="text-white/80 hover:text-white p-1 rounded-full hover:bg-white/10">
            <X size={20} />
          </button>
        </div>

        <div inert={submitting} aria-busy={submitting} className="p-6 overflow-y-auto flex-1 space-y-5">
          {error && (
            <div className="p-3 bg-red-50 text-red-600 rounded-lg text-sm font-semibold border border-red-100">
              {error}
            </div>
          )}

          <div className="space-y-1 relative">
            <div className="flex items-center justify-between">
              <label className="text-sm font-bold text-gray-700 flex items-center gap-1.5">
                <Truck size={14} /> ทะเบียนรถ (เว้นว่างได้ — ยังไม่ระบุรถ)
              </label>
            </div>
            <input
              value={truckPlate} onChange={e => setTruckPlate(e.target.value)}
              onFocus={() => setIsTruckOpen(true)}
              onBlur={() => setTimeout(() => setIsTruckOpen(false), 200)}
              placeholder="เช่น กจ70-4088 (เว้นว่างได้สำหรับ Draft Trip)"
              className={`w-full border rounded-xl px-4 py-2.5 font-mono focus:outline-none transition-all ${truckPlate && truckPlates.length > 0 && !truckPlates.includes(truckPlate) ? 'border-amber-400 focus:ring-2 focus:ring-amber-500 bg-amber-50' : 'border-gray-300 focus:ring-2 focus:ring-[#0C447C]'}`}
            />
            {truckPlate && truckPlates.length > 0 && !truckPlates.includes(truckPlate) && (
              <p className="text-xs text-amber-600 mt-1 font-semibold">⚠ เป็นทะเบียนใหม่ ระบบจะเพิ่มให้อัตโนมัติ</p>
            )}
            {isTruckOpen && truckPlates.length > 0 && (
              <div className="absolute z-30 w-full mt-1 bg-white border border-gray-200 rounded-xl shadow-xl max-h-48 overflow-y-auto">
                {truckPlates.filter(p => p.toLowerCase().includes(truckPlate.toLowerCase())).map(p => (
                  <div key={p} className="px-4 py-2.5 text-sm hover:bg-gray-50 cursor-pointer font-mono border-b border-gray-50 last:border-0" onClick={() => { setTruckPlate(p); setIsTruckOpen(false); }}>
                    {p}
                  </div>
                ))}
              </div>
            )}
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1 flex items-center gap-1.5 mt-1">
              <AlertTriangle size={12} className="shrink-0" />
              การเปลี่ยนรถจะมีผลกับบิลทุกใบในเที่ยวรถนี้ทันที
            </p>
          </div>

          <div className="space-y-1">
            <label className="text-sm font-bold text-gray-700">ชนิดรถขนส่ง (ระบุถ้าทราบ)</label>
            <select
              value={truckTypeId}
              onChange={e => setTruckTypeId(e.target.value)}
              className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
            >
              <option value="">-- ยังไม่ระบุชนิดรถ (รอคลังยืนยัน) --</option>
              {truckTypes.map(t => (
                <option key={t.Id} value={String(t.Id)}>
                  {t.Name} (แม่ {t.MaxWeightMain || 0} ตัน{t.MaxWeightTrailer ? ` + ลูก ${t.MaxWeightTrailer} ตัน` : ''})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-sm font-bold text-gray-700">วันนัดรับสินค้าของเที่ยว (เว้นว่างได้)</label>
              {deliveryDate && (
                <button
                  type="button"
                  onClick={() => setDeliveryDate('')}
                  className="text-xs font-semibold text-gray-500 hover:text-red-600 underline"
                >
                  ล้างวันนัดรับ
                </button>
              )}
            </div>
            <ThaiDatePicker value={deliveryDate} onChange={setDeliveryDate} min={bangkokDate()} className="w-full border border-gray-300 rounded-xl px-4 py-2.5 focus:outline-none focus:ring-2 focus:ring-[#0C447C] transition-all" />
          </div>

          <div className="flex gap-6 items-center pt-2">
            <label className="flex items-center gap-2 text-sm font-semibold text-gray-700 cursor-pointer">
              <input type="checkbox" checked={pSling} onChange={e => setPSling(e.target.checked)} className="w-4 h-4 accent-[#0C447C]" />
              ใช้ Pre-Sling
            </label>
            <label className="flex items-center gap-2 text-sm font-semibold text-gray-700 cursor-pointer">
              <input type="checkbox" checked={loadInOrder} onChange={e => setLoadInOrder(e.target.checked)} className="w-4 h-4 accent-[#0C447C]" />
              ขึ้นของตามลำดับ
            </label>
          </div>

          <div className="space-y-1">
            <label className="text-sm font-bold text-gray-700">หมายเหตุทริป</label>
            <textarea maxLength={255}
              value={remark} onChange={e => setRemark(e.target.value)}
              placeholder="แสดงใน Description ทุกบิลของเที่ยว"
              rows={2}
              className="w-full border border-gray-300 rounded-xl px-4 py-2 focus:outline-none focus:ring-2 focus:ring-[#0C447C] transition-all resize-none text-sm"
            />
            <div className="text-xs text-gray-500">แสดงใน Description ทุกบิลของเที่ยว · {Array.from(remark).length}/255</div>
          </div>
        </div>

        <div className="p-4 sm:p-6 border-t border-gray-100 bg-gray-50 flex justify-end gap-3 shrink-0">
          <button onClick={handleClose} disabled={submitting} className="px-5 py-2.5 text-gray-600 font-bold hover:bg-gray-200 rounded-xl transition-colors">
            ยกเลิก
          </button>
          <button onClick={handleConfirm} disabled={submitting} className="px-6 py-2.5 bg-[#0C447C] text-white font-bold rounded-xl hover:bg-blue-800 transition-colors shadow-md disabled:opacity-50">
            {submitting ? 'กำลังบันทึก...' : initialData?.tripId ? 'บันทึกการแก้ไขเที่ยวรถ' : 'ยืนยันและเริ่มจัดออร์เดอร์'}
          </button>
        </div>
      </div>
    </div>
  );
}
