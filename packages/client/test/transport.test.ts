import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFaciliooError } from '../src/errors.js';
import { checkStorageUrl, createApi, requestNotSent, Transport } from '../src/http.js';
import * as publicApi from '../src/index.js';
import {
  checkNoSecrets,
  failure,
  onlyToken,
  PAIR,
  PASSWORD,
  record,
  setup,
  SpyStore,
} from './auth-harness.js';
import { FakeApi, json, page, TOKENS } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
  checkNoSecrets();
});

const REFRESH = '/api/auth/refresh';
const LOGIN = '/api/auth/login';
const LOGOUT = '/api/auth/logout';
const ME = '/api/accounts/myself';
const SEARCH = '/api/parties/search';

describe('requestNotSent', () => {
  it('is false for anything that is not a marked error', () => {
    for (const v of [undefined, null, 'boom', 42, {}, new Error('x')])
      expect(requestNotSent(v)).toBe(false);
  });

  it('is not part of the package exports', () => {
    expect(Object.keys(publicApi)).not.toContain('requestNotSent');
  });

  describe('marks what goes wrong before the write is sent again', () => {
    it('a refresh answered with 503 after a 401 on a write, keeping its code', async () => {
      const fake = new FakeApi()
        .on('POST', SEARCH, json(401))
        .on('POST', REFRESH, json(503, { title: 'down' }));
      const { search } = setup(fake);
      const err = await failure(search());
      expect(isFaciliooError(err, 'HTTP_ERROR')).toBe(true);
      expect(err).toMatchObject({ status: 503 });
      expect(requestNotSent(err)).toBe(true);
      expect(fake.callsTo('POST', SEARCH)).toHaveLength(1);
    });

    it('a refresh that got no answer', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(401)).on('POST', REFRESH, () => {
        throw new TypeError('fetch failed');
      });
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'NETWORK' });
      expect(requestNotSent(err)).toBe(true);
    });

    it('a refresh refused for good, when there is no hook', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(401)).on('POST', REFRESH, json(400));
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'AUTH_REQUIRED' });
      expect(requestNotSent(err)).toBe(true);
    });

    it('a token store that cannot save during the re-login', async () => {
      const fake = new FakeApi()
        .on('POST', SEARCH, json(401))
        .on('POST', REFRESH, json(400))
        .on('POST', LOGIN, { ...PAIR('a-login', 'r-login'), account: { id: 7 } });
      const store = new SpyStore();
      const locked = new Error('the keychain is locked');
      store.saveError = locked;
      const { search } = setup(
        fake,
        TOKENS,
        async (auth) => {
          await auth.login({ email: 'owner@example.com', password: PASSWORD });
          return true;
        },
        { store },
      );
      const err = await failure(search());
      expect(err).toBe(locked);
      expect(requestNotSent(err)).toBe(true);
      expect(fake.callsTo('POST', SEARCH)).toHaveLength(1);
    });

    it('a hook that throws something that is not a FaciliooError, with its identity intact', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(401)).on('POST', REFRESH, json(400));
      const boom = new RangeError('boom');
      const err = await failure(
        setup(fake, TOKENS, async () => {
          throw boom;
        }).search(),
      );
      expect(err).toBe(boom);
      expect(requestNotSent(err)).toBe(true);
    });

    it('a hook that throws a primitive: wrapped in an Error first', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(401)).on('POST', REFRESH, json(400));
      const err = await failure(
        setup(fake, TOKENS, async () => {
          throw 'boom';
        }).search(),
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).cause).toBe('boom');
      expect(requestNotSent(err)).toBe(true);
    });

    it('a token store that cannot be read when the transport asks for the token', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(200, page([])));
      const store = new SpyStore();
      const locked = new Error('the keychain is locked');
      store.loadError = locked;
      const err = await failure(setup(fake, TOKENS, undefined, { store }).search());
      expect(err).toBe(locked);
      expect(requestNotSent(err)).toBe(true);
      expect(fake.calls).toHaveLength(0);
    });

    it('a token store that cannot be read while the session is being recovered', async () => {
      const store = new SpyStore();
      const locked = new Error('the keychain is locked');
      const fake = new FakeApi().on('POST', SEARCH, () => {
        store.loadError = locked; // from now on the store fails
        return json(401);
      });
      const err = await failure(setup(fake, TOKENS, undefined, { store }).search());
      expect(err).toBe(locked);
      expect(requestNotSent(err)).toBe(true);
      expect(fake.callsTo('POST', SEARCH)).toHaveLength(1);
    });

    it('a token store that fails inside the bearer middleware: rethrown as it is, never turned into NETWORK', async () => {
      const fake = new FakeApi().on('GET', ME, json(200, { id: 7 }));
      const locked = new Error('the keychain is locked');
      const api = createApi({
        baseUrl: 'https://api.test',
        fetch: fake.fetch,
        getAccessToken: async () => {
          throw locked;
        },
      });
      // The transport's own token read is stubbed, so only the middleware's read can fail.
      const t = new Transport(api, {
        accessToken: async () => 'access-1',
        recover: async () => undefined,
      });
      const err = await failure(t.call('GET', ME, () => api.GET(ME)));
      expect(err).toBe(locked);
      expect(requestNotSent(err)).toBe(true);
      expect(fake.calls).toHaveLength(0);
    });
  });

  describe('leaves alone what may have reached the server', () => {
    it('a plain 500 on the first send', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(500, { title: 'oops' }));
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'HTTP_ERROR', status: 500 });
      expect(requestNotSent(err)).toBe(false);
    });

    it('a 503 on the first send', async () => {
      const fake = new FakeApi().on('POST', SEARCH, json(503));
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'HTTP_ERROR', status: 503 });
      expect(requestNotSent(err)).toBe(false);
    });

    it('no answer on the first send', async () => {
      const err = await failure(
        setup({
          fetch: async () => {
            throw new TypeError('fetch failed');
          },
        }).search(),
      );
      expect(err).toMatchObject({ code: 'NETWORK' });
      expect(requestNotSent(err)).toBe(false);
    });

    it('no answer on the send that repeats the request after a successful refresh', async () => {
      const fake = new FakeApi()
        .on('POST', SEARCH, (req) => {
          if (req.headers.get('authorization') === 'Bearer access-2')
            throw new TypeError('fetch failed');
          return json(401);
        })
        .on('POST', REFRESH, PAIR('access-2', 'refresh-2'));
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'NETWORK' });
      expect(requestNotSent(err)).toBe(false);
      expect(fake.callsTo('POST', SEARCH)).toHaveLength(2);
    });

    it('a 2xx answer with a body that cannot be read', async () => {
      const fake = new FakeApi().on(
        'POST',
        SEARCH,
        () =>
          new Response('{this is not json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'NETWORK', method: 'POST', path: SEARCH });
      expect((err as Error).cause).toBeInstanceOf(SyntaxError);
      expect(requestNotSent(err)).toBe(false);
    });

    it('says the answer could not be read, not that there was no response, when a body cannot be read', async () => {
      const cutStream = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"items": ['));
              controller.error(new TypeError('terminated'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      for (const reply of [
        () =>
          new Response('{this is not json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        () => new Response('{"id": 7, "subje', { status: 200 }),
        () =>
          new Response('<html>gateway</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        cutStream,
      ]) {
        const err = await failure(setup(new FakeApi().on('POST', SEARCH, reply)).search());
        expect(err).toMatchObject({ code: 'NETWORK' });
        expect((err as Error).message).toContain("the portal's answer could not be read");
        expect((err as Error).message).toContain(`POST ${SEARCH}`);
        expect((err as Error).message).not.toContain('no response');
      }
    });

    it('says the answer could not be read when the body of an error answer cannot be read', async () => {
      const fake = new FakeApi().on(
        'POST',
        SEARCH,
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 502 },
          ),
      );
      const err = await failure(setup(fake).search());
      expect(err).toMatchObject({ code: 'NETWORK' });
      expect((err as Error).message).toContain("the portal's answer could not be read");
    });

    it('still says there was no response when the request got none', async () => {
      const err = await failure(
        setup({
          fetch: async () => {
            throw new TypeError('fetch failed');
          },
        }).search(),
      );
      expect((err as Error).message).toContain('no response from the portal (POST');
    });

    it('reads an answer that is fine, and one without a body, as before', async () => {
      const ok = new FakeApi().on('POST', SEARCH, page([{ id: 1 }]));
      expect(await setup(ok).search()).toMatchObject({ items: [{ id: 1 }] });
      const empty = new FakeApi().on('POST', SEARCH, () => new Response(null, { status: 204 }));
      expect(await setup(empty).search()).toBeUndefined();
    });
  });
});

describe('the bearer token', () => {
  it('is not sent to login, refresh or logout, also under a base URL with a path prefix', async () => {
    const P = '/portal';
    const fake = new FakeApi()
      .on('GET', `${P}${ME}`, onlyToken('access-2'))
      .on('POST', `${P}${REFRESH}`, PAIR('access-2', 'refresh-2'))
      .on('POST', `${P}${LOGIN}`, { ...PAIR('a-login', 'r-login'), account: { id: 7 } })
      .on('POST', `${P}${LOGOUT}`, json(200));
    const { me, auth } = setup(fake, TOKENS, undefined, { baseUrl: 'https://api.test/portal/' });
    await me();
    expect(fake.callsTo('GET', `${P}${ME}`).map((c) => c.headers.get('authorization'))).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
    await auth.logout();
    await auth.login({ email: 'owner@example.com', password: PASSWORD });
    for (const path of [REFRESH, LOGIN, LOGOUT]) {
      const calls = fake.callsTo('POST', `${P}${path}`);
      expect(calls, path).toHaveLength(1);
      expect(calls[0]?.headers.get('authorization'), path).toBeNull();
    }
  });

  it.each(['https://other.test', 'https://api.test:8443', 'http://api.test'])(
    'is not sent to another origin (%s)',
    async (other) => {
      const fake = new FakeApi().on('GET', ME, json(200, { id: 7 }));
      const { api } = setup(fake);
      await api.GET(ME, { baseUrl: other });
      await api.GET(ME);
      expect(fake.calls[0]?.url.origin).toBe(new URL(other).origin);
      expect(fake.calls[0]?.headers.get('authorization')).toBeNull();
      expect(fake.calls[1]?.headers.get('authorization')).toBe('Bearer access-1');
    },
  );
});

describe('the base URL', () => {
  const make = (baseUrl: string) => () =>
    createApi({ baseUrl, fetch: new FakeApi().fetch, getAccessToken: async () => null });

  it.each([
    'http://api.test',
    'http://localhost.evil.test',
    'http://127.0.0.1.evil.test',
    'http://[::2]:8080',
    'ftp://api.test',
    'api.test',
    '',
    'http://owner:hunter2-Passw0rd@evil.test',
    'https://owner:hunter2-Passw0rd@api.test',
    'https://api.test/portal?token=hunter2-Passw0rd',
    'https://api.test/?',
    'https://api.test/portal#access-1',
    'https://api.test#',
  ])('is refused as INVALID_INPUT: %j', (baseUrl) => {
    let err: unknown;
    try {
      make(baseUrl)();
    } catch (e) {
      err = record(e);
    }
    expect(isFaciliooError(err, 'INVALID_INPUT')).toBe(true);
  });

  it.each([
    'https://api.facilioo.de',
    'https://api.test/portal',
    'https://API.TEST/',
    'http://localhost:3000',
    'http://127.0.0.1:8080/x',
    'http://[::1]:8080',
  ])('is accepted: %s', (baseUrl) => {
    expect(make(baseUrl)).not.toThrow();
  });
});

describe('checkStorageUrl', () => {
  it.each(['https://storage.test/bucket/9.pdf?sig=abc', 'https://storage.test:8443/x'])(
    'accepts %s',
    (url) => {
      for (const allowLocalHttp of [true, false]) {
        expect(checkStorageUrl(url, { allowLocalHttp }).href).toBe(new URL(url).href);
      }
    },
  );

  it.each(['http://localhost:9000/x?sig=abc', 'http://127.0.0.1:9000/x', 'http://[::1]:9000/x'])(
    'accepts plain http to this machine, %s, only when it is allowed',
    (url) => {
      expect(checkStorageUrl(url, { allowLocalHttp: true }).href).toBe(new URL(url).href);
      let err: unknown;
      try {
        checkStorageUrl(url, { allowLocalHttp: false });
      } catch (e) {
        err = e;
      }
      expect(isFaciliooError(err, 'SCHEMA_MISMATCH')).toBe(true);
      expect(`${(err as Error).message}\n${JSON.stringify(err)}`).not.toContain('9000');
    },
  );

  it.each([
    'http://storage.test/bucket/9.pdf?sig=SECRET-SIG',
    'http://localhost.evil.test/x?sig=SECRET-SIG',
    'ftp://storage.test/x?sig=SECRET-SIG',
    'file:///etc/passwd?sig=SECRET-SIG',
    'javascript:alert(1)//sig=SECRET-SIG',
    'data:text/plain,SECRET-SIG',
    '//storage.test/x?sig=SECRET-SIG',
    'storage.test/x?sig=SECRET-SIG',
    'https://exa mple.test/x?sig=SECRET-SIG',
    '',
  ])('refuses %j as SCHEMA_MISMATCH without repeating it', (url) => {
    let err: unknown;
    try {
      checkStorageUrl(url, { allowLocalHttp: true });
    } catch (e) {
      err = e;
    }
    expect(isFaciliooError(err, 'SCHEMA_MISMATCH')).toBe(true);
    const text = `${(err as Error).message}\n${JSON.stringify(err)}`;
    expect(text).not.toContain('SECRET-SIG');
    expect(text).not.toContain('storage.test');
  });
});
