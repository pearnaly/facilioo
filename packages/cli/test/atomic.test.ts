import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isAtomicTemp, writeFileAtomic, type AtomicIo } from '../src/atomic.js';
import { harness } from './harness.js';

// Fifty atomic writes (a flush and a rename each) take a few seconds on Windows when a virus scanner is busy; 5 seconds is too close.
vi.setConfig({ testTimeout: 20_000 });

const errno = (code: string, syscall = 'rename') =>
  Object.assign(new Error(`${code}: ${syscall}`), { code, syscall });

/**
 * The real rename, for the fakes below that count calls exactly. On Windows the real one fails for a moment now and
 * then too (a virus scanner or the indexer has the file open), and writeFileAtomic is meant to retry that. A fake that
 * promises "this many calls, these delays" must not see such a failure on top of the ones it injects, so it waits and
 * tries again here. Tests that want writeFileAtomic to deal with a real failure use `renameSync` directly.
 */
function settledRename(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (
        process.platform !== 'win32' ||
        attempt >= 20 ||
        (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      )
        throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** A rename that fails with `code` for the first `times` calls (all of them when omitted), then really renames. */
function flakyRename(code: string, times = Infinity) {
  const calls: string[] = [];
  const rename = (from: string, to: string) => {
    calls.push(from);
    if (calls.length <= times) throw errno(code);
    settledRename(from, to);
  };
  return { rename, calls };
}

function sleeps() {
  const delays: number[] = [];
  return { sleep: (ms: number) => void delays.push(ms), delays };
}

/**
 * Wraps `inner` (the real rename by default) to record the temporary files that writeFileAtomic renamed.
 *
 * `renamed` takes a name when its rename went through, not when it was tried. On Windows writeFileAtomic retries a rename
 * that failed with EPERM, EBUSY or EACCES, and a virus scanner or the indexer makes the real one fail now and then (about
 * once in 40 runs of 50 writes on a developer machine). The retry is the same temporary file again: a spy that counts the
 * calls counts it twice, and a test that expects 50 names sees 51. `attempted` is every call, retries included.
 */
function renameRecorder(inner: (from: string, to: string) => void = renameSync) {
  const renamed: string[] = [];
  const attempted: string[] = [];
  const rename = (from: string, to: string) => {
    attempted.push(from);
    inner(from, to);
    renamed.push(from);
  };
  return { rename, renamed, attempted };
}

/** A rename that fails with `code` on every `every`-th call (so the retry of a failed call goes through), else really renames. */
function transientRename(code: string, every: number) {
  let calls = 0;
  let failures = 0;
  const rename = (from: string, to: string) => {
    calls += 1;
    if (calls % every === 0) {
      failures += 1;
      throw errno(code);
    }
    settledRename(from, to);
  };
  return { rename, failures: () => failures };
}

describe('writeFileAtomic', () => {
  it('writes text, replaces an existing file, and leaves nothing else behind', () => {
    const h = harness();
    const path = join(h.dir, 'a.json');
    writeFileAtomic(path, 'one\n');
    expect(readFileSync(path, 'utf8')).toBe('one\n');
    writeFileAtomic(path, 'two ü€\n');
    expect(readFileSync(path, 'utf8')).toBe('two ü€\n');
    expect(readdirSync(h.dir)).toEqual(['a.json']);
  });

  it('writes bytes exactly as given', () => {
    const h = harness();
    const path = join(h.dir, 'b.bin');
    const bytes = Uint8Array.from([0, 255, 0x80, 0xc3, 0x28, 10, 13, 0xef, 0xbb, 0xbf]);
    writeFileAtomic(path, bytes);
    expect([...readFileSync(path)]).toEqual([...bytes]);
    writeFileAtomic(path, new Uint8Array(0));
    expect(readFileSync(path).length).toBe(0);
  });

  it('creates the parent directories', () => {
    const h = harness();
    const path = join(h.dir, 'x', 'y', 'z.txt');
    writeFileAtomic(path, 'deep');
    expect(readFileSync(path, 'utf8')).toBe('deep');
  });

  it.skipIf(process.platform === 'win32')(
    'creates the file 0600 by default, with the mode asked for, and parents 0700',
    () => {
      const h = harness();
      const path = join(h.dir, 'new', 'c.json');
      writeFileAtomic(path, 'x');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(h.dir, 'new')).mode & 0o777).toBe(0o700);
      const doc = join(h.dir, 'doc.pdf');
      writeFileAtomic(doc, 'x', { mode: 0o644 });
      expect(statSync(doc).mode & 0o777).toBe(0o644);
    },
  );

  it('writes to <path>.<random>.tmp first, a different name every time', () => {
    const h = harness();
    const path = join(h.dir, 'd.json');
    const { rename, renamed: seen } = renameRecorder();
    writeFileAtomic(path, '1', {}, { rename });
    writeFileAtomic(path, '2', {}, { rename });
    expect(seen).toHaveLength(2);
    for (const tmp of seen)
      expect(tmp.startsWith(`${path}.`) && /\.[0-9a-f]{12}\.tmp$/.test(tmp)).toBe(true);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('never touches a temporary file that already exists (it is opened exclusively)', () => {
    const h = harness();
    const path = join(h.dir, 'e.json');
    writeFileSync(path, 'original');
    const foreign = `${path}.0123456789ab.tmp`;
    writeFileSync(foreign, 'not ours');
    const e = (() => {
      try {
        writeFileAtomic(path, 'new', {}, { token: () => '0123456789ab' });
      } catch (err) {
        return err as NodeJS.ErrnoException;
      }
      throw new Error('expected a throw');
    })();
    expect(e.code).toBe('EEXIST');
    expect(readFileSync(foreign, 'utf8')).toBe('not ours');
    expect(readFileSync(path, 'utf8')).toBe('original');
    // A directory in the way is not ours either.
    mkdirSync(`${path}.ba9876543210.tmp`);
    expect(() => writeFileAtomic(path, 'new', {}, { token: () => 'ba9876543210' })).toThrow(
      /EEXIST|EISDIR/,
    );
    expect(existsSync(`${path}.ba9876543210.tmp`)).toBe(true);
  });

  describe('when the rename fails', () => {
    it('removes the temporary file, keeps the old file and rethrows the rename error', () => {
      const h = harness();
      const path = join(h.dir, 'f.json');
      writeFileSync(path, 'original');
      const { rename, calls } = flakyRename('EXDEV');
      const e = (() => {
        try {
          writeFileAtomic(path, 'new', {}, { platform: 'linux', rename });
        } catch (err) {
          return err as NodeJS.ErrnoException;
        }
        throw new Error('expected a throw');
      })();
      expect(e.code).toBe('EXDEV');
      expect(e.syscall).toBe('rename');
      expect(calls).toHaveLength(1);
      expect(readdirSync(h.dir)).toEqual(['f.json']);
      expect(readFileSync(path, 'utf8')).toBe('original');
    });

    it('with a directory where the file should go (a real failure), cleans up too', () => {
      const h = harness();
      mkdirSync(join(h.dir, 'g.json'));
      const e = (() => {
        try {
          writeFileAtomic(join(h.dir, 'g.json'), 'new', {}, { platform: 'linux' });
        } catch (err) {
          return err as NodeJS.ErrnoException;
        }
        throw new Error('expected a throw');
      })();
      expect(e.syscall).toBe('rename');
      expect(readdirSync(h.dir)).toEqual(['g.json']);
    });

    it('on Windows, retries a transient EPERM, EBUSY or EACCES with a growing pause, then succeeds', () => {
      for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
        const h = harness();
        const path = join(h.dir, 'h.json');
        const { rename, calls } = flakyRename(code, 2);
        const s = sleeps();
        writeFileAtomic(path, 'new', {}, { platform: 'win32', rename, sleep: s.sleep });
        expect(calls).toHaveLength(3);
        expect(s.delays).toEqual([10, 20]);
        expect(readFileSync(path, 'utf8')).toBe('new');
        expect(readdirSync(h.dir)).toEqual(['h.json']);
      }
    });

    it('on Windows, gives up after five retries, removes the temporary file and rethrows the error', () => {
      const h = harness();
      const path = join(h.dir, 'i.json');
      writeFileSync(path, 'original');
      const { rename, calls } = flakyRename('EBUSY');
      const s = sleeps();
      const e = (() => {
        try {
          writeFileAtomic(path, 'new', {}, { platform: 'win32', rename, sleep: s.sleep });
        } catch (err) {
          return err as NodeJS.ErrnoException;
        }
        throw new Error('expected a throw');
      })();
      expect(e.code).toBe('EBUSY');
      expect(calls).toHaveLength(6);
      expect(s.delays).toEqual([10, 20, 40, 80, 160]);
      expect(readdirSync(h.dir)).toEqual(['i.json']);
      expect(readFileSync(path, 'utf8')).toBe('original');
    });

    it('does not retry elsewhere, or for another error, and really pauses with the default sleep', () => {
      const h = harness();
      const path = join(h.dir, 'j.json');
      const linux = flakyRename('EPERM');
      const s1 = sleeps();
      expect(() =>
        writeFileAtomic(
          path,
          'x',
          {},
          { platform: 'linux', rename: linux.rename, sleep: s1.sleep },
        ),
      ).toThrow(/EPERM/);
      expect(linux.calls).toHaveLength(1);
      expect(s1.delays).toEqual([]);

      const other = flakyRename('ENOENT');
      const s2 = sleeps();
      expect(() =>
        writeFileAtomic(
          path,
          'x',
          {},
          { platform: 'win32', rename: other.rename, sleep: s2.sleep },
        ),
      ).toThrow(/ENOENT/);
      expect(other.calls).toHaveLength(1);
      expect(s2.delays).toEqual([]);

      const io: AtomicIo = { platform: 'win32', rename: flakyRename('EPERM', 1).rename }; // no sleep injected
      const before = Date.now();
      writeFileAtomic(path, 'late', {}, io);
      expect(Date.now() - before).toBeGreaterThanOrEqual(8);
      expect(readFileSync(path, 'utf8')).toBe('late');
    });
  });
});

describe('isAtomicTemp', () => {
  const targets = [
    'report.pdf',
    'my.file.v2.json',
    'Rechnung März (1).pdf',
    'no-extension',
    '.hidden',
  ];
  const writeMany = (dir: string, count: number, io: AtomicIo) => {
    for (let i = 0; i < count; i += 1)
      writeFileAtomic(join(dir, targets[i % targets.length]!), 'x', {}, io);
  };
  const expectTemps = (names: string[]) => {
    for (const full of names) {
      expect(isAtomicTemp(basename(full)), full).toBe(true);
      expect(isAtomicTemp(full), full).toBe(true);
      // The shape, written out here independently of the implementation.
      expect(basename(full)).toMatch(/^.+\.[0-9a-f]{12}\.tmp$/);
    }
  };

  it('matches every name writeFileAtomic creates, as a name and as a path', () => {
    const h = harness();
    const { rename, renamed } = renameRecorder();
    writeMany(h.dir, 50, { rename });
    expect(renamed).toHaveLength(50);
    expect(new Set(renamed).size).toBe(50);
    expectTemps(renamed);
  });

  it('still sees each temporary file once when Windows fails some renames and writeFileAtomic retries them', () => {
    const h = harness();
    const flaky = transientRename('EPERM', 7);
    const s = sleeps();
    const { rename, renamed, attempted } = renameRecorder(flaky.rename);
    writeMany(h.dir, 50, { platform: 'win32', rename, sleep: s.sleep });
    expect(flaky.failures()).toBeGreaterThan(0); // the retry path really ran
    expect(s.delays).toHaveLength(flaky.failures());
    expect(attempted).toHaveLength(50 + flaky.failures());
    expect(renamed).toHaveLength(50);
    // A retry renames the same temporary file again; it does not make a new one.
    expect(new Set(attempted).size).toBe(50);
    expect(new Set(renamed).size).toBe(50);
    expectTemps(attempted);
    expect(readdirSync(h.dir).filter((n) => isAtomicTemp(n))).toEqual([]);
  });

  it.each([
    'report.tmp',
    'a.pdf',
    'a.json',
    'a.tmp',
    '.tmp',
    '',
    'abcdef012345.tmp', // no name in front of the token
    '.abcdef012345.tmp',
    'a.abcdef01234.tmp', // 11 hex digits
    'a.abcdef0123456.tmp', // 13
    'a.ABCDEF012345.tmp', // upper case: the generator writes lower case
    'a.abcdef01234g.tmp',
    'a.abcdef012345.TMP',
    'a.abcdef012345.tmp.bak',
    'a.abcdef012345.tmp\n',
    'a.abcdef012345tmp',
    'a-abcdef012345.tmp',
  ])('does not match %j', (name) => {
    expect(isAtomicTemp(name)).toBe(false);
  });

  it.each([
    'x.abcdef012345.tmp',
    'report.pdf.0123456789ab.tmp',
    'a.b.c.fedcba987654.tmp',
    'C:\\dir\\a.json.00ff00ff00ff.tmp',
  ])('matches %j', (name) => {
    expect(isAtomicTemp(name)).toBe(true);
  });

  it('refuses a token from the test seam that the matcher would not recognise', () => {
    const h = harness();
    for (const token of ['fixed', 'ABCDEF012345', '0123456789abc', '']) {
      expect(
        () => writeFileAtomic(join(h.dir, 'a.json'), 'x', {}, { token: () => token }),
        token,
      ).toThrow(/temporary name/);
    }
    expect(readdirSync(h.dir)).toEqual([]);
  });
});

describe('writeFileAtomic: retries', () => {
  const rejects = (fn: () => void): NodeJS.ErrnoException => {
    try {
      fn();
    } catch (err) {
      return err as NodeJS.ErrnoException;
    }
    throw new Error('expected a throw');
  };

  it('on Windows, retries removing the temporary file with the same delays, and still throws the rename error', () => {
    const h = harness();
    const path = join(h.dir, 'k.json');
    const { rename } = flakyRename('EBUSY');
    const removed: string[] = [];
    const remove = (p: string) => {
      removed.push(p);
      if (removed.length <= 3) throw errno('EPERM', 'unlink');
      rmSync(p, { force: true });
    };
    const s = sleeps();
    const e = rejects(() =>
      writeFileAtomic(path, 'new', {}, { platform: 'win32', rename, remove, sleep: s.sleep }),
    );
    expect(e.code).toBe('EBUSY');
    expect(e.syscall).toBe('rename');
    expect(removed).toHaveLength(4);
    expect(s.delays).toEqual([10, 20, 40, 80, 160, 10, 20, 40]);
    expect(readdirSync(h.dir)).toEqual([]);
  });

  it('gives up removing it after the schedule, without hiding the rename error', () => {
    const h = harness();
    const path = join(h.dir, 'l.json');
    const { rename } = flakyRename('EACCES');
    let attempts = 0;
    const remove = () => {
      attempts += 1;
      throw errno('EBUSY', 'unlink');
    };
    const s = sleeps();
    const e = rejects(() =>
      writeFileAtomic(path, 'new', {}, { platform: 'win32', rename, remove, sleep: s.sleep }),
    );
    expect(e.code).toBe('EACCES');
    expect(attempts).toBe(6);
    expect(s.delays).toEqual([10, 20, 40, 80, 160, 10, 20, 40, 80, 160]);
  });

  it('does not retry the removal elsewhere, or for another error', () => {
    const h = harness();
    const path = join(h.dir, 'm.json');
    for (const [platform, code] of [
      ['linux', 'EBUSY'],
      ['win32', 'EISDIR'],
    ] as const) {
      const { rename } = flakyRename('EXDEV');
      let attempts = 0;
      const s = sleeps();
      const e = rejects(() =>
        writeFileAtomic(
          path,
          'new',
          {},
          {
            platform,
            rename,
            sleep: s.sleep,
            remove: () => {
              attempts += 1;
              throw errno(code, 'unlink');
            },
          },
        ),
      );
      expect(e.code).toBe('EXDEV');
      expect(attempts, `${platform} ${code}`).toBe(1);
      expect(s.delays).toEqual([]);
    }
  });

  it('takes the delays of the rename from retryDelaysMs, so a caller can wait longer or not at all', () => {
    const h = harness();
    const path = join(h.dir, 'n.json');
    const long = flakyRename('EPERM');
    const s1 = sleeps();
    expect(
      rejects(() =>
        writeFileAtomic(
          path,
          'x',
          { retryDelaysMs: [1, 2, 3, 4, 5, 6, 7] },
          { platform: 'win32', rename: long.rename, sleep: s1.sleep },
        ),
      ).code,
    ).toBe('EPERM');
    expect(long.calls).toHaveLength(8);
    expect(s1.delays).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const none = flakyRename('EPERM');
    const s2 = sleeps();
    expect(
      rejects(() =>
        writeFileAtomic(
          path,
          'x',
          { retryDelaysMs: [] },
          { platform: 'win32', rename: none.rename, sleep: s2.sleep },
        ),
      ).code,
    ).toBe('EPERM');
    expect(none.calls).toHaveLength(1);
    expect(s2.delays).toEqual([]);

    // The cleanup uses the same schedule.
    const cleanup = sleeps();
    let removals = 0;
    rejects(() =>
      writeFileAtomic(
        path,
        'x',
        { retryDelaysMs: [3, 6] },
        {
          platform: 'win32',
          rename: flakyRename('EPERM').rename,
          sleep: cleanup.sleep,
          remove: () => {
            removals += 1;
            throw errno('EBUSY', 'unlink');
          },
        },
      ),
    );
    expect(removals).toBe(3);
    expect(cleanup.delays).toEqual([3, 6, 3, 6]);
  });

  it('never sleeps for a delay that is not a plain number of milliseconds (NaN would wait forever)', () => {
    const h = harness();
    const s = sleeps();
    const { rename } = flakyRename('EPERM');
    expect(() =>
      writeFileAtomic(
        join(h.dir, 'o.json'),
        'x',
        { retryDelaysMs: [Number.NaN, -5, Infinity, 7] },
        { platform: 'win32', rename, sleep: s.sleep },
      ),
    ).toThrow(/EPERM/);
    expect(s.delays).toEqual([0, 0, 0, 7]);
  });
});
