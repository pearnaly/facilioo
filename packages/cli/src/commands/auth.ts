import { resolve } from 'node:path';
import { Option, type Command } from 'commander';
import { baseUrlProblem } from '../base-url.js';
import {
  assertProfileName,
  configPath,
  hasProfile,
  loadConfig,
  profileOf,
  resolveProfile,
  saveConfig,
  type Config,
} from '../config.js';
import type { CliDeps } from '../deps.js';
import { CliError, EXIT, exitCodeFor } from '../errors.js';
import {
  forgetPassword,
  forgetPasswordIf,
  hasRememberedPassword,
  inspectRememberedPassword,
  isKeychainReadFailure,
  Keychain,
  KeychainTokenStore,
  KEYRING_SERVICE,
  portalOrigin,
  rememberedPassword,
  rememberPassword,
} from '../keychain.js';
import { kv, table, toJson } from '../output.js';
import { configDir } from '../paths.js';
import { readFirstLine, readHidden } from '../prompt.js';
import {
  commandContext,
  emit,
  globals,
  isRefusal,
  NEWER_PASSWORD_KEPT,
  openClient,
  type GlobalOptions,
} from '../session.js';

interface LoginOptions {
  username?: string;
  remember?: boolean;
  passwordStdin?: boolean;
  baseUrl?: string;
  /** Only to refuse it: a password on the command line ends up in the shell history and the process list. */
  password?: string;
}

/**
 * The profile `login` works on: the one that the other commands would pick (the flag, FACILIOO_PROFILE, the default
 * profile, or the only one), and for the very first login, when there is no profile at all, "default". Several
 * profiles and no way to tell which is meant is an error, as for the other commands: a new profile is made only by
 * naming it.
 */
function loginProfile(
  cfg: Config,
  flag: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const named = flag !== undefined || !!env.FACILIOO_PROFILE || cfg.defaultProfile !== undefined;
  if (!named && Object.keys(cfg.profiles).length === 0) return 'default';
  return resolveProfile(cfg, flag, env);
}

const entryName = (profile: string, secret: 'tokens' | 'password') =>
  `"${profile}/${secret}" of the service "${KEYRING_SERVICE}"`;

/**
 * The portal refused a remembered password that `login` reused: delete it (if it is still the one that was refused),
 * and say so, or say that it could not be.
 */
function refusedRememberedPassword(
  keychain: Keychain,
  profile: string,
  salt: string,
  refusal: unknown,
): CliError {
  const again = `run: facilioo login --profile ${profile}`;
  const message = refusal instanceof Error ? refusal.message : 'login refused';
  let hint: string;
  try {
    hint = forgetPasswordIf(keychain, profile, salt)
      ? `the remembered password was refused, so it has been deleted; ${again}`
      : `the remembered password was refused; ${NEWER_PASSWORD_KEPT}; ${again}`;
  } catch {
    // The refusal is what the person has to hear about; the failed delete is part of the hint.
    hint = `the remembered password was refused, but it could not be deleted from the OS keychain: delete the entry ${entryName(profile, 'password')}, then ${again}`;
  }
  return new CliError(message, exitCodeFor(refusal), { cause: refusal, hint });
}

/**
 * What `logout` reports when the saved session could not be read (so the portal could not be told which session to end).
 * The client clears the store all the same, but it rethrows the read error, which reads as if nothing had happened.
 * So the store is cleared again here, and when that works the error says what is true: the session is gone from the
 * keychain, and only the portal was not told. When it does not work (or the failure was another one: the store could
 * not be cleared, or the keychain module could not be loaded), the error is the original, unchanged.
 */
async function unreadableSession(
  e: unknown,
  deps: CliDeps,
  cfg: Config,
  profile: string,
): Promise<unknown> {
  if (!isKeychainReadFailure(e)) return e;
  try {
    await new KeychainTokenStore(
      new Keychain(deps.keyring),
      profile,
      portalOrigin(profileOf(cfg, profile)?.baseUrl),
    ).clear();
  } catch {
    return e;
  }
  return new CliError(
    `the saved session ("${profile}/tokens" in the OS keychain) was deleted, but it could not be read first, so the portal was not told`,
    e.exitCode,
    {
      cause: e,
      hint: 'the portal ends that session when it expires; to end it sooner, log in again and run: facilioo logout --everywhere',
    },
  );
}

