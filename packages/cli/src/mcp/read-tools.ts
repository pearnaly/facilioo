import { join, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isFaciliooError, type AttendanceRead } from '@pearnaly/facilioo';
import { z } from 'zod';
import { unitsInProperty } from '../account-units.js';
import { lastSeen, rememberInboxTime } from '../commands/inbox.js';
import { CliError, EXIT, messageOf, hintFor, indented } from '../errors.js';
import { FileTypeLookup } from '../file-types.js';
import { collectInbox, inboxSince } from '../inbox/collect.js';
import {
  ATTENDANCE_LABEL,
  byCreated,
  byCreatedOldestFirst,
  htmlToText,
  label,
  newestFirst,
} from '../output.js';
import { saveDownload } from '../save-download.js';
import { parseDate } from '../session.js';
import { orEmpty } from '../sub-list.js';
import { collectDocuments, documentDate, groupPathOf, indexGroups } from '../sync/collect.js';
import { loadMapping } from '../sync/layout.js';
import { runSync } from '../sync/run.js';
import { statePath } from '../sync/state.js';
import {
  atTime,
  MAX_FEED_ENTRIES,
  MAX_FEED_TEXT,
  fmtAppointment,
  fmtConference,
  fmtDocument,
  fmtFile,
  fmtInbox,
  fmtInquiry,
  fmtNotice,
  fmtProcess,
  fmtProperty,
  cut,
  fmtResolution,
  fmtSyncReport,
  fmtUnit,
  resultThatFits,
  trimSyncResult,
  type SyncResult,
} from './format.js';
import { allowedRoots, CONFIGURE_SYNC_OUT, downloadsFolder, writeGuard } from './places.js';
import { addTool, LOCAL_WRITE, READ_ONLY, type Current, type McpSession } from './server.js';

const id = z.number().int().positive();
const isRealDay = (value: string): boolean => {
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
};
/** A day the calendar has. It means midnight in the portal's time zone, Europe/Berlin, like `--since` of the CLI. */
const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine(isRealDay, 'expected a day that exists, as YYYY-MM-DD');
const noArgs = z.object({}).strict();

/**
 * What the assistant is told to do when a result is refused for its size, in the parameters of each tool. A tool that is not
 * listed has no parameter that narrows its result (the answer says so).
 */
const NARROW: Record<string, string> = {
  list_units: 'pass property_id',
  list_documents: 'use property_id, unit_id, group or since, or a smaller limit',
  list_processes: 'pass open_only: true',
  list_resolutions: 'pass property_id',
  consumptions: 'pass meter_id, or ask for another kind',
  get_process:
    'ask for the feed with api_get on /api/processes/<id>/feed, with PageSize and PageNumber in query',
  api_get: 'put PageSize (and PageNumber) into query, to ask the portal for a part',
  inbox: 'use since with a later date (mark_seen works only without it)',
};

