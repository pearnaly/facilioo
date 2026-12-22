import { isFaciliooError, type ErrorCode } from '@pearnaly/facilioo';

export const EXIT = {
  OK: 0,
  LOGIN: 1,
  UNREACHABLE: 2,
  REFUSED: 3,
  USAGE: 4,
  WRITE_UNKNOWN: 5,
  BUG: 10,
} as const;

/** One of the documented exit codes. */
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
/** An exit code that means failure: an error never exits with 0. */
export type FailureCode = Exclude<ExitCode, 0>;

export class CliError extends Error {
  readonly exitCode: FailureCode;
  readonly hint?: string;

  constructor(
    message: string,
    exitCode: FailureCode,
    options: { cause?: unknown; hint?: string } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CliError';
    this.exitCode = exitCode;
    if (options.hint !== undefined) this.hint = options.hint;
  }
}

/** Thrown after a command has printed its own result and only needs a non-zero exit code. */
export class ExitSignal extends Error {
  constructor(readonly code: FailureCode) {
    super(`exit ${code}`);
    this.name = 'ExitSignal';
  }
}

/**
 * Exhaustive over the client's `ErrorCode`: a code added to the client fails typecheck here until
 * it is given an exit code.
 */
export function exitCodeForErrorCode(code: ErrorCode, status?: number): FailureCode {
  switch (code) {
    case 'AUTH_REQUIRED':
    case 'AUTH_FAILED':
      return EXIT.LOGIN;
    case 'NETWORK':
    case 'RATE_LIMITED':
      return EXIT.UNREACHABLE;
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'FILE_TOO_LARGE': // not fetched: the file is bigger than this tool reads into memory
      return EXIT.REFUSED;
    case 'INVALID_INPUT':
      return EXIT.USAGE;
    case 'HTTP_ERROR':
      return status !== undefined && status >= 500 ? EXIT.UNREACHABLE : EXIT.REFUSED;
    case 'SCHEMA_MISMATCH':
    case 'UNEXPECTED':
      return EXIT.BUG;
    default: {
      // Unreachable for the client this was built against. A code from a newer client at run time must
      // not fall out of the switch as `undefined`, which would end the process with exit code 0.
      const _unmapped: never = code;
      return EXIT.BUG;
    }
  }
}

/**
 * The `code` of what was thrown, when it is a string: the errno of a file system error ('ENOENT'), the code of a keychain error
 * ('NoEntry'). Total: anything else, a hostile value with a getter that throws included, gives undefined. The one place that
 * reads it, for the whole CLI.
 */
export function codeOf(e: unknown): string | undefined {
  try {
    const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Total: whatever was thrown, even a hostile object, gets an exit code. */
export function exitCodeFor(e: unknown): FailureCode {
  try {
    if (e instanceof CliError) return e.exitCode;
    if (isFaciliooError(e)) return exitCodeForErrorCode(e.code, e.status);
  } catch {
    // A getter or a proxy trap threw: treat it as the bug it is.
  }
  return EXIT.BUG;
}

function retryHint(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0)
    return 'wait a moment, then try again';
  const n = Math.ceil(seconds);
  return `try again in ${n} ${n === 1 ? 'second' : 'seconds'}`;
}

/** What to do about this error, if there is something specific to say. */
export function hintFor(e: unknown): string | undefined {
  try {
    if (e instanceof CliError) return e.hint;
    if (isFaciliooError(e, 'AUTH_REQUIRED')) return 'run: facilioo login';
    if (isFaciliooError(e, 'AUTH_FAILED'))
      return 'check the e-mail address and password, then run: facilioo login';
    if (isFaciliooError(e, 'FORBIDDEN'))
      return 'your account may not do this, or this portal does not offer that module';
    if (isFaciliooError(e, 'RATE_LIMITED')) return retryHint(e.retryAfter);
    if (isFaciliooError(e, 'FILE_TOO_LARGE'))
      return 'this tool reads a whole file into memory and refuses a very large one; download the file in the portal on the web instead';
    if (isFaciliooError(e, 'SCHEMA_MISMATCH'))
      return 'the portal answered in an unexpected shape; please report it (logging in again will not help)';
  } catch {
    // see exitCodeFor
  }
  return undefined;
}

/** What to say about an error that is a bug of ours (exit 10) and has no hint of its own. */
export const BUG_HINT =
  'this looks like a bug; run again with FACILIOO_DEBUG=1 and report the output (check it for personal data first)';

/** The text of what was thrown. Total: the name stands in for an empty message, and a broken value gets a fallback. */
export function messageOf(e: unknown): string {
  try {
    if (e instanceof Error) {
      const message = String(e.message);
      return message.trim() !== '' ? message : String(e.name) || 'Error';
    }
    if (typeof e === 'string') return e.trim() !== '' ? e : 'unexpected non-error value (empty)';
    return `unexpected non-error value: ${String(e)}`;
  } catch {
    return 'unexpected non-error value (cannot be printed)';
  }
}

/** Continuation lines are indented, so text from the portal cannot start a line of its own such as `hint:`. */
export function indented(text: string): string {
  return text.replace(/\r\n/g, '\n').trimEnd().replace(/\n/g, '\n  ');
}

function stackOf(e: unknown): string | undefined {
  try {
    return e instanceof Error && typeof e.stack === 'string' && e.stack !== ''
      ? e.stack
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The message and the hint, nothing else: a `cause` can hold signed download links. With `debug`, an error
 * that is a bug (exit 10) also prints its own stack, still never the cause chain. Total: it never throws.
 */
export function formatError(e: unknown, opts: { debug?: boolean } = {}): string {
  try {
    const bug = exitCodeFor(e) === EXIT.BUG;
    let text = `error: ${indented(messageOf(e))}\n`;
    const hint = hintFor(e) ?? (bug && !opts.debug ? BUG_HINT : undefined);
    if (hint) text += `hint: ${indented(hint)}\n`;
    const stack = bug && opts.debug ? stackOf(e) : undefined;
    if (stack) text += `stack:\n  ${indented(stack)}\n`;
    return text;
  } catch {
    return 'error: an unexpected failure that could not be described\n';
  }
}
