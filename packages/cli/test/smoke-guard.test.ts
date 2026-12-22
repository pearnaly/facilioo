import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { FakeApi, json } from '../../client/test/helpers.js';
import { isAllowedSmokeRequest, SmokeRefusal, smokeFetch } from '../src/smoke-guard.js';

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'facilioo-smoke-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Hop {
  method: string;
  url: string;
  redirect: string;
  body: string;
  aborted: boolean;
}

/**
 * A base fetch that acts on the redirect mode as the real one does: the first URL answers with a redirect (`status`) to
 * `target`; 'error' fails, 'follow' sends the request again (a 307 or 308 keeps method and body, anything else makes a
 * GET stay a GET), 'manual' hands the redirect back. `target` answers 200.
 */
function redirecting(status: number, target: string) {
  const hops: Hop[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const body = req.body ? await req.clone().text() : '';
    hops.push({
      method: req.method,
      url: req.url,
      redirect: req.redirect,
      body,
      aborted: req.signal.aborted,
    });
    const to = new URL(target, req.url);
    if (req.url === to.href) return json(200, { reached: true });
    const answer = new Response(null, { status, headers: { location: to.href } });
    if (req.redirect === 'manual') return answer;
    if (req.redirect === 'error')
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    const keep = req.method !== 'GET' && (status === 307 || status === 308);
    return fetchFn(to, keep ? { method: req.method, body } : { method: 'GET' });
  };
  return { fetch: fetchFn, hops };
}

