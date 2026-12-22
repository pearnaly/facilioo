import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FaciliooError } from '@pearnaly/facilioo';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AUTH_SESSION, FakeApi, json, page } from '../../client/test/helpers.js';
import { CliError, EXIT } from '../src/errors.js';
import { safeWritable } from '../src/safe-output.js';
import { SmokeRefusal } from '../src/smoke-guard.js';
import {
  classifyZone,
  describeFailure,
  DIRECT_RUN_MESSAGE,
  isDirectRun,
  runSmoke,
  startupFailure,
  stopReasonOf,
} from '../src/smoke.js';
import { noticeSearch, portalWrites, seedLogin } from './fixtures.js';
import { harness } from './harness.js';
import { configured, EMAIL, refusingPortal, seed } from './session-helpers.js';

/** Text that stands for what a portal sends: it must never reach the output of the smoke check. */
const SECRET = 'CONFIDENTIAL-PORTAL-TEXT';

const AUTH = new Set(['/api/auth/login', '/api/auth/refresh']);

interface Options {
  /** What the portal says the account's id is (the stored session has 7). */
  accountId?: number;
  /** [filesize of file 900, bytes of file 900, filesize of file 902, bytes of file 902] */
  files?: [number, number, number, number];
  /** What the search without a filter finds: everything below, or nothing. */
  unfiltered?: 'all' | 'nothing';
  /** What the search for `isSharedForParty: true` finds (nothing by default), or a refusal (403). */
  shared?: object[] | 'refused';
}

/**
 * A portal with one property, one unit and a few documents. As the live portal does for an owner account, it answers 500 for the
 * units of a property and for a notice search with `changedSince`:
 * - 900 on the property, dated with a zone
 * - 902 and 907 on the unit only: 902 dated without a zone, 907 without a date
 * - 905 on nothing that a search by property, entrance, unit or sharing with a party finds (a gap), dated without a zone; the
 *   search without a filter lists it first, and its file is 3 in the listing and 3000 bytes in the download: a ratio of 0.001
 * - 906 deleted (the collection leaves it out on purpose, so it is no gap)
 * Everything else the smoke check asks for is an empty list.
 */
function portal({
  accountId = 7,
  files = [2048, 2048, 2048, 2048],
  unfiltered = 'all',
  shared = [],
}: Options = {}): FakeApi {
  const [size900, bytes900, size902, bytes902] = files;
  const pdf = (bytes: number) => () =>
    new Response(new Uint8Array(bytes), { headers: { 'content-type': 'application/pdf' } });
  const file = (id: number, filesize: number, bytes: number) =>
    [
      ['GET', `/api/files/${id}`, { id, originalFilename: `${SECRET}.pdf`, filesize }],
      [
        'GET',
        `/api/files/${id}/download`,
        { downloadUrl: `https://storage.test/b/${id}.pdf?sig=1` },
      ],
      ['GET', `/b/${id}.pdf`, pdf(bytes)],
    ] as const;
  const api = new FakeApi()
    .on('GET', /^\/api\//, page([]))
    .on('POST', /\/search$/, page([]))
    .on('GET', '/api/accounts/myself', {
      id: accountId,
      partyId: 55,
      email: `${SECRET}@example.com`,
    })
    .on('GET', '/api/parties/myself', { id: 55, fullName: SECRET })
    .on('GET', '/api/properties', page([{ id: 101, tenantId: 9, name: SECRET }]))
    // As on the live portal, for an owner account: the units of a property fail, the account's units and their entrances answer.
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500, { title: SECRET }))
    .on('GET', '/api/units', page([{ id: 201, number: SECRET, entranceId: 150 }]))
    .on('GET', '/api/units/201/entrance', {
      id: 150,
      propertyId: 101,
      isProperty: false,
      name: SECRET,
    })
    // ... and a notice search fails whenever it has changedSince.
    .on(
      'POST',
      '/api/notices/search',
      noticeSearch([{ id: 5, subject: SECRET, created: '2026-12-01T10:00:00Z' }]),
    )
    .on('GET', '/api/document-groups', page([{ id: 1, name: SECRET }]))
    .on('POST', '/api/documents/search', (_req, body) => {
      const b = body as { propertyId?: number; unitId?: number; isSharedForParty?: boolean };
      if (b.isSharedForParty) return shared === 'refused' ? json(403) : json(200, page(shared));
      if (b.propertyId === 101)
        return json(
          200,
          page([{ id: 10, fileId: 900, title: SECRET, date: '2026-11-30T23:00:00Z' }]),
        );
      if (b.unitId === 201)
        return json(
          200,
          page([
            { id: 12, fileId: 902, title: SECRET, date: '2026-03-01T00:00:00' },
            { id: 17, fileId: 907, title: SECRET },
          ]),
        );
      if (Object.keys(b).length > 0 || unfiltered === 'nothing') return json(200, page([]));
      return json(
        200,
        page([
          { id: 15, fileId: 905, title: SECRET, date: '2026-03-01T00:00:00' },
          { id: 10, fileId: 900, title: SECRET, date: '2026-11-30T23:00:00Z' },
          { id: 12, fileId: 902, title: SECRET, date: '2026-03-01T00:00:00' },
          { id: 16, fileId: 906, title: SECRET, date: '2026-03-02T00:00:00Z', deleted: true },
          { id: 17, fileId: 907, title: SECRET },
        ]),
      );
    })
    .on(
      'GET',
      '/api/conferences',
      page([{ id: 30, title: SECRET, date: '2027-03-01T18:00:00+01:00' }]),
    )
    // A list the portal does not offer, and a server that fails with an explanation (and an escape sequence) of its own.
    .on('GET', '/api/notices', json(403, { title: SECRET }))
    .on(
      'GET',
      '/api/inquiries',
      json(500, { title: `${SECRET}\u001b]0;pwned\u0007`, detail: SECRET }),
    );
  for (const [id, size, bytes] of [
    [900, size900, bytes900],
    [902, size902, bytes902],
    [905, 3, 3000],
    [908, 4, 4096],
    [909, 4, 4096],
  ] as const)
    for (const [method, path, reply] of file(id, size, bytes)) api.on(method, path, reply);
  return api;
}

