import { AuthManager, type ReauthenticateHook } from './auth.js';
import type { Ctx } from './context.js';
import { FaciliooError } from './errors.js';
import { createApi, DEFAULT_BASE_URL, isLocalBaseUrl, Transport } from './http.js';
import { paginate, type PageFn, type PagingOptions } from './paging.js';
import { Conferences } from './resources/conferences.js';
import { Consumptions } from './resources/consumptions.js';
import { DEFAULT_MAX_DOWNLOAD_BYTES, Documents } from './resources/documents.js';
import { Inquiries } from './resources/inquiries.js';
import { Notices } from './resources/notices.js';
import { Parties } from './resources/parties.js';
import { Processes } from './resources/processes.js';
import { Properties } from './resources/properties.js';
import { Raw } from './resources/raw.js';
import { Resolutions } from './resources/resolutions.js';
import { Units } from './resources/units.js';
import { WorkOrders } from './resources/work-orders.js';
import { MemoryTokenStore, type TokenStore } from './tokens.js';
import type { AccountRead, PartyRead } from './types.js';
import { AccountZ, check, checkByteLimit, checkClientIdentification } from './validate.js';
import { VERSION } from './version.js';
import { executeWrite } from './writes/execute.js';
import type { WritePlan, WriteResult } from './writes/plan.js';

/** What the client calls itself when its user does not say. */
const DEFAULT_CLIENT_NAME = 'pearnaly-facilioo';

export interface FaciliooClientOptions {
  /** Default https://api.facilioo.de */
  baseUrl?: string;
  /** Default: in memory (tokens are lost when the process ends). */
  tokenStore?: TokenStore;
  fetch?: typeof fetch;
  userAgent?: string;
  /**
   * How the client names itself to facilioo in the `x-client-name` header, sent with `clientVersion` in `x-client-version`
   * on every API request (never on a request to file storage). facilioo asks every integration for one name of its own,
   * not one for each customer or installation, and no customer name, personal data or secret in it. The name is lowercase
   * letters, digits and hyphens. Give both options or neither; default `pearnaly-facilioo` and the version of this package.
   * Set them when you build your own integration on this library.
   */
  clientName?: string;
  clientVersion?: string;
  /**
   * The largest file, in bytes, that `documents.download()` reads into memory. A bigger one is refused with
   * `FILE_TOO_LARGE`: before it is read when the storage announces its size, otherwise as soon as more has arrived.
   * A positive whole number, or `Infinity` for no limit; a call can set its own with `download(id, { maxBytes })`.
   * Default 200 MiB.
   */
  maxDownloadBytes?: number;
  /** Called when the session cannot be refreshed; may log in again. Must not make requests through this client (a 401 there would wait on its own recovery). */
  onReauthenticate?: ReauthenticateHook;
  now?: () => Date;
}

export class FaciliooClient {
  readonly auth: AuthManager;
  readonly parties: Parties;
  readonly properties: Properties;
  readonly units: Units;
  readonly documents: Documents;
  readonly notices: Notices;
  readonly processes: Processes;
  readonly inquiries: Inquiries;
  readonly conferences: Conferences;
  readonly resolutions: Resolutions;
  readonly consumptions: Consumptions;
  readonly workOrders: WorkOrders;
  readonly raw: Raw;
  /** @internal Shared with the resources and writes of this package. Not part of the public API (stripped from the .d.ts). */
  readonly ctx: Ctx;

  constructor(opts: FaciliooClientOptions = {}) {
    const injected =
      opts.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
    if (!injected)
      throw new FaciliooError(
        'INVALID_INPUT',
        'no fetch implementation available; pass options.fetch',
      );
    // Always called as a plain function. A browser's fetch refuses to run with another `this` ("Illegal
    // invocation"), and `ctx.fetch(url)` would otherwise call it with the context as `this`.
    const fetchFn: typeof fetch = (input, init) => injected(input, init);
    const now = opts.now ?? (() => new Date());
    this.auth = new AuthManager(
      opts.tokenStore ?? new MemoryTokenStore(),
      opts.onReauthenticate,
      now,
    );
    const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    const maxDownloadBytes =
      opts.maxDownloadBytes === undefined
        ? DEFAULT_MAX_DOWNLOAD_BYTES
        : checkByteLimit(opts.maxDownloadBytes, 'maxDownloadBytes');
    const identity = checkClientIdentification(opts.clientName, opts.clientVersion) ?? {
      name: DEFAULT_CLIENT_NAME,
      version: VERSION,
    };
    const api = createApi({
      baseUrl,
      fetch: fetchFn,
      userAgent: opts.userAgent,
      clientName: identity.name,
      clientVersion: identity.version,
      getAccessToken: () => this.auth.accessToken(),
    });
    this.auth.attach(api);
    this.ctx = {
      api,
      t: new Transport(api, this.auth),
      fetch: fetchFn,
      allowLocalStorageHttp: isLocalBaseUrl(baseUrl),
      maxDownloadBytes,
      now,
      client: this,
    };
    this.parties = new Parties(this.ctx);
    this.properties = new Properties(this.ctx);
    this.units = new Units(this.ctx);
    this.documents = new Documents(this.ctx);
    this.notices = new Notices(this.ctx);
    this.processes = new Processes(this.ctx);
    this.inquiries = new Inquiries(this.ctx);
    this.conferences = new Conferences(this.ctx);
    this.resolutions = new Resolutions(this.ctx);
    this.consumptions = new Consumptions(this.ctx);
    this.workOrders = new WorkOrders(this.ctx);
    this.raw = new Raw(this.ctx);
  }

  /** The logged-in account and its party. */
  async me(): Promise<{ account: AccountRead; party: PartyRead }> {
    const [account, party] = await Promise.all([this.fetchAccount(), this.parties.myself()]);
    check(AccountZ, account, 'account');
    return { account, party };
  }

  /**
   * The logged-in account alone: one request, `GET /api/accounts/myself`, and none for its party. Use it when only the
   * account is needed (its `id`, its `email`): `me()` asks for the party as well, and fails when the portal refuses that.
   */
  async myAccount(): Promise<AccountRead> {
    const account = await this.fetchAccount();
    check(AccountZ, account, 'account');
    return account;
  }

  private fetchAccount() {
    return this.ctx.t.call('GET', '/api/accounts/myself', () =>
      this.ctx.api.GET('/api/accounts/myself'),
    );
  }

  /**
   * Sends the plan exactly as given. Keep the plan object you showed the person who confirms it (hold on to it
   * between the preview and the confirmation), and don't build or edit plans by hand. A failed write is not
   * retried; the only repeat is the single one after a 401 that the session could recover from. See
   * WriteResult.state for what each outcome means.
   *
   * Each plan object runs at most once. Executing the same object again, at the same time or later, sends
   * nothing and returns the first call's promise, so the same result. A `structuredClone` or a hand-built copy
   * is a new plan and would send again. A plan is also sent only while the account that prepared it is
   * logged in; otherwise the result is `not-sent`, and the plan has to be prepared again.
   */
  execute(plan: WritePlan): Promise<WriteResult> {
    return executeWrite(this.ctx, plan);
  }

  /** Iterates every item of a paged list. `opts.label` names the list in a paging error. */
  paginate<T>(fetchPage: PageFn<T>, opts?: PagingOptions): AsyncGenerator<T, void, undefined> {
    return paginate(fetchPage, opts);
  }
}
