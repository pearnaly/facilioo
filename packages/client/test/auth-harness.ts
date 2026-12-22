import { expect } from 'vitest';
import { AuthManager, type ReauthenticateHook } from '../src/auth.js';
import { createApi, Transport } from '../src/http.js';
import { MemoryTokenStore, type StoredTokens, type TokenStore } from '../src/tokens.js';
import { AUTH_SESSION, FakeApi, json, TOKENS } from './helpers.js';

export const PASSWORD = 'hunter2-Passw0rd';

/** Every secret that appears in these tests. No error may carry any of them. */
const SECRETS = [
  PASSWORD,
  'access-1',
  'refresh-1',
  'access-2',
  'refresh-2',
  'access-3',
  'refresh-3',
  'access-newer',
  'refresh-newer',
  'access-other',
  'refresh-other',
  'a-new',
  'r-new',
  'a-login',
  'r-login',
];

const caught: unknown[] = [];

/** Remembers an error for the secrets check in {@link checkNoSecrets}. */
export function record(e: unknown): unknown {
  caught.push(e);
  return e;
}

/** Awaits a promise that must reject, and returns the rejection. */
export async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return record(e);
  }
  throw new Error('expected the promise to reject');
}

/** Call from `afterEach`: no recorded error mentions the password or a token, in its message or its JSON. */
export function checkNoSecrets(): void {
  const errors = caught.splice(0);
  for (const e of errors) {
    let asJson = '';
    try {
      asJson = JSON.stringify(e) ?? '';
    } catch {
      // not serialisable: nothing to leak through JSON
    }
    const text = `${e instanceof Error ? e.message : String(e)}\n${asJson}`;
    for (const secret of SECRETS)
      expect(text, `an error mentions ${secret.slice(0, 4)}...`).not.toContain(secret);
  }
}

/** A token store that counts its calls and can be told to fail. */
export class SpyStore implements TokenStore {
  loads = 0;
  saves = 0;
  loadError: unknown = undefined;
  saveError: unknown = undefined;
  clearError: unknown = undefined;
  private readonly inner: MemoryTokenStore;

  constructor(initial: StoredTokens | null = TOKENS) {
    this.inner = new MemoryTokenStore(initial);
  }

  async load(): Promise<StoredTokens | null> {
    this.loads += 1;
    if (this.loadError !== undefined) throw this.loadError;
    return this.inner.load();
  }

  async save(tokens: StoredTokens): Promise<void> {
    this.saves += 1;
    if (this.saveError !== undefined) throw this.saveError;
    return this.inner.save(tokens);
  }

  async clear(): Promise<void> {
    if (this.clearError !== undefined) throw this.clearError;
    return this.inner.clear();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A token store whose reads and writes take a few milliseconds, like a keychain. A read reports the state at
 * the end of its delay, a write lands at the end of its delay. The hooks let a test act at an exact moment.
 */
export class SlowStore implements TokenStore {
  loads = 0;
  saves = 0;
  /** Called as the n-th read starts. */
  onLoad?: (n: number) => void;
  /** Called as a write starts. */
  onSave?: () => void;
  /** Called right after a write landed. */
  afterSave?: (saved: StoredTokens) => void;
  /** Called as a clear starts. */
  onClear?: () => void;
  /** The store behind the delays, for a test to look at or change directly. */
  readonly raw: MemoryTokenStore;

  constructor(
    initial: StoredTokens | null,
    readonly ms: { load: number; save: number; clear: number },
  ) {
    this.raw = new MemoryTokenStore(initial);
  }

  async load(): Promise<StoredTokens | null> {
    this.loads += 1;
    this.onLoad?.(this.loads);
    await sleep(this.ms.load);
    return this.raw.load();
  }

  async save(tokens: StoredTokens): Promise<void> {
    this.saves += 1;
    this.onSave?.();
    await sleep(this.ms.save);
    await this.raw.save(tokens);
    this.afterSave?.(tokens);
  }

  async clear(): Promise<void> {
    this.onClear?.();
    await sleep(this.ms.clear);
    return this.raw.clear();
  }
}

export const NOW = new Date('2026-12-20T12:00:00Z');

export function setup(
  fake: Pick<FakeApi, 'fetch'>,
  initial: StoredTokens | null = TOKENS,
  hook?: ReauthenticateHook,
  opts: { baseUrl?: string; store?: TokenStore } = {},
) {
  const store = opts.store ?? new MemoryTokenStore(initial);
  const auth = new AuthManager(store, hook, () => NOW);
  const api = createApi({
    baseUrl: opts.baseUrl ?? 'https://api.test',
    fetch: fake.fetch,
    getAccessToken: () => auth.accessToken(),
  });
  auth.attach(api);
  const t = new Transport(api, auth);
  const me = () => t.call('GET', '/api/accounts/myself', () => api.GET('/api/accounts/myself'));
  const search = () =>
    t.call('POST', '/api/parties/search', () =>
      api.POST('/api/parties/search', { body: { searchTerm: 'Muster' } }),
    );
  return { store, auth, api, t, me, search };
}

/** The reply of a successful login or refresh. */
export const PAIR = (access: string, refresh: string) => ({
  accessToken: access,
  refreshToken: AUTH_SESSION(refresh),
});

/** A route that answers 200 for one bearer token and 401 for everything else. */
export const onlyToken =
  (token: string, ok: unknown = { id: 7 }) =>
  (req: Request) =>
    req.headers.get('authorization') === `Bearer ${token}` ? json(200, ok) : json(401);
