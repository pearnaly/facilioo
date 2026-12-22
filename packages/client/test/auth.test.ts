import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryTokenStore, type TokenStore } from '../src/tokens.js';
import {
  checkNoSecrets,
  failure,
  NOW,
  onlyToken,
  PAIR,
  PASSWORD,
  setup,
  SlowStore,
  SpyStore,
} from './auth-harness.js';
import { AUTH_SESSION, FakeApi, json, page, TOKENS } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
  checkNoSecrets();
});

const REFRESH = '/api/auth/refresh';
const LOGIN = '/api/auth/login';
const LOGOUT = '/api/auth/logout';
const ME = '/api/accounts/myself';

describe('login', () => {
  it('sends skipMultiFactorAuthentication and stores the tokens', async () => {
    const fake = new FakeApi().on('POST', LOGIN, {
      accessToken: 'a-new',
      refreshToken: AUTH_SESSION('r-new', '2027-01-20T00:00:00Z'),
      account: { id: 7, email: 'owner@example.com' },
      party: { id: 55, fullName: 'Owner' },
    });
    const { store, auth } = setup(fake, null);
    const res = await auth.login({ email: 'owner@example.com', password: PASSWORD });
    expect(fake.calls[0]?.body).toEqual({
      email: 'owner@example.com',
      password: PASSWORD,
      skipMultiFactorAuthentication: true,
    });
    expect(fake.calls[0]?.headers.get('authorization')).toBeNull();
    expect(fake.calls[0]?.headers.get('api-version')).toBe('2.0');
    expect(res.account.id).toBe(7);
    expect(res.party?.id).toBe(55);
    expect(await store.load()).toEqual({
      accessToken: 'a-new',
      refreshToken: 'r-new',
      refreshExpiresAt: '2027-01-20T00:00:00Z',
      accountId: 7,
    });
    expect(await auth.accessToken()).toBe('a-new');
  });

  it.each([400, 401, 403])('maps %i to AUTH_FAILED and stores nothing', async (status) => {
    const fake = new FakeApi().on(
      'POST',
      LOGIN,
      json(status, { title: 'Ungültiger Benutzername oder Passwort' }),
    );
    const { store, auth } = setup(fake, null);
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toMatchObject(
      {
        code: 'AUTH_FAILED',
        status,
      },
    );
    expect(await store.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('maps 429 to RATE_LIMITED with the delay the server names', async () => {
    const fake = new FakeApi().on('POST', LOGIN, json(429, undefined, { 'retry-after': '30' }));
    const { store, auth } = setup(fake, null);
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toMatchObject(
      {
        code: 'RATE_LIMITED',
        retryAfter: 30,
      },
    );
    expect(await store.load()).toBeNull();
  });

  it.each([500, 503])('maps %i to HTTP_ERROR', async (status) => {
    const fake = new FakeApi().on('POST', LOGIN, json(status, { title: 'down' }));
    const { store, auth } = setup(fake, null);
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toMatchObject(
      {
        code: 'HTTP_ERROR',
        status,
      },
    );
    expect(await store.load()).toBeNull();
  });

  it('maps a thrown fetch to NETWORK', async () => {
    const { auth, store } = setup(
      {
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      },
      null,
    );
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toMatchObject(
      {
        code: 'NETWORK',
      },
    );
    expect(await store.load()).toBeNull();
  });

  it('rejects an answer without the token pair as SCHEMA_MISMATCH and stores nothing', async () => {
    const fake = new FakeApi().on('POST', LOGIN, {
      accessToken: 'a-new',
      refreshToken: 'r-new', // should be an AuthSession object
      account: { id: 7 },
    });
    const { store, auth } = setup(fake, null);
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toMatchObject(
      {
        code: 'SCHEMA_MISMATCH',
      },
    );
    expect(await store.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('fails when the tokens cannot be stored, and does not claim to be logged in', async () => {
    const fake = new FakeApi().on('POST', LOGIN, { ...PAIR('a-new', 'r-new'), account: { id: 7 } });
    const store = new SpyStore(null);
    const locked = new Error('the keychain is locked');
    store.saveError = locked;
    const { auth } = setup(fake, null, undefined, { store });
    expect(await failure(auth.login({ email: 'x@example.com', password: PASSWORD }))).toBe(locked);
    expect(await auth.accessToken()).toBeNull();
  });
});

describe('requests', () => {
  it('send the bearer token and api-version', async () => {
    const fake = new FakeApi().on('GET', ME, { id: 7 });
    const { me } = setup(fake);
    await me();
    expect(fake.calls[0]?.headers.get('authorization')).toBe('Bearer access-1');
    expect(fake.calls[0]?.headers.get('api-version')).toBe('2.0');
  });

  it('refresh once on 401, store the rotated pair, and retry', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const { me, store } = setup(fake);
    expect(await me()).toEqual({ id: 7 });
    expect(fake.callsTo('POST', REFRESH)[0]?.body).toEqual({ refreshToken: 'refresh-1' });
    expect(fake.callsTo('POST', REFRESH)[0]?.headers.get('authorization')).toBeNull();
    expect((await store.load())?.refreshToken).toBe('refresh-2');
  });

  it('share one refresh between concurrent 401s', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, async () => {
        await new Promise((r) => setTimeout(r, 20));
        return json(200, PAIR('access-2', 'refresh-2'));
      });
    const { me } = setup(fake);
    await Promise.all([me(), me(), me()]);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
  });

  it('tries the refresh on a 401 even when the stored expiry has passed: the server decides', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const { me } = setup(fake, { ...TOKENS, refreshExpiresAt: '2026-01-01T00:00:00Z' });
    expect(await me()).toEqual({ id: 7 });
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
  });

  it('use the re-authenticate hook when the refresh token was refused', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('a-login'))
      .on('POST', REFRESH, json(400, { title: 'refresh token has expired' }))
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    const expired = { ...TOKENS, refreshExpiresAt: '2026-01-01T00:00:00Z' };
    let hookCalls = 0;
    const { me } = setup(fake, expired, async (auth) => {
      hookCalls += 1;
      await auth.login({ email: 'owner@example.com', password: PASSWORD });
      return true;
    });
    expect(await me()).toEqual({ id: 7 });
    expect(hookCalls).toBe(1);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
  });

  it('use the re-authenticate hook when there are no tokens at all', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('a-login'))
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    const { me } = setup(fake, null, async (auth) => {
      await auth.login({ email: 'owner@example.com', password: PASSWORD });
      return true;
    });
    expect(await me()).toEqual({ id: 7 });
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(0);
  });

  it('fail with AUTH_REQUIRED when refresh fails and there is no hook', async () => {
    const fake = new FakeApi().on('GET', ME, json(401)).on('POST', REFRESH, json(400));
    const { me } = setup(fake);
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('fail with AUTH_REQUIRED when the hook returns false', async () => {
    const fake = new FakeApi().on('GET', ME, json(401)).on('POST', REFRESH, json(400));
    let hookCalls = 0;
    const { me } = setup(fake, TOKENS, async () => {
      hookCalls += 1;
      return false;
    });
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(hookCalls).toBe(1);
  });

  it('pass on the very error a throwing hook raised', async () => {
    const fake = new FakeApi().on('GET', ME, json(401)).on('POST', REFRESH, json(400));
    const boom = new Error('the remembered password was refused');
    const { me } = setup(fake, TOKENS, async () => {
      throw boom;
    });
    expect(await failure(me())).toBe(boom);
  });

  it('accept a pair rotated by another process instead of logging in again', async () => {
    const fake = new FakeApi();
    const { me, store } = setup(fake);
    fake.on('GET', ME, onlyToken('access-other')).on('POST', REFRESH, async () => {
      // Another process redeemed refresh-1 a moment earlier and stored its new pair.
      await store.save({ ...TOKENS, accessToken: 'access-other', refreshToken: 'refresh-other' });
      return json(400, { title: 'refresh token already redeemed' });
    });
    expect(await me()).toEqual({ id: 7 });
  });

  it('skip the refresh when the store already holds a newer pair than the one that failed', async () => {
    const fake = new FakeApi();
    const { me, store } = setup(fake);
    fake.on('GET', ME, async (req) => {
      if (req.headers.get('authorization') === 'Bearer access-newer') return json(200, { id: 7 });
      // Another process renews the session while this request is on its way.
      await store.save({ ...TOKENS, accessToken: 'access-newer', refreshToken: 'refresh-newer' });
      return json(401);
    });
    expect(await me()).toEqual({ id: 7 });
    expect(fake.callsTo('GET', ME)).toHaveLength(2);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(0);
  });

  it.each([429, 500, 503])(
    'never reach the hook when the refresh is answered with %i',
    async (status) => {
      const fake = new FakeApi()
        .on('GET', ME, onlyToken('access-2'))
        .on('POST', REFRESH, (_req, _body, call) =>
          call === 1
            ? json(status, { title: 'busy' }, status === 429 ? { 'retry-after': '5' } : {})
            : json(200, PAIR('access-2', 'refresh-2')),
        );
      let hookCalls = 0;
      const { me } = setup(fake, TOKENS, async () => {
        hookCalls += 1;
        return false;
      });
      expect(await failure(me())).toMatchObject({
        code: status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
        status,
      });
      expect(hookCalls).toBe(0);
      // A passing failure does not condemn the token: the next request tries the refresh again.
      expect(await me()).toEqual({ id: 7 });
      expect(fake.callsTo('POST', REFRESH)).toHaveLength(2);
    },
  );

  it('repeat a request only once after a 401', async () => {
    const fake = new FakeApi()
      .on('GET', ME, json(401))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const { me } = setup(fake);
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    expect(fake.callsTo('GET', ME)).toHaveLength(2);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
  });

  it('send a repeated write with the very same body', async () => {
    const fake = new FakeApi()
      .on('POST', '/api/parties/search', (req) =>
        req.headers.get('authorization') === 'Bearer access-2' ? json(200, page([])) : json(401),
      )
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const { search } = setup(fake);
    await search();
    const posts = fake.callsTo('POST', '/api/parties/search');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toEqual({ searchTerm: 'Muster' });
    expect(posts[1]?.bytes).toEqual(posts[0]?.bytes);
  });

  it('make every waiter fail when the shared refresh fails, and ask the hook once', async () => {
    const fake = new FakeApi().on('GET', ME, json(401)).on('POST', REFRESH, async () => {
      await new Promise((r) => setTimeout(r, 20));
      return json(400);
    });
    let hookCalls = 0;
    const { me } = setup(fake, TOKENS, async () => {
      hookCalls += 1;
      return false;
    });
    const errors = await Promise.all([failure(me()), failure(me()), failure(me())]);
    for (const e of errors) expect(e).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
    expect(hookCalls).toBe(1);
  });

  it('fail at once on a refresh token the server refused, without a second refresh or hook call', async () => {
    const fake = new FakeApi().on('GET', ME, json(401)).on('POST', REFRESH, json(400));
    let hookCalls = 0;
    const { me } = setup(fake, TOKENS, async () => {
      hookCalls += 1;
      return false;
    });
    for (let i = 0; i < 3; i += 1)
      expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.callsTo('GET', ME)).toHaveLength(3);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
    expect(hookCalls).toBe(1);
  });

  it('give a new pair its refresh again after the earlier one was refused', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2')) // the access token from the login has run out already
      .on('POST', REFRESH, (_req, body) =>
        (body as { refreshToken: string }).refreshToken === 'r-login'
          ? json(200, PAIR('access-2', 'refresh-2'))
          : json(400),
      )
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    const { me, auth } = setup(fake);
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    await auth.login({ email: 'owner@example.com', password: PASSWORD });
    expect(await me()).toEqual({ id: 7 });
    expect(
      fake.callsTo('POST', REFRESH).map((c) => (c.body as { refreshToken: string }).refreshToken),
    ).toEqual(['refresh-1', 'r-login']);
  });

  it('ask a hook that threw again at the next recovery, without a second refresh', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('a-login'))
      .on('POST', REFRESH, json(400))
      .on('POST', LOGIN, (_req, _body, call) => {
        if (call === 1) throw new TypeError('fetch failed'); // a blip during the first re-login
        return json(200, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
      });
    let hookCalls = 0;
    const { me } = setup(fake, TOKENS, async (auth) => {
      hookCalls += 1;
      await auth.login({ email: 'owner@example.com', password: PASSWORD });
      return true;
    });
    expect(await failure(me())).toMatchObject({ code: 'NETWORK' });
    expect(await me()).toEqual({ id: 7 });
    expect(hookCalls).toBe(2);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1); // the refused token is not tried again
    expect(fake.callsTo('POST', LOGIN)).toHaveLength(2);
  });

  it('stop asking a hook that gave up, as the CLI hook does after a refused password', async () => {
    const fake = new FakeApi()
      .on('GET', ME, json(401))
      .on('POST', REFRESH, json(400))
      .on('POST', LOGIN, json(400));
    let remembered = true;
    let hookCalls = 0;
    const { me } = setup(fake, TOKENS, async (auth) => {
      hookCalls += 1;
      if (!remembered) return false;
      try {
        await auth.login({ email: 'owner@example.com', password: PASSWORD });
        return true;
      } catch (e) {
        remembered = false; // the password was refused: forget it, never try it twice
        throw e;
      }
    });
    expect(await failure(me())).toMatchObject({ code: 'AUTH_FAILED' });
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' }); // the hook says false this time
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' }); // and now it is not asked any more
    expect(hookCalls).toBe(2);
    expect(fake.callsTo('POST', LOGIN)).toHaveLength(1);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
  });

  it('work again after a login once the hook had nothing to offer', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2')) // the access token from the login has run out already
      .on('POST', REFRESH, (_req, body) =>
        (body as { refreshToken: string }).refreshToken === 'r-login'
          ? json(200, PAIR('access-2', 'refresh-2'))
          : json(400),
      )
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    let hookCalls = 0;
    const { me, auth } = setup(fake, TOKENS, async () => {
      hookCalls += 1;
      return false;
    });
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(hookCalls).toBe(1);
    await auth.login({ email: 'owner@example.com', password: PASSWORD });
    expect(await me()).toEqual({ id: 7 });
    expect(hookCalls).toBe(1);
  });

  it('read the store once, not once per request', async () => {
    const fake = new FakeApi().on('GET', ME, { id: 7 });
    const store = new SpyStore();
    const { me } = setup(fake, TOKENS, undefined, { store });
    await me();
    await me();
    await me();
    expect(store.loads).toBe(1);
  });

  it('keep going with a renewed pair that could not be stored', async () => {
    let expired = false;
    const fake = new FakeApi()
      .on('GET', ME, (req) => {
        const bearer = req.headers.get('authorization');
        if (bearer === 'Bearer access-3') return json(200, { id: 7 });
        if (bearer === 'Bearer access-2' && !expired) return json(200, { id: 7 });
        return json(401);
      })
      .on('POST', REFRESH, (_req, body) =>
        (body as { refreshToken: string }).refreshToken === 'refresh-1'
          ? json(200, PAIR('access-2', 'refresh-2'))
          : json(200, PAIR('access-3', 'refresh-3')),
      );
    const store = new SpyStore();
    store.saveError = new Error('the keychain is locked');
    const { me } = setup(fake, TOKENS, undefined, { store });
    expect(await me()).toEqual({ id: 7 });
    expect(await me()).toEqual({ id: 7 }); // served from memory, no second refresh
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
    // The next renewal starts from the pair in memory, not from the store's redeemed one.
    expired = true;
    expect(await me()).toEqual({ id: 7 });
    expect(
      fake.callsTo('POST', REFRESH).map((c) => (c.body as { refreshToken: string }).refreshToken),
    ).toEqual(['refresh-1', 'refresh-2']);
  });

  it('do not restore a session that was logged out while it was being renewed', async () => {
    let refreshStarted!: () => void;
    const started = new Promise<void>((r) => (refreshStarted = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, async () => {
        refreshStarted();
        await gate;
        return json(200, PAIR('access-2', 'refresh-2'));
      })
      .on('POST', LOGOUT, json(200));
    const { me, auth, store } = setup(fake);
    const pending = failure(me());
    await started;
    expect(await auth.logout()).toEqual({ serverConfirmed: true });
    release();
    expect(await pending).toMatchObject({
      code: 'AUTH_REQUIRED',
      message: expect.stringContaining('logged out while the session was being renewed') as string,
    });
    expect(await store.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
    expect(fake.callsTo('GET', ME)).toHaveLength(1); // no repeat with a revived session
  });

  it('keep the pair another login stored while the renewal was running', async () => {
    let refreshStarted!: () => void;
    const started = new Promise<void>((r) => (refreshStarted = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-other'))
      .on('POST', REFRESH, async () => {
        refreshStarted();
        await gate;
        return json(200, PAIR('access-2', 'refresh-2'));
      });
    const { me, store } = setup(fake);
    const pending = me();
    await started;
    await store.save({ ...TOKENS, accessToken: 'access-other', refreshToken: 'refresh-other' });
    release();
    expect(await pending).toEqual({ id: 7 });
    expect((await store.load())?.refreshToken).toBe('refresh-other');
    expect(fake.callsTo('GET', ME).map((c) => c.headers.get('authorization'))).toEqual([
      'Bearer access-1',
      'Bearer access-other',
    ]);
  });

  it('map a thrown fetch to NETWORK', async () => {
    const { me } = setup({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await failure(me())).toMatchObject({ code: 'NETWORK' });
  });
});

describe('a logout racing a renewal', () => {
  const routes = () =>
    new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'))
      .on('POST', LOGOUT, json(200));

  it('drops the new pair when the logout lands between its check and its save', async () => {
    const fake = routes();
    const store = new SlowStore(TOKENS, { load: 5, save: 5, clear: 5 });
    const { me, auth } = setup(fake, TOKENS, undefined, { store });
    let loggingOut: Promise<unknown> = Promise.resolve();
    // Reads: 1 the first token read, 2 the start of the recovery, 3 the renewal's check just before it saves.
    store.onLoad = (n) => {
      if (n === 3) loggingOut = auth.logout();
    };
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    await loggingOut;
    expect(store.saves).toBe(0);
    expect(await store.raw.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
    expect(fake.callsTo('GET', ME)).toHaveLength(1); // not repeated with a revived session
  });

  it('clears the store again when the logout lands while the new pair is being saved', async () => {
    const fake = routes();
    const store = new SlowStore(TOKENS, { load: 5, save: 30, clear: 5 });
    const { me, auth } = setup(fake, TOKENS, undefined, { store });
    let loggingOut: Promise<unknown> = Promise.resolve();
    // The logout is done long before the slow save lands, so the save would bring the session back.
    store.onSave = () => {
      loggingOut = auth.logout();
    };
    expect(await failure(me())).toMatchObject({
      code: 'AUTH_REQUIRED',
      message: expect.stringContaining('logged out while the session was being renewed') as string,
    });
    await loggingOut;
    expect(store.saves).toBe(1);
    expect(await store.raw.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('leaves alone a pair another login stored right after the save', async () => {
    const fake = routes();
    const store = new SlowStore(TOKENS, { load: 5, save: 30, clear: 5 });
    const { me, auth } = setup(fake, TOKENS, undefined, { store });
    let loggingOut: Promise<unknown> = Promise.resolve();
    store.onSave = () => {
      loggingOut = auth.logout();
    };
    store.afterSave = () => {
      void store.raw.save({
        ...TOKENS,
        accessToken: 'access-other',
        refreshToken: 'refresh-other',
      });
    };
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    await loggingOut;
    expect((await store.raw.load())?.refreshToken).toBe('refresh-other');
  });
});

describe('a logout whose store cannot be cleared', () => {
  const KEYCHAIN_DOWN = new Error('the keychain is locked');
  const routes = () =>
    new FakeApi()
      .on('GET', ME, onlyToken('access-1'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'))
      .on('POST', LOGOUT, json(200));

  function stuck() {
    const fake = routes();
    const store = new SpyStore();
    store.clearError = KEYCHAIN_DOWN;
    return { ...setup(fake, TOKENS, undefined, { store }), fake, store };
  }

  it("rejects with the store's own error, and the client is without a session all the same", async () => {
    const { fake, store, auth, me } = stuck();
    expect(await auth.accessToken()).toBe('access-1'); // the session is in use
    expect(await failure(auth.logout())).toBe(KEYCHAIN_DOWN);
    expect(await auth.accessToken()).toBeNull();
    expect(await auth.state()).toBe('none');
    expect(await auth.accountId()).toBeNull();
    // The next request goes out without a token, and nothing is renewed with the session that was ended.
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.callsTo('GET', ME).map((c) => c.headers.get('authorization'))).toEqual([null]);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(0);
    // The store is where it was: only the client's view is changed. (The server was not told either.)
    expect(await store.load()).toEqual(TOKENS);
    expect(fake.callsTo('POST', LOGOUT)).toHaveLength(0);
  });

  it('does the same for a session that was renewed but could not be stored', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const store = new SpyStore();
    store.saveError = new Error('the keychain is locked');
    store.clearError = KEYCHAIN_DOWN;
    const { auth, me } = setup(fake, TOKENS, undefined, { store });
    expect(await me()).toEqual({ id: 7 }); // renewed, but only in memory
    expect(await failure(auth.logout())).toBe(KEYCHAIN_DOWN);
    expect(await auth.accessToken()).toBeNull();
    expect(await auth.state()).toBe('none'); // not the store's pair of the redeemed token
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('is not revived by a renewal that was in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, async () => {
        await gate;
        return json(200, PAIR('access-2', 'refresh-2'));
      });
    const store = new SpyStore();
    store.clearError = KEYCHAIN_DOWN;
    const { auth, me } = setup(fake, TOKENS, undefined, { store });
    const request = failure(me());
    await vi.waitFor(() => expect(fake.callsTo('POST', REFRESH)).toHaveLength(1));
    expect(await failure(auth.logout())).toBe(KEYCHAIN_DOWN);
    release();
    expect(await request).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(store.saves).toBe(0); // the new pair was dropped, not stored
    expect(await auth.accessToken()).toBeNull();
    expect(await auth.state()).toBe('none');
    expect(fake.callsTo('GET', ME)).toHaveLength(1); // not repeated with the new pair
  });

  it('ends the session on the server with the old refresh token when it is tried again and the store works', async () => {
    const { fake, store, auth } = stuck();
    expect(await failure(auth.logout())).toBe(KEYCHAIN_DOWN);
    store.clearError = undefined;
    expect(await auth.logout()).toEqual({ serverConfirmed: true });
    expect(fake.callsTo('POST', LOGOUT)).toHaveLength(1);
    expect(fake.callsTo('POST', LOGOUT)[0]?.body).toEqual({
      refreshToken: 'refresh-1',
      logoutEverywhere: false,
    });
    expect(await store.load()).toBeNull();
    expect(await auth.state()).toBe('none');
    // What a logout could not clear is blocked only until a logout has: the same pair in the store is the store's again.
    await store.save(TOKENS);
    expect(await auth.state()).toBe('active');
  });

  it('lets a new login bring a session back', async () => {
    const { fake, store, auth, me } = stuck();
    fake.on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    fake.on('GET', ME, onlyToken('a-login'));
    expect(await failure(auth.logout())).toBe(KEYCHAIN_DOWN);
    await auth.login({ email: 'owner@example.com', password: PASSWORD });
    expect(await auth.state()).toBe('active');
    expect(await me()).toEqual({ id: 7 });
    expect((await store.load())?.refreshToken).toBe('r-login');
  });
});

describe('a logout whose store cannot be read', () => {
  const UNREADABLE = new Error('the keychain cannot be read');
  const routes = () => new FakeApi().on('POST', LOGOUT, json(200));

  it('still clears the store, tells the server what the client held, and then rethrows the read error', async () => {
    const fake = routes();
    const store = new SpyStore();
    const { auth } = setup(fake, TOKENS, undefined, { store });
    expect(await auth.accessToken()).toBe('access-1'); // the client holds a session
    store.loadError = UNREADABLE;
    expect(await failure(auth.logout())).toBe(UNREADABLE); // reported like a store that cannot be cleared
    store.loadError = undefined;
    expect(await store.load()).toBeNull(); // but cleared
    expect(fake.callsTo('POST', LOGOUT)).toHaveLength(1);
    expect(fake.callsTo('POST', LOGOUT)[0]?.body).toEqual({
      refreshToken: 'refresh-1',
      logoutEverywhere: false,
    });
    expect(await auth.accessToken()).toBeNull();
    expect(await auth.state()).toBe('none');
  });

  it('clears the store and tells the server nothing when the client holds no session', async () => {
    const fake = routes();
    const store = new SpyStore();
    store.loadError = UNREADABLE;
    const { auth } = setup(fake, TOKENS, undefined, { store });
    expect(await failure(auth.logout())).toBe(UNREADABLE);
    store.loadError = undefined;
    expect(await store.load()).toBeNull();
    expect(fake.calls).toHaveLength(0); // there is no token to send, and the store's was never seen
    expect(await auth.accessToken()).toBeNull();
  });

  it('rethrows the read error, the first one, when the clear fails too, and the session stays ended for this client', async () => {
    const fake = routes();
    const store = new SpyStore();
    const { auth } = setup(fake, TOKENS, undefined, { store });
    await auth.accessToken();
    store.loadError = UNREADABLE;
    store.clearError = new Error('the keychain cannot be cleared');
    expect(await failure(auth.logout())).toBe(UNREADABLE);
    expect(fake.calls).toHaveLength(0); // the store was not cleared: the server is not told, as in that case
    store.loadError = undefined;
    expect(await auth.state()).toBe('none'); // the session in the store is not taken back
    expect(await auth.accessToken()).toBeNull();
  });
});

describe('what a logout does to the client, in what order', () => {
  it('forgets the tokens in memory before it touches the store, and still sends the server the old refresh token', async () => {
    const fake = new FakeApi().on('POST', LOGOUT, json(200));
    const store = new SlowStore(TOKENS, { load: 5, save: 5, clear: 30 });
    const { auth } = setup(fake, TOKENS, undefined, { store });
    expect(await auth.accessToken()).toBe('access-1');
    let seenDuringClear: string | null | undefined;
    let stateDuringClear: string | undefined;
    store.onClear = () => {
      void auth.accessToken().then((token) => {
        seenDuringClear = token;
      });
      // A read of the store now still finds the session that is being ended: it is not taken for the client's.
      void auth.state().then((state) => {
        stateDuringClear = state;
      });
    };
    expect(await auth.logout()).toEqual({ serverConfirmed: true });
    expect(seenDuringClear).toBeNull(); // the store was still being cleared, and the client already had no token
    expect(stateDuringClear).toBe('none');
    expect(fake.calls[0]?.body).toEqual({ refreshToken: 'refresh-1', logoutEverywhere: false });
    expect(fake.calls[0]?.headers.get('authorization')).toBeNull();
  });

  it('also ends a login that lands while it is clearing the store', async () => {
    const fake = new FakeApi()
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } })
      .on('POST', LOGOUT, json(200));
    const store = new SlowStore(TOKENS, { load: 5, save: 5, clear: 40 });
    const { auth } = setup(fake, TOKENS, undefined, { store });
    let login: Promise<unknown> = Promise.resolve();
    store.onClear = () => {
      login = auth.login({ email: 'owner@example.com', password: PASSWORD });
    };
    await auth.logout();
    await login;
    // The clear took the login's tokens out of the store as well, and the client does not keep them.
    expect(await store.raw.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('is not undone by a read of the store that began during it and brings back the old session', async () => {
    const raw = new MemoryTokenStore(TOKENS);
    let hold = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The read reports the store as it was when the read began, and answers late.
    const store: TokenStore = {
      async load() {
        const late = hold; // decided when the read begins
        hold = false;
        const snapshot = await raw.load();
        if (late) await gate;
        return snapshot;
      },
      save: (tokens) => raw.save(tokens),
      clear: () => raw.clear(),
    };
    const { auth } = setup(new FakeApi().on('POST', LOGOUT, json(200)), TOKENS, undefined, {
      store,
    });
    await auth.accessToken();
    const loggingOut = auth.logout();
    hold = true;
    const state = auth.state(); // begins while the logout runs, and reads the session it is ending
    await loggingOut;
    release();
    expect(await state).toBe('none');
    expect(await auth.accessToken()).toBeNull();
    expect(await auth.accountId()).toBeNull();
  });
});

describe('a renewal that could not be stored', () => {
  it('is not overwritten by the old pair when the state is asked for while the save runs', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const store = new SlowStore(TOKENS, { load: 5, save: 30, clear: 5 });
    const { me, auth } = setup(fake, TOKENS, undefined, { store });
    let state: Promise<unknown> = Promise.resolve();
    store.onSave = () => {
      state = auth.state(); // reads the store, which still holds the redeemed pair
    };
    expect(await me()).toEqual({ id: 7 });
    expect(await state).toBe('active');
    expect(fake.callsTo('GET', ME).map((c) => c.headers.get('authorization'))).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
  });

  it('notices a logout in another process: an empty store means logged out', async () => {
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
    const store = new SpyStore();
    store.saveError = new Error('the keychain is locked');
    const { me, auth } = setup(fake, TOKENS, undefined, { store });
    expect(await me()).toEqual({ id: 7 }); // renewed, but only in memory
    expect(await auth.state()).toBe('active');
    await store.clear(); // another process logs out
    expect(await auth.state()).toBe('none');
    expect(await auth.accessToken()).toBeNull();
    expect(await failure(me())).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1); // no renewal with the dead session's pair
  });
});

describe('timeouts', () => {
  it('put a 30 second timeout on login, refresh and logout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fake = new FakeApi()
      .on('GET', ME, onlyToken('access-2'))
      .on('POST', REFRESH, PAIR('access-2', 'refresh-2'))
      .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } })
      .on('POST', LOGOUT, json(200));
    const first = setup(fake, null);
    await first.auth.login({ email: 'owner@example.com', password: PASSWORD });
    await first.auth.logout();
    await setup(fake).me(); // a session whose access token is refused, so the refresh runs
    expect(fake.callsTo('POST', LOGIN)).toHaveLength(1);
    expect(fake.callsTo('POST', LOGOUT)).toHaveLength(1);
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(1);
    expect(timeout.mock.calls.filter(([ms]) => ms === 30_000)).toHaveLength(3);
  });

  it('give up on a stalled refresh instead of blocking every request', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
      AbortSignal.abort(new DOMException('timed out', 'TimeoutError')),
    );
    const fake = new FakeApi().on('GET', ME, json(401)).on(
      'POST',
      REFRESH,
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          if (req.signal.aborted) reject(req.signal.reason);
          req.signal.addEventListener('abort', () => reject(req.signal.reason));
        }),
    );
    const { me } = setup(fake);
    expect(await failure(me())).toMatchObject({ code: 'NETWORK' });
  });
});

