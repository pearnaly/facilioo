import {
  isFaciliooError,
  type ConferenceRead,
  type FileRead,
  type InquiryRead,
  type NoticeRead,
  type ProcessRead,
  type PropertyRead,
  type ResolutionRead,
  type UnitRead,
  type WorkOrderAppointmentRequestRead,
} from '@pearnaly/facilioo';
import { CliError, EXIT, hintFor, messageOf, type ExitCode } from '../errors.js';
import { HIDDEN } from '../hidden-text.js';
import type { Inbox } from '../inbox/collect.js';
import { dateTime, day, label, READ_STATUS } from '../output.js';
import { documentDate, type CollectedDocument } from '../sync/collect.js';
import type { SyncAction, SyncProblem, SyncReport } from '../sync/run.js';

/** What the assistant is told to do when the login is gone: only the user can renew it. */
export const LOGIN_WORDING =
  'Ask the user to run "facilioo login" in a terminal. Never ask for the password.';

/** The most entries of one list in an answer; the answer says how many more there are. */
export const MAX_LISTED = 200;
/** The most entries of one inbox section, and the most characters of one title in it. */
export const MAX_INBOX_ENTRIES = 100;
export const MAX_TITLE = 300;
/** The most feed entries of a process (the newest ones), and the most characters of the text of one. */
export const MAX_FEED_ENTRIES = 50;
export const MAX_FEED_TEXT = 4000;
/** The most bytes of a result (serialised JSON): a larger one is refused, and the assistant told to narrow the request. */
export const MAX_RESULT_BYTES = 100_000;

/**
 * `text` without the characters that cannot be seen (HIDDEN, in hidden-text.ts), and with U+FFFD for each lone surrogate: JSON writes one as a
 * 6-byte escape, which is not text either. The lone surrogates go first: taking out a hidden character between two halves must
 * not make a pair of them.
 */
export const cleanText = (text: string): string => text.toWellFormed().replace(HIDDEN, '');

/**
 * The keys of an object, cleaned. A key that is the same as another key once it is cleaned would take that one's value away;
 * the later of the two gets a visible suffix instead (` (2)`, ` (3)`, the first that is not taken), so that no value is lost
 * and no key keeps a character that cannot be seen. A key that needs no cleaning is never the one that gives way.
 */
function cleanKeys(entries: [string, unknown][]): [string, unknown][] {
  const taken = new Set(entries.map(([name]) => name).filter((name) => cleanText(name) === name));
  return entries.map(([name, value]) => {
    const cleaned = cleanText(name);
    if (cleaned === name) return [name, value];
    let key = cleaned;
    for (let n = 2; taken.has(key); n++) key = `${cleaned} (${n})`;
    taken.add(key);
    return [key, value];
  });
}

/** A result as the assistant gets it: compact JSON, every string and every key cleaned. */
export function resultText(data: unknown): string {
  return (
    JSON.stringify(data, (_key, value: unknown) => {
      if (typeof value === 'string') return cleanText(value);
      if (value !== null && typeof value === 'object' && !Array.isArray(value))
        return Object.fromEntries(cleanKeys(Object.entries(value)));
      return value;
    }) ?? 'null'
  );
}

/** What the assistant is told when a result is too large and the tool has no parameter to ask for less. */
const NO_NARROWING =
  'this tool has no parameter that narrows its result; api_get with PageSize (and PageNumber) in query can ask the portal for a part of it';

export interface Fit {
  /** What the assistant is told to do when the result is refused for its size, in the words of the parameters this tool has. */
  narrow?: string;
  /**
   * A smaller version of the result, or undefined when there is none. For a tool that has changed something already: its
   * result is then made smaller until it fits, and never refused, so that the assistant does not lose what was done.
   */
  trim?: (result: unknown) => unknown;
}

/**
 * The text of a result: {@link resultText}, made smaller by `how.trim` as often as it takes to be at most
 * {@link MAX_RESULT_BYTES}. A result that is still larger is a CliError that says how to ask for less.
 */
export function resultThatFits(data: unknown, how: Fit = {}): string {
  let current = data;
  let text = resultText(current);
  while (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES && how.trim) {
    const smaller = how.trim(current);
    if (smaller === undefined) break;
    current = smaller;
    text = resultText(current);
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_RESULT_BYTES) {
    throw new CliError(
      `the result is too large (${bytes} bytes; the limit is ${MAX_RESULT_BYTES})`,
      EXIT.USAGE,
      { hint: how.narrow ?? NO_NARROWING },
    );
  }
  return text;
}

