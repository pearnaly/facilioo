import { isAbsolute, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  describePlan,
  FaciliooError,
  isFaciliooError,
  type FaciliooClient,
  type FileInput,
  type PlanView,
  type VoteChoice,
  type WritePlan,
  type WriteResult,
} from '@pearnaly/facilioo';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { CliDeps } from '../deps.js';
import { CliError, EXIT, hintFor } from '../errors.js';
import { readFileInputs } from '../files.js';
import { requireVisible } from '../hidden-text.js';
import { oneLine } from '../output.js';
import { originalError, resultExitCode, UNKNOWN_OUTCOME } from '../render-writes.js';
import { ConfirmationRegistry } from './confirm.js';
import {
  cut,
  exitName,
  LOGIN_WORDING,
  MAX_RESULT_BYTES,
  resultText,
  resultThatFits,
} from './format.js';
import { allowedRoots, readGuard } from './places.js';
import { addTool, PORTAL_WRITE, READ_ONLY, type McpSession } from './server.js';

const id = z.number().int().positive();
const attachments = z.array(z.string().min(1)).max(20).default([]);

const ATTACHMENTS_WORDING =
  'attachments: full paths of local files (absolute; a relative path is refused), read now. Only files inside the sync folder ' +
  '("facilioo config set sync.out <folder>"), the folders of the sync mapping or the facilioo cache downloads folder can be attached; ' +
  'for any other file, ask the user to copy it into the sync folder first.';
const NEXT =
  'Nothing has been sent. Show this summary, with the attachments and their SHA-256, to the user. Call confirm_write with the token only after their explicit go for this write.';
/** What the assistant is told to do when a preview is refused for its size: the previews have these parameters. */
const NARROW = 'shorten the text, or attach fewer files';

/** The most lines, and the most characters of a line, that confirm_write gives back of what was written. It is never refused for its size. */
const MAX_LINES = 30;
const MAX_LINE = 300;
const MAX_WARNINGS = 20;
const MAX_MESSAGE = 1000;
const MAX_HINT = 500;

/**
 * The text of a message, which is never read from stdin by a tool: "-" is what the CLI reads it from, and here it would be a
 * dash. A text that has nothing that can be seen is refused (exit 4 / USAGE, like the command line does).
 */
function ownText(text: string): string {
  if (text.trim() === '-') {
    throw new CliError(
      'a text of "-" means the text on stdin, which this tool never reads',
      EXIT.USAGE,
      { hint: 'pass the text itself' },
    );
  }
  return requireVisible('text', text);
}

/**
 * The files to attach, read now: the bytes that are previewed are the bytes that are sent. A path must be absolute (the
 * assistant cannot know the server's working folder) and lie inside the places that MCP tools may use (the same guard as
 * `download_document`, checked on the real path), so that text from the portal cannot steer the assistant into sending a private
 * file to the property manager. In this order: "-" and relative paths are refused first; then every path is checked by its name
 * alone (`inside`, which looks at nothing on disk); then every path is checked on disk (`allow`, which follows links); and only
 * then is any file read.
 */
async function readAttachments(
  deps: CliDeps,
  cfg: Config,
  paths: string[],
): Promise<{ inputs: FileInput[]; places: string[] }> {
  if (paths.length === 0) return { inputs: [], places: [] };
  if (paths.some((p) => p.trim() === '-')) {
    throw new CliError(
      'an attachment path of "-" means stdin, which this tool never reads',
      EXIT.USAGE,
      { hint: 'pass the path of a file' },
    );
  }
  const relative = paths.find((p) => !isAbsolute(p));
  if (relative !== undefined) {
    throw new CliError(
      `the attachment path ${JSON.stringify(relative)} is not absolute`,
      EXIT.USAGE,
      {
        hint: "pass the full path of the file (the server's working folder is not known to you)",
      },
    );
  }
  const places = paths.map((p) => resolve(deps.cwd(), p));
  const guard = readGuard(allowedRoots(deps, cfg), deps.platform);
  for (const place of places) guard.inside(place);
  for (const place of places) guard.allow(place);
  return { inputs: await readFileInputs(paths, deps.cwd(), deps.platform), places };
}

