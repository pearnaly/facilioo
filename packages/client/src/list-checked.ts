import type { z } from 'zod';
import { paginate, type PageFn, type PagingOptions } from './paging.js';
import { check } from './validate.js';

// Not exported from the index, and kept out of paging.ts on purpose: this signature names a zod type, and what the
// index re-exports must not make a consumer's compiler load zod's declarations.

/**
 * Like `listAll`, and each item is also checked against `schema` as it arrives. An item that does not
 * fit is a SCHEMA_MISMATCH naming `what` (and the label, if there is one); no further page is asked for.
 * The items come back as the server sent them.
 */
export async function listChecked<T>(
  schema: z.ZodType,
  what: string,
  fetchPage: PageFn<T>,
  opts: PagingOptions = {},
): Promise<T[]> {
  const named = opts.label ? `${what} (${opts.label})` : what;
  const out: T[] = [];
  for await (const item of paginate(fetchPage, opts)) {
    check(schema, item, named);
    out.push(item);
  }
  return out;
}