describe('smoke guard', () => {
  it.each([
    ['GET', '/api/properties', true],
    ['POST', '/api/documents/search', true],
    ['POST', '/api/work-order-appointment-requests/search', true],
    ['POST', '/api/auth/refresh', true],
    ['POST', '/api/auth/login', true],
    ['POST', '/api/inquiries', false],
    ['POST', '/api/process-feeds', false],
    ['POST', '/api/conference-votes', false],
    ['POST', '/api/files', false],
    ['PUT', '/api/conferences/30/attendances/55', false],
    ['POST', '/api/auth/logout', false],
    ['DELETE', '/api/files/1', false],
    // Only the other verbs on a path that a search would use, and paths that merely end like one.
    ['PUT', '/api/documents/search', false],
    ['PATCH', '/api/documents/search', false],
    ['DELETE', '/api/documents/search', false],
    ['POST', '/api/inquiries/5/search', false],
    ['POST', '/api/inquiries%2F..%2Fdocuments/search', false],
    ['POST', '/api/inquiries/search/', false],
    ['POST', '/search', false],
    ['POST', '/api/auth/login/', false],
    ['POST', '/api/auth/refresh/extra', false],
    // The two auth calls with another verb, and a method that is not written in capitals.
    ['PUT', '/api/auth/login', false],
    ['post', '/api/documents/search', false],
    ['HEAD', '/api/properties', false],
    ['OPTIONS', '/api/properties', false],
  ])('%s %s allowed: %s', (method, path, allowed) => {
    expect(isAllowedSmokeRequest(method, new URL(`https://api.test${path}`))).toBe(allowed);
  });

  it('refuses a write before it reaches the network, and saves JSON reads but never auth responses', async () => {
    const dir = tempDir();
    const fake = new FakeApi()
      .on('GET', '/api/properties', { items: [] })
      .on('POST', '/api/auth/refresh', { accessToken: 'secret-token-value' });
    const guarded = smokeFetch(fake.fetch, dir);
    await expect(
      guarded('https://api.test/api/inquiries', { method: 'POST', body: '{}' }),
    ).rejects.toThrow(/refused/);
    expect(fake.calls).toHaveLength(0);
    await guarded('https://api.test/api/properties');
    await guarded('https://api.test/api/auth/refresh', { method: 'POST', body: '{}' });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]!), 'utf8')).not.toContain('secret-token-value');
  });

  it('refuses every write however it is spelled: other verbs, lower case, a Request object, a URL object', async () => {
    const dir = tempDir();
    const fake = new FakeApi().on('GET', /.*/, { ok: true });
    const guarded = smokeFetch(fake.fetch, dir);
    const target = 'https://api.test/api/inquiries';
    // fetch writes the usual verbs in capitals whatever the case given; a verb it does not know (MKCOL) is sent as it is written.
    for (const method of ['POST', 'post', 'PUT', 'put', 'PATCH', 'DELETE', 'delete', 'MKCOL']) {
      await expect(
        guarded(target, { method, body: method === 'DELETE' || method === 'delete' ? null : '{}' }),
      ).rejects.toThrow(/refused/);
    }
    await expect(guarded(new Request(target, { method: 'POST', body: '{}' }))).rejects.toThrow(
      /refused/,
    );
    await expect(guarded(new URL(target), { method: 'PUT', body: '{}' })).rejects.toThrow(
      /refused/,
    );
    // A body-less request with a path that only looks harmless.
    await expect(guarded('https://api.test/api/process-feeds', { method: 'POST' })).rejects.toThrow(
      /refused/,
    );
    expect(fake.calls).toHaveLength(0);
    expect(readdirSync(dir)).toHaveLength(0);
  });

  it('lets a search, a GET and the two auth calls through, as the same response the caller would have had', async () => {
    const dir = tempDir();
    const fake = new FakeApi()
      .on('GET', '/api/properties', { items: [1] })
      .on('POST', '/api/documents/search', { items: [2] })
      .on('POST', '/api/auth/login', { account: { id: 7 } })
      .on('POST', '/api/auth/refresh', { accessToken: 'x' });
    const guarded = smokeFetch(fake.fetch, dir);
    expect(await (await guarded('https://api.test/api/properties')).json()).toEqual({ items: [1] });
    expect(
      await (
        await guarded('https://api.test/api/documents/search?PageNumber=1', {
          method: 'POST',
          body: '{}',
        })
      ).json(),
    ).toEqual({ items: [2] });
    expect(
      (await guarded('https://api.test/api/auth/login', { method: 'POST', body: '{}' })).status,
    ).toBe(200);
    expect(
      (await guarded('https://api.test/api/auth/refresh', { method: 'POST', body: '{}' })).status,
    ).toBe(200);
    expect(fake.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'GET /api/properties',
      'POST /api/documents/search',
      'POST /api/auth/login',
      'POST /api/auth/refresh',
    ]);
  });

  it('saves method, path with query, status and body of each JSON response, in order, and nothing else', async () => {
    const dir = tempDir();
    const fake = new FakeApi()
      .on('GET', '/api/properties', { items: [{ id: 101 }] })
      .on('POST', '/api/documents/search', json(404, { title: 'nothing here' }))
      // Not JSON, and not under /api/: the file itself, from storage, and a page.
      .on(
        'GET',
        '/bucket/9.pdf',
        new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } }),
      )
      .on(
        'GET',
        '/api/notes',
        new Response('plain text', { headers: { 'content-type': 'text/plain' } }),
      )
      .on('GET', '/storage/data', json(200, { not: 'an api answer' }));
    const guarded = smokeFetch(fake.fetch, dir);
    await guarded('https://api.test/api/properties?PageNumber=1');
    await guarded('https://api.test/api/documents/search', {
      method: 'POST',
      body: '{"propertyId":1}',
    });
    await guarded('https://storage.test/bucket/9.pdf?sig=abc');
    await guarded('https://api.test/api/notes');
    await guarded('https://api.test/storage/data');
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['001-GET-_api_properties.json', '002-POST-_api_documents_search.json']);
    expect(JSON.parse(readFileSync(join(dir, files[0]!), 'utf8'))).toEqual({
      method: 'GET',
      url: '/api/properties?PageNumber=1',
      status: 200,
      body: { items: [{ id: 101 }] },
    });
    expect(JSON.parse(readFileSync(join(dir, files[1]!), 'utf8'))).toMatchObject({
      method: 'POST',
      status: 404,
      body: { title: 'nothing here' },
    });
  });

  it('passes a response through when it cannot be saved as JSON', async () => {
    const dir = tempDir();
    const fake = new FakeApi().on(
      'GET',
      '/api/odd',
      new Response('not json at all', { headers: { 'content-type': 'application/json' } }),
    );
    const guarded = smokeFetch(fake.fetch, dir);
    const res = await guarded('https://api.test/api/odd');
    expect(await res.text()).toBe('not json at all');
    expect(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8')).body).toBeNull();
  });

  describe('redirects', () => {
    const POSTS = ['/api/documents/search', '/api/auth/login', '/api/auth/refresh'];

    it('is tested with a fetch that does follow a redirect when nobody tells it not to', async () => {
      const base = redirecting(307, '/api/inquiries');
      const res = await base.fetch('https://api.test/api/documents/search', {
        method: 'POST',
        body: '{"q":1}',
      });
      expect(res.status).toBe(200);
      // The request went out a second time, to another URL, with its method and body.
      expect(base.hops.map((h) => [h.method, new URL(h.url).pathname, h.body])).toEqual([
        ['POST', '/api/documents/search', '{"q":1}'],
        ['POST', '/api/inquiries', '{"q":1}'],
      ]);
    });

    it.each(POSTS.flatMap((path) => [307, 308].map((status) => [status, path] as const)))(
      'does not follow a %i answer of POST %s to a URL it has not seen: one request, and the call fails',
      async (status, path) => {
        const base = redirecting(status, '/api/inquiries');
        const guarded = smokeFetch(base.fetch, tempDir());
        await expect(
          guarded(`https://api.test${path}`, { method: 'POST', body: '{"q":1}' }),
        ).rejects.toThrow();
        expect(base.hops).toHaveLength(1);
        expect(base.hops[0]).toMatchObject({ method: 'POST', redirect: 'error' });
      },
    );

    it('makes a redirect an error whatever the caller asked for, and however the request is given', async () => {
      const asks: [string, (guarded: typeof fetch) => Promise<Response>][] = [
        [
          'redirect: follow in the init',
          (g) =>
            g('https://api.test/api/documents/search', {
              method: 'POST',
              body: '{}',
              redirect: 'follow',
            }),
        ],
        [
          'redirect: manual in the init',
          (g) =>
            g('https://api.test/api/documents/search', {
              method: 'POST',
              body: '{}',
              redirect: 'manual',
            }),
        ],
        [
          'a Request that follows',
          (g) =>
            g(
              new Request('https://api.test/api/documents/search', {
                method: 'POST',
                body: '{}',
                redirect: 'follow',
              }),
            ),
        ],
        [
          'a URL object',
          (g) =>
            g(new URL('https://api.test/api/documents/search'), { method: 'POST', body: '{}' }),
        ],
      ];
      for (const [what, send] of asks) {
        const base = redirecting(307, '/api/inquiries');
        await expect(send(smokeFetch(base.fetch, tempDir())), what).rejects.toThrow();
        expect(base.hops, what).toHaveLength(1);
        expect(base.hops[0]!.redirect, what).toBe('error');
      }
    });

    it('keeps what else the caller asked for: method, body, headers and signal', async () => {
      const fake = new FakeApi().on('POST', '/api/documents/search', { items: [] });
      const guarded = smokeFetch(fake.fetch, tempDir());
      await guarded('https://api.test/api/documents/search?PageNumber=2', {
        method: 'POST',
        body: '{"propertyId":101}',
        headers: { 'content-type': 'application/json', 'x-probe': 'kept' },
      });
      const [call] = fake.calls;
      expect(call).toMatchObject({ method: 'POST', body: { propertyId: 101 } });
      expect(call!.url.search).toBe('?PageNumber=2');
      expect(call!.headers.get('x-probe')).toBe('kept');
      expect(call!.headers.get('content-type')).toBe('application/json');

      const base = redirecting(307, '/api/documents/search');
      await smokeFetch(base.fetch, tempDir())('https://api.test/api/documents/search', {
        method: 'POST',
        body: '{}',
        signal: AbortSignal.abort(),
      });
      expect(base.hops[0]!.aborted).toBe(true);
    });

    it('follows the redirect of a GET, which stays a GET: a presigned storage link may send the caller on', async () => {
      const base = redirecting(302, 'https://storage.test/bucket/9.pdf');
      const guarded = smokeFetch(base.fetch, tempDir());
      expect((await guarded('https://storage.test/other/9.pdf')).status).toBe(200);
      expect(base.hops.map((h) => [h.method, h.url, h.redirect])).toEqual([
        ['GET', 'https://storage.test/other/9.pdf', 'follow'],
        ['GET', 'https://storage.test/bucket/9.pdf', 'follow'],
      ]);
    });
  });

  it.runIf(process.platform !== 'win32')(
    'keeps what it saves to its owner: the folders 0700, the files 0600',
    async () => {
      const dir = join(tempDir(), 'captures', '2026-12-21T06-00-00-000Z');
      const fake = new FakeApi().on('GET', '/api/properties', { items: [] });
      await smokeFetch(fake.fetch, dir)('https://api.test/api/properties');
      const mode = (path: string) => statSync(path).mode & 0o777;
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, '..'))).toBe(0o700);
      expect(readdirSync(dir)).toHaveLength(1);
      expect(mode(join(dir, readdirSync(dir)[0]!))).toBe(0o600);
    },
  );
});