export function registerReadTools(server: McpServer, session: McpSession): void {
  const deps = session.deps;
  const read = <T extends z.ZodObject>(
    name: string,
    description: string,
    schema: T,
    run: (args: z.output<T>, cur: Current) => Promise<unknown>,
  ) =>
    addTool(server, session, {
      name,
      description,
      schema,
      annotations: READ_ONLY,
      run,
      ...(NARROW[name] ? { narrow: NARROW[name] } : {}),
    });

  read(
    'whoami',
    'The logged-in account, its party and the profile in use.',
    noArgs,
    async (_a, { client, profile }) => {
      const me = await client.me();
      return {
        profile,
        account: {
          id: me.account.id,
          email: me.account.email ?? null,
          name: me.account.fullName ?? null,
        },
        party: { id: me.party.id, name: me.party.fullName ?? null },
      };
    },
  );

  read('list_properties', 'Properties of the account.', noArgs, async (_a, { client }) =>
    (await client.properties.list()).map(fmtProperty),
  );

  read(
    'list_units',
    "The account's own units, or with property_id only its own units in that property.",
    z.object({ property_id: id.optional() }).strict(),
    async (a, { client }) => {
      const units =
        a.property_id !== undefined
          ? await unitsInProperty(client, a.property_id)
          : await client.units.list();
      // A property that the account does not have is a mistake of the caller, not an empty list.
      if (units === undefined) {
        throw new CliError(`no property ${a.property_id} in this account`, EXIT.USAGE, {
          hint: 'list the properties with list_properties',
        });
      }
      return units.map(fmtUnit);
    },
  );

  read(
    'list_document_groups',
    'Document groups (folders) with their full path.',
    noArgs,
    async (_a, { client }) => {
      const groups = await client.documents.groups();
      const byId = indexGroups(groups);
      return groups
        .filter((g) => !g.isHidden)
        .map((g) => ({
          id: g.id,
          path: groupPathOf(groups, g.id, byId)
            .map((s) => s.name)
            .join(' / '),
        }));
    },
  );

  read(
    'list_documents',
    'Documents, newest first, with total the number of matches before limit. Filter by property, unit, group (id or name; includes the groups below it) or change date (since, YYYY-MM-DD, midnight in Europe/Berlin). Dates are in Europe/Berlin.',
    z
      .object({
        property_id: id.optional(),
        unit_id: id.optional(),
        group: z.string().optional(),
        since: isoDay.optional(),
        limit: z.number().int().min(1).max(500).default(100),
      })
      .strict(),
    async (a, { client }) => {
      const { documents, unmatched } = await collectDocuments(client, {
        ...(a.property_id !== undefined ? { propertyId: a.property_id } : {}),
        ...(a.unit_id !== undefined ? { unitId: a.unit_id } : {}),
        ...(a.since !== undefined ? { changedSince: parseDate(a.since) } : {}),
      });
      // A property or a unit that the account does not have is a mistake of the caller, not an empty list.
      if (unmatched.propertyId !== undefined) {
        throw new CliError(`no property ${unmatched.propertyId} in this account`, EXIT.USAGE, {
          hint: 'list the properties with list_properties',
        });
      }
      if (unmatched.unitId !== undefined) {
        throw new CliError(
          a.property_id !== undefined
            ? `no unit ${unmatched.unitId} in property ${a.property_id}`
            : `no unit ${unmatched.unitId} in this account`,
          EXIT.USAGE,
          {
            hint:
              a.property_id !== undefined
                ? `list the units with list_units and property_id ${a.property_id}`
                : 'list the units with list_units',
          },
        );
      }
      const wanted = a.group?.toLowerCase();
      const list = (
        wanted
          ? documents.filter((d) =>
              d.groupPath.some((s) => String(s.id) === wanted || s.name.toLowerCase() === wanted),
            )
          : documents
      ).sort((x, y) => newestFirst(documentDate(x), documentDate(y)));
      return { total: list.length, documents: list.slice(0, a.limit).map(fmtDocument) };
    },
  );

  read('list_notices', 'Notices (Aushänge), newest first.', noArgs, async (_a, { client }) =>
    (await client.notices.list()).sort(byCreated).map(fmtNotice),
  );

  read(
    'get_notice',
    'One notice with its text and files.',
    z.object({ id }).strict(),
    async (a, { client }) => {
      const [n, files] = await Promise.all([
        client.notices.get(a.id),
        orEmpty(client.notices.files(a.id)),
      ]);
      return { ...fmtNotice(n), text: htmlToText(n.content), files: files.map(fmtFile) };
    },
  );

  read(
    'list_processes',
    'Processes (Vorgänge), newest first.',
    z.object({ open_only: z.boolean().default(false) }).strict(),
    async (a, { client }) =>
      (await client.processes.list())
        .filter((p) => !a.open_only || !p.isFinished)
        .sort(byCreated)
        .map(fmtProcess),
  );

  read(
    'get_process',
    `One process with its report, the newest ${MAX_FEED_ENTRIES} entries of its feed (oldest of them first; moreFeed counts the older ones, and a text is cut at ${MAX_FEED_TEXT} characters) and its files.`,
    z.object({ id }).strict(),
    async (a, { client }) => {
      const [p, feed, files] = await Promise.all([
        client.processes.get(a.id),
        client.processes.feed(a.id),
        orEmpty(client.processes.files(a.id)),
      ]);
      const oldestFirst = feed.slice().sort(byCreatedOldestFirst);
      const newest = oldestFirst.slice(-MAX_FEED_ENTRIES);
      return {
        ...fmtProcess(p),
        report: htmlToText(p.report) || null,
        feed: newest.map((f) => ({
          id: f.id,
          date: atTime(f.created),
          text: cut(htmlToText(f.text), MAX_FEED_TEXT),
        })),
        moreFeed: oldestFirst.length - newest.length,
        files: files.map(fmtFile),
      };
    },
  );

  read(
    'list_inquiries',
    'Inquiries (Anfragen) the account sent, newest first.',
    noArgs,
    async (_a, { client }) => (await client.inquiries.list()).sort(byCreated).map(fmtInquiry),
  );

  read(
    'get_inquiry',
    'One inquiry with its text, the answer and the attachments.',
    z.object({ id }).strict(),
    async (a, { client }) => {
      const [i, attachments, responseAttachments] = await Promise.all([
        client.inquiries.get(a.id),
        orEmpty(client.inquiries.attachments(a.id)),
        orEmpty(client.inquiries.responseAttachments(a.id)),
      ]);
      return {
        ...fmtInquiry(i),
        text: htmlToText(i.report),
        answer: htmlToText(i.completionResponse) || null,
        rejection: htmlToText(i.rejectionResponse) || null,
        attachments: attachments.map(fmtFile),
        responseAttachments: responseAttachments.map(fmtFile),
      };
    },
  );

  read(
    'list_inquiry_categories',
    'Categories for a new inquiry (category_id of preview_create_inquiry).',
    noArgs,
    async (_a, { client }) =>
      (await client.inquiries.categories()).map((c) => ({
        id: c.id,
        name: c.name ?? null,
        standard: c.isStandard ?? false,
      })),
  );

  read('list_conferences', "Owners' meetings, newest first.", noArgs, async (_a, { client }) =>
    (await client.conferences.list())
      .sort((a, b) => newestFirst(a.date, b.date))
      .map(fmtConference),
  );

  read(
    'get_conference',
    "One owners' meeting with its agenda, its resolutions (with their options) and the account's own attendance.",
    z.object({ id }).strict(),
    async (a, { client }) => {
      const [c, topics, resolutions, options, { party }] = await Promise.all([
        client.conferences.get(a.id),
        orEmpty(client.conferences.topics(a.id)),
        orEmpty(client.conferences.resolutions(a.id)),
        orEmpty(client.conferences.resolutionOptions(a.id)),
        client.me(),
      ]);
      let attendance: AttendanceRead | null = null;
      try {
        attendance = await client.conferences.attendance(a.id, party.id);
      } catch (e) {
        if (!isFaciliooError(e, 'NOT_FOUND')) throw e;
      }
      return {
        ...fmtConference(c),
        attendance: attendance ? label(ATTENDANCE_LABEL, attendance.type) : 'not set',
        topics: topics.map((t) => ({ id: t.id, number: t.number ?? null, title: t.title ?? null })),
        resolutions: resolutions.map((r) => ({
          ...fmtResolution(r),
          options: options
            .filter((o) => o.resolutionId === r.id)
            .map((o) => ({ id: o.id, name: o.name ?? null })),
        })),
      };
    },
  );

  read(
    'list_resolutions',
    'Resolutions (Beschlusssammlung), newest first.',
    z.object({ property_id: id.optional() }).strict(),
    async (a, { client }) =>
      (a.property_id !== undefined
        ? await client.resolutions.search({ propertyId: a.property_id })
        : await client.resolutions.list()
      )
        .sort((x, y) => newestFirst(x.date, y.date))
        .map(fmtResolution),
  );

  read(
    'consumptions',
    'Consumption meters (kind "meters"), their readings ("readings", optionally of one meter) or the next reading dates ("next"), as the portal gives them.',
    z
      .object({
        kind: z.enum(['meters', 'readings', 'next']).default('meters'),
        meter_id: id.optional(),
      })
      .strict(),
    async (a, { client }) => {
      if (a.kind === 'meters') return client.consumptions.meters();
      if (a.kind === 'next') return client.consumptions.readingDates();
      return a.meter_id !== undefined
        ? client.consumptions.meterReadings(a.meter_id)
        : client.consumptions.readings({});
    },
  );

  read(
    'appointments',
    'Appointment requests from tradespeople (work orders), newest first.',
    noArgs,
    async (_a, { client }) =>
      (await client.workOrders.appointments()).sort(byCreated).map(fmtAppointment),
  );

  // Not READ_ONLY: with mark_seen it writes the CLI's last-seen time (a local setting; the portal is only read).
  addTool(server, session, {
    name: 'inbox',
    description:
      'What changed since a date (default: five minutes before the last "facilioo inbox" run, or 30 days), in documents, notices, the process feed, meetings and appointment requests. Times are in Europe/Berlin. ' +
      'mark_seen true stores the time of this call as the CLI\'s last-seen time, which hides what it showed from the next "facilioo inbox": it works only with the default window (it is refused together with since), and use it only when the user wants it. Otherwise the last-seen time is left alone. ' +
      'At most 100 entries of a section are listed (more says how many others there are), and a title is cut at 300 characters. ' +
      'The process feed leaves out what the account wrote itself, also its replies sent by e-mail; own on that section says how many (the whole feed of a process is in get_process). ' +
      'The tool only stores that local last-seen time, and never writes to the portal.',
    schema: z.object({ since: isoDay.optional(), mark_seen: z.boolean().default(false) }).strict(),
    annotations: LOCAL_WRITE,
    narrow: NARROW.inbox!,
    run: async (a, { dir, cfg, profile, client }) => {
      // Marking what was shown as seen is for the window that is the default, which is what the last-seen time is about: with a
      // date of its own the answer may show less than the last-seen time hides, and nothing is marked that was not shown.
      if (a.mark_seen && a.since !== undefined) {
        throw new CliError('mark_seen works only with the default window', EXIT.USAGE, {
          hint: 'leave since out to mark what was shown as seen',
        });
      }
      const now = deps.now();
      const until = now.toISOString();
      const since =
        a.since !== undefined ? parseDate(a.since) : inboxSince(lastSeen(cfg, profile), now);
      const inbox = await collectInbox(client, since, until);
      const shown = fmtInbox(inbox);
      if (!a.mark_seen) return { ...shown, marked: false };
      // What the assistant cannot get is not marked as seen: a result that is too large is refused before the time is stored.
      resultThatFits({ ...shown, marked: true }, { narrow: NARROW.inbox! });
      try {
        return { ...shown, marked: rememberInboxTime(dir, profile, until, deps.platform) };
      } catch (e) {
        // The inbox was read and is given; that the time could not be stored is told next to it, so the answer is not lost.
        if (!(e instanceof CliError)) throw e;
        const hint = hintFor(e);
        return { ...shown, marked: false, markError: `${messageOf(e)}${hint ? ` (${hint})` : ''}` };
      }
    },
  });

  read(
    'api_get',
    'GET any facilioo API path under /api/ that the other tools do not cover; returns the raw JSON.',
    z
      .object({
        path: z.string(),
        query: z.record(z.string(), z.string()).default({}),
      })
      .strict(),
    async (a, { client }) => client.raw.get(a.path, a.query),
  );

  addTool(server, session, {
    name: 'download_document',
    description:
      'Download one file (by fileId) and return the local path it was written to. Without path: into the facilioo cache folder (<cache>/downloads/<fileId>/). ' +
      "With path: that file, or an existing folder to put the file in under its own name (a relative path is relative to the server's working folder), " +
      'but only inside the cache downloads folder, the folder the user configured with "facilioo config set sync.out <folder>" or a folder of the user\'s sync mapping; any other path is refused. ' +
      'It never replaces a file: a name that is taken gets " (2)", " (3)" and so on, and the path returned is the one written. ' +
      'The name in a folder or the cache is the file\'s own: its extension is kept when it is a real one (pdf, jpg, docx …), otherwise it is the extension of its file type; the name is made safe (a type that would open by itself gets a "_" at the end); no folder is created for a path. ' +
      'When the portal will not tell its file types, the name keeps the extension it has, and when the file system cannot keep the mark that tells Windows a file came from the internet (a file that is not a PDF or a picture is marked on Windows), the file is written without it; either way the answer has a warning (present only then).',
    schema: z.object({ file_id: id, path: z.string().min(1).optional() }).strict(),
    annotations: LOCAL_WRITE,
    run: async (a, { client, cfg }) => {
      // What the lookup of the file types could not do, for the answer as well as for stderr (the assistant does not read stderr).
      const warnings: string[] = [];
      const warn = (message: string): void => {
        warnings.push(message);
        deps.stderr.write(`warning: ${indented(message)}\n`);
      };
      const saved = await saveDownload(
        {
          cwd: deps.cwd(),
          platform: deps.platform,
          ...(deps.markWeb ? { markWeb: deps.markWeb } : {}),
        },
        {
          ...(a.path !== undefined ? { out: a.path } : {}),
          force: false,
          folder: join(downloadsFolder(deps), String(a.file_id)),
          // The cache is a place for downloads without a path; the folders of the user's settings only count when a path is given.
          guard: writeGuard(
            a.path === undefined ? [downloadsFolder(deps)] : allowedRoots(deps, cfg),
            deps.platform,
          ),
          // A name with no real extension of its own gets that of its type; a portal that will not tell leaves the name as it is.
          fileTypes: new FileTypeLookup(client, warn),
          warn,
        },
        () => client.documents.download(a.file_id),
      );
      return warnings.length > 0 ? { ...saved, warning: warnings.join('; ') } : saved;
    },
  });

  addTool(server, session, {
    name: 'sync_documents',
    description:
      'Sync every document into folders, like "facilioo documents sync", into the folder the user configured with "facilioo config set sync.out <folder>" and the folders of the user\'s sync mapping, and nowhere else (there is no way to name a folder; without either setting it is refused). Files are never replaced. ' +
      'dry_run defaults to true: it then only reports what it would write. Writes local files only, never to the portal. A real sync can take minutes (one download per document): it reports progress when the client asks for it, and stops after the current document, with its state saved, when the call is cancelled. ' +
      'The answer counts the documents by action and lists those that are new, were written under a new name or were found already present in the folder, and not those that an earlier run knew (changes), ' +
      "the ones that failed (errors), what it could not do and went on without (warnings, present only when there is one: the portal's file types could not be read, so file names take their extension from the original name only, or files could not be marked as coming from the internet on Windows and were written without the mark), those files (unmarked, present only when there is one: path, fileId and reason of every such file, which a warning names ten of at most), why a run ended early (stopped), whether its state could not be saved (stateError), the folders that could not be listed (unreadable) " +
      'and how many leftover temporary files it found (leftovers). The lists are cut at 200 entries, and further (changes first, errors last) when the answer would be larger than 100 kB; moreChanges, moreErrors, moreUnmarked and moreUnreadable count the others.',
    schema: z.object({ dry_run: z.boolean().default(true) }).strict(),
    annotations: LOCAL_WRITE,
    // What this tool has done (files written, state saved) is not undone by a refusal: its lists are made shorter instead.
    trim: (result) => trimSyncResult(result as SyncResult),
    run: async (a, { dir, cfg, profile, client }, call) => {
      // Only where the user configured it: the assistant has no say in where files go.
      if (!cfg.sync.out && !cfg.sync.mapping) {
        throw new CliError('no folder to sync into is configured', EXIT.USAGE, {
          hint: `ask the user to run: ${CONFIGURE_SYNC_OUT}`,
        });
      }
      const mapping = cfg.sync.mapping
        ? loadMapping(resolve(deps.cwd(), cfg.sync.mapping), deps.platform)
        : undefined;
      const report = await runSync(client, {
        ...(cfg.sync.out ? { out: cfg.sync.out } : {}),
        outHint: `ask the user to run: ${CONFIGURE_SYNC_OUT}`,
        ...(mapping ? { mapping } : {}),
        dryRun: a.dry_run,
        statePath: statePath(dir, profile),
        profile,
        cwd: deps.cwd(),
        platform: deps.platform,
        ...(deps.markWeb ? { markWeb: deps.markWeb } : {}),
        now: deps.now,
        // A termination signal during a sync means that the server is being shut down: the run saves its state, gives
        // the lock back, and the process ends (nothing is written to stdout).
        ...(deps.signals ? { signals: deps.signals } : {}),
        // The client cancels the call: the run ends after the document it is at, with its state saved.
        signal: call.signal,
        ...(call.progress ? { onProgress: call.progress } : {}),
        warn: (message) => void deps.stderr.write(`${message}\n`),
      });
      return fmtSyncReport(report);
    },
  });
}
