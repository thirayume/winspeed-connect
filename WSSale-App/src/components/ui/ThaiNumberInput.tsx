import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';

function sanitizeNumericString(raw: string, maxDecimals: number, allowNegative: boolean): string {
  const cleaned = raw.replace(/,/g, '');
  let sign = '';
  let body = cleaned;
  if (allowNegative && body.startsWith('-')) {
    sign = '-';
    body = body.slice(1);
  }
  body = body.replace(/[^0-9.]/g, '');
  if (!body) return sign;

  const dotIdx = body.indexOf('.');
  if (dotIdx === -1 || maxDecimals <= 0) {
    const intOnly = body.replace(/\./g, '');
    return `${sign}${intOnly}`;
  }

  const intPart = body.slice(0, dotIdx);
  const decPart = body.slice(dotIdx + 1).replace(/\./g, '').slice(0, maxDecimals);
  return `${sign}${intPart}.${decPart}`;
}

function addCommasToRaw(raw: string): string {
  if (!raw || raw === '-') return raw;
  const neg = raw.startsWith('-');
  const unsigned = neg ? raw.slice(1) : raw;
  const dotIdx = unsigned.indexOf('.');
  const intPart = dotIdx === -1 ? unsigned : unsigned.slice(0, dotIdx);
  const decPart = dotIdx === -1 ? '' : unsigned.slice(dotIdx);
  const formattedInt = intPart ? Number(intPart).toLocaleString('en-US') : (dotIdx !== -1 ? '0' : '');
  const withCommaInt = intPart.length > 0 && Number.isNaN(Number(intPart)) ? intPart : formattedInt;
  // Preserve leading zeros if user typed "00..." before typing decimal, otherwise standard grouping
  const safeInt = /^0\d+/.test(intPart) ? intPart : intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${safeInt || withCommaInt}${decPart}`;
}

function formatNormalizedValue(
  value: number | string | null | undefined,
  decimals: number | 'auto',
  maxDecimals: number,
  allowNegative: boolean,
): string {
  if (value === null || value === undefined || value === '') return '';
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  if (!Number.isFinite(n)) return '';
  const clamped = !allowNegative && n < 0 ? 0 : n;
  if (typeof decimals === 'number') {
    return clamped.toLocaleString('th-TH', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }
  return clamped.toLocaleString('th-TH', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  });
}

function normalizeOnBlur(
  raw: string,
  decimals: number | 'auto',
  maxDecimals: number,
  allowNegative: boolean,
  min?: number,
  max?: number,
): string {
  if (!raw || raw === '-' || raw === '.') return '';
  let n = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(n)) return '';
  if (!allowNegative && n < 0) n = 0;
  if (min !== undefined && n < min) n = min;
  if (max !== undefined && n > max) n = max;
  const dp = typeof decimals === 'number' ? decimals : maxDecimals;
  const factor = 10 ** dp;
  const rounded = Math.round(n * factor) / factor;
  if (typeof decimals === 'number') {
    return rounded.toFixed(decimals);
  }
  return String(rounded);
}

export interface ThaiNumberInputProps {
  value: number | string | null | undefined;
  onChange: (normalized: string) => void;
  onValueChange?: (num: number | null, raw: string) => void;
  decimals?: number | 'auto';
  maxDecimals?: number;
  allowNegative?: boolean;
  min?: number;
  max?: number;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
  id?: string;
  required?: boolean;
  autoFocus?: boolean;
  'data-testid'?: string;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  onBlur?: (e: FocusEvent<HTMLInputElement>) => void;
  onFocus?: (e: FocusEvent<HTMLInputElement>) => void;
}

export function ThaiNumberInput({
  value,
  onChange,
  onValueChange,
  decimals = 'auto',
  maxDecimals = 2,
  allowNegative = false,
  min,
  max,
  disabled = false,
  readOnly = false,
  placeholder,
  ariaLabel,
  title,
  className = '',
  id,
  required,
  autoFocus,
  'data-testid': dataTestId,
  onKeyDown,
  onBlur,
  onFocus,
}: ThaiNumberInputProps) {
  const effectiveMaxDp = typeof decimals === 'number' ? decimals : maxDecimals;
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState<string>(() =>
    value === '' || value == null ? '' : sanitizeNumericString(String(value), effectiveMaxDp, allowNegative),
  );
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focused) {
      setDraft(value === '' || value == null ? '' : sanitizeNumericString(String(value), effectiveMaxDp, allowNegative));
    }
  }, [value, focused, effectiveMaxDp, allowNegative]);

  const displayText = focused
    ? addCommasToRaw(draft)
    : formatNormalizedValue(value, decimals, effectiveMaxDp, allowNegative);

  return (
    <input
      ref={inputRef}
      id={id}
      type="text"
      inputMode={effectiveMaxDp > 0 ? 'decimal' : 'numeric'}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      autoFocus={autoFocus}
      data-testid={dataTestId}
      placeholder={placeholder}
      value={displayText}
      onFocus={(e) => {
        setFocused(true);
        const raw = value === '' || value == null ? '' : sanitizeNumericString(String(value), effectiveMaxDp, allowNegative);
        setDraft(raw);
        onFocus?.(e);
        requestAnimationFrame(() => e.currentTarget.select());
      }}
      onChange={(e) => {
        const el = e.currentTarget;
        const caret = el.selectionStart ?? el.value.length;
        // Count non-comma characters before caret so cursor position remains intuitive
        const tokensBeforeCaret = el.value.slice(0, caret).replace(/,/g, '').length;

        const nextRaw = sanitizeNumericString(el.value, effectiveMaxDp, allowNegative);
        setDraft(nextRaw);
        onChange(nextRaw);
        if (onValueChange) {
          const parsed = nextRaw === '' || nextRaw === '-' || nextRaw === '.' ? null : Number(nextRaw);
          onValueChange(parsed !== null && Number.isFinite(parsed) ? parsed : null, nextRaw);
        }

        const formattedNext = addCommasToRaw(nextRaw);
        requestAnimationFrame(() => {
          const node = inputRef.current;
          if (!node || document.activeElement !== node) return;
          let count = 0;
          let pos = formattedNext.length;
          for (let i = 0; i < formattedNext.length; i += 1) {
            if (count >= tokensBeforeCaret) {
              pos = i;
              break;
            }
            if (formattedNext[i] !== ',') count += 1;
          }
          if (count >= tokensBeforeCaret && pos === formattedNext.length && tokensBeforeCaret < formattedNext.replace(/,/g, '').length) {
            pos = formattedNext.length;
          }
          try {
            node.setSelectionRange(pos, pos);
          } catch {
            // ignore on non-selectable states
          }
        });
      }}
      onBlur={(e) => {
        setFocused(false);
        const normalized = normalizeOnBlur(draft, decimals, effectiveMaxDp, allowNegative, min, max);
        setDraft(normalized);
        onChange(normalized);
        if (onValueChange) {
          const parsed = normalized === '' ? null : Number(normalized);
          onValueChange(parsed !== null && Number.isFinite(parsed) ? parsed : null, normalized);
        }
        onBlur?.(e);
      }}
      onKeyDown={onKeyDown}
      className={`text-right tabular-nums ${className}`}
    />
  );
}