describe('smoke guard: what it says when it refuses', () => {
  it('throws a SmokeRefusal, so that a caller can tell it from a lost connection', async () => {
    const fake = new FakeApi().on('POST', /.*/, { ok: true });
    const guarded = smokeFetch(fake.fetch, tempDir());
    const e = await guarded('https://api.test/api/inquiries', { method: 'POST', body: '{}' }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(SmokeRefusal);
    expect((e as Error).name).toBe('SmokeRefusal');
    expect((e as Error).message).toBe('smoke check refused to send POST /api/inquiries');
  });

  it.each([307, 308])(
    'turns the failure of a redirect it did not allow (%i) into a SmokeRefusal that keeps the original error',
    async (status) => {
      const base = redirecting(status, '/api/inquiries');
      const e = await smokeFetch(base.fetch, tempDir())('https://api.test/api/documents/search', {
        method: 'POST',
        body: '{}',
      }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SmokeRefusal);
      expect((e as Error).message).toBe(
        'smoke check refused to follow a redirect of POST /api/documents/search',
      );
      expect((e as Error).cause).toBeInstanceOf(TypeError);
      expect(base.hops).toHaveLength(1);
    },
  );

  it('leaves any other failure of the network as it is', async () => {
    const lost = new TypeError('fetch failed', {
      cause: new Error('connect ECONNREFUSED 127.0.0.1:1'),
    });
    const guarded = smokeFetch(async () => {
      throw lost;
    }, tempDir());
    await expect(
      guarded('https://api.test/api/documents/search', { method: 'POST', body: '{}' }),
    ).rejects.toBe(lost);
    await expect(guarded('https://api.test/api/properties')).rejects.toBe(lost);
  });
});

describe('smoke guard: a verb written in another place', () => {
  it.each([
    ['X-HTTP-Method-Override', 'DELETE'],
    ['x-http-method-override', 'PUT'],
    ['X-HTTP-Method', 'DELETE'],
    ['X-Method-Override', 'PATCH'],
  ])('refuses a request with the header %s: %s, a GET and a search alike', async (name, value) => {
    const fake = new FakeApi().on('GET', /.*/, { ok: true }).on('POST', /.*/, { ok: true });
    const guarded = smokeFetch(fake.fetch, tempDir());
    await expect(
      guarded('https://api.test/api/properties', { headers: { [name]: value } }),
    ).rejects.toBeInstanceOf(SmokeRefusal);
    await expect(
      guarded('https://api.test/api/documents/search', {
        method: 'POST',
        body: '{}',
        headers: { [name]: value },
      }),
    ).rejects.toThrow(/refused/);
    await expect(
      guarded(new Request('https://api.test/api/properties', { headers: { [name]: value } })),
    ).rejects.toBeInstanceOf(SmokeRefusal);
    expect(fake.calls).toHaveLength(0);
  });

  it.each(['_method=DELETE', '_METHOD=put', 'PageNumber=1&_method=PATCH', '_method='])(
    'refuses the query %s',
    async (query) => {
      const fake = new FakeApi().on('GET', /.*/, { ok: true }).on('POST', /.*/, { ok: true });
      const guarded = smokeFetch(fake.fetch, tempDir());
      await expect(guarded(`https://api.test/api/properties?${query}`)).rejects.toBeInstanceOf(
        SmokeRefusal,
      );
      await expect(
        guarded(`https://api.test/api/documents/search?${query}`, { method: 'POST', body: '{}' }),
      ).rejects.toThrow(/refused/);
      expect(fake.calls).toHaveLength(0);
    },
  );

  it('knows it in the predicate too, and lets other headers and parameters pass', () => {
    const url = (path: string) => new URL(`https://api.test${path}`);
    expect(
      isAllowedSmokeRequest(
        'GET',
        url('/api/properties'),
        new Headers({ 'X-Method-Override': 'DELETE' }),
      ),
    ).toBe(false);
    expect(isAllowedSmokeRequest('GET', url('/api/properties?_method=DELETE'))).toBe(false);
    expect(
      isAllowedSmokeRequest(
        'GET',
        url('/api/properties?PageNumber=1&method=x'),
        new Headers({ authorization: 'Bearer x', 'content-type': 'application/json' }),
      ),
    ).toBe(true);
    expect(
      isAllowedSmokeRequest('POST', url('/api/documents/search'), new Headers({ 'x-method': 'a' })),
    ).toBe(true);
  });
});

describe('smoke guard: a capture that cannot be saved', () => {
  /** A folder that cannot be made: its parent is a file. */
  function blockedDir(): string {
    const parent = tempDir();
    writeFileSync(join(parent, 'in-the-way'), 'x');
    return join(parent, 'in-the-way', 'captures');
  }

  it('does not fail the read: the response comes back, and each failure is counted', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/properties', { items: [{ id: 1 }] })
      .on('POST', '/api/documents/search', { items: [] });
    const failed: unknown[] = [];
    const guarded = smokeFetch(fake.fetch, blockedDir(), (e) => failed.push(e));
    const res = await guarded('https://api.test/api/properties');
    expect(await res.json()).toEqual({ items: [{ id: 1 }] });
    expect(
      (await guarded('https://api.test/api/documents/search', { method: 'POST', body: '{}' }))
        .status,
    ).toBe(200);
    expect(failed).toHaveLength(2);
    expect(failed[0]).toHaveProperty('code');
  });

  it('does not fail the read when nobody is told either', async () => {
    const fake = new FakeApi().on('GET', '/api/properties', { items: [] });
    const res = await smokeFetch(fake.fetch, blockedDir())('https://api.test/api/properties');
    expect(res.status).toBe(200);
  });
});
