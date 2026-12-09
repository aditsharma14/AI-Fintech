// EmptyState (F1): what to show when there is nothing yet, with an optional hint and action.
/** @param {{ title: string, hint?: string, action?: import('react').ReactNode }} props */
export function EmptyState({ title, hint, action }) {
  return (
    <div className="rounded border border-dashed border-line bg-surface p-6 text-center text-muted">
      <p className="font-medium text-fg">{title}</p>
      {hint && <p className="mt-1 text-sm">{hint}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}
