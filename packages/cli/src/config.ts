import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { baseUrlProblem } from './base-url.js';
import { CliError, EXIT } from './errors.js';

/** The config version this program reads and writes. A file with a higher one comes from a newer facilioo. */
export const CONFIG_VERSION = 1;

/** Lowercase only, so a profile is the same name on every file system and in every shell. */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROFILE_RULE =
  'profile names are 1 to 32 lowercase letters, digits, "_" or "-", and start with a letter or digit';
const ProfileNameZ = z.string().regex(PROFILE_NAME, PROFILE_RULE);

// Loose objects keep keys this version does not know, so a load followed by a save does not drop what a
// newer version wrote.
// The client refuses a bad base URL when it is created; checking it here as well turns that into an error about the file.
const BaseUrlZ = z.string().superRefine((raw, ctx) => {
  const problem = baseUrlProblem(raw);
  if (problem) ctx.addIssue({ code: 'custom', message: `the base URL ${problem}` });
});
const ProfileZ = z.looseObject({ username: z.string().optional(), baseUrl: BaseUrlZ.optional() });
const SyncZ = z.looseObject({ out: z.string().optional(), mapping: z.string().optional() });

export const ConfigZ = z.looseObject({
  version: z.number().int().positive().default(CONFIG_VERSION),
  defaultProfile: ProfileNameZ.optional(),
  profiles: z.record(ProfileNameZ, ProfileZ).default({}),
  sync: SyncZ.default({}),
  /** profile -> ISO time of the last `facilioo inbox` run */
  inbox: z.record(ProfileNameZ, z.iso.datetime({ offset: true })).default({}),
});

export type Config = z.infer<typeof ConfigZ>;
export type Profile = z.infer<typeof ProfileZ>;

/**
 * The settings of a profile, or undefined when the config has none by that name. Own entries only: `constructor` is a
 * valid profile name, and `cfg.profiles['constructor']` would otherwise be the constructor function of Object. Every
 * lookup of a profile by name goes through here (or `hasProfile`).
 */
export function profileOf(cfg: Config, name: string): Profile | undefined {
  return Object.hasOwn(cfg.profiles, name) ? cfg.profiles[name] : undefined;
}

/** Whether the config has a profile by this name (see {@link profileOf}). */
export function hasProfile(cfg: Config, name: string): boolean {
  return Object.hasOwn(cfg.profiles, name);
}

export function configPath(dir: string): string {
  return join(dir, 'config.json');
}

/** JSON state files (config, sync state): written atomically, readable by the owner only. */
export function writeJsonAtomic(path: string, data: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

const FIX_HINT = 'fix the file, or move it away and log in again';

export function loadConfig(dir: string): Config {
  const path = configPath(dir);
  if (!existsSync(path)) return ConfigZ.parse({});
  let raw: unknown;
  try {
    const text = readFileSync(path, 'utf8');
    // Windows editors save UTF-8 with a byte order mark, which JSON.parse does not accept.
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw new CliError(`cannot read ${path}: ${(e as Error).message}`, EXIT.BUG, {
      cause: e,
      hint: FIX_HINT,
    });
  }
  // Before the shape is checked: a newer version may have changed the shape, and "invalid" would mislead.
  const version =
    typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined;
  if (typeof version === 'number' && Number.isInteger(version) && version > CONFIG_VERSION) {
    throw new CliError(
      `the config file was written by a newer facilioo version (${path} has version ${version}; this one reads version ${CONFIG_VERSION})`,
      EXIT.BUG,
      { hint: 'update facilioo' },
    );
  }
  const parsed = ConfigZ.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CliError(
      `${path} is not a valid facilioo config: ${describeIssue(issue)}`,
      EXIT.BUG,
      { hint: FIX_HINT },
    );
  }
  return parsed.data;
}

function describeIssue(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return 'unknown problem';
  // A bad key of a record reports "invalid key"; the reason is in its nested issue.
  const reason =
    issue.code === 'invalid_key' ? (issue.issues[0]?.message ?? issue.message) : issue.message;
  return `${issue.path.map(String).join('.')}: ${reason}`;
}

/**
 * Writes the config atomically, after checking it with the rule that loadConfig applies: the CLI must never save a
 * config that it would then refuse to load. A config that fails the check is a usage error (exit 4), not written, and
 * the message names the first problem and never the value that caused it.
 */
export function saveConfig(dir: string, cfg: Config): void {
  const parsed = ConfigZ.safeParse(cfg);
  if (!parsed.success) {
    throw new CliError(
      `the config was not saved because it would not be valid: ${describeIssue(parsed.error.issues[0])}`,
      EXIT.USAGE,
    );
  }
  writeJsonAtomic(configPath(dir), parsed.data);
}

export function assertProfileName(name: string): string {
  if (PROFILE_NAME.test(name)) return name;
  // Never lowercase silently: the name would then differ from what the user typed.
  const onlyCase = name !== name.toLowerCase() && PROFILE_NAME.test(name.toLowerCase());
  throw new CliError(`invalid profile name: ${name}`, EXIT.USAGE, {
    hint: onlyCase ? 'profile names are lowercase' : PROFILE_RULE,
  });
}

/** --profile, then FACILIOO_PROFILE, then the default profile, then the only profile. */
export function resolveProfile(
  cfg: Config,
  flag: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const names = Object.keys(cfg.profiles);
  // An empty FACILIOO_PROFILE (a variable set to nothing) counts as unset.
  const name =
    flag ??
    (env.FACILIOO_PROFILE || undefined) ??
    cfg.defaultProfile ??
    (names.length === 1 ? names[0] : undefined);
  if (name === undefined) {
    if (names.length === 0)
      throw new CliError('no profile yet', EXIT.LOGIN, {
        hint: 'run: facilioo login --username <e-mail>',
      });
    throw new CliError(
      `several profiles exist (${names.join(', ')}) and none is the default`,
      EXIT.USAGE,
      {
        hint: 'pass --profile <name>, or run: facilioo config set default-profile <name>',
      },
    );
  }
  return assertProfileName(name);
}
