import { afterEach, describe, expect, it } from 'vitest';
import { createApi, Transport, type Api, type ApiResult } from '../src/http.js';
import type { WriteResult, WriteState } from '../src/writes/plan.js';
import { checkNoSecrets, failure, PAIR, PASSWORD, setup } from './auth-harness.js';
import { FakeApi, json, makeClient, page } from './helpers.js';

afterEach(() => checkNoSecrets());

const ELSEWHERE = 'http://other.test/collect';
const redirectTo =
  (status = 307, to = ELSEWHERE) =>
  () =>
    new Response(null, { status, headers: { location: to } });

/** The calls that went to some other host than the portal's: where a followed redirect would have sent a body. */
const toOthers = (fake: FakeApi) => fake.calls.filter((c) => c.url.hostname === 'other.test');

function inState<S extends WriteState>(
  result: WriteResult,
  state: S,
): Extract<WriteResult, { state: S }> {
  expect(result.state).toBe(state);
  return result as Extract<WriteResult, { state: S }>;
}

describe('the fake fetch acts on a redirect as the real one does', () => {
  it('follows a 307 of a POST with its body, which is what a client must never allow', async () => {
    const fake = new FakeApi()
      .on('POST', '/api/x', redirectTo(307))
      .on('POST', '/collect', json(200, {}));
    const res = await fake.fetch('https://api.test/api/x', {
      method: 'POST',
      body: '{"password":"p"}',
    });
    expect(res.status).toBe(200);
    expect(toOthers(fake)).toMatchObject([{ method: 'POST', body: { password: 'p' } }]);
  });

  it('makes a GET of a followed 302 and refuses a redirect in the mode error', async () => {
    const fake = new FakeApi()
      .on('POST', '/api/x', redirectTo(302))
      .on('GET', '/collect', json(200, {}));
    await fake.fetch('https://api.test/api/x', { method: 'POST', body: 'x' });
    expect(toOthers(fake)).toMatchObject([{ method: 'GET' }]);
    await expect(
      fake.fetch('https://api.test/api/x', { method: 'POST', redirect: 'error' }),
    ).rejects.toThrow(TypeError);
  });
});

describe('the redirect mode of the requests the client makes', () => {
  function bare(fake: FakeApi) {
    return createApi({
      baseUrl: 'https://api.test',
      fetch: fake.fetch,
      getAccessToken: async () => 'access-1',
    });
  }
  // The generated types know no DELETE (or PATCH) path: the call is untyped, as the raw client's is.
  const call = (api: Api, method: string, path: string, init?: object) =>
    (
      api as unknown as Record<string, (path: string, init?: object) => Promise<ApiResult<unknown>>>
    )[method]!(path, init);

  it.each(['POST', 'PUT', 'DELETE'] as const)('%s never follows a redirect', async (method) => {
    const fake = new FakeApi().on(method, '/api/x', json(200, {}));
    const api = bare(fake);
    await call(api, method, '/api/x', { body: { a: 1 } });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.redirect).toBe('error');
  });

  it('GET follows redirects', async () => {
    const fake = new FakeApi().on('GET', '/api/x', json(200, {}));
    await call(bare(fake), 'GET', '/api/x');
    expect(fake.calls[0]?.redirect).toBe('follow');
  });

  it.each(['POST', 'PUT', 'DELETE'] as const)(
    '%s meeting a 307 is a NETWORK error that says so, and the target is never asked',
    async (method) => {
      const fake = new FakeApi()
        .on(method, '/api/x', redirectTo(307))
        .on(method, '/collect', json(200, {}));
      const api = bare(fake);
      const t = new Transport(api, {
        accessToken: async () => 'access-1',
        recover: async () => undefined,
      });
      const err = await failure(
        t.call(method, '/api/x', () => call(api, method, '/api/x', { body: { a: 1 } })),
      );
      expect(err).toMatchObject({ code: 'NETWORK', method, path: '/api/x' });
      expect((err as Error).message).toContain('redirect');
      expect((err as Error).message).not.toContain('no response');
      expect(toOthers(fake)).toHaveLength(0);
      expect(fake.calls).toHaveLength(1);
    },
  );

  it.each([301, 302, 303, 307, 308])(
    'a %i gives the same error, and the message does not repeat the Location',
    async (status) => {
      const fake = new FakeApi().on(
        'POST',
        '/api/parties/search',
        redirectTo(status, 'http://other.test/collect?sig=SECRET'),
      );
      const { search } = setup(fake);
      const err = await failure(search());
      expect(err).toMatchObject({ code: 'NETWORK', method: 'POST' });
      expect(JSON.stringify(err)).not.toContain('SECRET');
      expect((err as Error).message).not.toContain('SECRET');
      expect(toOthers(fake)).toHaveLength(0);
    },
  );

  it('a GET that is redirected is followed', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/accounts/myself', redirectTo(302, 'https://api.test/api/accounts/moved'))
      .on('GET', '/api/accounts/moved', json(200, { id: 7 }));
    const { me } = setup(fake);
    expect(await me()).toEqual({ id: 7 });
    expect(fake.calls.map((c) => c.url.pathname)).toEqual([
      '/api/accounts/myself',
      '/api/accounts/moved',
    ]);
  });

  it('an error that is not a redirect keeps its message', async () => {
    const fake = new FakeApi().on('POST', '/api/parties/search', () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    });
    const err = await failure(setup(fake).search());
    expect(err).toMatchObject({ code: 'NETWORK' });
    expect((err as Error).message).toContain('no response from the portal');
  });
});

