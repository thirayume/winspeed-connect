import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Calendar, CheckCircle2, ChevronDown, ChevronUp, Truck } from 'lucide-react';
import {
  fetchMyIncidentActionItems,
  setTripPickupDate,
  type MyIncidentActionItem,
} from '../../services/api';
import { useSocketEvents } from '../../hooks/useSocket';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { bangkokDate } from '../../utils/date';
import { appAlert } from '../ui/AppAlert';

interface MissingPickupDateBannerProps {
  onUpdated?: () => void;
}

export function MissingPickupDateBanner({ onUpdated }: MissingPickupDateBannerProps) {
  const [items, setItems] = useState<MyIncidentActionItem[]>([]);
  const [draftDates, setDraftDates] = useState<Record<number, string>>({});
  const [savingTripId, setSavingTripId] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [successNotice, setSuccessNotice] = useState<string>('');

  const refresh = useCallback(async () => {
    try {
      const res = await fetchMyIncidentActionItems();
      setItems(Array.isArray(res?.items) ? res.items : []);
    } catch {
      // silent fail so sales workspace is never blocked
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useSocketEvents(
    ['incident_updated', 'trip_updated'],
    refresh,
    { minJitterMs: 800, maxJitterMs: 2000 },
  );

  const handleSave = async (item: MyIncidentActionItem) => {
    const selectedDate = (draftDates[item.tripId] || '').slice(0, 10);
    if (!selectedDate) {
      await appAlert(`กรุณาเลือกวันนัดรับสินค้าสำหรับเที่ยว ${item.tripCode || `#${item.tripId}`}`, 'warning');
      return;
    }
    setSavingTripId(item.tripId);
    setSuccessNotice('');
    try {
      const res = await setTripPickupDate(item.tripId, selectedDate);
      const resolvedNote = res.resolvedIncidentCount > 0 ? ` (ปิด ${res.resolvedIncidentCount} รายการ)` : '';
      setSuccessNotice(`กำหนดวันนัดรับเรียบร้อย — ปิดแจ้งเตือนทันก่อนเข้าชั่งแล้ว${resolvedNote}`);
      setDraftDates(prev => {
        const next = { ...prev };
        delete next[item.tripId];
        return next;
      });
      await refresh();
      onUpdated?.();
    } catch (e) {
      await appAlert((e as Error).message || 'บันทึกวันนัดรับสินค้าไม่สำเร็จ', 'error');
    } finally {
      setSavingTripId(null);
    }
  };

  if (items.length === 0 && !successNotice) return null;

  const summarizeList = (list: string[], max: number) => {
    const clean = list.map(v => String(v || '').trim()).filter(Boolean);
    if (clean.length === 0) return '-';
    if (clean.length <= max) return clean.join(', ');
    return `${clean.slice(0, max).join(', ')} +${clean.length - max}`;
  };

  return (
    <div className="px-4 pt-3 shrink-0 space-y-2" data-testid="missing-pickup-date-banner">
      {successNotice && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-800 shadow-xs">
          <span className="flex items-center gap-2">
            <CheckCircle2 size={15} className="shrink-0 text-emerald-600" />
            {successNotice}
          </span>
          <button
            type="button"
            onClick={() => setSuccessNotice('')}
            className="text-emerald-700 hover:text-emerald-900 font-bold px-1"
            aria-label="ปิดข้อความแจ้งเตือน"
          >
            ✕
          </button>
        </div>
      )}

      {items.length > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50/90 shadow-xs overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-amber-100/70 border-b border-amber-200">
            <div className="flex items-center gap-2 text-amber-950">
              <AlertTriangle size={16} className="text-amber-600 shrink-0" />
              <span className="text-xs sm:text-sm font-black">
                ต้องกำหนดวันนัดรับสินค้าก่อนเข้าชั่ง ({items.length} เที่ยว)
              </span>
              <span className="hidden sm:inline text-[11px] font-medium text-amber-800">
                · แก้ไขทันก่อนรถเข้าชั่งจะปิดแจ้งเตือนอัตโนมัติ
              </span>
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(v => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white/80 hover:bg-white px-2.5 py-1 text-[11px] font-bold text-amber-900"
            >
              {collapsed ? (
                <>
                  <span>แสดงรายการ</span>
                  <ChevronDown size={13} />
                </>
              ) : (
                <>
                  <span>ซ่อนชั่วคราว</span>
                  <ChevronUp size={13} />
                </>
              )}
            </button>
          </div>

          {!collapsed && (
            <div className="divide-y divide-amber-200/70 max-h-60 overflow-y-auto">
              {items.map(item => (
                <div
                  key={item.tripId}
                  className="px-4 py-2.5 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 hover:bg-amber-100/40 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-0.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-black text-[#0C447C]">{item.tripCode || `#${item.tripId}`}</span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-white border border-amber-200 px-1.5 py-0.5 text-[11px] font-bold text-gray-700">
                        <Truck size={11} className="text-gray-500" />
                        {item.truckPlate || 'ไม่ระบุทะเบียน'}
                      </span>
                      <span className="text-[11px] font-semibold text-amber-900">{item.soCount} บิล</span>
                    </div>
                    <div className="text-[11px] text-gray-700 flex flex-wrap gap-x-3 gap-y-0.5">
                      <span className="truncate" title={(item.docuNos || []).join(', ')}>
                        เอกสาร: <strong className="font-mono">{summarizeList(item.docuNos || [], 3)}</strong>
                      </span>
                      <span className="truncate" title={(item.custNames || []).join(', ')}>
                        ลูกค้า: <strong>{summarizeList(item.custNames || [], 2)}</strong>
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <div className="w-40">
                      <ThaiDatePicker
                        value={draftDates[item.tripId] || ''}
                        onChange={val => setDraftDates(prev => ({ ...prev, [item.tripId]: val }))}
                        min={bangkokDate()}
                        placeholder="เลือกวันนัดรับ"
                        disabled={savingTripId === item.tripId}
                        ariaLabel={`วันนัดรับสินค้าเที่ยว ${item.tripCode}`}
                        className="h-8 w-full rounded-lg border border-amber-300 bg-white px-2.5 text-xs font-bold text-gray-800 focus:outline-none focus:ring-2 focus:ring-amber-500"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={savingTripId === item.tripId || !draftDates[item.tripId]}
                      onClick={() => { void handleSave(item); }}
                      className="h-8 px-3 rounded-lg bg-[#0C447C] hover:bg-[#093561] text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
                    >
                      <Calendar size={13} />
                      {savingTripId === item.tripId ? 'กำลังบันทึก...' : 'กำหนดวันนัดรับ'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