async function smoke(fake: FakeApi, wrap = false) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  let text = '';
  const sink = { write: (s: string) => (text += s) };
  const failures = await runSmoke(h.deps, wrap ? safeWritable(sink) : sink);
  return { h, failures, out: () => text, lines: () => text.split('\n') };
}

describe('classifyZone', () => {
  it.each([
    ['2026-12-15T23:00:00Z', 'Z'],
    ['2026-12-15T23:00:00.123Z', 'Z'],
    ['2026-12-15t23:00:00z', 'Z'],
    ['2026-12-15T23:00Z', 'Z'],
    ['2026-12-15T23:00:00+01:00', 'offset'],
    ['2026-12-15T23:00:00-0500', 'offset'],
    ['2026-12-15T23:00:00+01', 'offset'],
    ['2026-12-15T23:00:00', 'none'],
    ['2026-12-15 23:00:00', 'none'],
    ['2026-12-15T23:00', 'none'],
    // A date alone has no zone: its "-15" is the day, not an offset.
    ['2026-12-15', 'none'],
    ['', 'absent'],
    [null, 'absent'],
    [undefined, 'absent'],
    [20261215, 'absent'],
    ['tomorrow', 'other'],
  ])('%s is %s', (value, shape) => {
    expect(classifyZone(value)).toBe(shape);
  });
});

