import { ThaiNumberInput } from './ThaiNumberInput';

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
  return (
    <ThaiNumberInput
      id={id}
      value={value}
      onChange={onChange}
      decimals={2}
      disabled={disabled}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      className={`min-w-0 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:bg-slate-50 ${className}`}
    />
  );
}
