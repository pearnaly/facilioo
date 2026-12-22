import { describe, expect, it } from 'vitest';
import { listChecked } from '../src/list-checked.js';
import { listAll, paginate, type PageFn, type PageQuery } from '../src/paging.js';
import type { DocumentRead, Page, Schemas } from '../src/types.js';
import { WithIdZ } from '../src/validate.js';

function pageOf(items: number[], n: number, more: boolean): Page<number> {
  return {
    items,
    pageNumber: n,
    pageSize: 2,
    totalPages: 3,
    totalCount: 5,
    hasPreviousPage: n > 1,
    hasNextPage: more,
  };
}

describe('paginate', () => {
  it('walks pages until hasNextPage is false', async () => {
    const seen: PageQuery[] = [];
    const all = await listAll(
      async (q) => {
        seen.push(q);
        return q.PageNumber === 1
          ? pageOf([1, 2], 1, true)
          : q.PageNumber === 2
            ? pageOf([3, 4], 2, true)
            : pageOf([5], 3, false);
      },
      { pageSize: 2 },
    );
    expect(all).toEqual([1, 2, 3, 4, 5]);
    expect(seen).toEqual([
      { PageNumber: 1, PageSize: 2 },
      { PageNumber: 2, PageSize: 2 },
      { PageNumber: 3, PageSize: 2 },
    ]);
  });

  it('asks for 100 items per page by default', async () => {
    const seen: PageQuery[] = [];
    await listAll(async (q) => {
      seen.push(q);
      return pageOf([1], q.PageNumber, false);
    });
    expect(seen).toEqual([{ PageNumber: 1, PageSize: 100 }]);
  });

  it('stops on an empty page even if the server claims more', async () => {
    const out: number[] = [];
    for await (const x of paginate(async (q) =>
      pageOf(q.PageNumber === 1 ? [1] : [], q.PageNumber, true),
    ))
      out.push(x);
    expect(out).toEqual([1]);
  });

  it('stops cleanly when the server clamps the page number on an empty page past the end', async () => {
    const seen: PageQuery[] = [];
    const all = await listAll(async (q) => {
      seen.push(q);
      return q.PageNumber === 1 ? pageOf([1, 2], 1, true) : pageOf([], 1, true);
    });
    expect(all).toEqual([1, 2]);
    expect(seen.map((q) => q.PageNumber)).toEqual([1, 2]);
  });

  it('stops fetching when the caller breaks out of the loop', async () => {
    let calls = 0;
    const out: number[] = [];
    for await (const x of paginate(async (q) => {
      calls++;
      return pageOf([q.PageNumber * 10, q.PageNumber * 10 + 1], q.PageNumber, true);
    })) {
      out.push(x);
      break;
    }
    expect(out).toEqual([10]);
    expect(calls).toBe(1);
  });

  it('accepts the generated list types', async () => {
    const fromGenerated: PageFn<DocumentRead> = async (): Promise<
      Schemas['PaginatedListOfDocumentRead']
    > => ({
      items: [],
      pageNumber: 1,
      pageSize: 100,
      totalPages: 1,
      totalCount: 0,
      hasPreviousPage: false,
      hasNextPage: false,
    });
    expect(await listAll(fromGenerated)).toEqual([]);
  });

  it('accepts a page that leaves out the page number', async () => {
    expect(await listAll(async () => ({ items: [1, 2], hasNextPage: false }))).toEqual([1, 2]);
  });
});

describe('page checks', () => {
  it('rejects a page without items', async () => {
    await expect(listAll(async () => ({}) as Page<number>)).rejects.toThrow(/unexpected list page/);
  });

  it('rejects a page the server did not serve as requested', async () => {
    const err = await listAll(async () => pageOf([1], 1, true)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect((err as Error).message).toMatch(/asked for page 2, got 1/);
  });

  it('puts the label into the messages', async () => {
    await expect(listAll(async () => ({}) as Page<number>, { label: 'documents' })).rejects.toThrow(
      /unexpected list page \(documents\)/,
    );
    await expect(listAll(async () => pageOf([1], 1, true), { label: 'documents' })).rejects.toThrow(
      /\(documents\).*asked for page 2, got 1/,
    );
  });

  it('gives up after the page limit with SCHEMA_MISMATCH', async () => {
    let calls = 0;
    const err = await listAll(
      async (q) => {
        calls++;
        return pageOf([q.PageNumber], q.PageNumber, true);
      },
      { label: 'documents' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    const message = (err as Error).message;
    expect(message).toContain('(documents)');
    const limit = Number(/more than (\d+) pages/.exec(message)?.[1]);
    expect(limit).toBeGreaterThanOrEqual(100);
    expect(calls).toBe(limit);
  });
});

describe('page size', () => {
  it.each([1, 50, 100])('accepts %i', async (pageSize) => {
    const seen: PageQuery[] = [];
    await listAll(
      async (q) => {
        seen.push(q);
        return pageOf([1], q.PageNumber, false);
      },
      { pageSize },
    );
    expect(seen).toEqual([{ PageNumber: 1, PageSize: pageSize }]);
  });

  it.each([0, -1, 101, 1.5, Number.NaN, Infinity, '10'])(
    'rejects %s before fetching anything',
    async (pageSize) => {
      let calls = 0;
      const err = await listAll(
        async (q) => {
          calls++;
          return pageOf([1], q.PageNumber, false);
        },
        { pageSize: pageSize as number },
      ).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'INVALID_INPUT' });
      expect(calls).toBe(0);
    },
  );

  it('rejects a bad page size when iterating with paginate', async () => {
    const it = paginate(async (q) => pageOf([1], q.PageNumber, false), { pageSize: 0 });
    await expect(it.next()).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('listChecked', () => {
  const items = (n: number, more: boolean) => async (q: PageQuery) => ({
    items: n === 2 && q.PageNumber === 2 ? [{ id: 3 }] : [{ id: 1 }, { id: 2 }],
    hasNextPage: more && q.PageNumber === 1,
    pageNumber: q.PageNumber,
  });

  it('pages like listAll and returns the items as the server sent them', async () => {
    const all = await listChecked(WithIdZ, 'thing', items(2, true), { pageSize: 2 });
    expect(all).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('refuses an item without the checked field as SCHEMA_MISMATCH, naming what and the label', async () => {
    const err = await listChecked(
      WithIdZ,
      'thing',
      async (q) => ({
        items: [{ id: 1 }, { name: 'no id' }],
        hasNextPage: false,
        pageNumber: q.PageNumber,
      }),
      { label: '/api/things' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect((err as Error).message).toMatch(/unexpected thing \(\/api\/things\): id/);
  });

  it('names just what without a label', async () => {
    const err = await listChecked(WithIdZ, 'thing', async (q) => ({
      items: [{ id: 'x' }],
      hasNextPage: false,
      pageNumber: q.PageNumber,
    })).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/^unexpected thing: id/);
  });

  it('stops at the first bad item without asking for more pages', async () => {
    let asked = 0;
    const err = await listChecked(WithIdZ, 'thing', async (q) => {
      asked++;
      return { items: [{ nope: 1 }], hasNextPage: true, pageNumber: q.PageNumber };
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect(asked).toBe(1);
  });

  it('does not repeat the bad value in its message', async () => {
    const err = await listChecked(WithIdZ, 'thing', async (q) => ({
      items: [{ id: 'secret-value-123' }],
      hasNextPage: false,
      pageNumber: q.PageNumber,
    })).catch((e: unknown) => e);
    expect((err as Error).message).not.toContain('secret-value-123');
  });
});
