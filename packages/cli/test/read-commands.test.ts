import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeApi, json, page } from '../../client/test/helpers.js';
import { DOCUMENT_WRITE, writeFileAtomic } from '../src/atomic.js';
import { webMarkPath } from '../src/web-mark.js';
import { documentPortal, seedLogin } from './fixtures.js';
import { harness } from './harness.js';
import { FILE_TYPES } from './sync-helpers.js';

// The real writeFileAtomic, unless a test makes it fail the way the file system does.
vi.mock('../src/atomic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/atomic.js')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});

afterEach(() => {
  vi.mocked(writeFileAtomic).mockReset(); // back to calling through
});

/** What Node throws when the file system refuses: an Error with a code. */
const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), {
    code,
    syscall: 'rename',
  });

async function run(fake: FakeApi) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  vi.mocked(writeFileAtomic).mockClear(); // setting up the profile wrote the config through it
  return h;
}

/**
 * A portal with one downloadable file (900). `filename` is what the portal calls it, `typeId` what it says the file is (left
 * out: the answer has no `typeId`). Type 1 is a PDF, 3 a Word file, 4 an `emlx` (not on the allowlist), as in `FILE_TYPES`.
 */
function filePortal(filename = 'WP 2027.pdf', typeId?: number | null): FakeApi {
  return new FakeApi()
    .on('GET', '/api/files/900', {
      id: 900,
      originalFilename: filename,
      ...(typeId !== undefined ? { typeId } : {}),
    })
    .on('GET', '/api/file-types', page(FILE_TYPES))
    .on('GET', '/api/files/900/download', { downloadUrl: 'https://storage.test/b/900' })
    .on('GET', '/b/900', () => new Response('PDFDATA'));
}

