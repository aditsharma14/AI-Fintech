// Table (F1): wide screens get a real table, narrow ones one labelled card per row, so nothing scrolls sideways.
import { useEffect, useState } from 'react';

export function useNarrow() {
  const query = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return undefined;
    const on = (/** @type {MediaQueryListEvent} */ e) => setNarrow(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

/** @typedef {{ key: string, header: string, render?: (row: any) => import('react').ReactNode }} Column */

/** @typedef {{ caption: string, columns: Column[], rows: any[], rowKey: (row: any) => string }} TableProps */

/** @param {any} row @param {Column} c */
const cell = (row, c) => (c.render ? c.render(row) : row[c.key]);

/** Narrow screens: one labelled card per row. @param {TableProps} props */
function CardList({ caption, columns, rows, rowKey }) {
  return (
    <ul aria-label={caption} className="flex flex-col gap-3">
      {rows.map((r) => (
        <li key={rowKey(r)} className="rounded border border-line bg-surface p-3 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            {columns.map((c) => (
              <div key={c.key} className="contents">
                <dt className="text-muted">{c.header}</dt>
                <dd className="break-words">{cell(r, c)}</dd>
              </div>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** Wide screens: a real table. @param {TableProps} props */
function WideTable({ caption, columns, rows, rowKey }) {
  return (
    <table className="w-full rounded border border-line bg-surface text-left text-sm">
      <caption className="sr-only">{caption}</caption>
      <thead className="border-b border-line text-muted">
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className="p-2">
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={rowKey(r)} className="border-b border-line last:border-0">
            {columns.map((c) => (
              <td key={c.key} className="p-2">
                {cell(r, c)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** @param {TableProps} props */
export function Table(props) {
  return useNarrow() ? <CardList {...props} /> : <WideTable {...props} />;
}
