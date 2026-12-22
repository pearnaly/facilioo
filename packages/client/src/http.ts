import createClient, { type Client, type Middleware } from 'openapi-fetch';
import { errorFromStatus, FaciliooError, isFaciliooError } from './errors.js';
import type { paths } from './generated/schema.js';

export type Api = Client<paths>;

export const API_VERSION = '2.0';
export const DEFAULT_BASE_URL = 'https://api.facilioo.de';

/** Routes, by their path in the spec, that are called without a bearer token. */
const NO_BEARER = new Set(['/api/auth/login', '/api/auth/refresh', '/api/auth/logout']);

/** Plain http is for talking to a server on this machine only. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Errors raised before a request (or its repeat) left the client. The request provably did not reach the
 * server, so a caller that sends writes may treat it as not applied. Module-private on purpose: read it
 * through {@link requestNotSent}.
 */
const NOT_SENT = new WeakSet<object>();

/** Marks an error as raised before the request left, and returns it. A thrown primitive is wrapped first. */
function markNotSent(e: unknown): Error {
  const err =
    typeof e === 'object' && e !== null ? (e as Error) : new Error(String(e), { cause: e });
  NOT_SENT.add(err);
  return err;
}

/**
 * True for an error that came up before the request went out: the session could not be recovered after a
 * 401, or the token store failed. The error keeps its own identity and code; this only says that the
 * server was not asked (again). It is false for anything that may have reached the server, such as a
 * 5xx answer or a lost connection. Not part of the package's public exports.
 */
export function requestNotSent(e: unknown): boolean {
  return typeof e === 'object' && e !== null && NOT_SENT.has(e);
}

export interface ApiOptions {
  /** https, or http for localhost only. Anything else is refused with INVALID_INPUT. */
  baseUrl: string;
  fetch: typeof fetch;
  userAgent?: string;
  /** Sent as `x-client-name` and `x-client-version` on every request of the API (never on a request to storage). */
  clientName?: string;
  clientVersion?: string;
  getAccessToken: () => Promise<string | null>;
}

/** Parses the base URL and refuses what must not carry a bearer token. The message never repeats the URL. */
function checkBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FaciliooError('INVALID_INPUT', 'the base URL is not a valid URL');
  }
  // The routes are appended to the base URL, so a query or a fragment would end up in the middle of them.
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(raw)) {
    throw new FaciliooError(
      'INVALID_INPUT',
      'the base URL must not have a query string or a fragment',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new FaciliooError(
      'INVALID_INPUT',
      'the base URL must not contain a user name or password',
    );
  }
  const plainLocal = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !plainLocal) {
    throw new FaciliooError(
      'INVALID_INPUT',
      'the base URL must use https (plain http is only allowed for localhost, 127.0.0.1 and [::1])',
    );
  }
  return url;
}

