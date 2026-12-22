import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeClient } from '../../client/test/helpers.js';
import { MappingZ } from '../src/sync/layout.js';
import { runSync } from '../src/sync/run.js';
import { seedLogin } from './fixtures.js';
import { fakeSignals, harness } from './harness.js';
import { CONTENT, syncPortal, type Item } from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test; the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

/**
 * The collection puts the documents with a property before those with none, and the sync used to depend on it: a file that
 * was written was registered only with the folder it was written for, so a root that had been listed before (the output
 * folder, for a document with no property) did not know it. Nothing may depend on that order, so these tests give the
 * documents in another one.
 */
const order = vi.hoisted(() => ({ fileIds: [] as number[] }));
vi.mock('../src/sync/collect.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sync/collect.js')>();
  return {
    ...actual,
    collectDocuments: async (...args: Parameters<typeof actual.collectDocuments>) => {
      const collected = await actual.collectDocuments(...args);
      if (order.fileIds.length > 0) {
        const rank = (fileId: number) => order.fileIds.indexOf(fileId);
        collected.documents.sort((a, b) => rank(a.doc.fileId) - rank(b.doc.fileId));
      }
      return collected;
    },
  };
});

const P900 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne', '2026-11-30 WP 2027.pdf');
const P902 = (out: string) => join(out, 'account', 'Abrechnungen', '2026-12-16 Rundschreiben.pdf');
const P905 = (out: string) => join(out, 'account', 'Sonstiges', '2026-02-20 Beschlussvorlage.pdf');

/** The fixture portal, with 905 (no property) holding the very bytes of 900 (property 101). */
async function setup() {
  const fake = syncPortal().on('GET', '/b/905', () => new Response(new Uint8Array(CONTENT[900]!)));
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, out: join(h.dir, 'out') };
}

async function sync(h: Awaited<ReturnType<typeof setup>>['h'], out: string) {
  h.reset();
  const code = await h.run('--json', 'documents', 'sync', '--out', out);
  return [code, JSON.parse(h.out()).items as Item[]] as const;
}

describe('a file that was written is found by a document that is looked for in a folder that was listed before', () => {
  it.each([
    ['the usual order (those with a property first)', [] as number[]],
    [
      'a document with no property, then one with a property, then one with no property',
      [902, 903, 900, 904, 901, 905],
    ],
  ])('under the output folder: %s', async (_what, fileIds) => {
    order.fileIds = fileIds;
    try {
      const { h, out } = await setup();
      const [code, items] = await sync(h, out);
      expect(code).toBe(0);
      if (fileIds.length > 0) expect(items.map((i) => i.fileId)).toEqual(fileIds);
      // 905 has the content of 900: whichever comes first, the second finds the first, and no second copy is made
      expect(items.find((i) => i.fileId === 900)).toMatchObject({ action: 'new', path: P900(out) });
      expect(items.find((i) => i.fileId === 905)).toMatchObject({
        action: 'present',
        path: P900(out),
      });
      expect(items.find((i) => i.fileId === 902)).toMatchObject({ action: 'new', path: P902(out) });
      expect(existsSync(P905(out))).toBe(false);
      expect(readFileSync(P900(out))).toEqual(CONTENT[900]);
    } finally {
      order.fileIds = [];
    }
  });

  it('in a mapped folder inside the output folder as well', async () => {
    order.fileIds = [902, 903, 900, 904, 901, 905];
    try {
      const { h, out } = await setup();
      const root = join(out, 'Verwaltung');
      mkdirSync(root, { recursive: true });
      const mapping = join(h.dir, 'mapping.json');
      writeFileSync(mapping, JSON.stringify({ properties: { '101': root } }));
      expect(await h.run('config', 'set', 'sync.mapping', mapping)).toBe(0);
      const [code, items] = await sync(h, out);
      expect(code).toBe(0);
      const written = items.find((i) => i.fileId === 900)!;
      expect(written.action).toBe('new');
      expect(written.path.startsWith(root)).toBe(true);
      expect(items.find((i) => i.fileId === 905)).toMatchObject({
        action: 'present',
        path: written.path,
      });
      expect(existsSync(P905(out))).toBe(false);
    } finally {
      order.fileIds = [];
    }
  });
});

describe('on macOS, folders are the same folder by the names that key() folds (case, NFC)', () => {
  /**
   * A document with no property is looked for in every mapped folder, and a document with a property writes into its own.
   * Two entries of the mapping can name one folder (macOS does not tell them apart): they are one index, whichever spelling
   * came first, and what is written through the other spelling has to be registered with it all the same.
   */
  async function run(first: string, second: string) {
    const fake = syncPortal().on(
      'GET',
      '/b/905',
      () => new Response(new Uint8Array(CONTENT[900]!)), // 905 (no property) holds the very bytes of 900 (property 101)
    );
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    const out = join(h.dir, 'out');
    // the keys of a record that look like numbers come in ascending order: 77 is met before 101
    const properties = { '77': join(h.dir, first), '101': join(h.dir, second) };
    mkdirSync(properties['77'], { recursive: true });
    order.fileIds = [902, 903, 900, 904, 901, 905];
    try {
      const report = await runSync(makeClient(fake), {
        out,
        mapping: MappingZ.parse({ properties }),
        dryRun: false,
        statePath: join(h.dir, 'state.json'),
        profile: 'home',
        signals: fakeSignals(),
        cwd: h.dir,
        platform: 'darwin',
        now: () => new Date('2026-12-20T12:00:00Z'),
      });
      return { report, out };
    } finally {
      order.fileIds = [];
    }
  }

  it.each([
    ['in another case', 'Gemeinsam', 'GEMEINSAM'],
    ['composed and decomposed', 'Pr\u00fcfung', 'Pru\u0308fung'],
  ])(
    'registers a file written through a spelling of the folder that is another one: %s',
    async (_what, first, second) => {
      const { report, out } = await run(first, second);
      expect(report.errors).toEqual([]);
      const written = report.items.find((i) => i.fileId === 900)!;
      expect(written.action).toBe('new');
      expect(written.path.startsWith(join(out, '..', second))).toBe(true);
      // 905 has the content of 900 and comes after it: it finds it in the folder, which was listed before 900 was written
      expect(report.items.find((i) => i.fileId === 905)).toMatchObject({
        action: 'present',
        path: written.path,
      });
      expect(existsSync(P905(out))).toBe(false);
    },
  );
});
