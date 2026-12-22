import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** `POST /api/<resource>/search`: the one shape every search of the API has (spec/endpoints.txt). Nothing else is a search. */
const SEARCH_PATH = /^\/api\/[a-z0-9-]+\/search$/;

/** The headers that some servers read as "treat this request as another verb". Lower case: `Headers` lower-cases the names. */
const OVERRIDE_HEADERS = ['x-http-method-override', 'x-http-method', 'x-method-override'];

/** The query parameter that some frameworks read the same way. */
const OVERRIDE_PARAMETER = '_method';

/**
 * What the smoke guard throws when it stops a request. A caller tells it from a lost connection with `instanceof`, or, when a
 * client library has wrapped it, by walking the `cause` chain.
 */
export class SmokeRefusal extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SmokeRefusal';
  }
}

/**
 * What a read-only check may send: GETs, searches (a POST that only reads), and the two auth calls that a re-login needs
 * (`login` with a remembered password, `refresh`). Logout is not among them. `method` is compared as it is: `fetch` writes
 * the usual verbs in capitals, and a verb that is not exactly `GET` or `POST` is refused.
 *
 * A request that asks the server to treat it as another verb is refused whatever its method, because the method is then
 * not what the server acts on: the headers `X-HTTP-Method-Override`, `X-HTTP-Method` and `X-Method-Override`, and the query
 * parameter `_method` (in any case of letters).
 */
export function isAllowedSmokeRequest(method: string, url: URL, headers?: Headers): boolean {
  if (headers && OVERRIDE_HEADERS.some((name) => headers.has(name))) return false;
  for (const name of url.searchParams.keys())
    if (name.toLowerCase() === OVERRIDE_PARAMETER) return false;
  if (method === 'GET') return true;
  if (method !== 'POST') return false;
  return (
    SEARCH_PATH.test(url.pathname) ||
    url.pathname === '/api/auth/login' ||
    url.pathname === '/api/auth/refresh'
  );
}

/** Did `fetch` fail because it was told not to follow a redirect? (Node's fetch: `TypeError: fetch failed`, cause `unexpected redirect`.) */
function isRedirectFailure(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false;
  const cause: unknown = e.cause;
  return cause instanceof Error && /redirect/i.test(cause.message);
}

/**
 * Wraps fetch for the smoke check: refuses anything that could change data, before it reaches the network (it throws a
 * {@link SmokeRefusal}); never follows a redirect of a request that is not a GET; and saves every JSON API response under
 * `dir`, except auth responses, which carry tokens. What is saved is the portal's own data, so it goes where only its owner
 * reads it (mode 0600 and 0700, where the file system has modes).
 *
 * A capture that cannot be written does not fail the read it belongs to: the response is returned as it is, and
 * `onSaveFailure` is told (with the error), once for each capture that was lost.
 */
export function smokeFetch(
  base: typeof fetch,
  dir: string,
  onSaveFailure?: (error: unknown) => void,
): typeof fetch {
  let seq = 0;
  // Explicit parameter types: with both the DOM lib and @types/node, `fetch` has two signatures,
  // so an untyped arrow function would get implicit `any` parameters.
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (!isAllowedSmokeRequest(req.method, url, req.headers))
      throw new SmokeRefusal(`smoke check refused to send ${req.method} ${url.pathname}`);
    // A redirect of a GET stays a GET, so following it cannot send a write (and a presigned storage link may send the caller
    // on). A POST that is answered with 307 or 308 would be sent again, body and all, to a URL that this guard has not seen:
    // for every other request a redirect is an error. This replaces what the caller asked for; the rest of the request stays.
    let res: Response;
    if (req.method === 'GET') res = await base(req);
    else
      try {
        res = await base(new Request(req, { redirect: 'error' }));
      } catch (e) {
        if (isRedirectFailure(e))
          throw new SmokeRefusal(
            `smoke check refused to follow a redirect of ${req.method} ${url.pathname}`,
            { cause: e },
          );
        throw e;
      }
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    if (isJson && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth/')) {
      try {
        const name = `${String(++seq).padStart(3, '0')}-${req.method}-${url.pathname.replace(/[^A-Za-z0-9]+/g, '_')}.json`;
        const body: unknown = await res
          .clone()
          .json()
          .catch(() => null);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(dir, name),
          JSON.stringify(
            { method: req.method, url: url.pathname + url.search, status: res.status, body },
            null,
            2,
          ),
          { mode: 0o600 },
        );
      } catch (e) {
        onSaveFailure?.(e);
      }
    }
    return res;
  };
}