describe('smoke check', () => {
  it('prints names, counts and codes, never what the portal said, and sends nothing but reads', async () => {
    const fake = portal();
    const { h, failures, out } = await smoke(fake);
    expect(out()).not.toContain(SECRET);
    expect(out()).not.toContain('pwned');
    expect(out()).not.toContain('\u001b');
    expect(out()).toContain('ok    me\n');
    expect(out()).toContain('ok    properties.list (1)\n');
    expect(out()).toContain('ok    documents.groups (1)\n');
    expect(out()).toContain('n/a   notices.list (not available on this portal)\n');
    expect(out()).toContain('FAIL  inquiries.list: HTTP_ERROR (HTTP 500)\n');
    expect(failures).toBeGreaterThan(0);
    expect(out()).toContain(`${failures} failure(s). Raw responses: `);

    // Reads, searches and the auth calls of a re-login only; and the writes' helper agrees.
    expect(portalWrites(fake)).toEqual([]);
    for (const c of fake.calls) {
      expect(
        c.method === 'GET' || c.url.pathname.endsWith('/search') || AUTH.has(c.url.pathname),
        `${c.method} ${c.url.pathname}`,
      ).toBe(true);
    }

    // The raw responses are saved, outside the repository: under the cache folder, with what the portal said.
    const captures = join(h.deps.env.FACILIOO_CACHE_DIR!, 'captures');
    const [run] = readdirSync(captures);
    expect(readdirSync(captures)).toHaveLength(1);
    const saved = readdirSync(join(captures, run!)).map((f) =>
      readFileSync(join(captures, run!, f), 'utf8'),
    );
    expect(saved.length).toBeGreaterThan(10);
    expect(saved.some((s) => s.includes(SECRET))).toBe(true);
    expect(out()).toContain(join(captures, run!));
  });

  describe('what the tools use, on a portal that fails the units of a property and a notice search with changedSince', () => {
    const unitsOfProperty = (fake: FakeApi) =>
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname));

    it("checks the entrance of the account's units and a notice search without a filter, and no longer the units of a property", async () => {
      const fake = portal();
      const { out } = await smoke(fake);
      expect(out()).toContain('ok    units.list (1)\n');
      expect(out()).toContain('ok    units.entrance (1)\n');
      expect(out()).toContain('ok    notices.search (1)\n');
      expect(out()).not.toContain('properties.units');
      expect(out()).not.toContain('notices.search(changedSince)');
      expect(out()).not.toContain('FAIL  notices.search');
      expect(out()).not.toContain('FAIL  units.entrance');
      expect(out()).not.toContain(SECRET);
    });

    it('sends no request for the units of a property, and no notice search with changedSince', async () => {
      const fake = portal();
      await smoke(fake);
      expect(unitsOfProperty(fake)).toEqual([]);
      const searches = fake.callsTo('POST', '/api/notices/search');
      expect(searches).toHaveLength(1);
      for (const call of searches) expect(call.body).not.toHaveProperty('changedSince');
    });

    it('runs collectDocuments and the count of the file ids that it does not find', async () => {
      const { out } = await smoke(portal());
      expect(out()).toContain('ok    collectDocuments\n');
      expect(out()).not.toContain('FAIL  collectDocuments');
      // 900, 902, 905 and 907 are live; the collection finds all but 905 (the units come from /api/units)
      expect(out()).toContain(
        'documents.search(unfiltered): 4 file ids, 1 not found by collectDocuments\n',
      );
    });

    it('searches what is assigned to a party without naming one, also when `me` has failed', async () => {
      const fake = portal().on('GET', '/api/accounts/myself', json(500));
      const { out } = await smoke(fake);
      expect(out()).toContain('FAIL  me: HTTP_ERROR (HTTP 500)\n');
      expect(out()).toContain('ok    documents.search(shared) (0)\n');
      const sent = fake
        .callsTo('POST', '/api/documents/search')
        .map((c) => c.body as Record<string, unknown>);
      // the request of the smoke check itself is the one right after documents.search(property)
      const own = sent.findIndex((b) => b.propertyId === 101);
      expect(sent[own + 1]).toEqual({ isSharedForParty: true });
      // ... and collectDocuments makes the same search once more
      expect(sent.filter((b) => 'isSharedForParty' in b)).toHaveLength(2);
      expect(sent.some((b) => 'partyId' in b)).toBe(false);
    });

    describe("a document that is assigned to a party other than the account's own", () => {
      const NA = 'documents.file(shared), documents.download(shared): n/a';
      const mine = { id: 19, fileId: 909, partyId: 55, title: SECRET };
      const theirs = { id: 18, fileId: 908, partyId: 66, title: SECRET };

      it("is asked for its file and downloaded, the first one that is not the account's own, and the output has codes only", async () => {
        const fake = portal({ shared: [mine, theirs] });
        const { out } = await smoke(fake);
        expect(out()).toContain('ok    documents.file(shared)\n');
        expect(out()).toContain('ok    documents.download(shared)\n');
        expect(out()).not.toContain(NA);
        expect(out()).not.toContain(SECRET);
        expect(out()).not.toContain('908');
        expect(fake.callsTo('GET', '/api/files/908')).toHaveLength(2); // the file check, and the metadata that download reads
        expect(fake.callsTo('GET', '/api/files/908/download')).toHaveLength(1);
        expect(fake.callsTo('GET', '/api/files/909')).toEqual([]); // the account's own party: not the one
      });

      it('is a failure of its own line when it cannot be downloaded, and the file check still has its line', async () => {
        const fake = portal({ shared: [theirs] }).on(
          'GET',
          '/api/files/908/download',
          json(500, { title: SECRET }),
        );
        const { out, failures } = await smoke(fake);
        expect(out()).toContain('ok    documents.file(shared)\n');
        expect(out()).toContain('FAIL  documents.download(shared): HTTP_ERROR (HTTP 500)\n');
        expect(out()).not.toContain(SECRET);
        expect(failures).toBeGreaterThan(0);
      });

      it('is a failure, not "not available", when the portal refuses (403) the file or the download of a document that it found', async () => {
        const control = await smoke(portal({ shared: [theirs] }));
        // the file: download reads the file's metadata as well, so both lines fail
        const noFile = portal({ shared: [theirs] }).on('GET', '/api/files/908', json(403));
        const refusedFile = await smoke(noFile);
        expect(refusedFile.out()).toContain('FAIL  documents.file(shared): FORBIDDEN (HTTP 403)\n');
        expect(refusedFile.out()).toContain(
          'FAIL  documents.download(shared): FORBIDDEN (HTTP 403)\n',
        );
        expect(refusedFile.out()).not.toContain('n/a   documents.file(shared)');
        expect(refusedFile.out()).not.toContain('n/a   documents.download(shared)');
        expect(refusedFile.failures).toBe(control.failures + 2);
        // the download alone
        const noDownload = portal({ shared: [theirs] }).on(
          'GET',
          '/api/files/908/download',
          json(403, { title: SECRET }),
        );
        const refusedDownload = await smoke(noDownload);
        expect(refusedDownload.out()).toContain('ok    documents.file(shared)\n');
        expect(refusedDownload.out()).toContain(
          'FAIL  documents.download(shared): FORBIDDEN (HTTP 403)\n',
        );
        expect(refusedDownload.out()).not.toContain('n/a   documents.download(shared)');
        expect(refusedDownload.out()).not.toContain(SECRET);
        expect(refusedDownload.failures).toBe(control.failures + 1);
        expect(refusedDownload.out()).toContain(
          `${refusedDownload.failures} failure(s). Raw responses: `,
        );
      });

      it('is not applicable when the account has none, and when all of them are of its own party', async () => {
        for (const shared of [[], [mine]]) {
          const fake = portal({ shared });
          const { out } = await smoke(fake);
          expect(out(), JSON.stringify(shared)).toContain(
            `${NA} (no document assigned to another party)\n`,
          );
          expect(out()).not.toContain('documents.file(shared)\n');
          expect(fake.callsTo('GET', '/api/files/909')).toEqual([]);
        }
      });

      it('is not applicable when the search for them gave no result', async () => {
        const { out } = await smoke(portal({ shared: 'refused' }));
        expect(out()).toContain('n/a   documents.search(shared) (not available on this portal)\n');
        expect(out()).toContain(`${NA} (documents.search(shared) gave no result)\n`);
      });

      it("may be any document when the account's own party is not known", async () => {
        const fake = portal({ shared: [mine] }).on('GET', '/api/accounts/myself', json(500));
        const { out } = await smoke(fake);
        expect(out()).toContain('ok    documents.file(shared)\n');
        expect(fake.callsTo('GET', '/api/files/909/download')).toHaveLength(1);
      });
    });

    it('asks for the entrance of one unit of each entrance, and says only how many', async () => {
      const fake = portal()
        .on(
          'GET',
          '/api/units',
          page([
            { id: 201, number: SECRET, entranceId: 150 },
            { id: 202, number: SECRET, entranceId: 150 },
            { id: 203, number: SECRET, entranceId: 160 },
          ]),
        )
        .on('GET', '/api/units/203/entrance', { id: 160, propertyId: 101, isProperty: false });
      const { out } = await smoke(fake);
      expect(out()).toContain('ok    units.entrance (2)\n');
      expect(
        fake.calls.filter((c) => c.url.pathname.endsWith('/entrance')).map((c) => c.url.pathname),
      ).toContain('/api/units/201/entrance');
      expect(fake.callsTo('GET', '/api/units/202/entrance')).toEqual([]);
      expect(out()).not.toMatch(/units\.entrance.*(150|160)/);
    });

    it('says why there is no entrance check when there is no unit, or no list of them', async () => {
      const none = await smoke(portal().on('GET', '/api/units', page([])));
      expect(none.out()).toContain('units.entrance: n/a (no unit)\n');
      const unlisted = await smoke(portal().on('GET', '/api/units', json(500, { title: SECRET })));
      expect(unlisted.out()).toContain('FAIL  units.list: HTTP_ERROR (HTTP 500)\n');
      expect(unlisted.out()).toContain('units.entrance: n/a (units.list gave no result)\n');
      expect(unlisted.out()).not.toContain(SECRET);
    });

    it('names a failed entrance by its code, and goes on', async () => {
      const failed = await smoke(
        portal().on('GET', '/api/units/201/entrance', json(500, { title: SECRET })),
      );
      expect(failed.out()).toContain('FAIL  units.entrance: HTTP_ERROR (HTTP 500)\n');
      expect(failed.out()).toContain('ok    consumptions.readings (0)\n');
      expect(failed.out()).not.toContain(SECRET);
    });

    // The tools put such a unit with the unlisted ones and search it on its own, so this is no failure.
    const REFUSED = 'n/a   units.entrance (refused; the unit is searched on its own)\n';

    it.each([403, 404])(
      'says plainly that an entrance answered %i, which the tools tolerate: n/a, no failure, and collectDocuments runs',
      async (status) => {
        const control = await smoke(portal());
        const refused = await smoke(
          portal().on('GET', '/api/units/201/entrance', json(status, { title: SECRET })),
        );
        expect(refused.out()).toContain(REFUSED);
        expect(refused.out()).not.toContain('FAIL  units.entrance');
        expect(refused.out()).not.toContain('units.entrance (not available');
        expect(refused.out()).toContain('ok    collectDocuments\n');
        expect(refused.out()).not.toContain(SECRET);
        expect(refused.failures).toBe(control.failures);
      },
    );

    it('counts the entrances that answered and says that others were refused, when it is both', async () => {
      const fake = portal()
        .on(
          'GET',
          '/api/units',
          page([
            { id: 201, number: SECRET, entranceId: 150 },
            { id: 203, number: SECRET, entranceId: 160 },
          ]),
        )
        .on('GET', '/api/units/203/entrance', { id: 160, propertyId: 101, isProperty: false })
        .on('GET', '/api/units/201/entrance', json(403));
      const { out } = await smoke(fake);
      expect(out()).toContain(
        'ok    units.entrance (1), n/a for 1 (refused; the unit is searched on its own)\n',
      );
    });
  });

  it('writes through the filter for terminals when it is given one', async () => {
    const { out } = await smoke(portal(), true);
    expect(out()).not.toContain('\u001b');
    expect(out()).toContain('ok    me\n');
  });

  it('says whether the account id of the session is the one the portal gives, without printing ids', async () => {
    const same = await smoke(portal());
    expect(same.out()).toContain('account id check: ok\n');
    const other = await smoke(portal({ accountId: 8 }));
    expect(other.out()).toContain('account id check: MISMATCH\n');
    expect(other.out()).not.toMatch(/account id check: .*\d/);
    // A mismatch is a finding, so the run does not end as if all were well.
    expect(other.failures).toBeGreaterThan(same.failures);
  });

  it('counts the file ids of an unfiltered search that the collection does not find, and leaves deleted ones out', async () => {
    const { out } = await smoke(portal());
    // 900, 902, 905 and 907 are live (906 is deleted); the collection finds all but 905.
    expect(out()).toContain(
      'documents.search(unfiltered): 4 file ids, 1 not found by collectDocuments\n',
    );
  });

  it('reports the zone shape of document and meeting dates as counts', async () => {
    const { out } = await smoke(portal());
    expect(out()).toContain('date zone, documents.date: Z 1, none 1, absent 1\n');
    expect(out()).toContain('date zone, conferences.date: offset 1\n');
  });

  it('reports filesize against the downloaded bytes as a ratio only', async () => {
    const bytes = await smoke(portal({ files: [2048, 2048, 3000, 3000] }));
    expect(bytes.out()).toContain(
      'filesize / downloaded bytes: 1.000, 1.000 (about 1: bytes; about 0.001: kilobytes)\n',
    );
    const kilobytes = await smoke(portal({ files: [2, 2048, 3, 3000] }));
    expect(kilobytes.out()).toContain(
      'filesize / downloaded bytes: 0.0009766, 0.001000 (about 1: bytes; about 0.001: kilobytes)\n',
    );
  });

  it('says so when no file has a size to compare', async () => {
    const fake = portal();
    fake
      .on('GET', '/api/files/900', { id: 900 })
      .on('GET', '/api/files/902', { id: 902, filesize: null });
    const { out } = await smoke(fake);
    expect(out()).toContain('filesize / downloaded bytes: n/a (no filesize)\n');
    expect(out()).not.toContain('filesize / downloaded bytes: no file');
  });

  it.each([
    ['the keychain entry is gone', (store: Map<string, string>) => store.clear()],
    [
      'the entry cannot be read as a session',
      (store: Map<string, string>) => store.set('facilioo-cli|home/tokens', 'not a session'),
    ],
  ])(
    'says so when the stored session is not there by the time the ids are compared (%s)',
    async (_what, wipe) => {
      const fake = portal();
      // The portal answers, and the session is gone from the keychain in the same moment.
      let spoil = () => {};
      fake.on('GET', '/api/accounts/myself', () => {
        spoil();
        return json(200, { id: 7, partyId: 55 });
      });
      const h = harness({ fetch: fake.fetch });
      await seedLogin(h);
      spoil = () => wipe(h.keyring.store);
      let text = '';
      await runSmoke(h.deps, { write: (s: string) => (text += s) });
      expect(text).toContain('ok    me\n');
      expect(text).toContain('account id check: n/a (no stored session)\n');
      expect(text).not.toMatch(/account id check: (ok|MISMATCH)/);
    },
  );

  it('does not start without a profile, and makes no request', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch });
    // No profile at all: nothing to open.
    await expect(runSmoke(h.deps, { write: () => undefined })).rejects.toThrow(/no profile yet/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('smoke check: lines that depend on an earlier check', () => {
  const FILESIZE = 'filesize / downloaded bytes: ';

  it('works the filesize and date lines out from the unfiltered search when the collection is not there', async () => {
    const fake = portal();
    // collectDocuments needs the document groups; this portal does not offer them.
    fake.on('GET', '/api/document-groups', json(403, { title: SECRET }));
    const control = await smoke(portal());
    const { out, failures } = await smoke(fake);
    expect(out()).toContain('n/a   collectDocuments (not available on this portal)\n');
    expect(out()).toContain(
      'documents.search(unfiltered): n/a (collectDocuments gave no result)\n',
    );
    // The first two files of the search are 905 (3 / 3000) and 900 (2048 / 2048): not the two that the collection would give.
    expect(out()).toContain(
      `${FILESIZE}0.001000, 1.000 (about 1: bytes; about 0.001: kilobytes)\n`,
    );
    // 905 and 902 have no zone, 900 has one, 907 has no date (906 is deleted).
    expect(out()).toContain('date zone, documents.date: Z 1, none 2, absent 1\n');
    expect(out()).not.toContain('FAIL  collectDocuments');
    // Not a failure: the portal does not offer it.
    expect(failures).toBe(control.failures);
  });

  it('works them out from the search by property when the unfiltered search finds nothing either', async () => {
    const fake = portal({ unfiltered: 'nothing' });
    fake.on('GET', '/api/document-groups', json(403, { title: SECRET }));
    const { out } = await smoke(fake);
    expect(out()).toContain('ok    documents.search(unfiltered) (0)\n');
    expect(out()).toContain(`${FILESIZE}1.000 (about 1: bytes; about 0.001: kilobytes)\n`);
    expect(out()).toContain('date zone, documents.date: Z 1\n');
  });

  it('still gives the ratio when the unfiltered search is empty but the collection is not', async () => {
    const { out } = await smoke(portal({ unfiltered: 'nothing' }));
    expect(out()).toContain(
      'documents.search(unfiltered): 0 file ids, 0 not found by collectDocuments\n',
    );
    expect(out()).toContain(`${FILESIZE}1.000, 1.000 (about 1: bytes; about 0.001: kilobytes)\n`);
    expect(out()).toContain('date zone, documents.date: Z 1, none 1, absent 1\n');
  });

  it.each([
    ['403', json(403, { title: SECRET })],
    ['500', json(500, { title: SECRET })],
  ])(
    'says n/a, line by line, and goes on when every document search answers %s',
    async (status, reply) => {
      const fake = portal();
      fake.on('POST', '/api/documents/search', reply);
      const { out, failures } = await smoke(fake);
      const text = out();
      expect(text).not.toContain(SECRET);
      expect(text).toContain(
        `${status === '403' ? 'n/a  ' : 'FAIL '} documents.search(unfiltered)`,
      );
      expect(text).toContain(
        'documents.search(unfiltered): n/a (the unfiltered search gave no result)\n',
      );
      expect(text).toContain(`${FILESIZE}n/a (no document)\n`);
      expect(text).toContain('date zone, documents.date: n/a (no document)\n');
      // The checks after them ran.
      expect(text).toContain('ok    consumptions.readings (0)\n');
      expect(text).toContain('date zone, conferences.date: offset 1\n');
      expect(failures).toBeGreaterThanOrEqual(status === '403' ? 1 : 2);
    },
  );

  it('names the reason of every n/a line, and has a line for each of them even when nothing is there', async () => {
    const fake = new FakeApi().on('GET', /^\/api\//, page([])).on('POST', /\/search$/, page([]));
    fake
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
      .on('GET', '/api/parties/myself', { id: 55 });
    const { out } = await smoke(fake);
    expect(out()).toContain(
      'documents.search(unfiltered): 0 file ids, 0 not found by collectDocuments\n',
    );
    expect(out()).toContain(`${FILESIZE}n/a (no document)\n`);
    expect(out()).toContain('date zone, documents.date: n/a (no document)\n');
    expect(out()).toContain('date zone, conferences.date: n/a (no meeting)\n');
  });

  it('says so when the meetings could not be listed', async () => {
    const fake = portal();
    fake.on('GET', '/api/conferences', json(500, { title: SECRET }));
    const { out } = await smoke(fake);
    expect(out()).toContain('FAIL  conferences.list: HTTP_ERROR (HTTP 500)\n');
    expect(out()).toContain('date zone, conferences.date: n/a (conferences.list gave no result)\n');
  });

  it('says that the account id check has nothing to check when me failed, and goes on', async () => {
    const fake = portal();
    fake.on('GET', '/api/accounts/myself', json(500, { title: SECRET }));
    const { out, failures } = await smoke(fake);
    expect(out()).toContain('FAIL  me: HTTP_ERROR (HTTP 500)\n');
    expect(out()).toContain('account id check: n/a (me failed)\n');
    expect(out()).not.toMatch(/account id check: (ok|MISMATCH)/);
    expect(out()).toContain('ok    properties.list (1)\n');
    expect(failures).toBeGreaterThan(1);
  });
});

describe('smoke check: a portal that wants a login', () => {
  const PATHS = (fake: FakeApi) =>
    [...new Set(fake.calls.map((c) => `${c.method} ${c.url.pathname}`))].sort();

  it('says to log in and stops after the first answer that asks for it, without another request', async () => {
    const fake = refusingPortal().on('GET', '/api/accounts/myself', json(401, { title: SECRET }));
    const { out, failures } = await smoke(fake);
    expect(out()).toMatch(
      /^FAIL {2}me: AUTH_REQUIRED\nlog in first \(facilioo login\)\n\n1 failure\(s\)\. Raw responses: /,
    );
    expect(out()).not.toContain(SECRET);
    // Nothing of the checks after `me`, and no request for them: the account, the party, and the refresh of the token.
    expect(out()).not.toContain('properties.list');
    expect(out()).not.toContain('account id check');
    expect(PATHS(fake)).toEqual([
      'GET /api/accounts/myself',
      'GET /api/parties/myself',
      'POST /api/auth/refresh',
    ]);
    // The answer to `me` is not asked for a second time: there is nothing to tell its 401 from.
    expect(fake.callsTo('GET', '/api/accounts/myself')).toHaveLength(1);
    expect(failures).toBe(1);
  });

  it('does not try the remembered password again after the portal has refused it', async () => {
    const fake = refusingPortal().on('GET', '/api/accounts/myself', json(401));
    const h = harness({ fetch: fake.fetch });
    await seed(h, {
      tokens: (await import('./session-helpers.js')).LIVE,
      password: 'correct horse battery staple',
    });
    configured(h);
    let text = '';
    const failures = await runSmoke(h.deps, { write: (s: string) => (text += s) });
    // The client tried the password once, when its session was turned away; the answer was a refusal.
    expect(fake.calls.filter((c) => c.url.pathname === '/api/auth/login')).toHaveLength(1);
    expect(text).toContain('FAIL  me: LOGIN\nlog in first (facilioo login)\n');
    expect(text).not.toContain('correct horse');
    expect(text).not.toContain('properties.list');
    expect(PATHS(fake).filter((p) => p.startsWith('GET /api/') && !p.includes('myself'))).toEqual(
      [],
    );
    expect(failures).toBe(1);
  });

  /** A portal that answers `me` as it should for the first `ok` calls of each of its two routes, and then as `after`. */
  function sessionEndsAfter(fake: FakeApi, ok: number, after: () => Response) {
    fake
      .on('GET', '/api/accounts/myself', (_req, _body, call) =>
        call <= ok ? json(200, { id: 7, partyId: 55 }) : after(),
      )
      .on('GET', '/api/parties/myself', (_req, _body, call) =>
        call <= ok ? json(200, { id: 55 }) : after(),
      );
  }
  const RENEWED = { accessToken: 'renewed', refreshToken: AUTH_SESSION('r-renewed') };
  const calls = (fake: FakeApi, path: string) => fake.calls.filter((c) => c.url.pathname === path);
  /** The calls of `/api/accounts/myself` that are no probe: the check of `me` (`collectDocuments` makes none). */
  const MES_BEFORE_PROBES = 1;

  it('stops at an answer later in the run when the session has ended meanwhile: me is turned away too', async () => {
    const fake = portal();
    sessionEndsAfter(fake, 1, () => json(401, { title: SECRET }));
    fake
      .on('GET', '/api/properties', json(401, { title: SECRET }))
      .on('POST', '/api/auth/refresh', json(401));
    const { out, failures } = await smoke(fake);
    expect(out()).toContain('ok    me\n');
    expect(out()).toContain(
      'FAIL  properties.list: AUTH_REQUIRED\nlog in first (facilioo login)\n\n',
    );
    expect(out()).not.toContain('units.list');
    expect(out()).not.toContain(SECRET);
    expect(failures).toBe(1);
    // `me` was asked once more, after the endpoint's 401.
    expect(calls(fake, '/api/accounts/myself')).toHaveLength(2);
  });

  it("goes on when an endpoint's own 401 comes with a session that still works: its line, and no stop", async () => {
    const control = await smoke(portal());
    const fake = portal();
    // The portal turns this one route away whatever the token, and renews the session when it is asked to.
    fake
      .on('GET', '/api/properties', json(401, { title: SECRET }))
      .on('POST', '/api/auth/refresh', RENEWED);
    const { out, failures } = await smoke(fake);
    const lines = out().split('\n');
    expect(lines).toContain('FAIL  properties.list: AUTH_REQUIRED (HTTP 401)');
    // The only other line of the kind is the collection, which lists the properties; nothing says to log in or ends the run.
    expect(lines.filter((l) => l.includes('AUTH_REQUIRED'))).toEqual([
      'FAIL  properties.list: AUTH_REQUIRED (HTTP 401)',
      'FAIL  collectDocuments: AUTH_REQUIRED (HTTP 401)',
    ]);
    expect(out()).not.toContain('log in first');
    expect(out()).toContain('ok    units.list');
    expect(out()).toContain('ok    consumptions.readings (0)\n');
    expect(out()).toMatch(/\n\n\d+ failure\(s\)\. Raw responses: /);
    expect(out()).not.toContain(SECRET);
    // Every FAIL line is counted, and the checks that need a property did not run (there is none).
    expect(failures).toBe(lines.filter((l) => l.startsWith('FAIL  ')).length);
    expect(out()).not.toContain('properties.get');
    expect(control.out()).toContain('properties.get');
    // The session was renewed (once: after that the token is the new one), and `me` was asked once more for each such 401.
    expect(calls(fake, '/api/auth/refresh').length).toBeGreaterThanOrEqual(1);
    expect(calls(fake, '/api/accounts/myself')).toHaveLength(MES_BEFORE_PROBES + 2);
  });

  it('asks `me` once for each such 401, and stops only when `me` is refused', async () => {
    const fake = portal();
    fake
      .on('GET', '/api/properties', json(401))
      .on('GET', '/api/inquiries', json(401))
      .on('POST', '/api/auth/refresh', RENEWED);
    const { out } = await smoke(fake);
    expect(out()).toContain('FAIL  properties.list: AUTH_REQUIRED (HTTP 401)\n');
    expect(out()).toContain('FAIL  inquiries.list: AUTH_REQUIRED (HTTP 401)\n');
    expect(calls(fake, '/api/accounts/myself')).toHaveLength(MES_BEFORE_PROBES + 3);
    expect(out()).not.toContain('log in first');
  });

  it('goes on when `me` fails for another reason than a login when asked again', async () => {
    const fake = portal();
    sessionEndsAfter(fake, 1, () => json(500, { title: SECRET }));
    fake.on('GET', '/api/properties', json(401)).on('POST', '/api/auth/refresh', RENEWED);
    const { out } = await smoke(fake);
    expect(out()).toContain('FAIL  properties.list: AUTH_REQUIRED (HTTP 401)\n');
    expect(out()).not.toContain('log in first');
    expect(out()).not.toContain('slow down');
    expect(out()).toContain('ok    consumptions.readings (0)\n');
  });

  it('stops when `me`, asked again, says that the portal wants a slower pace', async () => {
    const fake = portal();
    sessionEndsAfter(fake, 1, () => json(429, {}, { 'retry-after': '3' }));
    fake.on('GET', '/api/properties', json(401)).on('POST', '/api/auth/refresh', RENEWED);
    const { out } = await smoke(fake);
    expect(out()).toContain(
      'FAIL  properties.list: AUTH_REQUIRED (HTTP 401)\nthe portal asks to slow down; try later\n\n',
    );
    expect(out()).not.toContain('log in first');
    expect(out()).not.toContain('units.list');
  });

  it('stops at a 429 of any check, with no request after it', async () => {
    const fake = portal();
    fake.on('GET', '/api/properties', json(429, { title: SECRET }, { 'retry-after': '3' }));
    const { out, failures } = await smoke(fake);
    expect(out()).toContain(
      'FAIL  properties.list: RATE_LIMITED (HTTP 429)\nthe portal asks to slow down; try later\n\n',
    );
    expect(out()).not.toContain('log in first');
    expect(out()).not.toContain('units.list');
    expect(out()).not.toContain(SECRET);
    expect(failures).toBe(1);
    expect(fake.calls.at(-1)?.url.pathname).toBe('/api/properties');
  });

  it('stops at a 429 of `me` too', async () => {
    const fake = portal();
    fake.on('GET', '/api/accounts/myself', json(429, {}));
    const { out } = await smoke(fake);
    expect(out()).toContain(
      'FAIL  me: RATE_LIMITED (HTTP 429)\nthe portal asks to slow down; try later\n\n',
    );
    expect(out()).not.toContain('properties.list');
  });
});

describe('stopReasonOf', () => {
  it.each([
    [new FaciliooError('AUTH_FAILED', 'x'), 'login'],
    [new FaciliooError('AUTH_FAILED', 'x', { status: 401 }), 'login'],
    [new CliError('x', EXIT.LOGIN), 'login'],
    [new FaciliooError('RATE_LIMITED', 'x', { status: 429 }), 'slow'],
    [new FaciliooError('AUTH_REQUIRED', 'x', { status: 401 }), 'unclear'],
  ] as const)('%s ends the run: %s', (e, reason) => {
    expect(stopReasonOf(e)).toBe(reason);
  });

  it.each([
    new FaciliooError('FORBIDDEN', 'x', { status: 403 }),
    new FaciliooError('NOT_FOUND', 'x'),
    new FaciliooError('NETWORK', 'x'),
    new FaciliooError('HTTP_ERROR', 'x', { status: 500 }),
    new FaciliooError('SCHEMA_MISMATCH', 'x'),
    new CliError('x', EXIT.UNREACHABLE),
    new CliError('x', EXIT.USAGE),
    new TypeError('x'),
    'AUTH_FAILED',
    undefined,
  ])('%s does not', (e) => {
    expect(stopReasonOf(e)).toBeUndefined();
  });
});

describe('smoke check: what the guard refuses inside the run', () => {
  it('names a refusal, however the client has wrapped it', async () => {
    const fake = portal();
    // A POST that the portal answers with a redirect: Node's fetch fails it as `unexpected redirect` when it was told not to
    // follow, and the guard (which told it so) turns that into a refusal.
    const redirecting: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (
        req.method === 'POST' &&
        new URL(req.url).pathname === '/api/documents/search' &&
        req.redirect === 'error'
      ) {
        const body = (await req.clone().json()) as object;
        if (Object.keys(body).length === 0)
          throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      }
      return fake.fetch(req);
    };
    const h = harness({ fetch: redirecting });
    await seedLogin(h);
    let text = '';
    const failures = await runSmoke(h.deps, { write: (s: string) => (text += s) });
    expect(text).toContain('FAIL  documents.search(unfiltered): REFUSED BY SMOKE GUARD\n');
    expect(text).toContain(
      'documents.search(unfiltered): n/a (the unfiltered search gave no result)\n',
    );
    // Not mistaken for a lost connection, and not the end of the run.
    expect(text).not.toContain('NETWORK');
    expect(text).toContain('ok    consumptions.readings (0)\n');
    expect(failures).toBeGreaterThan(0);
    expect(portalWrites(fake)).toEqual([]);
  });
});

describe('describeFailure', () => {
  const refusal = () => new SmokeRefusal(`smoke check refused to send DELETE /api/${SECRET}`);

  it('names the refusal of the guard wherever it sits in the chain', () => {
    expect(describeFailure(refusal())).toBe('REFUSED BY SMOKE GUARD');
    const wrapped = new FaciliooError('NETWORK', SECRET, { cause: refusal() });
    expect(describeFailure(wrapped)).toBe('REFUSED BY SMOKE GUARD');
    const deeper = new CliError(SECRET, EXIT.UNREACHABLE, {
      cause: new FaciliooError('NETWORK', SECRET, {
        cause: new TypeError('x', { cause: refusal() }),
      }),
    });
    expect(describeFailure(deeper)).toBe('REFUSED BY SMOKE GUARD');
  });

  it('gives the code and the status of an error of the client, and only those', () => {
    expect(describeFailure(new FaciliooError('HTTP_ERROR', SECRET, { status: 500 }))).toBe(
      'HTTP_ERROR (HTTP 500)',
    );
    expect(describeFailure(new FaciliooError('NETWORK', SECRET))).toBe('NETWORK');
    expect(
      describeFailure(
        new FaciliooError('NETWORK', SECRET, {
          cause: new TypeError('fetch failed', { cause: new Error('ECONNRESET') }),
        }),
      ),
    ).toBe('NETWORK');
  });

  it('gives the name of the exit code for an error of the CLI', () => {
    expect(describeFailure(new CliError(SECRET, EXIT.LOGIN))).toBe('LOGIN');
    expect(describeFailure(new CliError(SECRET, EXIT.USAGE))).toBe('USAGE');
    expect(describeFailure(new CliError(SECRET, EXIT.UNREACHABLE))).toBe('UNREACHABLE');
  });

  it('gives the class of anything else, and never the message', () => {
    expect(describeFailure(new TypeError(SECRET))).toBe('ERROR (TypeError)');
    expect(describeFailure(SECRET)).toBe('ERROR (not an Error)');
    expect(describeFailure(undefined)).toBe('ERROR (not an Error)');
  });

  it('ends on a cycle and on a cause that cannot be read', () => {
    const loop = new Error(SECRET);
    (loop as { cause?: unknown }).cause = loop;
    expect(describeFailure(loop)).toBe('ERROR (Error)');
    const hostile = new Error(SECRET);
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('no');
      },
    });
    expect(describeFailure(hostile)).toBe('ERROR (Error)');
    const long = Array.from({ length: 50 }).reduce<Error>(
      (cause) => new Error('x', { cause }),
      new Error('end'),
    );
    expect(describeFailure(long)).toBe('ERROR (Error)');
  });
});

