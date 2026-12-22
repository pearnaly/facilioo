// Read-only live check, for the maintainer only (after `facilioo login`): npm run smoke [-- <profile>]
// Calls every read and prints names, counts, error codes and ratios, never anything the portal said.
// Raw responses are saved under the cache folder (captures/<time>/), outside the repository.
// Its fetch refuses everything but GETs, searches and the two auth calls of a re-login (smoke-guard.ts).
// This file only defines the check; the program that runs it is smoke-main.ts.
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFaciliooError, type DocumentRead } from '@pearnaly/facilioo';
import { loadConfig, profileOf, resolveProfile } from './config.js';
import type { CliDeps, Writable } from './deps.js';
import { CliError, EXIT, formatError } from './errors.js';
import { cacheDir, configDir } from './paths.js';
import { openClient } from './session.js';
import { SmokeRefusal, smokeFetch } from './smoke-guard.js';
import { collectDocuments } from './sync/collect.js';

/** What a date-time string says about its zone. */
export type ZoneShape = 'Z' | 'offset' | 'none' | 'other' | 'absent';

const SHAPES: readonly ZoneShape[] = ['Z', 'offset', 'none', 'other', 'absent'];

/** A date, perhaps with a time and then perhaps with a zone. The zone belongs to a time: the "-15" of `2026-12-15` is a day. */
const MOMENT =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?/i;

/**
 * `Z` or an offset: the string says which moment it is. `none`: a date or a time without a zone. `other`: text that does not
 * start with a date. `absent`: no text at all.
 */
export function classifyZone(value: unknown): ZoneShape {
  if (typeof value !== 'string' || value === '') return 'absent';
  const m = MOMENT.exec(value);
  if (!m) return 'other';
  const zone = m[1];
  if (zone === undefined) return 'none';
  return zone.toUpperCase() === 'Z' ? 'Z' : 'offset';
}

/** `Z 12, none 3`: how many of each shape, in a fixed order, shapes that do not occur left out. */
function zoneCounts(values: unknown[]): string {
  const counts = new Map<ZoneShape, number>();
  for (const v of values) {
    const shape = classifyZone(v);
    counts.set(shape, (counts.get(shape) ?? 0) + 1);
  }
  return SHAPES.filter((s) => counts.has(s))
    .map((s) => `${s} ${counts.get(s)}`)
    .join(', ');
}

/** The error and what it was caused by, outermost first. Bounded, and safe against a cycle and against a getter that throws. */
function causeChain(e: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = e;
  while (current !== undefined && current !== null && !seen.has(current) && chain.length < 8) {
    chain.push(current);
    seen.add(current);
    try {
      current = current instanceof Error ? current.cause : undefined;
    } catch {
      break;
    }
  }
  return chain;
}

/** The names of the exit codes, for an error of the CLI itself (a login that was refused, say). */
const EXIT_NAMES = new Map<number, string>(
  Object.entries(EXIT).map(([name, code]) => [code, name]),
);

/**
 * What a failure is called in the output: never its message (it can hold the portal's own words), only a code. A refusal by
 * the smoke guard is named as such wherever it sits in the chain (the client wraps what its fetch throws); otherwise the code
 * of the client's error with the HTTP status, the name of the exit code for an error of the CLI, or the class of the error.
 */
export function describeFailure(e: unknown): string {
  try {
    if (causeChain(e).some((c) => c instanceof SmokeRefusal)) return 'REFUSED BY SMOKE GUARD';
    if (isFaciliooError(e))
      return `${e.code}${e.status !== undefined ? ` (HTTP ${e.status})` : ''}`;
    if (e instanceof CliError) return EXIT_NAMES.get(e.exitCode) ?? 'ERROR';
    return `ERROR (${e instanceof Error ? e.name : 'not an Error'})`;
  } catch {
    return 'ERROR (cannot be described)';
  }
}

/**
 * What the program writes to stderr when `runSmoke` throws, that is, when the check could not run: no profile, a
 * configuration that cannot be read, a base URL that the check does not support. The message and hint of an error of the CLI
 * (they are made up here, never by the portal). Anything else is a code only, as in the lines of the check: an error from the
 * client can hold what the portal said.
 */
export function startupFailure(e: unknown, debug: boolean): string {
  if (e instanceof CliError) return formatError(e, { debug });
  return `error: ${describeFailure(e)}\n`;
}