/** Whether the API's own base URL is on this machine. Only then may a presigned storage link be plain http. */
export function isLocalBaseUrl(raw: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * Checks a presigned file-storage link (download or upload) before it is fetched: https, or plain http for
 * a server on this machine, but only when `allowLocalHttp` says so (the client's own base URL is local too).
 * Anything else, or text that is not a URL, is a SCHEMA_MISMATCH: the portal sent something it should not.
 * The message never repeats the link, which carries a signature. Internal: not exported from the index.
 */
export function checkStorageUrl(raw: string, opts: { allowLocalHttp: boolean }): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FaciliooError('SCHEMA_MISMATCH', 'unexpected file storage link: not a valid URL');
  }
  if (
    url.protocol !== 'https:' &&
    !(opts.allowLocalHttp && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
  ) {
    throw new FaciliooError(
      'SCHEMA_MISMATCH',
      'unexpected file storage link: it must use https (plain http is only allowed for localhost, 127.0.0.1 and [::1], and only when the base URL is local too)',
    );
  }
  return url;
}

/**
 * Did `fetch` fail because it was told not to follow a redirect? Node's fetch throws `TypeError: fetch failed`
 * with the cause `unexpected redirect`. Other runtimes give no such detail, and the failure is then an ordinary
 * lost connection. Internal: not exported from the index.
 */
export function isRedirectFailure(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false;
  const cause: unknown = e.cause;
  return cause instanceof Error && /unexpected redirect/i.test(cause.message);
}

/**
 * The NETWORK error for a request that got no usable answer. A request that sends a body is made with
 * `redirect: 'error'`, so a redirect to it is told apart from a lost connection. The message never repeats the
 * redirect's target (it can carry a signature); the cause keeps the original failure. Internal.
 */
export function networkError(method: string, path: string, cause: unknown): FaciliooError {
  const message = isRedirectFailure(cause)
    ? `the portal answered with a redirect, which is not followed for this request (${method} ${path})`
    : `no response from the portal (${method} ${path})`;
  return new FaciliooError('NETWORK', message, { method, path, cause });
}

export function createApi(opts: ApiOptions): Api {
  const base = checkBaseUrl(opts.baseUrl);
  const api = createClient<paths>({ baseUrl: base.href.replace(/\/+$/, ''), fetch: opts.fetch });
  const headers: Middleware = {
    async onRequest({ request, schemaPath }) {
      request.headers.set('api-version', API_VERSION);
      request.headers.set('Accept', 'application/json');
      if (opts.userAgent) request.headers.set('User-Agent', opts.userAgent);
      // How facilioo asks an integration to identify itself (developers.facilioo.de, "Client identification"). This
      // middleware is on the API client only: a request to a presigned storage link is made with the plain fetch.
      if (opts.clientName !== undefined) request.headers.set('x-client-name', opts.clientName);
      if (opts.clientVersion !== undefined)
        request.headers.set('x-client-version', opts.clientVersion);
      // A redirect of a request that has a body (a 307 or 308 sends it again, to whatever URL the answer names,
      // possibly over plain http) is an error. Only a GET follows one. Not 'manual': the 3xx answer would then be
      // taken for an answer of the portal.
      const guarded =
        request.method === 'GET' ? request : new Request(request, { redirect: 'error' });
      // The route decides, not the URL: under a base URL with a path prefix the URL path differs from the
      // spec's. And the token goes to this API only, never to another origin.
      if (!NO_BEARER.has(schemaPath) && new URL(request.url).origin === base.origin) {
        let token: string | null;
        try {
          token = await opts.getAccessToken();
        } catch (e) {
          throw markNotSent(e); // nothing was sent yet
        }
        if (token) guarded.headers.set('Authorization', `Bearer ${token}`);
      }
      return guarded;
    },
  };
  // An answer was received; whether its body can be read is found out here, so that a failure to read it is not
  // taken for a lost connection. The body is read from a clone, so openapi-fetch still gets the original.
  const answers: Middleware = {
    async onResponse({ request, response, schemaPath }) {
      try {
        const text = await response.clone().text();
        // openapi-fetch takes a 2xx body as JSON, whatever its content type says.
        if (response.ok && text !== '') JSON.parse(text);
      } catch (e) {
        throw new FaciliooError(
          'NETWORK',
          `the portal's answer could not be read (${request.method} ${schemaPath})`,
          {
            method: request.method,
            path: schemaPath,
            cause: e,
          },
        );
      }
    },
  };
  api.use(headers, answers);
  return api;
}

export interface ApiResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

export interface AuthRecovery {
  accessToken(): Promise<string | null>;
  /** Makes a fresh access token available, or throws AUTH_REQUIRED / AUTH_FAILED. */
  recover(failedToken: string | null): Promise<void>;
}

async function send<T>(
  method: string,
  path: string,
  fn: () => Promise<ApiResult<T>>,
): Promise<ApiResult<T>> {
  try {
    return await fn();
  } catch (e) {
    // Errors from before the request left (the token store) are not a lost connection: pass them on as they are.
    if (requestNotSent(e) || isFaciliooError(e)) throw e;
    throw networkError(method, path, e);
  }
}

export class Transport {
  constructor(
    readonly api: Api,
    private readonly auth: AuthRecovery,
  ) {}

  /**
   * Runs one API call. On 401 it recovers the session once and repeats the call once.
   * A 401 means the server did not act on the request, so repeating is safe even for writes.
   *
   * Whatever goes wrong before a request leaves (reading the token, recovering the session) is marked: see
   * {@link requestNotSent}. The error keeps its identity and code.
   */
  async call<T>(method: string, path: string, fn: () => Promise<ApiResult<T>>): Promise<T> {
    let used: string | null;
    try {
      used = await this.auth.accessToken();
    } catch (e) {
      throw markNotSent(e);
    }
    let res = await send(method, path, fn);
    if (res.response.status === 401) {
      try {
        await this.auth.recover(used);
      } catch (e) {
        throw markNotSent(e); // the write was refused with a 401 and is not sent again
      }
      res = await send(method, path, fn);
    }
    if (!res.response.ok) {
      throw errorFromStatus(res.response.status, method, path, res.error, res.response.headers);
    }
    return res.data as T;
  }
}
