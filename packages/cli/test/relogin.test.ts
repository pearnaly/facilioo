import { createHash } from 'node:crypto';
import { FaciliooClient, isFaciliooError } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { AUTH_SESSION, FakeApi, json } from '../../client/test/helpers.js';
import { ConfigZ } from '../src/config.js';
import type { EntryConstructor } from '../src/deps.js';
import { CliError, EXIT, exitCodeFor, formatError } from '../src/errors.js';
import {
  Keychain,
  KeychainTokenStore,
  KEYRING_SERVICE,
  rememberedPassword,
  rememberPassword,
} from '../src/keychain.js';
import { createReloginGuard, openClient } from '../src/session.js';
import { harness, type Harness } from './harness.js';
import {
  cfg,
  configured,
  EMAIL,
  EXPIRED,
  LIVE,
  ORIGIN,
  refusingPortal,
  rejection,
  runProbe,
  seed,
} from './session-helpers.js';

/** A successful login answer for the given account. */
const loginOk = (access = 'fresh', accountId = 7) =>
  json(200, {
    accessToken: access,
    refreshToken: { ...AUTH_SESSION(`r-${access}`), accountId },
    account: { id: accountId },
  });

const myself = (client: ReturnType<typeof openClient>) => client.parties.myself();

/** The harness's keychain, with a look at every write and a failing delete for the accounts that `failDelete` names. */
function wrapKeyring(
  h: Harness,
  hooks: {
    afterSet?: (account: string, value: string, entry: InstanceType<EntryConstructor>) => void;
    failDelete?: (account: string) => boolean;
    failGet?: (account: string) => boolean;
  },
) {
  const Real = h.keyring.Entry;
  class Wrapped {
    private readonly inner: InstanceType<EntryConstructor>;
    constructor(
      service: string,
      private readonly account: string,
    ) {
      this.inner = new Real(service, account);
    }
    getPassword() {
      if (hooks.failGet?.(this.account)) throw new Error('keychain went away (shared-pw-example)');
      return this.inner.getPassword();
    }
    setPassword(value: string) {
      this.inner.setPassword(value);
      hooks.afterSet?.(this.account, value, this.inner);
    }
    deleteCredential() {
      if (hooks.failDelete?.(this.account))
        throw new Error('keychain went away (shared-pw-example)');
      return this.inner.deleteCredential();
    }
  }
  return { ...h.deps, keyring: () => Wrapped as unknown as EntryConstructor };
}

