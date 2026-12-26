// Shared modal behaviour for Dialog and Drawer (F1): named by its title, focus moves in and is trapped, Escape closes (unless the dialog
// holds something that cannot be shown again), focus returns to the opener.
import { useEffect, useId, useRef } from 'react';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Focus moves in when it opens and back to the opener when it closes.
 * @param {boolean} open @param {{ current: HTMLDivElement | null }} ref
 */
function useFocusWhileOpen(open, ref) {
  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    const box = ref.current;
    /** @type {HTMLElement | null} */ (box?.querySelector(FOCUSABLE) ?? box)?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open, ref]);
}

/**
 * Tab wraps from the last control to the first, and Shift+Tab the other way.
 * @param {import('react').KeyboardEvent} e @param {HTMLElement} box
 */
function keepTabInside(e, box) {
  const items = [...box.querySelectorAll(FOCUSABLE)];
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
}

/**
 * Escape closes (when allowed) and stays inside the dialog; Tab is kept inside it.
 * @param {{ current: HTMLDivElement | null }} ref @param {boolean} dismissible @param {() => void} onClose
 */
function keyHandler(ref, dismissible, onClose) {
  return (/** @type {import('react').KeyboardEvent} */ e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (dismissible) onClose();
      return;
    }
    if (e.key === 'Tab' && ref.current) keepTabInside(e, ref.current);
  };
}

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
  useFocusWhileOpen(open, ref);
  if (!open) return null;
  const onKeyDown = keyHandler(ref, dismissible, onClose);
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
