import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { codeOf } from './errors.js';
import { writeWebMark, type MarkFailure } from './web-mark.js';

export interface AtomicOptions {
  /** Permissions of the new file. Default 0o600, for config and state; pass another for documents. */
  mode?: number;
  /** Permissions of parent directories that have to be created. Default 0o700. */
  dirMode?: number;
  /**
   * On Windows: how long to pause, in milliseconds, before each retry of a rename (and of removing the temporary file)
   * that failed with EPERM, EBUSY or EACCES. One retry per entry. Default {@link DEFAULT_RETRY_DELAYS_MS}; pass a longer
   * list for files that something else (OneDrive, a virus scanner) tends to hold open, or `[]` for no retry.
   * A value that is not a finite number of at least 0 counts as 0.
   *
   * The wait is synchronous: it blocks the whole event loop (no timers, no network callbacks, nothing else in this
   * process runs) for as long as it lasts, up to the sum of the delays for each of the two steps. That is fine for a
   * command line tool that does one thing at a time. Keep the schedule short where other work has to stay responsive.
   */
  retryDelaysMs?: readonly number[];
  /**
   * The pauses before each retry of the mark (see `mark`), instead of `retryDelaysMs`, which the rename keeps. A run that
   * writes many files uses it to stop waiting long for a place that holds every mark: after a file has stayed locked through
   * the long schedule, the next ones get a short one. Cleaned up like `retryDelaysMs`. Default: `retryDelaysMs`.
   */
  markRetryDelaysMs?: readonly number[];
  /**
   * The file comes from the internet (a document of the portal): on Windows it gets the Mark of the Web, the NTFS stream
   * `Zone.Identifier` (see web-mark.ts), written onto the temporary file BEFORE the rename, so that the file never has its
   * name without the mark and whatever reads its size and time afterwards sees the file as it stays. Best effort: the mark
   * is written like the rename is, with the same retries after a lock (EPERM, EBUSY, EACCES: see `retryDelaysMs`), so that a
   * virus scanner that holds the new file for a moment does not lose it. A file system that has no streams (FAT, exFAT, some
   * network drives) fails with another error, at once and without a wait. If the mark cannot be written, the file is written
   * without it, which {@link AtomicResult.markFailed} says, and why. Only for documents: never for config, state or a lock.
   * Nothing happens on macOS and Linux, which Node cannot set a mark for.
   */
  mark?: boolean;
}

/** What a write did beyond writing. */
export interface AtomicResult {
  /**
   * false, or: the mark was asked for (on Windows) and the stream could not be written, so the file is there without it.
   * 'locked': it was held or refused (EPERM, EBUSY, EACCES) through the whole schedule of retries. 'unsupported': the file
   * system said something else, which is what a file system with no streams says.
   */
  markFailed: false | MarkFailure;
}

/** What tests replace: the platform, the rename and the removal, the pause between retries, the random part of the temporary name. */
export interface AtomicIo {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  /** Removes a temporary file that is no longer wanted; no error when it is already gone. */
  remove?: (path: string) => void;
  /** Pauses the thread for this many milliseconds. */
  sleep?: (ms: number) => void;
  /** The random part of the temporary name. It must look like what {@link newToken} makes, or the call throws. */
  token?: () => string;
  /** Writes the Mark of the Web onto a file (see {@link AtomicOptions.mark}); throws when it cannot. Default: the NTFS stream. */
  markWeb?: (path: string) => void;
}

/**
 * What documents are written with (`documents get`, `documents sync`): the person's own files, readable by others, unlike
 * the config and state files; and a long wait before giving up on a rename, because OneDrive and virus scanners can hold a
 * new PDF for seconds.
 */
export const DOCUMENT_WRITE = {
  mode: 0o644,
  dirMode: 0o755,
  retryDelaysMs: [100, 200, 400, 800, 1600, 2000],
} as const;

