import {
  isFaciliooError,
  type AttendanceRead,
  type FileRead,
  type UnitRead,
} from '@pearnaly/facilioo';
import type { Command } from 'commander';
import { unitsInProperty } from '../account-units.js';
import type { CliDeps } from '../deps.js';
import { CliError, EXIT, indented } from '../errors.js';
import { FileTypeLookup } from '../file-types.js';
import { CLI_WORDING, saveDownload } from '../save-download.js';
import {
  ATTENDANCE_LABEL,
  autoTable,
  byCreated,
  byCreatedOldestFirst,
  type Column,
  dateTime,
  day,
  htmlToText,
  kv,
  label,
  newestFirst,
  READ_STATUS,
  table,
  toJson,
} from '../output.js';
import { commandContext, emit, parseDate, parseId } from '../session.js';
import { NOT_AVAILABLE, optionalList } from '../sub-list.js';
import { collectDocuments, documentDate, groupPathOf, indexGroups } from '../sync/collect.js';
import { group } from './groups.js';

/** The files of a notice, a process or an inquiry. */
const FILE_COLUMNS: Column<FileRead>[] = [
  { header: 'FILE', value: (f) => f.id },
  { header: 'NAME', value: (f) => f.originalFilename },
];

/** The "Files" part of a show command: a table, nothing when there are none, and a line when the portal does not offer the list. */
function filesSection(files: FileRead[] | null): string {
  if (files === null) return `\nFiles: ${NOT_AVAILABLE}\n`;
  return files.length > 0 ? `\nFiles:\n${table(files, FILE_COLUMNS)}` : '';
}

