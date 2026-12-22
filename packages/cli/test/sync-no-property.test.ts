import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedLogin } from './fixtures.js';
import { harness, type Harness } from './harness.js';
import {
  CONTENT,
  downloads,
  filesUnder,
  folderLink,
  renameSettled,
  syncPortal,
  type Item,
} from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test; the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

// What the file system says is real; the listings of folders are counted (and one of them can be made to fail).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

afterEach(() => {
  vi.mocked(readdirSync).mockReset(); // back to the real one
});

/**
 * A document that has no property (assigned to a party, or on a unit whose property is not listed) is written under
 * `<out>/account/`, but it may have been filed by hand into a folder of a property. The fixture portal has three of them
 * (902, 903, 905) and three that belong to the property 101 (900, 904, 901); their content is in `CONTENT`.
 */
const NO_PROPERTY = [902, 903, 905];

const P902 = (out: string) => join(out, 'account', 'Abrechnungen', '2026-12-16 Rundschreiben.pdf');
const P903 = (out: string) => join(out, 'account', 'Sonstiges', '2026-01-10 Mietvertrag.pdf');
const P905 = (out: string) => join(out, 'account', 'Sonstiges', '2026-02-20 Beschlussvorlage.pdf');
const P900 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne', '2026-11-30 WP 2027.pdf');

async function setup() {
  const fake = syncPortal();
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, out: join(h.dir, 'out') };
}

const STATE = (h: Harness) => join(h.deps.env.FACILIOO_CONFIG_DIR!, 'sync-state.home.json');
const stateOf = (h: Harness) =>
  JSON.parse(readFileSync(STATE(h), 'utf8')) as { files: Record<string, { path: string }> };

/** `facilioo config set sync.mapping`, with the given property folders (each must exist when a document is placed there). */
async function mapped(h: Harness, properties: Record<string, string>): Promise<void> {
  const file = join(h.dir, 'mapping.json');
  writeFileSync(file, JSON.stringify({ properties }));
  expect(await h.run('config', 'set', 'sync.mapping', file)).toBe(0);
  h.reset();
}

/** A file somewhere, with the content of document `fileId`. */
function fileWithContentOf(fileId: number, ...path: string[]): string {
  const file = join(...path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, CONTENT[fileId]!);
  return file;
}

interface Report {
  items: Item[];
  errors: { fileId: number; message: string; hint?: string; path?: string }[];
  stopped?: unknown;
}

/** One sync run as JSON: its exit code and its report. */
async function sync(h: Harness, out: string, ...flags: string[]): Promise<[number, Report]> {
  h.reset();
  const code = await h.run('--json', 'documents', 'sync', '--out', out, ...flags);
  return [code, JSON.parse(h.out()) as Report];
}

const itemOf = (report: Report, fileId: number) => report.items.find((i) => i.fileId === fileId);
const listings = (folder: string) =>
  vi.mocked(readdirSync).mock.calls.filter((c) => String(c[0]) === folder).length;

