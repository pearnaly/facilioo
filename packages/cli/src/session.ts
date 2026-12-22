import { createHash } from 'node:crypto';
import { FaciliooClient, isFaciliooError } from '@pearnaly/facilioo';
import { InvalidArgumentError, type Command } from 'commander';
import { loadConfig, profileOf, resolveProfile, type Config } from './config.js';
import type { CliDeps } from './deps.js';
import { CliError, EXIT } from './errors.js';
import {
  forgetPasswordIf,
  Keychain,
  KeychainTokenStore,
  KEYRING_SERVICE,
  portalOrigin,
  rememberedPassword,
} from './keychain.js';
import { portalMidnight, toJson } from './output.js';
import { configDir } from './paths.js';
import { VERSION } from './version.js';

export interface GlobalOptions {
  profile?: string;
  json?: boolean;
}

export function globals(cmd: Command): GlobalOptions {
  return cmd.optsWithGlobals() as GlobalOptions;
}

/**
 * What a process remembers about the login with a remembered password, across clients. The MCP server's
 * McpSession keeps one client per (profile, username, baseUrl), but a new client starts with nothing remembered,
 * and a refusal or a request to wait must outlast the client that met it.
 */
export interface ReloginGuard {
  /**
   * The remembered passwords that the portal has refused, each as the SHA-256 of `<profile>\0<salt>\0<password>`:
   * only the hash is kept, never the password. A refused password that could not be deleted from the keychain
   * is not sent again. One that is remembered again later has a new salt, so it is tried.
   */
  refused: Set<string>;
  /** Per profile: the time (ms since the epoch) before which the portal asked not to be tried again. */
  notBefore: Map<string, number>;
}

export function createReloginGuard(): ReloginGuard {
  return { refused: new Set(), notBefore: new Map() };
}

/** What every client of this process shares unless it is given a guard of its own (tests do). */
const processGuard = createReloginGuard();

function refusalKey(profile: string, salt: string, password: string): string {
  return createHash('sha256').update(`${profile}\0${salt}\0${password}`).digest('hex');
}

/** How long to hold off after a 429 that does not say how long (seconds), and the longest wait that is believed. */
const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 3600;

/**
 * True when the portal said "no" to a login (or to the credentials in it) rather than "not now": a FaciliooError
 * that is AUTH_FAILED, or has a 4xx status other than 408 (timeout) and 429 (asked to wait). The password is
 * wrong, or the account is locked or gone: trying it again would only make that worse. A lost connection, an
 * outage (5xx), a timeout and a request to wait are not refusals. `facilioo login` and the re-login hook share it.
 */
