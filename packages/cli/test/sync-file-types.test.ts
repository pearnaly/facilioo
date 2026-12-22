import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { json, makeClient, page, type FakeApi } from '../../client/test/helpers.js';
import { EXIT } from '../src/errors.js';
import { runSync } from '../src/sync/run.js';
import { seedLogin } from './fixtures.js';
import { fakeSignals, harness } from './harness.js';
import { FILE_TYPES, portalOf, syncPortal, tree, type Item, type Spec } from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test; the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

/**
 * What the portal's file types do to the names of a sync. The newest files of a live portal had no extension in
 * `originalFilename` (one had a date ending in `.09`, which looks like one), and all of them were PDF documents: the
 * type (`FileRead.typeId`, then `GET /api/file-types`) says so when the name does not. A name whose own extension is a
 * real one (on the allowlist) keeps it and needs no type. The types of the fakes: 1 pdf, 2 xlsx, 3 DOCX, 4 emlx (not on the
 * allowlist), 5 with no extension, 6 jpg.
 */
interface Case {
  fileId: number;
  title: string | null;
  name: string | null;
  /** `undefined`: the portal's answer has no `typeId` at all. */
  typeId?: number | null;
  date?: string;
  /** The name by the rules: the real extension of the name, else the type's. */
  named: string;
  /** The name when the file types are not known: the extension of the name, as before the types were used. */
  plain: string;
  /** Whether the file needs the types to get its name (a type, and no real extension of its own). */
  needsTypes: boolean;
}

const DAY = '2026-06-19';
const CASES: Case[] = [
  {
    // no extension at all: the type says what it is
    fileId: 1,
    title: 'Muster - Hausordnung 2031-2033',
    name: 'Muster - Hausordnung 2031-2033',
    typeId: 1,
    named: `${DAY} Muster - Hausordnung 2031-2033.pdf`,
    plain: `${DAY} Muster - Hausordnung 2031-2033`,
    needsTypes: true,
  },
  {
    fileId: 2,
    title: null,
    name: 'Musterbeschluss 7 - Hausordnung',
    typeId: 1,
    named: `${DAY} Musterbeschluss 7 - Hausordnung.pdf`,
    plain: `${DAY} Musterbeschluss 7 - Hausordnung`,
    needsTypes: true,
  },
  {
    // a name that ends in what looks like an extension: ".09" was taken for one, and got an underscore as one that is not allowed
    fileId: 3,
    title: null,
    name: '2031-04-05-Musterschreiben01.09',
    typeId: 1,
    date: '2031-04-05T00:00:00',
    named: '2031-04-05 2031-04-05-Musterschreiben01.09.pdf',
    plain: '2031-04-05 2031-04-05-Musterschreiben01.09_',
    needsTypes: true,
  },
  {
    fileId: 4,
    title: 'Musterprotokoll 01.09',
    name: 'Musterprotokoll 01.09',
    typeId: 1,
    named: `${DAY} Musterprotokoll 01.09.pdf`,
    plain: `${DAY} Musterprotokoll 01.09.09_`,
    needsTypes: true,
  },
  {
    // a real extension of the name stays, whatever its case: no type needed
    fileId: 5,
    title: null,
    name: 'Plan.PDF',
    typeId: 1,
    named: `${DAY} Plan.pdf`,
    plain: `${DAY} Plan.pdf`,
    needsTypes: false,
  },
  {
    // a type the list does not have, on a real extension: the name is all there is, and all it needs
    fileId: 6,
    title: null,
    name: 'Tabelle.xlsx',
    typeId: 99,
    named: `${DAY} Tabelle.xlsx`,
    plain: `${DAY} Tabelle.xlsx`,
    needsTypes: false,
  },
  {
    fileId: 7,
    title: null,
    name: 'Skizze.dwg',
    typeId: null,
    named: `${DAY} Skizze.dwg`,
    plain: `${DAY} Skizze.dwg`,
    needsTypes: false,
  },
  {
    // an extension that is not on the allowlist is still marked, whether the type or the name says it
    fileId: 8,
    title: 'Rundmail',
    name: 'Rundmail',
    typeId: 4,
    named: `${DAY} Rundmail.emlx_`,
    plain: `${DAY} Rundmail`,
    needsTypes: true,
  },
  {
    // a type with no extension in the list is as good as an unknown one
    fileId: 9,
    title: null,
    name: 'Notiz.txt',
    typeId: 5,
    named: `${DAY} Notiz.txt`,
    plain: `${DAY} Notiz.txt`,
    needsTypes: false,
  },
  {
    fileId: 10,
    title: 'Brief',
    name: 'Brief',
    typeId: 3,
    named: `${DAY} Brief.docx`,
    plain: `${DAY} Brief`,
    needsTypes: true,
  },
  {
    // a portal that gives no type at all
    fileId: 11,
    title: null,
    name: 'Aushang.pdf',
    named: `${DAY} Aushang.pdf`,
    plain: `${DAY} Aushang.pdf`,
    needsTypes: false,
  },
  {
    // the type says jpg, the name says jpeg, and both are real: the name stays, there is no "Foto.jpeg.jpg"
    fileId: 12,
    title: null,
    name: 'Foto.jpeg',
    typeId: 6,
    named: `${DAY} Foto.jpeg`,
    plain: `${DAY} Foto.jpeg`,
    needsTypes: false,
  },
  {
    // an extension that is not a real one is not kept as the file's extension: the type's goes after it, and the allowlist runs on the result
    fileId: 13,
    title: null,
    name: 'Muster.hta',
    typeId: 1,
    named: `${DAY} Muster.hta.pdf`,
    plain: `${DAY} Muster.hta_`,
    needsTypes: true,
  },
  {
    // a real extension against another type: the name wins
    fileId: 14,
    title: null,
    name: 'Anhang.jpg',
    typeId: 1,
    named: `${DAY} Anhang.jpg`,
    plain: `${DAY} Anhang.jpg`,
    needsTypes: false,
  },
];

