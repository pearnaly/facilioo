/** What went wrong, in terms a caller can act on. */
export type ErrorCode =
  /** No usable tokens, and no way to log in again. */
  | 'AUTH_REQUIRED'
  /** The login was refused (wrong email or password). */
  | 'AUTH_FAILED'
  /** HTTP 403: the portal does not allow this for the account (a permission, or a module that is not enabled). */
  | 'FORBIDDEN'
  /** HTTP 404. */
  | 'NOT_FOUND'
  /** HTTP 429; `retryAfter` is set when the server says how long to wait. */
  | 'RATE_LIMITED'
  /** The request got no response at all, or a redirect answer to a request that sends a body (not followed). */
  | 'NETWORK'
  /** Any other unexpected status, or a write whose read-back failed. */
  | 'HTTP_ERROR'
  /** A response lacks a field the tools depend on, for example on a portal that deviates from the spec. */
  | 'SCHEMA_MISMATCH'
  /**
   * An error that came from neither the portal nor the network, for example a token store that threw while a plan was
   * executed. Only in the `error` of a write result; the thrown value is its `cause`.
   */
  | 'UNEXPECTED'
  /** The request was refused before anything was sent: an unsupported file type, no open voting session, an option that does not belong to the resolution. */
  | 'INVALID_INPUT'
  /**
   * A downloaded file is larger than the limit (`maxDownloadBytes` of the client, `maxBytes` of the call; 200 MiB by
   * default). The download is not retried and nothing of the file is kept.
   */
  | 'FILE_TOO_LARGE';

export interface FaciliooErrorDetails {
  /** HTTP status of the response, if there was one. */
  status?: number;
  /** HTTP method of the failed request. */
  method?: string;
  /** Path of the failed request. */
  path?: string;
  /** Seconds to wait before trying again. */
  retryAfter?: number;
  /**
   * The error that caused this one, for example the failure from `fetch`. It becomes `FaciliooError.cause`.
   * It can contain request details such as signed storage links, so do not log or display it.
   */
  cause?: unknown;
}

/**
 * Marks errors of this library. Registered with `Symbol.for`, so two installed copies of the package
 * recognise each other's errors (`instanceof` would not). It sits on the prototype, not on each
 * instance: a spread copy of an error is no error, and the class's declaration needs no mention of it.
 */
const BRAND = Symbol.for('@pearnaly/facilioo/FaciliooError');

/**
 * The one error type the client throws. Test for it with {@link isFaciliooError}, not `instanceof`.
 *
 * `cause` is the underlying error, kept for debugging. It can contain request details such as signed
 * storage links, so do not log or display it. `message` and `toJSON()` never carry it.
 */
export class FaciliooError extends Error {
  /** What went wrong. */
  readonly code: ErrorCode;
  /** HTTP status of the response, where there was one. */
  declare readonly status?: number;
  /** HTTP method of the failed request, where known. */
  declare readonly method?: string;
  /** Path of the failed request, where known. */
  declare readonly path?: string;
  /** Seconds to wait before trying again; set on `RATE_LIMITED` when the server says so. */
  declare readonly retryAfter?: number;

  constructor(code: ErrorCode, message: string, details: FaciliooErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'FaciliooError';
    this.code = code;
    if (details.status !== undefined) this.status = details.status;
    if (details.method !== undefined) this.method = details.method;
    if (details.path !== undefined) this.path = details.path;
    if (details.retryAfter !== undefined) this.retryAfter = details.retryAfter;
  }

  /** The error as plain data, without the cause. `JSON.stringify` uses this. */
  toJSON(): {
    name: string;
    code: ErrorCode;
    message: string;
    status?: number;
    method?: string;
    path?: string;
    retryAfter?: number;
  } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.status !== undefined && { status: this.status }),
      ...(this.method !== undefined && { method: this.method }),
      ...(this.path !== undefined && { path: this.path }),
      ...(this.retryAfter !== undefined && { retryAfter: this.retryAfter }),
    };
  }
}

Object.defineProperty(FaciliooError.prototype, BRAND, { value: true });

/** True for a `FaciliooError` (optionally with the given code), also one from another copy of the package. */
export function isFaciliooError(e: unknown, code?: ErrorCode): e is FaciliooError {
  if (typeof e !== 'object' || e === null) return false;
  if ((e as { [BRAND]?: unknown })[BRAND] !== true) return false;
  return code === undefined || (e as { code?: unknown }).code === code;
}

/** The server's own explanation from an ASP.NET problem-details or validation body, if any. */
export function serverMessage(body: unknown): string | undefined {
  if (typeof body === 'string') {
    const text = body.replace(/\s+/g, ' ').trim();
    // An HTML page (a gateway's error page, say) is of no use in a message.
    return text === '' || text.startsWith('<') ? undefined : text.slice(0, 200);
  }
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['title', 'detail', 'message']) {
    const v = b[key];
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  }
  if (b.errors && typeof b.errors === 'object') {
    for (const [field, v] of Object.entries(b.errors as Record<string, unknown>)) {
      const texts = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');
      if (texts.length > 0) parts.push(`${field}: ${texts.join(' ')}`);
    }
  }
  return parts.length > 0 ? parts.join(' - ').slice(0, 500) : undefined;
}

/** Seconds from a `Retry-After` header: either a number of seconds or an HTTP date. */
function retryAfterSeconds(value: string | null | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

export function errorFromStatus(
  status: number,
  method: string,
  path: string,
  body: unknown,
  headers?: Headers,
): FaciliooError {
  const where = `${method} ${path}`;
  const msg = serverMessage(body);
  const details = { status, method, path };
  switch (status) {
    case 401:
      return new FaciliooError(
        'AUTH_REQUIRED',
        `not logged in, or the session has expired (${where})`,
        details,
      );
    case 403:
      return new FaciliooError(
        'FORBIDDEN',
        `not allowed for this account, or not available on this portal (${where})${msg ? `: ${msg}` : ''}`,
        details,
      );
    case 404:
      return new FaciliooError('NOT_FOUND', `not found (${where})`, details);
    case 429: {
      const retryAfter = retryAfterSeconds(headers?.get('retry-after'));
      return new FaciliooError(
        'RATE_LIMITED',
        `the portal asks to slow down (${where})`,
        retryAfter === undefined ? details : { ...details, retryAfter },
      );
    }
    default:
      return new FaciliooError(
        'HTTP_ERROR',
        `HTTP ${status} (${where})${msg ? `: ${msg}` : ''}`,
        details,
      );
  }
}
