import { FaciliooError, type FaciliooClient } from '@pearnaly/facilioo';
import { describe, expect, it, vi } from 'vitest';
import { CliError } from '../src/errors.js';
import {
  extensionOf,
  FileTypeLookup,
  fileTypeExtensions,
  hasRealExtension,
  nameWithExtension,
  resolveExtension,
  stripExtension,
} from '../src/file-types.js';
import { renderFilename } from '../src/sync/layout.js';
import type { CollectedDocument } from '../src/sync/collect.js';

const TYPES = fileTypeExtensions([
  { id: 1, fileExtension: 'pdf' },
  { id: 2, fileExtension: 'xlsx' },
  { id: 3, fileExtension: 'DOCX' },
  { id: 4, fileExtension: 'emlx' },
  { id: 5, fileExtension: 'jpg' },
  { id: 6, fileExtension: 'hta' },
]);

describe('fileTypeExtensions', () => {
  it('maps the id of each type to its extension in lower case, without a dot', () => {
    expect([...TYPES]).toEqual([
      [1, 'pdf'],
      [2, 'xlsx'],
      [3, 'docx'],
      [4, 'emlx'],
      [5, 'jpg'],
      [6, 'hta'],
    ]);
  });

  it('takes one leading dot off an extension: ".pdf" counts as "pdf"', () => {
    const types = fileTypeExtensions([
      { id: 1, fileExtension: '.pdf' },
      { id: 2, fileExtension: ' .DOCX ' },
      { id: 3, fileExtension: '..pdf' },
      { id: 4, fileExtension: '.' },
    ]);
    expect([...types]).toEqual([
      [1, 'pdf'],
      [2, 'docx'],
    ]);
  });

  it('leaves out a type that names no extension a file name could end in', () => {
    const types = fileTypeExtensions([
      { id: 1, fileExtension: '' },
      { id: 2, fileExtension: '   ' },
      { id: 3, fileExtension: null },
      { id: 4, fileExtension: undefined },
      { id: 5, fileExtension: 'tar.gz' },
      { id: 6, fileExtension: '../x' },
      { id: 7, fileExtension: 'a'.repeat(11) },
      { id: 8, fileExtension: ' pdf ' },
    ]);
    expect([...types]).toEqual([[8, 'pdf']]);
  });
});

describe('resolveExtension', () => {
  it('takes the extension of the file type when the name has none (what the newest files of a live portal are like)', () => {
    expect(resolveExtension('Muster - Hausordnung 2031-2033', 1, TYPES)).toBe('.pdf');
    expect(resolveExtension('Musterbeschluss 7 - Hausordnung', 1, TYPES)).toBe('.pdf');
  });

  it('takes it when the name ends in something that is no extension: ".09", or a long one that only looks like one', () => {
    expect(resolveExtension('2031-04-05-Musterschreiben01.09', 1, TYPES)).toBe('.pdf');
    expect(resolveExtension('Musterprotokoll 01.09', 3, TYPES)).toBe('.docx'); // lower case, whatever the portal wrote
  });

  it('takes it when the extension of the name is not a real one (not on the allowlist), and the allowlist runs after', () => {
    expect(resolveExtension('Muster.hta', 1, TYPES)).toBe('.pdf'); // becomes Muster.hta.pdf
    expect(resolveExtension('Muster', 4, TYPES)).toBe('.emlx'); // a type that is not on the allowlist is marked later
  });

  it('keeps the real extension of the name, in lower case, whatever the type says (the types are not even needed)', () => {
    expect(resolveExtension('scan.jpg', 1, TYPES)).toBe('.jpg');
    expect(resolveExtension('Foto.jpeg', 5, TYPES)).toBe('.jpeg'); // not "Foto.jpeg.jpg"
    expect(resolveExtension('Plan.PDF', 1, TYPES)).toBe('.pdf');
    expect(resolveExtension('Plan.pdf', 3, TYPES)).toBe('.pdf');
    expect(resolveExtension('Plan.PDF', 1, undefined)).toBe('.pdf');
    expect(resolveExtension('Plan.pdf', 99, TYPES)).toBe('.pdf');
  });

  it('falls back to the extension of the name for a type that is not known, for no type, and for no list of types', () => {
    expect(resolveExtension('Tabelle.XLSX', 99, TYPES)).toBe('.xlsx');
    expect(resolveExtension('Tabelle.xlsx', null, TYPES)).toBe('.xlsx');
    expect(resolveExtension('Tabelle.xlsx', undefined, TYPES)).toBe('.xlsx');
    expect(resolveExtension('Tabelle.xlsx', 1, undefined)).toBe('.xlsx');
    expect(resolveExtension('Tabelle', 99, TYPES)).toBe('');
    expect(resolveExtension('Musterprotokoll 01.09', 99, TYPES)).toBe('.09'); // as before the types were used, which is why a known type is better
    expect(resolveExtension('Muster.hta', 99, TYPES)).toBe('.hta');
    expect(resolveExtension('Muster.hta', null, undefined)).toBe('.hta');
    expect(resolveExtension(null, 99, TYPES)).toBe('');
    expect(resolveExtension(undefined, null, undefined)).toBe('');
  });
});

