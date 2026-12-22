import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeClient } from '../../client/test/helpers.js';
import { DEFAULT_RETRY_DELAYS_MS, DOCUMENT_WRITE } from '../src/atomic.js';
import { runSync } from '../src/sync/run.js';
import { WEB_MARK_TEXT, webMarkPath } from '../src/web-mark.js';
import { listFiles } from '../src/sync/hash-index.js';
import { seedLogin } from './fixtures.js';
import { fakeSignals, harness, type Harness } from './harness.js';
import { portalOf, type Item, type Spec } from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test; the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

/**
 * What a sync marks as coming from the internet (Windows): every file but a PDF and a raster picture, once, when it is
 * written. The files of the portal here have a real name each: what the file is called decides, after the allowlist (the
 * `.hta` of the last one is made `.hta_` before anything else looks at it).
 */
const FILES: { fileId: number; name: string; marked: boolean }[] = [
  { fileId: 1, name: 'Vertrag.docx', marked: true },
  { fileId: 2, name: 'Plan.PDF', marked: false },
  { fileId: 3, name: 'Foto.jpg', marked: false },
  { fileId: 4, name: 'Tabelle.xlsx', marked: true },
  { fileId: 5, name: 'Notiz.txt', marked: true },
  { fileId: 6, name: 'Rundmail.eml', marked: true },
  { fileId: 7, name: 'Archiv.zip', marked: true },
  { fileId: 8, name: 'Skript.hta', marked: true }, // written as Skript.hta_
  { fileId: 9, name: 'Scan.tiff', marked: false },
];

function spec(files = FILES): Spec {
  return {
    properties: [{ id: 101, name: 'Haus' }],
    docs: {
      101: files.map((f) => ({
        id: f.fileId,
        fileId: f.fileId,
        title: f.name.replace(/\.[^.]+$/, ''),
        date: '2026-06-19T00:00:00',
      })),
    },
    files: Object.fromEntries(
      files.map((f) => [f.fileId, { name: f.name, content: `file ${f.fileId}` }]), // no type: the name is as it is
    ),
  };
}

async function setup(files = FILES) {
  const fake = portalOf(spec(files));
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, out: join(h.dir, 'out') };
}

/** The stand-in for the writer of the stream: the names of the files it was asked to mark (the final ones, not the temporary). */
function marking(h: Harness, fail = false) {
  const marked: string[] = [];
  h.deps.markWeb = (tmp: string) => {
    marked.push(
      basename(tmp.replace(/\.[0-9a-f]{12}\.tmp$/, '')).replace(/^\d{4}-\d{2}-\d{2} /, ''),
    );
    if (fail) throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
  };
  return marked;
}

const expectedMarked = FILES.filter((f) => f.marked).map((f) =>
  f.name.endsWith('.hta') ? `${f.name}_` : f.name,
);
const itemsOf = (stdout: string) => JSON.parse(stdout).items as Item[];

