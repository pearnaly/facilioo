import { isFaciliooError, type FaciliooClient, type NoticeRead } from '@pearnaly/facilioo';
import { htmlToText, newestFirst, oneLine } from '../output.js';
import { collectDocuments } from '../sync/collect.js';
import { ownFeedEntry, type OwnAccount } from './own.js';

export const DEFAULT_LOOKBACK_DAYS = 30;

/**
 * How long before the remembered time a later run starts to search. A change that was saved while the previous run was
 * searching, or that carries the time of a portal clock that is behind this PC's, would otherwise fall between two runs. The
 * price is that an entry can show twice.
 */
export const OVERLAP_MINUTES = 5;

export type InboxKey = 'documents' | 'notices' | 'feed' | 'conferences' | 'appointments';

export interface InboxEntry {
  id: number;
  /** What the entry is sorted and shown by: a document's last change (else its creation), a notice's or feed entry's creation, a meeting's date. */
  date: string | null;
  title: string;
  /** Where it belongs: a document's group path, or the process of a feed entry. */
  context?: string;
  /** Documents only: the date of the document itself, which `date` (when it was last changed, or else created) is not. */
  documentDate?: string | null;
}

export interface InboxSection {
  key: InboxKey;
  label: string;
  /** false: the portal does not offer this module (the API answered 403). */
  available: boolean;
  entries: InboxEntry[];
  /**
   * The process feed only: how many of its entries the account wrote itself (see ownFeedEntry) and are left out of `entries`.
   * 0 when none was; the other sections have no such field.
   */
  own?: number;
}

export interface Inbox {
  since: string;
  until: string;
  sections: InboxSection[];
}