/** What `login` says about the remembered password once the login has worked. */
interface PasswordOutcome {
  /** Whether the password that worked is remembered; null when that could not be found out. */
  remembered: boolean | null;
  /** Whether an older remembered password was deleted. */
  forgotten: boolean;
}

/**
 * What happens to the remembered password once a login has worked. With --remember the password that worked is
 * remembered (replacing any older one). Without it, a remembered password stays only if it is this very password for
 * this portal and account; any other (an old password, or one for another portal or account) is deleted, because
 * the person has just shown that they do not want it kept, and the caller says so. Only the entry that was looked at
 * is deleted: one that was remembered in the meantime stays. Failing to read or delete it does not fail the login
 * (it already worked and is stored): it is a warning.
 */
function settlePassword(
  deps: CliDeps,
  keychain: Keychain,
  profile: string,
  binding: { origin: string; username: string },
  password: string,
  remember: boolean,
): PasswordOutcome {
  if (remember) {
    rememberPassword(keychain, profile, { ...binding, password });
    return { remembered: true, forgotten: false };
  }
  let entry;
  try {
    entry = inspectRememberedPassword(keychain, profile, binding);
  } catch {
    deps.stderr.write(
      `warning: could not check the remembered password of profile "${profile}" in the OS keychain ` +
        `(the entry ${entryName(profile, 'password')}); an older one may still be there\n`,
    );
    return { remembered: null, forgotten: false };
  }
  if (!entry) return { remembered: false, forgotten: false };
  if (entry.bound && entry.password === password) return { remembered: true, forgotten: false };
  try {
    return { remembered: false, forgotten: forgetPasswordIf(keychain, profile, entry.salt) };
  } catch {
    deps.stderr.write(
      `warning: the older remembered password of profile "${profile}" could not be deleted from the OS keychain; ` +
        `delete the entry ${entryName(profile, 'password')}\n`,
    );
    return { remembered: false, forgotten: false };
  }
}

/** A failure after the login worked: the session is stored, so the message starts by saying that. */
function loggedInBut(e: unknown, what: string): CliError {
  if (e instanceof CliError) {
    return new CliError(`you are logged in, but ${e.message}`, e.exitCode, {
      cause: e,
      ...(e.hint === undefined ? {} : { hint: e.hint }),
    });
  }
  return new CliError(
    `you are logged in, but ${what}${e instanceof Error ? `: ${e.message}` : ''}`,
    EXIT.BUG,
    { cause: e },
  );
}

async function askPassword(deps: CliDeps, opts: LoginOptions, username: string): Promise<string> {
  // At a terminal the answer is typed in hidden, also with --password-stdin: reading a line there would echo it.
  if (opts.passwordStdin && !deps.stdin.isTTY) return readFirstLine(deps.stdin);
  return readHidden(deps.stdin, deps.stderr, `Password for ${username}: `, {
    platform: deps.platform,
    env: deps.env,
  });
}

