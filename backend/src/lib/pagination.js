// Shared cursor-pagination query schema and page builder; cursor is the last _id of the previous page.
import { z } from 'zod';

export const paginationShape = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'invalid cursor')
    .optional(),
};

/**
 * @template {{ _id: unknown }} T
 * @param {T[]} rows rows fetched with limit + 1
 * @param {number} limit
 */
export function buildPage(rows, limit) {
  const items = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? String(items[items.length - 1]._id) : null;
  return { items, nextCursor };
}
