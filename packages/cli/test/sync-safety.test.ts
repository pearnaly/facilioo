import { spawnSync } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeApi, json, makeClient } from '../../client/test/helpers.js';
import { isAtomicTemp, writeFileAtomic } from '../src/atomic.js';
import { sha256OfBytes } from '../src/sync/hash-index.js';
import { runSync } from '../src/sync/run.js';
import { seedLogin } from './fixtures.js';
import { fakeSignals, harness, type Harness } from './harness.js';
import {
  CONTENT,
  downloads,
  filesUnder,
  portalOf,
  stored,
  syncPortal,
  tree,
  type Item,
  type Spec,
} from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test (a process, a keychain, a few hundred file system calls);
// the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

// What the file system says is real for every path except the one a test sets up to fail.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    createReadStream: vi.fn(actual.createReadStream),
  };
});
vi.mock('../src/atomic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/atomic.js')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});

afterEach(() => {
  vi.mocked(readdirSync).mockReset(); // back to the real ones
  vi.mocked(createReadStream).mockReset();
  vi.mocked(writeFileAtomic).mockReset();
});

const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), { code });

async function readdirFails(path: string, code: string) {
  const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).readdirSync;
  vi.mocked(readdirSync).mockImplementation(((p: unknown, options: unknown) => {
    if (String(p) === path) throw fsError(code);
    return (real as (p: unknown, o: unknown) => unknown)(p, options);
  }) as unknown as typeof readdirSync);
}

async function readFails(path: string, code: string) {
  const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).createReadStream;
  vi.mocked(createReadStream).mockImplementation(((p: unknown, options: unknown) => {
    if (String(p) === path) throw fsError(code);
    return (real as (p: unknown, o: unknown) => unknown)(p, options);
  }) as unknown as typeof createReadStream);
}

async function setup(fake: FakeApi = syncPortal()) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  vi.mocked(writeFileAtomic).mockClear();
  return { h, fake, out: join(h.dir, 'out') };
}

const STATE = (h: Harness) => join(h.deps.env.FACILIOO_CONFIG_DIR!, 'sync-state.home.json');
const stateOf = (h: Harness) =>
  JSON.parse(readFileSync(STATE(h), 'utf8')) as {
    files: Record<string, { documentId: number; path: string; sha256: string }>;
  };
const P900 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne', '2026-11-30 WP 2027.pdf');
const P904 = (out: string) => join(out, 'Musterhaus', 'Sonstiges', '2026-03-01 Hausordnung.pdf');
const P901 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', '2026-05-02 Einzelabrechnung.pdf');
const P905 = (out: string) => join(out, 'account', 'Sonstiges', '2026-02-20 Beschlussvorlage.pdf');

// ---------------------------------------------------------------------------------------------------------------------

describe('a portal cannot make sync write outside its folders', () => {
  const MARK = `pwned-${process.pid}`;
  const HOSTILE = [
    `../../${MARK}`,
    `..\\..\\${MARK}`,
    '..',
    '.',
    `C:\\Windows\\${MARK}`,
    `\\\\server\\share\\${MARK}`,
    `/etc/${MARK}`,
    `a/../../${MARK}`,
    'CON',
    '...',
    ' ',
    '',
    'AUX.txt',
    'COM1',
    'nul.',
    'trailing dot.',
    '\u202egpj.exe',
    'x.0123456789ab.tmp',
  ];

  /** One property, one group and one document for each hostile name, in every place a portal can put text, and a nested group path. */
  function hostilePortal(): { fake: FakeApi; documents: number } {
    const spec: Spec = { properties: [], groups: [], docs: {}, files: {} };
    HOSTILE.forEach((name, i) => {
      spec.properties.push({ id: 100 + i, name });
      spec.groups!.push({ id: 10 + i, name });
      spec.docs[100 + i] = [
        {
          id: 500 + i,
          fileId: 1000 + i,
          title: name,
          groupId: 10 + i,
          date: '2026-01-02T00:00:00',
        },
      ];
      spec.files[1000 + i] = { name: `${name}.pdf`, content: `content ${i}` };
    });
    spec.groups!.push(
      { id: 90, name: HOSTILE[0]! },
      { id: 91, name: HOSTILE[2]!, parentId: 90 },
      { id: 92, name: HOSTILE[4]!, parentId: 91 },
    );
    spec.docs[100]!.push({
      id: 900,
      fileId: 2000,
      title: HOSTILE[1]!,
      groupId: 92,
      date: '2026-01-03T00:00:00',
    });
    spec.files[2000] = { name: `..\\..\\${MARK}.pdf`, content: 'nested' };
    return { fake: portalOf(spec), documents: HOSTILE.length + 1 };
  }

  it('keeps every file of the default layout under the output folder', async () => {
    const { fake, documents } = hostilePortal();
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const written = filesUnder(out);
    expect(written).toHaveLength(documents);
    for (const file of written) {
      const rel = relative(out, file);
      expect(rel.startsWith('..'), file).toBe(false);
      expect(isAtomicTemp(file), file).toBe(false);
    }
    // not a file or folder anywhere else: next to the output folder, in the folder above it, or in the temporary folder
    expect(readdirSync(h.dir).sort()).toEqual(['config', 'out']);
    expect(existsSync(join(tmpdir(), MARK))).toBe(false);
    expect(existsSync(join(h.dir, '..', MARK))).toBe(false);
  });

  it('keeps every file of a mapped layout under its property folder, whatever the mapping holds for the groups', async () => {
    const { fake, documents } = hostilePortal();
    const { h } = await setup(fake);
    const root = join(h.dir, 'Verwaltung');
    mkdirSync(root); // a mapped root is never made: it has to be there
    const mappingPath = join(h.dir, 'mapping.json');
    writeFileSync(
      mappingPath,
      JSON.stringify({
        properties: Object.fromEntries(HOSTILE.map((_, i) => [String(100 + i), root])),
        // a mapping can name a group by what the portal calls it, however hostile that is
        groups: { '..': 'A', [HOSTILE[4]!]: 'B', [HOSTILE[0]!]: 'C', [HOSTILE[2]!]: 'D/E' },
        defaultSubfolder: 'Rest',
        filename: '{group}/{title}{ext}',
      }),
    );
    expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
    expect(await h.run('documents', 'sync')).toBe(0); // every property is mapped: no output folder is needed
    const written = filesUnder(root);
    expect(written).toHaveLength(documents);
    for (const file of written) expect(relative(root, file).startsWith('..'), file).toBe(false);
    expect(readdirSync(h.dir).sort()).toEqual(['Verwaltung', 'config', 'mapping.json']);
    expect(existsSync(join(tmpdir(), MARK))).toBe(false);
  });

  it('never gives a file a name that looks like the leftover of an interrupted write: a second look finds every file', async () => {
    const { fake } = hostilePortal();
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    writeFileSync(STATE(h), JSON.stringify({ version: 1, files: {}, hashes: {} })); // forget what was done: every file is looked for by content
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const report = JSON.parse(h.out()) as { items: Item[]; leftovers: { count: number } };
    expect(report.items.map((i) => i.action).filter((a) => a !== 'present')).toEqual([]); // a file that was skipped as a leftover would be written again
    expect(report.leftovers.count).toBe(0);
  });

  it('writes a document whose name would look like a temporary file under another name (its .tmp gets an underscore), and finds it again', async () => {
    const fake = portalOf({
      properties: [{ id: 101, name: 'Musterhaus' }],
      docs: { 101: [{ id: 1, fileId: 1, title: 'a.0123456789ab', date: '2026-01-02T00:00:00' }] },
      files: { 1: { name: 'x.tmp', content: 'T' } },
    });
    const { h, out } = await setup(fake);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const [item] = JSON.parse(h.out()).items as Item[];
    // .tmp is no document type: the name does not end in it any more, so it is not taken for the leftover of an interrupted write
    expect(item).toMatchObject({
      action: 'new',
      path: join(out, 'Musterhaus', '2026-01-02 a.0123456789ab.tmp_'),
    });
    expect(readFileSync(item!.path, 'utf8')).toBe('T');
    expect(isAtomicTemp(item!.path)).toBe(false);
    writeFileSync(STATE(h), JSON.stringify({ version: 1, files: {}, hashes: {} })); // forget what was done
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const again = JSON.parse(h.out()) as { items: Item[]; leftovers: { count: number } };
    expect(again.items).toMatchObject([{ action: 'present', path: item!.path }]);
    expect(again.leftovers.count).toBe(0);
  });
});

