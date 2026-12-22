import { FaciliooClient, type FaciliooClientOptions } from '../src/client.js';
import { MemoryTokenStore, type StoredTokens } from '../src/tokens.js';

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Headers;
  /** The body as JSON if it parses, else as text; undefined when there is none. */
  body: unknown;
  /** The body exactly as sent; empty when there is none. */
  bytes: Uint8Array;
  /** The redirect mode the request was made with: what the real `fetch` acts on. */
  redirect: RequestRedirect;
}

type Reply = (req: Request, body: unknown, call: number) => Response | Promise<Response>;

export function json(
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function page<T>(items: T[], hasNextPage = false, pageNumber = 1) {
  return {
    items,
    pageNumber,
    pageSize: 100,
    totalPages: hasNextPage ? pageNumber + 1 : pageNumber,
    totalCount: items.length,
    hasPreviousPage: pageNumber > 1,
    hasNextPage,
  };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

/**
 * A fake fetch that routes by method and URL path and records every call. It acts on a redirect answer (a 301,
 * 302, 303, 307 or 308 with a `Location`) as the real `fetch` does, by the request's `redirect` mode: 'error'
 * fails with the TypeError that Node's fetch throws, 'manual' hands the answer back, 'follow' sends the request
 * again (a 307 or 308 keeps method and body, anything else makes a GET) and records that as a call of its own.
 * An answer with no `Location` is returned as it is, in every mode.
 */
export class FakeApi {
  readonly calls: RecordedCall[] = [];
  private readonly routes: {
    method: string;
    path: string | RegExp;
    reply: Reply;
    count: number;
  }[] = [];

  on(method: string, path: string | RegExp, reply: Reply | Response | object): this {
    const fn: Reply =
      typeof reply === 'function'
        ? (reply as Reply)
        : reply instanceof Response
          ? () => reply.clone()
          : () => json(200, reply);
    this.routes.push({ method, path, reply: fn, count: 0 });
    return this;
  }

  callsTo(method: string, path: string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && c.url.pathname === path);
  }

  readonly fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    return this.handle(input instanceof Request ? input : new Request(input, init), 0);
  };

  private async handle(req: Request, hops: number): Promise<Response> {
    const url = new URL(req.url);
    const bytes = req.body ? new Uint8Array(await req.clone().arrayBuffer()) : new Uint8Array(0);
    const text = new TextDecoder().decode(bytes);
    let body: unknown = text === '' ? undefined : text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // keep raw text (e.g. uploaded bytes)
    }
    this.calls.push({
      method: req.method,
      url,
      headers: req.headers,
      body,
      bytes,
      redirect: req.redirect,
    });
    // Last registered matching route wins, so a test can override a default.
    const route = [...this.routes]
      .reverse()
      .find(
        (r) =>
          r.method === req.method &&
          (typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)),
      );
    if (!route) return json(599, { title: `no fake route for ${req.method} ${url.pathname}` });
    route.count += 1;
    const answer = await route.reply(req, body, route.count);
    const location = answer.headers.get('location');
    if (!REDIRECT_STATUSES.has(answer.status) || location === null || req.redirect === 'manual')
      return answer;
    if (req.redirect === 'error')
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    if (hops >= MAX_REDIRECTS)
      throw new TypeError('fetch failed', { cause: new Error('redirect count exceeded') });
    const keep = req.method !== 'GET' && (answer.status === 307 || answer.status === 308);
    const next = new Request(new URL(location, req.url), {
      method: keep ? req.method : 'GET',
      headers: req.headers,
      ...(keep && bytes.length > 0 && { body: bytes }),
    });
    return this.handle(next, hops + 1);
  }
}

export const TOKENS: StoredTokens = {
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  refreshExpiresAt: '2099-01-01T00:00:00Z',
  accountId: 7,
};

export const AUTH_SESSION = (token: string, expiresAt = '2099-01-01T00:00:00Z') => ({
  accountId: 7,
  token,
  issuedAt: '2026-12-20T00:00:00Z',
  expiresAt,
  hasExpired: false,
  hasBeenRedeemed: false,
  isPasswordChangeRequired: false,
});

export function makeClient(fake: FakeApi, opts: FaciliooClientOptions = {}): FaciliooClient {
  return new FaciliooClient({
    baseUrl: 'https://api.test',
    fetch: fake.fetch,
    tokenStore: new MemoryTokenStore(TOKENS),
    now: () => new Date('2026-12-20T12:00:00Z'),
    ...opts,
  });
}
