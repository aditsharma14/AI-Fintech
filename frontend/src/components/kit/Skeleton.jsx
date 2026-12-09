// Skeleton (F1): placeholder blocks while data loads; announced once as a status, the blocks themselves are hidden from assistive tech.
/** @param {{ lines?: number, label?: string }} props */
export function Skeleton({ lines = 3, label = 'Loading…' }) {
  return (
    <div role="status" aria-busy="true" className="flex flex-col gap-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className="h-4 animate-pulse rounded bg-subtle"
          style={{ width: `${100 - (i % 3) * 15}%` }}
        />
      ))}
    </div>
  );
}
