import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { History, User } from 'lucide-react';
import type { SaleOwnerSummary } from '../../types';
import { formatThaiShortDateTime } from '../../utils/date';
import {
  deriveSaleOwners,
  formatEmpIdSourceLabel,
  formatSaleOwnersSummary,
  formatTraceActorLabel,
  hasMeaningfulUpdate,
  isCreatedOnBehalf,
} from '../../utils/recordTrace';

export type SaleOwnerBadgeProps = {
  owners?: ReadonlyArray<SaleOwnerSummary | null | undefined> | null;
  salesName?: string | null;
  variant?: 'pill' | 'inline' | 'dark';
  showPrefix?: boolean;
  createdOnBehalf?: boolean;
  className?: string;
};

export const SaleOwnerBadge: React.FC<SaleOwnerBadgeProps> = ({
  owners,
  salesName,
  variant = 'pill',
  showPrefix,
  createdOnBehalf = false,
  className = '',
}) => {
  const list = owners && owners.length > 0
    ? owners
    : (salesName ? [{ displayName: salesName }] : []);
  const summary = formatSaleOwnersSummary(list);
  if (!summary.text) return null;

  const prefix = showPrefix ?? variant === 'inline';
  const titleText = summary.isMultiple
    ? `ผู้ขาย: ${summary.names.join(', ')}`
    : `ผู้ขาย: ${summary.text}`;

  const variantClasses =
    variant === 'dark'
      ? 'inline-flex items-center gap-1 rounded-full border border-white/25 bg-white/10 px-2 py-0.5 text-[11px] font-medium text-blue-50 max-w-[220px]'
      : variant === 'inline'
        ? 'inline-flex items-center gap-1 text-[11px] text-gray-500 min-w-0 max-w-full'
        : 'inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700 max-w-[190px]';

  const iconClass =
    variant === 'dark'
      ? 'text-blue-200 shrink-0'
      : variant === 'inline'
        ? 'text-gray-400 shrink-0'
        : 'text-slate-500 shrink-0';

  const onBehalfClass =
    variant === 'dark'
      ? 'ml-0.5 rounded bg-amber-400/25 px-1 py-px text-[9px] font-bold text-amber-100 shrink-0'
      : 'ml-0.5 rounded border border-amber-200 bg-amber-50 px-1 py-px text-[9px] font-bold text-amber-800 shrink-0';

  return (
    <span className={`${variantClasses} ${className}`.trim()} title={titleText}>
      <User size={11} className={iconClass} />
      <span className="truncate">
        {prefix ? `ผู้ขาย: ${summary.text}` : summary.text}
      </span>
      {createdOnBehalf && <span className={onBehalfClass}>สร้างแทน</span>}
    </span>
  );
};

export type RecordTracePopoverProps = {
  variant?: 'light' | 'dark';
  align?: 'left' | 'right';
  mode?: 'bill' | 'trip';
  saleOwners?: ReadonlyArray<SaleOwnerSummary | null | undefined> | null;
  salesUserId?: number | null;
  salesName?: string | null;
  customerPrimarySalesName?: string | null;
  empIdSource?: string | null;
  createdByUserId?: number | null;
  createdByName?: string | null;
  createdByActorName?: string | null;
  createdAt?: string | null;
  updatedByUserId?: number | null;
  updatedByName?: string | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
  className?: string;
};

type PopoverCoords = {
  top: number;
  left: number;
  placement: 'bottom' | 'top';
};

