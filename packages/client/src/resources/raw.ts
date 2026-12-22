import type { Ctx } from '../context.js';
import { FaciliooError } from '../errors.js';
import type { ApiResult } from '../http.js';

/**
 * `/api/` and then one or more segments of letters, digits and hyphens. Every path in the spec has this shape.
 * Anything else is refused as it stands: dots, percent signs (so no encoded dot segment or separator), empty
 * segments, a trailing slash, a query or a fragment.
 */
const API_PATH = /^\/api(\/[A-Za-z0-9-]+)+$/;

/** What a query parameter name is made of; refused names never reach the URL. */
const QUERY_KEY = /^[A-Za-z0-9_.[\]-]+$/;

type UntypedGet = (
  path: string,
  init: { params: { query: Record<string, string | number | boolean> } },
) => Promise<ApiResult<unknown>>;

export class Raw {
  constructor(private readonly c: Ctx) {}

  /**
   * GET any API path that the typed methods do not cover. GET only, JSON answers only; the path must be
   * `/api/<segment>/...` with the query passed separately. An error never repeats the path or a query name.
   */
  async get(path: string, query: Record<string, string | number | boolean> = {}): Promise<unknown> {
    if (!API_PATH.test(path)) {
      throw new FaciliooError(
        'INVALID_INPUT',
        'not an API path: use /api/<segment>/... and pass query parameters separately',
      );
    }
    if (Object.keys(query).some((key) => !QUERY_KEY.test(key))) {
      throw new FaciliooError(
        'INVALID_INPUT',
        'a query parameter name may only contain letters, digits and _ . [ ] -',
      );
    }
    // The generated client types only the paths of the spec; this one may be any other, so the call is untyped.
    const get = (this.c.api.GET as unknown as UntypedGet).bind(this.c.api);
    return this.c.t.call('GET', path, () => get(path, { params: { query } }));
  }
}