describe('a remembered password and the secrets are bound to the portal and the account', () => {
  it('does not load the tokens of another portal, and sends no login with the old password, when the base URL changes', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: LIVE, password: 'prod-password' }); // stored for api.facilioo.de
    const moved = ConfigZ.parse({
      profiles: { home: { username: EMAIL, baseUrl: 'http://localhost:8080' } },
    });
    const e = await rejection(myself(openClient(h.deps, moved, 'home')));
    expect(e).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(new Set(fake.calls.map((c) => c.url.host))).toEqual(new Set(['localhost:8080']));
    for (const call of fake.calls) expect(call.headers.get('authorization')).toBeNull(); // no token of the other portal
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
    expect(fake.callsTo('POST', '/api/auth/refresh')).toHaveLength(0);
    expect(JSON.stringify(fake.calls.map((c) => c.body))).not.toContain('prod-password');
    // Nothing is lost: going back to the first portal finds everything as it was.
    expect(kc.get('home', 'tokens')).toBeDefined();
    expect(kc.get('home', 'password')).toBeDefined();
  });

  it('sends no login when only the password is bound to another portal', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    await seed(h, { origin: 'http://localhost:8080', tokens: EXPIRED });
    const kc = new Keychain(() => h.keyring.Entry);
    rememberPassword(kc, 'home', { origin: ORIGIN, username: EMAIL, password: 'prod-password' }); // bound to the default portal
    const moved = ConfigZ.parse({
      profiles: { home: { username: EMAIL, baseUrl: 'http://localhost:8080' } },
    });
    expect(await rejection(myself(openClient(h.deps, moved, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
  });

  it('treats an explicit default base URL as the same portal', async () => {
    const fake = new FakeApi().on('GET', '/api/parties/myself', { id: 55 });
    const h = harness({ fetch: fake.fetch });
    await seed(h, { tokens: LIVE });
    const explicit = ConfigZ.parse({
      profiles: { home: { username: EMAIL, baseUrl: 'https://api.facilioo.de/' } },
    });
    expect((await myself(openClient(h.deps, explicit, 'home'))).id).toBe(55);
    expect(fake.calls[0]?.headers.get('authorization')).toBe('Bearer old');
  });

  it('sends no login with the old password when the user name of the profile changes', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'owner-password' });
    const other = ConfigZ.parse({ profiles: { home: { username: 'someone.else@example.com' } } });
    expect(await rejection(myself(openClient(h.deps, other, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
    expect(JSON.stringify(fake.calls.map((c) => c.body))).not.toContain('owner-password');
    expect(kc.get('home', 'password')).toBeDefined(); // not refused, so not deleted
  });

  it('still logs in when the user name differs only in case', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', loginOk());
    const h = harness({ fetch: fake.fetch });
    await seed(h, { password: 'pw-example' });
    const shouting = ConfigZ.parse({ profiles: { home: { username: 'OWNER@EXAMPLE.COM' } } });
    expect((await myself(openClient(h.deps, shouting, 'home'))).id).toBe(55);
    expect(fake.callsTo('POST', '/api/auth/login')[0]?.body).toMatchObject({
      email: 'OWNER@EXAMPLE.COM',
      password: 'pw-example',
    });
  });
});

describe('a remembered password does not undo a logout', () => {
  it('asks for a login when there are no tokens, and sends none', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/login', loginOk());
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: null, password: 'pw-example' }); // logged out, password kept
    expect(await rejection(myself(openClient(h.deps, cfg, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
    expect(fake.callsTo('POST', '/api/auth/refresh')).toHaveLength(0);
    expect(kc.get('home', 'tokens')).toBeUndefined();
    expect(kc.get('home', 'password')).toBeDefined();
  });

  it('stays logged out for a command that runs after a logout', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/logout', json(200))
      .on('POST', '/api/auth/login', loginOk());
    const h = harness({ fetch: fake.fetch });
    configured(h);
    await seed(h, { tokens: LIVE, password: 'pw-example' });
    // The logout, as `facilioo logout` does it: through the client, which clears the stored tokens.
    expect((await openClient(h.deps, cfg, 'home').auth.logout()).serverConfirmed).toBe(true);
    const run = await runProbe(h, 'probe');
    expect(run.exit).toBe(1);
    expect(run.text).toContain('hint: run: facilioo login');
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
  });

  it('logs in again only for a session that has expired or been refused (control)', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', loginOk());
    const h = harness({ fetch: fake.fetch });
    await seed(h, { tokens: EXPIRED, password: 'pw-example' });
    expect((await myself(openClient(h.deps, cfg, 'home'))).id).toBe(55);
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('treats tokens that cannot be read as a logout too', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: null, password: 'pw-example' });
    kc.set('home', 'tokens', 'garbage');
    expect(await rejection(myself(openClient(h.deps, cfg, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
  });
});

describe('a re-login never switches accounts', () => {
  async function setup(accountAfter: number) {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer other' ? json(200, { id: 99 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/logout', json(200))
      .on('POST', '/api/auth/login', loginOk('other', accountAfter));
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, {
      tokens: { ...EXPIRED, accountId: 7 },
      password: 'shared-pw-example',
    });
    return { fake, h, kc };
  }

  it('stops with a CliError, clears the tokens and does not repeat the request, when the login lands in account 8', async () => {
    const { fake, h, kc } = await setup(8);
    const client = openClient(h.deps, cfg, 'home');
    expect(await client.auth.accountId()).toBe(7);
    const e = await rejection(myself(client));
    expect(e).toBeInstanceOf(CliError);
    const err = e as CliError;
    expect(err.exitCode).toBe(EXIT.LOGIN);
    expect(err.message).toBe(
      'the remembered password logged in to a different account; log in again',
    );
    expect(err.hint).toBe('run: facilioo login --profile home');
    // Nothing was repeated under the other account.
    expect(fake.callsTo('GET', '/api/parties/myself')).toHaveLength(1);
    expect(fake.calls.some((c) => c.headers.get('authorization') === 'Bearer other')).toBe(false);
    // The tokens of the other account are gone from the keychain and from this client, and the session was ended.
    expect(kc.get('home', 'tokens')).toBeUndefined();
    expect(await client.auth.accountId()).toBeNull();
    expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(1);
    expect(fake.callsTo('POST', '/api/auth/logout')[0]?.body).toMatchObject({
      refreshToken: 'r-other',
    });
    // The same client does not carry on as the other account either.
    expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.calls.some((c) => c.headers.get('authorization') === 'Bearer other')).toBe(false);
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('keeps the password (it was not refused) and asks only once', async () => {
    const { fake, h, kc } = await setup(8);
    await rejection(myself(openClient(h.deps, cfg, 'home')));
    expect(kc.get('home', 'password')).toBeDefined();
    // The tokens are gone, so the next command asks for a login without trying the password.
    expect(await rejection(myself(openClient(h.deps, cfg, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('puts neither the password nor the e-mail address in the message', async () => {
    const { h } = await setup(8);
    const e = await rejection(myself(openClient(h.deps, cfg, 'home')));
    for (const text of [formatError(e), formatError(e, { debug: true })]) {
      expect(text).not.toContain('shared-pw-example');
      expect(text).not.toContain(EMAIL);
    }
    expect(exitCodeFor(e)).toBe(1);
  });

  it('carries on when the login lands in the same account', async () => {
    const { fake, h } = await setup(7);
    expect((await myself(openClient(h.deps, cfg, 'home'))).id).toBe(99);
    expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(0);
  });

  const SWITCHED = 'the remembered password logged in to a different account; log in again';

  it('goes by the account of the login answer, not by what the keychain says afterwards', async () => {
    // The session in the answer still names account 7, the account of the answer is 8.
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer other' ? json(200, { id: 99 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/logout', json(200))
      .on(
        'POST',
        '/api/auth/login',
        json(200, {
          accessToken: 'other',
          refreshToken: AUTH_SESSION('r-other'),
          account: { id: 8 },
        }),
      );
    const h = harness({ fetch: fake.fetch });
    await seed(h, { tokens: { ...EXPIRED, accountId: 7 }, password: 'shared-pw-example' });
    const err = (await rejection(myself(openClient(h.deps, cfg, 'home')))) as CliError;
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toBe(SWITCHED);
    expect(fake.calls.some((c) => c.headers.get('authorization') === 'Bearer other')).toBe(false);
  });

  it('still stops when the stored tokens are gone again right after the login, as when another process logs out', async () => {
    const { fake, h } = await setup(8);
    const deps = wrapKeyring(h, {
      afterSet: (account, value, entry) => {
        if (account === 'home/tokens' && value.includes('"accountId":8')) entry.deleteCredential();
      },
    });
    const err = (await rejection(myself(openClient(deps, cfg, 'home')))) as CliError;
    expect(err).toBeInstanceOf(CliError);
    expect(err.exitCode).toBe(EXIT.LOGIN);
    expect(err.message).toBe(SWITCHED);
    expect(fake.callsTo('GET', '/api/parties/myself')).toHaveLength(1);
    expect(fake.calls.some((c) => c.headers.get('authorization') === 'Bearer other')).toBe(false);
  });

  describe("when the other account's tokens cannot be cleared", () => {
    it('still stops with the same error (exit 1), keeps the failure as its cause and says what to delete by hand', async () => {
      const { fake, h, kc } = await setup(8);
      const deps = wrapKeyring(h, { failDelete: (account) => account === 'home/tokens' });
      const err = (await rejection(myself(openClient(deps, cfg, 'home')))) as CliError;
      expect(err).toBeInstanceOf(CliError);
      expect(err.exitCode).toBe(EXIT.LOGIN);
      expect(exitCodeFor(err)).toBe(1);
      expect(err.message).toBe(SWITCHED);
      expect(err.cause).toBeInstanceOf(CliError);
      expect((err.cause as CliError).message).toBe(
        'could not delete "home/tokens" in the OS keychain',
      );
      expect(err.hint).toBe(
        'delete the entry "home/tokens" of the service "facilioo-cli" in the OS keychain, then run: facilioo login --profile home',
      );
      // Nothing was repeated under the other account, and the keychain still holds what could not be cleared.
      expect(fake.callsTo('GET', '/api/parties/myself')).toHaveLength(1);
      expect(fake.calls.some((c) => c.headers.get('authorization') === 'Bearer other')).toBe(false);
      expect(kc.get('home', 'tokens')).toBeDefined();
      for (const text of [formatError(err), formatError(err, { debug: true })]) {
        expect(text).not.toContain('shared-pw-example');
        expect(text).not.toContain(EMAIL);
      }
    });

    it('does not carry on as the other account: the next request of the same client has no token, and no new login', async () => {
      const { fake, h } = await setup(8);
      const deps = wrapKeyring(h, { failDelete: (account) => account === 'home/tokens' });
      const client = openClient(deps, cfg, 'home');
      expect(await rejection(myself(client))).toBeInstanceOf(CliError);
      // The keychain still holds the other account's tokens, but this client has dropped them.
      expect(await client.auth.accountId()).toBeNull();
      expect(await client.auth.state()).toBe('none');
      expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
      expect(fake.calls.filter((c) => c.headers.get('authorization') === 'Bearer other')).toEqual(
        [],
      );
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1); // the remembered password is not tried again
      expect(fake.callsTo('GET', '/api/parties/myself')).toHaveLength(2);
    });

    it('gives the plain hint when the tokens could be cleared', async () => {
      const { h } = await setup(8);
      const err = (await rejection(myself(openClient(h.deps, cfg, 'home')))) as CliError;
      expect(err.hint).toBe('run: facilioo login --profile home');
      expect(err.cause).toBeUndefined();
    });
  });
});

describe('a client that met an account switch', () => {
  /** The first login lands in account 8, every later one in account 7: the account of the stored session. */
  async function switching() {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer mine' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/logout', json(200))
      .on('POST', '/api/auth/login', (_req, _body, call) =>
        call === 1 ? loginOk('other', 8) : loginOk('mine', 7),
      );
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'shared-pw-example' });
    /** `facilioo login` in a terminal: another process stores a session of account 7. */
    const terminalLogin = (refreshToken = 'r-terminal') =>
      new KeychainTokenStore(kc, 'home', ORIGIN).save({
        ...EXPIRED,
        accessToken: 'terminal',
        refreshToken,
      });
    const logins = () => fake.callsTo('POST', '/api/auth/login');
    return { fake, h, kc, terminalLogin, logins };
  }
  const stuckKeychain = (h: Harness) =>
    wrapKeyring(h, { failDelete: (account) => account === 'home/tokens' });

  it("logs in again after a proper login in a terminal, when the other account's tokens could be cleared", async () => {
    const { fake, h, terminalLogin, logins } = await switching();
    const client = openClient(h.deps, cfg, 'home');
    expect(await rejection(myself(client))).toBeInstanceOf(CliError); // the switch, cleaned up
    expect(logins()).toHaveLength(1);
    await terminalLogin();
    expect((await myself(client)).id).toBe(55); // the same client, with the session of the terminal
    expect(logins()).toHaveLength(2);
    expect(fake.calls.filter((c) => c.headers.get('authorization') === 'Bearer other')).toEqual([]);
  });

  it("does not log in again for as long as the other account's tokens are what the keychain holds", async () => {
    const { fake, h, logins } = await switching();
    const client = openClient(stuckKeychain(h), cfg, 'home');
    expect(await rejection(myself(client))).toBeInstanceOf(CliError);
    for (let request = 0; request < 3; request++) {
      expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    }
    expect(logins()).toHaveLength(1);
    expect(fake.calls.filter((c) => c.headers.get('authorization') === 'Bearer other')).toEqual([]);
  });

  it('logs in again once the stuck tokens have been replaced by another session', async () => {
    const { h, terminalLogin, logins } = await switching();
    const client = openClient(stuckKeychain(h), cfg, 'home');
    expect(await rejection(myself(client))).toBeInstanceOf(CliError);
    expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    await terminalLogin(); // overwrites the stuck entry
    expect((await myself(client)).id).toBe(55);
    expect(logins()).toHaveLength(2);
  });

  it('logs in again after the stuck entry was deleted by hand and a terminal login followed', async () => {
    const { h, kc, terminalLogin, logins } = await switching();
    const client = openClient(stuckKeychain(h), cfg, 'home');
    expect(await rejection(myself(client))).toBeInstanceOf(CliError);
    kc.delete('home', 'tokens'); // as the hint says
    expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' }); // nothing stored: no session to renew
    expect(logins()).toHaveLength(1);
    await terminalLogin();
    expect((await myself(client)).id).toBe(55);
    expect(logins()).toHaveLength(2);
  });

  it('stays logged out when it could not even tell which tokens are stuck', async () => {
    const { h, logins } = await switching();
    let broken = false;
    const deps = wrapKeyring(h, {
      // The keychain stops being readable at the moment the clear fails, and is back afterwards.
      failDelete: (account) => {
        if (account === 'home/tokens') broken = true;
        return account === 'home/tokens';
      },
      failGet: (account) => broken && account === 'home/tokens',
    });
    const client = openClient(deps, cfg, 'home');
    const err = (await rejection(myself(client))) as CliError;
    expect(err.message).toBe(
      'the remembered password logged in to a different account; log in again',
    );
    broken = false;
    for (let request = 0; request < 2; request++) {
      expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    }
    expect(logins()).toHaveLength(1);
  });
});

describe('what the portal answers to the login of a remembered password', () => {
  const PASSWORD = 'pw-example';

  async function setup(login: () => Response, guard = createReloginGuard()) {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', json(401))
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', login);
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: PASSWORD });
    return { fake, h, kc, guard, client: () => openClient(h.deps, cfg, 'home', guard) };
  }

  describe('any 4xx except 408 and 429 is a refusal', () => {
    it.each([400, 401, 403, 404, 405, 409, 410, 422, 423, 451])(
      '%i: the password is deleted, the refusal is remembered, and the hook says so',
      async (status) => {
        // The portal's own text quotes the e-mail address and must not reach the user.
        const body = {
          title: `the account of ${EMAIL} is locked`,
          detail: 'wrong password: pw-example',
        };
        const { fake, kc, client, h } = await setup(() => json(status, body));
        const e = await rejection(myself(client()));
        expect(e).toBeInstanceOf(CliError);
        expect(isFaciliooError(e)).toBe(false); // never the raw error
        const err = e as CliError;
        expect(err.exitCode).toBe(EXIT.LOGIN);
        expect(err.message).toMatch(/refused/);
        expect(err.message).toMatch(/so it has been deleted$/);
        expect(err.hint).toBe('run: facilioo login --profile home');
        for (const text of [
          err.message,
          err.hint ?? '',
          formatError(err),
          formatError(err, { debug: true }),
        ]) {
          expect(text).not.toContain(EMAIL);
          expect(text).not.toContain(PASSWORD);
          expect(text).not.toContain('locked');
        }
        expect(kc.get('home', 'password')).toBeUndefined();
        expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
        // Not tried again.
        expect(
          await rejection(myself(openClient(h.deps, cfg, 'home', createReloginGuard()))),
        ).toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
      },
    );

    it('names the status of an answer that is not the usual refusal', async () => {
      const { client } = await setup(() => json(423));
      expect(((await rejection(myself(client()))) as CliError).message).toBe(
        'the portal refused the login with the remembered password (HTTP 423), so it has been deleted',
      );
    });

    it('is also remembered when the password cannot be deleted from the keychain', async () => {
      const { fake, h, kc, guard } = await setup(() => json(423));
      const Real = h.keyring.Entry;
      class Stuck {
        private readonly inner: InstanceType<EntryConstructor>;
        constructor(
          service: string,
          private readonly account: string,
        ) {
          this.inner = new Real(service, account);
        }
        getPassword() {
          return this.inner.getPassword();
        }
        setPassword(value: string) {
          this.inner.setPassword(value);
        }
        deleteCredential() {
          if (this.account === 'home/password') throw new Error('locked');
          return this.inner.deleteCredential();
        }
      }
      const deps = { ...h.deps, keyring: () => Stuck as unknown as EntryConstructor };
      const e = (await rejection(myself(openClient(deps, cfg, 'home', guard)))) as CliError;
      expect(e.message).toMatch(/but it could not be deleted from the OS keychain$/);
      expect(await rejection(myself(openClient(deps, cfg, 'home', guard)))).toMatchObject({
        code: 'AUTH_REQUIRED',
      });
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
      expect(kc.get('home', 'password')).toBeDefined(); // the delete failed, so it is still stored
    });
  });

  describe('429 keeps the password and makes the hook wait', () => {
    const at = (s: string) => new Date(`2026-12-20T${s}Z`);

    it('records the time from Retry-After, throws exit 2, and sends nothing until it has passed', async () => {
      const { fake, h, kc, client } = await setup(() =>
        json(429, undefined, { 'retry-after': '30' }),
      );
      h.setNow(at('12:00:00'));
      const e = (await rejection(myself(client()))) as CliError;
      expect(e).toBeInstanceOf(CliError);
      expect(e.exitCode).toBe(EXIT.UNREACHABLE);
      expect(e.message).toBe('the portal asked to wait; try again in 30 s');
      expect(kc.get('home', 'password')).toBeDefined();
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);

      h.setNow(at('12:00:10')); // 20 s to go; a new client of the same process
      const again = (await rejection(myself(client()))) as CliError;
      expect(again.exitCode).toBe(EXIT.UNREACHABLE);
      expect(again.message).toBe('the portal asked to wait; try again in 20 s');
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1); // nothing was sent

      h.setNow(at('12:00:31')); // over
      await rejection(myself(client()));
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(2);
    });

    it('waits 60 s when the portal does not say how long', async () => {
      const { h, client } = await setup(() => json(429));
      h.setNow(at('12:00:00'));
      expect(((await rejection(myself(client()))) as CliError).message).toBe(
        'the portal asked to wait; try again in 60 s',
      );
    });

    it('does not wait longer than an hour, whatever the portal asks', async () => {
      const { h, client } = await setup(() => json(429, undefined, { 'retry-after': '99999999' }));
      h.setNow(at('12:00:00'));
      expect(((await rejection(myself(client()))) as CliError).message).toBe(
        'the portal asked to wait; try again in 3600 s',
      );
    });

    it('waits per profile', async () => {
      const { fake, h, guard } = await setup(() => json(429, undefined, { 'retry-after': '30' }));
      const both = ConfigZ.parse({
        profiles: { home: { username: EMAIL }, work: { username: EMAIL } },
      });
      await seed(h, { profile: 'work', password: 'pw-work' });
      h.setNow(at('12:00:00'));
      await rejection(myself(openClient(h.deps, both, 'home', guard)));
      await rejection(myself(openClient(h.deps, both, 'work', guard)));
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(2); // the second profile was not held back
    });

    it('is not mistaken for a refusal of the password', async () => {
      const { guard, client } = await setup(() => json(429));
      await rejection(myself(client()));
      expect(guard.refused.size).toBe(0);
    });
  });

  describe('everything else passes through and the password stays', () => {
    it.each([408, 500, 502, 503])(
      "%i is the portal's trouble, not the password's: exit 2 at most, nothing deleted, tried again next time",
      async (status) => {
        const { fake, kc, client, guard } = await setup(() => json(status));
        const e = await rejection(myself(client()));
        expect(isFaciliooError(e)).toBe(true);
        expect(kc.get('home', 'password')).toBeDefined();
        expect(guard.refused.size).toBe(0);
        await rejection(myself(client()));
        expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(2);
      },
    );

    it('a lost connection passes through as NETWORK (exit 2)', async () => {
      const { kc, client } = await setup(() => {
        throw new TypeError('fetch failed');
      });
      const e = await rejection(myself(client()));
      expect(isFaciliooError(e, 'NETWORK')).toBe(true);
      expect(exitCodeFor(e)).toBe(EXIT.UNREACHABLE);
      expect(kc.get('home', 'password')).toBeDefined();
    });

    it.each([307, 308])(
      'a %i answer to the login passes through as NETWORK: not followed, not a refusal, the password stays',
      async (status) => {
        const { fake, kc, client, guard } = await setup(
          () => new Response(null, { status, headers: { location: 'http://other.test/collect' } }),
        );
        const e = await rejection(myself(client()));
        expect(isFaciliooError(e, 'NETWORK')).toBe(true);
        expect((e as Error).message).toContain('redirect');
        expect(exitCodeFor(e)).toBe(EXIT.UNREACHABLE);
        expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
        expect(fake.callsTo('POST', '/api/auth/login')[0]?.redirect).toBe('error');
        expect(fake.calls.filter((c) => c.url.hostname === 'other.test')).toHaveLength(0); // the password went nowhere else
        expect(kc.get('home', 'password')).toBeDefined();
        expect(guard.refused.size).toBe(0);
        await rejection(myself(client()));
        expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(2); // tried again next time
      },
    );
  });
});

