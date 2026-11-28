import { useEffect, useState } from 'react';
import { formatThaiMoney } from '../../utils/budgetPlan';

function cleanNumericInput(raw: string): string {
  const stripped = raw.replace(/[^0-9.]/g, '');
  const parts = stripped.split('.');
  if (parts.length <= 1) return stripped;
  return `${parts[0]}.${parts.slice(1).join('').slice(0, 2)}`;
}

function toTwoDecimals(raw: string | number): string {
  if (raw === '' || raw == null) return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return '';
  return (Math.round(n * 100) / 100).toFixed(2);
}

export function ThaiMoneyInput({
  value,
  onChange,
  disabled = false,
  placeholder = '0.00',
  ariaLabel,
  className = '',
  id,
}: {
  value: string | number;
  onChange: (normalized: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  id?: string;
}) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState<string>(value === '' || value == null ? '' : String(value));

  useEffect(() => {
    if (!focused) {
      setDraft(value === '' || value == null ? '' : String(value));
    }
  }, [value, focused]);

  const displayText = focused
    ? draft
    : (value === '' || value == null ? '' : formatThaiMoney(value));

  return (
    <input
      id={id}
      type="text"
      inputMode="decimal"
      aria-label={ariaLabel}
      disabled={disabled}
      placeholder={placeholder}
      value={displayText}
      onFocus={(e) => {
        setFocused(true);
        const raw = value === '' || value == null ? '' : String(Number(value) || 0);
        setDraft(value === '' || value == null ? '' : (Number(value) === 0 && raw === '0' ? '0' : String(value)));
        requestAnimationFrame(() => e.currentTarget.select());
      }}
      onChange={(e) => {
        const cleaned = cleanNumericInput(e.target.value);
        setDraft(cleaned);
        onChange(cleaned);
      }}
      onBlur={() => {
        setFocused(false);
        const normalized = toTwoDecimals(draft);
        setDraft(normalized);
        onChange(normalized);
      }}
      className={`min-w-0 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-right tabular-nums disabled:bg-slate-50 ${className}`}
    />
  );
}
