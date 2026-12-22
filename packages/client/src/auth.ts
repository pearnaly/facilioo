import { errorFromStatus, FaciliooError } from './errors.js';
import { networkError, type Api } from './http.js';
import type { StoredTokens, TokenStore } from './tokens.js';
import type { AccountRead, PartyRead } from './types.js';
import { check, LoginResponseZ, TokenPairZ } from './validate.js';

export interface Credentials {
  email: string;
  password: string;
}

export interface LoginResult {
  account: AccountRead;
  party: PartyRead | null;
}

/** 'active' means the refresh token has not expired; the access token is checked by the server. */
export type AuthState = 'none' | 'active' | 'expired';

/**
 * Called when the session cannot be refreshed. It may log in again (e.g. with a remembered
 * password) and returns true when it did. Errors it throws reach the caller unchanged.
 *
 * The hook must not make requests through the same client (other than `auth.login`, which it is given):
 * a 401 on such a request would wait for the very recovery the hook is part of, and never finish.
 * `auth.logout()` of the same client is the exception: it is safe to call from the hook, because it posts
 * directly through the raw API and not through the retrying transport, so it never starts a recovery or
 * waits for one.
 *
 * The client keeps a list of the sessions that a failed `logout()` could not remove from the store, and does
 * not take them back when it reads the store itself. That list does not cover a hook that reads the store on its
 * own (its own TokenStore, a keychain): such a hook sees the stuck session and must make its own check.
 *
 * A hook that throws is asked again at the next recovery, so it must not retry a refused password: the
 * next call should return false. Once it returned false, it is not asked again for the same dead session.
 */
export type ReauthenticateHook = (auth: {
  login(credentials: Credentials): Promise<LoginResult>;
}) => Promise<boolean>;

interface AuthSessionLike {
  token: string;
  expiresAt: string;
  accountId: number;
}

/** The login, refresh and logout calls give up after this long, so a stalled one cannot block every request. */
const AUTH_TIMEOUT_MS = 30_000;

function toStored(accessToken: string, session: AuthSessionLike): StoredTokens {
  return {
    accessToken,
    refreshToken: session.token,
    refreshExpiresAt: session.expiresAt,
    accountId: session.accountId,
  };
}

function sessionExpired(): FaciliooError {
  return new FaciliooError('AUTH_REQUIRED', 'the session has expired; log in again');
}

function loggedOutMeanwhile(cause?: unknown): FaciliooError {
  return new FaciliooError(
    'AUTH_REQUIRED',
    'logged out while the session was being renewed',
    cause === undefined ? {} : { cause },
  );
}

export class AuthManager {
  // The state is held in real private fields (#), not TypeScript `private` ones: those show up in
  // console.log, util.inspect and JSON.stringify, and this state holds tokens.
  #api: Api | undefined;
  #recovering: Promise<void> | null = null;
  /** The tokens in use; `undefined` until they were read from the store. Saves a store read per request. */
  #memory: StoredTokens | null | undefined;
  /** True when `memory` holds a renewed pair that could not be stored: the store's pair is already redeemed. */
  #unsaved = false;
  /** The refresh token the server last refused. While the store still holds it, the refresh is not tried again. */
  #refused: string | null = null;
  /** A refused refresh token for which the hook had nothing to offer (or there is no hook): nothing is tried. */
  #declined: string | null = null;
  /** Counts logins and logouts. A renewal that sees it change knows the session was replaced or ended meanwhile. */
  #generation = 0;
  /** The logouts that are running, and how many have finished: a read of the store that overlaps one is not believed. */
  #loggingOut = 0;
  #logoutsDone = 0;
  /**
   * The refresh tokens of a session that a logout could not remove from the store (the pair it held, and the
   * one the store kept). The session is over for this client, so a read of the store does not take it back,
   * however long the store keeps it.
   */
  readonly #ended = new Set<string>();