describe('an existing file is never overwritten', () => {
  const twins = () =>
    portalOf({
      properties: [{ id: 101, name: 'Musterhaus' }],
      docs: {
        101: [
          { id: 1, fileId: 1, title: 'Plan', date: '2026-01-02T00:00:00' },
          { id: 2, fileId: 2, title: 'Plan', date: '2026-01-02T00:00:00' },
          { id: 3, fileId: 3, title: 'Plan', date: '2026-01-02T00:00:00' },
        ],
      },
      files: {
        1: { name: 'plan.pdf', content: 'one' },
        2: { name: 'plan.pdf', content: 'two' },
        3: { name: 'plan.pdf', content: 'one' },
      },
    });

  it('gives documents of one run that would have the same name different names, and one file to the same content', async () => {
    const { h, out } = await setup(twins());
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const items = JSON.parse(h.out()).items as Item[];
    const first = join(out, 'Musterhaus', '2026-01-02 Plan.pdf');
    expect(items.map((i) => [i.fileId, i.action, i.path])).toEqual([
      [1, 'new', first],
      [2, 'collision', first.replace('.pdf', ' (2).pdf')],
      [3, 'present', first], // the same content as document 1: no third file
    ]);
    expect(readFileSync(first, 'utf8')).toBe('one');
    expect(readFileSync(first.replace('.pdf', ' (2).pdf'), 'utf8')).toBe('two');
    expect(readdirSync(join(out, 'Musterhaus'))).toHaveLength(2);
  });

  it('shows in a dry run the names a real run would give, although no file is there to take them', async () => {
    const { h, out } = await setup(twins());
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    const first = join(out, 'Musterhaus', '2026-01-02 Plan.pdf');
    expect((JSON.parse(h.out()).items as Item[]).map((i) => [i.action, i.path])).toEqual([
      ['new', first],
      ['collision', first.replace('.pdf', ' (2).pdf')],
      ['collision', first.replace('.pdf', ' (3).pdf')], // a dry run does not know that it is the content of the first
    ]);
    expect(existsSync(out)).toBe(false);
  });

  it('counts names that differ only in case as one, in a dry run, as the file systems of Windows and macOS do', async () => {
    const fake = portalOf({
      properties: [{ id: 101, name: 'Musterhaus' }],
      docs: {
        101: [
          { id: 1, fileId: 1, title: 'Plan', date: '2026-01-02T00:00:00' },
          { id: 2, fileId: 2, title: 'PLAN', date: '2026-01-02T00:00:00' },
        ],
      },
      files: { 1: { name: 'a.pdf', content: 'one' }, 2: { name: 'b.pdf', content: 'two' } },
    });
    const { h, out } = await setup(fake);
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => i.action)).toEqual([
      'new',
      'collision',
    ]);
  });

  it.each([
    ['linux', ['new', 'new']],
    ['win32', ['new', 'collision']],
    ['darwin', ['new', 'collision']],
  ] as const)(
    'counts names that differ in case only as one only where the file system does: %s',
    async (platform, expected) => {
      const fake = portalOf({
        properties: [{ id: 101, name: 'Musterhaus' }],
        docs: {
          101: [
            { id: 1, fileId: 1, title: 'Plan', date: '2026-01-02T00:00:00' },
            { id: 2, fileId: 2, title: 'PLAN', date: '2026-01-02T00:00:00' },
          ],
        },
        files: { 1: { name: 'a.pdf', content: 'one' }, 2: { name: 'b.pdf', content: 'two' } },
      });
      const h = harness();
      // runSync itself, so that the platform is the one named and not the one of the harness
      const report = await runSync(makeClient(fake), {
        out: join(h.dir, 'out'),
        dryRun: true,
        statePath: join(h.dir, 'state.json'),
        profile: 'home',
        signals: fakeSignals(),
        cwd: h.dir,
        platform,
        now: () => new Date('2026-12-20T12:00:00Z'),
      });
      expect(report.items.map((i) => i.action)).toEqual(expected);
    },
  );

  it('leaves a file that is on the target path, of the content of the document, as it is', async () => {
    const { h, out } = await setup(twins());
    const first = join(out, 'Musterhaus', '2026-01-02 Plan.pdf');
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    writeFileSync(first, 'one');
    const before = statSync(first);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => [i.fileId, i.action])).toEqual([
      [1, 'present'],
      [2, 'collision'],
      [3, 'present'],
    ]);
    expect(statSync(first).mtimeMs).toBe(before.mtimeMs);
  });

  it('leaves what it did not write alone when the same name comes up again later', async () => {
    const { h, out } = await setup();
    mkdirSync(join(out, 'Musterhaus', 'Abrechnungen'), { recursive: true });
    for (const name of [
      '2026-05-02 Einzelabrechnung.pdf',
      '2026-05-02 Einzelabrechnung (2).pdf',
      '2026-05-02 Einzelabrechnung (3).pdf',
    ]) {
      writeFileSync(join(out, 'Musterhaus', 'Abrechnungen', name), 'Q'.repeat(5)); // the size of 901, never its content
    }
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const item = (JSON.parse(h.out()).items as Item[]).find((i) => i.fileId === 901)!;
    expect(item.path).toBe(P901(out).replace('.pdf', ' (4).pdf'));
    for (const name of ['', ' (2)', ' (3)'])
      expect(readFileSync(P901(out).replace('.pdf', `${name}.pdf`), 'utf8')).toBe('QQQQQ');
    expect(readFileSync(item.path, 'utf8')).toBe('BBBBB');
  });
});

describe('a leftover temporary file', () => {
  it('is never taken for a copy, is reported with its path, and is not deleted', async () => {
    const { h, out } = await setup();
    const leftover = `${P900(out)}.0123456789ab.tmp`;
    mkdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'), { recursive: true });
    writeFileSync(leftover, 'AAAA'); // the content of document 900
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      leftovers: { count: number; paths: string[] };
    };
    expect(report.items[0]).toMatchObject({ fileId: 900, action: 'new', path: P900(out) });
    expect(report.leftovers).toEqual({ count: 1, paths: [leftover] });
    expect(readFileSync(leftover, 'utf8')).toBe('AAAA');
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
  });

  it('is named in the text of the summary', async () => {
    const { h, out } = await setup();
    const leftover = join(out, 'Musterhaus', 'half.pdf.0123456789ab.tmp');
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    writeFileSync(leftover, 'x');
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).toContain(
      '1 leftover temporary file from an interrupted write was found and not deleted:',
    );
    expect(h.out()).toContain(`  ${leftover}`);
  });

  it('is not mentioned when there is none, and a dry run reports it as well', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).not.toContain('leftover');
    const leftover = join(out, 'Musterhaus', 'half.pdf.0123456789ab.tmp');
    writeFileSync(leftover, 'x');
    writeFileSync(STATE(h), JSON.stringify({ version: 1, files: {}, hashes: {} })); // nothing is known: the folder is looked at
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(JSON.parse(h.out()).leftovers).toEqual({ count: 1, paths: [leftover] });
    expect(readFileSync(leftover, 'utf8')).toBe('x');
  });
});

describe('a dry run writes nothing', () => {
  it('does not call the writer at all, and leaves the file system as it was, also when it finds files that are there', async () => {
    const { h, out } = await setup();
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'Scans', 'a.pdf'), 'AAAA');
    writeFileSync(join(out, 'Musterhaus', 'Scans', 'q.pdf.0123456789ab.tmp'), 'x');
    const before = tree(h.dir);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    expect(tree(h.dir)).toEqual(before);
  });

  it('writes no state, even when it hashed files, and even when it stops early', async () => {
    const fake = syncPortal().on('GET', '/api/files/901', () =>
      json(429, undefined, { 'retry-after': '3' }),
    );
    const { h, out } = await setup(fake);
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'a.pdf'), 'AAAA');
    const before = tree(h.dir);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(2);
    expect(tree(h.dir)).toEqual(before);
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
  });
});

describe('what a run writes, and with which permissions', () => {
  it('writes every document with the options of a document, and the state with those of a private file', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const calls = vi.mocked(writeFileAtomic).mock.calls;
    const documents = calls.filter(([path]) => String(path).startsWith(out));
    expect(documents).toHaveLength(6);
    for (const [, , options] of documents) {
      expect(options).toEqual({
        mode: 0o644,
        dirMode: 0o755,
        retryDelaysMs: [100, 200, 400, 800, 1600, 2000],
      });
    }
    const state = calls.filter(([path]) => path === STATE(h));
    expect(state).toHaveLength(1);
    expect(state[0]![2]).toEqual({ mode: 0o600 }); // the defaults for the rest: 0o700 folders, short retries
    expect(calls).toHaveLength(7);
  });

  it('leaves no temporary file behind', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(filesUnder(h.dir).filter((f) => isAtomicTemp(f))).toEqual([]);
  });
});

