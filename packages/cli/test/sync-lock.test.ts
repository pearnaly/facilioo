import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliError, EXIT } from '../src/errors.js';
import { acquireLock, HEARTBEAT_MS, lockPathOf, STALE_AFTER_MS } from '../src/sync/lock.js';
import { harness } from './harness.js';

// A cold run on Windows takes one to three seconds for a sync test (a process, a keychain, a few hundred file system calls);
// the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

const NOW = new Date('2026-12-20T12:00:00Z');
const options = (over: Partial<Parameters<typeof acquireLock>[1]> = {}) => ({
  profile: 'home',
  platform: 'win32' as const,
  now: () => NOW,
  ...over,
});
/** The process id of a process that has run and ended: nothing has it any more. */
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', '0']);
  if (child.pid === undefined) throw new Error('could not start a process');
  return child.pid;
};
const thrownBy = (fn: () => unknown): CliError => {
  try {
    fn();
  } catch (e) {
    return e as CliError;
  }
  throw new Error('expected a throw');
};

describe('the lock of a sync', () => {
  const lockAt = () => {
    const h = harness();
    return { h, path: lockPathOf(join(h.dir, 'sync-state.home.json')) };
  };

  it('is a file next to the state with the process and the time it started, and is gone after the release', () => {
    const { path } = lockAt();
    expect(path.endsWith('sync-state.home.json.lock')).toBe(true);
    const release = acquireLock(path, options());
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      pid: process.pid,
      started: '2026-12-20T12:00:00.000Z',
    });
    release();
    expect(existsSync(path)).toBe(false);
    release(); // twice is the same as once
  });

  it('refuses a second sync of the profile while the first runs (exit 4), and says which profile and what to do', () => {
    const { path } = lockAt();
    const release = acquireLock(path, options());
    const e = thrownBy(() => acquireLock(path, options({ profile: 'work' })));
    expect(e).toBeInstanceOf(CliError);
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.message).toBe(
      `another sync for profile work is running (process ${process.pid}, started 2026-12-20T12:00:00.000Z)`,
    );
    expect(e.hint).toContain(path); // delete it if no sync is running
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid); // the first one's lock is as it was
    release();
    expect(existsSync(path)).toBe(false);
  });

  it('can be taken again once it has been released', () => {
    const { path } = lockAt();
    acquireLock(path, options())();
    const again = acquireLock(path, options());
    expect(existsSync(path)).toBe(true);
    again();
  });

  it('takes over a lock whose process no longer exists, and replaces it with its own', () => {
    const { path } = lockAt();
    writeFileSync(path, JSON.stringify({ pid: deadPid(), started: '2026-12-19T08:00:00.000Z' }));
    const release = acquireLock(path, options());
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid);
    release();
    expect(existsSync(path)).toBe(false);
  });

  it('does not take a lock of a process that exists, whoever it is (a pid that this process may not signal still exists)', () => {
    const { path } = lockAt();
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-19T08:00:00.000Z' }));
    // the parent process (the test runner's) exists, so the lock is its
    expect(thrownBy(() => acquireLock(path, options())).exitCode).toBe(EXIT.USAGE);
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.ppid);
  });

  it.each([0, -1, 1.5, '12', null, Number.MAX_SAFE_INTEGER + 2])(
    'never signals a process group or a made-up id: pid %j is no process id, so the lock is not read as stale',
    (pid) => {
      const { path } = lockAt();
      writeFileSync(path, JSON.stringify({ pid, started: '2026-12-19T08:00:00.000Z' }));
      const e = thrownBy(() => acquireLock(path, options()));
      expect(e.exitCode).toBe(EXIT.USAGE);
      expect(e.message).toContain('another sync for profile home is running');
    },
  );

  it('holds a lock it cannot read when that is recent (it may be being written), and takes it over when it is old', () => {
    const { path } = lockAt();
    for (const text of ['', '{ half', 'null', '[]']) {
      writeFileSync(path, text);
      utimesSync(path, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
      const e = thrownBy(() => acquireLock(path, options()));
      expect(e.exitCode, text).toBe(EXIT.USAGE);
      expect(e.message, text).toBe(
        `another sync for profile home is running (its lock file ${path} cannot be read)`,
      );
      utimesSync(path, new Date(NOW.getTime() - 120_000), new Date(NOW.getTime() - 120_000));
      acquireLock(path, options())();
      expect(existsSync(path), text).toBe(false);
    }
  });

  it('does not remove a lock that is not its own any more when it releases', () => {
    const { path } = lockAt();
    const release = acquireLock(path, options());
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-20T12:00:01.000Z' })); // somebody else holds it now
    release();
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.ppid);
  });

  it('is a local file error (exit 4) when it cannot be made at all', () => {
    const { h } = lockAt();
    const e = thrownBy(() => acquireLock(join(h.dir, 'nowhere', 'x.lock'), options()));
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.message).toMatch(/^cannot write .*x\.lock: ENOENT$/);
  });

  // Windows has no such mode: the file there takes the permissions of its folder.
  it.skipIf(process.platform === 'win32')(
    'makes a lock file that only its owner can read and write',
    () => {
      const { path } = lockAt();
      const release = acquireLock(path, options());
      expect(statSync(path).mode & 0o777).toBe(0o600);
      release();
    },
  );

  it('makes a file and no folder: a lock in a folder that is not there is an error, not a reason to make the folder', () => {
    const { h, path } = lockAt();
    const release = acquireLock(path, options());
    expect(statSync(path).isFile()).toBe(true);
    release();
    expect(existsSync(join(h.dir, 'nowhere'))).toBe(false);
    expect(() => acquireLock(join(h.dir, 'nowhere', 'x.lock'), options())).toThrow(
      /^cannot write /,
    );
    expect(existsSync(join(h.dir, 'nowhere'))).toBe(false);
  });
});