describe('a remembered password that the portal refuses', () => {
  const PASSWORD = 'pw-refused-example';

  async function setup(guard = createReloginGuard()) {
    const fake = refusingPortal(401, 400); // refresh: 401, login: AUTH_FAILED
    const h = harness({ fetch: fake.fetch });
    configured(h);
    const kc = await seed(h, { tokens: EXPIRED, password: PASSWORD });
    return { fake, h, kc, guard };
  }

  /** The same keychain, except that the remembered password of a profile cannot be deleted. */
  function withStuckDelete(h: Harness, profile: string) {
    const Real = h.keyring.Entry;
    class StuckPassword {
      private readonly inner: InstanceType<EntryConstructor>;
      constructor(
        service: string,
        private readonly account: string,
      ) {
        this.inner = new Real(service, account);
      }
      getPassword() {
        return this.inner.getPassword();
      }
      setPassword(value: string) {
        this.inner.setPassword(value);
      }
      deleteCredential() {
        if (this.account === `${profile}/password`)
          throw new Error(`keychain is locked (${PASSWORD})`);
        return this.inner.deleteCredential();
      }
    }
    return { ...h.deps, keyring: () => StuckPassword as unknown as EntryConstructor };
  }

  it('reaches the caller as the CliError of the hook (exit 1), unchanged by the client', async () => {
    const { fake, h, kc, guard } = await setup();
    const e = await rejection(myself(openClient(h.deps, cfg, 'home', guard)));
    expect(e).toBeInstanceOf(CliError);
    const err = e as CliError;
    expect(err.exitCode).toBe(EXIT.LOGIN);
    expect(exitCodeFor(err)).toBe(1);
    expect(err.message).toBe('the remembered password was refused, so it has been deleted');
    expect(err.hint).toBe('run: facilioo login --profile home');
    // It is the hook's own error, not a FaciliooError that wraps it.
    expect(isFaciliooError(err)).toBe(false);
    expect(isFaciliooError(err.cause, 'AUTH_FAILED')).toBe(true);
    expect(kc.get('home', 'password')).toBeUndefined();
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
    expect(fake.callsTo('POST', '/api/auth/refresh')).toHaveLength(1);
  });

  it('does not delete a password that was remembered anew while the portal was answering', async () => {
    const { fake, h, kc, guard } = await setup();
    fake.on('POST', '/api/auth/login', () => {
      // Another terminal ran `facilioo login --remember` in the meantime.
      rememberPassword(kc, 'home', {
        origin: ORIGIN,
        username: EMAIL,
        password: 'newer-pw-example',
      });
      return json(400);
    });
    const e = await rejection(myself(openClient(h.deps, cfg, 'home', guard)));
    expect(e).toBeInstanceOf(CliError); // the refusal is reported all the same
    expect((e as CliError).exitCode).toBe(EXIT.LOGIN);
    expect(rememberedPassword(kc, 'home', { origin: ORIGIN, username: EMAIL })?.password).toBe(
      'newer-pw-example',
    );
  });

  it.each([
    [400, 'the remembered password was refused; a password that was remembered since is kept'],
    [
      423,
      'the portal refused the login with the remembered password (HTTP 423); a password that was remembered since is kept',
    ],
  ])(
    'says that a newer password is kept, not that the refused one was deleted (%i)',
    async (status, message) => {
      const { fake, h, kc, guard } = await setup();
      fake.on('POST', '/api/auth/login', () => {
        rememberPassword(kc, 'home', {
          origin: ORIGIN,
          username: EMAIL,
          password: 'newer-pw-example',
        });
        return json(status);
      });
      const err = (await rejection(myself(openClient(h.deps, cfg, 'home', guard)))) as CliError;
      expect(err.message).toBe(message);
      expect(err.message).not.toContain('deleted');
      expect(err.hint).toBe('run: facilioo login --profile home');
      expect(err.exitCode).toBe(EXIT.LOGIN);
      for (const text of [
        err.message,
        err.hint ?? '',
        formatError(err),
        formatError(err, { debug: true }),
      ]) {
        expect(text).not.toContain('newer-pw-example');
        expect(text).not.toContain(PASSWORD);
        expect(text).not.toContain(EMAIL);
      }
      expect(rememberedPassword(kc, 'home', { origin: ORIGIN, username: EMAIL })?.password).toBe(
        'newer-pw-example',
      );
    },
  );

  it('is never tried a second time: not by the same client, not by a new one', async () => {
    const { fake, h, guard } = await setup();
    const client = openClient(h.deps, cfg, 'home', guard);
    await rejection(myself(client));
    expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await rejection(myself(openClient(h.deps, cfg, 'home', guard)))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('does not put the password or the e-mail address in anything the user sees', async () => {
    const { h, guard } = await setup();
    const err = (await rejection(myself(openClient(h.deps, cfg, 'home', guard)))) as CliError;
    for (const text of [
      err.message,
      err.hint ?? '',
      formatError(err),
      formatError(err, { debug: true }),
    ]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain('example.com');
    }
  });

  it('still reports the refusal when the password cannot be deleted, and says so', async () => {
    const { fake, h, kc, guard } = await setup();
    const deps = withStuckDelete(h, 'home');
    const client = openClient(deps, cfg, 'home', guard);
    const err = (await rejection(myself(client))) as CliError;
    expect(err).toBeInstanceOf(CliError);
    expect(err.exitCode).toBe(EXIT.LOGIN);
    expect(err.message).toMatch(/refused/);
    expect(err.message).toMatch(/could not be deleted/);
    expect(err.hint).toContain('facilioo-cli');
    expect(err.hint).toContain('home/password');
    for (const text of [err.message, err.hint ?? '', formatError(err)]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(EMAIL);
    }
    expect(kc.get('home', 'password')).toBeDefined(); // still there: that is what the message is about
    // But this process does not send it again.
    expect(await rejection(myself(client))).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('is not sent again by the next client of the process either, when it could not be deleted', async () => {
    // The MCP server's McpSession keeps one client per (profile, username, baseUrl), but every new client starts with
    // nothing remembered: what outlasts a client is the guard.
    const { fake, h, guard } = await setup();
    const deps = withStuckDelete(h, 'home');
    await rejection(myself(openClient(deps, cfg, 'home', guard)));
    for (let call = 0; call < 3; call++) {
      expect(await rejection(myself(openClient(deps, cfg, 'home', guard)))).toMatchObject({
        code: 'AUTH_REQUIRED',
      });
    }
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('shares the refusals of the process between clients that were not given a guard of their own', async () => {
    const { fake, h } = await setup();
    const deps = withStuckDelete(h, 'home');
    await rejection(myself(openClient(deps, cfg, 'home')));
    expect(await rejection(myself(openClient(deps, cfg, 'home')))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });

  it('tries a password that is remembered again, even the same one: it has a new salt', async () => {
    const { fake, h, kc, guard } = await setup();
    const deps = withStuckDelete(h, 'home');
    await rejection(myself(openClient(deps, cfg, 'home', guard)));
    expect(await rejection(myself(openClient(deps, cfg, 'home', guard)))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    // `facilioo login --remember` again, with whatever the person types.
    rememberPassword(kc, 'home', { origin: ORIGIN, username: EMAIL, password: PASSWORD });
    const e = await rejection(myself(openClient(deps, cfg, 'home', guard)));
    expect(e).toBeInstanceOf(CliError); // refused again
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(2);
  });

  it('tries a different password that is remembered later and logs in with it', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', (_req, _body, call) => (call === 1 ? json(400) : loginOk()));
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'first-password' });
    const guard = createReloginGuard();
    const deps = withStuckDelete(h, 'home');
    await rejection(myself(openClient(deps, cfg, 'home', guard)));
    expect(await rejection(myself(openClient(deps, cfg, 'home', guard)))).toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    rememberPassword(kc, 'home', { origin: ORIGIN, username: EMAIL, password: 'second-password' });
    expect((await myself(openClient(deps, cfg, 'home', guard))).id).toBe(55);
    const logins = fake.callsTo('POST', '/api/auth/login');
    expect(logins).toHaveLength(2);
    expect(logins[0]?.body).toMatchObject({ password: 'first-password' });
    expect(logins[1]?.body).toMatchObject({ password: 'second-password' });
  });

  it('keys the refusal to the profile: the same password of another profile is still tried', async () => {
    const { fake, h, kc, guard } = await setup();
    const both = ConfigZ.parse({
      profiles: { home: { username: EMAIL }, work: { username: 'w@example.com' } },
    });
    await seed(h, { profile: 'work', username: 'w@example.com', password: PASSWORD });
    await rejection(myself(openClient(h.deps, both, 'home', guard)));
    const e = await rejection(myself(openClient(h.deps, both, 'work', guard)));
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).hint).toBe('run: facilioo login --profile work');
    const logins = fake.callsTo('POST', '/api/auth/login');
    expect(logins).toHaveLength(2);
    expect(logins[1]?.body).toMatchObject({ email: 'w@example.com', password: PASSWORD });
    expect(kc.get('home', 'password')).toBeUndefined();
  });

  it('remembers the refusal as a SHA-256 of the profile, the salt and the password, never as the password', async () => {
    const { h, kc, guard } = await setup();
    const salt = JSON.parse(kc.get('home', 'password')!).salt as string;
    await rejection(myself(openClient(h.deps, cfg, 'home', guard)));
    expect([...guard.refused]).toEqual([
      createHash('sha256').update(`home\0${salt}\0${PASSWORD}`).digest('hex'),
    ]);
    expect(JSON.stringify([...guard.refused])).not.toContain(PASSWORD);
  });

  it('is reported by a command as exit 1 with a message and a hint on stderr', async () => {
    const { fake, h, kc } = await setup();
    const run = await runProbe(h, 'probe');
    expect(run.exit).toBe(1);
    expect(run.text).toMatch(
      /^error: the remembered password was refused, so it has been deleted\n/,
    );
    expect(run.text).toContain('hint: run: facilioo login --profile home');
    expect(run.text).not.toContain(PASSWORD);
    expect(run.text).not.toContain(EMAIL);
    expect(kc.get('home', 'password')).toBeUndefined();
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });
});

describe('when the OS keychain fails', () => {
  function lockedEntry(): EntryConstructor {
    class Locked {
      getPassword(): string | null {
        throw Object.assign(new Error('Platform secure storage failure: locked'), {
          code: 'NoStorageAccess',
        });
      }
      setPassword(): void {}
      deleteCredential(): boolean {
        return false;
      }
    }
    return Locked as unknown as EntryConstructor;
  }

  it('shows a locked keychain as exit 10 with a hint, before any request is sent', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    configured(h);
    h.deps.keyring = lockedEntry;
    const run = await runProbe(h, 'probe');
    expect(run.exit).toBe(EXIT.BUG);
    expect(run.error).toBeInstanceOf(CliError);
    expect(run.text).toMatch(/^error: could not read "home\/tokens" in the OS keychain\n/);
    expect(run.text).toMatch(/hint: unlock the OS keychain/);
    expect(run.text).not.toContain('Platform secure storage failure');
    expect(fake.calls).toHaveLength(0);
  });

  it('shows a keychain that cannot store the tokens of a new login as the CliError, never as success', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', json(401))
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', loginOk());
    const h = harness({ fetch: fake.fetch });
    configured(h);
    await seed(h, { tokens: EXPIRED, password: 'pw-example' });
    const Real = h.keyring.Entry;
    // Readable (it holds the expired tokens and the password) but not writable.
    class ReadOnly {
      private readonly inner: InstanceType<EntryConstructor>;
      constructor(service: string, account: string) {
        this.inner = new Real(service, account);
      }
      getPassword() {
        return this.inner.getPassword();
      }
      setPassword(): void {
        throw new Error('access denied');
      }
      deleteCredential() {
        return this.inner.deleteCredential();
      }
    }
    h.deps.keyring = () => ReadOnly as unknown as EntryConstructor;
    const e = await rejection(myself(openClient(h.deps, cfg, 'home')));
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).message).toMatch(/could not save "home\/tokens" in the OS keychain/);
    expect(exitCodeFor(e)).toBe(EXIT.BUG);
    expect(formatError(e)).not.toContain('access denied');
  });
});