async function login(deps: CliDeps, cmd: Command, opts: LoginOptions): Promise<void> {
  if (opts.password !== undefined) {
    throw new CliError('the password cannot be given as an argument', EXIT.USAGE, {
      hint: 'a password on the command line stays in the shell history; type it when asked, or pipe it in with --password-stdin',
    });
  }
  const g = globals(cmd);
  const dir = configDir(deps.env, deps.platform, deps.homedir);
  const cfg = loadConfig(dir);
  const profile = loginProfile(cfg, g.profile, deps.env);
  const existing = profileOf(cfg, profile);
  const username = (opts.username ?? existing?.username ?? '').trim();
  if (!username)
    throw new CliError(`profile "${profile}" has no account yet`, EXIT.USAGE, {
      hint: 'pass --username <e-mail>',
    });
  if (opts.baseUrl !== undefined) {
    const problem = baseUrlProblem(opts.baseUrl);
    if (problem) throw new CliError(`--base-url ${problem}`, EXIT.USAGE);
  }
  const usedBaseUrl = opts.baseUrl ?? existing?.baseUrl;
  const origin = portalOrigin(usedBaseUrl);
  const binding = { origin, username };

  const keychain = new Keychain(deps.keyring);
  // Reused only for this portal and this account; a --password-stdin login never reads the keychain for it.
  const remembered = opts.passwordStdin
    ? undefined
    : rememberedPassword(keychain, profile, binding);
  const password = remembered ? remembered.password : await askPassword(deps, opts, username);
  if (!password) throw new CliError('the password is empty', EXIT.USAGE);

  const next: Config = {
    ...cfg,
    profiles: {
      ...cfg.profiles,
      [profile]: {
        ...existing,
        username,
        ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      },
    },
  };
  // Nothing is deleted or changed before the login has worked. Its own save of the session replaces the old one.
  let result;
  try {
    result = await openClient(deps, next, profile).auth.login({ email: username, password });
  } catch (e) {
    if (remembered && isRefusal(e))
      throw refusedRememberedPassword(keychain, profile, remembered.salt, e);
    throw e;
  }
  // The config is read again: the prompt and the login took time, and others may have changed it meanwhile (an inbox
  // run, a `config set`, a login to another profile). Only this profile's own change is applied to what is there now:
  // the account, and the base URL that this login used, which is the portal that the session is bound to.
  try {
    const latest = loadConfig(dir);
    const profileNow = { ...profileOf(latest, profile), username };
    if (usedBaseUrl === undefined) delete profileNow.baseUrl;
    else profileNow.baseUrl = usedBaseUrl;
    latest.profiles[profile] = profileNow;
    latest.defaultProfile ??= profile;
    saveConfig(dir, latest);
  } catch (e) {
    throw loggedInBut(e, 'the config could not be saved');
  }
  let outcome: PasswordOutcome;
  try {
    outcome = settlePassword(deps, keychain, profile, binding, password, opts.remember === true);
  } catch (e) {
    throw loggedInBut(e, 'the password could not be remembered');
  }

  emit(
    deps,
    g,
    {
      profile,
      account: {
        id: result.account.id,
        email: result.account.email,
        fullName: result.account.fullName,
      },
      party: result.party ? { id: result.party.id, fullName: result.party.fullName } : null,
      passwordRemembered: outcome.remembered,
      passwordForgotten: outcome.forgotten,
    },
    () =>
      `Logged in as ${result.account.fullName ?? result.account.email ?? username} (profile "${profile}").\n` +
      (outcome.remembered
        ? 'The password is kept in the OS keychain for automatic re-login.\n'
        : '') +
      (outcome.forgotten
        ? 'The previously remembered password was deleted; pass --remember to keep this one.\n'
        : ''),
  );
}

interface ProfileStatus {
  name: string;
  username: string | null;
  baseUrl: string | null;
  /** 'unknown': the keychain could not be read for this profile. */
  session: 'none' | 'expired' | 'active' | 'unknown';
  sessionExpires: string | null;
  /** null: the keychain could not be read. */
  passwordRemembered: boolean | null;
  /** Bound to this portal and this account, the only kind that is ever used. null: the keychain could not be read. */
  passwordUsable: boolean | null;
  /** The profile that the configuration names as the default. */
  default: boolean;
  /** The profile that a command without --profile would use (what the `*` marks). */
  selected: boolean;
}

