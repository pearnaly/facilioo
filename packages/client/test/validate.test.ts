import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { check, checkId, DocumentZ } from '../src/validate.js';

describe('check', () => {
  it('returns the data, keeping unknown fields', () => {
    const doc = check(DocumentZ, { id: 1, fileId: 2, title: 't', extra: true }, 'document');
    expect(doc).toMatchObject({ id: 1, fileId: 2, extra: true });
  });

  it('throws SCHEMA_MISMATCH naming the field', () => {
    expect(() => check(DocumentZ, { id: 1 }, 'document')).toThrow(/unexpected document: fileId/);
    expect(() => check(z.object({ a: z.string() }), {}, 'thing')).toThrow(
      expect.objectContaining({ code: 'SCHEMA_MISMATCH' }),
    );
  });

  it('names a nested field with its full path', () => {
    expect(() =>
      check(z.object({ items: z.array(z.number()) }), { items: [1, 'x'] }, 'list'),
    ).toThrow(/unexpected list: items\.1:/);
  });

  it('names the root when the value itself is wrong', () => {
    expect(() => check(DocumentZ, 'nope', 'document')).toThrow(/unexpected document: \(root\):/);
  });
});

describe('checkId', () => {
  it.each([1, 7, 101, Number.MAX_SAFE_INTEGER])('accepts %s', (id) => {
    expect(() => checkId(id)).not.toThrow();
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '..',
    '7',
    '',
    null,
    undefined,
    {},
  ])('refuses %j as INVALID_INPUT', (id) => {
    expect(() => checkId(id as number)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('says which kind of id it was, and never repeats the value', () => {
    expect(() => checkId('../auth/login' as unknown as number, 'file id')).toThrow(/file id/);
    expect(() => checkId('../auth/login' as unknown as number, 'file id')).not.toThrow(/auth/);
  });
});
