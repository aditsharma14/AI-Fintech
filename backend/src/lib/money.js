// Money helpers: amounts are integer paise (safe-integer Numbers); decimals are never accepted (rule 1).
import { z } from 'zod';

export const CURRENCY = 'INR';

/** Zod schema for a positive paise amount; rejects floats, strings and unsafe integers. */
export const paiseSchema = z
  .number()
  .int()
  .positive()
  .refine(Number.isSafeInteger, 'amount too large');