describe('a failure of one document', () => {
  it('skips that document, lists it, writes the others, makes the exit code 3, and does the document the next time', async () => {
    const fake = syncPortal().on(
      'GET',
      '/b/901',
      () => new Response('error page', { status: 500 }),
    );
    const { h, out } = await setup(fake);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      errors: { fileId: number; title: string; message: string }[];
    };
    expect(report.items.map((i) => i.fileId)).toEqual([900, 904, 902, 903, 905]);
    // the document id is there; the path is not: the download failed before the name of the file was known
    expect(report.errors).toEqual([
      {
        fileId: 901,
        documentId: 11,
        title: 'Einzelabrechnung',
        message: 'file storage answered HTTP 500 for file 901',
      },
    ]);
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['900', '902', '903', '904', '905']);
    expect(existsSync(P901(out))).toBe(false);
    // the text form says it too
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(3);
    expect(h.out()).toContain(
      'error: file 901 "Einzelabrechnung": file storage answered HTTP 500 for file 901',
    );
    // the portal is well again: the next run does that document and no other
    fake.on('GET', '/b/901', () => stored(901));
    const before = downloads(fake);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => [i.fileId, i.action])).toEqual([
      [900, 'known'],
      [904, 'known'],
      [901, 'new'],
      [902, 'known'],
      [903, 'known'],
      [905, 'known'],
    ]);
    expect(downloads(fake) - before).toBe(1);
  });

  it('skips a document the portal refuses (403) or does not have (404), and a response it cannot read', async () => {
    const fake = syncPortal()
      .on('GET', '/api/files/900', json(403))
      .on('GET', '/api/files/904', json(404))
      .on('GET', '/api/files/901', json(200, { originalFilename: 'no id' }));
    const { h, out } = await setup(fake);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as { items: Item[]; errors: { fileId: number }[] };
    expect(report.errors.map((e) => e.fileId)).toEqual([900, 904, 901]);
    expect(report.items.map((i) => i.fileId)).toEqual([902, 903, 905]);
  });

  it('skips a document that cannot be written, says why and what to do, and writes the others (a file where a folder must be)', async () => {
    const { h, out } = await setup();
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'Abrechnungen'), 'a file, not a folder'); // documents 900 and 901 want this to be a folder
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      errors: { fileId: number; message: string; hint?: string }[];
    };
    expect(report.items.map((i) => i.fileId)).toEqual([904, 902, 903, 905]);
    expect(report.errors.map((e) => e.fileId)).toEqual([900, 901]);
    expect(report.errors).toMatchObject([
      { documentId: 10, path: P900(out) },
      { documentId: 11, path: P901(out) },
    ]); // where each was meant to go
    for (const e of report.errors) {
      expect(e.message).toMatch(/^cannot write .+: [A-Z]+$/);
      expect(e.message).not.toContain('secret');
      expect(e.hint).toBeTruthy();
    }
    expect(readFileSync(join(out, 'Musterhaus', 'Abrechnungen'), 'utf8')).toBe(
      'a file, not a folder',
    );
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['902', '903', '904', '905']);
    expect(filesUnder(h.dir).filter((f) => isAtomicTemp(f))).toEqual([]);
  });

  it('skips a document when the file that could be its copy cannot be read, rather than make a second copy of it', async () => {
    const { h, out } = await setup();
    const candidate = join(out, 'Musterhaus', 'Scans', 'a.pdf');
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(candidate, 'AAAA'); // the size of 900
    await readFails(candidate, 'EBUSY');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      errors: { fileId: number; message: string; hint: string }[];
    };
    expect(report.errors).toEqual([
      // the path is where the document was meant to go
      {
        fileId: 900,
        documentId: 10,
        title: 'WP 2027',
        message: `cannot read ${candidate}: EBUSY`,
        hint: 'close the file in other programs and try again',
        path: P900(out),
      },
    ]);
    expect(report.items.map((i) => i.fileId)).toEqual([904, 901, 902, 903, 905]);
    expect(existsSync(P900(out))).toBe(false);
  });

  it('still finds the copy among several files of that size when another one cannot be read', async () => {
    const { h, out } = await setup();
    const [locked, copy] = [
      join(out, 'Musterhaus', 'Scans', 'a.pdf'),
      join(out, 'Musterhaus', 'Scans', 'b.pdf'),
    ];
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(locked, 'ZZZZ');
    writeFileSync(copy, 'AAAA');
    await readFails(locked, 'EBUSY');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'present',
      path: copy,
    });
  });
});

describe('a failure that stops the run', () => {
  type Stopped = { code: number; message: string; hint?: string };
  type Json = {
    items: Item[];
    errors: { fileId: number }[];
    stopped?: Stopped;
    stateError?: Stopped;
  };

  it('stops at a lost connection, with exit 2, after saving what it had done, and still prints the report with what stopped it', async () => {
    const fake = syncPortal().on('GET', '/b/901', () => {
      throw new TypeError('fetch failed');
    });
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
    expect(downloads(fake)).toBe(3); // 900, 904, and 901 that failed: not one more
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['900', '904']);
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
    // the text: what was done, then what stopped it
    expect(h.out()).toContain(`new      ${P900(out)}`);
    expect(h.out()).toContain('Wrote 2 file(s); 0 already present; 0 synced before.');
    expect(h.out()).toMatch(/^stopped: .+$/m);
    expect(h.err()).toBe(''); // not said twice
    // the JSON: the same, in fields
    fake.on('GET', '/b/901', () => {
      throw new TypeError('fetch failed');
    });
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
    const report = JSON.parse(h.out()) as Json;
    expect(report.items.map((i) => [i.fileId, i.action])).toEqual([
      [900, 'known'],
      [904, 'known'],
    ]);
    expect(report.stopped).toMatchObject({ code: 2 });
    expect(report.stopped!.message).toBeTruthy();
    expect(report.stateError).toBeUndefined();
    // the next run goes on where this one stopped
    fake.on('GET', '/b/901', () => stored(901));
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const done = JSON.parse(h.out()) as Json;
    expect(done.items.map((i) => i.action)).toEqual(['known', 'known', 'new', 'new', 'new', 'new']);
    expect(done.stopped).toBeUndefined(); // a report of a run that went through has no such field
  });

  it('stops when the portal asks to wait, with exit 2 and the time to wait, after saving what it had done', async () => {
    const fake = syncPortal().on('GET', '/api/files/901', () =>
      json(429, undefined, { 'retry-after': '7' }),
    );
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
    expect(h.out()).toContain('stopped: ');
    expect(h.out()).toContain('  hint: try again in 7 seconds');
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['900', '904']);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
    expect((JSON.parse(h.out()) as Json).stopped).toMatchObject({
      code: 2,
      hint: 'try again in 7 seconds',
    });
  });

  it('stops when the login is no good any more, with exit 1, after saving what it had done', async () => {
    const fake = syncPortal()
      .on('GET', '/api/files/901', json(401))
      .on('POST', '/api/auth/refresh', json(401));
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(1);
    expect(h.out()).toMatch(/^ {2}hint: .*facilioo login/m);
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['900', '904']);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(1);
    expect((JSON.parse(h.out()) as Json).stopped).toMatchObject({ code: 1 });
  });

  it('stops a dry run in the same way, and writes nothing', async () => {
    const fake = syncPortal().on('GET', '/api/files/901', () =>
      json(429, undefined, { 'retry-after': '3' }),
    );
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(2);
    expect(h.out()).toContain('Would write 2 file(s)');
    expect(h.out()).toContain('stopped: ');
    expect(h.out()).toContain('Dry run: nothing was written.');
    expect(existsSync(out)).toBe(false);
  });

  describe('three server errors in a row', () => {
    const fails = (fake: FakeApi, ...fileIds: number[]) => {
      for (const id of fileIds)
        fake.on('GET', `/b/${id}`, () => new Response('error page', { status: 503 }));
      return fake;
    };

    it('stop the run with exit 2, after listing the three documents and saving the rest, and the next is not asked about', async () => {
      const fake = fails(syncPortal(), 904, 901, 902);
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
      const report = JSON.parse(h.out()) as Json;
      expect(report.items.map((i) => i.fileId)).toEqual([900]);
      expect(report.errors.map((e) => e.fileId)).toEqual([904, 901, 902]);
      expect(report.stopped).toMatchObject({ code: 2 });
      expect(report.stopped!.message).toMatch(/server error 3 times in a row/);
      expect(report.stopped!.hint).toBeTruthy();
      expect(requestsFor(fake, 903)).toBe(0); // not asked about
      expect(Object.keys(stateOf(h).files)).toEqual(['900']);
      // text
      h.reset();
      expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
      expect(h.out()).toMatch(/^stopped: .*3 times in a row/m);
    });

    it('do not stop it when something that is not a server error comes between: a success, a refusal, a failure of the file system', async () => {
      // 904 fails, 901 is a success, 902 fails, 903 fails: two in a row at most
      const a = fails(syncPortal(), 904, 902, 903);
      const first = await setup(a);
      expect(await first.h.run('--json', 'documents', 'sync', '--out', first.out)).toBe(3);
      const reportA = JSON.parse(first.h.out()) as Json;
      expect(reportA.stopped).toBeUndefined();
      expect(reportA.errors.map((e) => e.fileId)).toEqual([904, 902, 903]);
      expect(reportA.items.map((i) => i.fileId)).toEqual([900, 901, 905]);
      // 904 fails, 901 is refused (404), 902 and 903 fail
      const b = fails(syncPortal().on('GET', '/api/files/901', json(404)), 904, 902, 903);
      const second = await setup(b);
      expect(await second.h.run('--json', 'documents', 'sync', '--out', second.out)).toBe(3);
      const reportB = JSON.parse(second.h.out()) as Json;
      expect(reportB.stopped).toBeUndefined();
      expect(reportB.errors.map((e) => e.fileId)).toEqual([904, 901, 902, 903]);
    });

    it('count a failure of the metadata of a document as well, and the same in a dry run', async () => {
      const fake = syncPortal();
      for (const id of [904, 901, 902])
        fake.on('GET', `/api/files/${id}`, () => new Response('error page', { status: 502 }));
      const { h, out } = await setup(fake);
      expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(2);
      const report = JSON.parse(h.out()) as Json;
      expect(report.errors.map((e) => e.fileId)).toEqual([904, 901, 902]);
      expect(report.stopped).toMatchObject({ code: 2 });
    });
  });

  it('does not count what it did not ask the portal about: documents known from before neither add to the three nor break them', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    // 904 and 901 stay known; 900, 902 and 903 are forgotten, and their files taken away, so that they are asked about again
    const state = stateOf(h) as unknown as {
      version: number;
      files: Record<string, unknown>;
      hashes: unknown;
    };
    for (const id of ['900', '902', '903']) delete state.files[id];
    writeFileSync(STATE(h), JSON.stringify(state));
    for (const gone of [
      P900(out),
      join(out, 'account', 'Abrechnungen', '2026-12-16 Rundschreiben.pdf'),
      join(out, 'account', 'Sonstiges', '2026-01-10 Mietvertrag.pdf'),
    ])
      rmSync(gone);
    for (const id of [900, 902, 903])
      fake.on('GET', `/b/${id}`, () => new Response('error page', { status: 500 }));
    // order: 900 (fails), 904 (known), 901 (known), 902 (fails), 903 (fails): three server errors, with known documents between
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
    expect((JSON.parse(h.out()) as Json).errors.map((e) => e.fileId)).toEqual([900, 902, 903]);
  });
});