describe('a write that meets a redirect', () => {
  const PDF = { filename: 'foto.pdf', bytes: new Uint8Array([1, 2, 3]) };
  const input = {
    propertyId: 101,
    unitId: 201,
    subject: 'Wasserfleck',
    text: 'Decke im Bad',
    categoryId: 3,
    attachments: [PDF],
  };

  function portal() {
    return new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
      .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
      .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: 'Musterhaus' })
      .on(
        'POST',
        '/api/parties/search',
        page([{ id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 }]),
      )
      .on('GET', '/api/units', page([{ id: 201, number: '12', entranceId: 101 }]))
      .on(
        'GET',
        '/api/inquiry-categories',
        page([{ id: 3, name: 'Schaden', isStandard: false, creatorPartyId: 900 }]),
      )
      .on(
        'GET',
        '/api/file-types',
        page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
      )
      .on('POST', '/api/files', {
        id: 501,
        typeId: 11,
        uploadedByAccountId: 7,
        pendingUpload: true,
      })
      .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501?sig=1' })
      .on('PUT', '/upload/501', () => new Response(null, { status: 200 }))
      .on('POST', '/api/inquiries', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' })
      .on('PUT', '/api/inquiries/700/attachments/501', page([]))
      .on('GET', '/api/inquiries/700', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' });
  }

  it('is unknown when the create request is answered with a redirect, and the body goes nowhere else', async () => {
    const fake = portal()
      .on('POST', '/api/inquiries', redirectTo(307))
      .on('POST', '/collect', json(200, { id: 1 }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.error).toMatchObject({ code: 'NETWORK' });
    expect(result.error.message).toContain('redirect');
    expect(result.check).toBeTruthy();
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
    expect(toOthers(fake)).toHaveLength(0);
    expect(fake.callsTo('POST', '/api/inquiries')[0]?.redirect).toBe('error');
  });

  it('a redirect of the file record request is not-sent, with the possible record in the warnings', async () => {
    const fake = portal()
      .on('POST', '/api/files', redirectTo(308))
      .on('POST', '/collect', json(200, { id: 1 }));
    const client = makeClient(fake);
    // The inquiry itself was not created, but the portal may have made the file record.
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.warnings.join(' ')).toContain('possibly 1 file record');
    expect(result.error).toMatchObject({ code: 'NETWORK' });
    expect(toOthers(fake)).toHaveLength(0);
  });

  it('the presigned upload is sent with redirect: error, and a redirect from the storage is not-sent with the file record named', async () => {
    const fake = portal().on('PUT', '/upload/501', redirectTo(307, 'http://other.test/upload/501'));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error).toMatchObject({ code: 'NETWORK' });
    expect(result.error.message).toContain('redirect');
    expect(result.error.message).toContain('foto.pdf');
    expect(result.warnings.join(' ')).toContain('501');
    const upload = fake.callsTo('PUT', '/upload/501');
    expect(upload).toHaveLength(1);
    expect(upload[0]?.redirect).toBe('error');
    expect(toOthers(fake)).toHaveLength(0); // the bytes did not go on to the redirect's target
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('the presigned download still follows a redirect', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
      .on('GET', '/api/files/9/download', {
        downloadUrl: 'https://storage.test/bucket/9.pdf?sig=1',
      })
      .on('GET', '/bucket/9.pdf', redirectTo(302, 'https://cdn.test/9.pdf'))
      .on(
        'GET',
        '/9.pdf',
        () =>
          new Response(new Uint8Array([1, 2, 3]), {
            headers: { 'content-type': 'application/pdf' },
          }),
      );
    const file = await makeClient(fake).documents.download(9);
    expect(Array.from(file.bytes)).toEqual([1, 2, 3]);
    expect(fake.callsTo('GET', '/bucket/9.pdf')[0]?.redirect).toBe('follow');
  });
});

