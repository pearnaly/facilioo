import { FaciliooError } from './errors.js';
import type { Page } from './types.js';
import { check, PageZ } from './validate.js';

export const PAGE_SIZE = 100;
const MAX_PAGES = 1000;

export interface PageQuery {
  PageNumber: number;
  PageSize: number;
}

/** What paging needs from a list response; every generated `PaginatedListOf...` type has it. */
export type PageFn<T> = (
  query: PageQuery,
) => Promise<Pick<Page<T>, 'items' | 'hasNextPage'> & { pageNumber?: number }>;

export interface PagingOptions {
  /** Items per page, a whole number from 1 to 100. Default 100. */
  pageSize?: number;
  /** Names the list in error messages, for example `documents`. */
  label?: string;
}

/** Yields every item of every page, in order. */
export async function* paginate<T>(
  fetchPage: PageFn<T>,
  opts: PagingOptions = {},
): AsyncGenerator<T, void, undefined> {
  const { pageSize = PAGE_SIZE, label } = opts;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
    throw new FaciliooError(
      'INVALID_INPUT',
      `the page size must be a whole number from 1 to ${PAGE_SIZE}`,
    );
  }
  const what = label ? `list page (${label})` : 'list page';
  for (let n = 1; n <= MAX_PAGES; n++) {
    const page = await fetchPage({ PageNumber: n, PageSize: pageSize });
    check(PageZ, page, what);
    // A server may clamp the page number once the list is exhausted, so look at the items first.
    if (page.items.length === 0) return;
    if (typeof page.pageNumber === 'number' && page.pageNumber !== n) {
      throw new FaciliooError(
        'SCHEMA_MISMATCH',
        `unexpected ${what}: asked for page ${n}, got ${page.pageNumber}`,
      );
    }
    yield* page.items;
    if (!page.hasNextPage) return;
  }
  throw new FaciliooError(
    'SCHEMA_MISMATCH',
    `unexpected ${what}: the list has more than ${MAX_PAGES} pages; stopping`,
  );
}

export async function listAll<T>(fetchPage: PageFn<T>, opts: PagingOptions = {}): Promise<T[]> {
  const out: T[] = [];
  for await (const item of paginate(fetchPage, opts)) out.push(item);
  return out;
}