async function status(deps: CliDeps, cmd: Command): Promise<void> {
  const g = globals(cmd);
  const dir = configDir(deps.env, deps.platform, deps.homedir);
  const cfg = loadConfig(dir);
  const keychain = new Keychain(deps.keyring);
  const now = deps.now().getTime();
  let picked: string | undefined;
  try {
    picked = resolveProfile(cfg, g.profile, deps.env);
  } catch {
    // Several profiles and no way to tell which is meant, or a bad name: no profile is marked.
  }
  const profiles: ProfileStatus[] = [];
  for (const [name, p] of Object.entries(cfg.profiles)) {
    const origin = portalOrigin(p.baseUrl);
    // One profile whose keychain entries cannot be read must not hide the others.
    let session: ProfileStatus['session'] = 'unknown';
    let sessionExpires: string | null = null;
    try {
      const tokens = await new KeychainTokenStore(keychain, name, origin).load();
      const expires = tokens ? Date.parse(tokens.refreshExpiresAt) : NaN;
      session = !tokens
        ? 'none'
        : Number.isFinite(expires) && expires <= now
          ? 'expired'
          : 'active';
      sessionExpires = tokens?.refreshExpiresAt ?? null;
    } catch {
      // stays 'unknown'
    }
    let passwordRemembered: boolean | null = null;
    let passwordUsable: boolean | null = null;
    try {
      const entry = inspectRememberedPassword(keychain, name, {
        origin,
        username: p.username ?? '',
      });
      passwordRemembered = entry !== undefined;
      passwordUsable = entry?.bound === true && p.username !== undefined;
    } catch {
      // stay null
    }
    profiles.push({
      name,
      username: p.username ?? null,
      baseUrl: p.baseUrl ?? null,
      session,
      sessionExpires,
      passwordRemembered,
      passwordUsable,
      default: cfg.defaultProfile === name,
      selected: picked === name,
    });
  }
  emit(
    deps,
    g,
    { configPath: configPath(dir), defaultProfile: cfg.defaultProfile ?? null, profiles },
    () =>
      profiles.length === 0
        ? 'No profiles yet. Run: facilioo login --username <e-mail>\n'
        : table(profiles, [
            { header: 'PROFILE', value: (p) => `${p.name}${p.selected ? ' *' : ''}` },
            { header: 'ACCOUNT', value: (p) => p.username },
            {
              header: 'SESSION',
              value: (p) =>
                p.session === 'active'
                  ? `active until ${p.sessionExpires?.slice(0, 10)}`
                  : p.session,
            },
            {
              header: 'PASSWORD',
              value: (p) =>
                p.passwordRemembered === null
                  ? 'unknown'
                  : !p.passwordRemembered
                    ? ''
                    : p.passwordUsable
                      ? 'remembered'
                      : 'remembered, for another portal or account (not used)',
              max: 80,
            },
          ]),
  );
}

const CONFIG_KEYS = ['default-profile', 'base-url', 'sync.out', 'sync.mapping'] as const;

/**
 * A path as an absolute one, against the working directory. It is a path of the file system, so the host's own `node:path`
 * makes it absolute: `deps.platform` names conventions (where the config lives, which hints to give), not the host's
 * path syntax, and the same host later reads the setting back with the same functions.
 */
function absolute(deps: CliDeps, value: string): string {
  return resolve(deps.cwd(), value);
}

/** A best-effort cleanup in the keychain: whether it worked; a failure is a warning with the entry to delete by hand. */
async function bestEffort(
  deps: CliDeps,
  what: string,
  profile: string,
  secret: 'tokens' | 'password',
  step: () => void | Promise<void>,
): Promise<boolean> {
  try {
    await step();
    return true;
  } catch {
    deps.stderr.write(
      `warning: could not delete the ${what} of profile "${profile}" from the OS keychain; ` +
        `it cannot be used for the other portal, but you can delete the entry ${entryName(profile, secret)}\n`,
    );
    return false;
  }
}

/**
 * Another base URL for a profile. When it is another portal (another origin: a different path or the explicit
 * default URL is the same portal), the profile's session and remembered password, which are bound to the old one,
 * are deleted too, after the config is saved.
 */
