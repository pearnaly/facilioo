import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FaciliooClient } from '../src/client.js';
import { MemoryTokenStore } from '../src/tokens.js';
import { PAIR } from './auth-harness.js';
import { VERSION } from '../src/version.js';
import { AUTH_SESSION, FakeApi, json, makeClient, TOKENS } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const PARTY = '/api/parties/myself';

describe('the constructor', () => {
  it('fails with INVALID_INPUT when there is no fetch to use', () => {
    vi.stubGlobal('fetch', undefined);
    expect(() => new FaciliooClient({ baseUrl: 'https://api.test' })).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('uses the global fetch when none is given', async () => {
    const fake = new FakeApi().on('GET', PARTY, { id: 55 });
    vi.stubGlobal('fetch', fake.fetch);
    const fc = new FaciliooClient({
      baseUrl: 'https://api.test',
      tokenStore: new MemoryTokenStore(TOKENS),
    });
    expect((await fc.parties.myself()).id).toBe(55);
  });

  it('sends the user agent it was given', async () => {
    const fake = new FakeApi().on('GET', PARTY, { id: 55 });
    await makeClient(fake, { userAgent: 'facilioo-test/1.0' }).parties.myself();
    expect(fake.calls[0]?.headers.get('user-agent')).toBe('facilioo-test/1.0');
  });

  describe('client identification (facilioo asks for x-client-name and x-client-version on every API request)', () => {
    const portal = () =>
      new FakeApi()
        .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
        .on('GET', '/api/files/9/download', { downloadUrl: 'https://storage.test/b/9?sig=1' })
        .on('GET', '/b/9', () => new Response('PDF'))
        .on('GET', PARTY, { id: 55 });

    it('sends the library name and its version on API requests when nothing is set, and neither on a request to storage', async () => {
      const fake = portal();
      await makeClient(fake).documents.download(9);
      const api = fake.calls.filter((c) => c.url.host === 'api.test');
      expect(api).toHaveLength(2);
      for (const call of api) {
        expect(call.headers.get('x-client-name'), call.url.pathname).toBe('pearnaly-facilioo');
        expect(call.headers.get('x-client-version'), call.url.pathname).toBe(VERSION);
      }
      const storage = fake.calls.find((c) => c.url.host === 'storage.test');
      expect(storage).toBeDefined();
      expect(storage?.headers.get('x-client-name')).toBeNull();
      expect(storage?.headers.get('x-client-version')).toBeNull();
      expect(storage?.headers.get('authorization')).toBeNull();
    });

    it('sends the name and version it was given instead', async () => {
      const fake = portal();
      await makeClient(fake, {
        clientName: 'acme-erp-sync',
        clientVersion: '1.4.2',
      }).parties.myself();
      expect(fake.calls[0]?.headers.get('x-client-name')).toBe('acme-erp-sync');
      expect(fake.calls[0]?.headers.get('x-client-version')).toBe('1.4.2');
    });

    it('sends them on the calls of a login and of a refresh too, and not only on reads', async () => {
      const login = new FakeApi().on('POST', '/api/auth/login', {
        accessToken: 'a-new',
        refreshToken: AUTH_SESSION('r-new', '2027-01-20T00:00:00Z'),
        account: { id: 7, email: 'owner@example.com' },
        party: { id: 55, fullName: 'Owner' },
      });
      await makeClient(login, { tokenStore: new MemoryTokenStore() }).auth.login({
        email: 'owner@example.com',
        password: 'pw-not-real',
      });
      const refresh = new FakeApi()
        .on('GET', PARTY, (req) =>
          req.headers.get('authorization') === 'Bearer renewed' ? json(200, { id: 55 }) : json(401),
        )
        .on('POST', '/api/auth/refresh', {
          accessToken: 'renewed',
          refreshToken: AUTH_SESSION('r-renewed'),
        });
      await makeClient(refresh).parties.myself();
      const calls = [...login.calls, ...refresh.calls];
      expect(calls.map((c) => c.url.pathname)).toEqual([
        '/api/auth/login',
        PARTY,
        '/api/auth/refresh',
        PARTY,
      ]);
      for (const call of calls) {
        expect(call.headers.get('x-client-name'), call.url.pathname).toBe('pearnaly-facilioo');
        expect(call.headers.get('x-client-version'), call.url.pathname).toBe(VERSION);
      }
    });

    it('sends them with a user agent as well: the user agent is its own header', async () => {
      const fake = portal();
      await makeClient(fake, { userAgent: 'facilioo-test/1.0' }).parties.myself();
      expect(fake.calls[0]?.headers.get('user-agent')).toBe('facilioo-test/1.0');
      expect(fake.calls[0]?.headers.get('x-client-name')).toBe('pearnaly-facilioo');
    });

    it.each(['pearnaly-facilioo-cli', 'a', 'x9', '0-1', 'acme-erp-sync'])(
      'accepts the name %s (lowercase letters, digits and hyphens)',
      (clientName) => {
        expect(() =>
          makeClient(new FakeApi(), { clientName, clientVersion: '1.0.0' }),
        ).not.toThrow();
      },
    );

    it.each([
      ['an empty name', ''],
      ['a capital', 'Acme'],
      ['a space', 'acme erp'],
      ['an underscore', 'acme_erp'],
      ['a dot', 'acme.erp'],
      ['a slash', 'acme/erp'],
      ['a line break', 'acme\r\nx-evil: 1'],
      ['a non-ASCII letter', 'acmé'],
      ['a colon', 'acme:1'],
    ])('refuses a name with %s, with INVALID_INPUT, before any request', (_what, clientName) => {
      expect(() => makeClient(new FakeApi(), { clientName, clientVersion: '1.0.0' })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    });

    it.each([
      ['an empty version', ''],
      ['a space', '1.0 0'],
      ['a line break', '1.0.0\r\nx-evil: 1'],
      ['a slash', '1/0'],
      ['a non-ASCII character', '1.0.é'],
    ])('refuses a version with %s, with INVALID_INPUT', (_what, clientVersion) => {
      expect(() => makeClient(new FakeApi(), { clientName: 'acme', clientVersion })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    });

    it.each(['1.4.2', '0.1.0-beta.1', '2.0.0+build.7', '2026-12-22'])(
      'accepts the version %s (the characters of a semantic version, and a date)',
      (clientVersion) => {
        expect(() =>
          makeClient(new FakeApi(), { clientName: 'acme', clientVersion }),
        ).not.toThrow();
      },
    );

    it('takes a name and a version together or not at all: a name alone would be sent with the version of this library', () => {
      expect(() => makeClient(new FakeApi(), { clientName: 'acme' })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
      expect(() => makeClient(new FakeApi(), { clientVersion: '1.0.0' })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    });

    it('does not repeat a refused value in its message', () => {
      try {
        makeClient(new FakeApi(), { clientName: 'Secret Name', clientVersion: '1.0.0' });
        expect.unreachable();
      } catch (e) {
        expect((e as Error).message).not.toContain('Secret');
      }
    });
  });

  it('passes onReauthenticate on: a 401 with a refused refresh calls it', async () => {
    const fake = new FakeApi()
      .on('GET', PARTY, json(401))
      .on('POST', '/api/auth/refresh', json(400));
    let asked = 0;
    const fc = makeClient(fake, {
      onReauthenticate: async () => {
        asked += 1;
        return false;
      },
    });
    await expect(fc.parties.myself()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(asked).toBe(1);
  });
});

describe('the injected fetch', () => {
  /** Like a browser's fetch: refuses to run with anything but the global object (or nothing) as `this`. */
  function pickyFetch(fake: FakeApi): typeof fetch {
    return function (this: unknown, input: Request | string | URL, init?: RequestInit) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return fake.fetch(input, init);
    } as typeof fetch;
  }

  it('is never called as a method of the context: the download through storage works', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
      .on('GET', '/api/files/9/download', {
        downloadUrl: 'https://storage.test/bucket/9.pdf?sig=1',
      })
      .on('GET', '/bucket/9.pdf', () => new Response(new Uint8Array([1, 2])));
    const file = await makeClient(fake, { fetch: pickyFetch(fake) }).documents.download(9);
    expect([...file.bytes]).toEqual([1, 2]);
  });

  it('is not called as a method for the API calls either', async () => {
    const fake = new FakeApi().on('GET', PARTY, { id: 55 });
    expect((await makeClient(fake, { fetch: pickyFetch(fake) }).parties.myself()).id).toBe(55);
  });
});

describe('what the client shows when it is logged', () => {
  const secrets = ['access-1', 'refresh-1', 'a-login', 'r-login'];
  const noSecrets = (text: string) => {
    for (const secret of secrets) expect(text, secret).not.toContain(secret);
  };

  it('holds no token in a field that util.inspect or JSON.stringify can reach', async () => {
    const fake = new FakeApi()
      .on('GET', PARTY, json(401))
      .on('POST', '/api/auth/refresh', json(400)) // the stored refresh token is refused and remembered as such
      .on('POST', '/api/auth/login', { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
    const fc = makeClient(fake);
    await expect(fc.parties.myself()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    noSecrets(inspect(fc, { depth: 5 }));
    noSecrets(inspect(fc, { depth: 5, showHidden: true }));
    noSecrets(JSON.stringify(fc.auth));

    await fc.auth.login({ email: 'owner@example.com', password: 'a-password' });
    noSecrets(inspect(fc, { depth: 5, showHidden: true }));
    noSecrets(JSON.stringify(fc.auth));
    expect(await fc.auth.state()).toBe('active'); // and it works: the state is kept, just not visible
  });
});