/** A link to a folder that needs no privilege on Windows (a junction), and a symbolic link elsewhere. */
const folderLink = (target: string, path: string) =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');

/** Two properties, one document each: file 1 of property 101 ("Haus") and file 2 of 102 ("Villa"), both titled Plan. */
const twoHouses = () =>
  portalOf({
    properties: [
      { id: 101, name: 'Haus' },
      { id: 102, name: 'Villa' },
    ],
    docs: {
      101: [{ id: 1, fileId: 1, title: 'Plan', date: '2026-01-02T00:00:00' }],
      102: [{ id: 2, fileId: 2, title: 'Plan', date: '2026-01-02T00:00:00' }],
    },
    files: { 1: { name: 'a.pdf', content: 'one' }, 2: { name: 'b.pdf', content: 'two' } },
  });

/** Maps the properties (by id) to folders, in the config of the harness. */
async function mapTo(h: Harness, roots: Record<number, string>) {
  const mappingPath = join(h.dir, 'mapping.json');
  writeFileSync(
    mappingPath,
    JSON.stringify({
      properties: Object.fromEntries(Object.entries(roots).map(([id, root]) => [id, root])),
    }),
  );
  expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
  h.reset(); // what config set printed is not what the test is about
}

const requestsFor = (fake: FakeApi, fileId: number) =>
  fake.calls.filter((c) => new RegExp(`^/api/files/${fileId}(/|$)`).test(c.url.pathname)).length;

describe('a root that is not there, or cannot be listed, fails its own documents and nothing else', () => {
  it('does not make a mapped root: its documents are listed as failures with what to do (exit 3), and the other root is done', async () => {
    const fake = twoHouses();
    const { h } = await setup(fake);
    const gone = join(h.dir, 'unmounted');
    const there = join(h.dir, 'there');
    mkdirSync(there);
    await mapTo(h, { 101: gone, 102: there });
    expect(await h.run('--json', 'documents', 'sync')).toBe(3);
    const report = JSON.parse(h.out()) as { items: Item[]; errors: unknown[] };
    expect(report.items).toMatchObject([
      { fileId: 2, action: 'new', path: join(there, '2026-01-02 Plan.pdf') },
    ]);
    expect(report.errors).toEqual([
      {
        fileId: 1,
        documentId: 1,
        title: 'Plan',
        message: `the folder ${gone} does not exist`,
        hint: 'create the folder, or check that the drive is connected',
      },
    ]);
    expect(existsSync(gone)).toBe(false); // never made
    expect(requestsFor(fake, 1)).toBe(0); // nothing was asked about the document of the root that is not there
    expect(readFileSync(join(there, '2026-01-02 Plan.pdf'), 'utf8')).toBe('two');
    // the text says it too, and the next run, with the drive back, does the rest
    h.reset();
    expect(await h.run('documents', 'sync')).toBe(3);
    expect(h.out()).toContain(`error: file 1 "Plan": the folder ${gone} does not exist`);
    expect(h.out()).toContain('  hint: create the folder, or check that the drive is connected');
    mkdirSync(gone);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync')).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => [i.fileId, i.action])).toEqual([
      [1, 'new'],
      [2, 'known'],
    ]);
  });

  it('says the same in a dry run, and still makes nothing', async () => {
    const fake = twoHouses();
    const { h } = await setup(fake);
    const gone = join(h.dir, 'unmounted');
    await mapTo(h, { 101: gone, 102: join(h.dir, 'there') });
    mkdirSync(join(h.dir, 'there'));
    expect(await h.run('--json', 'documents', 'sync', '--dry-run')).toBe(3);
    expect(
      (JSON.parse(h.out()).errors as { fileId: number; message: string }[]).map((e) => [
        e.fileId,
        e.message,
      ]),
    ).toEqual([[1, `the folder ${gone} does not exist`]]);
    expect(existsSync(gone)).toBe(false);
    expect(requestsFor(fake, 1)).toBe(0);
  });

  it('treats a mapped root that is a file as one that is not there', async () => {
    const { h } = await setup(twoHouses());
    const file = join(h.dir, 'a-file');
    writeFileSync(file, 'x');
    await mapTo(h, { 101: file, 102: join(h.dir, 'there') });
    mkdirSync(join(h.dir, 'there'));
    expect(await h.run('--json', 'documents', 'sync')).toBe(3);
    expect(JSON.parse(h.out()).errors).toMatchObject([
      { fileId: 1, message: `${file} is not a folder` },
    ]);
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  it('does not need the folder of the default layout: it is made when the first document is written', async () => {
    const { h, out } = await setup();
    expect(existsSync(out)).toBe(false);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
  });

  it('fails the documents of a root that cannot be listed (exit 3), not the run: the other root is done', async () => {
    const fake = twoHouses();
    const { h } = await setup(fake);
    const locked = join(h.dir, 'locked');
    const open = join(h.dir, 'open');
    mkdirSync(locked);
    mkdirSync(open);
    await mapTo(h, { 101: locked, 102: open });
    await readdirFails(locked, 'EACCES');
    expect(await h.run('--json', 'documents', 'sync')).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      errors: { fileId: number; message: string; hint?: string }[];
    };
    expect(report.items).toMatchObject([{ fileId: 2, action: 'new' }]);
    expect(report.errors).toMatchObject([{ fileId: 1, message: `cannot read ${locked}: EACCES` }]);
    expect(report.errors[0]!.hint).toBeTruthy();
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(requestsFor(fake, 1)).toBe(0);
    vi.mocked(readdirSync).mockReset();
    expect(readdirSync(locked)).toEqual([]); // nothing was written there
  });

  it('does that for a root of the default layout too, and a dry run says so as well', async () => {
    const { h, out } = await setup();
    const root = join(out, 'Musterhaus');
    mkdirSync(root, { recursive: true });
    await readdirFails(root, 'EACCES');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as { items: Item[]; errors: { fileId: number }[] };
    expect(report.errors.map((e) => e.fileId)).toEqual([900, 904, 901]); // the documents of Musterhaus
    expect(report.items.map((i) => i.fileId)).toEqual([902, 903, 905]); // the account's are done
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(3);
    expect(h.out()).toContain(`cannot read ${root}: EACCES`);
  });
});

