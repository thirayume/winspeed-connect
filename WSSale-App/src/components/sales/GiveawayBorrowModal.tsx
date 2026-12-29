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
      className="fixed inset-0 z-50 overflow-y-auto bg-black/40 p-4"
    >
      <div className="mx-auto max-w-4xl rounded-2xl bg-white p-4 shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 pb-3">
          <div className="text-sm text-gray-700">
            รายการในบิล: <strong className="text-[#0C447C]">{brand} · {itemName}</strong> · ต้องการเพิ่ม{' '}
            <strong className="text-amber-700">{requiredQty.toLocaleString()} ชิ้น</strong>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50"
          >
            ปิดคำขอยืม
          </button>
        </div>
        <GiveawayQuotaLoansPanel
          initialYear={periodYear}
          initialGoodId={goodId}
          initialRequiredQty={requiredQty}
          borrowerUserId={borrowerUserId}
          onChanged={onSuccess}
        />
      </div>
    </div>
  );
}