async function setBaseUrl(
  deps: CliDeps,
  g: GlobalOptions,
  dir: string,
  cfg: Config,
  value: string,
): Promise<void> {
  const problem = baseUrlProblem(value);
  if (problem) throw new CliError(`base-url ${problem}`, EXIT.USAGE);
  const profile = resolveProfile(cfg, g.profile, deps.env);
  const current = profileOf(cfg, profile);
  if (!current) {
    throw new CliError(`no profile named "${profile}"`, EXIT.USAGE, {
      hint: `create it with: facilioo login --profile ${profile} --username <e-mail> --base-url <url>`,
    });
  }
  const oldOrigin = portalOrigin(current.baseUrl);
  const portalChanged = oldOrigin !== portalOrigin(value);
  cfg.profiles[profile] = { ...current, baseUrl: value };
  saveConfig(dir, cfg); // first: the keychain is cleaned up only once the new address is safe
  let sessionDeleted = false;
  let passwordDeleted = false;
  if (portalChanged) {
    // Best effort: the secrets are bound to the old portal, so they are not used for the new one in any case.
    // What is reported as deleted is what was there and has been deleted. When it cannot be told whether
    // there is something (an unreadable keychain), the deletion is tried all the same.
    const keychain = new Keychain(deps.keyring);
    const exists = (look: () => boolean) => {
      try {
        return look();
      } catch {
        return true;
      }
    };
    if (exists(() => keychain.get(profile, 'tokens') !== undefined)) {
      sessionDeleted = await bestEffort(deps, 'saved session', profile, 'tokens', () =>
        new KeychainTokenStore(keychain, profile, oldOrigin).clear(),
      );
    }
    if (exists(() => hasRememberedPassword(keychain, profile))) {
      passwordDeleted = await bestEffort(deps, 'remembered password', profile, 'password', () =>
        forgetPassword(keychain, profile),
      );
    }
  }
  emit(
    deps,
    g,
    { key: 'base-url', value, profile, portalChanged, sessionDeleted, passwordDeleted },
    () => {
      const gone = [
        sessionDeleted ? 'saved session' : '',
        passwordDeleted ? 'remembered password' : '',
      ].filter(Boolean);
      if (!portalChanged || gone.length === 0) return `base-url = ${value}\n`;
      return (
        `base-url = ${value}\n` +
        `This is another portal, so the ${gone.join(' and the ')} of profile "${profile}" ${gone.length > 1 ? 'were' : 'was'} deleted.\n` +
        'Log in again: facilioo login\n'
      );
    },
  );
}

async function configSet(deps: CliDeps, cmd: Command, key: string, value: string): Promise<void> {
  const g = globals(cmd);
  const dir = configDir(deps.env, deps.platform, deps.homedir);
  if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
    throw new CliError(`unknown setting "${key}"`, EXIT.USAGE, {
      hint: `settings: ${CONFIG_KEYS.join(', ')}`,
    });
  }
  if (value.trim() === '') throw new CliError(`the value of ${key} is empty`, EXIT.USAGE);
  const cfg = loadConfig(dir);
  if (key === 'base-url') return setBaseUrl(deps, g, dir, cfg, value);
  let stored = value;
  switch (key) {
    case 'default-profile':
      assertProfileName(value);
      if (!hasProfile(cfg, value)) throw new CliError(`no profile named "${value}"`, EXIT.USAGE);
      cfg.defaultProfile = value;
      break;
    case 'sync.out':
      stored = absolute(deps, value);
      cfg.sync = { ...cfg.sync, out: stored };
      break;
    case 'sync.mapping':
      stored = absolute(deps, value);
      cfg.sync = { ...cfg.sync, mapping: stored };
      break;
  }
  saveConfig(dir, cfg);
  emit(deps, g, { key, value: stored }, () => `${key} = ${stored}\n`);
}