describe('hasRealExtension', () => {
  it('is true for an extension on the allowlist, in any case, and false for anything else', () => {
    expect(hasRealExtension('a.PDF')).toBe(true);
    expect(hasRealExtension('a.jpeg')).toBe(true);
    expect(hasRealExtension('Foto.jpeg.jpg')).toBe(true);
    expect(hasRealExtension('a.hta')).toBe(false);
    expect(hasRealExtension('a.emlx')).toBe(false);
    expect(hasRealExtension('Musterprotokoll 01.09')).toBe(false);
    expect(hasRealExtension('a')).toBe(false);
    expect(hasRealExtension('')).toBe(false);
    expect(hasRealExtension(null)).toBe(false);
  });
});

describe('stripExtension and nameWithExtension', () => {
  it('strips an extension that is the given one, in any case, and nothing else', () => {
    expect(stripExtension('Plan.PDF', '.pdf')).toBe('Plan');
    expect(stripExtension('Plan.pdf', '.pdf')).toBe('Plan');
    expect(stripExtension('Musterprotokoll 01.09', '.pdf')).toBe('Musterprotokoll 01.09'); // not the extension in question: the whole name is the title
    expect(stripExtension('Plan.pdf', '.docx')).toBe('Plan.pdf');
    expect(stripExtension('Plan.pdf', '')).toBe('Plan.pdf');
    expect(stripExtension('.pdf', '.pdf')).toBe('');
    expect(stripExtension('Plan', '.pdf')).toBe('Plan');
  });

  it('puts the extension at the end of a name that does not end in it, and leaves one that does as it is, in its own case', () => {
    expect(nameWithExtension('Muster - Hausordnung', '.pdf')).toBe('Muster - Hausordnung.pdf');
    expect(nameWithExtension('Musterprotokoll 01.09', '.pdf')).toBe('Musterprotokoll 01.09.pdf');
    expect(nameWithExtension('Setup.PDF', '.pdf')).toBe('Setup.PDF');
    expect(nameWithExtension('Setup.hta', '.pdf')).toBe('Setup.hta.pdf');
    expect(nameWithExtension('Setup.hta', '')).toBe('Setup.hta');
  });
});

describe('extensionOf', () => {
  it('is the lower-case extension as sanitizeSegment recognises one, and empty without', () => {
    expect(extensionOf('a.PDF')).toBe('.pdf');
    expect(extensionOf('noext')).toBe('');
    expect(extensionOf(null)).toBe('');
  });
});

