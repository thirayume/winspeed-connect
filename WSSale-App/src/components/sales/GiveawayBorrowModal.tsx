import { X } from 'lucide-react';
import { GiveawayQuotaLoansPanel } from '../giveaway/GiveawayQuotaLoansPanel';

interface GiveawayBorrowModalProps {
  isOpen: boolean;
  onClose: () => void;
  goodId?: string | number | null;
  borrowerUserId?: number | null;
  brand: string;
  itemName: string;
  requiredQty: number;
  periodYear: number;
  onSuccess: () => void;
}

export function GiveawayBorrowModal({
  isOpen,
  onClose,
  goodId,
  borrowerUserId,
  brand,
  itemName,
  requiredQty,
  periodYear,
  onSuccess,
}: GiveawayBorrowModalProps) {
  if (!isOpen) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="ยืมโควต้าของแถมสำหรับบิล"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-gray-100 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-[#0C447C] truncate">ยืม/คืนโควต้าของแถม (ขาย & ส่งเสริมการขาย)</h2>
            <p className="text-xs text-gray-500 truncate">
              รายการในบิล: <strong className="text-[#0C447C]">{brand} · {itemName}</strong> · ต้องการเพิ่ม{' '}
              <strong className="text-amber-700">{requiredQty.toLocaleString()} ชิ้น</strong>
            </p>
          </div>
          <button
            type="button"
            aria-label="ปิดคำขอยืม"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 p-1 rounded-lg hover:bg-gray-100 shrink-0"
          >
            <X size={18} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <GiveawayQuotaLoansPanel
            initialYear={periodYear}
            initialGoodId={goodId}
            initialRequiredQty={requiredQty}
            borrowerUserId={borrowerUserId}
            hideHeader
            onChanged={onSuccess}
          />
        </div>
      </div>
    </div>
  );
}
