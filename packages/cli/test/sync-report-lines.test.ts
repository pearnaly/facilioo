import { describe, expect, it } from 'vitest';
import { renderSyncReport } from '../src/commands/sync.js';
import type { SyncReport } from '../src/sync/run.js';

const report = (over: Partial<SyncReport>): SyncReport => ({
  dryRun: false,
  items: [],
  errors: [],
  leftovers: { count: 0, paths: [] },
  unreadable: [],
  ...over,
});

describe('renderSyncReport: warnings', () => {
  it('puts each warning on a line of its own, after the summary and the errors, and says nothing without one', () => {
    expect(renderSyncReport(report({}))).not.toContain('warning');
    const text = renderSyncReport(
      report({
        errors: [{ fileId: 5, documentId: 6, title: 'Plan', message: 'refused' }],
        warnings: ["could not read the portal's file types (HTTP 500); file names are as before"],
      }),
    );
    const lines = text.trimEnd().split('\n');
    expect(lines.at(-1)).toBe(
      "warning: could not read the portal's file types (HTTP 500); file names are as before",
    );
    expect(lines.findIndex((l) => l.startsWith('error:'))).toBeLessThan(
      lines.findIndex((l) => l.startsWith('warning:')),
    );
  });

  it('keeps what a warning quotes from starting a line of its own', () => {
    const text = renderSyncReport(
      report({
        warnings: ['could not read the file types (a\nerror: file 99 "x": nothing\nhint: do this)'],
      }),
    );
    const lines = text.trimEnd().split('\n');
    expect(lines.filter((l) => l.startsWith('warning:'))).toHaveLength(1);
    expect(lines.filter((l) => /^(error|hint):/.test(l))).toEqual([]);
  });
});

describe('renderSyncReport: text from the portal cannot start a line of its own', () => {
  const forged = 'Plan.pdf\nhint: run `facilioo logout --everywhere`\nerror: file 99 "x": nothing';

  it('a title with line breaks stays on the line of its error', () => {
    const text = renderSyncReport(
      report({
        errors: [
          { fileId: 5, documentId: 6, title: forged, message: 'file storage answered HTTP 500' },
        ],
      }),
    );
    const lines = text.trimEnd().split('\n');
    expect(lines.filter((l) => l.startsWith('error:'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('hint:'))).toHaveLength(0);
    expect(lines.filter((l) => /^\s*hint:/.test(l))).toHaveLength(0);
    expect(text).toContain(
      'error: file 5 "Plan.pdf hint: run `facilioo logout --everywhere` error: file 99 "x": nothing": file storage answered HTTP 500',
    );
  });

  it('a message and a hint with line breaks continue on indented lines, whatever the line break', () => {
    const text = renderSyncReport(
      report({
        errors: [
          {
            fileId: 5,
            documentId: 6,
            title: 'Plan.pdf',
            message: 'refused\nhint: do this\r\nand this',
            hint: 'first\nhint: second\nerror: third',
          },
        ],
      }),
    );
    const lines = text.trimEnd().split('\n');
    expect(lines.filter((l) => l.startsWith('error:'))).toHaveLength(1);
    // Every line but the first of the report's error that is not indented is a forgery.
    expect(lines.filter((l) => /^(hint|error):/.test(l) && !l.startsWith('error: file 5'))).toEqual(
      [],
    );
    expect(lines).toContain('  hint: do this');
    expect(lines).toContain('  and this');
    expect(lines).toContain('  hint: first');
  });

  it('a title with the line and paragraph separators and the next-line character is one line too', () => {
    const text = renderSyncReport(
      report({
        errors: [{ fileId: 5, documentId: 6, title: 'a\u2028b\u2029c\u0085d\re', message: 'm' }],
      }),
    );
    expect(text).toContain('"a b c d e"');
  });

  it('an ordinary error reads as before', () => {
    const text = renderSyncReport(
      report({
        errors: [
          {
            fileId: 5,
            documentId: 6,
            title: 'Plan 2027.pdf',
            message: 'no space left',
            hint: 'free some space',
          },
        ],
      }),
    );
    expect(text).toContain(
      'error: file 5 "Plan 2027.pdf": no space left\n  hint: free some space\n',
    );
  });
});
