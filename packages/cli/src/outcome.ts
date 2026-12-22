import { CliError, EXIT } from './errors.js';

/**
 * What is said of a write whose outcome is not known because `execute` failed in a way it should not, or the tool itself failed
 * after the send had started (see {@link unknownOutcomeError}): the same in the CLI (`--json`, and the error line) and in the MCP
 * tool confirm_write.
 */
export const UNKNOWN_OUTCOME = {
  code: 'UNKNOWN_OUTCOME',
  message: 'the outcome is unknown: check in the portal before trying again',
  check: 'the portal, in its web app, for what this write was meant to change',
} as const;

/** What the original error said, for whoever runs with FACILIOO_DEBUG (a hint of the CLI, a line on stderr of the MCP server). */
export function originalError(e: unknown): string {
  try {
    return `the original error: ${e instanceof Error ? e.message : String(e)}`;
  } catch {
    return 'the original error: an error that cannot be printed';
  }
}

/**
 * The error for a failure of the tool itself (a bug, a stream) once a write has been started: the request may have gone out, so
 * it says that, and what to check, with exit code 5. It never says "this looks like a bug; run again": running it again is
 * what could send it twice. `debug` adds what the original error said.
 */
export function unknownOutcomeError(cause: unknown, debug: boolean): CliError {
  const check = `the write may have been sent; check ${UNKNOWN_OUTCOME.check}`;
  return new CliError(UNKNOWN_OUTCOME.message, EXIT.WRITE_UNKNOWN, {
    cause,
    hint: debug ? `${check}; ${originalError(cause)}` : check,
  });
}
