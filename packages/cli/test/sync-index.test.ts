import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CliError, EXIT } from '../src/errors.js';
import {
  listFiles,
  mayHaveSize,
  RootIndex,
  sha256OfBytes,
  sha256OfFile,
  type HashCache,
} from '../src/sync/hash-index.js';
import {
  loadState,
  saveState,
  statePath,
  SyncStateZ,
  type LoadOptions,
} from '../src/sync/state.js';
import { harness } from './harness.js';

// A cold run on Windows takes one to three seconds for a sync test (a process, a keychain, a few hundred file system calls);
// the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

const sha = (text: string) => sha256OfBytes(Buffer.from(text));

function files(dir: string, content: Record<string, string>): void {
  for (const [name, text] of Object.entries(content)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

describe('listFiles', () => {
  it('lists every file under a root, folders in order, with size and time, and reads none of them', () => {
    const h = harness();
    files(h.dir, { 'b.txt': 'bb', 'a/z.txt': 'z', 'a/a.txt': 'aaa' });
    const { files: found, leftovers } = listFiles(h.dir, 'win32');
    expect(found.map((f) => [f.path.slice(h.dir.length + 1), f.size])).toEqual([
      [join('a', 'a.txt'), 3],
      [join('a', 'z.txt'), 1],
      ['b.txt', 2],
    ]);
    expect(found[0]!.mtimeMs).toBe(statSync(join(h.dir, 'a', 'a.txt')).mtimeMs);
    expect(leftovers).toEqual([]);
  });

  it('finds nothing in a root that is not there, or that is a file', () => {
    const h = harness();
    files(h.dir, { 'f.txt': 'x' });
    expect(listFiles(join(h.dir, 'missing'), 'win32')).toEqual({
      files: [],
      leftovers: [],
      unreadable: [],
    });
    expect(listFiles(join(h.dir, 'f.txt'), 'win32')).toEqual({
      files: [],
      leftovers: [],
      unreadable: [],
    });
  });

  const thrownBy = (fn: () => unknown): CliError => {
    try {
      fn();
    } catch (e) {
      return e as CliError;
    }
    throw new Error('expected a throw');
  };

  it('refuses a root that must be there and is not (a mapped root: an unmounted drive, a typo), and says what to do', () => {
    const h = harness();
    files(h.dir, { 'f.txt': 'x' });
    const missing = join(h.dir, 'missing');
    const e = thrownBy(() => listFiles(missing, 'win32', { mustExist: true }));
    expect(e).toBeInstanceOf(CliError);
    expect(e.message).toBe(`the folder ${missing} does not exist`);
    expect(e.hint).toBe('create the folder, or check that the drive is connected');
    expect(existsSync(missing)).toBe(false); // never made
    const file = thrownBy(() => listFiles(join(h.dir, 'f.txt'), 'win32', { mustExist: true }));
    expect(file.message).toBe(`${join(h.dir, 'f.txt')} is not a folder`);
    expect(file.hint).toBe('create the folder, or check that the drive is connected');
    expect(listFiles(h.dir, 'win32', { mustExist: true }).files).toHaveLength(1); // one that is there is listed as usual
  });

  it.each([
    'System Volume Information',
    '$RECYCLE.BIN',
    'lost+found',
    '.Spotlight-V100',
    '.Trashes',
    '.fseventsd',
    'system volume information',
    '$Recycle.Bin',
    'LOST+FOUND',
  ])('does not go into the system folder %s, at any depth', (name) => {
    const h = harness();
    files(h.dir, {
      'a.pdf': 'x',
      [`${name}/secret.pdf`]: 'y',
      [`sub/${name}/more/secret2.pdf`]: 'z',
      'sub/b.pdf': 'w',
    });
    const listing = listFiles(h.dir, 'win32');
    expect(listing.files.map((f) => f.path.slice(h.dir.length + 1))).toEqual([
      'a.pdf',
      join('sub', 'b.pdf'),
    ]);
    expect(listing.unreadable).toEqual([]);
  });

  it('does not take a folder for a system folder because of a part of its name', () => {
    const h = harness();
    files(h.dir, {
      'my lost+found/a.pdf': 'x',
      'System Volume Information 2/b.pdf': 'y',
      'x.Trashes/c.pdf': 'z',
    });
    expect(listFiles(h.dir, 'win32').files).toHaveLength(3);
  });
});

describe('mayHaveSize', () => {
  it('says yes for a size in bytes that is equal', () => {
    expect(mayHaveSize(10_000, 10_000)).toBe(true);
    expect(mayHaveSize(10_000, 9_999)).toBe(false);
  });

  it('says yes for what a size in kilobytes could mean, rounded or not (the API documents kilobytes)', () => {
    expect(mayHaveSize(10_000, 10_000 / 1024)).toBe(true); // 9.765625
    expect(mayHaveSize(10_000, 10)).toBe(true); // rounded up
    expect(mayHaveSize(10_000, 9)).toBe(true); // rounded down
    expect(mayHaveSize(10_000, 10_000 / 1000)).toBe(true); // a kilobyte of 1000 bytes
    expect(mayHaveSize(10_000, 3)).toBe(false);
    expect(mayHaveSize(10_000, 20)).toBe(false);
    expect(mayHaveSize(2_000_000, 1953.125)).toBe(true);
    expect(mayHaveSize(2_000_000, 1900)).toBe(false);
  });

  it('never says yes for nothing: a size that is not a number', () => {
    expect(mayHaveSize(0, Number.NaN)).toBe(false);
    expect(mayHaveSize(5, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('RootIndex', () => {
  const index = (dir: string, cache: HashCache = {}) => new RootIndex(dir, cache, 'win32');

  it('finds a file by size and content, and by nothing else', async () => {
    const h = harness();
    files(h.dir, { 'a/one.txt': 'AAAA', 'two.txt': 'BBBB', 'three.txt': 'CCCCC' });
    const i = index(h.dir);
    expect(await i.find(4, sha('AAAA'))).toBe(join(h.dir, 'a', 'one.txt'));
    expect(await i.find(4, sha('BBBB'))).toBe(join(h.dir, 'two.txt'));
    expect(await i.find(4, sha('XXXX'))).toBeUndefined(); // the size is there, the content is not
    expect(await i.find(5, sha('AAAA'))).toBeUndefined(); // the content is there, the size is not
    expect(await i.find(7, sha('anything'))).toBeUndefined();
  });

  it('knows whether a size could be there, without reading anything', () => {
    const h = harness();
    files(h.dir, { 'a.txt': 'x'.repeat(10_000) });
    const i = index(h.dir);
    expect(i.mayHold(10_000)).toBe(true);
    expect(i.mayHold(10)).toBe(true); // 10 kilobytes
    expect(i.mayHold(3)).toBe(false);
    expect(i.mayHold(undefined)).toBe(true); // nothing said about the size: any file could be it
    expect(index(join(h.dir, 'nothing')).mayHold(undefined)).toBe(false); // but there is none
  });

  it('skips the temporary file of an interrupted write: it is no copy', async () => {
    const h = harness();
    files(h.dir, { 'doc.pdf.0123456789ab.tmp': 'AAAA' });
    const i = index(h.dir);
    expect(await i.find(4, sha('AAAA'))).toBeUndefined();
    expect(i.leftovers).toEqual([join(h.dir, 'doc.pdf.0123456789ab.tmp')]);
  });

  it('reuses a hash that was worked out for the same path, size and time, and works out a new one when any of them changed', async () => {
    const h = harness();
    files(h.dir, { 'a.txt': 'AAAA' });
    const path = join(h.dir, 'a.txt');
    const s = statSync(path);
    const claimed = 'f'.repeat(64);
    // a recorded hash that is not the real one is what is believed, as long as the file looks the same
    expect(
      await index(h.dir, { [path]: { size: 4, mtimeMs: s.mtimeMs, sha256: claimed } }).find(
        4,
        claimed,
      ),
    ).toBe(path);
    // another time: not believed, the file is read
    const stale = { [path]: { size: 4, mtimeMs: s.mtimeMs - 1000, sha256: claimed } };
    expect(await index(h.dir, stale).find(4, claimed)).toBeUndefined();
    expect(stale[path]).toEqual({ size: 4, mtimeMs: s.mtimeMs, sha256: sha('AAAA') });
    // another size
    expect(
      await index(h.dir, { [path]: { size: 5, mtimeMs: s.mtimeMs, sha256: claimed } }).find(
        4,
        claimed,
      ),
    ).toBeUndefined();
  });

  it('hashes what it reads into the cache it was given, and a file that this run wrote can be found at once', async () => {
    const h = harness();
    files(h.dir, { 'a.txt': 'AAAA' });
    const cache: HashCache = {};
    const i = index(h.dir, cache);
    expect(await i.find(4, sha('AAAA'))).toBe(join(h.dir, 'a.txt'));
    expect(cache[join(h.dir, 'a.txt')]?.sha256).toBe(sha('AAAA'));
    const written = join(h.dir, 'new.txt');
    writeFileSync(written, 'NEWW');
    const s = statSync(written);
    i.add({ path: written, size: s.size, mtimeMs: s.mtimeMs }, sha('NEWW'));
    expect(await i.find(4, sha('NEWW'))).toBe(written);
    expect(cache[written]?.sha256).toBe(sha('NEWW'));
  });

  describe('the folder of a root that must be there', () => {
    it('fails when it is not there, again for every later look, without listing it a second time, and never makes it', () => {
      const h = harness();
      const root = join(h.dir, 'drive');
      const i = new RootIndex(root, {}, 'win32', { mustExist: true });
      const first = (() => {
        try {
          i.scan();
        } catch (e) {
          return e;
        }
        throw new Error('expected a throw');
      })();
      expect((first as CliError).message).toBe(`the folder ${root} does not exist`);
      mkdirSync(root); // it is there a moment later: this run has decided
      expect(() => i.scan()).toThrow(first as Error);
      expect(() => i.mayHold(undefined)).toThrow(first as Error);
    });
  });

  describe('the file that holds the wanted name', () => {
    it('is the same content when the size and the hash are the same, and nothing else is', async () => {
      const h = harness();
      files(h.dir, { 'a.pdf': 'AAAA', 'b.pdf': 'BBBB', 'c.pdf': 'CCCCC' });
      const i = index(h.dir);
      expect(await i.sameContent(join(h.dir, 'a.pdf'), 4, sha('AAAA'))).toBe(true);
      expect(await i.sameContent(join(h.dir, 'a.pdf'), 4, sha('XXXX'))).toBe(false); // the size is right, the content not
      expect(await i.sameContent(join(h.dir, 'a.pdf'), 5, sha('AAAA'))).toBe(false); // the content is the same text, but the size says it is another
      expect(await i.sameContent(join(h.dir, 'c.pdf'), 4, sha('AAAA'))).toBe(false);
      expect(await i.sameContent(join(h.dir, 'missing.pdf'), 4, sha('AAAA'))).toBe(false);
    });

    it('is looked at as it is now, not as it was when the root was listed, and a folder is not a copy', async () => {
      const h = harness();
      files(h.dir, { 'x.txt': 'x' });
      const i = index(h.dir);
      i.scan();
      files(h.dir, { 'late.pdf': 'LATE' }); // appears after the listing
      expect(await i.find(4, sha('LATE'))).toBeUndefined(); // the listing is not looked at again
      expect(await i.sameContent(join(h.dir, 'late.pdf'), 4, sha('LATE'))).toBe(true);
      mkdirSync(join(h.dir, 'dir.pdf'));
      expect(await i.sameContent(join(h.dir, 'dir.pdf'), 4, sha('LATE'))).toBe(false);
    });

    it('uses the hash that is cached for the path, size and time, and keeps the one it works out', async () => {
      const h = harness();
      files(h.dir, { 'a.pdf': 'AAAA' });
      const path = join(h.dir, 'a.pdf');
      const cache: HashCache = {};
      const i = index(h.dir, cache);
      expect(await i.sameContent(path, 4, sha('AAAA'))).toBe(true);
      expect(cache[path]).toEqual({
        size: 4,
        mtimeMs: statSync(path).mtimeMs,
        sha256: sha('AAAA'),
      });
      const claimed = 'f'.repeat(64); // believed while the file looks the same
      cache[path] = { ...cache[path]!, sha256: claimed };
      expect(await i.sameContent(path, 4, claimed)).toBe(true);
    });
  });

  it('lists the root once: a file that appears later is not seen', async () => {
    const h = harness();
    files(h.dir, { 'a.txt': 'AAAA' });
    const i = index(h.dir);
    expect(await i.find(4, sha('AAAA'))).toBeDefined();
    files(h.dir, { 'b.txt': 'BBBB' });
    expect(await i.find(4, sha('BBBB'))).toBeUndefined();
  });

  it('hashes a file the way sha256 of its bytes does', async () => {
    const h = harness();
    files(h.dir, { 'a.bin': 'AAAA' });
    expect(await sha256OfFile(join(h.dir, 'a.bin'))).toBe(sha('AAAA'));
    expect(sha('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('the sync state', () => {
  const NOW = new Date('2026-12-20T12:00:00Z');
  const EMPTY = { version: 1, files: {}, hashes: {} };
  const read = (path: string, extra: Partial<LoadOptions> = {}) => {
    const warnings: string[] = [];
    const state = loadState(path, {
      platform: 'win32',
      now: () => NOW,
      setAside: true,
      warn: (m) => warnings.push(m),
      ...extra,
    });
    return { state, warnings };
  };
  const thrownBy = (fn: () => unknown): CliError => {
    try {
      fn();
    } catch (e) {
      return e as CliError;
    }
    throw new Error('expected a throw');
  };

  it('is named after the profile, next to the config', () => {
    expect(statePath('/c', 'home')).toBe(join('/c', 'sync-state.home.json'));
  });

  it('starts empty, without a word, when there is none (only that means empty)', () => {
    const h = harness();
    const { state, warnings } = read(statePath(h.dir, 'home'));
    expect(state).toEqual(EMPTY);
    expect(warnings).toEqual([]);
  });

  it.each([
    '',
    '{ not json',
    '[]',
    'null',
    '"text"',
    '{"version":"x"}',
    '{"version":0}',
    '{"version":1.5}',
    '{"files":{"1":{"documentId":"x"}}}',
    '{"files":[]}',
  ])(
    'sets a damaged state aside under a name with the time, says so, and starts empty (%j)',
    (text) => {
      const h = harness();
      const path = statePath(h.dir, 'home');
      writeFileSync(path, text);
      const { state, warnings } = read(path);
      expect(state).toEqual(EMPTY);
      const aside = path + '.damaged-20261220T120000';
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(aside, 'utf8')).toBe(text); // kept as it was, for whoever wants to look
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('warning: the sync state');
      expect(warnings[0]).toContain(path);
      expect(warnings[0]).toContain(aside);
    },
  );

  it('does not overwrite an earlier damaged state that was set aside in the same second', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    for (const text of ['first', 'second', 'third']) {
      writeFileSync(path, text);
      read(path);
    }
    expect(readFileSync(path + '.damaged-20261220T120000', 'utf8')).toBe('first');
    expect(readFileSync(path + '.damaged-20261220T120000-2', 'utf8')).toBe('second');
    expect(readFileSync(path + '.damaged-20261220T120000-3', 'utf8')).toBe('third');
  });

  it('leaves a damaged state where it is in a dry run, which writes nothing, and says what a real run does', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    writeFileSync(path, '{ damaged');
    const { state, warnings } = read(path, { setAside: false });
    expect(state).toEqual(EMPTY);
    expect(readFileSync(path, 'utf8')).toBe('{ damaged');
    expect(readdirSync(h.dir)).toEqual(['sync-state.home.json']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('damaged');
    expect(warnings[0]).toContain('real run');
  });

  it('stops when the damaged state cannot be set aside (exit 4), and leaves it alone', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    writeFileSync(path, '{ damaged');
    const e = thrownBy(() =>
      read(path, {
        rename: () => {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        },
      }),
    );
    expect(e).toBeInstanceOf(CliError);
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.message).toBe(`cannot write ${path}: EBUSY`);
    expect(readFileSync(path, 'utf8')).toBe('{ damaged');
  });

  it.each([['a folder where the file should be', 'EISDIR']])(
    'stops, with exit 4 and the reason, when the state cannot be read for any other reason (%s)',
    (_what, code) => {
      const h = harness();
      const path = statePath(h.dir, 'home');
      mkdirSync(path);
      const e = thrownBy(() => read(path));
      expect(e).toBeInstanceOf(CliError);
      expect(e.exitCode).toBe(EXIT.USAGE);
      expect(e.message).toBe(`cannot read ${path}: ${code}`);
      expect(e.hint).toBeTruthy();
      expect(statSync(path).isDirectory()).toBe(true); // not set aside, not replaced
    },
  );

  it('refuses a state from a newer version as loadConfig does a config: exit 10, "update facilioo", and does not touch it', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    // whatever else is in it: a shape this version cannot read is still "newer", not "damaged"
    const text = JSON.stringify({ version: 2, files: ['now', 'a', 'list'], extra: 1 });
    writeFileSync(path, text);
    const e = thrownBy(() => read(path));
    expect(e).toBeInstanceOf(CliError);
    expect(e.message).toBe(
      `the sync state was written by a newer facilioo version (${path} has version 2; this one reads version 1)`,
    );
    expect(e.hint).toBe('update facilioo');
    expect(e.exitCode).toBe(EXIT.BUG);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(readdirSync(h.dir)).toEqual(['sync-state.home.json']);
  });

  it('keeps the fields it does not know, at every level, through a load and a save', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    const original = {
      version: 1,
      future: { a: [1, 2] },
      files: {
        '900': {
          documentId: 10,
          path: '/a.pdf',
          sha256: sha('AAAA'),
          syncedAt: '2026-12-20T12:00:00.000Z',
          note: 'kept',
        },
      },
      hashes: { '/a.pdf': { size: 4, mtimeMs: 1.5, sha256: sha('AAAA'), seenBy: 'later' } },
    };
    writeFileSync(path, JSON.stringify(original));
    const { state, warnings } = read(path);
    expect(warnings).toEqual([]);
    saveState(path, state);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(original);
  });

  it('reads a state that starts with a byte order mark', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    writeFileSync(path, '\ufeff' + JSON.stringify({ version: 1, files: {}, hashes: {} }));
    const { state, warnings } = read(path);
    expect(state).toEqual(EMPTY);
    expect(warnings).toEqual([]);
  });

  it('writes what it was given, as readable JSON, and reads it back', () => {
    const h = harness();
    const path = statePath(h.dir, 'home');
    const state = SyncStateZ.parse({
      files: {
        '900': {
          documentId: 10,
          path: join(h.dir, 'a.pdf'),
          sha256: sha('AAAA'),
          syncedAt: '2026-12-20T12:00:00.000Z',
        },
      },
      hashes: { [join(h.dir, 'a.pdf')]: { size: 4, mtimeMs: 1.5, sha256: sha('AAAA') } },
    });
    saveState(path, state);
    expect(readFileSync(path, 'utf8').endsWith('}\n')).toBe(true);
    expect(read(path).state).toEqual(state);
  });

  it('makes the folder of the state file when it is not there yet', () => {
    const h = harness();
    const path = join(h.dir, 'config', 'sync-state.home.json');
    saveState(path, SyncStateZ.parse({}));
    expect(statSync(path).isFile()).toBe(true);
  });

  it('refuses to save where it cannot, as a local file error (exit 4)', () => {
    const h = harness();
    mkdirSync(statePath(h.dir, 'home')); // a folder where the file should be
    const e = thrownBy(() => saveState(statePath(h.dir, 'home'), SyncStateZ.parse({})));
    expect(e).toBeInstanceOf(CliError);
    expect(e.exitCode).toBe(EXIT.USAGE);
  });
});