export function registerReadCommands(program: Command, deps: CliDeps): void {
  program
    .command('properties')
    .description('the properties of your account')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = await client.properties.list();
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (p) => p.id },
          { header: 'NAME', value: (p) => p.name },
          {
            header: 'ADDRESS',
            value: (p) =>
              [p.fullStreet, [p.zipCode, p.city].filter(Boolean).join(' ')]
                .filter(Boolean)
                .join(', '),
          },
          { header: 'UNITS', value: (p) => p.unitsCount },
        ]),
      );
    });

  program
    .command('units')
    .description('your units')
    .option('--property <id>', 'only your own units in this property', parseId)
    .action(async (o: { property?: number }, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list: UnitRead[] | undefined =
        o.property !== undefined
          ? await unitsInProperty(client, o.property)
          : await client.units.list();
      if (list === undefined) {
        throw new CliError(`no property ${o.property} in this account`, EXIT.USAGE, {
          hint: 'run: facilioo properties',
        });
      }
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (u) => u.id },
          { header: 'NUMBER', value: (u) => u.number },
          { header: 'POSITION', value: (u) => u.position },
          { header: 'M²', value: (u) => u.squareMeters },
        ]),
      );
    });

  const documents = group(program, 'documents', 'documents of your properties and units');
  documents
    .command('groups')
    .description(
      'document groups (hidden groups are listed only with --json, where isHidden marks them)',
    )
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const groups = await client.documents.groups();
      const byId = indexGroups(groups);
      emit(deps, g, groups, () =>
        table(
          groups.filter((x) => !x.isHidden),
          [
            { header: 'ID', value: (x) => x.id },
            {
              header: 'GROUP',
              value: (x) =>
                groupPathOf(groups, x.id, byId)
                  .map((s) => s.name)
                  .join(' / '),
              max: 80,
            },
          ],
        ),
      );
    });
  documents
    .command('list')
    .description('documents, newest first')
    .option('--property <id>', 'only this property', parseId)
    .option('--unit <id>', 'only this unit', parseId)
    .option('--group <id|name>', 'only this group and the groups below it')
    .option('--since <date>', 'only documents created or changed since YYYY-MM-DD', parseDate)
    .action(
      async (
        o: { property?: number; unit?: number; group?: string; since?: string },
        cmd: Command,
      ) => {
        const { g, client } = commandContext(deps, cmd);
        const { documents: found, unmatched } = await collectDocuments(client, {
          ...(o.property !== undefined ? { propertyId: o.property } : {}),
          ...(o.unit !== undefined ? { unitId: o.unit } : {}),
          ...(o.since ? { changedSince: o.since } : {}),
        });
        if (unmatched.propertyId !== undefined) {
          throw new CliError(`no property ${unmatched.propertyId} in this account`, EXIT.USAGE, {
            hint: 'run: facilioo properties',
          });
        }
        if (unmatched.unitId !== undefined) {
          throw new CliError(
            o.property !== undefined
              ? `no unit ${unmatched.unitId} in property ${o.property}`
              : `no unit ${unmatched.unitId} in this account`,
            EXIT.USAGE,
            {
              hint:
                o.property !== undefined
                  ? `run: facilioo units --property ${o.property}`
                  : 'run: facilioo units',
            },
          );
        }
        const wanted = o.group?.toLowerCase();
        const list = (
          wanted
            ? found.filter((d) =>
                d.groupPath.some((s) => String(s.id) === wanted || s.name.toLowerCase() === wanted),
              )
            : found
        ).sort((a, b) => newestFirst(documentDate(a), documentDate(b)));
        // `unitId` in the record is the API's own field, so the unit the document belongs to (collect.ts: its own unit when
        // it is one of the account's, otherwise the unit whose search found it) is `accountUnitId`.
        emit(
          deps,
          g,
          list.map((d) => ({
            ...d.doc,
            groupPath: d.groupPath.map((s) => s.name),
            propertyName: d.property?.name ?? null,
            accountUnitId: d.unitId ?? null,
          })),
          () =>
            table(list, [
              { header: 'FILE', value: (d) => d.doc.fileId },
              { header: 'DATE', value: (d) => day(documentDate(d)) },
              {
                header: 'GROUP',
                value: (d) => d.groupPath.map((s) => s.name).join(' / '),
                max: 40,
              },
              { header: 'TITLE', value: (d) => d.doc.title },
              {
                header: 'WHERE',
                value: (d) =>
                  d.property
                    ? `${d.property.name ?? d.property.id}${d.unitId !== undefined ? ` / unit ${d.unitId}` : ''}`
                    : d.unitId !== undefined
                      ? `unit ${d.unitId}`
                      : 'account',
              },
            ]),
        );
      },
    );
  documents
    .command('get <fileId>')
    .description('download one file')
    .option(
      '--out <path>',
      'the file to write, or an existing folder to put the file in under its own name; a path ending in / or \\ must be an existing folder (default: its own name, in the current folder). No folder is created.',
    )
    .option('--force', 'overwrite an existing file')
    .action(async (fileIdArg: string, o: { out?: string; force?: boolean }, cmd: Command) => {
      const fileId = parseId(fileIdArg);
      const { g, client } = commandContext(deps, cmd);
      // By default the file goes, under its own name, into the current folder. The extension of that name is the name's own
      // when it is a real one, else the file's type's (see file-types.ts); a portal that will not tell the types leaves the name as it is, with a line on stderr.
      const warn = (message: string) => void deps.stderr.write(`warning: ${indented(message)}\n`);
      const saved = await saveDownload(
        {
          cwd: deps.cwd(),
          platform: deps.platform,
          ...(deps.markWeb ? { markWeb: deps.markWeb } : {}),
        },
        {
          ...(o.out !== undefined ? { out: o.out } : {}),
          force: o.force === true,
          folder: deps.cwd(),
          wording: CLI_WORDING,
          fileTypes: new FileTypeLookup(client, warn),
          warn,
        },
        () => client.documents.download(fileId),
      );
      emit(deps, g, saved, () => `wrote ${saved.path} (${saved.bytes} bytes)\n`);
    });

  const notices = group(program, 'notices', 'notices (Aushänge)');
  notices
    .command('list')
    .description('notices, newest first')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (await client.notices.list()).sort(byCreated);
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (n) => n.id },
          { header: 'DATE', value: (n) => day(n.created) },
          { header: 'SUBJECT', value: (n) => n.subject, max: 80 },
        ]),
      );
    });
  notices
    .command('show <id>')
    .description('one notice')
    .option('--files', 'also list its files')
    .action(async (idArg: string, o: { files?: boolean }, cmd: Command) => {
      const id = parseId(idArg);
      const { g, client } = commandContext(deps, cmd);
      const n = await client.notices.get(id);
      const files = o.files ? await optionalList(client.notices.files(id)) : undefined;
      emit(
        deps,
        g,
        { ...n, files },
        () =>
          kv([
            ['id', n.id],
            ['date', day(n.created)],
            ['subject', n.subject],
          ]) +
          `\n${htmlToText(n.content)}\n` +
          (files === undefined ? '' : filesSection(files)),
      );
    });

  const processes = group(program, 'processes', 'processes (Vorgänge)');
  processes
    .command('list')
    .description('processes, newest first')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (await client.processes.list()).sort(byCreated);
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (p) => p.id },
          { header: 'NUMBER', value: (p) => p.fullyQualifiedNumber ?? p.number },
          { header: 'STATUS', value: (p) => (p.isFinished ? 'finished' : 'open') },
          { header: 'CREATED', value: (p) => day(p.created) },
          { header: 'SUBJECT', value: (p) => p.subject, max: 70 },
        ]),
      );
    });
  processes
    .command('show <id>')
    .description('one process')
    .option('--feed', 'also print its feed')
    .action(async (idArg: string, o: { feed?: boolean }, cmd: Command) => {
      const id = parseId(idArg);
      const { g, client } = commandContext(deps, cmd);
      const [p, files, feed] = await Promise.all([
        client.processes.get(id),
        optionalList(client.processes.files(id)),
        o.feed ? client.processes.feed(id) : Promise.resolve(undefined),
      ]);
      const sortedFeed = feed?.slice().sort(byCreatedOldestFirst);
      emit(
        deps,
        g,
        { ...p, files, feed: sortedFeed },
        () =>
          kv([
            ['id', p.id],
            ['number', p.fullyQualifiedNumber ?? p.number],
            ['status', p.isFinished ? `finished ${day(p.finishDate)}` : 'open'],
            ['created', day(p.created)],
            ['subject', p.subject],
          ]) +
          (p.report ? `\n${htmlToText(p.report)}\n` : '') +
          (sortedFeed
            ? `\nFeed:\n${sortedFeed.map((f) => `  ${day(f.created)}  ${htmlToText(f.text).replace(/\n/g, '\n              ')}`).join('\n')}\n`
            : '') +
          filesSection(files),
      );
    });

  const inquiries = group(program, 'inquiries', 'inquiries (Anfragen) you sent');
  inquiries
    .command('list')
    .description('your inquiries, newest first')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (await client.inquiries.list()).sort(byCreated);
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (i) => i.id },
          { header: 'CREATED', value: (i) => day(i.created) },
          { header: 'STATUS', value: (i) => label(READ_STATUS, i.readStatus) },
          { header: 'PROCESS', value: (i) => i.associatedProcessId },
          { header: 'SUBJECT', value: (i) => i.subject, max: 70 },
        ]),
      );
    });
  inquiries
    .command('show <id>')
    .description('one inquiry, with the answer and attachments')
    .action(async (idArg: string, _o, cmd: Command) => {
      const id = parseId(idArg);
      const { g, client } = commandContext(deps, cmd);
      const [i, attachments, responseAttachments] = await Promise.all([
        client.inquiries.get(id),
        optionalList(client.inquiries.attachments(id)),
        optionalList(client.inquiries.responseAttachments(id)),
      ]);
      emit(
        deps,
        g,
        { ...i, attachments, responseAttachments },
        () =>
          kv([
            ['id', i.id],
            ['created', day(i.created)],
            ['status', label(READ_STATUS, i.readStatus)],
            ['process', i.associatedProcessId],
            ['subject', i.subject],
          ]) +
          `\n${htmlToText(i.report)}\n` +
          (i.completionResponse ? `\nAnswer:\n${htmlToText(i.completionResponse)}\n` : '') +
          (i.rejectionResponse ? `\nRejected:\n${htmlToText(i.rejectionResponse)}\n` : '') +
          (attachments === null && responseAttachments === null
            ? filesSection(null)
            : filesSection([...(attachments ?? []), ...(responseAttachments ?? [])]) +
              (attachments === null ? `\nAttachments: ${NOT_AVAILABLE}\n` : '') +
              (responseAttachments === null ? `\nAnswer attachments: ${NOT_AVAILABLE}\n` : '')),
      );
    });
  inquiries
    .command('categories')
    .description('inquiry categories (for inquiries new --category)')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = await client.inquiries.categories();
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (x) => x.id },
          { header: 'NAME', value: (x) => x.name },
          { header: 'STANDARD', value: (x) => (x.isStandard ? 'yes' : '') },
        ]),
      );
    });

  const conferences = group(program, 'conferences', "owners' meetings (Eigentümerversammlungen)");
  conferences
    .command('list')
    .description("owners' meetings, newest first")
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (await client.conferences.list()).sort((a, b) => newestFirst(a.date, b.date));
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (c) => c.id },
          { header: 'DATE', value: (c) => day(c.date) },
          { header: 'TITLE', value: (c) => c.title, max: 50 },
          { header: 'LOCATION', value: (c) => c.location, max: 40 },
          { header: 'DONE', value: (c) => (c.completed ? 'yes' : '') },
        ]),
      );
    });
  conferences
    .command('show <id>')
    .description("one owners' meeting, with your attendance")
    .option('--topics', 'also list the agenda')
    .option('--resolutions', 'also list the resolutions')
    .action(async (idArg: string, o: { topics?: boolean; resolutions?: boolean }, cmd: Command) => {
      const id = parseId(idArg);
      const { g, client } = commandContext(deps, cmd);
      const [c, { party }] = await Promise.all([client.conferences.get(id), client.me()]);
      let attendance: AttendanceRead | null = null;
      try {
        attendance = await client.conferences.attendance(id, party.id);
      } catch (e) {
        if (!isFaciliooError(e, 'NOT_FOUND')) throw e;
      }
      const topics = o.topics ? await optionalList(client.conferences.topics(id)) : undefined;
      const resolutions = o.resolutions
        ? await optionalList(client.conferences.resolutions(id))
        : undefined;
      emit(
        deps,
        g,
        { ...c, attendance, topics, resolutions },
        () =>
          kv([
            ['id', c.id],
            ['title', c.title],
            ['date', dateTime(c.date)],
            ['location', [c.location, c.room].filter(Boolean).join(', ')],
            ['attendance', attendance ? label(ATTENDANCE_LABEL, attendance.type) : 'not set'],
            ['completed', c.completed ? 'yes' : 'no'],
          ]) +
          (topics === undefined
            ? ''
            : topics === null
              ? `\nAgenda: ${NOT_AVAILABLE}\n`
              : `\nAgenda:\n${table(topics, [
                  { header: 'NO', value: (t) => t.number },
                  { header: 'TOPIC', value: (t) => t.title, max: 80 },
                ])}`) +
          (resolutions === undefined
            ? ''
            : resolutions === null
              ? `\nResolutions: ${NOT_AVAILABLE}\n`
              : `\nResolutions:\n${table(resolutions, [
                  { header: 'ID', value: (r) => r.id },
                  { header: 'NO', value: (r) => r.number },
                  { header: 'TITLE', value: (r) => r.title, max: 70 },
                ])}`),
      );
    });

  group(program, 'resolutions', 'resolutions (Beschlusssammlung)')
    .command('list')
    .description('resolutions, newest first')
    .option('--property <id>', 'only this property', parseId)
    .action(async (o: { property?: number }, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (
        o.property !== undefined
          ? await client.resolutions.search({ propertyId: o.property })
          : await client.resolutions.list()
      ).sort((a, b) => newestFirst(a.date, b.date));
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (r) => r.id },
          { header: 'DATE', value: (r) => day(r.date) },
          { header: 'NO', value: (r) => r.collectionNumber ?? r.number },
          { header: 'TITLE', value: (r) => r.title, max: 80 },
        ]),
      );
    });

  const consumptions = group(program, 'consumptions', 'meters and readings');
  consumptions
    .command('meters')
    .description('your consumption meters')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = await client.consumptions.meters();
      emit(deps, g, list, () => autoTable(list));
    });
  consumptions
    .command('readings')
    .description('meter readings')
    .option('--meter <id>', 'only this meter', parseId)
    .action(async (o: { meter?: number }, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list =
        o.meter !== undefined
          ? await client.consumptions.meterReadings(o.meter)
          : await client.consumptions.readings({});
      emit(deps, g, list, () => autoTable(list));
    });
  consumptions
    .command('next')
    .description('upcoming reading dates')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = await client.consumptions.readingDates();
      emit(deps, g, list, () => autoTable(list));
    });

  program
    .command('appointments')
    .description('appointment requests from tradespeople (work orders)')
    .action(async (_o, cmd: Command) => {
      const { g, client } = commandContext(deps, cmd);
      const list = (await client.workOrders.appointments()).sort(byCreated);
      emit(deps, g, list, () =>
        table(list, [
          { header: 'ID', value: (a) => a.id },
          { header: 'CREATED', value: (a) => day(a.created) },
          { header: 'DONE', value: (a) => (a.isFinished ? 'yes' : '') },
          { header: 'MESSAGE', value: (a) => a.message, max: 80 },
        ]),
      );
    });

  group(program, 'api', 'raw API access (read-only)')
    .command('get <path>')
    .description('GET any /api/ path and print the JSON')
    .option('--query <key=value...>', 'query parameters')
    .action(async (path: string, o: { query?: string[] }, cmd: Command) => {
      const { client } = commandContext(deps, cmd);
      // No prototype, so that no key can be anything but a query parameter; and the names that would reach one are refused anyway.
      const query: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const pair of o.query ?? []) {
        const eq = pair.indexOf('=');
        if (eq <= 0) throw new CliError(`--query expects key=value, got "${pair}"`, EXIT.USAGE);
        const key = pair.slice(0, eq);
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new CliError(
            `--query: "${key}" is not a name that can be used for a query parameter`,
            EXIT.USAGE,
          );
        }
        if (key in query)
          throw new CliError(`--query: "${key}" is given more than once`, EXIT.USAGE);
        query[key] = pair.slice(eq + 1);
      }
      deps.stdout.write(toJson(await client.raw.get(path, query)));
    });
}