/** Why the program says what it says when it is started as `node dist/smoke.js`. */
export const DIRECT_RUN_MESSAGE =
  'error: smoke.js only defines the check and does nothing when it is started\nhint: run: npm run smoke [-- <profile>]\n';

/** The path without its extension, with the folder resolved (a link to the folder, the case of a Windows drive letter). */
function modulePath(path: string): string {
  const absolute = resolve(path);
  let folder = dirname(absolute);
  try {
    folder = realpathSync(folder);
  } catch {
    // the folder is not there: compared as it is written
  }
  const name = basename(absolute).replace(/\.[cm]?[jt]s$/i, '');
  const full = join(folder, name);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/**
 * Whether the program that Node was started with (`argv1`) is this very module: `node dist/smoke.js`, and just as well
 * `node dist/smoke`, which Node also runs. The module is only meant to be imported (by smoke-main.ts, and the tests), so a
 * direct start would otherwise do nothing and end with exit code 0.
 */
export function isDirectRun(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined || argv1 === '') return false;
  try {
    return modulePath(argv1) === modulePath(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/** Thrown inside the run to leave it at once, after the line that says why has been written. */
class StopSmoke extends Error {}

/** What a failure says about going on. */
export type StopReason =
  /** The portal wants a login and will not take what is stored: the portal refused the login, or the CLI's own re-login was refused. */
  | 'login'
  /** The portal asks to slow down. */
  | 'slow'
  /** A 401 after the client has renewed the session: the session, or only this endpoint, is turned away. Which one is found out with `me`. */
  | 'unclear';

/** Whether an error ends the run (see {@link runSmoke}), and why; undefined for any other. */
export function stopReasonOf(e: unknown): StopReason | undefined {
  if (isFaciliooError(e, 'RATE_LIMITED')) return 'slow';
  if (isFaciliooError(e, 'AUTH_FAILED') || (e instanceof CliError && e.exitCode === EXIT.LOGIN))
    return 'login';
  if (isFaciliooError(e, 'AUTH_REQUIRED')) return 'unclear';
  return undefined;
}

const LOGIN_FIRST = 'log in first (facilioo login)';
const SLOW_DOWN = 'the portal asks to slow down; try later';

/**
 * Whether the URL has a path. The guard knows the API as `/api/...`; behind a prefix it would refuse every search and save
 * no response, so the check does not run. (A URL that the client would refuse, one that does not parse, has a query or a user
 * name, or is not https, never gets here: `loadConfig` has refused the file by the same rule, with an error that names the
 * file and the rule and does not repeat the URL. The client's own message is therefore never the one that is printed.)
 */
function hasPath(baseUrl: string): boolean {
  try {
    const { pathname } = new URL(baseUrl);
    return pathname !== '' && pathname !== '/';
  } catch {
    return false;
  }
}

/**
 * Runs every check and writes one line for each to `out`; returns how many failed. Throws when it cannot start at all (no
 * profile, a config that cannot be read, a base URL with a path), before any request is made.
 *
 * Everything written to `out` is made of names, counts, codes and ratios that this file makes up: nothing the portal sent.
 * `out` is the terminal-safe stream of the program all the same.
 *
 * It stops at the first answer that says "log in" because the login itself was refused (every later request would be turned
 * away too, and a remembered password is not to be tried again and again), and at the first request that the portal answers
 * with "slow down". A 401 that the client could not mend by renewing the session is only the verdict of one endpoint until
 * `me` has been asked again: if `me` is refused too, the session is gone and the run stops; if not, the endpoint has a
 * line of its own and the run goes on. It does not stop for anything else: each check is made on its own, and a line that
 * cannot be worked out because a check before it failed says `n/a` and why.
 */
export async function runSmoke(
  deps: CliDeps,
  out: Writable,
  profileFlag?: string,
): Promise<number> {
  const captures = join(
    cacheDir(deps.env, deps.platform, deps.homedir),
    'captures',
    deps.now().toISOString().replace(/[:.]/g, '-'),
  );
  let lost = 0;
  const guarded: CliDeps = {
    ...deps,
    fetch: smokeFetch(deps.fetch, captures, () => {
      lost++;
    }),
  };
  const cfg = loadConfig(configDir(deps.env, deps.platform, deps.homedir));
  const profile = resolveProfile(cfg, profileFlag, deps.env);
  const baseUrl = profileOf(cfg, profile)?.baseUrl;
  if (baseUrl !== undefined && hasPath(baseUrl))
    throw new CliError('the smoke check supports base URLs without a path', EXIT.USAGE, {
      hint: 'use a profile whose base URL is the origin of the portal, without a path',
    });
  const client = openClient(guarded, cfg, profile);
  const since = new Date(deps.now().getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();

  let failures = 0;
  const say = (line: string): void => void out.write(`${line}\n`);

  /**
   * `line` makes the line of a check that has worked, when the usual "ok" and its count do not say it. A refusal (403) is
   * "not available on this portal" and no failure, unless `forbiddenFails`: for what the portal itself offered (a document
   * that its search found), a refusal is a failure, as it would be for the sync.
   */
  async function check<T>(
    name: string,
    run: () => Promise<T>,
    opts: { line?: (value: T) => string; forbiddenFails?: boolean } = {},
  ): Promise<T | undefined> {
    const { line, forbiddenFails = false } = opts;
    try {
      const value = await run();
      say(line ? line(value) : `ok    ${name}${Array.isArray(value) ? ` (${value.length})` : ''}`);
      return value;
    } catch (e) {
      if (isFaciliooError(e, 'FORBIDDEN') && !forbiddenFails) {
        say(`n/a   ${name} (not available on this portal)`);
      } else {
        failures++;
        say(`FAIL  ${name}: ${describeFailure(e)}`);
        await stopIfOver(name, e);
      }
      return undefined;
    }
  }

  /** Ends the run when the failure of `name` says that going on is no use: after the line that says why. */
  async function stopIfOver(name: string, e: unknown): Promise<void> {
    let reason = stopReasonOf(e);
    if (reason === 'unclear' && name !== 'me') {
      // One more look at the session, with the one call that every login-dependent check makes: if it works, the 401 was
      // the endpoint's own and the others may well answer.
      try {
        await client.me();
        reason = undefined;
      } catch (probe) {
        const again = stopReasonOf(probe);
        reason = again === 'slow' ? 'slow' : again === undefined ? undefined : 'login';
      }
    }
    if (reason === 'unclear' || reason === 'login') say(LOGIN_FIRST);
    else if (reason === 'slow') say(SLOW_DOWN);
    if (reason !== undefined) throw new StopSmoke();
  }

  function notSetIs404<T>(load: Promise<T>): Promise<T | 'not set'> {
    return load.catch((e: unknown) => {
      if (isFaciliooError(e, 'NOT_FOUND')) return 'not set' as const;
      throw e;
    });
  }

  async function checks(): Promise<void> {
    const me = await check('me', () => client.me());
    if (me) {
      // A re-login with the remembered password is refused as an account switch unless the id of the account that the login
      // answers with is the id stored in the session. The login answer is not seen here (this check never logs in), but the
      // account of /api/accounts/myself is the same kind of record, and the stored id comes from the same login.
      const stored = await client.auth.accountId().catch(() => null);
      if (stored === null) say('account id check: n/a (no stored session)');
      else if (stored === me.account.id) say('account id check: ok');
      else {
        failures++;
        say('account id check: MISMATCH');
      }
    } else say('account id check: n/a (me failed)');
    const properties = await check('properties.list', () => client.properties.list());
    const units = await check('units.list', () => client.units.list());
    // What the tools use to place a unit in a property (they never ask for the units of a property: the portal answers 500 to
    // that for an owner account, design 2.7): the entrance of a unit, one request for each entrance that the units are in.
    if (units === undefined) say('units.entrance: n/a (units.list gave no result)');
    else if (units.length === 0) say('units.entrance: n/a (no unit)');
    else {
      // (A unit that names no entrance is asked for by itself, as the tools do.)
      const onePerEntrance = units.filter(
        (u, i) =>
          typeof u.entranceId !== 'number' ||
          units.findIndex((v) => v.entranceId === u.entranceId) === i,
      );
      // A 403 or a 404 is no failure: the tools put such a unit with the unlisted ones and search it on its own.
      const REFUSED = 'refused; the unit is searched on its own';
      await check(
        'units.entrance',
        async () => {
          let answered = 0;
          let refused = 0;
          for (const unit of onePerEntrance) {
            try {
              await client.units.entrance(unit.id);
              answered++;
            } catch (e) {
              if (!isFaciliooError(e, 'FORBIDDEN') && !isFaciliooError(e, 'NOT_FOUND')) throw e;
              refused++;
            }
          }
          return { answered, refused };
        },
        {
          line: ({ answered, refused }) =>
            refused === 0
              ? `ok    units.entrance (${answered})`
              : answered === 0
                ? `n/a   units.entrance (${REFUSED})`
                : `ok    units.entrance (${answered}), n/a for ${refused} (${REFUSED})`,
        },
      );
    }
    const property = properties?.[0];
    if (property) {
      await check('properties.get', () => client.properties.get(property.id));
      await check('properties.bankAccounts', () => client.properties.bankAccounts(property.id));
      await check('properties.emergencyContacts', () =>
        client.properties.emergencyContacts(property.id),
      );
    }
    await check('documents.groups', () => client.documents.groups());
    await check('documents.fileTypes', () => client.documents.fileTypes());
    const docs = property
      ? await check('documents.search(property)', () =>
          client.documents.search({ propertyId: property.id }),
        )
      : undefined;
    const shared = await check('documents.search(shared)', () =>
      client.documents.search({ isSharedForParty: true }),
    );
    await check('documents.search(changedSince)', () =>
      client.documents.search({ changedSince: since }),
    );

    // Documents that a search by property, unit, entrance or sharing with a party does not find (on a contract, say) are a gap in the sync.
    // A deleted document is left out of the count: the collection leaves it out on purpose.
    const everything = await check('documents.search(unfiltered)', () =>
      client.documents.search({}),
    );
    const collected = await check('collectDocuments', () => collectDocuments(client));
    const live = (everything ?? []).filter((d) => !d.deleted);
    if (everything && collected) {
      const found = new Set(collected.documents.map((d) => d.doc.fileId));
      const ids = new Set(live.map((d) => d.fileId));
      say(
        `documents.search(unfiltered): ${ids.size} file ids, ${[...ids].filter((id) => !found.has(id)).length} not found by collectDocuments`,
      );
    } else
      say(
        `documents.search(unfiltered): n/a (${everything ? 'collectDocuments' : 'the unfiltered search'} gave no result)`,
      );

    // The documents that the next two lines are worked out from: what the sync would download (the collection) when there is
    // any, otherwise what the unfiltered search found, otherwise what the search by property found; never a deleted one.
    const pool: DocumentRead[] =
      collected && collected.documents.length > 0
        ? collected.documents.map((c) => c.doc)
        : live.length > 0
          ? live
          : (docs ?? []).filter((d) => !d.deleted);

    // Whether `filesize` is in bytes or in kilobytes, from one or two files: the ratio of the two numbers is all that is printed.
    const ratios: string[] = [];
    for (const d of pool.slice(0, 2)) {
      const file = await check('documents.file', () => client.documents.file(d.fileId));
      const downloaded = await check(
        'documents.download',
        async () => (await client.documents.download(d.fileId)).bytes.byteLength,
      );
      if (typeof file?.filesize === 'number' && downloaded)
        ratios.push((file.filesize / downloaded).toPrecision(4));
    }
    if (pool.length === 0) say('filesize / downloaded bytes: n/a (no document)');
    else if (ratios.length === 0) say('filesize / downloaded bytes: n/a (no filesize)');
    else
      say(
        `filesize / downloaded bytes: ${ratios.join(', ')} (about 1: bytes; about 0.001: kilobytes)`,
      );

    // A document that is assigned to a party other than the account's own (the account cannot get that party's record, design 2.7) has to
    // be downloadable like any other: the first such one (any one when the account's party is not known), by file and download.
    const SHARED = 'documents.file(shared), documents.download(shared)';
    const other = shared?.find(
      (d) => !d.deleted && (me === undefined || d.partyId !== me.party.id),
    );
    if (shared === undefined) say(`${SHARED}: n/a (documents.search(shared) gave no result)`);
    else if (other === undefined) say(`${SHARED}: n/a (no document assigned to another party)`);
    else {
      // A refusal is a failure here: the search found the document, so the account is meant to get it (a sync would exit 3).
      await check('documents.file(shared)', () => client.documents.file(other.fileId), {
        forbiddenFails: true,
      });
      await check(
        'documents.download(shared)',
        async () => (await client.documents.download(other.fileId)).bytes.byteLength,
        { forbiddenFails: true },
      );
    }

    await check('notices.list', () => client.notices.list());
    // The inbox fetches all notices and filters them itself: the portal answers 500 to a notice search with changedSince (design 2.7).
    await check('notices.search', () => client.notices.search({}));
    const processes = await check('processes.list', () => client.processes.list());
    const proc = processes?.[0];
    if (proc) {
      await check('processes.get', () => client.processes.get(proc.id));
      await check('processes.feed', () => client.processes.feed(proc.id));
      await check('processes.files', () => client.processes.files(proc.id));
      await check('processes.inquiries', () => client.processes.inquiries(proc.id));
    }
    await check('processes.searchFeeds(changedSince)', () =>
      client.processes.searchFeeds({ changedSince: since }),
    );
    const inquiries = await check('inquiries.list', () => client.inquiries.list());
    const inq = inquiries?.[0];
    if (inq) {
      await check('inquiries.get', () => client.inquiries.get(inq.id));
      await check('inquiries.attachments', () => client.inquiries.attachments(inq.id));
      await check('inquiries.responseAttachments', () =>
        client.inquiries.responseAttachments(inq.id),
      );
    }
    await check('inquiries.categories', () => client.inquiries.categories());
    const conferences = await check('conferences.list', () => client.conferences.list());
    const conf = conferences?.[0];
    if (conf) {
      await check('conferences.get', () => client.conferences.get(conf.id));
      await check('conferences.topics', () => client.conferences.topics(conf.id));
      await check('conferences.resolutions', () => client.conferences.resolutions(conf.id));
      await check('conferences.resolutionOptions', () =>
        client.conferences.resolutionOptions(conf.id),
      );
      await check('conferences.attachments', () => client.conferences.attachments(conf.id));
      if (me)
        await check('conferences.attendance', () =>
          notSetIs404(client.conferences.attendance(conf.id, me.party.id)),
        );
    }
    await check('conferences.search(changedSince)', () =>
      client.conferences.search({ changedSince: since }),
    );
    const resolutions = await check('resolutions.list', () => client.resolutions.list());
    const res = resolutions?.[0];
    if (res) {
      await check('resolutions.get', () => client.resolutions.get(res.id));
      await check('resolutions.attachments', () => client.resolutions.attachments(res.id));
      await check('resolutions.votingSessions', () => client.resolutions.votingSessions(res.id));
    }
    const meters = await check('consumptions.meters', () => client.consumptions.meters());
    const meter = meters?.[0];
    if (meter)
      await check('consumptions.meterReadings', () => client.consumptions.meterReadings(meter.id));
    await check('consumptions.readings', () => client.consumptions.readings({}));
    await check('consumptions.readingDates', () => client.consumptions.readingDates());
    await check('workOrders.appointments', () => client.workOrders.appointments());
    await check('workOrders.searchAppointments(changedSince)', () =>
      client.workOrders.searchAppointments({ changedSince: since }),
    );

    // Whether the portal's date-times carry a zone, so that the Europe/Berlin display rule (design 5.1) can be confirmed.
    say(
      `date zone, documents.date: ${pool.length > 0 ? zoneCounts(pool.map((d) => d.date)) : 'n/a (no document)'}`,
    );
    say(
      `date zone, conferences.date: ${
        conferences === undefined
          ? 'n/a (conferences.list gave no result)'
          : conferences.length > 0
            ? zoneCounts(conferences.map((c) => c.date))
            : 'n/a (no meeting)'
      }`,
    );
  }

  try {
    await checks();
  } catch (e) {
    if (!(e instanceof StopSmoke)) throw e;
  }

  say('');
  say(`${failures} failure(s). Raw responses: ${captures}`);
  if (lost > 0) say(`${lost} raw response(s) could not be saved`);
  return failures;
}

// The one thing this module does when it is run and not imported: say that it is the wrong program, and fail. (Node runs
// `node dist/smoke` and `node dist/smoke.js` alike; either would otherwise end quietly with exit code 0, as if all was well.)
if (isDirectRun(process.argv[1], import.meta.url)) {
  process.stderr.write(DIRECT_RUN_MESSAGE);
  process.exitCode = EXIT.USAGE;
}