export function defaultSince(now: Date): string {
  return new Date(now.getTime() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Where a run searches from: five minutes (OVERLAP_MINUTES) before the time the last run stored, but never later than
 * `now`, the start of this run, which also caps a stored time that lies in the future (a clock that was wrong). Without
 * a stored time, the last 30 days (no overlap). `--since` is not passed through this: it is exactly what was typed.
 */
export function inboxSince(remembered: string | undefined, now: Date): string {
  if (remembered === undefined) return defaultSince(now);
  return new Date(
    Math.min(Date.parse(remembered) - OVERLAP_MINUTES * 60_000, now.getTime()),
  ).toISOString();
}

/** An entry with the text the portal wrote made one line (whole: nothing is cut here), and `fallback` for a title that is empty. */
function entry(
  id: number,
  date: string | null | undefined,
  title: string | null | undefined,
  fallback: string,
  context?: string,
): InboxEntry {
  const where = oneLine(context);
  return {
    id,
    date: date ?? null,
    title: oneLine(title) || fallback,
    ...(where ? { context: where } : {}),
  };
}

/**
 * Whether the notice was created, or last changed, at or after `since` (the rule of the API's own `changedSince`), comparing
 * moments. A date that is missing or cannot be read does not match.
 */
function changedOnOrAfter(n: Pick<NoticeRead, 'created' | 'lastModified'>, since: number): boolean {
  return [n.created, n.lastModified].some(
    (date) => typeof date === 'string' && Date.parse(date) >= since,
  );
}

/**
 * One section. `first` is its first request: a 403 on that one, and only on that one, means that the portal does not
 * offer the module, and the section is not available. Any other failure, and a 403 on a later request of the section, is
 * thrown. An id that comes twice is listed once, as the first record has it.
 */
async function section<T>(
  key: InboxKey,
  label: string,
  first: () => Promise<T>,
  entries: (found: T) => InboxEntry[] | Promise<InboxEntry[]>,
): Promise<InboxSection> {
  let found: T;
  try {
    found = await first();
  } catch (e) {
    if (isFaciliooError(e, 'FORBIDDEN')) return { key, label, available: false, entries: [] };
    throw e;
  }
  const seen = new Set<number>();
  const unique: InboxEntry[] = [];
  for (const e of await entries(found)) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    unique.push(e);
  }
  return {
    key,
    label,
    available: true,
    entries: unique.sort((a, b) => newestFirst(a.date, b.date)),
  };
}

/**
 * Who the account is, for telling its own entries apart: the account alone (`GET /api/accounts/myself`), not its party, which
 * is not needed here and which a portal may refuse. undefined when the portal does not say (403, 404), in which case nothing
 * can be told apart and everything is shown. Any other failure (a login that is gone, the network, a portal error) is thrown,
 * like a failure of any other request of the inbox.
 */
async function ownAccount(c: FaciliooClient): Promise<OwnAccount | undefined> {
  try {
    return await c.myAccount();
  } catch (e) {
    if (isFaciliooError(e, 'FORBIDDEN') || isFaciliooError(e, 'NOT_FOUND')) return undefined;
    throw e;
  }
}

/**
 * The process feed, without the entries that the account wrote itself (they are what it already knows), and with their number
 * in `own`. An entry that the portal sends twice is one, the first record. The account is asked for only when the search found
 * an entry, so an empty feed costs nothing and does not depend on whether the portal answers for the account.
 */
async function feedSection(c: FaciliooClient, changedSince: string): Promise<InboxSection> {
  let own = 0;
  const feed = await section(
    'feed',
    'Process feed',
    () => c.processes.searchFeeds({ changedSince }),
    async (found) => {
      const seen = new Set<number>();
      const once = found.filter((f) => !seen.has(f.id) && seen.add(f.id));
      const me = once.length === 0 ? undefined : await ownAccount(c);
      const shown = me === undefined ? once : once.filter((f) => !ownFeedEntry(f, me));
      own = once.length - shown.length;
      return shown.map((f) =>
        entry(f.id, f.created, htmlToText(f.text), `feed entry ${f.id}`, `process ${f.processId}`),
      );
    },
  );
  return { ...feed, own };
}

/**
 * What changed since `since`, through the API's changedSince searches. A section whose first request the portal refuses
 * (403) is reported as not available. Any other failure fails the whole call, so that nothing is taken for seen: the sections
 * run side by side, and the call waits for all of them before it throws, so that no request is left running behind a failure
 * and the error that is reported is the first failing section's, not whichever answered first.
 *
 * The text is whole, on one line (no length cut: that is for the text output), and `since` and `until` are in the one format
 * that is stored (`toISOString()`). A document is listed by when it was last changed, else created, and carries its own date.
 */
export async function collectInbox(
  c: FaciliooClient,
  since: string,
  until: string,
): Promise<Inbox> {
  const changedSince = new Date(since).toISOString();
  const changedAt = Date.parse(changedSince);
  const settled = await Promise.allSettled([
    section(
      'documents',
      'Documents',
      () => c.properties.list(),
      async (properties) =>
        (await collectDocuments(c, { changedSince }, { properties })).documents.map((d) => ({
          ...entry(
            d.doc.fileId,
            d.doc.lastModified ?? d.doc.created,
            d.doc.title,
            `file ${d.doc.fileId}`,
            d.groupPath.map((step) => step.name).join(' / '),
          ),
          documentDate: d.doc.date ?? null,
        })),
    ),
    // The portal fails a notice search that has changedSince (HTTP 500, design 2.7), so all notices are fetched and the ones
    // that changed are picked here. A 403 on this first request still means that the portal has no notices module.
    section(
      'notices',
      'Notices',
      () => c.notices.search({}),
      (found) =>
        found
          .filter((n) => changedOnOrAfter(n, changedAt))
          .map((n) => entry(n.id, n.created, n.subject, `notice ${n.id}`)),
    ),
    feedSection(c, changedSince),
    section(
      'conferences',
      "Owners' meetings",
      () => c.conferences.search({ changedSince }),
      (found) => found.map((x) => entry(x.id, x.date, x.title, `meeting ${x.id}`)),
    ),
    section(
      'appointments',
      'Appointment requests',
      () => c.workOrders.searchAppointments({ changedSince }),
      (found) => found.map((a) => entry(a.id, a.created, a.message, `request ${a.id}`)),
    ),
  ]);
  const sections: InboxSection[] = [];
  for (const result of settled) {
    if (result.status === 'rejected') throw result.reason;
    sections.push(result.value);
  }
  return { since: changedSince, until: new Date(until).toISOString(), sections };
}