describe('a folder under a root that cannot be listed', () => {
  const unreadableFolder = async () => {
    const { h, out } = await setup();
    const scans = join(out, 'Musterhaus', 'Scans');
    mkdirSync(scans, { recursive: true });
    writeFileSync(join(scans, 'a.pdf'), 'AAAA'); // a copy of document 900, in a folder that cannot be listed
    await readdirFails(scans, 'EACCES');
    return { h, out, scans };
  };

  it('is a warning in the report, with its path, and does not stop anything (its files cannot be recognised as present)', async () => {
    const { h, out, scans } = await unreadableFolder();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const report = JSON.parse(h.out()) as { items: Item[]; unreadable: string[] };
    expect(report.unreadable).toEqual([scans]);
    expect(report.items.map((i) => i.action)).toEqual(['new', 'new', 'new', 'new', 'new', 'new']); // the copy in Scans was not seen
    h.reset();
    // in the text, after the summary
    writeFileSync(STATE(h), JSON.stringify({ version: 1, files: {}, hashes: {} }));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).toContain(
      '1 folder could not be listed, so a copy in it cannot be recognised as already present:',
    );
    expect(h.out()).toContain(`  ${scans}`);
  });

  it('is reported by a dry run too, and by a run with nothing under that root to look for', async () => {
    const { h, out, scans } = await unreadableFolder();
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(JSON.parse(h.out()).unreadable).toEqual([scans]);
  });

  it('is an empty list when every folder could be listed', async () => {
    const { h, out } = await setup();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(h.out()).unreadable).toEqual([]);
    expect(h.out()).not.toContain('could not be listed');
  });

  it('is skipped without a word when it is a system folder', async () => {
    const { h, out } = await setup();
    const system = join(out, 'Musterhaus', '$RECYCLE.BIN');
    mkdirSync(system, { recursive: true });
    await readdirFails(system, 'EACCES'); // it would fail if it were looked at
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(h.out()).unreadable).toEqual([]);
    expect(vi.mocked(readdirSync).mock.calls.some((c) => String(c[0]) === system)).toBe(false);
  });
});

describe('a file that Windows lists as a link and that is a file', () => {
  /** What readdir says about one entry of one folder: a link, whatever it is on disk. */
  async function listedAsLink(dir: string, name: string) {
    const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).readdirSync;
    vi.mocked(readdirSync).mockImplementation(((p: unknown, options: unknown) => {
      const entries = (real as (p: unknown, o: unknown) => { name: string }[])(p, options);
      if (String(p) !== dir) return entries;
      return entries.map((e) =>
        e.name === name
          ? {
              name: e.name,
              parentPath: dir,
              isFile: () => false,
              isDirectory: () => false,
              isSymbolicLink: () => true,
            }
          : e,
      );
    }) as unknown as typeof readdirSync);
  }

  it('is a file all the same (a cloud placeholder, not a link when asked directly): it is recognised as a copy', async () => {
    const { h, out } = await setup();
    const scans = join(out, 'Musterhaus', 'Scans');
    mkdirSync(scans, { recursive: true });
    writeFileSync(join(scans, 'copy.pdf'), 'AAAA');
    await listedAsLink(scans, 'copy.pdf');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'present',
      path: join(scans, 'copy.pdf'),
    });
  });

  it('is a link when it is one: a real link to a file is not followed', async () => {
    const { h, out } = await setup();
    const scans = join(out, 'Musterhaus', 'Scans');
    mkdirSync(scans, { recursive: true });
    writeFileSync(join(h.dir, 'elsewhere.pdf'), 'AAAA');
    try {
      symlinkSync(join(h.dir, 'elsewhere.pdf'), join(scans, 'link.pdf'), 'file');
    } catch {
      return; // creating a symbolic link to a file needs a privilege on Windows that this machine does not give
    }
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({ fileId: 900, action: 'new' });
  });
});

describe('a link under a root never leads a file out of it', () => {
  it('fails the documents whose folder is a link that leads out (exit 3), writes nothing there, and does the others', async () => {
    const { h, out } = await setup();
    const outside = join(h.dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    folderLink(outside, join(out, 'Musterhaus', 'Abrechnungen'));
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      errors: {
        fileId: number;
        documentId: number;
        message: string;
        path?: string;
        hint?: string;
      }[];
    };
    expect(report.errors.map((e) => e.fileId)).toEqual([900, 901]);
    expect(report.errors[0]).toMatchObject({
      message: `${P900(out)} leads out of ${join(out, 'Musterhaus')} through a link; nothing was written`,
      path: P900(out),
    });
    expect(report.errors[0]!.hint).toBeTruthy();
    expect(report.errors[0]!.message).not.toMatch(/bug/i);
    expect(typeof report.errors[0]!.documentId).toBe('number');
    expect(report.items.map((i) => i.fileId)).toEqual([904, 902, 903, 905]);
    expect(readdirSync(outside)).toEqual([]); // not one file, not one folder, not a temporary file
    expect(Object.keys(stateOf(h).files).sort()).toEqual(['902', '903', '904', '905']);
  });

  it('says the same in a dry run, which writes nothing', async () => {
    const { h, out } = await setup();
    const outside = join(h.dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    folderLink(outside, join(out, 'Musterhaus', 'Abrechnungen'));
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(3);
    expect((JSON.parse(h.out()).errors as { fileId: number }[]).map((e) => e.fileId)).toEqual([
      900, 901,
    ]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('does not look for copies behind a link: a file there is not "present"', async () => {
    const { h, out } = await setup();
    const outside = join(h.dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'copy.pdf'), 'AAAA'); // the content of document 900
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    folderLink(outside, join(out, 'Musterhaus', 'Ablage'));
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'new',
      path: P900(out),
    });
    expect(readFileSync(join(outside, 'copy.pdf'), 'utf8')).toBe('AAAA'); // as it was
  });

  it('refuses a link that leads nowhere, too, and makes nothing through it', async () => {
    const { h, out } = await setup();
    const gone = join(h.dir, 'gone');
    mkdirSync(gone);
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    folderLink(gone, join(out, 'Musterhaus', 'Abrechnungen'));
    rmSync(gone, { recursive: true });
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    expect(
      (JSON.parse(h.out()).errors as { fileId: number; message: string }[]).map((e) => [
        e.fileId,
        /leads out of .* through a link; nothing was written$/.test(e.message),
      ]),
    ).toEqual([
      [900, true],
      [901, true],
    ]);
    expect(existsSync(gone)).toBe(false);
  });

  it('allows a link that stays inside the root: the file is written where it leads', async () => {
    const { h, out } = await setup();
    const real = join(out, 'Musterhaus', 'Echt');
    mkdirSync(real, { recursive: true });
    folderLink(real, join(out, 'Musterhaus', 'Sonstiges'));
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(join(real, '2026-03-01 Hausordnung.pdf')).equals(CONTENT[904]!)).toBe(true);
  });

  it('allows a root that is itself a link (a folder that has been moved to another drive and linked)', async () => {
    const { h } = await setup(twoHouses());
    const real = join(h.dir, 'real');
    const root = join(h.dir, 'root');
    mkdirSync(real);
    folderLink(real, root);
    await mapTo(h, { 101: root, 102: join(h.dir, 'there') });
    mkdirSync(join(h.dir, 'there'));
    expect(await h.run('documents', 'sync')).toBe(0);
    expect(readFileSync(join(real, '2026-01-02 Plan.pdf'), 'utf8')).toBe('one');
  });
});

