import type { Command } from 'commander';
import { configPath, hasProfile, loadConfig, saveConfig, type Config } from '../config.js';
import type { CliDeps } from '../deps.js';
import { CliError, codeOf, EXIT, messageOf } from '../errors.js';
import { collectInbox, inboxSince, type Inbox } from '../inbox/collect.js';
import { localFileError } from '../local-files.js';
import { cell, cellEnd, dateTime, day } from '../output.js';
import { commandContext, emit, parseDate } from '../session.js';

/** The most characters of a title, or of the place of an entry, that the text output shows; `--json` has all of it. */
const SHOWN_MAX = 160;
const SEPARATOR = ' / ';

/**
 * A place (a group path) cut to SHOWN_MAX characters from its start, so that the innermost group stays: whole groups from the
 * outside are left off (`… / 2026 / Abrechnung`), and only a last group that is too long by itself is cut, at its start.
 */
function shownPlace(place: string): string {
  const fits = (text: string): boolean => cell(text, SHOWN_MAX) === text;
  if (fits(place)) return place;
  const groups = place.split(SEPARATOR);
  while (groups.length > 1) {
    groups.shift();
    const shortened = `…${SEPARATOR}${groups.join(SEPARATOR)}`;
    if (fits(shortened)) return shortened;
  }
  return cellEnd(groups[0], SHOWN_MAX);
}

export function renderInbox(inbox: Inbox): string {
  const lines = [`New since ${dateTime(inbox.since)}:`];
  for (const s of inbox.sections) {
    if (!s.available) lines.push(`${s.label}: not available on this portal`);
    else if (s.entries.length === 0) lines.push(`${s.label}: nothing new`);
    else {
      lines.push(`${s.label} (${s.entries.length})`);
      for (const e of s.entries) {
        const place = e.context ? `  [${shownPlace(e.context)}]` : '';
        lines.push(`  ${day(e.date).padEnd(10)}  ${cell(e.title, SHOWN_MAX)}${place}  #${e.id}`);
      }
    }
    // Said also when nothing else is new: the person should know that the section is empty because of this, not by itself.
    if (s.available && s.own) lines.push(`  (${s.own} of your own replies left out)`);
  }
  return `${lines.join('\n')}\n`;
}

/** The time of the profile's last `inbox` run, if there was one. Own entries only: a profile may be named `constructor`. */
export function lastSeen(cfg: Config, profile: string): string | undefined {
  return Object.hasOwn(cfg.inbox, profile) ? cfg.inbox[profile] : undefined;
}

/**
 * What to throw for a failure of the save: the error the person is told about, or the failure itself when it is neither of
 * the two kinds of error that a save can meet, so that a bug stays one (exit 10).
 * - A file system error (it has a code) becomes one that names the config file, the operation and the code, with something to
 *   try. That includes one that the config module wrapped when it read the file again: its original is looked at, so that
 *   a lock (EBUSY and the like) gets the hint for a lock and not "fix the file".
 * - The config module's own errors (it cannot be parsed, it would not be valid, it is from a newer version) already say what is
 *   wrong, and keep their hint.
 */
function notSaved(e: unknown, dir: string, platform: NodeJS.Platform): unknown {
  const path = configPath(dir);
  let reason: unknown;
  if (typeof codeOf(e) === 'string') reason = localFileError(path, e, platform, 'write');
  else if (e instanceof CliError)
    reason =
      typeof codeOf(e.cause) === 'string' ? localFileError(path, e.cause, platform, 'read') : e;
  else return e;
  const hint = reason instanceof CliError ? reason.hint : undefined;
  return new CliError(
    `the inbox was shown, but the last-seen time could not be saved: ${messageOf(reason)}`,
    EXIT.USAGE,
    {
      cause: e,
      ...(hint === undefined ? {} : { hint }),
    },
  );
}

/**
 * Stores `until` (the start of an inbox run) as the profile's last-seen time, for the CLI's `inbox` and the MCP server's
 * `inbox` with `mark_seen`.
 *
 * The config is read again: the run took time, and another command may have changed it meanwhile; only this one entry is
 * changed in what is there now. When the profile is gone from the config (`config forget` ran meanwhile), nothing is
 * written, so that the profile is not brought back, and the answer is false. True when the time was stored.
 *
 * A config that cannot be read again or written is an error with exit code 4 that starts by saying the inbox was shown
 * (this is called after it was): the next run then shows the same changes again. Any other failure is thrown as it is.
 */
export function rememberInboxTime(
  dir: string,
  profile: string,
  until: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    const fresh = loadConfig(dir);
    if (!hasProfile(fresh, profile)) return false;
    fresh.inbox[profile] = until;
    saveConfig(dir, fresh);
    return true;
  } catch (e) {
    throw notSaved(e, dir, platform);
  }
}

export function registerInboxCommand(program: Command, deps: CliDeps): void {
  program
    .command('inbox')
    .description('what is new since the last inbox run')
    .option(
      '--since <date>',
      'show changes since YYYY-MM-DD (midnight in Europe/Berlin) instead; not remembered',
      parseDate,
    )
    .action(async (o: { since?: string }, cmd: Command) => {
      const { g, dir, cfg, profile, client } = commandContext(deps, cmd);
      const now = deps.now();
      const until = now.toISOString();
      const since = o.since ?? inboxSince(lastSeen(cfg, profile), now);
      // A section that fails (other than with 403) fails the command here, so nothing is stored below.
      const inbox = await collectInbox(client, since, until);
      emit(deps, g, inbox, () => renderInbox(inbox));
      if (o.since === undefined && !rememberInboxTime(dir, profile, until, deps.platform)) {
        deps.stderr.write(
          `warning: the last-seen time was not stored: profile ${profile} no longer exists\n`,
        );
      }
    });
}