export function isRefusal(e: unknown): boolean {
  if (!isFaciliooError(e)) return false;
  if (e.code === 'AUTH_FAILED') return true;
  const status = e.status;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** What is said when the refused password is no longer the one that is remembered: another process remembered a new one meanwhile. */
export const NEWER_PASSWORD_KEPT = 'a password that was remembered since is kept';

/**
 * What to tell the person when the portal refused the remembered password. The password goes first: a
 * refused one must never be tried again, because repeated wrong logins can lock the account. The message
 * and the hint name the profile and the status only; neither the password nor the e-mail address, nor
 * anything the portal wrote.
 */
function refusedPassword(
  keychain: Keychain,
  profile: string,
  salt: string,
  status: number,
  usual: boolean,
  cause: unknown,
): CliError {
  // Whether the refused password is gone: true when it was deleted, false when it was no longer there to be deleted
  // (replaced meanwhile), null when the keychain failed just now: the refusal is still what the person has to hear about.
  let deleted: boolean | null;
  try {
    // Only the entry that was refused: one that another process remembered meanwhile has not been tried, and stays.
    deleted = forgetPasswordIf(keychain, profile, salt);
  } catch {
    deleted = null;
  }
  const login = `facilioo login --profile ${profile}`;
  const what = usual
    ? 'the remembered password was refused'
    : `the portal refused the login with the remembered password (HTTP ${status})`;
  if (deleted === null) {
    return new CliError(`${what}, but it could not be deleted from the OS keychain`, EXIT.LOGIN, {
      cause,
      hint: `delete the entry "${profile}/password" of the service "${KEYRING_SERVICE}" in the OS keychain, then run: ${login}`,
    });
  }
  return new CliError(
    deleted ? `${what}, so it has been deleted` : `${what}; ${NEWER_PASSWORD_KEPT}`,
    EXIT.LOGIN,
    {
      cause,
      hint: `run: ${login}`,
    },
  );
}

/**
 * Takes the session of the other account out again and says so. The error is always the same one (exit 1): that
 * the tokens could not be cleared is told by its hint and cause, not by another error. When they could not be
 * cleared, `stuck` names the refresh token of the session that is left in the keychain.
 *
 * Calling `auth.logout()` inside the re-login hook is safe although the hook's contract in auth.ts mentions only
 * `auth.login`. The contract exists because a request through the client's transport answers a 401 by recovering
 * the session, and that recovery would wait on the very recovery that is running the hook: a deadlock. `logout`
 * posts directly through the raw API, not through the retrying transport, so it never starts or waits for a
 * recovery. It is also the one call that clears the client's own memory of the tokens as well as the keychain's,
 * and it does the memory first: even when the keychain cannot be cleared (the error below), this client no longer
 * holds the other account's token and does not take it back from the keychain. When the clear worked it also ends
 * the other account's session on the portal.
 */
async function accountSwitched(
  client: FaciliooClient,
  tokenStore: KeychainTokenStore,
  profile: string,
): Promise<{ error: CliError; stuck?: { token: string | undefined } }> {
  const message = 'the remembered password logged in to a different account; log in again';
  const login = `facilioo login --profile ${profile}`;
  try {
    await client.auth.logout();
  } catch (cause) {
    // The other account's tokens are still in the keychain: say which, so that the hook can tell them from a session
    // that someone stores later.
    let token: string | undefined;
    try {
      token = (await tokenStore.load())?.refreshToken;
    } catch {
      // unreadable too: the hook then stays logged out
    }
    return {
      error: new CliError(message, EXIT.LOGIN, {
        cause,
        hint: `delete the entry "${profile}/tokens" of the service "${KEYRING_SERVICE}" in the OS keychain, then run: ${login}`,
      }),
      stuck: { token },
    };
  }
  return { error: new CliError(message, EXIT.LOGIN, { hint: `run: ${login}` }) };
}

function waitMessage(seconds: number, cause?: unknown): CliError {
  return new CliError(
    `the portal asked to wait; try again in ${seconds} s`,
    EXIT.UNREACHABLE,
    cause === undefined ? {} : { cause },
  );
}

/**
 * A client for one profile: tokens in the OS keychain, automatic re-login with a remembered password.
 *
 * Tokens and the remembered password are bound to the portal (the origin of the profile's base URL) and the
 * password to the user name too: after a change of either, they are not used. The re-login happens only for a
 * session that exists (a logout is not undone by a remembered password), never repeats a refused password,
 * waits when the portal asks it to, and never carries on as another account than the one that was logged in.
 *
 * Whatever this client's token store or re-login hook throws reaches the caller as it is (the client does
 * not wrap errors from them), so a keychain failure arrives as the CliError of keychain.ts and a refused
 * password as the CliError below, each with its exit code and hint.
 */
export function openClient(
  deps: CliDeps,
  cfg: Config,
  profile: string,
  guard: ReloginGuard = processGuard,
): FaciliooClient {
  const keychain = new Keychain(deps.keyring);
  const settings = profileOf(cfg, profile) ?? {};
  const origin = portalOrigin(settings.baseUrl);
  const tokenStore = new KeychainTokenStore(keychain, profile, origin);
  // Set when the remembered password led to another account and its tokens could not be cleared from the keychain:
  // they are still there, and a second login would take them for the session to continue. It names the refresh
  // token of that stuck session (undefined when it could not be read), so that it holds only for as long as it is
  // what the keychain holds: a login in a terminal, or a cleanup by hand, makes it a different session. This
  // mirrors the client's own list of sessions that a logout could not remove, which does not cover this hook
  // because the hook reads the keychain by itself.
  let stuck: { token: string | undefined } | null = null;
  const client: FaciliooClient = new FaciliooClient({
    ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
    fetch: deps.fetch,
    now: deps.now,
    userAgent: `facilioo-cli/${VERSION}`,
    // The name that facilioo asks an integration to send; the CLI and the MCP server are one integration.
    clientName: 'pearnaly-facilioo-cli',
    clientVersion: VERSION,
    tokenStore,
    onReauthenticate: async (auth) => {
      // A session that is gone (logged out, or never there, or for another portal) stays gone.
      const before = await tokenStore.load();
      if (before === null || !settings.username) return false;
      if (stuck !== null && (stuck.token === undefined || before.refreshToken === stuck.token))
        return false;
      const remembered = rememberedPassword(keychain, profile, {
        origin,
        username: settings.username,
      });
      if (!remembered) return false;
      // Refused before, in this process: not again, even when it could not be deleted.
      if (guard.refused.has(refusalKey(profile, remembered.salt, remembered.password)))
        return false;
      // The portal asked to wait: not before.
      const holdUntil = guard.notBefore.get(profile);
      if (holdUntil !== undefined) {
        const remaining = Math.ceil((holdUntil - deps.now().getTime()) / 1000);
        if (remaining > 0) throw waitMessage(remaining);
        guard.notBefore.delete(profile);
      }
      let result;
      try {
        result = await auth.login({ email: settings.username, password: remembered.password });
      } catch (e) {
        if (isFaciliooError(e) && (e.code === 'RATE_LIMITED' || e.status === 429)) {
          const seconds = Math.min(Math.max(e.retryAfter ?? DEFAULT_WAIT_S, 1), MAX_WAIT_S);
          guard.notBefore.set(profile, deps.now().getTime() + seconds * 1000);
          throw waitMessage(seconds, e);
        }
        if (isFaciliooError(e) && isRefusal(e)) {
          guard.refused.add(refusalKey(profile, remembered.salt, remembered.password));
          throw refusedPassword(
            keychain,
            profile,
            remembered.salt,
            e.status ?? 0,
            e.code === 'AUTH_FAILED',
            e,
          );
        }
        throw e; // a lost connection, an outage, a keychain that cannot take the tokens: as it is
      }
      // The password must lead to the account of the session that was there: anything else is somebody else's
      // session. The answer of this very login says whose it is (a re-read of the keychain could come back empty,
      // or show a login of another process).
      if (result.account.id !== before.accountId) {
        const switched = await accountSwitched(client, tokenStore, profile);
        stuck = switched.stuck ?? null;
        throw switched.error;
      }
      return true;
    },
  });
  return client;
}

export interface CommandContext {
  g: GlobalOptions;
  dir: string;
  cfg: Config;
  profile: string;
  client: FaciliooClient;
  /** The host of the profile's portal, e.g. `api.facilioo.de`: what a write says it is going to. */
  portal: string;
}

export function commandContext(deps: CliDeps, cmd: Command): CommandContext {
  const g = globals(cmd);
  const dir = configDir(deps.env, deps.platform, deps.homedir);
  const cfg = loadConfig(dir);
  const profile = resolveProfile(cfg, g.profile, deps.env);
  const portal = new URL(portalOrigin(profileOf(cfg, profile)?.baseUrl)).host;
  return { g, dir, cfg, profile, client: openClient(deps, cfg, profile), portal };
}

/** Prints JSON under --json, otherwise the text. */
export function emit(deps: CliDeps, g: GlobalOptions, data: unknown, text: () => string): void {
  deps.stdout.write(g.json ? toJson(data) : text());
}

/** A record id: digits only, no sign, no exponent, no spaces, and exactly representable as a number. */
export function parseId(value: string): number {
  if (/^[1-9][0-9]*$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  throw new InvalidArgumentError('expected a positive whole number');
}

/**
 * YYYY-MM-DD -> the ISO timestamp (UTC) at which that day begins in the portal's time zone, Europe/Berlin (design 5.1):
 * 2026-12-01 is 2026-11-30T23:00:00Z, and 2026-07-01 is 2026-06-30T22:00:00Z. A day the calendar does not have (2026-02-30) is refused.
 */
export function parseDate(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`);
    // Depending on the engine, Date either rejects an impossible day or rolls it over (to 2026-03-02), so
    // the date only counts when it reads back as the text that was typed.
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value) {
      return new Date(portalMidnight(value)).toISOString().replace('.000Z', 'Z');
    }
  }
  throw new InvalidArgumentError('expected a date as YYYY-MM-DD');
}
