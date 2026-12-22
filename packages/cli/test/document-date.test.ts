import type { DocumentRead } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { day } from '../src/output.js';
import { documentDate, type CollectedDocument } from '../src/sync/collect.js';
import { renderFilename } from '../src/sync/layout.js';

const doc = (
  date: string | null | undefined,
  created: string | null | undefined,
): CollectedDocument => ({
  doc: { id: 1, fileId: 9, title: 'Plan', date, created } as DocumentRead,
  property: undefined,
  unitId: undefined,
  groupPath: [],
});

describe('documentDate: what a document is dated, for the display and for the file name', () => {
  it('is its own date, else when it was created', () => {
    expect(documentDate(doc('2026-12-01T10:00:00Z', '2026-12-05T10:00:00Z'))).toBe(
      '2026-12-01T10:00:00Z',
    );
    expect(documentDate(doc(null, '2026-12-05T10:00:00Z'))).toBe('2026-12-05T10:00:00Z');
    expect(documentDate(doc(undefined, '2026-12-05T10:00:00Z'))).toBe('2026-12-05T10:00:00Z');
    expect(documentDate(doc(null, null))).toBeNull();
    expect(documentDate(doc(undefined, undefined))).toBeUndefined();
  });

  it('keeps a date that cannot be read as it is: a display shows no day, and does not borrow the creation day', () => {
    expect(documentDate(doc('garbage', '2026-12-05T10:00:00Z'))).toBe('garbage');
    expect(documentDate(doc('', '2026-12-05T10:00:00Z'))).toBe('');
    expect(day(documentDate(doc('garbage', '2026-12-05T10:00:00Z')))).toBe('');
  });

  describe('for a name, which needs a day', () => {
    const named = { needsReadableDay: true };

    it('falls back to the creation date when the own date is missing or is no date', () => {
      expect(documentDate(doc('2026-12-01T10:00:00Z', '2026-12-05T10:00:00Z'), named)).toBe(
        '2026-12-01T10:00:00Z',
      );
      expect(documentDate(doc(null, '2026-12-05T10:00:00Z'), named)).toBe('2026-12-05T10:00:00Z');
      expect(documentDate(doc('garbage', '2026-12-05T10:00:00Z'), named)).toBe(
        '2026-12-05T10:00:00Z',
      );
      expect(documentDate(doc('', '2026-12-05T10:00:00Z'), named)).toBe('2026-12-05T10:00:00Z');
      expect(day(documentDate(doc('garbage', 'also garbage'), named))).toBe('');
    });

    it('is what {date} of a file name is made of: the day, or "undated"', () => {
      const name = (d: CollectedDocument) => renderFilename('{date} {title}{ext}', d, 'plan.pdf');
      expect(name(doc('2026-12-01T10:00:00Z', '2026-12-05T10:00:00Z'))).toBe('2026-12-01 Plan.pdf');
      expect(name(doc('garbage', '2026-12-05T10:00:00Z'))).toBe('2026-12-05 Plan.pdf');
      expect(name(doc(null, null))).toBe('undated Plan.pdf');
      expect(name(doc('garbage', 'garbage'))).toBe('undated Plan.pdf');
    });
  });
});