describe('a lock that is looked after while it is held', () => {
  const lockAt = () => {
    const h = harness();
    return lockPathOf(join(h.dir, 'sync-state.home.json'));
  };
  const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
  const touchedAt = (path: string) => statSync(path).mtimeMs;
  const setTime = (path: string, time: Date) => utimesSync(path, time, time);

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is touched every 30 seconds, by the clock that the lock was given: the heartbeat of a run that is alive', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const path = lockAt();
    const release = acquireLock(path, options());
    expect(HEARTBEAT_MS).toBe(30_000);
    setTime(path, minutesAgo(5));
    vi.advanceTimersByTime(HEARTBEAT_MS - 1);
    expect(touchedAt(path)).toBe(minutesAgo(5).getTime()); // not yet
    vi.advanceTimersByTime(1);
    expect(touchedAt(path)).toBe(NOW.getTime());
    setTime(path, minutesAgo(5));
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(touchedAt(path)).toBe(NOW.getTime()); // and again
    release();
  });

  it('can be given another beat', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const path = lockAt();
    const release = acquireLock(path, options({ heartbeatMs: 1_000 }));
    setTime(path, minutesAgo(5));
    vi.advanceTimersByTime(1_000);
    expect(touchedAt(path)).toBe(NOW.getTime());
    release();
  });

  it('is not touched any more after it has been released, also when a file of the same content is there again', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const path = lockAt();
    const release = acquireLock(path, options());
    const own = readFileSync(path, 'utf8');
    release();
    writeFileSync(path, own); // as if it were the lock of this run: only a beat that is still going would touch it
    setTime(path, minutesAgo(5));
    vi.advanceTimersByTime(10 * HEARTBEAT_MS);
    expect(touchedAt(path)).toBe(minutesAgo(5).getTime());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not keep alive a lock that is somebody else's now", () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const path = lockAt();
    const release = acquireLock(path, options());
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-20T12:00:01.000Z' }));
    setTime(path, minutesAgo(5));
    vi.advanceTimersByTime(3 * HEARTBEAT_MS);
    expect(touchedAt(path)).toBe(minutesAgo(5).getTime());
    release();
  });

  it('does not fail when the lock is gone: the next beat tries again', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const path = lockAt();
    const release = acquireLock(path, options());
    rmSync(path);
    expect(() => vi.advanceTimersByTime(2 * HEARTBEAT_MS)).not.toThrow();
    release();
  });

  it("does not keep the process alive: its timer is unref'd", () => {
    const path = lockAt();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const release = acquireLock(path, options());
    const timer = setIntervalSpy.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    setIntervalSpy.mockRestore();
    release();
  });

  it('is taken over when it has not been touched for more than ten minutes, although its process exists (the id was given to another process)', () => {
    const path = lockAt();
    expect(STALE_AFTER_MS).toBe(10 * 60_000);
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-19T08:00:00.000Z' })); // a process that is there: the parent of the test
    setTime(path, minutesAgo(11));
    const release = acquireLock(path, options());
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid);
    release();
  });

  it('is held when it was touched ten minutes ago or less, if its process exists', () => {
    const path = lockAt();
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-19T08:00:00.000Z' }));
    for (const minutes of [0, 1, 9, 10]) {
      setTime(path, minutesAgo(minutes));
      expect(thrownBy(() => acquireLock(path, options())).exitCode, `${minutes} minutes`).toBe(
        EXIT.USAGE,
      );
    }
    setTime(path, new Date(NOW.getTime() - STALE_AFTER_MS - 1));
    acquireLock(path, options())(); // one millisecond more
    expect(existsSync(path)).toBe(false);
  });

  it('is held for a lock that is touched in the future of the clock it is judged by (a clock that was set back)', () => {
    const path = lockAt();
    writeFileSync(path, JSON.stringify({ pid: process.ppid, started: '2026-12-19T08:00:00.000Z' }));
    setTime(path, new Date(NOW.getTime() + 3_600_000));
    expect(thrownBy(() => acquireLock(path, options())).exitCode).toBe(EXIT.USAGE);
  });
});