describe('a file that appears while the run goes on', () => {
  const wanted = (out: string) => P900(out);

  it('is the document when it has its content: it is recorded as present, and no second copy is made', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    fake.on('GET', '/b/900', () => {
      // another program (a cloud client, a second profile) puts the file in place after the folder was listed
      mkdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'), { recursive: true });
      writeFileSync(wanted(out), 'AAAA');
      return stored(900);
    });
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'present',
      path: wanted(out),
    });
    expect(readdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'))).toEqual([
      '2026-11-30 WP 2027.pdf',
    ]);
    expect(stateOf(h).files['900']).toMatchObject({ path: wanted(out) });
  });

  it('is another file when its content is different: the document gets (2) and the file is left as it is', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    fake.on('GET', '/b/900', () => {
      mkdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'), { recursive: true });
      writeFileSync(wanted(out), 'ZZZZ'); // the same size as the document, not the same content
      return stored(900);
    });
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'collision',
      path: wanted(out).replace('.pdf', ' (2).pdf'),
    });
    expect(readFileSync(wanted(out), 'utf8')).toBe('ZZZZ');
    expect(readFileSync(wanted(out).replace('.pdf', ' (2).pdf'), 'utf8')).toBe('AAAA');
  });

  it('is of another size: no hash is worked out for it, and the document gets (2)', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    fake.on('GET', '/b/900', () => {
      mkdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'), { recursive: true });
      writeFileSync(wanted(out), 'A much longer text than the document');
      return stored(900);
    });
    vi.mocked(createReadStream).mockClear();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'collision',
    });
    expect(
      vi.mocked(createReadStream).mock.calls.filter((c) => String(c[0]) === wanted(out)),
    ).toEqual([]);
  });

  it('is recognised in a dry run too, when the dry run downloads the document anyway because another file has its size', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'Scans', 'other.pdf'), 'ZZZZ'); // the size of document 900: a candidate, so the dry run downloads
    fake.on('GET', '/b/900', () => {
      mkdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'), { recursive: true });
      writeFileSync(wanted(out), 'AAAA'); // appears after the listing, under the name the document would get
      return stored(900);
    });
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect((JSON.parse(h.out()).items as Item[])[0]).toMatchObject({
      fileId: 900,
      action: 'present',
      path: wanted(out),
    });
    expect(downloads(fake)).toBeGreaterThan(0);
    expect(readdirSync(join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne'))).toEqual([
      '2026-11-30 WP 2027.pdf',
    ]); // the file is the other program's, and no second copy
    expect(existsSync(STATE(h))).toBe(false);
  });
});

describe('the state file', () => {
  /** What the writer does for every path but the state: the real thing. For the state it fails, the way a file system does. */
  async function stateWriteFails(h: Harness, code: string, onlyFirst = false) {
    const real = (await vi.importActual<typeof import('../src/atomic.js')>('../src/atomic.js'))
      .writeFileAtomic;
    let failures = 0;
    vi.mocked(writeFileAtomic).mockImplementation(((
      path: string,
      data: string | Uint8Array,
      options?: Parameters<typeof real>[2],
    ) => {
      if (path === STATE(h) && (!onlyFirst || failures++ === 0)) throw fsError(code);
      return real(path, data, options);
    }) as typeof writeFileAtomic);
  }

  type Failure = { code: number; message: string; hint?: string };

  it('is a failure of its own (exit 4) when it cannot be saved, after the documents were written, and the report is printed first', async () => {
    const { h, out } = await setup();
    await stateWriteFails(h, 'EBUSY');
    expect(await h.run('documents', 'sync', '--out', out)).toBe(4);
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
    expect(filesUnder(h.deps.env.FACILIOO_CONFIG_DIR!).filter((f) => isAtomicTemp(f))).toEqual([]);
    // what the run did is on stdout (its files are there, so say so), then what went wrong with the state
    expect(h.out()).toContain(`new      ${P900(out)}`);
    expect(h.out()).toContain('Wrote 6 file(s); 0 already present; 0 synced before.');
    expect(h.out()).toContain(
      `error: the sync state was not saved: cannot write ${STATE(h)}: EBUSY`,
    );
    expect(h.out()).toMatch(/^ {2}hint: .+$/m);
    expect(h.out()).toContain('found again by its content');
    expect(h.out().indexOf('Wrote 6 file(s)')).toBeLessThan(
      h.out().indexOf('the sync state was not saved'),
    );
    expect(h.err()).toBe('');
    // and in the JSON
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(4);
    const report = JSON.parse(h.out()) as {
      items: Item[];
      stopped?: Failure;
      stateError?: Failure;
    };
    expect(report.items).toHaveLength(6);
    expect(report.stateError).toMatchObject({
      code: 4,
      message: `cannot write ${STATE(h)}: EBUSY`,
    });
    expect(report.stateError!.hint).toBeTruthy();
    expect(report.stopped).toBeUndefined();
  });

  it('does not hide why a run stopped when it cannot be saved either: both are in the report, and the exit code is the first failure', async () => {
    const fake = syncPortal().on('GET', '/b/901', () => {
      throw new TypeError('fetch failed');
    });
    const { h, out } = await setup(fake);
    await stateWriteFails(h, 'EBUSY');
    expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
    expect(h.out()).toMatch(/^stopped: .+$/m);
    expect(h.out()).toContain(
      `error: the sync state was not saved: cannot write ${STATE(h)}: EBUSY`,
    );
    expect(h.err()).toBe('');
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(2);
    const report = JSON.parse(h.out()) as { stopped?: Failure; stateError?: Failure };
    expect(report.stopped).toMatchObject({ code: 2 });
    expect(report.stateError).toMatchObject({ code: 4 });
  });

  it('records for each document its id, the path it was put at, the SHA-256 of its content and when (by the clock of the CLI)', async () => {
    const { h, out } = await setup();
    h.setNow(new Date('2026-12-20T12:34:56.789Z'));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const sha = (text: string | Buffer) => sha256OfBytes(Buffer.from(text));
    const files = stateOf(h).files;
    expect(files['900']).toEqual({
      documentId: 10,
      path: P900(out),
      sha256: sha('AAAA'),
      syncedAt: '2026-12-20T12:34:56.789Z',
    });
    expect(files['904']).toEqual({
      documentId: 14,
      path: P904(out),
      sha256: sha(CONTENT[904]!),
      syncedAt: '2026-12-20T12:34:56.789Z',
    });
    expect(Object.keys(files).sort()).toEqual(['900', '901', '902', '903', '904', '905']);
    expect(isAbsolute(files['900']!.path)).toBe(true); // the path is the absolute one: the state can be read from any folder
    // a later run does not touch what it knew
    h.setNow(new Date('2026-12-21T08:00:00Z'));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(stateOf(h).files['900']).toEqual(files['900']);
  });

  it('keeps the hashes it worked out, by path, size and time, and does not read a file again for them', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const state = JSON.parse(readFileSync(STATE(h), 'utf8')) as {
      files: unknown;
      hashes: Record<string, { size: number; mtimeMs: number; sha256: string }>;
    };
    expect(state.hashes[P900(out)]).toEqual({
      size: 4,
      mtimeMs: statSync(P900(out)).mtimeMs,
      sha256: sha256OfBytes(Buffer.from('AAAA')),
    });
    // forget what was synced, keep what was hashed: every file is found by its content, and no file is read
    writeFileSync(STATE(h), JSON.stringify({ ...state, files: {} }));
    vi.mocked(createReadStream).mockClear();
    vi.mocked(createReadStream).mockImplementation((() => {
      throw fsError('EIO');
    }) as unknown as typeof createReadStream);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => i.action)).toEqual([
      'present',
      'present',
      'present',
      'present',
      'present',
      'present',
    ]);
    expect(vi.mocked(createReadStream)).not.toHaveBeenCalled();
    // without the hashes the same run has to read them (so the test above proves something)
    writeFileSync(STATE(h), JSON.stringify({ version: 1, files: {}, hashes: {} }));
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3); // the files cannot be read now
    expect(vi.mocked(createReadStream)).toHaveBeenCalled();
  });

  it('takes a recorded path that is a folder now for a name that is taken: the document is written under (2)', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    rmSync(P900(out));
    mkdirSync(P900(out)); // a folder where the file was
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const item = (JSON.parse(h.out()).items as Item[]).find((i) => i.fileId === 900)!;
    expect(item).toMatchObject({
      action: 'collision',
      path: P900(out).replace('.pdf', ' (2).pdf'),
    });
    expect(statSync(P900(out)).isDirectory()).toBe(true); // left as it is
    expect(readFileSync(item.path, 'utf8')).toBe('AAAA');
    expect(stateOf(h).files['900']!.path).toBe(item.path);
  });

  it('sets a damaged state aside, says so on stderr, starts again from nothing, and still takes over files that are there', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    writeFileSync(STATE(h), '{ damaged');
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => i.action)).toEqual([
      'present',
      'present',
      'present',
      'present',
      'present',
      'present',
    ]);
    expect(Object.keys(stateOf(h).files)).toHaveLength(6);
    // the contents are what they were
    expect(readFileSync(P904(out)).equals(CONTENT[904]!)).toBe(true);
    // the damaged file is kept under a name with the time of the harness clock, and stderr (not the JSON on stdout) says so
    const aside = `${STATE(h)}.damaged-20261220T120000`;
    expect(readFileSync(aside, 'utf8')).toBe('{ damaged');
    expect(h.err()).toContain('warning: the sync state');
    expect(h.err()).toContain(aside);
    expect(() => JSON.parse(h.out())).not.toThrow();
  });

  it('leaves a damaged state alone in a dry run, which writes nothing, and says what a real run does', async () => {
    const { h, out } = await setup();
    writeFileSync(STATE(h), '{ damaged');
    const before = tree(h.dir);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(tree(h.dir)).toEqual(before);
    expect(h.err()).toContain('real run');
  });

  it('stops before it asks the portal for anything when the state cannot be read (a folder in its place): exit 4, nothing replaced', async () => {
    const { h, fake, out } = await setup();
    mkdirSync(STATE(h), { recursive: true });
    expect(await h.run('documents', 'sync', '--out', out)).toBe(4);
    expect(h.err()).toContain(`cannot read ${STATE(h)}: EISDIR`);
    expect(statSync(STATE(h)).isDirectory()).toBe(true);
    expect(existsSync(out)).toBe(false);
    expect(fake.calls).toHaveLength(0); // not one request to the portal, of any kind (downloads(fake) would only count file storage)
    expect(existsSync(`${STATE(h)}.lock`)).toBe(false);
  });

  it('refuses a state of a newer version (exit 10, "update facilioo"), before it asks the portal for anything, and leaves it as it is', async () => {
    const { h, fake, out } = await setup();
    const text = JSON.stringify({ version: 2, files: { shape: 'changed' } });
    writeFileSync(STATE(h), text);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(10);
    expect(h.err()).toContain('written by a newer facilioo version');
    expect(h.err()).toContain('update facilioo');
    expect(readFileSync(STATE(h), 'utf8')).toBe(text);
    expect(existsSync(out)).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('sets a damaged state aside before it asks the portal for anything, and a run that stops because the portal fails still has done that', async () => {
    const fake = new FakeApi().on('GET', '/api/accounts/myself', () => {
      throw new TypeError('fetch failed');
    });
    const { h, out } = await setup(fake);
    writeFileSync(STATE(h), '{ damaged');
    expect(await h.run('documents', 'sync', '--out', out)).toBe(2);
    expect(readFileSync(`${STATE(h)}.damaged-20261220T120000`, 'utf8')).toBe('{ damaged');
    expect(h.err()).toContain('warning: the sync state');
  });

  it('keeps what it does not know: a field of a newer minor version is there after the run', async () => {
    const { h, out } = await setup();
    writeFileSync(
      STATE(h),
      JSON.stringify({ version: 1, future: { a: 1 }, files: {}, hashes: {} }),
    );
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(readFileSync(STATE(h), 'utf8')).future).toEqual({ a: 1 });
    expect(Object.keys(stateOf(h).files)).toHaveLength(6);
  });

  it('is named after the profile', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(existsSync(STATE(h))).toBe(true);
    expect(
      readdirSync(h.deps.env.FACILIOO_CONFIG_DIR!).filter((n) => n.startsWith('sync-state')),
    ).toEqual(['sync-state.home.json']);
  });
});

