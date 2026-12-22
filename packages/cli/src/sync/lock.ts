import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { CliError, codeOf, EXIT } from '../errors.js';
import { localFileError } from '../local-files.js';

export interface LockOptions {
  profile: string;
  platform: NodeJS.Platform;
  now: () => Date;
  /** How often the lock's modification time is refreshed while it is held. Default {@link HEARTBEAT_MS}; tests pass another. */
  heartbeatMs?: number;
}

/** While a run holds the lock, it touches the file this often: a lock that nobody touches any more is the leftover of a run that is gone. */
export const HEARTBEAT_MS = 30_000;
/**
 * A lock that has not been touched for this long is stale although its process id exists: that id has been given to another
 * process since the run that held the lock was killed. Far more than {@link HEARTBEAT_MS}, so that a busy machine, or one that
 * was asleep for a few minutes, does not lose its lock.
 */
export const STALE_AFTER_MS = 10 * 60_000;
/** A lock file that cannot be read may be one that is just being written; it is only taken over when it is older than this. */
const UNREADABLE_STALE_MS = 60_000;
/** How often a stale lock is taken over before giving up: another process may take it first, which makes it theirs. */
const TAKEOVER_ATTEMPTS = 3;

export function lockPathOf(statePath: string): string {
  return `${statePath}.lock`;
}

type Holder = { kind: 'stale' } | { kind: 'held'; detail: string };

const isProcessId = (pid: unknown): pid is number =>
  typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;

/** Whether a process with this id exists. A process this one may not signal (EPERM) exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 sends nothing, it only looks
    return true;
  } catch (e) {
    return codeOf(e) !== 'ESRCH';
  }
}

function judge(lockPath: string, now: () => Date): Holder | 'gone' {
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return 'gone';
    return { kind: 'held', detail: `its lock file ${lockPath} cannot be read` };
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    record = undefined;
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    // Nothing that says whose it is: an empty file may be one that another process has made and not written yet.
    let age: number;
    try {
      age = now().getTime() - statSync(lockPath).mtimeMs;
    } catch (e) {
      return codeOf(e) === 'ENOENT'
        ? 'gone'
        : { kind: 'held', detail: `its lock file ${lockPath} cannot be read` };
    }
    return age > UNREADABLE_STALE_MS
      ? { kind: 'stale' }
      : { kind: 'held', detail: `its lock file ${lockPath} cannot be read` };
  }
  const { pid, started } = record as { pid?: unknown; started?: unknown };
  // A made-up id is never signalled (0 and a negative number would reach a whole process group): it holds the lock.
  if (!isProcessId(pid))
    return { kind: 'held', detail: `its lock file ${lockPath} has no valid process id` };
  if (!processExists(pid)) return { kind: 'stale' };
  // The process exists, but is it the one that made the lock? A running sync touches the file every HEARTBEAT_MS.
  let untouched: number;
  try {
    untouched = now().getTime() - statSync(lockPath).mtimeMs;
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return 'gone';
    return { kind: 'held', detail: `its lock file ${lockPath} cannot be read` };
  }
  if (untouched > STALE_AFTER_MS) return { kind: 'stale' };
  return {
    kind: 'held',
    detail: typeof started === 'string' ? `process ${pid}, started ${started}` : `process ${pid}`,
  };
}

/**
 * One sync per profile at a time (design 5.3 step 5): a lock file next to the state, made with `wx` so that only one process
 * can make it, holding the process id and the start time. A lock whose process no longer exists is stale and taken over;
 * any other lock is held and a second run is refused (exit 4). The returned function removes the lock, only when it is
 * still this run's, and never throws. While the lock is held its file is touched every `heartbeatMs`, and a lock that has not
 * been touched for ten minutes is stale whatever its process id says. A process id that has been reused by an unrelated process holds the lock until the
 * file is deleted by hand (the hint says so); taking over a stale lock is not atomic: two runs that find the same stale
 * lock at the same moment can both remove it, and one of them then makes it again over the other's.
 */
export function acquireLock(lockPath: string, opts: LockOptions): () => void {
  const record = { pid: process.pid, started: opts.now().toISOString() };
  const held = (detail: string) =>
    new CliError(`another sync for profile ${opts.profile} is running (${detail})`, EXIT.USAGE, {
      hint: `if no sync is running, delete ${lockPath} and try again`,
    });
  let detail = '';
  for (let attempt = 0; attempt < TAKEOVER_ATTEMPTS; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify(record));
      } catch (e) {
        closeSync(fd);
        rmSync(lockPath, { force: true }); // an empty lock would hold the next run for a minute
        throw e;
      }
      closeSync(fd);
      const beat = setInterval(
        () => touch(lockPath, record, opts.now),
        opts.heartbeatMs ?? HEARTBEAT_MS,
      );
      beat.unref(); // never keeps the process alive
      return () => {
        clearInterval(beat);
        release(lockPath, record);
      };
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw localFileError(lockPath, e, opts.platform, 'write');
    }
    const holder = judge(lockPath, opts.now);
    if (holder === 'gone') continue; // released between the two looks: try again to make it
    if (holder.kind === 'held') throw held(holder.detail);
    detail = 'its lock was taken over by another run';
    try {
      rmSync(lockPath, { force: true });
    } catch (e) {
      throw localFileError(lockPath, e, opts.platform, 'write');
    }
  }
  throw held(detail || `its lock file ${lockPath} keeps changing`);
}

/** Refreshes the modification time of the lock, if it is still this run's. Never throws: the next beat tries again. */
function touch(lockPath: string, own: { pid: number; started: string }, now: () => Date): void {
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid?: unknown;
      started?: unknown;
    } | null;
    if (current?.pid !== own.pid || current?.started !== own.started) return; // somebody else's: not ours to keep alive
    const time = now();
    utimesSync(lockPath, time, time);
  } catch {
    // Gone, or busy: nothing to do now.
  }
}

function release(lockPath: string, own: { pid: number; started: string }): void {
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid?: unknown;
      started?: unknown;
    } | null;
    if (current?.pid !== own.pid || current?.started !== own.started) return; // somebody else's now
    rmSync(lockPath, { force: true });
  } catch {
    // Gone, or not readable: nothing that is surely ours to remove. A stale lock is taken over by the next run.
  }
}
