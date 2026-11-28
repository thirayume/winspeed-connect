import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

export interface FloatingPopoverOptions {
  preferredWidth?: number;
  estimatedHeight?: number;
  gap?: number;
  margin?: number;
  repositionKey?: string | number;
}

/**
 * Computes fixed-position viewport coordinates for a portaled popover anchored
 * to `triggerRef`, automatically flipping above the trigger if there is not
 * enough space below and clamping both axes inside the visible viewport.
 */
export function useFloatingPopover(
  isOpen: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  popoverRef: RefObject<HTMLElement | null>,
  options: FloatingPopoverOptions = {},
): CSSProperties {
  const {
    preferredWidth = 290,
    estimatedHeight = 340,
    gap = 4,
    margin = 8,
    repositionKey,
  } = options;

  const [style, setStyle] = useState<CSSProperties>({
    position: 'fixed',
    top: -9999,
    left: -9999,
    zIndex: 9999,
    visibility: 'hidden',
  });

  useLayoutEffect(() => {
    if (!isOpen) return;

    const update = () => {
      const triggerEl = triggerRef.current;
      if (!triggerEl) return;

      const rect = triggerEl.getBoundingClientRect();
      const popWidth = popoverRef.current?.offsetWidth || preferredWidth;
      const popHeight = popoverRef.current?.offsetHeight || estimatedHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      const spaceBelow = vh - rect.bottom - margin;
      const spaceAbove = rect.top - margin;

      let top: number;
      if (spaceBelow >= popHeight + gap) {
        top = rect.bottom + gap;
      } else if (spaceAbove >= popHeight + gap) {
        top = rect.top - popHeight - gap;
      } else {
        const preferredTop = spaceAbove > spaceBelow ? rect.top - popHeight - gap : rect.bottom + gap;
        top = Math.max(margin, Math.min(vh - popHeight - margin, preferredTop));
      }

      const left = Math.max(margin, Math.min(vw - popWidth - margin, rect.left));
      const maxHeight = Math.max(200, vh - margin * 2);

      setStyle({
        position: 'fixed',
        top,
        left,
        maxHeight,
        zIndex: 9999,
        visibility: 'visible',
      });
    };

    update();
    const rafId = window.requestAnimationFrame(update);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [isOpen, triggerRef, popoverRef, preferredWidth, estimatedHeight, gap, margin, repositionKey]);

  return style;
}
