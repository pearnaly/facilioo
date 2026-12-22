import type { Writable } from './deps.js';
import { codeOf, EXIT, formatError } from './errors.js';
import { unknownOutcomeError } from './outcome.js';
import { safeWritable } from './safe-output.js';

type Emitter = Pick<NodeJS.EventEmitter, 'on'>;

/** The part of `process` the guards use, so tests can pass a stand-in. */
export interface GuardedProcess extends Emitter {
  readonly stdout: Emitter;
  readonly stderr: Emitter;
  readonly env: Record<string, string | undefined>;
  exitCode?: number | string | null | undefined;
  exit(code?: number): unknown;
}

/** The reader of the stream went away: `facilioo … | head -1` closes the pipe (EPIPE), a socket or some Windows pipes reset it. */
function isClosedPipe(e: unknown): boolean {
  const code = codeOf(e);
  return code === 'EPIPE' || code === 'ECONNRESET';
}

/** How long a crash report may take to go out before the process exits without waiting for it. */
const REPORT_TIMEOUT_MS = 500;

function exitCodeSoFar(proc: GuardedProcess): number {
  const code = typeof proc.exitCode === 'string' ? Number(proc.exitCode) : proc.exitCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 ? code : 0;
}

/** What {@link installProcessGuards} hands back. */
export interface ProcessGuards {
  /**
   * From now on a closed or failing stdout or stderr no longer ends the process: the error is ignored (nothing is written
   * about it, the exit code is left alone). For the time a write to the portal is on its way and after it, when the one thing
   * left to do is to say what became of it and to end with the exit code of that. Ending the process on the spot would
   * leave the write's outcome unreported (the exit code would be the one so far, 0). It cannot be undone. A crash (an
   * exception nobody caught) is still reported, but as what it is for a write that may have gone out: an unknown outcome,
   * with what to check, and exit 5 instead of 10. It never says "this looks like a bug; run again".
   */
  hold(): void;
}

/**
 * Last line of defence, for what `main()` does not catch: an error nobody awaited, a throw from
 * `main()`'s own error handling, a failed write to the terminal. Without it Node prints the raw error,
 * which bypasses terminalSafe and can include a cause with signed links, and exits with 1, which
 * the CLI uses for "log in again".
 *
 * - An uncaught exception or rejection is printed through the safe stderr (message and hint, plus the
 *   stack with FACILIOO_DEBUG=1, never the cause) and the process exits 10. Once held (a write is on its way or done), it is
 *   printed as an unknown outcome (the write may have been sent, and what to check) and the process exits 5.
 * - EPIPE or ECONNRESET on stdout or stderr (`facilioo … | head -1`) is not an error: exit quietly, with the exit
 *   code set so far.
 * - Any other error on those streams is a crash.
 * - Once the caller has asked to {@link ProcessGuards.hold}, an error on those streams is ignored.
 *
 * A crash sets the exit code to 10 first, then exits when the report has been written (the write's callback), so a
 * long stack is not cut off on a full pipe. It does not wait for ever: after half a second, or at once when the write
 * throws, it exits anyway. The fallback timer is unref'd, so it never keeps the process alive on its own.
 *
 * `stderr` is the raw stream; it is wrapped here.
 */
export function installProcessGuards(proc: GuardedProcess, stderr: Writable): ProcessGuards {
  const safeStderr = safeWritable(stderr);
  let exiting = false;
  let held = false;

  const crash = (e: unknown): void => {
    if (exiting) return;
    exiting = true;
    const debug = proc.env.FACILIOO_DEBUG === '1';
    // A write may have gone out: the crash is then not "a bug, run again", but an outcome to check before anything else.
    const code = held ? EXIT.WRITE_UNKNOWN : EXIT.BUG;
    proc.exitCode = code; // already right if the process ends by itself
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      proc.exit(code);
    };
    const timer = setTimeout(finish, REPORT_TIMEOUT_MS);
    timer.unref();
    try {
      safeStderr.write(formatError(held ? unknownOutcomeError(e, debug) : e, { debug }), finish);
    } catch {
      // Nowhere left to report to.
      finish();
    }
  };

  const streamError = (e: unknown): void => {
    if (held) return;
    if (!isClosedPipe(e)) return crash(e);
    if (exiting) return;
    exiting = true;
    proc.exit(exitCodeSoFar(proc));
  };

  proc.on('uncaughtException', crash);
  proc.on('unhandledRejection', crash);
  proc.stdout.on('error', streamError);
  proc.stderr.on('error', streamError);

  return {
    hold: () => {
      held = true;
    },
  };
}
