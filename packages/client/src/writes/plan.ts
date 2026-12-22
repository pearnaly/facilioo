import type { Ctx } from '../context.js';
import { isFaciliooError, type ErrorCode } from '../errors.js';
import { requestNotSent } from '../http.js';
import type {
  ConferenceVoteWrite,
  InquiryWrite,
  ProcessFeedWrite,
  SetAttendanceRequest,
} from '../types.js';
import type { Attachment } from './files.js';

export interface PlannedRequest {
  method: 'POST' | 'PUT';
  path: string;
  body?: unknown;
  note?: string;
}

/** The exact data execute() sends. Every kind of write has its entry here, and in `WRITTEN` below. */
export type WritePayload =
  | { kind: 'inquiry.create'; body: InquiryWrite }
  | { kind: 'process.reply'; body: ProcessFeedWrite }
  | {
      kind: 'conference.attendance';
      conferenceId: number;
      ownerId: number;
      body: SetAttendanceRequest;
    }
  | { kind: 'conference.vote'; body: ConferenceVoteWrite };

export type WriteKind = WritePayload['kind'];

/** The parts of a plan that do not depend on its kind. */
interface PlanParts {
  /** Short lines a person reads before agreeing to the write. */
  summary: string[];
  /** Every request execute() will make, in order. Ids that only exist later are shown in braces. */
  requests: PlannedRequest[];
  attachments: Attachment[];
  preparedAt: string;
  /**
   * The account whose session prepared the plan. execute() sends it only while that account is logged in.
   * null: no account was known when it was prepared.
   */
  accountId: number | null;
}

/** A plan for each kind of payload: `kind` and `payload.kind` always agree. */
export type PlanFor<P extends { kind: string }> = {
  [K in P['kind']]: PlanParts & { kind: K; payload: Extract<P, { kind: K }> };
}[P['kind']];

export type WritePlan = PlanFor<WritePayload>;

/** The plan of one kind of write: what its prepare* method returns and its execute function takes. */
export type PlanOf<K extends WriteKind> = PlanFor<Extract<WritePayload, { kind: K }>>;

export type WriteState = 'done' | 'not-sent' | 'unknown';

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  /**
   * The HTTP status of the failure, where there was one. `HTTP_ERROR` alone does not say whether the portal refused
   * the request (a 4xx) or was out of order (a 5xx).
   */
  status?: number;
  /** Seconds to wait before trying again; set on `RATE_LIMITED` when the portal says so. */
  retryAfter?: number;
  /**
   * What was thrown, so that a caller can tell what kind of failure it was (a refused login, a locked keychain) beyond
   * `code`. It is NOT enumerable and never serialised: `JSON.stringify`, `structuredClone` and a spread leave it out,
   * because it can hold request details such as signed storage links. Do not log or display it.
   */
  readonly cause?: unknown;
}

interface ResultParts {
  kind: WriteKind;
  /**
   * Things to know that do not change the state, such as attachments that could not be linked, or file
   * records that exist on the portal without belonging to anything.
   */
  warnings: string[];
}

/** The write was applied. */
export interface WriteDone extends ResultParts {
  state: 'done';
  id?: number;
  readBack?: unknown;
}

/**
 * The write itself was not applied, so preparing it again and executing the new plan will not duplicate it (the
 * plan object that was executed cannot be executed a second time: a plan runs at most once). Side effects such as
 * uploaded file records are listed in `warnings`.
 */
export interface WriteNotSent extends ResultParts {
  state: 'not-sent';
  error: ErrorInfo;
}

/** The write may have been applied. Look at `check` before retrying. */
export interface WriteUnknown extends ResultParts {
  state: 'unknown';
  error: ErrorInfo;
  /** What to look at before retrying. */
  check: string;
  id?: number;
  readBack?: unknown;
}

export type WriteResult = WriteDone | WriteNotSent | WriteUnknown;

export interface PlanView {
  kind: WriteKind;
  summary: string[];
  requests: PlannedRequest[];
  attachments: Omit<Attachment, 'bytes'>[];
  preparedAt: string;
}

/** The plan as JSON-safe data: attachments without their bytes. A deep copy, so editing it changes nothing in the plan. */
export function describePlan(plan: WritePlan): PlanView {
  return structuredClone({
    kind: plan.kind,
    summary: plan.summary,
    requests: plan.requests,
    attachments: plan.attachments.map(({ bytes: _bytes, ...rest }) => rest),
    preparedAt: plan.preparedAt,
  });
}

export function errorInfo(e: unknown): ErrorInfo {
  const info: ErrorInfo = isFaciliooError(e)
    ? {
        code: e.code,
        message: e.message,
        ...(e.status !== undefined && { status: e.status }),
        ...(e.retryAfter !== undefined && { retryAfter: e.retryAfter }),
      }
    : { code: 'UNEXPECTED', message: e instanceof Error ? e.message : String(e) };
  // Not enumerable: it must never reach JSON, a clone or a log line.
  Object.defineProperty(info, 'cause', { value: e, enumerable: false });
  return info;
}