function spec(cases: readonly Case[] = CASES): Spec {
  return {
    properties: [{ id: 101, name: 'Haus' }],
    docs: {
      101: cases.map((c) => ({
        id: c.fileId,
        fileId: c.fileId,
        title: c.title,
        date: c.date ?? `${DAY}T00:00:00`,
      })),
    },
    files: Object.fromEntries(
      cases.map((c) => [
        c.fileId,
        {
          name: c.name,
          content: `file ${c.fileId}`,
          ...(c.typeId !== undefined ? { typeId: c.typeId } : {}),
        },
      ]),
    ),
  };
}

async function setup(fake: FakeApi) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, out: join(h.dir, 'out') };
}

const typeRequests = (fake: FakeApi) => fake.callsTo('GET', '/api/file-types').length;
const pathsOf = (stdout: string) => (JSON.parse(stdout).items as Item[]).map((i) => i.path).sort();
const expected = (out: string, key: 'named' | 'plain') =>
  CASES.map((c) => join(out, 'Haus', c[key])).sort();

describe('sync: the extension comes from the file type', () => {
  it('names each file by its type, in a dry run and in a real run alike', async () => {
    const { h, out } = await setup(portalOf(spec()));
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(pathsOf(h.out())).toEqual(expected(out, 'named'));
    expect(existsSync(out)).toBe(false);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(pathsOf(h.out())).toEqual(expected(out, 'named'));
    expect(
      tree(out)
        .filter((line) => !line.endsWith('/'))
        .map((line) => line.replace(/ \(\d+\)$/, ''))
        .sort(),
    ).toEqual(CASES.map((c) => `Haus/${c.named}`).sort());
    // the fakes' types are all known and answer well: no warning, in the JSON or in the text
    expect(JSON.parse(h.out()).warnings).toBeUndefined();
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).not.toContain('warning');
  });

  it('writes the names a mapping template makes from the extension of the type as well', async () => {
    const { h } = await setup(portalOf(spec(CASES.slice(0, 4))));
    const root = join(h.dir, 'Verwaltung');
    const mapping = join(h.dir, 'mapping.json');
    mkdirSync(root);
    writeFileSync(
      mapping,
      JSON.stringify({
        properties: { '101': root },
        defaultSubfolder: '',
        filename: '{title}{ext}',
      }),
    );
    expect(await h.run('config', 'set', 'sync.mapping', mapping)).toBe(0);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync')).toBe(0);
    expect(
      (JSON.parse(h.out()).items as Item[]).map((i) => i.path.slice(root.length + 1)).sort(),
    ).toEqual([
      '2031-04-05-Musterschreiben01.09.pdf',
      'Muster - Hausordnung 2031-2033.pdf',
      'Musterbeschluss 7 - Hausordnung.pdf',
      'Musterprotokoll 01.09.pdf',
    ]);
  });

  describe('asking the portal for the types', () => {
    it('asks once for a run, with a request of its own for each run, and not at all for a run in which every document is known', async () => {
      const { h, fake, out } = await setup(portalOf(spec()));
      expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
      expect(typeRequests(fake)).toBe(1); // fourteen documents, seven of them in need of a type, one request
      expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
      expect(typeRequests(fake)).toBe(2);
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect((JSON.parse(h.out()).items as Item[]).every((i) => i.action === 'known')).toBe(true);
      expect(typeRequests(fake)).toBe(2); // all known: no name to make, so nothing to ask
    });

    it('does not ask for the six files of the fixture portal: every name has a real extension, and a type would not be used', async () => {
      const fake = syncPortal();
      const { h, out } = await setup(fake);
      expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
      expect(typeRequests(fake)).toBe(0);
    });

    it('does not ask when every name has a real extension, whatever the types are: a portal that cannot tell them is no problem then', async () => {
      const real = spec(CASES.filter((c) => !c.needsTypes));
      expect(real.docs[101]!.length).toBeGreaterThan(5);
      const fake = portalOf(real).on('GET', '/api/file-types', json(503));
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      expect(report.warnings).toBeUndefined();
      expect(report.errors).toEqual([]);
      expect(pathsOf(h.out())).toEqual(
        CASES.filter((c) => !c.needsTypes)
          .map((c) => join(out, 'Haus', c.named))
          .sort(),
      );
      expect(typeRequests(fake)).toBe(0);
    });

    it('does not ask when no file has a type: a portal that gives none, or a run that never gets to a name', async () => {
      const without = spec(CASES.filter((c) => c.typeId === undefined || c.typeId === null));
      const a = await setup(portalOf(without));
      expect(await a.h.run('documents', 'sync', '--out', a.out)).toBe(0);
      expect(typeRequests(a.fake)).toBe(0);
      // a run that is cancelled before the first document
      const b = await setup(portalOf(spec()));
      const report = await runSync(makeClient(b.fake), {
        out: b.out,
        dryRun: false,
        statePath: join(b.h.dir, 'state.json'),
        profile: 'home',
        signals: fakeSignals(),
        cwd: b.h.dir,
        platform: process.platform,
        now: () => new Date('2026-12-20T12:00:00Z'),
        signal: AbortSignal.abort(),
      });
      expect(report.stopped).toEqual({ code: EXIT.USAGE, message: 'cancelled' });
      expect(typeRequests(b.fake)).toBe(0);
    });
  });

  describe('when the portal does not tell the types', () => {
    const WARNING = /could not read the portal's file types/;

    it.each([
      ['403', () => json(403)],
      ['404', () => json(404)],
      ['500', () => json(500)],
      ['501', () => new Response('error page', { status: 501 })],
      ['410', () => json(410)],
    ])(
      'names the files as before and says so once in the report (%s), and the run is a success',
      async (_what, answer) => {
        const { h, fake, out } = await setup(portalOf(spec()).on('GET', '/api/file-types', answer));
        expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
        let report = JSON.parse(h.out()) as {
          items: Item[];
          warnings?: string[];
          stopped?: object;
        };
        expect(report.items.map((i) => i.path).sort()).toEqual(expected(out, 'plain'));
        expect(report.warnings).toHaveLength(1);
        expect(report.warnings![0]).toMatch(WARNING);
        expect(report.stopped).toBeUndefined();
        expect(typeRequests(fake)).toBe(1); // not again for every document
        h.reset();
        expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
        report = JSON.parse(h.out()) as typeof report;
        expect(report.items.map((i) => i.path).sort()).toEqual(expected(out, 'plain'));
        expect(report.warnings).toHaveLength(1);
        expect(typeRequests(fake)).toBe(2);
        // the text says it too, on a line of its own
        const second = await setup(portalOf(spec()).on('GET', '/api/file-types', answer));
        expect(await second.h.run('documents', 'sync', '--out', second.out)).toBe(0);
        expect(
          second.h
            .out()
            .split('\n')
            .filter((l) => l.startsWith('warning: ')),
        ).toHaveLength(1);
        expect(second.h.out()).toMatch(/^warning: could not read the portal's file types \(/m);
        expect(second.h.err()).toBe(''); // not said twice
      },
    );

    it('does not count a refused list of types as a server error: the run goes through all the documents', async () => {
      const fake = portalOf(spec()).on('GET', '/api/file-types', json(500));
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      expect(report.items).toHaveLength(CASES.length);
      expect(report.errors).toEqual([]);
      expect(report.stopped).toBeUndefined();
      expect(report.warnings).toHaveLength(1);
    });

    it('names the files by the type on the next run for the files that are not done yet: nothing is remembered about the refusal', async () => {
      const fake = portalOf(spec(CASES.slice(0, 2))).on('GET', '/api/file-types', json(403));
      const { h, out } = await setup(fake);
      expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
      fake.on('GET', '/api/file-types', page(FILE_TYPES)); // the portal is well again
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
      const report = JSON.parse(h.out());
      expect(report.warnings).toBeUndefined();
      expect((report.items as Item[]).map((i) => i.path).sort()).toEqual(
        CASES.slice(0, 2)
          .map((c) => join(out, 'Haus', c.named))
          .sort(),
      );
    });
  });

  describe('a problem that is not the types', () => {
    it('is not swallowed when the login is no good any more: the run stops with exit 1, as it does for any request', async () => {
      const fake = portalOf(spec())
        .on('GET', '/api/file-types', json(401))
        .on('POST', '/api/auth/refresh', json(401));
      const { h, out } = await setup(fake);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(1);
      expect(h.out()).toMatch(/^stopped: /m);
      expect(h.out()).toMatch(/^ {2}hint: .*facilioo login/m);
      expect(h.out()).not.toContain('warning');
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(1);
      const report = JSON.parse(h.out());
      expect(report.stopped).toMatchObject({ code: 1 });
      expect(report.warnings).toBeUndefined();
      expect(report.items).toEqual([]); // the first document needed a name, and there was no way to give it one
      expect(typeRequests(fake)).toBe(2); // one request each run (the refresh is another)
      expect(existsSync(out)).toBe(false); // nothing written
    });

    it('is not swallowed when the portal cannot be reached: the run stops with exit 2, writes no name made without its extension, and the next run asks again', async () => {
      const fake = portalOf(spec()).on('GET', '/api/file-types', () => {
        throw new TypeError('fetch failed');
      });
      const { h, out } = await setup(fake);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
      expect(h.out()).toMatch(/^stopped: .*file-types/m);
      expect(h.out()).not.toContain('warning');
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(2);
      const report = JSON.parse(h.out());
      expect(report.stopped).toMatchObject({ code: 2 });
      expect(report.stopped.message).toMatch(/GET \/api\/file-types/);
      expect(report.warnings).toBeUndefined();
      expect(report.items).toEqual([]);
      // nothing was written, so nothing is recorded as synced under a name that would never be corrected
      expect(existsSync(out)).toBe(false);
      // the connection is back: the next run does every document, with the extension of its type
      fake.on('GET', '/api/file-types', page(FILE_TYPES));
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(pathsOf(h.out())).toEqual(expected(out, 'named'));
      expect(JSON.parse(h.out()).warnings).toBeUndefined();
    });

    it('asks no more after three failures in a row that are only about that request: the rest of the documents that need the types fail with the last one', async () => {
      const fake = portalOf(spec()).on('GET', '/api/file-types', json(409));
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
      const report = JSON.parse(h.out());
      const needing = CASES.filter((c) => c.needsTypes).map((c) => c.fileId);
      expect(report.errors.map((e: { fileId: number }) => e.fileId)).toEqual(needing);
      expect(new Set(report.errors.map((e: { message: string }) => e.message)).size).toBe(1);
      expect(report.stopped).toBeUndefined();
      expect(typeRequests(fake)).toBe(3); // seven documents needed them, the portal was asked three times
      // the documents with a real extension of their own were written all the same
      expect(report.items).toHaveLength(CASES.length - needing.length);
    });

    it.each([502, 503, 504])(
      'is not swallowed when a gateway answers %s: the run stops with exit 2 and a hint, writes nothing, and the next run asks again',
      async (status) => {
        const fake = portalOf(spec()).on(
          'GET',
          '/api/file-types',
          () => new Response('<html>error page</html>', { status }),
        );
        const { h, out } = await setup(fake);
        expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
        expect(h.out()).toMatch(/^stopped: could not read the portal's file types/m);
        expect(h.out()).toMatch(/^ {2}hint: .*try again later/m);
        expect(h.out()).not.toContain('warning');
        h.reset();
        expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(2);
        const report = JSON.parse(h.out());
        expect(report.stopped).toMatchObject({ code: 2, hint: expect.stringMatching(/later/) });
        expect(report.warnings).toBeUndefined();
        expect(report.items).toEqual([]);
        expect(report.errors).toEqual([]); // the run stopped; no document was failed one by one
        expect(existsSync(out)).toBe(false); // no name was made without its extension, so nothing is recorded under one
        expect(typeRequests(fake)).toBe(2); // one request each run
        fake.on('GET', '/api/file-types', page(FILE_TYPES)); // the gateway is well again
        h.reset();
        expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
        expect(pathsOf(h.out())).toEqual(expected(out, 'named'));
        expect(JSON.parse(h.out()).warnings).toBeUndefined();
      },
    );

    it('fails only the document that asked, and not the ones after it, for a failure that is only about that request (HTTP 408)', async () => {
      let asked = 0;
      const fake = portalOf(spec()).on('GET', '/api/file-types', () =>
        ++asked === 1 ? json(408) : json(200, page(FILE_TYPES)),
      );
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
      const report = JSON.parse(h.out());
      expect(report.errors.map((e: { fileId: number }) => e.fileId)).toEqual([1]); // the first that needed a name
      expect(report.stopped).toBeUndefined();
      expect(report.warnings).toBeUndefined();
      expect(report.items).toHaveLength(CASES.length - 1);
      expect(typeRequests(fake)).toBe(2); // the failure was not kept: the next document asked again
      const written = (report.items as Item[]).map((i) => i.path).sort();
      expect(written).toEqual(
        CASES.filter((c) => c.fileId !== 1)
          .map((c) => join(out, 'Haus', c.named))
          .sort(),
      );
    });

    it('is not swallowed when the portal asks to slow down: the run stops with exit 2 and the time to wait', async () => {
      const fake = portalOf(spec()).on('GET', '/api/file-types', () =>
        json(429, undefined, { 'retry-after': '7' }),
      );
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
      const report = JSON.parse(h.out());
      expect(report.stopped).toMatchObject({ code: 2, hint: 'try again in 7 seconds' });
      expect(report.warnings).toBeUndefined();
      expect(report.items).toEqual([]);
    });

    it('still ends after the document it is at when the call is cancelled while the types are being asked for', async () => {
      const controller = new AbortController();
      const fake = portalOf(spec()).on('GET', '/api/file-types', () => {
        controller.abort();
        return json(200, page(FILE_TYPES));
      });
      const { h, out } = await setup(fake);
      const report = await runSync(makeClient(fake), {
        out,
        dryRun: false,
        statePath: join(h.dir, 'state.json'),
        profile: 'home',
        signals: fakeSignals(),
        cwd: h.dir,
        platform: process.platform,
        now: () => new Date('2026-12-20T12:00:00Z'),
        signal: controller.signal,
      });
      expect(report.stopped).toEqual({ code: EXIT.USAGE, message: 'cancelled' });
      expect(report.items.map((i) => i.fileId)).toEqual([1]); // the document that was under way is done, with the name of its type
      expect(report.items[0]!.path).toBe(join(out, 'Haus', CASES[0]!.named));
      expect(report.warnings).toBeUndefined();
    });
  });
});
