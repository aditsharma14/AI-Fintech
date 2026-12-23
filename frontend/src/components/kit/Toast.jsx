// Toast (F1): short messages announced to screen readers; they dismiss themselves and can be dismissed by hand.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

const ToastContext = createContext(
  /** @type {{ push: (t: { title: string, tone?: 'ok'|'danger'|'info', ms?: number }) => void }} */ ({
    push: () => {},
  }),
);
export const useToast = () => useContext(ToastContext);
const TONE = {
  ok: 'border-ok text-ok',
  danger: 'border-danger text-danger',
  info: 'border-info text-info',
};

/** @param {{ children?: import('react').ReactNode }} props */
export function ToastProvider({ children }) {
  const [items, setItems] = useState(
    /** @type {{ id: number, title: string, tone: 'ok'|'danger'|'info', ms: number }[]} */ ([]),
  );
  const next = useRef(1);
  const dismiss = useCallback(
    (/** @type {number} */ id) => setItems((xs) => xs.filter((x) => x.id !== id)),
    [],
  );
  const push = useCallback(
    (/** @type {{ title: string, tone?: 'ok'|'danger'|'info', ms?: number }} */ t) => {
      setItems((xs) => [
        ...xs,
        { id: next.current++, title: t.title, tone: t.tone ?? 'info', ms: t.ms ?? 5000 },
      ]);
    },
    [],
  );
  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div
        className="fixed bottom-4 right-4 z-20 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
        role="region"
        aria-label="Notifications"
      >
        {items.map((t) => (
          <ToastItem key={t.id} item={t} onDone={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** @param {{ item: { id: number, title: string, tone: keyof typeof TONE, ms: number }, onDone: (id: number) => void }} props */
function ToastItem({ item, onDone }) {
  useEffect(() => {
    const timer = setTimeout(() => onDone(item.id), item.ms);
    return () => clearTimeout(timer);
  }, [item, onDone]);
  return (
    <div
      role={item.tone === 'danger' ? 'alert' : 'status'}
      className={`flex items-start justify-between gap-2 rounded border bg-surface p-3 text-sm shadow ${TONE[item.tone]}`}
    >
      <span>{item.title}</span>
      <button
        type="button"
        aria-label="Dismiss"
        className="text-muted"
        onClick={() => onDone(item.id)}
      >
        ×
      </button>
    </div>
  );
}