/** A failure before the request that creates or changes something: the write was not applied. */
export function notSent(plan: WritePlan, e: unknown, warnings: string[] = []): WriteNotSent {
  return { kind: plan.kind, state: 'not-sent', warnings, error: errorInfo(e) };
}

/**
 * Whether a failed request that creates or changes something may nevertheless have changed the portal. Only
 * a refusal is safe to take at its word: a status from 400 to 499 other than 408 (which says nothing about
 * what the server did), and an error the transport raised before the request left (a failed session refresh
 * after a 401). Everything else may have been applied: no response, no status, a 408, any 5xx (a 500 can
 * come after the row was saved), and any status that is no refusal at all (a 1xx or 3xx is not an answer to
 * the request).
 */
export function mayHaveApplied(e: unknown): boolean {
  if (requestNotSent(e)) return false;
  if (!isFaciliooError(e) || e.code === 'NETWORK' || e.status === undefined) return true;
  const refused = e.status >= 400 && e.status <= 499 && e.status !== 408;
  return !refused;
}

/** A failure of the request that creates or changes something. */
export function failedSend(
  plan: WritePlan,
  e: unknown,
  check: string,
  warnings: string[] = [],
): WriteNotSent | WriteUnknown {
  return mayHaveApplied(e)
    ? { kind: plan.kind, state: 'unknown', warnings, check, error: errorInfo(e) }
    : { kind: plan.kind, state: 'not-sent', warnings, error: errorInfo(e) };
}

/** The client's clock may run ahead of the portal's, so a time to look from starts a little before the plan was made. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * The time from which a check hint tells someone to look for what a write may have created: a little before
 * the plan was prepared. A plan whose time cannot be read still gives a hint, because this runs after the
 * request may have been sent, so it must not throw.
 */
export function lookFrom(preparedAt: string): string {
  const from = new Date(Date.parse(preparedAt) - CLOCK_SKEW_MS);
  return Number.isNaN(from.getTime()) ? preparedAt : from.toISOString();
}

/**
 * A text the portal supplied, made fit for one line of a summary: line breaks, tabs and other control
 * characters (also the Unicode line and paragraph separators) become spaces, so it cannot start a line of its
 * own, and the ends are trimmed. The bidirectional controls (U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069)
 * become spaces too, so a text cannot reorder what is shown around it; other format characters, such as the
 * soft hyphen and the joiners of emoji sequences, are kept. `fallback` when nothing is left. Not for the text the person wrote: that is
 * shown as it is.
 *
 * Internal (not exported from the index). Not the CLI's `oneLine` (output.ts), which means something else: every run of white
 * space becomes one space and format characters are not touched, for a table cell or a line of a report.
 */
export function summaryText(text: string | null | undefined, fallback = ''): string {
  const flat = (typeof text === 'string' ? text : '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, ' ')
    .trim();
  return flat || fallback;
}

/** What every plan records when it is prepared: the time, and the account of the session that made it. */
export async function stampPlan(c: Ctx): Promise<Pick<PlanParts, 'preparedAt' | 'accountId'>> {
  return { preparedAt: c.now().toISOString(), accountId: await c.client.auth.accountId() };
}

/** The id of a created object, if the server sent one that is safe to put into a request path. */
export function idOf(value: unknown): number | undefined {
  const id = (value as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 ? id : undefined;
}

/** Line endings and Unicode normalisation do not count as a difference when a written text is read back. */
const normalise = (v: unknown) =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').normalize('NFC').trim() : v;

/** What a written object is called in messages. Every kind of write needs an entry. */
const WRITTEN: Record<WriteKind, string> = {
  'inquiry.create': 'inquiry',
  'process.reply': 'process feed entry',
  'conference.attendance': 'attendance',
  'conference.vote': 'vote',
};

/**
 * Reads the written object back and compares the fields that were written. `id` is the id the portal gave the
 * written object; an object the portal gave none (an attendance is addressed by its owner) has none here.
 */
export async function verify<T>(
  plan: WritePlan,
  id: number | undefined,
  warnings: string[],
  read: () => Promise<T>,
  fields: (readBack: T) => [name: string, got: unknown, want: unknown][],
  check: string,
): Promise<WriteResult> {
  const written = `${WRITTEN[plan.kind]}${id === undefined ? '' : ` ${id}`}`;
  let readBack: T;
  try {
    readBack = await read();
  } catch (e) {
    return {
      kind: plan.kind,
      state: 'done',
      ...(id !== undefined && { id }),
      warnings: [
        ...warnings,
        `${written} was written, but reading it back failed: ${errorInfo(e).message}`,
      ],
    };
  }
  for (const [name, got, want] of fields(readBack)) {
    if (normalise(got) !== normalise(want)) {
      return {
        kind: plan.kind,
        state: 'unknown',
        ...(id !== undefined && { id }),
        readBack,
        warnings,
        check,
        error: {
          code: 'HTTP_ERROR',
          message: `read-back: ${name} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`,
        },
      };
    }
  }
  return { kind: plan.kind, state: 'done', ...(id !== undefined && { id }), readBack, warnings };
}