describe('read commands', () => {
  it('properties prints a table', async () => {
    const h = await run(
      new FakeApi().on(
        'GET',
        '/api/properties',
        page([
          {
            id: 101,
            tenantId: 9,
            name: 'Musterhaus',
            fullStreet: 'Musterstraße 1',
            zipCode: '12345',
            city: 'Musterstadt',
            unitsCount: 8,
          },
        ]),
      ),
    );
    expect(await h.run('properties')).toBe(0);
    expect(h.out()).toMatch(/ID\s+NAME\s+ADDRESS\s+UNITS/);
    expect(h.out()).toContain('Musterstraße 1, 12345 Musterstadt');
  });

  it('documents list shows every file once, newest first by its date, whatever order they arrived in', async () => {
    const h = await run(documentPortal());
    expect(await h.run('documents', 'list')).toBe(0);
    const rows = h
      .out()
      .trimEnd()
      .split('\n')
      .map((line) => line.split(/ {2,}/));
    expect(rows).toEqual([
      ['FILE', 'DATE', 'GROUP', 'TITLE', 'WHERE'],
      // 902 arrives after 900 and 901 and is the newest: 2026-12-15T23:00:00Z is the 16th in Berlin
      ['902', '2026-12-16', 'Abrechnungen', 'Rundschreiben', 'account'],
      ['900', '2026-11-30', 'Abrechnungen / Wirtschaftspläne', 'WP 2027', 'Musterhaus / unit 201'],
      ['901', '2026-05-02', 'Abrechnungen', 'Einzelabrechnung', 'Musterhaus / unit 201'],
      ['904', '2026-03-01', 'Sonstiges', 'Hausordnung', 'Musterhaus'],
      // assigned to another party, whose record the account cannot get: it is not on a property or a unit either
      ['905', '2026-02-20', 'Sonstiges', 'Beschlussvorlage', 'account'],
      ['903', '2026-01-10', 'Sonstiges', 'Mietvertrag', 'account'],
    ]);
  });

  it('documents list shows "unit <id>" for a document that has a unit but no property, and "account" for one that has neither', async () => {
    // the entrance of unit 201 is refused, so the unit is searched alone and its document (901) has no property
    const h = await run(documentPortal().on('GET', '/api/units/201/entrance', json(403)));
    expect(await h.run('documents', 'list')).toBe(0);
    const where = new Map(
      h
        .out()
        .trimEnd()
        .split('\n')
        .slice(1)
        .map((line) => {
          const cells = line.split(/ {2,}/);
          return [cells[0]!, cells[4]!];
        }),
    );
    expect(where.get('901')).toBe('unit 201');
    expect(where.get('900')).toBe('Musterhaus / unit 201');
    expect(where.get('904')).toBe('Musterhaus');
    expect(where.get('902')).toBe('account');
    expect(where.get('905')).toBe('account');
    h.reset();
    expect(await h.run('--json', 'documents', 'list')).toBe(0);
    const records = JSON.parse(h.out()) as {
      fileId: number;
      propertyName: string | null;
      accountUnitId: number | null;
    }[];
    expect(records.find((d) => d.fileId === 901)).toMatchObject({
      propertyName: null,
      accountUnitId: 201,
    });
  });

  it('documents list --json gives the records, in the same order, with the property and the account unit they belong to', async () => {
    const h = await run(documentPortal());
    expect(await h.run('--json', 'documents', 'list')).toBe(0);
    const records = JSON.parse(h.out()) as { fileId: number }[];
    expect(records.map((d) => d.fileId)).toEqual([902, 900, 901, 904, 905, 903]);
    expect(records[0]).toMatchObject({
      fileId: 902,
      title: 'Rundschreiben',
      groupPath: ['Abrechnungen'],
      propertyName: null,
      accountUnitId: null,
    });
    expect(records[1]).toMatchObject({
      fileId: 900,
      groupPath: ['Abrechnungen', 'Wirtschaftspläne'],
      propertyName: 'Musterhaus',
      accountUnitId: 201,
    });
    expect(records[3]).toMatchObject({
      fileId: 904,
      propertyName: 'Musterhaus',
      accountUnitId: null,
    });
  });

  it('documents list --group takes the group and the groups below it, by id or name, and no other', async () => {
    const h = await run(documentPortal());
    const files = async (...args: string[]) => {
      h.reset();
      expect(await h.run('--json', 'documents', 'list', '--group', ...args)).toBe(0);
      return (JSON.parse(h.out()) as { fileId: number }[]).map((d) => d.fileId);
    };
    // 900 is in group 2, below 1: it belongs to 1; 904, 905 and 903 are in the unrelated group 3
    expect(await files('Abrechnungen')).toEqual([902, 900, 901]);
    expect(await files('1')).toEqual([902, 900, 901]);
    expect(await files('abrechnungen')).toEqual([902, 900, 901]);
    expect(await files('Wirtschaftspläne')).toEqual([900]);
    expect(await files('2')).toEqual([900]);
    expect(await files('Sonstiges')).toEqual([904, 905, 903]);
    expect(await files('3')).toEqual([904, 905, 903]);
    expect(await files('4')).toEqual([]);
  });

  it('documents get writes the file and refuses to overwrite', async () => {
    const h = await run(filePortal());
    expect(await h.run('documents', 'get', '900')).toBe(0);
    const path = join(h.dir, 'WP 2027.pdf');
    expect(readFileSync(path, 'utf8')).toBe('PDFDATA');
    expect(await h.run('documents', 'get', '900')).toBe(4);
    expect(await h.run('documents', 'get', '900', '--force')).toBe(0);
    expect(existsSync(path)).toBe(true);
    // written atomically: no temporary file is left next to it
    expect(readdirSync(h.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('documents get puts the file inside a folder that --out names, under its own sanitised name', async () => {
    const h = await run(filePortal('Plan: 2027?.pdf'));
    mkdirSync(join(h.dir, 'out'));
    expect(await h.run('documents', 'get', '900', '--out', 'out')).toBe(0);
    const path = join(h.dir, 'out', 'Plan_ 2027_.pdf');
    expect(readFileSync(path, 'utf8')).toBe('PDFDATA');
    expect(h.out()).toContain(path);
    // the "already exists" check applies to the path inside the folder, with or without a closing separator
    expect(await h.run('documents', 'get', '900', '--out', 'out')).toBe(4);
    expect(await h.run('documents', 'get', '900', '--out', 'out/')).toBe(4);
    expect(h.err()).toContain('already exists');
    expect(await h.run('documents', 'get', '900', '--out', 'out/', '--force')).toBe(0);
    expect(readdirSync(join(h.dir, 'out'))).toEqual(['Plan_ 2027_.pdf']);
  });

  it('documents get marks a file that would open by itself with an underscore, and keeps a document type as it is', async () => {
    const h = await run(filePortal('Setup.HTA'));
    expect(await h.run('documents', 'get', '900')).toBe(0);
    expect(readFileSync(join(h.dir, 'Setup.HTA_'), 'utf8')).toBe('PDFDATA');
    expect(readdirSync(h.dir).filter((name) => /^setup/i.test(name))).toEqual(['Setup.HTA_']);
    const pdf = await run(filePortal('Setup.PDF'));
    expect(await pdf.run('documents', 'get', '900')).toBe(0);
    expect(readdirSync(pdf.dir).filter((name) => /^setup/i.test(name))).toEqual(['Setup.PDF']);
  });

  it('documents get leaves a name that the person gave with --out as it is: that is their choice', async () => {
    const h = await run(filePortal('Setup.hta'));
    expect(await h.run('documents', 'get', '900', '--out', 'mine.hta')).toBe(0);
    expect(readFileSync(join(h.dir, 'mine.hta'), 'utf8')).toBe('PDFDATA');
  });

  it('documents get refuses a --out that ends in a separator and is not a folder yet, before it downloads', async () => {
    const fake = filePortal();
    const h = await run(fake);
    for (const out of ['nothere/', 'nothere\\']) {
      h.reset();
      expect(await h.run('documents', 'get', '900', '--out', out)).toBe(4);
      expect(h.err()).toContain('not an existing folder');
    }
    expect(existsSync(join(h.dir, 'nothere'))).toBe(false);
    expect(fake.callsTo('GET', '/api/files/900/download')).toEqual([]);
    // a plain file where the folder should be is no folder either
    writeFileSync(join(h.dir, 'plain'), 'x');
    expect(await h.run('documents', 'get', '900', '--out', 'plain/')).toBe(4);
  });

  it('documents get refuses an existing --out file before it downloads, and --force overwrites it', async () => {
    const fake = filePortal();
    const h = await run(fake);
    writeFileSync(join(h.dir, 'mine.pdf'), 'KEEP');
    expect(await h.run('documents', 'get', '900', '--out', 'mine.pdf')).toBe(4);
    expect(fake.callsTo('GET', '/api/files/900/download')).toEqual([]);
    expect(readFileSync(join(h.dir, 'mine.pdf'), 'utf8')).toBe('KEEP');
    expect(await h.run('documents', 'get', '900', '--out', 'mine.pdf', '--force')).toBe(0);
    expect(readFileSync(join(h.dir, 'mine.pdf'), 'utf8')).toBe('PDFDATA');
  });

  it('documents get never lets the portal choose a path: a hostile file name is made safe', async () => {
    const h = await run(filePortal('../evil.pdf'));
    expect(await h.run('documents', 'get', '900')).toBe(0);
    expect(readFileSync(join(h.dir, '___evil.pdf'), 'utf8')).toBe('PDFDATA');
    expect(existsSync(join(h.dir, '..', 'evil.pdf'))).toBe(false);
  });

  describe('documents get: the extension of a name comes from the file type', () => {
    const typeRequests = (fake: FakeApi) => fake.callsTo('GET', '/api/file-types').length;
    /** The files in the working folder (not the folders of the profile). */
    const names = (dir: string) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name);

    it.each([
      // what the portal calls the file, its type, the name it gets
      ['Muster - Hausordnung 2031-2033', 1, 'Muster - Hausordnung 2031-2033.pdf'], // no extension: the type's
      ['Musterbeschluss 7 - Hausordnung', 1, 'Musterbeschluss 7 - Hausordnung.pdf'],
      ['2031-04-05-Musterschreiben01.09', 1, '2031-04-05-Musterschreiben01.09.pdf'], // not "….09_"
      ['Musterprotokoll 01.09', 3, 'Musterprotokoll 01.09.docx'], // the type's extension in lower case
      ['', 1, 'file-900.pdf'], // the portal has no name for it
      ['Rundmail', 4, 'Rundmail.emlx_'], // not an allowed extension, but it is what the type says
      ['Muster.hta', 1, 'Muster.hta.pdf'], // an extension that is not a real one: the type's goes after it
    ] as const)('names %j (type %i) %j', async (name, typeId, expected) => {
      const fake = filePortal(name, typeId);
      const h = await run(fake);
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(readFileSync(join(h.dir, expected), 'utf8')).toBe('PDFDATA');
      expect(names(h.dir)).toEqual([expected]);
      expect(h.err()).toBe('');
      expect(typeRequests(fake)).toBe(1);
    });

    it.each([
      ['Setup.PDF', 1, 'Setup.PDF'], // the name's own case stays
      ['WP 2027.pdf', 1, 'WP 2027.pdf'],
      ['Foto.jpeg', 6, 'Foto.jpeg'], // a type that says jpg does not make it "Foto.jpeg.jpg"
      ['Anhang.jpg', 1, 'Anhang.jpg'], // a real extension is not overruled by another type
      ['Tabelle.xlsx', 99, 'Tabelle.xlsx'], // a type that is not in the list
      ['Tabelle.xlsx', null, 'Tabelle.xlsx'], // no type
      ['Tabelle.xlsx', undefined, 'Tabelle.xlsx'], // the portal's answer has no typeId
    ] as const)(
      'keeps %j (type %s) as it is, and does not ask for the types: its extension is a real one',
      async (name, typeId, expected) => {
        const fake = filePortal(name, typeId);
        const h = await run(fake);
        expect(await h.run('documents', 'get', '900')).toBe(0);
        expect(names(h.dir)).toEqual([expected]);
        expect(typeRequests(fake)).toBe(0);
      },
    );

    it('leaves a name with no extension as it is when the type is not known or has none', async () => {
      for (const [name, typeId, expected] of [
        ['Notiz', 5, 'Notiz'], // a type with no extension: the name is all there is
        ['Notiz', 99, 'Notiz'], // a type that is not in the list
      ] as const) {
        const h = await run(filePortal(name, typeId));
        expect(await h.run('documents', 'get', '900'), name).toBe(0);
        expect(names(h.dir), name).toEqual([expected]);
      }
    });

    it('puts the extension on a name in a folder that --out names, too', async () => {
      const h = await run(filePortal('Musterprotokoll 01.09', 1));
      mkdirSync(join(h.dir, 'out'));
      expect(await h.run('documents', 'get', '900', '--out', 'out')).toBe(0);
      expect(readdirSync(join(h.dir, 'out'))).toEqual(['Musterprotokoll 01.09.pdf']);
    });

    it('does not ask for the types when the person names the file: the name is theirs', async () => {
      const fake = filePortal('Musterprotokoll 01.09', 1);
      const h = await run(fake);
      expect(await h.run('documents', 'get', '900', '--out', 'mine')).toBe(0);
      expect(readFileSync(join(h.dir, 'mine'), 'utf8')).toBe('PDFDATA');
      expect(typeRequests(fake)).toBe(0);
    });

    it('does not ask for the types of a file that has none', async () => {
      const fake = filePortal('Plan.pdf');
      const h = await run(fake);
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(typeRequests(fake)).toBe(0);
    });

    it.each([
      ['refuses it (403)', () => json(403)],
      ['has an error (500)', () => json(500)],
      ['does not know the request (501)', () => json(501)],
    ])(
      'names the file as it did before, and says so on stderr, when the portal %s',
      async (_what, answer) => {
        const fake = filePortal('Musterprotokoll 01.09', 1).on('GET', '/api/file-types', answer);
        const h = await run(fake);
        expect(await h.run('documents', 'get', '900')).toBe(0);
        expect(names(h.dir)).toEqual(['Musterprotokoll 01.09_']); // the name as it was: ".09" is its extension, and not an allowed one
        expect(h.err()).toMatch(/^warning: could not read the portal's file types \(/);
        expect(h.err().trimEnd().split('\n')).toHaveLength(1);
        expect(h.out()).toContain('wrote ');
        expect(typeRequests(fake)).toBe(1);
      },
    );

    it('fails like any other request when the portal cannot be reached (exit 2), and writes nothing: a name without its extension would be a name that stays', async () => {
      const fake = filePortal('Musterprotokoll 01.09', 1).on('GET', '/api/file-types', () => {
        throw new TypeError('fetch failed');
      });
      const h = await run(fake);
      expect(await h.run('documents', 'get', '900')).toBe(2);
      expect(h.err()).toContain('GET /api/file-types');
      expect(h.err()).not.toContain('warning');
      expect(names(h.dir)).toEqual([]);
      expect(typeRequests(fake)).toBe(1);
      // the next call, with the portal back, makes the name of the type
      fake.on('GET', '/api/file-types', page(FILE_TYPES));
      h.reset();
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(names(h.dir)).toEqual(['Musterprotokoll 01.09.pdf']);
    });

    it.each([502, 503, 504])(
      'fails with exit 2 and a hint when a gateway answers %s, and writes nothing: the next call asks again',
      async (status) => {
        const fake = filePortal('Musterprotokoll 01.09', 1).on(
          'GET',
          '/api/file-types',
          () => new Response('<html>error page</html>', { status }),
        );
        const h = await run(fake);
        expect(await h.run('documents', 'get', '900')).toBe(2);
        expect(h.err()).toMatch(/could not read the portal's file types/);
        expect(h.err()).toMatch(/try again later/);
        expect(h.err()).not.toContain('warning');
        expect(names(h.dir)).toEqual([]);
        expect(typeRequests(fake)).toBe(1);
        fake.on('GET', '/api/file-types', page(FILE_TYPES));
        h.reset();
        expect(await h.run('documents', 'get', '900')).toBe(0);
        expect(names(h.dir)).toEqual(['Musterprotokoll 01.09.pdf']);
      },
    );

    it('fails like any other request when the login is no good any more, and writes nothing', async () => {
      const fake = filePortal('Musterprotokoll 01.09', 1)
        .on('GET', '/api/file-types', json(401))
        .on('POST', '/api/auth/refresh', json(401));
      const h = await run(fake);
      expect(await h.run('documents', 'get', '900')).toBe(1);
      expect(h.err()).toContain('facilioo login');
      expect(names(h.dir)).toEqual([]);
    });
  });

  describe('documents get: the mark of the web', () => {
    /** The stand-in for the writer of the stream: the final names of the files it was asked to mark. */
    function marking(h: Awaited<ReturnType<typeof run>>, fail = false) {
      const marked: string[] = [];
      h.deps.markWeb = (tmp: string) => {
        marked.push(basename(tmp.replace(/\.[0-9a-f]{12}\.tmp$/, '')));
        if (fail) throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
      };
      return marked;
    }

    it.each([
      ['Vertrag.docx', 'Vertrag.docx', true],
      ['Archiv.zip', 'Archiv.zip', true],
      ['Notiz.txt', 'Notiz.txt', true],
      ['Skript.hta', 'Skript.hta_', true], // what the allowlist makes of it
      ['Plan.pdf', 'Plan.pdf', false],
      ['Foto.JPG', 'Foto.JPG', false],
      ['Scan.heic', 'Scan.heic', false],
    ])('writes %j as %j, marked: %s', async (name, written, marked) => {
      const h = await run(filePortal(name));
      const calls = marking(h);
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(calls).toEqual(marked ? [written] : []);
      expect(readFileSync(join(h.dir, written), 'utf8')).toBe('PDFDATA');
      expect(h.err()).toBe('');
    });

    it('marks a file that the person names, by the name they gave it', async () => {
      for (const [out, marked] of [
        ['mine.docx', true],
        ['mine', true],
        ['mine.pdf', false],
      ] as const) {
        const h = await run(filePortal('Vertrag.docx'));
        const calls = marking(h);
        expect(await h.run('documents', 'get', '900', '--out', out), out).toBe(0);
        expect(calls, out).toEqual(marked ? [out] : []);
      }
    });

    it('marks the new file that --force writes over an old one', async () => {
      const h = await run(filePortal('Vertrag.docx'));
      writeFileSync(join(h.dir, 'old.docx'), 'OLD');
      const calls = marking(h);
      expect(await h.run('documents', 'get', '900', '--out', 'old.docx', '--force')).toBe(0);
      expect(readFileSync(join(h.dir, 'old.docx'), 'utf8')).toBe('PDFDATA');
      expect(calls).toEqual(['old.docx']);
    });

    it('marks nothing when it writes nothing: a file that is there and no --force', async () => {
      const h = await run(filePortal('Vertrag.docx'));
      writeFileSync(join(h.dir, 'Vertrag.docx'), 'OLD');
      const calls = marking(h);
      expect(await h.run('documents', 'get', '900')).not.toBe(0);
      expect(calls).toEqual([]);
      expect(readFileSync(join(h.dir, 'Vertrag.docx'), 'utf8')).toBe('OLD');
    });

    it('writes the file all the same and warns once on stderr when the stream cannot be written', async () => {
      const h = await run(filePortal('Vertrag.docx'));
      const calls = marking(h, true);
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(calls).toHaveLength(1); // tried once, not again
      expect(readFileSync(join(h.dir, 'Vertrag.docx'), 'utf8')).toBe('PDFDATA');
      expect(h.err().trimEnd().split('\n')).toEqual([
        expect.stringMatching(/^warning: could not mark the file as coming from the internet/),
      ]);
      expect(h.out()).toContain('wrote ');
    });

    it('waits and tries again when something holds the new file, and says nothing when the lock goes away', async () => {
      const waits = vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
      try {
        const h = await run(filePortal('Vertrag.docx'));
        let tries = 0;
        h.deps.markWeb = () => {
          if ((tries += 1) < 3) throw fsError('EBUSY');
        };
        expect(await h.run('documents', 'get', '900')).toBe(0);
        expect(tries).toBe(3);
        expect(waits.mock.calls.map((c) => c[3])).toEqual(DOCUMENT_WRITE.retryDelaysMs.slice(0, 2));
        expect(h.err()).toBe('');
      } finally {
        waits.mockRestore();
      }
    });

    it('warns that the file is locked, not that the file system keeps no mark, when the lock stays', async () => {
      const waits = vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
      try {
        const h = await run(filePortal('Vertrag.docx'));
        let tries = 0;
        h.deps.markWeb = () => {
          tries += 1;
          throw fsError('EPERM');
        };
        expect(await h.run('documents', 'get', '900')).toBe(0);
        expect(tries).toBe(DOCUMENT_WRITE.retryDelaysMs.length + 1);
        expect(h.err().trimEnd().split('\n')).toEqual([
          'warning: could not mark the file as coming from the internet (the file is locked, or access to it was denied); it is written without the mark',
        ]);
        expect(readFileSync(join(h.dir, 'Vertrag.docx'), 'utf8')).toBe('PDFDATA');
      } finally {
        waits.mockRestore();
      }
    });

    it('says nothing about the mark of a PDF, which is not marked, even where the stream would fail', async () => {
      const h = await run(filePortal('Plan.pdf'));
      marking(h, true);
      expect(await h.run('documents', 'get', '900')).toBe(0);
      expect(h.err()).toBe('');
    });

    it.skipIf(process.platform !== 'win32')(
      'writes the stream on the real file system (win32 only): a Word file has it, a PDF has not',
      async () => {
        const word = await run(filePortal('Vertrag.docx'));
        expect(await word.run('documents', 'get', '900')).toBe(0);
        expect(readFileSync(webMarkPath(join(word.dir, 'Vertrag.docx')), 'utf8')).toBe(
          '[ZoneTransfer]\r\nZoneId=3\r\n',
        );
        const pdf = await run(filePortal('Plan.pdf'));
        expect(await pdf.run('documents', 'get', '900')).toBe(0);
        expect(existsSync(webMarkPath(join(pdf.dir, 'Plan.pdf')))).toBe(false);
      },
    );
  });

  it('documents get says in its help what --out does with a folder, and that it creates none', async () => {
    const h = await run(new FakeApi());
    expect(await h.run('documents', 'get', '--help')).toBe(0);
    const help = h.out().replace(/\s+/g, ' ');
    expect(help).toContain('existing folder');
    expect(help).toContain('No folder is created');
  });

  it('documents get never creates a folder: a --out in a folder that is missing is refused before it downloads', async () => {
    const fake = filePortal();
    const h = await run(fake);
    expect(await h.run('documents', 'get', '900', '--out', join('new', 'dir', 'f.pdf'))).toBe(4);
    expect(h.err()).toMatch(/folder .*dir.* does not exist/);
    expect(existsSync(join(h.dir, 'new'))).toBe(false);
    h.reset();
    // one level, with an absolute path
    expect(await h.run('documents', 'get', '900', '--out', join(h.dir, 'nothere', 'f.pdf'))).toBe(
      4,
    );
    expect(existsSync(join(h.dir, 'nothere'))).toBe(false);
    // a file where the folder should be
    writeFileSync(join(h.dir, 'plain'), 'x');
    h.reset();
    expect(await h.run('documents', 'get', '900', '--out', join('plain', 'f.pdf'))).toBe(4);
    expect(h.err()).toContain('is not a folder');
    expect(fake.callsTo('GET', '/api/files/900/download')).toEqual([]);
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    // an existing folder is fine, and so is the current one
    mkdirSync(join(h.dir, 'there'));
    expect(await h.run('documents', 'get', '900', '--out', join('there', 'f.pdf'))).toBe(0);
    expect(await h.run('documents', 'get', '900', '--out', 'g.pdf')).toBe(0);
    expect(readFileSync(join(h.dir, 'there', 'f.pdf'), 'utf8')).toBe('PDFDATA');
  });

  it('documents get refuses a target that is a folder, with or without --force', async () => {
    const h = await run(filePortal());
    mkdirSync(join(h.dir, 'WP 2027.pdf'));
    expect(await h.run('documents', 'get', '900')).toBe(4);
    expect(h.err()).toContain('is a folder');
    h.reset();
    expect(await h.run('documents', 'get', '900', '--force')).toBe(4);
    expect(h.err()).toContain('is a folder');
    expect(statSync(join(h.dir, 'WP 2027.pdf')).isDirectory()).toBe(true);
  });

  it('documents get leaves the content of an existing file alone when the default name is refused', async () => {
    const fake = filePortal();
    const h = await run(fake);
    writeFileSync(join(h.dir, 'WP 2027.pdf'), 'OTHER BYTES');
    expect(await h.run('documents', 'get', '900')).toBe(4);
    expect(readFileSync(join(h.dir, 'WP 2027.pdf'), 'utf8')).toBe('OTHER BYTES');
    expect(readdirSync(h.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
  });

  it('documents get writes through writeFileAtomic with the document permissions and the retry schedule', async () => {
    const h = await run(filePortal());
    expect(await h.run('documents', 'get', '900')).toBe(0);
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledWith(
      join(h.dir, 'WP 2027.pdf'),
      expect.any(Uint8Array),
      {
        mode: 0o644,
        dirMode: 0o755,
        retryDelaysMs: [100, 200, 400, 800, 1600, 2000],
      }, // a PDF: no mark asked for
      { platform: 'win32' },
    );
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])(
    'documents get turns %s into exit 4 and says to close the file elsewhere',
    async (code) => {
      const h = await run(filePortal());
      vi.mocked(writeFileAtomic).mockImplementationOnce(() => {
        throw fsError(code);
      });
      expect(await h.run('documents', 'get', '900')).toBe(4);
      const target = join(h.dir, 'WP 2027.pdf');
      expect(h.err()).toContain(`error: cannot write ${target}: ${code}\n`);
      expect(h.err()).toContain('hint: close the file in other programs and try again');
      expect(h.err()).not.toContain('bug');
      expect(h.err()).not.toContain('secret'); // the message of the file system error is not repeated
    },
  );

  it('documents get turns any other file system error into exit 4 as well, and a failure that is no file error stays a bug', async () => {
    const h = await run(filePortal());
    vi.mocked(writeFileAtomic).mockImplementationOnce(() => {
      throw fsError('ENOSPC');
    });
    expect(await h.run('documents', 'get', '900')).toBe(4);
    expect(h.err()).toContain('cannot write');
    expect(h.err()).toContain('ENOSPC');
    expect(h.err()).toContain('hint: free some space');
    h.reset();
    vi.mocked(writeFileAtomic).mockImplementationOnce(() => {
      throw fsError('EEXIST');
    });
    expect(await h.run('documents', 'get', '900')).toBe(4);
    expect(h.err()).toContain('EEXIST');
    expect(h.err()).toContain('hint:');
    h.reset();
    vi.mocked(writeFileAtomic).mockImplementationOnce(() => {
      throw new TypeError('something in our own code');
    });
    expect(await h.run('documents', 'get', '900')).toBe(10);
    expect(h.err()).toContain('looks like a bug');
  });

  it('documents get --force passes on the permissions of the file it replaces', async () => {
    const h = await run(filePortal());
    const path = join(h.dir, 'WP 2027.pdf');
    writeFileSync(path, 'OLD');
    chmodSync(path, 0o640);
    const before = statSync(path).mode & 0o777;
    expect(await h.run('documents', 'get', '900', '--force')).toBe(0);
    expect(vi.mocked(writeFileAtomic).mock.calls[0]?.[2]).toMatchObject({ mode: before });
    expect(readFileSync(path, 'utf8')).toBe('PDFDATA');
  });

  it.skipIf(process.platform === 'win32')(
    'documents get --force leaves the file with its old permissions',
    async () => {
      const h = await run(filePortal());
      const path = join(h.dir, 'WP 2027.pdf');
      writeFileSync(path, 'OLD');
      chmodSync(path, 0o640);
      expect(await h.run('documents', 'get', '900', '--force')).toBe(0);
      expect(statSync(path).mode & 0o777).toBe(0o640);
    },
  );

  it('notices show prints the text without HTML', async () => {
    const h = await run(
      new FakeApi().on('GET', '/api/notices/5', {
        id: 5,
        subject: 'Wasser',
        content: '<p>Am <b>Montag</b> kein Wasser.</p>',
        created: '2026-12-01T08:00:00Z',
      }),
    );
    expect(await h.run('notices', 'show', '5')).toBe(0);
    expect(h.out()).toContain('Am Montag kein Wasser.');
  });

  it('processes show --feed prints the feed', async () => {
    const h = await run(
      new FakeApi()
        .on('GET', '/api/processes/40', {
          id: 40,
          subject: 'Heizung',
          fullyQualifiedNumber: 'V-40',
          isFinished: false,
        })
        .on(
          'GET',
          '/api/processes/40/feed',
          page([
            { id: 1, processId: 40, text: 'Techniker kommt', created: '2026-12-02T09:00:00Z' },
          ]),
        )
        .on('GET', '/api/processes/40/files', page([])),
    );
    expect(await h.run('processes', 'show', '40', '--feed')).toBe(0);
    expect(h.out()).toContain('Techniker kommt');
  });

  it('conferences show reports a missing attendance as not set, and the meeting in the portal time zone', async () => {
    const h = await run(
      new FakeApi()
        .on('GET', '/api/conferences/30', {
          id: 30,
          title: 'ETV 2027',
          date: '2027-03-01T18:00:00Z',
          location: 'Saal',
          room: '2',
        })
        .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
        .on('GET', '/api/parties/myself', { id: 55 })
        .on('GET', '/api/conferences/30/attendances/55', json(404)),
    );
    expect(await h.run('conferences', 'show', '30')).toBe(0);
    expect(h.out()).toMatch(/attendance\s+not set/);
    expect(h.out()).toMatch(/date\s+2027-03-01 19:00\n/); // 18:00 UTC is 19:00 in Berlin
    expect(h.out()).toMatch(/location\s+Saal, 2\n/);
  });

  it.each([
    [500, 2],
    [403, 3],
    [401, 1],
  ])(
    'conferences show does not take a %i on the attendance for "not set"',
    async (status, exit) => {
      const h = await run(
        new FakeApi()
          .on('GET', '/api/conferences/30', {
            id: 30,
            title: 'ETV 2027',
            date: '2027-03-01T18:00:00Z',
          })
          .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
          .on('GET', '/api/parties/myself', { id: 55 })
          .on('GET', '/api/conferences/30/attendances/55', json(status))
          .on('POST', '/api/auth/refresh', json(401))
          .on('POST', '/api/auth/login', json(401)),
      );
      expect(await h.run('conferences', 'show', '30')).toBe(exit);
      expect(h.out()).not.toContain('not set');
    },
  );

  it('conferences show reads the attendance that is set', async () => {
    const h = await run(
      new FakeApi()
        .on('GET', '/api/conferences/30', {
          id: 30,
          title: 'ETV 2027',
          date: '2027-03-01T18:00:00Z',
        })
        .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
        .on('GET', '/api/parties/myself', { id: 55 })
        .on('GET', '/api/conferences/30/attendances/55', {
          id: 1,
          conferenceId: 30,
          ownerId: 55,
          type: 2,
        })
        .on(
          'GET',
          '/api/conferences/30/topics',
          page([{ id: 1, number: '1', title: 'Wirtschaftsplan', conferenceId: 30 }]),
        )
        .on(
          'GET',
          '/api/conferences/30/resolutions',
          page([{ id: 9, number: '1.1', title: 'Neues Dach' }]),
        ),
    );
    expect(await h.run('conferences', 'show', '30', '--topics', '--resolutions')).toBe(0);
    expect(h.out()).toMatch(/attendance\s+on site/);
    expect(h.out()).toContain('Wirtschaftsplan');
    expect(h.out()).toContain('Neues Dach');
  });

  it('api get prints raw JSON, with every query parameter', async () => {
    const fake = new FakeApi().on('GET', '/api/faqs', { items: [] });
    const h = await run(fake);
    expect(await h.run('api', 'get', '/api/faqs', '--query', 'PageSize=5')).toBe(0);
    expect(JSON.parse(h.out())).toEqual({ items: [] });
    expect(await h.run('api', 'get', '/api/faqs', '--query', 'PageSize=5', 'Search=a=b')).toBe(0);
    const url = fake.callsTo('GET', '/api/faqs').at(-1)?.url;
    expect(url?.searchParams.get('PageSize')).toBe('5');
    expect(url?.searchParams.get('Search')).toBe('a=b');
  });

  it('api get refuses what is no API path, and a --query that is no key=value, before it sends anything', async () => {
    const fake = new FakeApi().on('GET', /.*/, { items: [] });
    const h = await run(fake);
    expect(await h.run('api', 'get', '/etc/x')).toBe(4);
    expect(await h.run('api', 'get', '/api/../etc')).toBe(4);
    expect(await h.run('api', 'get', '/api/faqs', '--query', 'nokey')).toBe(4);
    expect(h.err()).toContain('--query expects key=value');
    expect(await h.run('api', 'get', '/api/faqs', '--query', '=5')).toBe(4);
    expect(fake.calls).toEqual([]);
  });

  it('api get refuses a repeated --query key and names that would reach the prototype, before it sends anything', async () => {
    const fake = new FakeApi().on('GET', /.*/, { items: [] });
    const h = await run(fake);
    expect(await h.run('api', 'get', '/api/faqs', '--query', 'PageSize=5', 'PageSize=6')).toBe(4);
    expect(h.err()).toContain('PageSize');
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      h.reset();
      expect(await h.run('api', 'get', '/api/faqs', '--query', `${key}=x`), key).toBe(4);
      expect(h.err()).toContain(key);
    }
    expect(fake.calls).toEqual([]);
  });

  it('exits 1 with a hint when not logged in', async () => {
    const h = harness();
    expect(await h.run('properties')).toBe(1);
    expect(h.err()).toContain('facilioo login');
  });

  it('exits 3 on a module the portal does not offer', async () => {
    const h = await run(new FakeApi().on('GET', '/api/consumption-meters', json(403)));
    expect(await h.run('consumptions', 'meters')).toBe(3);
  });

  it('exits 4 with a message for an id that is not a number', async () => {
    const h = await run(new FakeApi());
    expect(await h.run('notices', 'show', 'abc')).toBe(4);
    expect(h.err()).toContain('expected a positive whole number');
  });
});

interface Case {
  name: string;
  args: string[];
  fake: () => FakeApi;
  /** What the output shows of the one record. */
  shows: string[];
  /** A look at the requests that were sent. */
  sent?: (fake: FakeApi) => void;
}

const meetings = () =>
  new FakeApi().on(
    'GET',
    '/api/conferences',
    page([
      {
        id: 30,
        title: 'ETV 2027',
        date: '2027-03-01T18:00:00Z',
        location: 'Saal',
        completed: false,
      },
    ]),
  );

/**
 * Properties 101 and 102, and four units of the account: 201 in the property's own entrance, 202 in an entrance of 101,
 * 301 in the own entrance of 102, 401 in an entrance of a property that is not listed. As on the live portal, for an owner
 * account, the units of a property answer 500.
 */
function unitPortal(): FakeApi {
  return new FakeApi()
    .on(
      'GET',
      '/api/properties',
      page([
        { id: 101, tenantId: 9, name: 'Musterhaus' },
        { id: 102, tenantId: 9, name: 'Beispielhof' },
      ]),
    )
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
    .on(
      'GET',
      '/api/units',
      page([
        { id: 201, number: '12b', position: '1. OG', squareMeters: 80, entranceId: 101 },
        { id: 202, number: '13', position: 'EG', squareMeters: 55.5, entranceId: 150 },
        { id: 301, number: '7a', position: 'DG', squareMeters: 40, entranceId: 102 },
        { id: 401, number: '99z', position: 'KG', squareMeters: 10, entranceId: 170 },
      ]),
    )
    .on('GET', '/api/units/202/entrance', { id: 150, propertyId: 101, isProperty: false })
    .on('GET', '/api/units/401/entrance', { id: 170, propertyId: 999, isProperty: false });
}

const COMMANDS: Case[] = [
  {
    name: 'units',
    args: ['units'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/units',
        page([{ id: 301, number: '7a', position: 'EG links', squareMeters: 64.5 }]),
      ),
    shows: ['M²', '7a', 'EG links', '64.5'],
  },
  {
    name: 'units --property',
    args: ['units', '--property', '101'],
    fake: () => unitPortal(),
    shows: ['12b', '1. OG', '80'],
    sent: (fake) =>
      expect(fake.calls.map((c) => c.url.pathname)).not.toContain('/api/properties/101/units'),
  },
  {
    name: 'documents groups',
    args: ['documents', 'groups'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/document-groups',
        page([
          { id: 1, name: 'Abrechnungen', isHidden: false },
          { id: 2, name: 'Wirtschaftspläne', parentId: 1, isHidden: false },
          { id: 3, name: 'Intern', isHidden: true },
        ]),
      ),
    shows: ['Abrechnungen / Wirtschaftspläne'],
  },
  {
    name: 'notices list',
    args: ['notices', 'list'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/notices',
        page([{ id: 5, subject: 'Wasserabstellung', created: '2026-12-01T08:00:00Z' }]),
      ),
    shows: ['Wasserabstellung', '2026-12-01'],
  },
  {
    name: 'processes list',
    args: ['processes', 'list'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/processes',
        page([
          {
            id: 40,
            number: 7,
            fullyQualifiedNumber: 'V-40',
            subject: 'Heizung ausgefallen',
            isFinished: false,
            created: '2026-12-02T09:00:00Z',
          },
        ]),
      ),
    shows: ['V-40', 'Heizung ausgefallen', 'open'],
  },
  {
    name: 'inquiries list',
    args: ['inquiries', 'list'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/inquiries',
        page([
          {
            id: 60,
            subject: 'Dachfenster klemmt',
            readStatus: 1,
            associatedProcessId: 40,
            created: '2026-12-03T10:00:00Z',
          },
        ]),
      ),
    shows: ['Dachfenster klemmt', 'accepted', '40'],
  },
  {
    name: 'inquiries show',
    args: ['inquiries', 'show', '60'],
    fake: () =>
      new FakeApi()
        .on('GET', '/api/inquiries/60', {
          id: 60,
          subject: 'Dachfenster klemmt',
          report: '<p>Das Fenster <b>klemmt</b>.</p>',
          completionResponse: '<p>Wird repariert.</p>',
          readStatus: 1,
        })
        .on(
          'GET',
          '/api/inquiries/60/attachments',
          page([{ id: 700, originalFilename: 'foto.jpg' }]),
        )
        .on(
          'GET',
          '/api/inquiries/60/response-attachments',
          page([{ id: 701, originalFilename: 'angebot.pdf' }]),
        ),
    shows: ['Das Fenster klemmt.', 'Answer:', 'Wird repariert.', 'foto.jpg', 'angebot.pdf'],
  },
  {
    name: 'inquiries categories',
    args: ['inquiries', 'categories'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/inquiry-categories',
        page([{ id: 3, name: 'Schaden melden', isStandard: true }]),
      ),
    shows: ['Schaden melden', 'yes'],
  },
  {
    name: 'conferences list',
    args: ['conferences', 'list'],
    fake: meetings,
    shows: ['ETV 2027', '2027-03-01', 'Saal'],
  },
  {
    name: 'resolutions list',
    args: ['resolutions', 'list'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/resolutions',
        page([
          {
            id: 9,
            number: '1',
            collectionNumber: '2027/1',
            title: 'Neues Dach',
            date: '2027-03-01T18:00:00Z',
          },
        ]),
      ),
    shows: ['Neues Dach', '2027/1'],
  },
  {
    name: 'resolutions list --property',
    args: ['resolutions', 'list', '--property', '101'],
    fake: () =>
      new FakeApi().on(
        'POST',
        '/api/resolutions/search',
        page([{ id: 10, number: '2', title: 'Fassade streichen', date: '2027-03-01T18:00:00Z' }]),
      ),
    shows: ['Fassade streichen'],
    sent: (fake) =>
      expect(fake.callsTo('POST', '/api/resolutions/search')[0]?.body).toEqual({ propertyId: 101 }),
  },
  {
    name: 'consumptions readings',
    args: ['consumptions', 'readings'],
    fake: () =>
      new FakeApi().on(
        'POST',
        '/api/consumption-readings/search',
        page([{ id: 1, meterId: 5, value: 1234.5, created: '2026-12-01T00:00:00Z' }]),
      ),
    shows: ['METER_ID', '1234.5'],
  },
  {
    name: 'consumptions readings --meter',
    args: ['consumptions', 'readings', '--meter', '5'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/consumption-meters/5/readings',
        page([{ id: 2, meterId: 5, value: 99.25 }]),
      ),
    shows: ['99.25'],
  },
  {
    name: 'consumptions meters',
    args: ['consumptions', 'meters'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/consumption-meters',
        page([{ id: 5, name: 'Kaltwasser Bad', serialNumber: 'KW-0815' }]),
      ),
    shows: ['Kaltwasser Bad', 'KW-0815'],
  },
  {
    name: 'consumptions next',
    args: ['consumptions', 'next'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/consumption-reading-dates',
        page([{ year: 2026, month: 12, readingsCount: 3 }]),
      ),
    shows: ['YEAR', '2026', 'READINGS_COUNT'],
  },
  {
    name: 'appointments',
    args: ['appointments'],
    fake: () =>
      new FakeApi().on(
        'GET',
        '/api/work-order-appointment-requests',
        page([
          {
            id: 80,
            workOrderId: 12,
            message: 'Bitte Termin bestätigen',
            isFinished: false,
            created: '2026-12-04T08:00:00Z',
          },
        ]),
      ),
    shows: ['Bitte Termin bestätigen', '2026-12-04'],
  },
];

describe('the other read commands', () => {
  it.each(COMMANDS)('$name prints its record', async ({ args, fake, shows, sent }) => {
    const api = fake();
    const h = await run(api);
    expect(await h.run(...args), h.err()).toBe(0);
    for (const text of shows) expect(h.out(), text).toContain(text);
    sent?.(api);
    // and with --json the same record comes out as JSON
    h.reset();
    expect(await h.run('--json', ...args), h.err()).toBe(0);
    expect(() => JSON.parse(h.out())).not.toThrow();
  });

  describe('units --property', () => {
    it("lists the account's own units in that property, also those in a separate entrance, and no other", async () => {
      const fake = unitPortal();
      const h = await run(fake);
      expect(await h.run('units', '--property', '101')).toBe(0);
      expect(h.out()).toContain('12b');
      expect(h.out()).toContain('13');
      expect(h.out()).not.toContain('7a'); // property 102
      expect(h.out()).not.toContain('99z'); // a property that is not listed
      h.reset();
      expect(await h.run('units', '--property', '102')).toBe(0);
      expect(h.out()).toContain('7a');
      expect(h.out()).not.toContain('12b');
    });

    it('never asks for the units of a property, and asks for the entrance of a unit once', async () => {
      const fake = unitPortal();
      const h = await run(fake);
      expect(await h.run('units', '--property', '101')).toBe(0);
      expect(fake.calls.map((c) => c.url.pathname).filter((p) => p.includes('/units'))).toEqual([
        '/api/units',
        '/api/units/202/entrance',
        '/api/units/401/entrance',
      ]);
    });

    it('prints the unit records of the account with --json, not the detailed units of the property', async () => {
      const h = await run(unitPortal());
      expect(await h.run('--json', 'units', '--property', '101')).toBe(0);
      const units = JSON.parse(h.out()) as { id: number; number: string; entranceId: number }[];
      expect(units.map((u) => [u.id, u.number, u.entranceId])).toEqual([
        [201, '12b', 101],
        [202, '13', 150],
      ]);
    });

    it('exits 4 with a hint for a property that the account does not have', async () => {
      const h = await run(unitPortal());
      expect(await h.run('units', '--property', '999')).toBe(4);
      expect(h.err()).toContain('no property 999 in this account');
      expect(h.err()).toContain('hint: run: facilioo properties');
      expect(h.out()).toBe('');
    });

    it("says in its help that these are the account's own units in the property", async () => {
      const h = await run(new FakeApi());
      expect(await h.run('units', '--help')).toBe(0);
      expect(h.out().replace(/\s+/g, ' ')).toContain('only your own units in this property');
    });

    it('with no --property still lists all the units of the account, and asks for nothing else', async () => {
      const fake = unitPortal();
      const h = await run(fake);
      expect(await h.run('units')).toBe(0);
      for (const number of ['12b', '13', '7a', '99z']) expect(h.out()).toContain(number);
      expect(fake.calls.map((c) => c.url.pathname)).toEqual(['/api/units']);
    });
  });

  it('documents groups lists hidden groups only with --json, where isHidden marks them, and says so in its help', async () => {
    const h = await run(COMMANDS.find((c) => c.name === 'documents groups')!.fake());
    expect(await h.run('documents', 'groups')).toBe(0);
    expect(h.out()).not.toContain('Intern');
    h.reset();
    expect(await h.run('--json', 'documents', 'groups')).toBe(0);
    const groups = JSON.parse(h.out()) as { name: string; isHidden: boolean }[];
    expect(groups.find((g) => g.name === 'Intern')?.isHidden).toBe(true);
    h.reset();
    expect(await h.run('documents', 'groups', '--help')).toBe(0);
    expect(h.out().replace(/\s+/g, ' ')).toMatch(/hidden groups .*only with --json.* isHidden/);
  });

  it('lists the newest first by the moment, not by the text', async () => {
    const h = await run(
      new FakeApi().on(
        'GET',
        '/api/notices',
        page([
          { id: 1, subject: 'zehn Uhr in Berlin', created: '2026-07-01T10:00:00+02:00' }, // 08:00 UTC
          { id: 2, subject: 'neun Uhr UTC', created: '2026-07-01T09:00:00Z' },
          { id: 3, subject: 'ohne Datum' },
          { id: 4, subject: 'halb acht UTC', created: '2026-07-01T07:30:00Z' },
        ]),
      ),
    );
    expect(await h.run('--json', 'notices', 'list')).toBe(0);
    expect((JSON.parse(h.out()) as { id: number }[]).map((n) => n.id)).toEqual([2, 1, 4, 3]);
  });

  it('documents list --since asks for what changed since midnight of that day in Berlin', async () => {
    const fake = documentPortal();
    const h = await run(fake);
    expect(await h.run('documents', 'list', '--since', '2026-06-01')).toBe(0);
    expect(
      fake
        .callsTo('POST', '/api/documents/search')
        .every(
          (c) => (c.body as { changedSince?: string }).changedSince === '2026-05-31T22:00:00Z',
        ),
    ).toBe(true);
    expect(await h.run('documents', 'list', '--since', '2026-02-30')).toBe(4);
  });

  it('documents list with a property or unit filter does not search what is assigned to a party; without a filter it does, once, naming no party', async () => {
    const fake = documentPortal();
    const h = await run(fake);
    const sharedSearches = () =>
      fake
        .callsTo('POST', '/api/documents/search')
        .map((c) => c.body as object)
        .filter((b) => 'isSharedForParty' in b);
    expect(await h.run('--json', 'documents', 'list', '--property', '101')).toBe(0);
    expect((JSON.parse(h.out()) as { fileId: number }[]).map((d) => d.fileId)).toEqual([
      900, 901, 904,
    ]);
    expect(sharedSearches()).toEqual([]);
    h.reset();
    expect(await h.run('--json', 'documents', 'list', '--unit', '201')).toBe(0);
    // 900 has no date in the unit's answer, so it comes last
    expect((JSON.parse(h.out()) as { fileId: number }[]).map((d) => d.fileId)).toEqual([901, 900]);
    expect(sharedSearches()).toEqual([]);
    h.reset();
    expect(await h.run('--json', 'documents', 'list')).toBe(0);
    expect(sharedSearches()).toEqual([{ isSharedForParty: true }]);
  });

  it.each([
    [['--property', '999'], 'no property 999 in this account'],
    [['--unit', '999'], 'no unit 999 in this account'],
    [['--property', '101', '--unit', '999'], 'no unit 999 in property 101'],
    [['--property', '999', '--unit', '201'], 'no property 999 in this account'],
  ])('documents list %j exits 4 and says what the account does not have', async (args, message) => {
    const fake = documentPortal();
    const h = await run(fake);
    expect(await h.run('documents', 'list', ...args)).toBe(4);
    expect(h.err()).toContain(message);
    expect(h.err()).toContain('hint: run: facilioo');
    expect(h.out()).toBe('');
    expect(fake.callsTo('POST', '/api/documents/search')).toEqual([]);
  });

  it('documents list with a unit of the property is fine, and with a unit of another property is not', async () => {
    const h = await run(documentPortal());
    expect(await h.run('documents', 'list', '--property', '101', '--unit', '201')).toBe(0);
    expect(await h.run('documents', 'list', '--unit', '201')).toBe(0);
  });

  it('documents list works when the units of a property answer 500, and never asks for them', async () => {
    const fake = documentPortal();
    const h = await run(fake);
    expect(await h.run('documents', 'list')).toBe(0);
    expect(h.out()).toContain('Hausordnung');
    expect(
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname)),
    ).toEqual([]);
  });

  it('a deleted document does not hide a live one with the same file id', async () => {
    const h = await run(
      documentPortal().on('POST', '/api/documents/search', (_req, body) =>
        Response.json(
          page(
            (body as { propertyId?: number }).propertyId === 101
              ? [
                  { id: 1, fileId: 5, title: 'gelöscht', deleted: '2026-12-01T00:00:00Z' },
                  { id: 2, fileId: 5, title: 'gültig' },
                ]
              : [],
          ),
        ),
      ),
    );
    expect(await h.run('--json', 'documents', 'list')).toBe(0);
    expect((JSON.parse(h.out()) as { title: string }[]).map((d) => d.title)).toEqual(['gültig']);
  });
});