describe.each([
  ['a dry run', ['--dry-run']],
  ['a real run', []],
] as const)('a document with no property: %s', (_what, flags) => {
  const dry = flags.length > 0;

  it('is present when its content is already in a folder of a mapped property, however deep, and nothing is written for it', async () => {
    const { h, fake, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    const filed = fileWithContentOf(902, root, 'Eigentümerversammlungen', '2026', 'Anhang.pdf');
    await mapped(h, { '101': root });
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'present', path: filed });
    // the others of the account are new, under account/; the document of the property goes to its mapped folder
    expect(report.items.filter((i) => NO_PROPERTY.includes(i.fileId) && i.fileId !== 902)).toEqual([
      expect.objectContaining({ fileId: 903, action: 'new', path: P903(out) }),
      expect.objectContaining({ fileId: 905, action: 'new', path: P905(out) }),
    ]);
    expect(existsSync(P902(out))).toBe(false);
    expect(readFileSync(filed)).toEqual(CONTENT[902]);
    expect(filesUnder(join(root, 'Eigentümerversammlungen'))).toEqual([filed]); // no second copy beside it
    if (dry) {
      expect(existsSync(STATE(h))).toBe(false);
      expect(downloads(fake)).toBeGreaterThanOrEqual(1); // a candidate of the same size is compared
    } else {
      expect(stateOf(h).files['902']!.path).toBe(filed); // recorded where it is
      expect(existsSync(P903(out))).toBe(true);
    }
  });

  it('is present when its content is under the output folder, in the folder of a property or of anything else, and not only under account/', async () => {
    const { h, out } = await setup();
    const filed = fileWithContentOf(902, out, 'Wohnung 2', 'Anhänge', 'a.pdf');
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'present', path: filed });
    expect(existsSync(P902(out))).toBe(false);
    expect(itemOf(report, 903)).toMatchObject({ action: 'new', path: P903(out) });
    if (!dry) expect(stateOf(h).files['902']!.path).toBe(filed);
  });

  it('is still present when its copy is under account/ itself, under another name', async () => {
    const { h, out } = await setup();
    const filed = fileWithContentOf(902, out, 'account', 'Scans', 'c.pdf');
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'present', path: filed });
    expect(existsSync(P902(out))).toBe(false);
  });

  it('is written under account/ when its content is nowhere, whatever else the folders hold, also when the output folder is not there yet', async () => {
    const { h, fake, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    // the folders hold only a file of a size that none of the documents has
    mkdirSync(root);
    writeFileSync(join(root, 'other.pdf'), 'x'.repeat(99));
    await mapped(h, { '101': root });
    expect(existsSync(out)).toBe(false); // a missing output folder is empty, not an error
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'new', path: P902(out) });
    expect(itemOf(report, 903)).toMatchObject({ action: 'new', path: P903(out) });
    expect(itemOf(report, 905)).toMatchObject({ action: 'new', path: P905(out) });
    if (dry) {
      expect(downloads(fake)).toBe(0); // no file of a size that could be a copy: nothing to compare
      expect(existsSync(out)).toBe(false);
    } else {
      expect(readFileSync(P902(out))).toEqual(CONTENT[902]);
      expect(readFileSync(P903(out))).toEqual(CONTENT[903]);
    }
  });

  it('is not made a second copy of when two documents of the account have the same content: the first one written is found', async () => {
    const { h, fake, out } = await setup();
    fake.on('GET', '/b/905', () => new Response(new Uint8Array(CONTENT[902]!))); // 905 is the same file as 902
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'new', path: P902(out) });
    // a dry run writes nothing, so there is nothing to find: it can only say what it would write
    expect(itemOf(report, 905)).toMatchObject(
      dry ? { action: 'new', path: P905(out) } : { action: 'present', path: P902(out) },
    );
  });

  it('fails when a mapped folder is missing, instead of being written on a guess, and says which folder', async () => {
    const { h, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    const gone = join(h.dir, 'Nicht angeschlossen');
    mkdirSync(root);
    await mapped(h, { '101': root, '999': gone });
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(3);
    expect(report.errors.map((e) => e.fileId)).toEqual(NO_PROPERTY);
    for (const e of report.errors) {
      expect(e.message).toContain(gone);
      expect(e.message).toContain('does not exist');
      expect(e.message).toContain('a document with no property');
      expect(e.hint).toBeTruthy();
    }
    for (const fileId of NO_PROPERTY) expect(itemOf(report, fileId)).toBeUndefined();
    // the documents of the property are not touched by it
    expect(report.items.map((i) => i.fileId).sort()).toEqual([900, 901, 904]);
    expect(existsSync(join(out, 'account'))).toBe(false);
    expect(report.stopped).toBeUndefined();
  });

  it('fails when a mapped folder cannot be listed, and says which folder', async () => {
    const { h, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    const locked = join(h.dir, 'Gesperrt');
    mkdirSync(root);
    mkdirSync(locked);
    await mapped(h, { '101': root, '999': locked });
    const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).readdirSync;
    vi.mocked(readdirSync).mockImplementation(((p: unknown, options: unknown) => {
      if (String(p) === locked) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (real as (p: unknown, o: unknown) => unknown)(p, options);
    }) as unknown as typeof readdirSync);
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(3);
    expect(report.errors.map((e) => e.fileId)).toEqual(NO_PROPERTY);
    for (const e of report.errors) {
      expect(e.message).toContain(`cannot read ${locked}`);
      expect(e.hint).toBeTruthy();
    }
    expect(existsSync(join(out, 'account'))).toBe(false);
  });

  // A mapped folder that lies inside the output folder is looked at as a folder of its own, not left to the walk through the
  // output folder: that walk does not follow a junction or a link, and takes a folder that is missing or cannot be read for
  // empty or for a warning.

  it('finds the copy in a mapped folder inside the output folder that is a junction (or a link) to a folder elsewhere', async () => {
    const { h, out } = await setup();
    const real = join(h.dir, 'Echtes Verzeichnis');
    const filed = fileWithContentOf(902, real, 'Anhänge', 'a.pdf');
    mkdirSync(out);
    const link = join(out, 'Verwaltung');
    folderLink(real, link);
    await mapped(h, { '777': link });
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({
      action: 'present',
      path: join(link, 'Anhänge', 'a.pdf'),
    });
    expect(existsSync(P902(out))).toBe(false);
    expect(filesUnder(real)).toEqual([filed]); // no second copy beside it
    expect(itemOf(report, 903)).toMatchObject({ action: 'new', path: P903(out) });
  });

  it('fails when a mapped folder inside the output folder is missing, instead of taking it for empty', async () => {
    const { h, out } = await setup();
    const gone = join(out, 'Nicht angeschlossen');
    mkdirSync(out); // the output folder is there, the mapped folder in it is not
    await mapped(h, { '777': gone });
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(3);
    expect(report.errors.map((e) => e.fileId)).toEqual(NO_PROPERTY);
    for (const e of report.errors) {
      expect(e.message).toContain(gone);
      expect(e.message).toContain('does not exist');
    }
    for (const fileId of NO_PROPERTY) expect(itemOf(report, fileId)).toBeUndefined();
    expect(existsSync(join(out, 'account'))).toBe(false);
  });

  it('fails when a mapped folder inside the output folder cannot be read, instead of a warning and a second copy', async () => {
    const { h, out } = await setup();
    const locked = join(out, 'Gesperrt');
    mkdirSync(locked, { recursive: true });
    await mapped(h, { '777': locked });
    const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).readdirSync;
    vi.mocked(readdirSync).mockImplementation(((p: unknown, options: unknown) => {
      if (String(p) === locked) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (real as (p: unknown, o: unknown) => unknown)(p, options);
    }) as unknown as typeof readdirSync);
    const [code, report] = await sync(h, out, ...flags);
    expect(code).toBe(3);
    expect(report.errors.map((e) => e.fileId)).toEqual(NO_PROPERTY);
    for (const e of report.errors) expect(e.message).toContain(`cannot read ${locked}`);
    expect(existsSync(join(out, 'account'))).toBe(false);
  });
});