describe('one sync per profile at a time', () => {
  const LOCK = (h: Harness) => `${STATE(h)}.lock`;
  const heldBy = (pid: number) => JSON.stringify({ pid, started: '2026-12-20T11:00:00.000Z' });
  const deadPid = (): number => {
    const child = spawnSync(process.execPath, ['-e', '0']);
    if (child.pid === undefined) throw new Error('could not start a process');
    return child.pid;
  };

  it('refuses a second run while another holds the lock (exit 4), before it asks the portal for anything, and leaves that lock', async () => {
    const { h, fake, out } = await setup();
    writeFileSync(LOCK(h), heldBy(process.ppid));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(4);
    expect(h.err()).toContain(
      `another sync for profile home is running (process ${process.ppid}, started 2026-12-20T11:00:00.000Z)`,
    );
    expect(h.err()).toContain(LOCK(h)); // the hint says which file to delete if no sync is running
    expect(fake.calls).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(LOCK(h), 'utf8')).toBe(heldBy(process.ppid)); // not the lock of this run: not removed
  });

  it('refuses a dry run as well: it reads and hashes the same folders', async () => {
    const { h, fake, out } = await setup();
    writeFileSync(LOCK(h), heldBy(process.ppid));
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(4);
    expect(h.err()).toContain('another sync for profile home is running');
    expect(fake.calls).toHaveLength(0);
  });

  it('lets only one of two runs at the same time go on: the other exits 4, and the first writes every file once', async () => {
    const { h, out } = await setup();
    const codes = await Promise.all([
      h.run('documents', 'sync', '--out', out),
      h.run('documents', 'sync', '--out', out),
    ]);
    expect([...codes].sort()).toEqual([0, 4]);
    expect(h.err()).toContain(`another sync for profile home is running (process ${process.pid}`);
    expect(filesUnder(out).sort()).toEqual(
      [
        P901(out),
        P904(out),
        P900(out),
        join(out, 'account', 'Abrechnungen', '2026-12-16 Rundschreiben.pdf'),
        join(out, 'account', 'Sonstiges', '2026-01-10 Mietvertrag.pdf'),
        P905(out),
      ].sort(),
    );
    expect(existsSync(LOCK(h))).toBe(false);
  });

  it('takes over the lock of a process that is gone', async () => {
    const { h, out } = await setup();
    writeFileSync(LOCK(h), heldBy(deadPid()));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
    expect(existsSync(LOCK(h))).toBe(false);
  });

  it('holds the lock while it runs, with its own process id and start time, and removes it after a success', async () => {
    let seen: { pid: number; started: string } | undefined;
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    fake.on('GET', '/b/901', () => {
      // the download of the third document, in the middle of the run
      seen = JSON.parse(readFileSync(LOCK(h), 'utf8')) as typeof seen;
      return stored(901);
    });
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(seen).toEqual({ pid: process.pid, started: '2026-12-20T12:00:00.000Z' });
    expect(existsSync(LOCK(h))).toBe(false);
  });

  it('removes the lock after a dry run', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(existsSync(LOCK(h))).toBe(false);
  });

  it('removes the lock when the run stops (exit 2), when the state cannot be saved (exit 4), and when it stops before any work', async () => {
    const lost = syncPortal().on('GET', '/b/901', () => {
      throw new TypeError('fetch failed');
    });
    const a = await setup(lost);
    expect(await a.h.run('documents', 'sync', '--out', a.out)).toBe(2);
    expect(existsSync(LOCK(a.h))).toBe(false);

    const b = await setup();
    const real = (await vi.importActual<typeof import('../src/atomic.js')>('../src/atomic.js'))
      .writeFileAtomic;
    vi.mocked(writeFileAtomic).mockImplementation(((
      path: string,
      data: string | Uint8Array,
      options?: Parameters<typeof real>[2],
    ) => {
      if (path === STATE(b.h)) throw fsError('EBUSY');
      return real(path, data, options);
    }) as typeof writeFileAtomic);
    expect(await b.h.run('documents', 'sync', '--out', b.out)).toBe(4);
    expect(existsSync(LOCK(b.h))).toBe(false);

    const c = await setup();
    expect(await c.h.run('documents', 'sync')).toBe(4); // no output folder
    expect(c.h.err()).toContain('no output folder');
    expect(existsSync(LOCK(c.h))).toBe(false);
  });

  it('makes the folder of the state for a real run, as the state is, and makes no lock in a folder that is not there for a dry run', async () => {
    const h = harness();
    const options = (dryRun: boolean) => ({
      out: join(h.dir, 'out'),
      dryRun,
      statePath: join(h.dir, 'missing', 'sync-state.home.json'),
      profile: 'home',
      signals: fakeSignals(),
      cwd: h.dir,
      platform: 'win32' as const,
      now: () => new Date('2026-12-20T12:00:00Z'),
    });
    const fake = syncPortal();
    await runSync(makeClient(fake), options(true));
    expect(existsSync(join(h.dir, 'missing'))).toBe(false); // a dry run writes no folder either
    await runSync(makeClient(fake), options(false));
    expect(readdirSync(join(h.dir, 'missing'))).toEqual(['sync-state.home.json']); // the state, and no lock left
  });
});