export const RecordTracePopover: React.FC<RecordTracePopoverProps> = ({
  variant = 'light',
  align = 'right',
  mode = 'bill',
  saleOwners,
  salesUserId,
  salesName,
  customerPrimarySalesName,
  empIdSource,
  createdByUserId,
  createdByName,
  createdByActorName,
  createdAt,
  updatedByUserId,
  updatedByName,
  updatedByActorName,
  updatedAt,
  className = '',
}) => {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  const owners = deriveSaleOwners(
    saleOwners && saleOwners.length > 0
      ? saleOwners
      : (salesName ? [{ userId: salesUserId, displayName: salesName }] : []),
  );
  const ownerSummary = formatSaleOwnersSummary(owners);

  const createdLabel = formatTraceActorLabel(createdByName, createdByActorName);
  const createdTime = createdAt ? formatThaiShortDateTime(createdAt) : '';
  const hasCreated = Boolean(createdLabel || (createdTime && createdTime !== '-'));

  const showUpdated = hasMeaningfulUpdate({
    createdAt,
    updatedAt,
    createdByUserId,
    updatedByUserId,
    createdByName,
    updatedByName,
  });
  const updatedLabel = showUpdated ? formatTraceActorLabel(updatedByName, updatedByActorName) : '';
  const updatedTime = showUpdated && updatedAt ? formatThaiShortDateTime(updatedAt) : '';

  const onBehalf =
    mode === 'bill'
      ? isCreatedOnBehalf(salesUserId, createdByUserId, salesName, createdByName)
      : owners.length === 1 &&
        isCreatedOnBehalf(owners[0].userId, createdByUserId, owners[0].displayName, createdByName);

  const hasContent = Boolean(ownerSummary.text || customerPrimarySalesName || hasCreated || showUpdated);
  const empSourceLabel = formatEmpIdSourceLabel(empIdSource);
  const isOpen = hasContent && (pinned || hovered);

  const clearHoverTimer = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const scheduleHoverClose = () => {
    clearHoverTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHovered(false);
    }, 120);
  };

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popWidth = Math.min(288, window.innerWidth - 16);
    const popHeight = popoverRef.current?.offsetHeight || 112;
    const margin = 8;
    const gap = 6;

    const spaceBelow = window.innerHeight - rect.bottom;
    const placement: 'bottom' | 'top' =
      spaceBelow >= popHeight + gap + margin || rect.top < popHeight + gap + margin
        ? 'bottom'
        : 'top';

    const top =
      placement === 'bottom'
        ? Math.min(window.innerHeight - popHeight - margin, rect.bottom + gap)
        : Math.max(margin, rect.top - popHeight - gap);

    const rawLeft = align === 'right' ? rect.right - popWidth : rect.left;
    const left = Math.max(margin, Math.min(window.innerWidth - popWidth - margin, rawLeft));

    setCoords({ top, left, placement });
  }, [align]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      setPinned(false);
      setHovered(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false);
        setHovered(false);
      }
    };
    const handleReposition = () => updatePosition();

    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('touchstart', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('touchstart', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => () => clearHoverTimer(), []);

  if (!hasContent) return null;

  const canHover = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover)').matches;

  const buttonClasses =
    variant === 'dark'
      ? `inline-flex items-center justify-center rounded-md p-1 transition-colors cursor-pointer ${
          isOpen ? 'bg-white/20 text-white' : 'text-blue-200/80 hover:text-white hover:bg-white/10'
        }`
      : `inline-flex items-center justify-center rounded-md p-1 transition-colors cursor-pointer ${
          isOpen ? 'bg-blue-50 text-[#0C447C]' : 'text-gray-400 hover:text-[#0C447C] hover:bg-gray-100'
        }`;

  const ownerLabelTitle = mode === 'trip' ? 'ผู้ขายในทริป' : 'เจ้าของบิล (ผู้ขาย)';
  const ownerDisplayText =
    ownerSummary.names.length > 0 ? ownerSummary.names.join(', ') : '';

  return (
    <span
      className={`inline-flex items-center shrink-0 ${className}`.trim()}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label="ข้อมูลผู้รับผิดชอบและประวัติการแก้ไข"
        aria-expanded={isOpen}
        onMouseDown={e => e.stopPropagation()}
        onClick={e => {
          e.stopPropagation();
          setPinned(prev => !prev);
          setHovered(false);
        }}
        onMouseEnter={() => {
          if (!canHover()) return;
          clearHoverTimer();
          setHovered(true);
        }}
        onMouseLeave={() => {
          if (!canHover() || pinned) return;
          scheduleHoverClose();
        }}
        className={buttonClasses}
        title="ดูข้อมูลผู้ขาย / ผู้สร้าง / ผู้แก้ไขล่าสุด"
      >
        <History size={13} />
      </button>

      {isOpen && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="ประวัติผู้สร้างและผู้แก้ไข"
          onMouseDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          onMouseEnter={() => {
            if (!canHover()) return;
            clearHoverTimer();
            setHovered(true);
          }}
          onMouseLeave={() => {
            if (!canHover() || pinned) return;
            scheduleHoverClose();
          }}
          style={
            coords
              ? { top: coords.top, left: coords.left, width: 'min(288px, calc(100vw - 16px))' }
              : { top: -9999, left: -9999, width: 'min(288px, calc(100vw - 16px))' }
          }
          className="fixed z-[90] rounded-xl border border-gray-200 bg-white p-3 text-left text-xs text-gray-700 shadow-xl ring-1 ring-black/5"
        >
          <div className="space-y-1.5 leading-snug">
            {ownerDisplayText && (
              <div className="flex items-start gap-1.5">
                <span className="text-gray-400 shrink-0">{ownerLabelTitle}:</span>
                <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1">
                  <span className="font-semibold text-gray-900 break-words">{ownerDisplayText}</span>
                  {onBehalf && (
                    <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] font-bold text-amber-800">
                      สร้างแทน
                    </span>
                  )}
                  {empSourceLabel && (
                    <span className={`inline-flex items-center rounded border px-1.5 py-px text-[10px] font-semibold ${
                      empIdSource === 'UNRESOLVED'
                        ? 'border-red-200 bg-red-50 text-red-700'
                        : 'border-blue-200 bg-blue-50 text-[#0C447C]'
                    }`}>
                      {empSourceLabel}
                    </span>
                  )}
                </div>
              </div>
            )}

            {customerPrimarySalesName && (
              <div className="flex items-start gap-1.5">
                <span className="text-gray-400 shrink-0">ประจำลูกค้า:</span>
                <span className="min-w-0 flex-1 font-medium text-gray-800 break-words">
                  {customerPrimarySalesName}
                </span>
              </div>
            )}

            {hasCreated && (
              <div className="flex items-start gap-1.5">
                <span className="text-gray-400 shrink-0">สร้างโดย:</span>
                <span className="min-w-0 flex-1 text-gray-800 break-words">
                  {createdLabel ? <span className="font-medium">{createdLabel}</span> : null}
                  {createdLabel && createdTime && createdTime !== '-' ? ' · ' : null}
                  {createdTime && createdTime !== '-' ? (
                    <span className="font-mono text-[11px] text-gray-500 whitespace-nowrap">{createdTime}</span>
                  ) : null}
                </span>
              </div>
            )}

            {showUpdated && (
              <div className="flex items-start gap-1.5 pt-1 border-t border-gray-100">
                <span className="text-gray-400 shrink-0">แก้ไขล่าสุด:</span>
                <span className="min-w-0 flex-1 text-gray-800 break-words">
                  <span className="font-medium">{updatedLabel}</span>
                  {updatedTime && updatedTime !== '-' ? (
                    <>
                      {' · '}
                      <span className="font-mono text-[11px] text-gray-500 whitespace-nowrap">{updatedTime}</span>
                    </>
                  ) : null}
                </span>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
};