describe('sync: the mark of the web, with a stand-in for the stream', () => {
  it('marks what it writes, but not a PDF or a raster picture, in a real run', async () => {
    const { h, out } = await setup();
    const marked = marking(h);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(marked.sort()).toEqual(expectedMarked.sort());
    expect(JSON.parse(h.out()).warnings).toBeUndefined();
    expect(readdirSync(join(out, 'Haus')).length).toBe(FILES.length);
  });

  it('marks nothing in a dry run, which writes nothing', async () => {
    const { h, out } = await setup();
    const marked = marking(h);
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(marked).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });

  it.each(['darwin', 'linux'] as const)(
    'marks nothing on %s, whatever the stand-in would do (Node cannot set what the system uses there)',
    async (platform) => {
      const { h, fake, out } = await setup();
      const marked: string[] = [];
      const report = await runSync(makeClient(fake), {
        out,
        dryRun: false,
        statePath: join(h.dir, 'state.json'),
        profile: 'home',
        signals: fakeSignals(),
        cwd: h.dir,
        platform,
        markWeb: (path) => void marked.push(path),
        now: () => new Date('2026-12-20T12:00:00Z'),
      });
      expect(marked).toEqual([]);
      expect(report.warnings).toBeUndefined();
      expect(report.errors).toEqual([]);
      expect(report.items).toHaveLength(FILES.length);
    },
  );

  it('does not touch a file that is present or known: it only marks what it writes', async () => {
    const { h, out } = await setup();
    // the first file is there already (put there by hand: the same content)
    mkdirSync(join(out, 'Haus'), { recursive: true });
    const old = join(out, 'Haus', 'mine.docx');
    writeFileSync(old, 'file 1');
    const marked = marking(h);
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(itemsOf(h.out()).find((i) => i.fileId === 1)).toMatchObject({
      action: 'present',
      path: old,
    });
    expect(marked.sort()).toEqual(expectedMarked.filter((n) => n !== 'Vertrag.docx').sort());
    // and a second run finds everything known: nothing is marked again
    marked.length = 0;
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(itemsOf(h.out()).every((i) => i.action === 'known')).toBe(true);
    expect(marked).toEqual([]);
  });

  describe('when the stream cannot be written (FAT or exFAT, some network drives)', () => {
    it('writes every file all the same, and says so once, with the count', async () => {
      const { h, out } = await setup();
      const marked = marking(h, true);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(marked).toHaveLength(expectedMarked.length); // each file was tried once: no retry, no loop
      const report = JSON.parse(h.out());
      expect(report.errors).toEqual([]);
      expect(report.stopped).toBeUndefined();
      expect(report.items).toHaveLength(FILES.length);
      expect(report.warnings).toEqual([
        expect.stringMatching(
          new RegExp(
            `^${expectedMarked.length} files could not be marked as coming from the internet`,
          ),
        ),
      ]);
      for (const item of report.items as Item[]) expect(existsSync(item.path)).toBe(true);
      // the state records them: the next run knows them
      h.reset();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(itemsOf(h.out()).every((i) => i.action === 'known')).toBe(true);
      expect(JSON.parse(h.out()).warnings).toBeUndefined();
    });

    it('says "1 file" for one, and prints one line of warning in the text report', async () => {
      const { h, out } = await setup(FILES.slice(0, 2)); // a Word file and a PDF: one to mark
      marking(h, true);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
      const lines = h
        .out()
        .split('\n')
        .filter((l) => l.startsWith('warning: '));
      expect(lines).toEqual([
        expect.stringMatching(/^warning: 1 file could not be marked as coming from the internet/),
      ]);
    });

    it('does not say anything when nothing had to be marked', async () => {
      const { h, out } = await setup(FILES.filter((f) => !f.marked));
      marking(h, true); // would fail, if it were asked
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(JSON.parse(h.out()).warnings).toBeUndefined();
    });
  });

  describe('when something holds a new file (a virus scanner, a cloud client)', () => {
    // The pauses are real waits (Atomics.wait): not made here, but told.
    afterEach(() => vi.restoreAllMocks());
    const noWaiting = () => vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
    const lock = () =>
      Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const nameOf = (tmp: string) =>
      basename(tmp.replace(/\.[0-9a-f]{12}\.tmp$/, '')).replace(/^\d{4}-\d{2}-\d{2} /, '');
    const nameOfPath = (path: string) => basename(path).replace(/^\d{4}-\d{2}-\d{2} /, '');
    /**
     * A stand-in for the writer of the stream that is told, for the n-th file (in the order that the files come, 0-based) and its
     * m-th try (1-based), what happens: an error, or nothing.
     */
    function holding(h: Harness, plan: (file: number, attempt: number) => Error | undefined) {
      const positions = new Map<string, number>();
      const attempts = new Map<string, number>();
      h.deps.markWeb = (tmp) => {
        const name = nameOf(tmp);
        if (!positions.has(name)) positions.set(name, positions.size);
        const attempt = (attempts.get(name) ?? 0) + 1;
        attempts.set(name, attempt);
        const error = plan(positions.get(name)!, attempt);
        if (error) throw error;
      };
      return { attempts: () => [...attempts.values()] };
    }
    const invalid = () => Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
    const LONG = [...DOCUMENT_WRITE.retryDelaysMs];
    const SHORT = [...DEFAULT_RETRY_DELAYS_MS];
    const pausesOf = (waits: { mock: { calls: unknown[][] } }) => waits.mock.calls.map((c) => c[3]);
    const HOW =
      'A later sync does not touch a known file again; to get one again with its mark, run: facilioo documents get <file id> (it writes a copy into the current folder and never replaces a file), then move the copy to where the other one is';
    const MORE = '(all of them are in "unmarked" in the JSON report)';
    const listed = (items: Item[]) => items.map((i) => `"${i.path}" (file ${i.fileId})`).join(', ');

    it('waits and tries again, so that a lock that goes away loses no mark, and says nothing', async () => {
      const waits = noWaiting();
      const { h, out } = await setup();
      const tries: Record<string, number> = {};
      h.deps.markWeb = (tmp) => {
        const name = nameOf(tmp);
        tries[name] = (tries[name] ?? 0) + 1;
        if (tries[name] < 3) throw lock(); // held for two tries, free for the third
      };
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(Object.values(tries)).toEqual(expectedMarked.map(() => 3));
      expect(waits).toHaveBeenCalledTimes(expectedMarked.length * 2);
      expect(JSON.parse(h.out()).warnings).toBeUndefined();
    });

    it('waits the long schedule for the first file that stays locked, then the short one for the rest of the run, and writes them all', async () => {
      const waits = noWaiting();
      const { h, out } = await setup();
      const held = holding(h, () => lock());
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const n = expectedMarked.length;
      expect(held.attempts()).toEqual([LONG.length + 1, ...Array(n - 1).fill(SHORT.length + 1)]);
      expect(pausesOf(waits)).toEqual([
        ...LONG,
        ...Array<number[]>(n - 1)
          .fill(SHORT)
          .flat(),
      ]);
      const report = JSON.parse(h.out());
      expect(report.errors).toEqual([]);
      expect(report.items).toHaveLength(FILES.length);
      for (const item of report.items as Item[]) expect(existsSync(item.path)).toBe(true);
      const marked = (report.items as Item[]).filter((i) =>
        expectedMarked.includes(nameOfPath(i.path)),
      );
      expect(marked).toHaveLength(n);
      expect(report.warnings).toEqual([
        `${n} files could not be marked as coming from the internet (the file is locked, or access to it was denied); they are written without the mark: ${listed(marked)}. ${HOW}`,
      ]);
    });

    it('keeps the long schedule while the locks go away: only a file that ends locked ends it', async () => {
      const waits = noWaiting();
      const { h, out } = await setup();
      const held = holding(h, (file, attempt) => (file === 0 && attempt >= 3 ? undefined : lock())); // the first file is free on its third try, every other one stays locked
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const n = expectedMarked.length;
      expect(held.attempts()).toEqual([
        3,
        LONG.length + 1, // the second file is the first that stays locked: the long schedule
        ...Array(n - 2).fill(SHORT.length + 1),
      ]);
      expect(pausesOf(waits)).toEqual([
        ...LONG.slice(0, 2),
        ...LONG,
        ...Array<number[]>(n - 2)
          .fill(SHORT)
          .flat(),
      ]);
      expect(JSON.parse(h.out()).warnings).toEqual([
        expect.stringMatching(new RegExp(`^${n - 1} files could not be marked`)),
      ]);
    });

    it('does not take a file system that keeps no stream for a lock: it ends nothing, and the first lock is waited for long', async () => {
      const waits = noWaiting();
      const { h, out } = await setup();
      const held = holding(h, (file) => (file === 0 ? invalid() : lock()));
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const n = expectedMarked.length;
      expect(held.attempts()).toEqual([1, LONG.length + 1, ...Array(n - 2).fill(SHORT.length + 1)]);
      expect(pausesOf(waits)).toEqual([
        ...LONG,
        ...Array<number[]>(n - 2)
          .fill(SHORT)
          .flat(),
      ]);
      const warnings = JSON.parse(h.out()).warnings as string[];
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toMatch(
        /^1 file could not be marked .*\(the file system keeps no such mark\)/,
      );
      expect(warnings[1]).toMatch(
        new RegExp(`^${n - 1} files could not be marked .*\\(the file is locked`),
      );
    });

    it('says it for each reason, in two lines with the paths of their files, and no way back for a file system that keeps no stream', async () => {
      noWaiting();
      const { h, out } = await setup();
      h.deps.markWeb = (tmp) => {
        const name = nameOf(tmp);
        if (name === 'Vertrag.docx' || name === 'Notiz.txt') throw lock();
        throw invalid();
      };
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      const items = report.items as Item[];
      const lockedItems = items.filter((i) =>
        ['Vertrag.docx', 'Notiz.txt'].includes(nameOfPath(i.path)),
      );
      const plainItems = items.filter((i) => {
        const name = nameOfPath(i.path);
        return expectedMarked.includes(name) && !['Vertrag.docx', 'Notiz.txt'].includes(name);
      });
      expect(lockedItems).toHaveLength(2);
      expect(plainItems).toHaveLength(expectedMarked.length - 2);
      expect(report.warnings).toEqual([
        `${plainItems.length} files could not be marked as coming from the internet (the file system keeps no such mark); they are written without the mark: ${listed(plainItems)}`,
        `2 files could not be marked as coming from the internet (the file is locked, or access to it was denied); they are written without the mark: ${listed(lockedItems)}. ${HOW}`,
      ]);
    });

    it('lists at most 10 paths, and counts the others', async () => {
      noWaiting();
      const files = Array.from({ length: 13 }, (_, i) => ({
        fileId: i + 1,
        name: `Dokument ${i + 1}.docx`,
        marked: true,
      }));
      const { h, out } = await setup(files);
      holding(h, () => lock());
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      const items = report.items as Item[];
      expect(items).toHaveLength(13);
      expect(report.warnings).toEqual([
        `13 files could not be marked as coming from the internet (the file is locked, or access to it was denied); they are written without the mark: ${listed(items.slice(0, 10))}, and 3 more ${MORE}. ${HOW}`,
      ]);
    });

    it('lists every unmarked file in the field unmarked of the JSON report, with its path, file id and reason, though the warning names 10', async () => {
      noWaiting();
      const files = Array.from({ length: 13 }, (_, i) => ({
        fileId: i + 1,
        name: `Dokument ${i + 1}.docx`,
        marked: true,
      }));
      const { h, out } = await setup(files);
      holding(h, () => lock());
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      const items = report.items as Item[];
      expect(report.unmarked).toEqual(
        items.map((i) => ({ path: i.path, fileId: i.fileId, reason: 'locked' })),
      );
      expect(report.unmarked).toHaveLength(13);
    });

    it('gives each file of the field unmarked its own reason, in the order the files were written', async () => {
      noWaiting();
      const { h, out } = await setup();
      h.deps.markWeb = (tmp) => {
        const name = nameOf(tmp);
        if (name === 'Vertrag.docx' || name === 'Notiz.txt') throw lock();
        throw invalid();
      };
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      const byId = new Map((report.items as Item[]).map((i) => [i.fileId, i.path]));
      const unmarked = report.unmarked as { path: string; fileId: number; reason: string }[];
      expect(unmarked).toHaveLength(expectedMarked.length);
      for (const u of unmarked) expect(u.path).toBe(byId.get(u.fileId));
      expect(
        unmarked
          .filter((u) => u.reason === 'locked')
          .map((u) => nameOfPath(u.path))
          .sort(),
      ).toEqual(['Notiz.txt', 'Vertrag.docx']);
      expect(unmarked.filter((u) => u.reason === 'unsupported')).toHaveLength(
        expectedMarked.length - 2,
      );
    });

    it('prints at most 10 paths in the text report, says that the JSON report has all, and the field is absent when every file was marked', async () => {
      noWaiting();
      const files = Array.from({ length: 13 }, (_, i) => ({
        fileId: i + 1,
        name: `Dokument ${i + 1}.docx`,
        marked: true,
      }));
      const { h, out } = await setup(files);
      holding(h, () => lock());
      expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
      const warning = h
        .out()
        .split('\n')
        .find((l) => l.startsWith('warning: '))!;
      expect(warning.match(/\(file \d+\)/g)).toHaveLength(10);
      expect(warning).toContain(', and 3 more (all of them are in "unmarked" in the JSON report)');
      // marked without trouble: no field
      const clean = await setup();
      marking(clean.h);
      expect(await clean.h.run('--json', 'documents', 'sync', '--out', clean.out)).toBe(0);
      expect(JSON.parse(clean.h.out()).unmarked).toBeUndefined();
    });

    it('says "1 file", and "it", for a single file that stays locked', async () => {
      noWaiting();
      const { h, out } = await setup(FILES.slice(0, 2)); // a Word file and a PDF
      holding(h, () => lock());
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const report = JSON.parse(h.out());
      const word = (report.items as Item[]).find((i) => nameOfPath(i.path) === 'Vertrag.docx')!;
      expect(report.warnings).toEqual([
        `1 file could not be marked as coming from the internet (the file is locked, or access to it was denied); it is written without the mark: "${word.path}" (file 1). ${HOW}`,
      ]);
    });

    it('does not wait for a file system that keeps no stream: its error is no lock', async () => {
      const waits = noWaiting();
      const { h, out } = await setup();
      marking(h, true);
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect(waits).not.toHaveBeenCalled();
    });
  });
});