describe('logout and state', () => {
  it('clears tokens locally and tells the server', async () => {
    const fake = new FakeApi().on('POST', LOGOUT, json(200));
    const { auth, store } = setup(fake);
    expect(await auth.logout(true)).toEqual({ serverConfirmed: true });
    expect(fake.calls[0]?.body).toEqual({ refreshToken: 'refresh-1', logoutEverywhere: true });
    expect(fake.calls[0]?.headers.get('authorization')).toBeNull();
    expect(await store.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('forgets the tokens even when the server refuses', async () => {
    const fake = new FakeApi().on('POST', LOGOUT, json(500));
    const { auth, store } = setup(fake);
    expect(await auth.logout()).toEqual({ serverConfirmed: false });
    expect(await store.load()).toBeNull();
    expect(await auth.accessToken()).toBeNull();
  });

  it('forgets the tokens even when the server cannot be reached', async () => {
    const { auth, store } = setup({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await auth.logout()).toEqual({ serverConfirmed: false });
    expect(await store.load()).toBeNull();
  });

  it('sends nothing when there is nobody to log out', async () => {
    const fake = new FakeApi().on('POST', LOGOUT, json(200));
    const { auth } = setup(fake, null);
    expect(await auth.logout()).toEqual({ serverConfirmed: false });
    expect(fake.calls).toHaveLength(0);
  });

  it('reports none, active and expired', async () => {
    expect(await setup(new FakeApi(), null).auth.state()).toBe('none');
    expect(await setup(new FakeApi()).auth.state()).toBe('active');
    expect(
      await setup(new FakeApi(), {
        ...TOKENS,
        refreshExpiresAt: '2026-01-01T00:00:00Z',
      }).auth.state(),
    ).toBe('expired');
  });

  it('counts the instant of expiry as expired, and the instant before as active', async () => {
    const at = (iso: string) =>
      setup(new FakeApi(), { ...TOKENS, refreshExpiresAt: iso }).auth.state();
    expect(await at(NOW.toISOString())).toBe('expired');
    expect(await at(new Date(NOW.getTime() + 1000).toISOString())).toBe('active');
  });

  it('does not vouch for an expiry it cannot read', async () => {
    expect(
      await setup(new FakeApi(), { ...TOKENS, refreshExpiresAt: 'next tuesday-ish' }).auth.state(),
    ).toBe('expired');
  });

  it('reads the store again when asked for the state', async () => {
    const store = new MemoryTokenStore(TOKENS);
    const { auth } = setup(new FakeApi(), null, undefined, { store });
    expect(await auth.state()).toBe('active');
    await store.clear();
    expect(await auth.state()).toBe('none');
  });
});