describe('startupFailure', () => {
  it('prints the message and the hint of an error of the CLI', () => {
    const e = new CliError('no profile yet', EXIT.USAGE, { hint: 'run: facilioo login' });
    expect(startupFailure(e, false)).toBe('error: no profile yet\nhint: run: facilioo login\n');
  });

  it.each([false, true])('prints a code only for anything else, with debug %s', (debug) => {
    const text = (e: unknown) => startupFailure(e, debug);
    expect(text(new FaciliooError('HTTP_ERROR', SECRET, { status: 500 }))).toBe(
      'error: HTTP_ERROR (HTTP 500)\n',
    );
    expect(text(new FaciliooError('SCHEMA_MISMATCH', SECRET))).toBe('error: SCHEMA_MISMATCH\n');
    expect(text(new TypeError(SECRET))).toBe('error: ERROR (TypeError)\n');
    expect(text(SECRET)).toBe('error: ERROR (not an Error)\n');
    expect(text(new FaciliooError('NETWORK', SECRET, { cause: new SmokeRefusal(SECRET) }))).toBe(
      'error: REFUSED BY SMOKE GUARD\n',
    );
  });

  it('is what the program writes when there is no profile', async () => {
    const h = harness({ fetch: portal().fetch });
    const e = await runSmoke(h.deps, { write: () => undefined }).catch((x: unknown) => x);
    expect(startupFailure(e, false)).toMatch(/^error: .*no profile yet/);
  });
});