describe('a signal that asks the process to end (Ctrl+C, kill, a closed window)', () => {
  const LOCK = (h: Harness) => `${STATE(h)}.lock`;
  type Seen = { listeners: number; state: string[] | undefined; lock: boolean; exits: number[] };

  /** What there is, the moment after the signal: the portal answers the download of file 901 by sending it. */
  async function signalAt901(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', args: string[] = []) {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    const seen: Seen[] = [];
    fake.on('GET', '/b/901', () => {
      const listeners = h.signals.listeners();
      h.signals.emit(signal);
      seen.push({
        listeners,
        state: existsSync(STATE(h)) ? Object.keys(stateOf(h).files).sort() : undefined,
        lock: existsSync(LOCK(h)),
        exits: [...h.signals.exits],
      });
      return stored(901); // a process would be gone by now; the test goes on, to see that nothing is done twice
    });
    const code = await h.run('documents', 'sync', '--out', out, ...args);
    return { h, out, seen, code };
  }

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    '%s in the middle of a run: the state is saved, the lock is released, and the exit code is %i',
    async (signal, exit) => {
      const { h, seen } = await signalAt901(signal);
      expect(seen).toEqual([{ listeners: 3, state: ['900', '904'], lock: false, exits: [exit] }]);
      // after the run: nothing is left listening, and the lock is gone (a second release does no harm)
      expect(h.signals.listeners()).toBe(0);
      expect(existsSync(LOCK(h))).toBe(false);
    },
  );

  it('writes the state it has at that moment through the same atomic write as every other save, and leaves no temporary file', async () => {
    const { h } = await signalAt901('SIGINT');
    expect(filesUnder(h.deps.env.FACILIOO_CONFIG_DIR!).filter((f) => isAtomicTemp(f))).toEqual([]);
    expect(vi.mocked(writeFileAtomic).mock.calls.some((c) => c[0] === STATE(h))).toBe(true);
  });

  it('in a dry run: the lock is released, no state is written, and the exit code is the same', async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'Scans', 'copy.pdf'), 'AAAA'); // a dry run downloads when a file has the size
    let seen: { lock: boolean; exits: number[] } | undefined;
    fake.on('GET', '/b/900', () => {
      h.signals.emit('SIGINT');
      seen = { lock: existsSync(LOCK(h)), exits: [...h.signals.exits] };
      return stored(900);
    });
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(seen).toEqual({ lock: false, exits: [130] });
    expect(existsSync(STATE(h))).toBe(false);
    expect(h.signals.listeners()).toBe(0);
  });

  it("does not touch a lock that has become somebody else's", async () => {
    const fake = syncPortal();
    const { h, out } = await setup(fake);
    const theirs = JSON.stringify({ pid: process.ppid, started: '2026-12-20T11:00:00.000Z' });
    fake.on('GET', '/b/901', () => {
      writeFileSync(LOCK(h), theirs); // the lock was taken over (it looked stale to another run)
      h.signals.emit('SIGTERM');
      return stored(901);
    });
    await h.run('documents', 'sync', '--out', out);
    expect(readFileSync(LOCK(h), 'utf8')).toBe(theirs);
  });

  it('is only listened for while the run goes on: not after a success, not after a stop, not at all when the lock is refused', async () => {
    const ok = await setup();
    expect(await ok.h.run('documents', 'sync', '--out', ok.out)).toBe(0);
    expect(ok.h.signals.added()).toBe(3);
    expect(ok.h.signals.listeners()).toBe(0);

    const lost = await setup(
      syncPortal().on('GET', '/b/901', () => {
        throw new TypeError('fetch failed');
      }),
    );
    expect(await lost.h.run('documents', 'sync', '--out', lost.out)).toBe(2);
    expect(lost.h.signals.listeners()).toBe(0);

    const held = await setup();
    writeFileSync(
      LOCK(held.h),
      JSON.stringify({ pid: process.ppid, started: '2026-12-20T11:00:00.000Z' }),
    );
    expect(await held.h.run('documents', 'sync', '--out', held.out)).toBe(4);
    expect(held.h.signals.added()).toBe(0); // nothing to protect: the lock is not this run's
  });

  it('is not heard by a run that is already over: a late signal does nothing', async () => {
    const { h, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    h.signals.emit('SIGINT');
    expect(h.signals.exits).toEqual([]);
  });
});

describe('the state is saved during the run', () => {
  /** One property with `count` documents of their own contents. */
  const manyDocuments = (count: number): FakeApi =>
    portalOf({
      properties: [{ id: 101, name: 'Haus' }],
      docs: {
        101: Array.from({ length: count }, (_, i) => ({
          id: i + 1,
          fileId: i + 1,
          title: `Doc ${String(i + 1).padStart(2, '0')}`,
          date: '2026-01-02T00:00:00',
        })),
      },
      files: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          i + 1,
          { name: `f${i + 1}.pdf`, content: `content ${i + 1}` },
        ]),
      ),
    });
  const stateWrites = (h: Harness) =>
    vi.mocked(writeFileAtomic).mock.calls.filter((c) => c[0] === STATE(h)).length;
  const recorded = (h: Harness): number | undefined =>
    existsSync(STATE(h)) ? Object.keys(stateOf(h).files).length : undefined;

  it('after every 25 written documents, and at the end: 30 documents are two saves, 24 are one', async () => {
    const a = await setup(manyDocuments(30));
    expect(await a.h.run('documents', 'sync', '--out', a.out)).toBe(0);
    expect(stateWrites(a.h)).toBe(2);
    expect(recorded(a.h)).toBe(30);
    const b = await setup(manyDocuments(24));
    expect(await b.h.run('documents', 'sync', '--out', b.out)).toBe(0);
    expect(stateWrites(b.h)).toBe(1);
    expect(recorded(b.h)).toBe(24);
  });

  it('has the first 25 in the file while the 26th is being downloaded, and nothing before: an interrupted run keeps what it did', async () => {
    const snapshots: Record<number, number | undefined> = {};
    const fake = manyDocuments(30);
    const { h, out } = await setup(fake);
    for (const id of [25, 26]) {
      fake.on('GET', `/b/${id}`, () => {
        snapshots[id] = recorded(h);
        return new Response(`content ${id}`);
      });
    }
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(snapshots).toEqual({ 25: undefined, 26: 25 });
  });

  it('also after 30 seconds, by the clock of the CLI, and not before', async () => {
    const snapshots: Record<number, number | undefined> = {};
    const fake = manyDocuments(8);
    const { h, out } = await setup(fake);
    for (const id of [3, 4, 5, 7]) {
      fake.on('GET', `/b/${id}`, () => {
        snapshots[id] = recorded(h);
        if (id === 3) h.setNow(new Date('2026-12-20T12:00:29.999Z')); // not yet 30 seconds after the start
        if (id === 4) h.setNow(new Date('2026-12-20T12:00:30Z')); // exactly 30 seconds after the start
        return new Response(`content ${id}`);
      });
    }
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    // the save after document 4 (at 12:00:30) has 4 documents in it; the next one would be 30 seconds later
    expect(snapshots).toEqual({ 3: undefined, 4: undefined, 5: 4, 7: 4 });
    expect(stateWrites(h)).toBe(2);
  });

  it('saves nothing during a run that has nothing new to keep, however long it takes: only the save at the end', async () => {
    const fake = syncPortal();
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    let t = Date.parse('2026-12-20T12:00:00Z');
    const options = {
      out: join(h.dir, 'out'),
      dryRun: false,
      statePath: join(h.dir, 'state.json'),
      profile: 'home',
      signals: fakeSignals(),
      cwd: h.dir,
      platform: 'win32' as const,
      now: () => new Date((t += 31_000)), // every look at the clock is more than 30 seconds later
    };
    await runSync(makeClient(fake), options);
    vi.mocked(writeFileAtomic).mockClear();
    const report = await runSync(makeClient(fake), options); // everything is known now: nothing is written, nothing recorded
    expect(report.items.map((i) => i.action)).toEqual([
      'known',
      'known',
      'known',
      'known',
      'known',
      'known',
    ]);
    expect(
      vi.mocked(writeFileAtomic).mock.calls.filter((c) => c[0] === options.statePath),
    ).toHaveLength(1);
  });

  it('goes on when a save during the run fails: the one at the end is the one that counts', async () => {
    const fake = manyDocuments(30);
    const { h, out } = await setup(fake);
    const real = (await vi.importActual<typeof import('../src/atomic.js')>('../src/atomic.js'))
      .writeFileAtomic;
    let failed = 0;
    vi.mocked(writeFileAtomic).mockImplementation(((
      path: string,
      data: string | Uint8Array,
      options?: Parameters<typeof real>[2],
    ) => {
      if (path === STATE(h) && failed++ === 0) throw fsError('EBUSY');
      return real(path, data, options);
    }) as typeof writeFileAtomic);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(failed).toBe(2); // the one at 25, which failed, and the one at the end, which did not
    expect(recorded(h)).toBe(30);
    expect(h.err()).toBe('');
  });

  it('writes no state during a dry run', async () => {
    const { h, out } = await setup(manyDocuments(30));
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(stateWrites(h)).toBe(0);
    expect(existsSync(STATE(h))).toBe(false);
  });
});