describe('a document with no property: what it looks at', () => {
  it('lists a folder once per index: two properties in one folder (and its other spellings) are one, a mapped folder inside the output folder is listed by its own and by the walk through the output folder', async () => {
    const { h, out } = await setup();
    const inside = join(out, 'Verwaltung');
    const shared = join(h.dir, 'Gemeinsam');
    mkdirSync(inside, { recursive: true });
    mkdirSync(shared);
    // property 101 is not mapped (the default layout), so only the documents with no property look into these
    await mapped(h, {
      '777': inside,
      '778': shared,
      '779': join(h.dir, 'GEMEINSAM'), // the same folder, as Windows and macOS see it; skipped as one already named
    });
    const [code] = await sync(h, out);
    expect(code).toBe(0);
    expect(listings(inside)).toBe(2); // its own index, and the walk through the output folder, which does not know it is a mapped one
    expect(listings(shared)).toBe(1);
    expect(listings(out)).toBe(1);
  });

  it('keeps a document with a property to its own folder: a copy in the folder of another property does not count', async () => {
    const { h, out } = await setup();
    const rootA = join(h.dir, 'Wohnung A');
    const rootB = join(h.dir, 'Wohnung B');
    mkdirSync(rootA);
    const elsewhere = fileWithContentOf(900, rootB, 'Anhänge', 'wp.pdf'); // the content of 900, in the folder of another property
    await mapped(h, { '101': rootA, '999': rootB });
    const [code, report] = await sync(h, out);
    expect(code).toBe(0);
    const wp = itemOf(report, 900)!;
    expect(wp.action).toBe('new');
    expect(wp.path.startsWith(rootA)).toBe(true);
    expect(readFileSync(wp.path)).toEqual(CONTENT[900]);
    expect(readFileSync(elsewhere)).toEqual(CONTENT[900]); // and the other one is where it was
  });

  it('keeps it also in the default layout: a copy in the folder of another property under the output folder does not count', async () => {
    const { h, out } = await setup();
    fileWithContentOf(900, out, 'Wohnung 2', 'wp.pdf');
    const [code, report] = await sync(h, out);
    expect(code).toBe(0);
    expect(itemOf(report, 900)).toMatchObject({ action: 'new', path: P900(out) });
  });

  it('finds again a document that the person moved into a folder of a property: present at the new path, recorded there, nothing written, and then known', async () => {
    const { h, fake, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    mkdirSync(root);
    await mapped(h, { '101': root });
    let [code] = await sync(h, out);
    expect(code).toBe(0);
    expect(readFileSync(P902(out))).toEqual(CONTENT[902]);
    // the person files it into the folder of the property
    const moved = join(root, 'Eigentümerversammlungen', '2026', 'Rundschreiben.pdf');
    mkdirSync(join(moved, '..'), { recursive: true });
    renameSettled(P902(out), moved);
    const placed = () => [...filesUnder(out), ...filesUnder(root)].sort();
    const before = placed();
    const downloaded = downloads(fake);

    // a dry run sees it, and records nothing
    let report: Report;
    [code, report] = await sync(h, out, '--dry-run');
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'present', path: moved });
    expect(stateOf(h).files['902']!.path).toBe(P902(out));
    expect(placed()).toEqual(before);

    // a real run records it at the new path; it is compared, not written
    [code, report] = await sync(h, out);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'present', path: moved });
    expect(report.items.filter((i) => i.fileId !== 902).every((i) => i.action === 'known')).toBe(
      true,
    );
    expect(stateOf(h).files['902']!.path).toBe(moved);
    expect(existsSync(P902(out))).toBe(false);
    expect(placed()).toEqual(before); // not one file more or less
    expect(downloads(fake) - downloaded).toBe(2); // the dry run's candidate and the real run's: one file, compared twice

    // and from now on it is known where it is: not downloaded at all
    const after = downloads(fake);
    [code, report] = await sync(h, out);
    expect(code).toBe(0);
    expect(report.items.every((i) => i.action === 'known')).toBe(true);
    expect(itemOf(report, 902)!.path).toBe(moved);
    expect(downloads(fake)).toBe(after);
  });

  it('puts a copy that the person moved out of every folder of the run back under account/, as before', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const outside = join(h.dir, 'Elsewhere', 'Rundschreiben.pdf');
    mkdirSync(join(outside, '..'));
    renameSettled(P902(out), outside); // not under the output folder, and no mapped folder: not a place that is looked at
    const [code, report] = await sync(h, out);
    expect(code).toBe(0);
    expect(itemOf(report, 902)).toMatchObject({ action: 'new', path: P902(out) });
  });
});