describe('smoke check: a capture that cannot be saved', () => {
  it('does not fail the read, and says at the end how many responses were lost', async () => {
    const control = await smoke(portal());
    const h = harness({ fetch: portal().fetch });
    await seedLogin(h);
    // `captures` is a file, so that no folder can be made below it.
    mkdirSync(h.deps.env.FACILIOO_CACHE_DIR!, { recursive: true });
    writeFileSync(join(h.deps.env.FACILIOO_CACHE_DIR!, 'captures'), 'in the way');
    let text = '';
    const failures = await runSmoke(h.deps, { write: (s: string) => (text += s) });
    expect(failures).toBe(control.failures);
    expect(text).toContain('ok    me\n');
    expect(text).toContain('ok    properties.list (1)\n');
    expect(text).not.toContain(SECRET);
    const lost = /^(\d+) raw response\(s\) could not be saved$/m.exec(text);
    expect(lost).not.toBeNull();
    expect(Number(lost![1])).toBeGreaterThan(10);
    // After the summary line, which is as it was.
    expect(text).toMatch(
      /\n\n\d+ failure\(s\)\. Raw responses: .*\n\d+ raw response\(s\) could not be saved\n$/,
    );
    expect(control.out()).not.toContain('could not be saved');
  });
});

describe('smoke check: the base URL', () => {
  function withBaseUrl(baseUrl: string) {
    const fake = portal();
    const h = harness({ fetch: fake.fetch });
    configured(h, { profiles: { home: { username: EMAIL, baseUrl } }, defaultProfile: 'home' });
    return { fake, h };
  }

  it.each([
    'https://api.example.com/v2',
    'https://api.example.com/v2/',
    'https://api.example.com/api',
    'https://api.example.com//',
  ])('refuses %s, which has a path, before any request, without repeating it', async (baseUrl) => {
    const { fake, h } = withBaseUrl(baseUrl);
    const e = await runSmoke(h.deps, { write: () => undefined }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(EXIT.USAGE);
    expect((e as CliError).message).toBe('the smoke check supports base URLs without a path');
    expect(startupFailure(e, false)).not.toContain('example.com');
    expect(fake.calls).toHaveLength(0);
  });

  it.each(['https://api.facilioo.de', 'https://api.facilioo.de/'])(
    'accepts %s',
    async (baseUrl) => {
      const { h } = withBaseUrl(baseUrl);
      await seed(h, { tokens: (await import('./session-helpers.js')).LIVE });
      let text = '';
      await runSmoke(h.deps, { write: (s: string) => (text += s) });
      expect(text).toContain('ok    me\n');
    },
  );
});

describe('smoke check: a base URL that the client would refuse', () => {
  // Written to the file as it is: the test helpers would refuse it already.
  function withRawBaseUrl(baseUrl: string) {
    const fake = portal();
    const h = harness({ fetch: fake.fetch });
    const dir = h.deps.env.FACILIOO_CONFIG_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        version: 1,
        profiles: { home: { username: EMAIL, baseUrl } },
        defaultProfile: 'home',
      }),
    );
    return { fake, h };
  }

  it.each([
    ['not a url', 'not a valid URL'],
    ['http://example.com', 'must use https'],
    ['https://example.com?token=SECRET-IN-QUERY', 'must not have a query string'],
    ['https://example.com#SECRET-IN-FRAGMENT', 'must not have a query string'],
    ['https://user:SECRET-PASSWORD@example.com', 'must not contain a user name or password'],
  ])(
    'refuses %s before any request, by the config check, and prints the rule without the URL',
    async (baseUrl, rule) => {
      const { fake, h } = withRawBaseUrl(baseUrl);
      const e = await runSmoke(h.deps, { write: () => undefined }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CliError);
      const text = startupFailure(e, false);
      expect(text).toContain(rule);
      expect(text).not.toMatch(/example\.com|SECRET/);
      expect(fake.calls).toHaveLength(0);
    },
  );
});