describe('renderFilename with the extension of a file type', () => {
  const doc = (title: string | null) =>
    ({
      doc: { id: 1, fileId: 9, title, date: '2026-01-02T00:00:00' },
      property: undefined,
      unitId: undefined,
      groupPath: [],
    }) as unknown as CollectedDocument;

  it('uses the extension it is given, and strips only that one from the name when the name is the title', () => {
    const t = '{date} {title}{ext}';
    expect(renderFilename(t, doc(null), 'Muster - Hausordnung 2031-2033', '.pdf')).toBe(
      '2026-01-02 Muster - Hausordnung 2031-2033.pdf',
    );
    expect(renderFilename(t, doc(null), '2031-04-05-Musterschreiben01.09', '.pdf')).toBe(
      '2026-01-02 2031-04-05-Musterschreiben01.09.pdf', // not "….09.09_"
    );
    expect(renderFilename(t, doc(null), 'Plan.PDF', '.pdf')).toBe('2026-01-02 Plan.pdf');
    expect(renderFilename(t, doc(null), 'Foto.jpeg', '.jpeg')).toBe('2026-01-02 Foto.jpeg'); // not "Foto.jpeg.jpg"
    expect(renderFilename(t, doc(null), 'x.hta', '.pdf')).toBe('2026-01-02 x.hta.pdf'); // not a real extension: it stays in the title
    expect(renderFilename(t, doc('Titel'), 'x', '.pdf')).toBe('2026-01-02 Titel.pdf');
  });

  it('still takes the extension from the name when it is given none, and an empty one means no extension', () => {
    const t = '{date} {title}{ext}';
    expect(renderFilename(t, doc(null), 'scan 7.PDF')).toBe('2026-01-02 scan 7.pdf');
    expect(renderFilename(t, doc(null), 'scan 7.PDF', undefined)).toBe('2026-01-02 scan 7.pdf');
    expect(renderFilename(t, doc(null), 'x.hta')).toBe('2026-01-02 x.hta_'); // the allowlist, as before the types were used
    expect(renderFilename(t, doc(null), 'Plan', '')).toBe('2026-01-02 Plan'); // none of the type, none of the name
    expect(renderFilename(t, doc(null), null, '.pdf')).toBe('2026-01-02 document-1.pdf');
  });

  it('still marks an extension of a type that is not on the allowlist', () => {
    expect(renderFilename('{date} {title}{ext}', doc('Rundmail'), 'x', '.emlx')).toBe(
      '2026-01-02 Rundmail.emlx_',
    );
  });
});