/** What confirm_write gives back of a result: the outcome, the ids and short messages; never what the portal read back, never a cause. */
export function outcomeOf(result: WriteResult) {
  const warnings = result.warnings.slice(0, MAX_WARNINGS).map((w) => cut(w, MAX_LINE));
  const base = {
    kind: result.kind,
    state: result.state,
    ...(result.state !== 'not-sent' && result.id !== undefined ? { id: result.id } : {}),
    warnings,
    ...(result.warnings.length > warnings.length
      ? { moreWarnings: result.warnings.length - warnings.length }
      : {}),
  };
  if (result.state === 'done') return base;
  const exit = exitName(resultExitCode(result));
  const { code, message, status, retryAfter, cause } = result.error;
  // What was thrown can say what to do (log in again, wait). The cause itself can hold signed links: it never leaves.
  const hint = cause === undefined ? undefined : hintFor(cause);
  const advice = exit === 'LOGIN' ? `${hint ? `${hint}. ` : ''}${LOGIN_WORDING}` : hint;
  return {
    ...base,
    error: {
      code,
      exit,
      message: cut(message, MAX_MESSAGE),
      ...(status !== undefined ? { status } : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(advice ? { hint: cut(advice, MAX_HINT) } : {}),
    },
    ...(result.state === 'unknown' ? { check: cut(result.check, MAX_MESSAGE) } : {}),
  };
}

/** The outcome of a write whose `execute` failed in a way it should not: the request may have gone out, and a write cannot be undone. */
const unexpectedOutcome = (plan: WritePlan) => ({
  kind: plan.kind,
  state: 'unknown',
  warnings: [],
  error: { code: UNKNOWN_OUTCOME.code, exit: 'WRITE_UNKNOWN', message: UNKNOWN_OUTCOME.message },
  check: UNKNOWN_OUTCOME.check,
});

/** What the assistant is told to do next, for each outcome. */
function nextAfter(outcome: { state: string; check?: string }): string | undefined {
  if (outcome.state === 'not-sent')
    return 'The write was not applied. To try again, make a new preview and ask the user again.';
  if (outcome.state === 'unknown') {
    return `It is unclear whether the write was applied. First check: ${outcome.check}. Do not call confirm_write again without asking the user.`;
  }
  return undefined;
}

/** The outcome of a write as confirm_write gives it back (see {@link outcomeOf}), whichever way it was made. */
interface Outcome {
  kind: string;
  state: string;
  warnings: string[];
  moreWarnings?: number;
  error?: { code: string; exit: string };
  check?: string;
}

/**
 * What confirm_write answers: the lines of the summary (cut), the outcome and what to do next. It is never refused for its size,
 * because the write has gone out: every text in it is cut, and what is left is measured as the assistant gets it (a character that
 * is cleaned counts as what it becomes). If it is still larger than `maxBytes` it is made smaller step by step, and the least it
 * says is the kind, the state, the id, the code and exit name of the error, and the next step: first the summary goes, then the
 * warnings (down to the count of them), then the detail of the error.
 */
export function confirmAnswer(plan: WritePlan, outcome: Outcome, maxBytes = MAX_RESULT_BYTES) {
  const next = nextAfter(outcome);
  const full: { summary?: string[]; result: Outcome; next?: string } = {
    summary: plan.summary.slice(0, MAX_LINES).map((line) => cut(line, MAX_LINE)),
    result: outcome,
    ...(next !== undefined ? { next } : {}),
  };
  const steps: ((a: typeof full) => typeof full)[] = [
    ({ summary: _summary, ...a }) => a,
    (a) => ({
      ...a,
      result: {
        ...a.result,
        warnings: [],
        moreWarnings: (a.result.moreWarnings ?? 0) + a.result.warnings.length,
      },
    }),
    ({ result: { error, check: _check, ...result }, ...a }) => ({
      ...a,
      result: { ...result, ...(error ? { error: { code: error.code, exit: error.exit } } : {}) },
    }),
  ];
  let answer = full;
  for (const step of steps) {
    if (Buffer.byteLength(resultText(answer), 'utf8') <= maxBytes) break;
    answer = step(answer);
  }
  return answer;
}

/**
 * The plan as the assistant and the user are shown it: the files with the place each was read from, its size and SHA-256 (what a
 * file is called says little), as lines of the summary too. The names, and the places they were read from, are what the files were
 * called: one line each, whatever they are called.
 */
export function shownPlan(view: PlanView, places: readonly string[]) {
  const files = view.attachments.map((a, i) => ({
    path: oneLine(places[i]),
    ...a,
    filename: oneLine(a.filename),
  }));
  return {
    ...view,
    summary: [
      ...view.summary,
      ...files.map(
        (f, i) => `Attachment ${i + 1} read from ${f.path} (${f.size} bytes, SHA-256 ${f.sha256})`,
      ),
    ],
    attachments: files,
  };
}

/**
 * The hint of {@link fallbackAnswer}. Not the one of the CLI, which says to run again: next to "do not send it again" that would say
 * the opposite.
 */
const FALLBACK_HINT =
  "a bug of facilioo; report it (FACILIOO_DEBUG=1 in the server's environment logs the original error to its stderr); do not repeat the write";

/**
 * What confirm_write answers when the client has finished a write but the answer cannot be made from its result (a bug of ours).
 * The write has been sent, so this is an ordinary result, never a tool error: an error invites the assistant to preview and
 * confirm again, which could write twice. It is made of nothing that can throw or grow, and it takes anything for `result`
 * (the bug may be in what the client gave): the state (one of the three that a result has, else unknown), the id if it is a number,
 * and fixed words. The warnings and the rest of the result are lost; the next step sends the assistant to the portal, which has them.
 */
export function fallbackAnswer(kind: string, result: unknown) {
  const r: { state?: unknown; id?: unknown } =
    typeof result === 'object' && result !== null ? result : {};
  const state = r.state === 'done' || r.state === 'not-sent' ? r.state : 'unknown';
  const id = state !== 'not-sent' && typeof r.id === 'number' ? r.id : null;
  const next =
    state === 'done'
      ? 'The write was applied, but its result could not be shown. Do not send it again; check in the portal that it is there.'
      : nextAfter({ state, check: UNKNOWN_OUTCOME.check });
  return {
    result: { kind, state, id },
    error: {
      code: 'BUG',
      exit: 'BUG',
      message: 'the write finished but its result could not be shown',
      hint: FALLBACK_HINT,
    },
    next,
  };
}

export function registerWriteTools(server: McpServer, session: McpSession): void {
  const deps = session.deps;
  /**
   * Under FACILIOO_DEBUG, the original error to stderr. It is a log: where it cannot be written (a closed pipe) nothing happens,
   * since the write may have gone out and the answer must still be given.
   */
  const logOriginal = (e: unknown): void => {
    try {
      if (deps.env.FACILIOO_DEBUG === '1') deps.stderr.write(`${originalError(e)}\n`);
    } catch {
      // see above
    }
  };
  const pending = new ConfirmationRegistry<{ plan: WritePlan; client: FaciliooClient }>(() =>
    deps.now(),
  );

  /**
   * The preview of a plan (see {@link shownPlan}), with the token that confirm_write takes it by. The token is issued only when
   * the answer is not too large for the assistant: a refused preview would leave a token that nobody holds, and the plan, with
   * its attachments, kept for nothing.
   */
  const preview = (plan: WritePlan, client: FaciliooClient, places: string[]) => {
    const planShown = shownPlan(describePlan(plan), places);
    const shown = (confirmationToken: string, expiresAt: string) => ({
      confirmationToken,
      expiresAt,
      plan: planShown,
      next: NEXT,
    });
    // The size is tried with a stand-in for the token (a UUID is 36 characters) and for the time (an ISO date of this era is as
    // long as the one of the epoch), since neither is known before the token is issued.
    resultThatFits(shown('0'.repeat(36), new Date(0).toISOString()), { narrow: NARROW });
    const { token, expiresAt } = pending.issue(
      { plan, client },
      plan.attachments.reduce((sum, a) => sum + a.bytes.byteLength, 0),
    );
    return shown(token, expiresAt);
  };

  addTool(server, session, {
    name: 'preview_create_inquiry',
    description: `Prepare a new inquiry to the property management. Sends nothing. Categories: list_inquiry_categories. ${ATTACHMENTS_WORDING}`,
    schema: z
      .object({
        property_id: id,
        unit_id: id.optional(),
        subject: z.string(),
        text: z.string(),
        category_id: id.optional(),
        attachments,
      })
      .strict(),
    annotations: READ_ONLY,
    narrow: NARROW,
    run: async (a, { client, cfg }) => {
      const text = ownText(a.text);
      const files = await readAttachments(deps, cfg, a.attachments);
      const plan = await client.inquiries.prepareCreate({
        propertyId: a.property_id,
        ...(a.unit_id !== undefined ? { unitId: a.unit_id } : {}),
        subject: requireVisible('subject', a.subject),
        text,
        ...(a.category_id !== undefined ? { categoryId: a.category_id } : {}),
        attachments: files.inputs,
      });
      return preview(plan, client, files.places);
    },
  });

  addTool(server, session, {
    name: 'preview_process_reply',
    description: `Prepare a reply in the feed of a process. Sends nothing. ${ATTACHMENTS_WORDING}`,
    schema: z.object({ process_id: id, text: z.string(), attachments }).strict(),
    annotations: READ_ONLY,
    narrow: NARROW,
    run: async (a, { client, cfg }) => {
      const text = ownText(a.text);
      const files = await readAttachments(deps, cfg, a.attachments);
      const plan = await client.processes.prepareReply({
        processId: a.process_id,
        text,
        attachments: files.inputs,
      });
      return preview(plan, client, files.places);
    },
  });

  addTool(server, session, {
    name: 'preview_attendance',
    description: "Prepare setting the account's attendance for an owners' meeting. Sends nothing.",
    schema: z
      .object({
        conference_id: id,
        attendance: z.enum(['online', 'onsite', 'represented', 'none']),
      })
      .strict(),
    annotations: READ_ONLY,
    run: async (a, { client }) =>
      preview(
        await client.conferences.prepareAttendance({
          conferenceId: a.conference_id,
          attendance: a.attendance,
        }),
        client,
        [],
      ),
  });

  addTool(server, session, {
    name: 'preview_vote',
    description:
      'Prepare a vote on a resolution of a meeting (the least certain write). Sends nothing. facilioo says owners vote on its conference website and the votes are uploaded to facilioo afterwards, so a vote sent through this tool may not count in the meeting (https://developers.facilioo.de/docs/conferences); tell the user that. option_id goes with decision "option" only. Options: get_conference. ' +
      'voting_session_id is needed only when the preview says more than one voting session is open.',
    schema: z
      .object({
        conference_id: id,
        resolution_id: id,
        decision: z.enum(['yes', 'no', 'abstain', 'option']),
        option_id: id.optional(),
        voting_session_id: id.optional(),
      })
      .strict(),
    annotations: READ_ONLY,
    run: async (a, { client }) => {
      if ((a.decision === 'option') !== (a.option_id !== undefined)) {
        throw new FaciliooError(
          'INVALID_INPUT',
          'option_id is required with decision "option", and only then',
        );
      }
      const choice: VoteChoice =
        a.decision === 'option'
          ? { decision: 'option', optionId: a.option_id! }
          : { decision: a.decision };
      const plan = await client.conferences.prepareVote({
        conferenceId: a.conference_id,
        resolutionId: a.resolution_id,
        choice,
        ...(a.voting_session_id !== undefined ? { votingSessionId: a.voting_session_id } : {}),
      });
      return preview(plan, client, []);
    },
  });

  addTool(server, session, {
    name: 'confirm_write',
    description:
      'Send exactly the write a preview_* tool prepared, only after the user has explicitly agreed to that write (an explicit go for this one, not for writes in general). The token works once, for 10 minutes, whatever the outcome.',
    schema: z.object({ confirmationToken: z.string() }).strict(),
    annotations: PORTAL_WRITE,
    // No trim: confirmAnswer makes sure that what is given back fits, so it can never be refused for its size. A write that has
    // been sent must not be hidden behind a message that the answer is too large.
    run: async (a) => {
      // Used up here, before anything is awaited: a second call with the same token, also at the same time, finds nothing.
      const { plan, client } = pending.take(a.confirmationToken);
      let result: WriteResult | undefined;
      try {
        result = await client.execute(plan);
      } catch (e) {
        // execute() rejects only for a plan that cannot be sent at all, which nothing has been sent for. Whatever else comes out
        // of it is unexpected, and may have come after the request went out.
        if (isFaciliooError(e, 'INVALID_INPUT')) throw e;
        logOriginal(e);
      }
      if (result === undefined) return confirmAnswer(plan, unexpectedOutcome(plan));
      // Made outside the try: the client has answered by now, and a bug in the answer is a bug, not an unknown outcome of the
      // write. It is no tool error either: the write has been sent, and an error would invite a second one (see fallbackAnswer).
      try {
        return confirmAnswer(plan, outcomeOf(result));
      } catch (e) {
        // The answer first: nothing that follows may stop it.
        const answer = fallbackAnswer(plan.kind, result);
        logOriginal(e);
        return answer;
      }
    },
  });
}