describe('a login whose old chunks cannot be removed from the keychain', () => {
  const OLD_ACCESS = 'A'.repeat(1500); // long enough to be stored in chunks
  const NEW_ACCESS = 'B'.repeat(1500);
  const chunkAccount = (account: string) => /__[ab]\d+$/.test(account);

  async function setup() {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === `Bearer ${NEW_ACCESS}`
          ? json(200, { id: 55 })
          : json(401),
      )
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', loginOk(NEW_ACCESS));
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, {
      tokens: { ...EXPIRED, accessToken: OLD_ACCESS },
      password: 'pw-example',
    });
    return { fake, h, kc, deps: wrapKeyring(h, { failDelete: chunkAccount }) };
  }

  it('succeeds with AuthManager.login, and the new tokens are the ones that are stored', async () => {
    const { fake, kc, deps } = await setup();
    const client = new FaciliooClient({
      fetch: fake.fetch,
      now: deps.now,
      tokenStore: new KeychainTokenStore(new Keychain(deps.keyring), 'home', ORIGIN),
    });
    await expect(
      client.auth.login({ email: EMAIL, password: 'pw-example' }),
    ).resolves.toBeDefined();
    expect(await client.auth.accessToken()).toBe(NEW_ACCESS);
    expect(await new KeychainTokenStore(kc, 'home', ORIGIN).load()).toMatchObject({
      accessToken: NEW_ACCESS,
    });
  });

  it('lets the re-login of a command carry on', async () => {
    const { fake, deps } = await setup();
    expect((await myself(openClient(deps, cfg, 'home'))).id).toBe(55);
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
  });
});