describe('FileTypeLookup', () => {
  const clientOf = (fileTypes: () => Promise<unknown>) =>
    ({ documents: { fileTypes: vi.fn(fileTypes) } }) as unknown as FaciliooClient & {
      documents: { fileTypes: ReturnType<typeof vi.fn> };
    };
  const list = () =>
    Promise.resolve([
      { id: 1, fileExtension: 'pdf' },
      { id: 5, fileExtension: '.jpg' },
    ]);

  it('asks the portal once, at the first need, and not at all before', async () => {
    const client = clientOf(list);
    const lookup = new FileTypeLookup(client, () => undefined);
    expect(client.documents.fileTypes).not.toHaveBeenCalled();
    expect(await lookup.extensionFor('a', 1)).toBe('.pdf');
    expect(await lookup.extensionFor('b', 1)).toBe('.pdf');
    expect(await lookup.extensionFor('c', 5)).toBe('.jpg'); // a type with a leading dot is the same as one without
    expect(await lookup.extensionFor('c.docx', 7)).toBe('.docx');
    expect(client.documents.fileTypes).toHaveBeenCalledTimes(1);
  });

  it('asks at the same time only once, too', async () => {
    const client = clientOf(list);
    const lookup = new FileTypeLookup(client, () => undefined);
    await Promise.all([lookup.extensionFor('a', 1), lookup.extensionFor('b', 1)]);
    expect(client.documents.fileTypes).toHaveBeenCalledTimes(1);
  });

  it('does not ask for a file that has no type: its name is all there is', async () => {
    const client = clientOf(list);
    const lookup = new FileTypeLookup(client, () => undefined);
    expect(await lookup.extensionFor('a.PDF', null)).toBe('.pdf');
    expect(await lookup.extensionFor('a', null)).toBe('');
    expect(await lookup.extensionFor('a.hta', undefined)).toBe('.hta');
    expect(client.documents.fileTypes).not.toHaveBeenCalled();
  });

  it('does not ask for a file whose name has a real extension, with a type or without: the type would not be used', async () => {
    const client = clientOf(list);
    const lookup = new FileTypeLookup(client, () => undefined);
    expect(await lookup.extensionFor('Plan.PDF', 1)).toBe('.pdf');
    expect(await lookup.extensionFor('Foto.jpeg', 5)).toBe('.jpeg');
    expect(await lookup.extensionFor('Foto.jpeg.jpg', 5)).toBe('.jpg');
    expect(await lookup.extensionFor('Tabelle.xlsx', 99)).toBe('.xlsx');
    expect(client.documents.fileTypes).not.toHaveBeenCalled();
    // ... and asks for the first file that needs it: no extension, a pseudo extension, or one that is not a real one
    expect(await lookup.extensionFor('Musterschreiben01.09', 1)).toBe('.pdf');
    expect(await lookup.extensionFor('Setup.hta', 1)).toBe('.pdf');
    expect(client.documents.fileTypes).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['FORBIDDEN', 403],
    ['NOT_FOUND', 404],
    ['HTTP_ERROR', 500],
    ['HTTP_ERROR', 501],
    ['HTTP_ERROR', 410], // gone: the portal does not have them, like a 404
    ['SCHEMA_MISMATCH', undefined],
  ] as const)(
    'goes on with the names as they are when the portal answers %s (%s), says so once, and does not ask again',
    async (code, status) => {
      const client = clientOf(() =>
        Promise.reject(new FaciliooError(code, 'something about the portal', { status })),
      );
      const warn = vi.fn();
      const lookup = new FileTypeLookup(client, warn);
      expect(await lookup.extensionFor('Musterprotokoll 01.09', 1)).toBe('.09');
      expect(await lookup.extensionFor('Setup.hta', 1)).toBe('.hta');
      expect(await lookup.extensionFor('Plan', 1)).toBe('');
      expect(client.documents.fileTypes).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('something about the portal');
      expect(warn.mock.calls[0]![0]).toMatch(/file types/);
    },
  );

  it.each([
    ['AUTH_REQUIRED', undefined],
    ['AUTH_FAILED', undefined],
    ['RATE_LIMITED', 429],
    // a request that got no answer is a moment, not a portal that will not tell: a name made without an extension would be recorded and never renamed
    ['NETWORK', undefined],
    ['HTTP_ERROR', 408],
    ['HTTP_ERROR', 400],
    ['HTTP_ERROR', undefined],
    ['UNEXPECTED', undefined],
  ] as const)(
    'does not swallow %s (%s): a login that is gone, a portal that asks to wait or that cannot be reached, and any other failure, end the work like any other request',
    async (code, status) => {
      const failure = new FaciliooError(code, 'login, limit or connection', { status });
      const warn = vi.fn();
      const lookup = new FileTypeLookup(
        clientOf(() => Promise.reject(failure)),
        warn,
      );
      await expect(lookup.extensionFor('a', 1)).rejects.toBe(failure);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([502, 503, 504, 599])(
    'stops on a gateway error (HTTP %s) as a portal that cannot be reached (exit 2, with a hint), and says nothing of file types that will not come',
    async (status) => {
      const failure = new FaciliooError('HTTP_ERROR', 'Bad Gateway from the proxy', { status });
      const warn = vi.fn();
      const lookup = new FileTypeLookup(
        clientOf(() => Promise.reject(failure)),
        warn,
      );
      const thrown = (await lookup.extensionFor('a', 1).catch((e: unknown) => e)) as CliError;
      expect(thrown).toBeInstanceOf(CliError);
      expect(thrown.exitCode).toBe(2);
      expect(thrown.message).toMatch(/file types/);
      expect(thrown.message).toContain('Bad Gateway from the proxy');
      expect(thrown.hint).toMatch(/try again later/);
      expect(thrown.cause).toBe(failure);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a connection that fails', () => new FaciliooError('NETWORK', 'no answer', {})],
    ['a gateway error', () => new FaciliooError('HTTP_ERROR', 'down', { status: 503 })],
    [
      'a request the portal refuses for that file',
      () => new FaciliooError('HTTP_ERROR', 'no', { status: 408 }),
    ],
    ['a bug', () => new TypeError('our own mistake')],
  ] as const)(
    'does not keep the failure of %s: the next file asks again',
    async (_what, failure) => {
      let answers = 0;
      const client = clientOf(() => (++answers === 1 ? Promise.reject(failure()) : list()));
      const warn = vi.fn();
      const lookup = new FileTypeLookup(client, warn);
      await expect(lookup.extensionFor('a', 1)).rejects.toBeDefined();
      expect(await lookup.extensionFor('b', 1)).toBe('.pdf');
      expect(await lookup.extensionFor('c', 1)).toBe('.pdf');
      expect(client.documents.fileTypes).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  describe('a failure that only the request is about is not asked for again and again', () => {
    const failing = (status?: number, code: 'HTTP_ERROR' | 'UNEXPECTED' = 'HTTP_ERROR') =>
      new FaciliooError(code, `failure ${status ?? code}`, { status });

    it.each([
      ['HTTP_ERROR', 400],
      ['HTTP_ERROR', 405],
      ['HTTP_ERROR', 408],
      ['HTTP_ERROR', 409],
      ['HTTP_ERROR', 422],
      ['UNEXPECTED', undefined],
    ] as const)(
      'keeps the last of three failures in a row (%s %s) for the rest of its life, and does not ask again',
      async (code, status) => {
        const failures = [1, 2, 3, 4].map(
          (n) => new FaciliooError(code, `failure ${n}`, { status }),
        );
        let n = 0;
        const client = clientOf(() => Promise.reject(failures[n++]));
        const warn = vi.fn();
        const lookup = new FileTypeLookup(client, warn);
        await expect(lookup.extensionFor('a', 1)).rejects.toBe(failures[0]);
        await expect(lookup.extensionFor('b', 1)).rejects.toBe(failures[1]);
        expect(client.documents.fileTypes).toHaveBeenCalledTimes(2);
        await expect(lookup.extensionFor('c', 1)).rejects.toBe(failures[2]);
        // from here on the third one is what every file that needs the types gets, and the portal is not asked
        await expect(lookup.extensionFor('d', 1)).rejects.toBe(failures[2]);
        await expect(lookup.extensionFor('e', 1)).rejects.toBe(failures[2]);
        expect(client.documents.fileTypes).toHaveBeenCalledTimes(3);
        // a file that does not need the types is not touched by it
        expect(await lookup.extensionFor('f.pdf', 1)).toBe('.pdf');
        expect(await lookup.extensionFor('g', null)).toBe('');
        expect(warn).not.toHaveBeenCalled();
      },
    );

    it('counts failures in a row: a success in between starts the count again', async () => {
      // two failures, then an answer: the types are known and kept, so the count that ended with it is of no more use
      const answers = [failing(408), failing(408), undefined];
      let n = 0;
      const client = clientOf(() => {
        const next = answers[n++];
        return next ? Promise.reject(next) : list();
      });
      const lookup = new FileTypeLookup(client, () => undefined);
      await expect(lookup.extensionFor('a', 1)).rejects.toBeDefined();
      await expect(lookup.extensionFor('b', 1)).rejects.toBeDefined();
      expect(await lookup.extensionFor('c', 1)).toBe('.pdf');
      expect(await lookup.extensionFor('d', 1)).toBe('.pdf');
      expect(client.documents.fileTypes).toHaveBeenCalledTimes(3);
    });

    it('does not count a gateway error that came between, which is another kind of failure', async () => {
      const answers = [
        failing(408),
        failing(408),
        failing(503),
        failing(408),
        failing(408),
        undefined,
      ];
      let n = 0;
      const client = clientOf(() => {
        const next = answers[n++];
        return next ? Promise.reject(next) : list();
      });
      const lookup = new FileTypeLookup(client, () => undefined);
      for (const name of ['a', 'b', 'c', 'd', 'e']) {
        await expect(lookup.extensionFor(name, 1)).rejects.toBeDefined();
      }
      expect(await lookup.extensionFor('f', 1)).toBe('.pdf'); // the sixth was asked: the count was started again by the 503
      expect(client.documents.fileTypes).toHaveBeenCalledTimes(6);
    });
  });

  it('does not swallow what is not an error of the portal (a bug)', async () => {
    const bug = new TypeError('our own mistake');
    const lookup = new FileTypeLookup(
      clientOf(() => Promise.reject(bug)),
      () => undefined,
    );
    await expect(lookup.extensionFor('a', 1)).rejects.toBe(bug);
  });
});