/** `text` cut to `max` characters (code points), with an ellipsis in the last place when it was cut. */
export function cut(text: string, max: number): string {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
}

/** The name of an exit code, as the CLI documents it: LOGIN, UNREACHABLE, REFUSED, USAGE, WRITE_UNKNOWN, BUG. */
export const exitName = (code: ExitCode): string =>
  Object.entries(EXIT).find(([, value]) => value === code)?.[0] ?? 'ERROR';

/**
 * What a failed tool tells the assistant: the code, the message, and what to do. A session that is missing or cannot be renewed
 * is for the user to fix in a terminal, and the assistant is told never to ask for the password. The error's own hint stays in
 * that text too (it can say that a remembered password could not be deleted, or that another account was logged in). Never
 * the cause of an error: it can hold signed download links.
 */
export function mcpErrorText(e: unknown): string {
  return cleanText(errorText(e));
}

function errorText(e: unknown): string {
  const message = messageOf(e);
  const code = isFaciliooError(e) ? e.code : e instanceof CliError ? exitName(e.exitCode) : 'ERROR';
  const hint = hintFor(e);
  if (
    isFaciliooError(e, 'AUTH_REQUIRED') ||
    isFaciliooError(e, 'AUTH_FAILED') ||
    (e instanceof CliError && e.exitCode === EXIT.LOGIN)
  ) {
    return `${code}: ${message}. ${hint ? `${hint}. ` : ''}${LOGIN_WORDING}`;
  }
  if (isFaciliooError(e, 'FORBIDDEN'))
    return `${code}: ${message}. Not available on this portal or for this account.`;
  return `${code}: ${message}${hint ? ` (${hint})` : ''}`;
}

/** A day (YYYY-MM-DD) in the portal's time zone, or null for what is no date. */
export const onDay = (iso: string | null | undefined): string | null => day(iso) || null;
/** A day and a time (YYYY-MM-DD HH:MM) in the portal's time zone, or null for what is no date. */
export const atTime = (iso: string | null | undefined): string | null => dateTime(iso) || null;