describe('isDirectRun', () => {
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), 'smoke-run-'));
    onTestFinished(() => rmSync(d, { recursive: true, force: true }));
    return d;
  };

  it('is true for the module itself, with the extension or without it, and for a path that is not written in full', () => {
    const d = dir();
    const url = pathToFileURL(join(d, 'smoke.js')).href;
    expect(isDirectRun(join(d, 'smoke.js'), url)).toBe(true);
    expect(isDirectRun(join(d, 'smoke'), url)).toBe(true);
    expect(isDirectRun(join(d, 'smoke.ts'), url)).toBe(true);
    expect(isDirectRun(relative(process.cwd(), join(d, 'smoke.js')), url)).toBe(true);
    expect(isDirectRun(join(d, '.', 'sub', '..', 'smoke'), url)).toBe(true);
  });

  it('is false for anything else, and does not throw', () => {
    const d = dir();
    const url = pathToFileURL(join(d, 'smoke.js')).href;
    expect(isDirectRun(join(d, 'smoke-main.js'), url)).toBe(false);
    expect(isDirectRun(join(d, 'index.js'), url)).toBe(false);
    expect(isDirectRun(join(dir(), 'smoke.js'), url)).toBe(false);
    expect(isDirectRun(undefined, url)).toBe(false);
    expect(isDirectRun('', url)).toBe(false);
    expect(isDirectRun(join(d, 'smoke.js'), 'not a url')).toBe(false);
  });

  it.runIf(process.platform === 'win32')('does not mind the case of a Windows path', () => {
    const d = dir();
    const url = pathToFileURL(join(d, 'smoke.js')).href;
    expect(isDirectRun(join(d, 'smoke.js').toUpperCase(), url)).toBe(true);
  });

  it('knows what to say: where the check is started from', () => {
    expect(DIRECT_RUN_MESSAGE).toContain('npm run smoke');
    expect(DIRECT_RUN_MESSAGE.startsWith('error: ')).toBe(true);
  });
});
