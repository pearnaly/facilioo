import {
  describePlan,
  type FaciliooClient,
  isFaciliooError,
  type WritePlan,
  type WriteResult,
} from '@pearnaly/facilioo';
import type { CliDeps } from './deps.js';
import {
  BUG_HINT,
  CliError,
  EXIT,
  type ExitCode,
  ExitSignal,
  exitCodeFor,
  exitCodeForErrorCode,
  hintFor,
  indented,
} from './errors.js';
import { unknownOutcomeError, UNKNOWN_OUTCOME } from './outcome.js';
import { toJson } from './output.js';
import type { GlobalOptions } from './session.js';
import { onShutdown, processSignals } from './signals.js';

// Moved to outcome.ts, which the process guards use as well; the MCP server and the tests still take them from here.
export { originalError, UNKNOWN_OUTCOME } from './outcome.js';

/** The last line of a dry run: the plan was shown and nothing was sent. */
export const DRY_RUN_NOTE =
  'Dry run: nothing was sent. Run the same command without --dry-run to send it.';

/** Where a write goes: the profile and the host of its portal. Named in every dry run and every result, so that a wrong profile is noticed. */
export interface WriteTarget {
  profile: string;
  portal: string;
}

const targetLine = (target: WriteTarget): string =>
  `Profile: ${target.profile}, portal: ${target.portal}`;

/** A line of a summary that is a warning or a note of the plan itself (the client starts each one so). */
const WARNING = /^(Warning|Note): /;

/**
 * The warnings and notes of a plan: a finished process, a meeting marked as completed, a kind of voting session that could
 * not be checked, and so on. They are said before the plan is sent, on stderr; the result need not say them again.
 */
export function warningLines(plan: WritePlan): string[] {
  return plan.summary.filter((line) => WARNING.test(line));
}

/** `hint`: a last line of advice, after the one that says nothing was sent. */
export function renderPlan(plan: WritePlan, target: WriteTarget, hint?: string): string {
  const view = describePlan(plan);
  const requests = view.requests.map(
    (r, i) =>
      `  ${i + 1}. ${r.method} ${r.path}${r.body === undefined ? '' : ` ${JSON.stringify(r.body)}`}${r.note ? `  (${r.note})` : ''}`,
  );
  return [
    targetLine(target),
    ...view.summary,
    '',
    'Requests:',
    ...requests,
    '',
    DRY_RUN_NOTE,
    ...(hint ? [`hint: ${hint}`] : []),
    '',
  ].join('\n');
}

/**
 * What became of a write, as text. `advice` false leaves out what to do next with the command (try again, or check before
 * trying again): said when the result could not be written to stdout and goes to stderr, where it only reports.
 */