export const fmtProperty = (p: PropertyRead) => ({
  id: p.id,
  name: p.name ?? null,
  address:
    [p.fullStreet, [p.zipCode, p.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') ||
    null,
  units: p.unitsCount ?? null,
});

export const fmtUnit = (u: UnitRead) => ({
  id: u.id,
  number: u.number ?? null,
  position: u.position ?? null,
  squareMeters: u.squareMeters ?? null,
});

export const fmtDocument = (d: CollectedDocument) => ({
  fileId: d.doc.fileId,
  documentId: d.doc.id,
  title: d.doc.title ?? null,
  date: onDay(documentDate(d)),
  group: d.groupPath.map((s) => s.name).join(' / '),
  propertyId: d.property?.id ?? null,
  unitId: d.unitId ?? null,
});

export const fmtNotice = (n: NoticeRead) => ({
  id: n.id,
  date: onDay(n.created),
  subject: n.subject ?? null,
});

export const fmtProcess = (p: ProcessRead) => ({
  id: p.id,
  number: p.fullyQualifiedNumber ?? p.number ?? null,
  subject: p.subject ?? null,
  finished: p.isFinished ?? false,
  created: onDay(p.created),
});

export const fmtInquiry = (i: InquiryRead) => ({
  id: i.id,
  created: onDay(i.created),
  subject: i.subject ?? null,
  status: label(READ_STATUS, i.readStatus) || null,
  processId: i.associatedProcessId ?? null,
});

export const fmtConference = (c: ConferenceRead) => ({
  id: c.id,
  title: c.title ?? null,
  date: atTime(c.date),
  location: [c.location, c.room].filter(Boolean).join(', ') || null,
  completed: c.completed ?? false,
});

export const fmtResolution = (r: ResolutionRead) => ({
  id: r.id,
  number: r.collectionNumber ?? r.number ?? null,
  title: r.title ?? null,
  date: onDay(r.date),
});

export const fmtFile = (f: FileRead) => ({ fileId: f.id, name: f.originalFilename ?? null });

export const fmtAppointment = (a: WorkOrderAppointmentRequestRead) => ({
  id: a.id,
  created: onDay(a.created),
  message: a.message ?? null,
  finished: a.isFinished ?? false,
});

/** The inbox for the assistant: times in the portal's time zone, the date of a document as a day. */
export function fmtInbox(inbox: Inbox) {
  return {
    since: atTime(inbox.since),
    until: atTime(inbox.until),
    sections: inbox.sections.map((s) => ({
      key: s.key,
      label: s.label,
      available: s.available,
      ...(s.own !== undefined ? { own: s.own } : {}),
      entries: s.entries.slice(0, MAX_INBOX_ENTRIES).map((e) => ({
        id: e.id,
        date: atTime(e.date),
        title: cut(e.title, MAX_TITLE),
        ...(e.context !== undefined ? { context: e.context } : {}),
        ...(e.documentDate !== undefined ? { documentDate: onDay(e.documentDate) } : {}),
      })),
      more: Math.max(0, s.entries.length - MAX_INBOX_ENTRIES),
    })),
  };
}

export type SyncResult = ReturnType<typeof fmtSyncReport>;

/**
 * A sync result with its lists cut in half, for a result that is too large: first the changes, then the unreadable folders,
 * then the files without the mark of the web, and the errors last, which are what the assistant most needs to act on. The count
 * of what is left out grows by what was cut (moreChanges, moreUnreadable, moreUnmarked, moreErrors). undefined when every list
 * is empty already.
 */
export function trimSyncResult(result: SyncResult): SyncResult | undefined {
  for (const [list, more] of [
    ['changes', 'moreChanges'],
    ['unreadable', 'moreUnreadable'],
    ['unmarked', 'moreUnmarked'],
    ['errors', 'moreErrors'],
  ] as const) {
    const items = result[list] ?? [];
    if (items.length === 0) continue;
    const keep = Math.floor(items.length / 2);
    return {
      ...result,
      [list]: items.slice(0, keep),
      [more]: (result[more] ?? 0) + items.length - keep,
    } as SyncResult;
  }
  return undefined;
}

const SYNC_ACTIONS: SyncAction[] = ['new', 'collision', 'present', 'known'];

/** A problem of a sync with the code as the name of its exit code. */
const named = (problem: SyncProblem) => ({ ...problem, code: exitName(problem.code) });

/**
 * A sync for the assistant: what it counted, what changed (new, under a new name, or already present: not what an earlier
 * run knew), what failed, and why it ended early. Lists are cut at {@link MAX_LISTED} with the number of the others. The code
 * of a problem (`stopped`, `stateError`) is the name of the exit code, as in an error (`UNREACHABLE`, not 2).
 */
export function fmtSyncReport(report: SyncReport) {
  const counts = Object.fromEntries(
    SYNC_ACTIONS.map((k) => [k, report.items.filter((i) => i.action === k).length]),
  );
  const changes = report.items.filter((i) => i.action !== 'known');
  const stopped = report.stopped
    ? {
        ...named(report.stopped),
        // A login that is gone is for the user to renew; the assistant is told what to say, and never to ask for the password.
        ...(report.stopped.code === EXIT.LOGIN
          ? { hint: `${report.stopped.hint ? `${report.stopped.hint}. ` : ''}${LOGIN_WORDING}` }
          : {}),
      }
    : undefined;
  return {
    dryRun: report.dryRun,
    counts,
    changes: changes.slice(0, MAX_LISTED),
    moreChanges: Math.max(0, changes.length - MAX_LISTED),
    errors: report.errors.slice(0, MAX_LISTED),
    moreErrors: Math.max(0, report.errors.length - MAX_LISTED),
    unreadable: report.unreadable.slice(0, MAX_LISTED),
    moreUnreadable: Math.max(0, report.unreadable.length - MAX_LISTED),
    leftovers: report.leftovers.count,
    ...(report.warnings?.length ? { warnings: report.warnings.slice(0, MAX_LISTED) } : {}),
    // Present only when there is one (like warnings): every file that was written without the mark of the web, which a
    // warning names ten of at most.
    ...(report.unmarked?.length
      ? {
          unmarked: report.unmarked.slice(0, MAX_LISTED),
          moreUnmarked: Math.max(0, report.unmarked.length - MAX_LISTED),
        }
      : {}),
    ...(stopped ? { stopped } : {}),
    ...(report.stateError ? { stateError: named(report.stateError) } : {}),
  };
}