describe.skipIf(process.platform !== 'win32')(
  'sync: the mark of the web on the real file system (win32 only)',
  () => {
    const stream = (path: string) => readFileSync(webMarkPath(path), 'utf8');

    it('writes Zone.Identifier onto a Word file, and onto no PDF or picture, and the names are as they were', async () => {
      const { h, out } = await setup();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const items = itemsOf(h.out());
      for (const f of FILES) {
        const path = items.find((i) => i.fileId === f.fileId)!.path;
        expect(
          path
            .toLowerCase()
            .endsWith((f.name.endsWith('.hta') ? `${f.name}_` : f.name).toLowerCase()),
          f.name,
        ).toBe(true);
        if (f.marked) expect(stream(path), f.name).toBe(WEB_MARK_TEXT);
        else expect(existsSync(webMarkPath(path)), f.name).toBe(false);
        expect(readFileSync(path, 'utf8')).toBe(`file ${f.fileId}`);
      }
      expect(readdirSync(join(out, 'Haus')).length).toBe(FILES.length); // no file of a stream's own
    });

    it('keeps the hash cache valid: the size and the time that it records are those of the file as it is after the mark', async () => {
      const { h, out } = await setup();
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      const state = JSON.parse(
        readFileSync(join(h.deps.env.FACILIOO_CONFIG_DIR!, 'sync-state.home.json'), 'utf8'),
      ) as { hashes: Record<string, { size: number; mtimeMs: number }> };
      const listed = listFiles(out, 'win32').files;
      expect(listed).toHaveLength(FILES.length);
      for (const file of listed) {
        expect(state.hashes[file.path], file.path).toMatchObject({
          size: file.size,
          mtimeMs: file.mtimeMs,
        });
        expect(statSync(file.path).mtimeMs).toBe(file.mtimeMs);
      }
    });

    it('never marks the state, the config or the lock of the tool', async () => {
      const { h, out } = await setup();
      expect(await h.run('config', 'set', 'sync.out', out)).toBe(0);
      expect(await h.run('documents', 'sync')).toBe(0);
      const config = h.deps.env.FACILIOO_CONFIG_DIR!;
      for (const name of readdirSync(config)) {
        expect(existsSync(webMarkPath(join(config, name))), name).toBe(false);
      }
      expect(readdirSync(config)).toContain('config.json');
      expect(readdirSync(config).some((n) => n.startsWith('sync-state'))).toBe(true);
    });
  },
);
