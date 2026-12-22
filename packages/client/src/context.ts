import type { FaciliooClient } from './client.js';
import type { Api, Transport } from './http.js';

/** What resource classes and write functions share. Internal. */
export interface Ctx {
  api: Api;
  t: Transport;
  /** Plain fetch, for presigned storage URLs (never with our Authorization header). */
  fetch: typeof fetch;
  /** Plain-http presigned storage links are accepted only when the base URL is on this machine too. */
  allowLocalStorageHttp: boolean;
  /** The largest file `documents.download()` reads into memory, unless the call says otherwise. `Infinity` is no limit. */
  maxDownloadBytes: number;
  now: () => Date;
  client: FaciliooClient;
}
