import { useState } from 'react';
import { AlertCircle, AlertTriangle, ChevronDown, ChevronUp, Clock, CreditCard, ShieldAlert } from 'lucide-react';
import type { CustomerCreditStatus } from '../../types';
import { formatMoney } from '../../utils/number';

export function CustomerCreditAlertBanner({
  creditStatus,
  loading = false,
}: {
  creditStatus: CustomerCreditStatus | null;
  loading?: boolean;
}) {
  const [showDetails, setShowDetails] = useState(false);

  if (loading && !creditStatus) {
    return (
      <div className="mt-1 rounded-md border border-gray-100 bg-gray-50 px-2 py-1 text-[10px] text-gray-500">
        กำลังตรวจเครดิต/Aging...
      </div>
    );
  }
  if (!creditStatus) return null;

  const isOverCredit = Boolean(creditStatus.isOverCreditLimit ?? creditStatus.isCreditLimitExceeded);
  const isOverAging = Boolean(creditStatus.isOverAging ?? creditStatus.isAgingExceeded);
  const isOverPolicyMax = Boolean(creditStatus.isOverPolicyMaxAging);
  const isCashOnly = Boolean(creditStatus.isCashOnly ?? creditStatus.agingLimitDays === 0);
  const maxPolicyDays = creditStatus.maxPolicyAgingDays ?? 90;
  const isCritical = Boolean(creditStatus.blocked || creditStatus.creditHold || isOverPolicyMax);
  const hasWarnings =
    isOverCredit ||
    isOverAging ||
    Boolean(creditStatus.isConfiguredAgingOverPolicyMax) ||
    (creditStatus.warnings?.length ?? 0) > 0;

  const overdueList = creditStatus.overdueInvoices || [];
  const totalOverdueCount = overdueList.length;
  const hasDetailContent = isCritical || hasWarnings;

  return (
    <div className="mt-1 space-y-1">
      {/* Compact Summary Bar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-1 text-[10px] rounded-md px-2 py-1 border ${
          isCritical
            ? 'bg-red-50/70 border-red-200'
            : hasWarnings
              ? 'bg-amber-50/70 border-amber-200'
              : 'bg-gray-50 border-gray-100'
        }`}
      >
        <div className="flex items-center gap-1.5 text-gray-700 font-medium flex-wrap">
          <CreditCard size={12} className={isCritical ? 'text-red-600' : 'text-[#0C447C]'} />
          <span>
            วงเงิน:{' '}
            <strong>
              {creditStatus.creditLimit != null && creditStatus.creditLimit > 0
                ? `฿${formatMoney(creditStatus.creditLimit)}`
                : 'ไม่จำกัด'}
            </strong>
          </span>
          <span className="text-gray-300">|</span>
          <span>
            ค้าง:{' '}
            <strong className={isOverCredit ? 'text-red-600 font-bold tabular-nums' : 'text-gray-800 tabular-nums'}>
              ฿{formatMoney(creditStatus.totalOutstanding || 0)}
            </strong>
          </span>
        </div>

        <div className="flex items-center gap-1 text-gray-700 font-medium flex-wrap">
          <Clock size={12} className={isOverAging || isOverPolicyMax ? 'text-red-600' : 'text-amber-600'} />
          {isCashOnly ? (
            <span className={`font-bold ${isOverAging ? 'text-red-700' : 'text-emerald-700'}`}>
              เงินสด{creditStatus.maxAgingDays > 0 ? ` (ค้าง ${creditStatus.maxAgingDays}d)` : ''}
            </span>
          ) : (
            <span>
              Aging:{' '}
              <strong className={isOverAging || isOverPolicyMax ? 'text-red-700 font-extrabold' : 'text-gray-800'}>
                {creditStatus.maxAgingDays}
              </strong>
              /{creditStatus.agingLimitDays}d
            </span>
          )}
          {creditStatus.creditHold && (
            <span className="rounded-full bg-red-700 text-white px-1.5 py-0.2 font-bold text-[9px] flex items-center gap-0.5">
              <ShieldAlert size={9} /> Hold
            </span>
          )}
          {hasDetailContent && (
            <button
              type="button"
              onClick={() => setShowDetails(v => !v)}
              className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold border cursor-pointer transition-colors ${
                isCritical
                  ? 'bg-red-600 text-white border-red-700 hover:bg-red-700'
                  : 'bg-amber-100 text-amber-900 border-amber-300 hover:bg-amber-200'
              }`}
              title="คลิกเพื่อดูรายละเอียดแจ้งเตือนเครดิตและอายุหนี้"
            >
              {isCritical ? <AlertTriangle size={10} /> : <AlertCircle size={10} />}
              <span>{creditStatus.blocked ? 'ถูกบล็อก' : isCritical ? `เกิน ${maxPolicyDays}d` : 'แจ้งเตือน'}</span>
              {showDetails ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
            </button>
          )}
        </div>
      </div>

      {/* Expandable Detail Panel for Critical / Warning */}
      {showDetails && isCritical && (
        <div className="rounded-md border border-red-400 bg-red-50 p-2 text-[11px] text-red-950 shadow-2xs">
          <div className="flex items-center justify-between gap-1 font-extrabold text-red-700">
            <span className="flex items-center gap-1">
              <AlertTriangle size={13} className="shrink-0" />
              {creditStatus.blocked
                ? 'ไม่อนุญาตให้เปิดบิลขาย (Strict Rule / Credit Hold)'
                : `คำเตือนวิกฤติ: อายุหนี้เกินเพดาน (${creditStatus.maxAgingDays} > ${maxPolicyDays} วัน)`}
            </span>
          </div>
          {creditStatus.blockReasons && creditStatus.blockReasons.length > 0 && (
            <div className="mt-1 space-y-0.5 text-[10px] font-semibold text-red-900">
              {creditStatus.blockReasons.map((r, i) => (
                <div key={i}>• {r}</div>
              ))}
            </div>
          )}
          {creditStatus.warnings && creditStatus.warnings.length > 0 && (
            <div className="mt-1 space-y-0.5 text-[10px] text-red-900">
              {creditStatus.warnings.map((w, i) => (
                <div key={i}>• {w}</div>
              ))}
            </div>
          )}
          {totalOverdueCount > 0 && (
            <div className="mt-1 pt-1 border-t border-red-200/80 text-[10px] text-red-800 flex flex-wrap gap-1">
              <span className="font-bold">บิลค้าง:</span>
              {overdueList.slice(0, 3).map((inv, idx) => (
                <span key={idx} className="font-mono bg-white/80 px-1 py-0.2 rounded border border-red-200 tabular-nums">
                  {inv.docuNo} ({inv.ageDays}d · ฿{formatMoney(inv.unpaidAmnt)})
                </span>
              ))}
              {totalOverdueCount > 3 && <span className="font-semibold">+{totalOverdueCount - 3} ใบ</span>}
            </div>
          )}
        </div>
      )}

      {showDetails && !isCritical && hasWarnings && (
        <div className="rounded-md border border-amber-400 bg-amber-50 p-2 text-[11px] text-amber-950">
          <div className="flex items-center gap-1 font-extrabold text-amber-900">
            <AlertCircle size={13} className="shrink-0 text-amber-700" />
            <span>แจ้งเตือน: เกินวงเงินเครดิต / อายุหนี้ Aging</span>
          </div>
          {creditStatus.warnings && creditStatus.warnings.length > 0 && (
            <div className="mt-1 space-y-0.5 text-[10px] text-amber-900">
              {creditStatus.warnings.map((w, i) => (
                <div key={i}>• {w}</div>
              ))}
            </div>
          )}
          {totalOverdueCount > 0 && (
            <div className="mt-1 pt-1 border-t border-amber-200/80 text-[10px] text-amber-900 flex flex-wrap gap-1">
              <span className="font-bold">บิลค้าง:</span>
              {overdueList.slice(0, 3).map((inv, idx) => (
                <span key={idx} className="font-mono bg-white/80 px-1 py-0.2 rounded border border-amber-200 tabular-nums">
                  {inv.docuNo} ({inv.ageDays}d · ฿{formatMoney(inv.unpaidAmnt)})
                </span>
              ))}
              {totalOverdueCount > 3 && <span className="font-semibold">+{totalOverdueCount - 3} ใบ</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