export function registerAuthCommands(program: Command, deps: CliDeps): void {
  program
    .command('login')
    .description('log in and keep the session in the OS keychain')
    .option('--username <email>', 'account e-mail address (remembered per profile)')
    .option('--remember', 'also keep the password in the OS keychain, for automatic re-login')
    .option('--password-stdin', 'read the password from the first line of stdin')
    .option('--base-url <url>', 'API base URL (default https://api.facilioo.de)')
    // Not an option that works: it exists to refuse a password on the command line in words, without echoing it back.
    .addOption(new Option('--password <value>').hideHelp())
    .action((opts: LoginOptions, cmd: Command) => login(deps, cmd, opts));

  program
    .command('logout')
    .description('end the session and forget its tokens (a remembered password is kept)')
    .option('--everywhere', 'end the sessions on all devices')
    .action(async (opts: { everywhere?: boolean }, cmd: Command) => {
      const { g, cfg, profile, client } = commandContext(deps, cmd);
      // The two reads around the logout are only for the report: a keychain that cannot be read must not stop the logout,
      // which clears what it can and tells the portal.
      let wasLoggedIn: boolean | null = null;
      try {
        wasLoggedIn = (await client.auth.state()) !== 'none';
      } catch {
        // not known
      }
      // Even without a session: it also clears whatever the keychain holds under this profile's tokens.
      let serverConfirmed: boolean;
      try {
        ({ serverConfirmed } = await client.auth.logout(opts.everywhere === true));
      } catch (e) {
        throw await unreadableSession(e, deps, cfg, profile);
      }
      let passwordKept: boolean | null = null;
      let passwordUsable: boolean | null = null;
      try {
        const settings = profileOf(cfg, profile);
        const entry = inspectRememberedPassword(new Keychain(deps.keyring), profile, {
          origin: portalOrigin(settings?.baseUrl),
          username: settings?.username ?? '',
        });
        passwordKept = entry !== undefined;
        passwordUsable = entry?.bound === true && settings?.username !== undefined;
      } catch {
        // not known
      }
      emit(deps, g, { profile, serverConfirmed, passwordKept, passwordUsable, wasLoggedIn }, () => {
        const confirmed = serverConfirmed
          ? ''
          : ' The portal did not confirm it; the session ends when it expires.';
        const ended =
          wasLoggedIn === false
            ? `You were not logged in (profile "${profile}"). Nothing to end.\n`
            : `Logged out (profile "${profile}").${confirmed}${wasLoggedIn === null ? ' The saved session could not be read first, so it is not known whether you were logged in.' : ''}\n`;
        const password =
          passwordKept === null
            ? 'Could not check whether a password is remembered (the OS keychain could not be read).\n'
            : !passwordKept
              ? ''
              : passwordUsable
                ? 'The remembered password is kept: the next `facilioo login` uses it, but nothing logs in by itself.\n' +
                  '`facilioo config forget` deletes it.\n'
                : 'A remembered password is kept, but it is bound to another portal or account, so no login uses it.\n' +
                  '`facilioo config forget` deletes it.\n';
        return ended + password;
      });
    });

  program
    .command('status')
    .description('profiles, sessions and remembered passwords')
    .action((_o, cmd: Command) => status(deps, cmd));

  program
    .command('whoami')
    .description('the logged-in account')
    .action(async (_o, cmd: Command) => {
      const { g, profile, client } = commandContext(deps, cmd);
      const me = await client.me();
      // The same fields, under the same names, as the result of login.
      const data = {
        profile,
        account: { id: me.account.id, email: me.account.email, fullName: me.account.fullName },
        party: { id: me.party.id, fullName: me.party.fullName },
      };
      emit(deps, g, data, () =>
        kv([
          ['name', me.account.fullName],
          ['e-mail', me.account.email],
          ['account', me.account.id],
          ['party', `${me.party.id}${me.party.fullName ? ` (${me.party.fullName})` : ''}`],
        ]),
      );
    });

  const config = program.command('config').description('show and change settings');
  config
    .command('path')
    .description('where the config file is')
    .action((_o, cmd: Command) => {
      const dir = configDir(deps.env, deps.platform, deps.homedir);
      emit(deps, globals(cmd), { path: configPath(dir) }, () => `${configPath(dir)}\n`);
    });
  config
    .command('show')
    .description('print the config (it holds no secrets)')
    .action(() => {
      deps.stdout.write(toJson(loadConfig(configDir(deps.env, deps.platform, deps.homedir))));
    });
  config
    .command('set <key> <value>')
    .description(`change a setting: ${CONFIG_KEYS.join(', ')}`)
    .action((key: string, value: string, _o, cmd: Command) => configSet(deps, cmd, key, value));
  config
    .command('forget')
    .description('delete a profile and its secrets from the OS keychain')
    .action(async (_o, cmd: Command) => {
      const { g, dir, cfg, profile, client } = commandContext(deps, cmd);
      try {
        await client.auth.logout(false);
      } catch {
        // Best effort: the local secrets are deleted below, and a keychain that cannot do it is reported there.
      }
      // The profile stays in the config until its secrets are gone, so that a failure can be run again.
      const keychain = new Keychain(deps.keyring);
      await new KeychainTokenStore(
        keychain,
        profile,
        portalOrigin(profileOf(cfg, profile)?.baseUrl),
      ).clear();
      forgetPassword(keychain, profile);
      // The config is read again: the portal was asked meanwhile, and others may have changed it. Only this profile goes.
      const latest = loadConfig(dir);
      delete latest.profiles[profile];
      delete latest.inbox[profile];
      if (latest.defaultProfile === profile) delete latest.defaultProfile;
      saveConfig(dir, latest);
      emit(
        deps,
        g,
        { profile },
        () =>
          `Forgot profile "${profile}": its session and remembered password are deleted from the OS keychain.\n`,
      );
    });
}