describe('a login or a refresh that meets a redirect', () => {
  const REFRESH = '/api/auth/refresh';
  const LOGIN = '/api/auth/login';
  const SEARCH = '/api/parties/search';

  it('a login fails with NETWORK, sends the password once and nowhere else', async () => {
    const fake = new FakeApi()
      .on('POST', LOGIN, redirectTo(307))
      .on('POST', '/collect', json(200, PAIR('a-login', 'r-login')));
    const { auth, store } = setup(fake, null);
    const err = await failure(auth.login({ email: 'owner@example.com', password: PASSWORD }));
    expect(err).toMatchObject({ code: 'NETWORK', method: 'POST', path: LOGIN });
    expect((err as Error).message).toContain('redirect');
    expect(fake.callsTo('POST', LOGIN)).toHaveLength(1);
    expect(fake.callsTo('POST', LOGIN)[0]?.redirect).toBe('error');
    expect(toOthers(fake)).toHaveLength(0);
    expect(await store.load()).toBeNull();
  });

  it('a refresh fails with NETWORK, does not mark the refresh token as refused, and does not hand it on', async () => {
    const fake = new FakeApi()
      .on('POST', SEARCH, json(401))
      .on('POST', REFRESH, redirectTo(308))
      .on('POST', '/collect', json(200, PAIR('a-new', 'r-new')));
    const { search, store } = setup(fake);
    const first = await failure(search());
    expect(first).toMatchObject({ code: 'NETWORK', path: REFRESH });
    // A refused token would not be tried again; this one is, because nothing says the portal refused it.
    const second = await failure(search());
    expect(second).toMatchObject({ code: 'NETWORK', path: REFRESH });
    expect(fake.callsTo('POST', REFRESH)).toHaveLength(2);
    expect(toOthers(fake)).toHaveLength(0);
    expect((await store.load())?.refreshToken).toBe('refresh-1'); // still the session that was there
  });

  it('a logout that meets one still ends the session here, and says the portal was not told', async () => {
    const fake = new FakeApi().on('POST', '/api/auth/logout', redirectTo(307));
    const { auth, store } = setup(fake);
    expect(await auth.logout()).toEqual({ serverConfirmed: false });
    expect(await store.load()).toBeNull();
    expect(fake.callsTo('POST', '/api/auth/logout')[0]?.redirect).toBe('error');
    expect(toOthers(fake)).toHaveLength(0);
  });

  it('the re-login hook meets it: the error reaches the caller as NETWORK', async () => {
    const fake = new FakeApi()
      .on('POST', SEARCH, json(401))
      .on('POST', REFRESH, json(400))
      .on('POST', LOGIN, redirectTo(307));
    const { search } = setup(fake, undefined, async (auth) => {
      await auth.login({ email: 'owner@example.com', password: PASSWORD });
      return true;
    });
    const err = await failure(search());
    expect(err).toMatchObject({ code: 'NETWORK', path: LOGIN });
    expect(toOthers(fake)).toHaveLength(0);
  });
});
