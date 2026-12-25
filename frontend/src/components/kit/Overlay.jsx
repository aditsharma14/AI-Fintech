// Shared modal behaviour for Dialog and Drawer (F1): named by its title, focus moves in and is trapped, Escape closes (unless the dialog
// holds something that cannot be shown again), focus returns to the opener.
import { useEffect, useId, useRef } from 'react';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * @param
 * {{ open: boolean, title: string, onClose: () => void, children: import('react').ReactNode, wrapperClass: string, panelClass: string,
 *     dismissible?: boolean }}
 * props
 */
export function Overlay({
  open,
  title,
  onClose,
  children,
  wrapperClass,
  panelClass,
  dismissible = true,
}) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const titleId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    const box = ref.current;
    /** @type {HTMLElement | null} */ (box?.querySelector(FOCUSABLE) ?? box)?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open]);
  if (!open) return null;
  /** @param {import('react').KeyboardEvent} e */
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (dismissible) onClose();
      return;
    }
    if (e.key !== 'Tab' || !ref.current) return;
    const items = [...ref.current.querySelectorAll(FOCUSABLE)];
    if (items.length === 0) return e.preventDefault();
    const first = /** @type {HTMLElement} */ (items[0]);
    const last = /** @type {HTMLElement} */ (items[items.length - 1]);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <div
      className={wrapperClass}
      onMouseDown={(e) => dismissible && e.target === e.currentTarget && onClose()}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={panelClass}
      >
        <h2 id={titleId} className="mb-3 text-lg font-semibold">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