  /**
   * @param store where the tokens live between runs.
   * @param onReauthenticate called when the session cannot be refreshed; may log in again and returns true
   *   when it did. It must not make requests through the same client (a 401 there would wait on its own
   *   recovery); `auth.login` is the one call it is given, and `logout()` of the client is safe too. See
   *   {@link ReauthenticateHook}.
   * @param now the clock, for `state()`.
   */
  constructor(
    private readonly store: TokenStore,
    private readonly onReauthenticate?: ReauthenticateHook,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Connects the manager to the API client (the client needs the manager first, for its token).
   * @internal Called by `FaciliooClient`'s constructor.
   */
  attach(api: Api): void {
    this.#api = api;
  }

  get #client(): Api {
    if (!this.#api) throw new Error('AuthManager used before attach()');
    return this.#api;
  }

  /** The store's current tokens, taken into memory. Renewals by other processes show up here. */
  private async reload(): Promise<StoredTokens | null> {
    const before = this.#memory;
    const wasUnsaved = this.#unsaved;
    const logoutsDone = this.#logoutsDone;
    const read = await this.store.load();
    // A session that a logout could not remove from the store is over: it is not taken back.
    const stored = read !== null && this.#ended.has(read.refreshToken) ? null : read;
    // Something here changed the tokens while the store was being read: ours are newer than what it returned. A
    // logout is such a change even though it leaves nothing: what was read may be the session that it ended.
    if (this.#memory !== before || this.#loggingOut > 0 || this.#logoutsDone !== logoutsDone) {
      return this.#memory ?? null;
    }
    if (wasUnsaved || this.#unsaved) {
      // Our pair is newer than the store's, which still holds the spent one. Only an empty store tells us
      // something: another process logged out.
      if (stored === null) {
        this.#memory = null;
        this.#unsaved = false;
      }
      return this.#memory ?? null;
    }
    this.#memory = stored;
    return stored;
  }

  /**
   * The account of the stored session, from the stored tokens; null when there is none. A read of the store,
   * never a request. A write plan records it when it is prepared and executes only for the same account.
   */
  async accountId(): Promise<number | null> {
    const id = (await this.reload())?.accountId;
    return typeof id === 'number' ? id : null;
  }

  /**
   * The access token in use, or null. Read from the store on first use, then kept in memory.
   * @internal Called by the transport and the client's own request headers.
   */
  async accessToken(): Promise<string | null> {
    if (this.#memory === undefined) {
      const loaded = await this.store.load();
      if (this.#memory === undefined) this.#memory = loaded; // unless a login got there first
    }
    return this.#memory?.accessToken ?? null;
  }

  async login(credentials: Credentials): Promise<LoginResult> {
    this.#generation += 1;
    const path = '/api/auth/login';
    let res;
    try {
      res = await this.#client.POST(path, {
        body: {
          email: credentials.email,
          password: credentials.password,
          skipMultiFactorAuthentication: true,
        },
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch (e) {
      throw networkError('POST', path, e);
    }
    const status = res.response.status;
    if (status === 400 || status === 401 || status === 403) {
      throw new FaciliooError('AUTH_FAILED', 'login refused: wrong e-mail address or password', {
        status,
        method: 'POST',
        path,
      });
    }
    if (!res.response.ok)
      throw errorFromStatus(status, 'POST', path, res.error, res.response.headers);
    const data = check(LoginResponseZ, res.data, 'login response');
    const tokens = toStored(data.accessToken, data.refreshToken);
    // A login that could not be stored must fail: the person has to learn that they are not logged in.
    await this.store.save(tokens);
    this.#memory = tokens;
    this.#unsaved = false;
    return {
      account: data.account as unknown as AccountRead,
      party: (data.party ?? null) as unknown as PartyRead | null,
    };
  }

  /**
   * Forgets the tokens locally, then asks the server to end the session.
   *
   * The order matters: this client lets go of its tokens first, before the store is read or cleared, so
   * whatever happens afterwards (a store that cannot be read or cleared, a renewal or a read that was in
   * flight), once this call has returned or thrown the client holds no session and sends no token.
   *
   * A store that fails is reported, not hidden, and the first error is the one that is rethrown:
   * - If it cannot be cleared, the error is rethrown and the server is not told. The session may still be in
   *   the store, but this client does not take it back. Calling `logout` again, once the store works, ends it.
   * - If it cannot be read, it is cleared all the same (a logout should not leave the session behind because
   *   a read failed). The server is then told the refresh token this client held, if it held one, and
   *   otherwise nothing: the store's own token was never seen. The read error is rethrown after that, as for a
   *   clear that fails, because the logout did not do all that was asked: the stored session may not have been
   *   the one that was held, and the server was not told about it.
   * - If both fail, the read error is rethrown, and the server is not told (the store was not cleared).
   *
   * Otherwise the server is sent the refresh token that was in use when the call began.
   */
  async logout(everywhere = false): Promise<{ serverConfirmed: boolean }> {
    this.#generation += 1;
    this.#loggingOut += 1;
    const wasUnsaved = this.#unsaved;
    const held = this.#memory ?? null;
    this.#memory = null;
    this.#unsaved = false;
    let tokens: StoredTokens | null = wasUnsaved ? held : null;
    let unreadable: { error: unknown } | undefined;
    try {
      // An unsaved pair in memory is the newer one: the store's pair is already redeemed.
      if (!wasUnsaved) {
        try {
          tokens = await this.store.load();
        } catch (e) {
          unreadable = { error: e };
          tokens = held; // the store is cleared all the same, and the server gets what we hold
        }
      }
      await this.store.clear();
      this.#ended.clear();
    } catch (e) {
      // The store may still hold the session: remember which, so that this client does not take it back.
      for (const known of [held, tokens]) if (known) this.#ended.add(known.refreshToken);
      if (wasUnsaved) {
        try {
          const stored = await this.store.load();
          if (stored) this.#ended.add(stored.refreshToken);
        } catch {
          // the store cannot be read either: nothing more to learn from it
        }
      }
      throw unreadable ? unreadable.error : e;
    } finally {
      // Whatever read the store meanwhile: nothing is held now.
      this.#memory = null;
      this.#unsaved = false;
      this.#loggingOut -= 1;
      this.#logoutsDone += 1;
    }
    const serverConfirmed = tokens ? await this.endOnServer(tokens, everywhere) : false;
    if (unreadable) throw unreadable.error;
    return { serverConfirmed };
  }

  /** Asks the server to end the session of this refresh token; whether it said yes. Never throws. */
  private async endOnServer(tokens: StoredTokens, everywhere: boolean): Promise<boolean> {
    try {
      const res = await this.#client.POST('/api/auth/logout', {
        body: { refreshToken: tokens.refreshToken, logoutEverywhere: everywhere },
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
      return res.response.ok;
    } catch {
      return false;
    }
  }

  /**
   * From the stored refresh-token expiry only; the server has the last word (a 401 triggers the refresh,
   * whatever this says). An expiry that cannot be read does not count as active.
   */
  async state(): Promise<AuthState> {
    const tokens = await this.reload();
    if (!tokens) return 'none';
    const expires = Date.parse(tokens.refreshExpiresAt);
    return Number.isFinite(expires) && expires > this.now().getTime() ? 'active' : 'expired';
  }

  /**
   * Makes a fresh access token available after a 401, or throws AUTH_REQUIRED / AUTH_FAILED.
   * @internal Called by the transport.
   */
  recover(failedToken: string | null): Promise<void> {
    if (!this.#recovering) {
      this.#recovering = this.doRecover(failedToken).finally(() => {
        this.#recovering = null;
      });
    }
    return this.#recovering;
  }

  private async doRecover(failedToken: string | null): Promise<void> {
    // Read the store again: another process sharing it may have renewed or replaced the session.
    const tokens = await this.reload();
    // Someone else (another call, or another process) already renewed it.
    if (tokens && failedToken !== null && tokens.accessToken !== failedToken) return;
    // The server refused this refresh token, and the hook had nothing to offer for it: nothing is left to try.
    if (tokens && tokens.refreshToken === this.#declined) throw sessionExpired();
    // Always try: the server decides whether the refresh token is still good, not the local expiry. Except for
    // a token it refused already.
    if (
      tokens &&
      tokens.refreshToken !== this.#refused &&
      (await this.tryRefresh(tokens.refreshToken))
    )
      return;
    // A hook that throws is asked again next time (a network blip while logging in again must not switch
    // re-login off for good); only an answer of false is remembered.
    if (this.onReauthenticate && (await this.onReauthenticate({ login: (c) => this.login(c) })))
      return;
    if (tokens) this.#declined = tokens.refreshToken;
    throw sessionExpired();
  }

  /** true when a usable pair is now stored; false when the refresh token was refused. */
  private async tryRefresh(refreshToken: string): Promise<boolean> {
    const started = this.#generation;
    const path = '/api/auth/refresh';
    let res;
    try {
      res = await this.#client.POST(path, {
        body: { refreshToken },
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch (e) {
      throw networkError('POST', path, e);
    }
    if (res.response.ok) {
      const data = check(TokenPairZ, res.data, 'refresh response');
      await this.adopt(refreshToken, toStored(data.accessToken, data.refreshToken), started);
      return true;
    }
    if (res.response.status === 429 || res.response.status >= 500) {
      throw errorFromStatus(res.response.status, 'POST', path, res.error, res.response.headers);
    }
    // Refresh tokens rotate: another process may have redeemed ours and stored a new pair.
    const current = await this.reload();
    if (current !== null && current.refreshToken !== refreshToken) return true;
    this.#refused = refreshToken;
    return false;
  }

  /**
   * Takes the pair a successful refresh returned, unless the session changed while the refresh was running.
   * Throws AUTH_REQUIRED when the person logged out meanwhile: a renewal must not bring the session back.
   * `started` is the generation when the renewal began.
   */
  private async adopt(redeemed: string, fresh: StoredTokens, started: number): Promise<void> {
    let readable = true;
    let current: StoredTokens | null = null;
    try {
      current = await this.reload();
    } catch {
      readable = false; // the redeemed token is spent, so keep the new pair rather than fail here
    }
    if (readable && current === null) throw loggedOutMeanwhile(); // reload() has emptied the memory copy
    // Another login or renewal won while ours was running: its pair stays (reload() took it into memory).
    if (current !== null && current.refreshToken !== redeemed) return;
    // A login or logout began after the check above (reading the store takes time): drop the new pair.
    if (this.#generation !== started) throw loggedOutMeanwhile();

    // Until the store has the pair, memory is the only up-to-date copy: say so before the write starts, so a
    // read of the store's older pair meanwhile cannot replace it.
    this.#memory = fresh;
    this.#unsaved = true;
    let saved = true;
    try {
      await this.store.save(fresh);
    } catch {
      // The old refresh token is spent already. Carry on with the new pair in memory for the rest of this process.
      saved = false;
    }
    if (this.#generation !== started) {
      // A login or logout began while the pair was being written. The write may have landed after the logout
      // emptied the store: take it out again, but only if it is still our pair and not a newer login's.
      let cause: unknown;
      if (saved) {
        try {
          const stored = await this.store.load();
          if (stored !== null && stored.refreshToken === fresh.refreshToken)
            await this.store.clear();
        } catch (e) {
          cause = e; // a session the person ended may be left behind: let the error say so
        }
      }
      if (this.#memory === fresh) {
        this.#memory = null;
        this.#unsaved = false;
      }
      throw loggedOutMeanwhile(cause);
    }
    if (saved && this.#memory === fresh) this.#unsaved = false;
  }
}