/** Windows refuses to rename over a file that a virus scanner, an indexer or OneDrive has open for a moment. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [10, 20, 40, 80, 160];
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

// The temporary name is `<target>.<token>.tmp`. The generator and the matcher share these two lines, so that
// they cannot drift apart: whoever changes the token changes what isAtomicTemp recognises.
const TOKEN_HEX_DIGITS = 12;
const TOKEN = new RegExp(`^[0-9a-f]{${TOKEN_HEX_DIGITS}}$`);
const TEMP_NAME = new RegExp(`^.+\\.[0-9a-f]{${TOKEN_HEX_DIGITS}}\\.tmp$`, 's');

function newToken(): string {
  return randomBytes(TOKEN_HEX_DIGITS / 2).toString('hex');
}

function tempPathFor(path: string, token: string): string {
  if (!TOKEN.test(token))
    throw new Error('the random part of a temporary name must be 12 lower-case hex digits');
  return `${path}.${token}.tmp`;
}

/**
 * True for a file name (or a path) that has the shape of a temporary file of {@link writeFileAtomic}:
 * `<name>.<12 lower-case hex digits>.tmp`. A directory scan can use it to skip the leftovers of an interrupted
 * write. It cannot know who made a file: an unrelated file named exactly like that would match too.
 */
export function isAtomicTemp(name: string): boolean {
  return TEMP_NAME.test(name);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `op`; on Windows, a transient failure is retried after each of the delays. The last failure is thrown. */
function withRetries<T>(
  op: () => T,
  platform: NodeJS.Platform,
  delays: readonly number[],
  sleep: (ms: number) => void,
): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return op();
    } catch (e) {
      const delay = delays[attempt];
      if (platform !== 'win32' || delay === undefined || !TRANSIENT.has(codeOf(e) as string))
        throw e;
      sleep(delay);
    }
  }
}

/**
 * Writes `data` (text as UTF-8, or bytes) to `path` so that a reader sees the old file or the whole new one,
 * never half of it: it writes `<path>.<random>.tmp` (created exclusively, flushed to disk) and renames it over `path`.
 *
 * On Windows a rename that fails with EPERM, EBUSY or EACCES is retried after each of `retryDelaysMs`
 * (default 10, 20, 40, 80 and 160 ms). If the write or the rename finally fails, the temporary file is removed (best
 * effort, with the same retries on Windows) and the original error is thrown. The waits block the event loop, see
 * {@link AtomicOptions.retryDelaysMs}.
 *
 * With `mark` (Windows only) the file gets the Mark of the Web before the rename, see {@link AtomicOptions.mark}.
 */
export function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  opts: AtomicOptions = {},
  io: AtomicIo = {},
): AtomicResult {
  const platform = io.platform ?? process.platform;
  const rename = io.rename ?? renameSync;
  const remove = io.remove ?? ((p: string) => rmSync(p, { force: true }));
  const sleep = io.sleep ?? sleepSync;
  const markWeb = io.markWeb ?? writeWebMark;
  const pauses = (list: readonly number[]) =>
    list.map((ms) => (Number.isFinite(ms) && ms > 0 ? ms : 0));
  const delays = pauses(opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS);
  const markDelays = opts.markRetryDelaysMs === undefined ? delays : pauses(opts.markRetryDelaysMs);
  mkdirSync(dirname(path), { recursive: true, mode: opts.dirMode ?? 0o700 });
  const tmp = tempPathFor(path, io.token?.() ?? newToken());
  let markFailed: AtomicResult['markFailed'] = false;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: opts.mode ?? 0o600, flush: true });
    if (opts.mark === true && platform === 'win32') {
      try {
        // Writing the stream again over a stream that a failed try left is fine: it is replaced, whole.
        withRetries(() => markWeb(tmp), platform, markDelays, sleep);
      } catch (e) {
        markFailed = TRANSIENT.has(codeOf(e) as string) ? 'locked' : 'unsupported'; // the file is as good without it
      }
    }
    withRetries(() => rename(tmp, path), platform, delays, sleep);
  } catch (e) {
    // EEXIST: the name was already taken, so what is there is not ours to remove.
    if (codeOf(e) !== 'EEXIST') {
      try {
        withRetries(() => remove(tmp), platform, delays, sleep);
      } catch {
        // Best effort: the error to report is the one that made the write fail, not this one.
      }
    }
    throw e;
  }
  return { markFailed };
}