describe('a refresh that collides with another process that is saving its tokens', () => {
  const OLD_ACCESS = 'A'.repeat(1500); // long enough to be stored in chunks
  const NEW_ACCESS = 'B'.repeat(1500);

  /** Process B (the client under test) is refused its refresh, because process A redeemed the token and saves a new pair. */
  async function collide(at: number | undefined) {
    let armed = false;
    let calls = 0;
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === `Bearer ${NEW_ACCESS}`
          ? json(200, { id: 55 })
          : json(401),
      )
      .on('POST', '/api/auth/refresh', () => {
        armed = true;
        return json(401);
      });
    const h = harness({ fetch: fake.fetch });
    const direct = h.keyring.Entry;
    const kc = await seed(h, { tokens: { ...LIVE, accessToken: OLD_ACCESS, refreshToken: 'R1' } });
    const processA = async () =>
      new KeychainTokenStore(new Keychain(() => direct), 'home', ORIGIN).save({
        ...LIVE,
        accessToken: NEW_ACCESS,
        refreshToken: 'R2',
      });
    // Process A's save is inserted before the `at`-th keychain read that B makes after the refresh was refused.
    class WatchedForB {
      private readonly inner: InstanceType<EntryConstructor>;
      constructor(service: string, account: string) {
        this.inner = new direct(service, account);
      }
      getPassword() {
        if (armed && ++calls === at) {
          armed = false;
          // The save is synchronous inside: store.save() resolves at once.
          void processA();
        }
        return this.inner.getPassword();
      }
      setPassword(value: string) {
        this.inner.setPassword(value);
      }
      deleteCredential() {
        return this.inner.deleteCredential();
      }
    }
    h.deps.keyring = () => WatchedForB as unknown as EntryConstructor;
    const result = await myself(openClient(h.deps, cfg, 'home')).then(
      (p) => `ok ${p.id}`,
      (e: unknown) => `error ${(e as { code?: string }).code ?? (e as Error).message}`,
    );
    return { fake, kc, result, processA };
  }

  it.each([1, 2, 3])(
    'succeeds when the other save lands before read %i of the reload',
    async (at) => {
      const { fake, kc, result } = await collide(at);
      expect(result).toBe('ok 55');
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
      expect(JSON.parse(kc.get('home', 'tokens')!)).toMatchObject({
        refreshToken: 'R2',
        accessToken: NEW_ACCESS,
      });
    },
  );

  it("fails with a request to log in, and leaves the other process's tokens whole, when its save lands only after the reload", async () => {
    const { kc, result, processA } = await collide(undefined);
    expect(result).toBe('error AUTH_REQUIRED');
    expect(JSON.parse(kc.get('home', 'tokens')!)).toMatchObject({ refreshToken: 'R1' }); // nothing was cleared or damaged
    await processA();
    expect(JSON.parse(kc.get('home', 'tokens')!)).toMatchObject({ refreshToken: 'R2' });
  });
});

describe('the keychain service', () => {
  it('is the one the secrets are filed under', () => {
    expect(KEYRING_SERVICE).toBe('facilioo-cli');
  });
});