export function renderResult(result: WriteResult, advice = true): string {
  const lines: string[] = [];
  if (result.state === 'done') {
    lines.push(`Done${result.id !== undefined ? ` (id ${result.id})` : ''}.`);
  } else {
    if (result.state === 'not-sent') {
      lines.push(
        `Not sent: ${indented(result.error.message)}`,
        advice
          ? 'The change was not applied; it is safe to try again.'
          : 'The change was not applied.',
      );
    } else {
      lines.push(
        `Unclear whether it was applied: ${indented(result.error.message)}`,
        advice
          ? `Before trying again, check ${indented(result.check)}.`
          : `Check ${indented(result.check)} before anything else.`,
      );
    }
    // What was thrown can say what to do about it (log in again, wait): the same hint as for any other error, and for a
    // bug of ours without a hint of its own the usual one. Not when the outcome is unclear: the write may have gone out, and
    // "run again" is the one thing not to say then.
    const { cause } = result.error;
    const hint =
      cause === undefined
        ? undefined
        : (hintFor(cause) ??
          (result.state === 'not-sent' && exitCodeFor(cause) === EXIT.BUG ? BUG_HINT : undefined));
    if (hint) lines.push(`hint: ${indented(hint)}`);
  }
  for (const w of result.warnings) lines.push(`warning: ${indented(w)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * 0 when it was done, 5 when it may or may not have been, otherwise the code of the error that stopped it: the exit code of
 * what was thrown when the result has it (a refused login is 1, a keychain failure has its own), else the one of its code
 * and status (`HTTP_ERROR` alone is a refusal, or an outage when the status is 5xx).
 */
export function resultExitCode(result: WriteResult): ExitCode {
  if (result.state === 'done') return EXIT.OK;
  if (result.state === 'unknown') return EXIT.WRITE_UNKNOWN;
  const { cause, code, status } = result.error;
  return cause !== undefined ? exitCodeFor(cause) : exitCodeForErrorCode(code, status);
}

/** How a write command runs a plan (see {@link runWrite}). */
export interface WriteRun {
  /** Show the plan and send nothing (`--dry-run`). Without it the plan is sent, once, at once. */
  dryRun: boolean;
  /** The profile and the portal the write goes to, named in the plan and in the result. */
  target: WriteTarget;
  /** A last line of advice after the plan of a dry run. Not used when the plan is sent. */
  hint?: string;
}

/** Runs `action` and lets nothing out of it: for what is reported on a best-effort basis (a closed stderr is no reason to fail). */
function quietly(action: () => unknown): void {
  try {
    action();
  } catch {
    // Nothing more can be done about it.
  }
}

/**
 * Prints what became of a write that has gone out. A stdout that fails (a closed pipe, a full disk), by throwing or by
 * failing the write later, must not turn into an error of its own: the write is done, or refused, or unclear, and that is
 * what the person has to learn. So it is said on stderr instead, and the exit code stays the write's. `outcome` is that text.
 */
function printResult(deps: CliDeps, text: string, outcome: () => string): void {
  const onStderr = (): void =>
    quietly(() => deps.stderr.write(`The result could not be written to stdout.\n${outcome()}`));
  try {
    deps.stdout.write(text, (error) => {
      if (error) onStderr();
    });
  } catch {
    onStderr();
  }
}

/** What is said on stderr when a signal ends the process while the write is on its way: it may have been sent. */
function interrupted(deps: CliDeps, plan: WritePlan): void {
  const what = plan.summary[0];
  quietly(() =>
    deps.stderr.write(
      'Interrupted while the write was on its way: it may have been sent.\n' +
        `Check ${UNKNOWN_OUTCOME.check}${what ? ` (${what})` : ''} before sending it again.\n`,
    ),
  );
}

/**
 * With `dryRun`: prints the plan, and the hint after it, and sends nothing. Without it: says the warnings of the plan on
 * stderr, sends the plan once, prints the result and sets the exit code. `client.execute` is reached only here, and only
 * when `dryRun` is false.
 *
 * Once a plan is going out the write is the thing that matters. The process guards are held, so that a stdout or stderr
 * that has gone away cannot end the process before the outcome has been told (see `ProcessGuards.hold`); a failing stderr is
 * ignored; a failing stdout is answered by saying the outcome on stderr; and the exit code is the write's in every case.
 * A signal while the request is on its way says that the write may have been sent, and ends with 5. So does a failure of the
 * tool itself from here on (a bug while the result is printed): it says what may have happened and what to check, never
 * "this looks like a bug; run again".
 */
export async function runWrite(
  deps: CliDeps,
  g: GlobalOptions,
  client: FaciliooClient,
  plan: WritePlan,
  run: WriteRun,
): Promise<void> {
  const { target } = run;
  if (run.dryRun) {
    deps.stdout.write(
      g.json
        ? toJson({ dryRun: true, ...target, plan: describePlan(plan) })
        : renderPlan(plan, target, run.hint),
    );
    return;
  }
  deps.holdOnClosedStream?.();
  try {
    await send(deps, g, client, plan, target);
  } catch (e) {
    // What send throws on purpose: the exit code of the result, a refusal before anything was sent, the unknown outcome of
    // execute. Anything else is a failure of the tool after the request may have gone out.
    if (
      e instanceof ExitSignal ||
      isFaciliooError(e, 'INVALID_INPUT') ||
      (e instanceof CliError && e.exitCode === EXIT.WRITE_UNKNOWN)
    )
      throw e;
    throw unknownOutcomeError(e, deps.env.FACILIOO_DEBUG === '1');
  }
}

/** The part of {@link runWrite} that sends: the warnings, the request, the result. */
async function send(
  deps: CliDeps,
  g: GlobalOptions,
  client: FaciliooClient,
  plan: WritePlan,
  target: WriteTarget,
): Promise<void> {
  // Said first, so that they are seen even if the result cannot be printed. The result does not repeat them.
  for (const line of warningLines(plan)) quietly(() => deps.stderr.write(`${line}\n`));
  const stopListening = onShutdown(
    deps.signals ?? processSignals(),
    () => interrupted(deps, plan),
    EXIT.WRITE_UNKNOWN,
  );
  let result: WriteResult;
  try {
    result = await client.execute(plan);
  } catch (e) {
    // execute() rejects when a plan cannot be sent at all (INVALID_INPUT: a refusal before anything was sent), and that is
    // all it is meant to do; a result describes every other failure. Anything else that comes out of it is unexpected, and
    // it may have come after the request went out. A write cannot be undone, so "unknown" is the safer thing to say.
    if (isFaciliooError(e, 'INVALID_INPUT')) throw e;
    const failure = unknownOutcomeError(e, deps.env.FACILIOO_DEBUG === '1');
    // A script that reads stdout gets the state too. It has the shape of a result, but its error code is no code of the
    // client: nothing here knows what went wrong, only that it is unknown.
    if (g.json) {
      const unknown = {
        kind: plan.kind,
        state: 'unknown',
        warnings: [],
        check: UNKNOWN_OUTCOME.check,
        error: { code: UNKNOWN_OUTCOME.code, message: failure.message },
      };
      printResult(
        deps,
        toJson({ dryRun: false, ...target, plan: describePlan(plan), result: unknown }),
        () =>
          `Unclear whether it was applied: ${failure.message}\nCheck ${UNKNOWN_OUTCOME.check} before anything else.\n`,
      );
    }
    throw failure;
  } finally {
    stopListening();
  }
  printResult(
    deps,
    g.json
      ? toJson({ dryRun: false, ...target, plan: describePlan(plan), result })
      : [
          targetLine(target),
          ...plan.summary.filter((line) => !WARNING.test(line)),
          '',
          renderResult(result),
        ].join('\n'),
    () => renderResult(result, false),
  );
  const code = resultExitCode(result);
  if (code !== EXIT.OK) throw new ExitSignal(code);
}
