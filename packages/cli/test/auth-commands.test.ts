import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUTH_SESSION, FakeApi, json } from '../../client/test/helpers.js';
import { configPath, loadConfig } from '../src/config.js';
import type { EntryConstructor } from '../src/deps.js';
import {
  hasRememberedPassword,
  Keychain,
  KeychainTokenStore,
  rememberedPassword,
  rememberPassword,
} from '../src/keychain.js';
import { fakeTty, harness, type Harness } from './harness.js';
import { configured, EMAIL, EXPIRED, LIVE, ORIGIN, seed } from './session-helpers.js';

const PW = 'pw-example';

const LOGIN_OK = {
  accessToken: 'a1',
  refreshToken: AUTH_SESSION('r1', '2027-01-19T00:00:00Z'),
  account: { id: 7, email: EMAIL, fullName: 'Erika Mustermann' },
  party: { id: 55, fullName: 'Erika Mustermann' },
};

const portal = () =>
  new FakeApi()
    .on('POST', '/api/auth/login', LOGIN_OK)
    .on('GET', '/api/accounts/myself', {
      id: 7,
      email: EMAIL,
      fullName: 'Erika Mustermann',
      partyId: 55,
    })
    .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
    .on('POST', '/api/auth/logout', {});

const keychainOf = (h: Harness) => new Keychain(() => h.keyring.Entry);
const configDirOf = (h: Harness) => h.deps.env.FACILIOO_CONFIG_DIR!;
const tokensOf = (h: Harness, profile: string, origin = ORIGIN) =>
  new KeychainTokenStore(keychainOf(h), profile, origin).load();
const snapshot = (h: Harness) => new Map(h.keyring.store);

/** The text of the config file, or '' when there is none. */
const configText = (h: Harness) =>
  existsSync(configPath(configDirOf(h))) ? readFileSync(configPath(configDirOf(h)), 'utf8') : '';

/** Everything a person or a log could see: what the command printed and what it saved in the config. */
const visible = (h: Harness) => `${h.out()}\n${h.err()}\n${configText(h)}`;

/** Makes the keychain of the harness fail for the secrets that a rule names (by account, e.g. `default/password`). */
function failKeychain(
  h: Harness,
  rules: {
    get?: (account: string) => boolean;
    set?: (account: string) => boolean;
    delete?: (account: string) => boolean;
    /** Called after every successful read, with the number of the read of that account (1, 2, ...). */
    afterGet?: (account: string, nth: number) => void;
  },
): void {
  const Real = h.keyring.Entry;
  const reads = new Map<string, number>();
  class Failing {
    private readonly inner: InstanceType<EntryConstructor>;
    constructor(
      service: string,
      private readonly account: string,
    ) {
      this.inner = new Real(service, account);
    }
    getPassword() {
      if (rules.get?.(this.account)) throw new Error(`keychain locked (${PW})`);
      const value = this.inner.getPassword();
      const nth = (reads.get(this.account) ?? 0) + 1;
      reads.set(this.account, nth);
      rules.afterGet?.(this.account, nth);
      return value;
    }
    setPassword(value: string) {
      if (rules.set?.(this.account)) throw new Error(`keychain locked (${PW})`);
      this.inner.setPassword(value);
    }
    deleteCredential() {
      if (rules.delete?.(this.account)) throw new Error(`keychain locked (${PW})`);
      return this.inner.deleteCredential();
    }
  }
  h.deps.keyring = () => Failing as unknown as EntryConstructor;
}

/** Changes the config file as another process would: read it, change it, write it back. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function editConfig(h: Harness, edit: (config: Record<string, any>) => void): void {
  const path = configPath(configDirOf(h));
  const config = JSON.parse(readFileSync(path, 'utf8'));
  edit(config);
  writeFileSync(path, JSON.stringify(config));
}

/** A portal whose login answers (successfully) only after `during` has run: the time in which others change things. */
const portalWhileLogin = (during: () => void) =>
  portal().on('POST', '/api/auth/login', () => {
    during();
    return json(200, LOGIN_OK);
  });

describe('login', () => {
  it('logs in with --password-stdin, stores the session and creates the default profile', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
    expect(await h.run('login', '--username', EMAIL, '--password-stdin')).toBe(0);
    expect(fake.calls[0]?.body).toMatchObject({ email: EMAIL, password: PW });
    const config = loadConfig(configDirOf(h));
    expect(config.defaultProfile).toBe('default');
    expect(config.profiles.default?.username).toBe(EMAIL);
    expect(config.profiles.default?.baseUrl).toBeUndefined();
    expect(await tokensOf(h, 'default')).toMatchObject({
      accessToken: 'a1',
      refreshToken: 'r1',
      accountId: 7,
    });
    expect(hasRememberedPassword(keychainOf(h), 'default')).toBe(false);
    expect(h.out()).toContain('Erika Mustermann');
    expect(h.out()).not.toContain('kept in the OS keychain');
    expect(visible(h)).not.toContain(PW);
    expect([...h.keyring.store.values()].join('\n')).not.toContain(PW);
  });

  it('prints the result as JSON, without the password', async () => {
    const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
    expect(await h.run('--json', 'login', '--username', EMAIL, '--password-stdin')).toBe(0);
    expect(JSON.parse(h.out())).toEqual({
      profile: 'default',
      account: { id: 7, email: EMAIL, fullName: 'Erika Mustermann' },
      party: { id: 55, fullName: 'Erika Mustermann' },
      passwordRemembered: false,
      passwordForgotten: false,
    });
  });

  it('uses --profile and remembers the password only with --remember, and only after the login succeeded', async () => {
    const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
    expect(
      await h.run(
        '--json',
        '--profile',
        'home',
        'login',
        '--username',
        EMAIL,
        '--password-stdin',
        '--remember',
      ),
    ).toBe(0);
    expect(JSON.parse(h.out()).passwordRemembered).toBe(true);
    expect(
      rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: EMAIL })?.password,
    ).toBe(PW);
    // bound to the portal and the account
    expect(
      rememberedPassword(keychainOf(h), 'home', { origin: 'https://stage.test', username: EMAIL }),
    ).toBeUndefined();
    expect(
      rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: 'other@example.com' }),
    ).toBeUndefined();
    expect(h.out()).not.toContain(PW);
    expect(h.err()).not.toContain(PW);
    expect(configText(h)).not.toContain(PW);
  });

  it('exits 1 on a refused password and stores nothing, not even the profile', async () => {
    const fake = new FakeApi().on('POST', '/api/auth/login', json(400));
    const h = harness({ fetch: fake.fetch, stdin: 'bad-pw-example\n' });
    expect(await h.run('login', '--username', EMAIL, '--password-stdin', '--remember')).toBe(1);
    expect(h.err()).toContain('login refused');
    expect(h.keyring.store.size).toBe(0);
    expect(loadConfig(configDirOf(h)).profiles).toEqual({});
    expect(visible(h)).not.toContain('bad-pw-example');
  });

  it('refuses to prompt when stdin is not a terminal, and sends nothing', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch });
    expect(await h.run('login', '--username', EMAIL)).toBe(4);
    expect(h.err()).toContain('--password-stdin');
    expect(fake.calls).toHaveLength(0);
  });

  it('tells how to pipe the password in, and in Git Bash how to get a terminal', async () => {
    const h = harness({ fetch: portal().fetch });
    expect(await h.run('login', '--username', EMAIL)).toBe(4);
    expect(h.err()).toContain('<password manager> | facilioo login --password-stdin');
    expect(h.err()).not.toContain('winpty');
    const gitBash = harness({ fetch: portal().fetch });
    gitBash.deps.env.MSYSTEM = 'MINGW64'; // the harness platform is win32
    expect(await gitBash.run('login', '--username', EMAIL)).toBe(4);
    expect(gitBash.err()).toContain('winpty facilioo login');
  });

  it('needs a username the first time', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: 'x\n' });
    expect(await h.run('login', '--password-stdin')).toBe(4);
    expect(h.err()).toContain('--username');
    expect(await h.run('login', '--username', '  ', '--password-stdin')).toBe(4);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an empty password without sending anything', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: '\n' });
    expect(await h.run('login', '--username', EMAIL, '--password-stdin')).toBe(4);
    expect(h.err()).toContain('empty');
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['a separate argument', ['--password', PW]],
    ['a "=" argument', [`--password=${PW}`]],
  ])(
    'never accepts the password as an argument (%s), and does not print it back',
    async (_name, args) => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch, stdin: 'other\n' });
      expect(await h.run('login', '--username', EMAIL, ...args)).toBe(4);
      expect(h.err()).toContain('--password-stdin');
      expect(visible(h)).not.toContain(PW);
      expect(fake.calls).toHaveLength(0);
      expect(h.keyring.store.size).toBe(0);
    },
  );

  it.each([
    ['after the command', ['login', '--profile', 'Home', '--username', EMAIL, '--password-stdin']],
    ['before the command', ['--profile', 'Home', 'login', '--username', EMAIL, '--password-stdin']],
  ])(
    'refuses an uppercase profile name (%s) with exit 4 and the lowercase hint, before anything is sent or stored',
    async (_where, args) => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
      expect(await h.run(...args)).toBe(4);
      expect(h.err()).toContain('invalid profile name: Home');
      expect(h.err()).toContain('hint: profile names are lowercase');
      expect(fake.calls).toHaveLength(0);
      expect(h.keyring.store.size).toBe(0);
      expect(existsSync(configPath(configDirOf(h)))).toBe(false);
      expect(visible(h)).not.toContain(PW);
    },
  );

  it.each([
    ['a mistyped long option', ['login', '--pass=hunter2']],
    ['a flag with a value attached', ['login', '--password-stdin=hunter2']],
    ['a short option with its value attached', ['login', '-phunter2']],
    ['a long option in another case', ['login', '--Password=hunter2']],
    ['an option before the command', ['--password=hunter2', 'login']],
  ])(
    'does not print back a password that was typed into an option it cannot read (%s)',
    async (_name, args) => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch, stdin: 'other\n' });
      expect(await h.run(...args)).toBe(4);
      expect(h.err()).toContain('unknown option');
      expect(visible(h)).not.toContain('hunter2');
      expect(fake.calls).toHaveLength(0);
      expect(h.keyring.store.size).toBe(0);
    },
  );

  it('asks for the password on the terminal without echoing it, and keeps stdout clean', async () => {
    const tty = fakeTty();
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: tty });
    const run = h.run('--json', 'login', '--username', EMAIL);
    await tty.type('pw-', 'exam', 'ple', '\r');
    expect(await run).toBe(0);
    expect(fake.calls[0]?.body).toMatchObject({ email: EMAIL, password: PW });
    expect(h.err()).toBe(`Password for ${EMAIL}: \n`);
    expect(JSON.parse(h.out()).profile).toBe('default'); // stdout is the JSON and nothing else
    expect(visible(h)).not.toContain(PW);
    expect(tty.rawModes).toEqual([true, false]);
  });

  it('does not echo the password on --password-stdin at a terminal either: it asks, hidden', async () => {
    const tty = fakeTty();
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: tty });
    const run = h.run('login', '--username', EMAIL, '--password-stdin');
    await tty.type(PW, '\r');
    expect(await run).toBe(0);
    expect(fake.calls[0]?.body).toMatchObject({ password: PW });
    expect(h.err()).toContain(`Password for ${EMAIL}:`);
  });

  it('can be cancelled with Ctrl+C: exit 4, nothing sent, nothing stored, the terminal restored', async () => {
    const tty = fakeTty();
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: tty });
    const run = h.run('login', '--username', EMAIL);
    await tty.type('half', '\u0003');
    expect(await run).toBe(4);
    expect(h.err()).toContain('cancelled');
    expect(h.err()).not.toContain('half');
    expect(fake.calls).toHaveLength(0);
    expect(h.keyring.store.size).toBe(0);
    expect(tty.rawModes.at(-1)).toBe(false);
  });

  it('refuses a base URL that is not https (or localhost), before anything is sent, and does not repeat it', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
    expect(
      await h.run(
        'login',
        '--username',
        EMAIL,
        '--password-stdin',
        '--base-url',
        'http://portal.example.org',
      ),
    ).toBe(4);
    expect(h.err()).toContain('--base-url');
    expect(h.err()).toContain('https');
    expect(h.err()).not.toContain('portal.example.org');
    expect(fake.calls).toHaveLength(0);
    expect(
      await h.run(
        'login',
        '--username',
        EMAIL,
        '--password-stdin',
        '--base-url',
        'https://user:pw@portal.example.org',
      ),
    ).toBe(4);
    expect(h.err()).not.toContain('pw@');
  });

  it('logs in at another portal with --base-url: the session is bound to it, and so is the password', async () => {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
    expect(
      await h.run(
        'login',
        '--username',
        EMAIL,
        '--password-stdin',
        '--remember',
        '--base-url',
        'https://stage.test',
      ),
    ).toBe(0);
    expect(fake.calls[0]?.url.host).toBe('stage.test');
    expect(loadConfig(configDirOf(h)).profiles.default?.baseUrl).toBe('https://stage.test');
    expect(await tokensOf(h, 'default', 'https://stage.test')).toMatchObject({ accessToken: 'a1' });
    expect(await tokensOf(h, 'default')).toBeNull(); // not the session of the default portal
    expect(
      rememberedPassword(keychainOf(h), 'default', {
        origin: 'https://stage.test',
        username: EMAIL,
      })?.password,
    ).toBe(PW);
  });

  describe('the config that login saves', () => {
    it('keeps what another process changed in the config while the login was running, and applies only its own change', async () => {
      const h = harness({
        fetch: portalWhileLogin(() =>
          editConfig(h, (c) => {
            c.profiles.work = { username: 'work@example.com' }; // `facilioo login --profile work` in another terminal
            c.inbox = { home: '2026-12-01T00:00:00Z' }; // an inbox run
            c.sync = { out: 'D:\\Docs' }; // a `config set`
            c.defaultProfile = 'work';
            c.futureThing = { a: 1 };
          }),
        ).fetch,
        stdin: `${PW}\n`,
      });
      configured(h);
      expect(
        await h.run('login', '--username', 'someone.else@example.com', '--password-stdin'),
      ).toBe(0);
      const config = JSON.parse(configText(h));
      expect(config.profiles.home.username).toBe('someone.else@example.com');
      expect(config.profiles.work).toEqual({ username: 'work@example.com' });
      expect(config.inbox).toEqual({ home: '2026-12-01T00:00:00Z' });
      expect(config.sync).toEqual({ out: 'D:\\Docs' });
      expect(config.defaultProfile).toBe('work'); // not taken over
      expect(config.futureThing).toEqual({ a: 1 });
    });

    it('makes the first profile the default, also when the config was written meanwhile', async () => {
      const h = harness({
        fetch: portalWhileLogin(() => {
          mkdirSync(configDirOf(h), { recursive: true }); // there was no config yet: another process makes the first one
          writeFileSync(
            configPath(configDirOf(h)),
            JSON.stringify({ version: 1, sync: { out: 'D:\\Docs' } }),
          );
        }).fetch,
        stdin: `${PW}\n`,
      });
      expect(await h.run('login', '--username', EMAIL, '--password-stdin')).toBe(0);
      const config = loadConfig(configDirOf(h));
      expect(config.defaultProfile).toBe('default');
      expect(config.sync.out).toBe('D:\\Docs');
    });

    it('saves the base URL that the login used, so that the config matches the portal the session is bound to', async () => {
      // used: the default portal, while another process set a base URL in the meantime
      const h = harness({
        fetch: portalWhileLogin(() =>
          editConfig(h, (c) => void (c.profiles.home.baseUrl = 'https://other.test')),
        ).fetch,
        stdin: `${PW}\n`,
      });
      configured(h);
      expect(await h.run('login', '--password-stdin')).toBe(0);
      expect(loadConfig(configDirOf(h)).profiles.home?.baseUrl).toBeUndefined();
      expect(await tokensOf(h, 'home')).not.toBeNull(); // bound to the default portal, like the config says now
      // used: the one that --base-url named, while another process set another one
      const g = harness({
        fetch: portalWhileLogin(() =>
          editConfig(g, (c) => void (c.profiles.home.baseUrl = 'https://other.test')),
        ).fetch,
        stdin: `${PW}\n`,
      });
      configured(g);
      expect(await g.run('login', '--password-stdin', '--base-url', 'https://stage.test')).toBe(0);
      expect(loadConfig(configDirOf(g)).profiles.home?.baseUrl).toBe('https://stage.test');
      expect(await tokensOf(g, 'home', 'https://stage.test')).not.toBeNull();
      // used: the stored one, which stays
      const k = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(k, {
        profiles: { home: { username: EMAIL, baseUrl: 'http://localhost:8080' } },
        defaultProfile: 'home',
      });
      expect(await k.run('login', '--password-stdin')).toBe(0);
      expect(loadConfig(configDirOf(k)).profiles.home?.baseUrl).toBe('http://localhost:8080');
    });

    it('says that the login worked when the config cannot be read or saved afterwards', async () => {
      const h = harness({
        fetch: portalWhileLogin(() => writeFileSync(configPath(configDirOf(h)), 'this is not json'))
          .fetch,
        stdin: `${PW}\n`,
      });
      configured(h);
      expect(await h.run('login', '--password-stdin')).toBe(10);
      expect(h.err()).toContain('you are logged in, but cannot read');
      expect(await tokensOf(h, 'home')).toMatchObject({ accessToken: 'a1' });
      expect(visible(h)).not.toContain(PW);
    });

    it('says so too when a change made meanwhile makes the config one that cannot be saved', async () => {
      const h = harness({
        fetch: portalWhileLogin(() => editConfig(h, (c) => void (c.profiles.Work = {}))).fetch, // loadConfig refuses an uppercase profile
        stdin: `${PW}\n`,
      });
      configured(h);
      expect(await h.run('login', '--password-stdin')).toBe(10);
      expect(h.err()).toContain('you are logged in, but');
      expect(await tokensOf(h, 'home')).toMatchObject({ accessToken: 'a1' });
    });
  });

  describe('which profile it logs in to', () => {
    it('refuses to guess when there are several profiles and none is the default, like the other commands', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
      configured(h, { profiles: { a: { username: EMAIL }, b: { username: EMAIL } } });
      expect(await h.run('login', '--password-stdin')).toBe(4);
      expect(h.err()).toContain('several profiles exist (a, b) and none is the default');
      expect(h.err()).toContain('--profile');
      expect(fake.calls).toHaveLength(0);
      expect(Object.keys(loadConfig(configDirOf(h)).profiles)).toEqual(['a', 'b']); // no "default" was made
    });

    it.each([
      ['the single profile', { profiles: { only: { username: EMAIL } } }, [], undefined, 'only'],
      [
        'the default profile',
        { profiles: { a: { username: EMAIL }, b: { username: EMAIL } }, defaultProfile: 'b' },
        [],
        undefined,
        'b',
      ],
      [
        'the profile of the flag',
        { profiles: { a: { username: EMAIL }, b: { username: EMAIL } } },
        ['--profile', 'a'],
        undefined,
        'a',
      ],
      [
        'the profile of the environment',
        { profiles: { a: { username: EMAIL }, b: { username: EMAIL } } },
        [],
        'b',
        'b',
      ],
      [
        'a new profile that the flag names',
        { profiles: { a: { username: EMAIL } } },
        ['--profile', 'fresh'],
        undefined,
        'fresh',
      ],
      ['the first profile, called default', undefined, [], undefined, 'default'],
    ] as [string, Record<string, unknown> | undefined, string[], string | undefined, string][])(
      'logs in to %s',
      async (_name, config, flags, env, expected) => {
        const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
        if (config) configured(h, config);
        if (env) h.deps.env.FACILIOO_PROFILE = env;
        expect(
          await h.run('--json', ...flags, 'login', '--username', EMAIL, '--password-stdin'),
        ).toBe(0);
        expect(JSON.parse(h.out()).profile).toBe(expected);
      },
    );
  });

  describe('what is kept and what is deleted', () => {
    it('deletes nothing before the new login has succeeded', async () => {
      const fake = new FakeApi().on('POST', '/api/auth/login', json(400));
      const h = harness({ fetch: fake.fetch, stdin: 'wrong-pw-example\n' });
      configured(h);
      await seed(h, { tokens: LIVE, password: 'old-pw-example' });
      const before = snapshot(h);
      // another account, and another portal at the same time
      expect(
        await h.run(
          'login',
          '--username',
          'someone.else@example.com',
          '--password-stdin',
          '--base-url',
          'https://stage.test',
        ),
      ).toBe(1);
      expect(snapshot(h)).toEqual(before);
      expect(loadConfig(configDirOf(h)).profiles.home?.username).toBe(EMAIL); // the config as well
    });

    it('does not clear the session after a successful login as another account: the login replaced it', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: LIVE });
      expect(
        await h.run('login', '--username', 'someone.else@example.com', '--password-stdin'),
      ).toBe(0);
      expect(await tokensOf(h, 'home')).toMatchObject({ accessToken: 'a1', refreshToken: 'r1' }); // the new session, not the old one
      expect(loadConfig(configDirOf(h)).profiles.home?.username).toBe('someone.else@example.com');
    });

    it('reuses the remembered password of this portal and account, and keeps it', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: PW });
      expect(await h.run('--json', 'login')).toBe(0); // no flags, no stdin: it needs no input
      expect(fake.calls[0]?.body).toMatchObject({ email: EMAIL, password: PW });
      expect(JSON.parse(h.out()).passwordRemembered).toBe(true);
      expect(
        rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: EMAIL })?.password,
      ).toBe(PW);
      expect(visible(h)).not.toContain(PW);
    });

    it('reuses it when the user name differs only in case', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: PW });
      expect(await h.run('login', '--username', 'OWNER@EXAMPLE.COM')).toBe(0);
      expect(fake.calls[0]?.body).toMatchObject({ email: 'OWNER@EXAMPLE.COM', password: PW });
    });

    it.each([
      ['another account', { username: 'someone.else@example.com' }],
      ['another portal', { origin: 'https://stage.test' }],
    ])(
      'does not reuse a remembered password that belongs to %s: it asks (here: refuses to, without a terminal)',
      async (_name, binding) => {
        const fake = portal();
        const h = harness({ fetch: fake.fetch });
        configured(h);
        await seed(h, { tokens: null, password: PW, ...binding });
        const before = snapshot(h);
        expect(await h.run('login')).toBe(4);
        expect(fake.calls).toHaveLength(0);
        expect(snapshot(h)).toEqual(before);
      },
    );

    it('forgets a reused password that the portal refuses, and rethrows the refusal', async () => {
      const fake = new FakeApi().on('POST', '/api/auth/login', json(401));
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      expect(await h.run('login')).toBe(1);
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
      expect(h.err()).toContain('login refused');
      expect(h.err()).toContain('has been deleted');
      expect(hasRememberedPassword(keychainOf(h), 'home')).toBe(false);
      expect(visible(h)).not.toContain('old-pw-example');
      // the next login asks again: it has nothing to try
      expect(await h.run('login')).toBe(4);
      expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(1);
    });

    it('does not forget a typed password that is refused, nor the remembered one', async () => {
      const fake = new FakeApi().on('POST', '/api/auth/login', json(401));
      const h = harness({ fetch: fake.fetch, stdin: 'typed-pw-example\n' });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      expect(await h.run('login', '--password-stdin')).toBe(1);
      expect(
        rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: EMAIL })?.password,
      ).toBe('old-pw-example');
    });

    it('keeps the refusal when the refused password cannot be deleted, and says so in the hint', async () => {
      const fake = new FakeApi().on('POST', '/api/auth/login', json(401));
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      failKeychain(h, { delete: (account) => account === 'home/password' });
      expect(await h.run('login')).toBe(1); // the refusal's exit code, not the keychain's 10
      expect(h.err()).toContain('login refused');
      expect(h.err()).toContain('could not be deleted');
      expect(h.err()).toContain('"home/password"');
      expect(h.err()).not.toContain('keychain locked');
      expect(visible(h)).not.toContain('old-pw-example');
      expect(visible(h)).not.toContain(PW);
    });

    it('keeps the exit code of a refusal that is not a 400/401/403', async () => {
      const fake = new FakeApi().on('POST', '/api/auth/login', json(404));
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: PW });
      expect(await h.run('login')).toBe(3);
      expect(hasRememberedPassword(keychainOf(h), 'home')).toBe(false);
    });

    it('keeps a reused password when the portal is only unreachable or busy', async () => {
      for (const status of [500, 429]) {
        const fake = new FakeApi().on('POST', '/api/auth/login', json(status));
        const h = harness({ fetch: fake.fetch });
        configured(h);
        await seed(h, { tokens: null, password: PW });
        expect(await h.run('login'), String(status)).toBe(2);
        expect(hasRememberedPassword(keychainOf(h), 'home'), String(status)).toBe(true);
      }
    });

    it('replaces an older remembered password with --remember', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      expect(await h.run('login', '--password-stdin', '--remember')).toBe(0);
      expect(
        rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: EMAIL })?.password,
      ).toBe(PW);
    });

    it('forgets a remembered password that differs from the one that just worked (without --remember)', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      expect(await h.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(hasRememberedPassword(keychainOf(h), 'home')).toBe(false);
      expect(JSON.parse(h.out()).passwordRemembered).toBe(false);
    });

    it.each([
      ['another portal', { origin: 'https://stage.test' }],
      ['another account', { username: 'someone.else@example.com' }],
    ])(
      'forgets a remembered password that is bound to %s, even when it is the same text (without --remember)',
      async (_name, binding) => {
        const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
        configured(h);
        await seed(h, { tokens: null, password: PW, ...binding });
        expect(await h.run('login', '--password-stdin')).toBe(0);
        expect(hasRememberedPassword(keychainOf(h), 'home')).toBe(false);
      },
    );

    it('keeps a remembered password that is the one that just worked, however it was given (without --remember)', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: PW });
      expect(await h.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(JSON.parse(h.out()).passwordRemembered).toBe(true);
      expect(
        rememberedPassword(keychainOf(h), 'home', { origin: ORIGIN, username: EMAIL })?.password,
      ).toBe(PW);
    });

    it('leaves an entry that is not a remembered password of this version alone', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      h.keyring.store.set(
        'facilioo-cli|home/password',
        JSON.stringify({ v: 2, something: 'from a later version' }),
      );
      expect(await h.run('login', '--password-stdin')).toBe(0);
      expect(h.keyring.store.get('facilioo-cli|home/password')).toContain('later version');
    });

    it('warns, and still succeeds, when an old remembered password cannot be deleted afterwards', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      failKeychain(h, { delete: (account) => account === 'home/password' });
      expect(await h.run('login', '--password-stdin')).toBe(0);
      expect(h.err()).toContain('warning');
      expect(h.err()).toContain('"home/password"');
      expect(visible(h)).not.toContain('old-pw-example');
      expect(await tokensOf(h, 'home')).toMatchObject({ accessToken: 'a1' });
    });

    it('says that the login worked when only remembering the password failed', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      failKeychain(h, { set: (account) => account === 'default/password' });
      expect(await h.run('login', '--username', EMAIL, '--password-stdin', '--remember')).toBe(10);
      expect(h.err()).toContain('you are logged in');
      expect(h.err()).toContain('"default/password"');
      expect(visible(h)).not.toContain('keychain locked');
      expect(await tokensOf(h, 'default')).toMatchObject({ accessToken: 'a1' });
      expect(loadConfig(configDirOf(h)).profiles.default?.username).toBe(EMAIL);
    });

    it('announces that it deleted an older remembered password, in the text and in JSON', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      expect(await h.run('login', '--password-stdin')).toBe(0);
      expect(h.out()).toContain(
        'The previously remembered password was deleted; pass --remember to keep this one.',
      );
      expect(h.out()).not.toContain('kept in the OS keychain');
      const j = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(j);
      await seed(j, { tokens: null, password: 'old-pw-example' });
      expect(await j.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(JSON.parse(j.out())).toMatchObject({
        passwordRemembered: false,
        passwordForgotten: true,
      });
    });

    it.each([
      ['there was none', async () => undefined, []],
      [
        '--remember replaced it',
        async (h: Harness) => void (await seed(h, { tokens: null, password: 'old-pw-example' })),
        ['--remember'],
      ],
      [
        'it was the password that worked',
        async (h: Harness) => void (await seed(h, { tokens: null, password: PW })),
        [],
      ],
    ])('does not announce a deletion when %s', async (_name, prepare, flags) => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await prepare(h);
      expect(await h.run('--json', 'login', '--password-stdin', ...flags)).toBe(0);
      expect(JSON.parse(h.out()).passwordForgotten).toBe(false);
      h.reset();
      // and in words
      const t = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(t);
      await prepare(t);
      await t.run('login', '--password-stdin', ...flags);
      expect(t.out()).not.toContain('previously remembered');
    });

    it('does not announce a deletion that did not happen', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      await seed(h, { tokens: null, password: 'old-pw-example' });
      failKeychain(h, { delete: (account) => account === 'home/password' });
      expect(await h.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({
        passwordRemembered: false,
        passwordForgotten: false,
      });
      expect(h.err()).toContain('warning');
    });

    it('does not delete a password that was remembered anew while the portal was answering the login', async () => {
      const fake = new FakeApi();
      const h = harness({ fetch: fake.fetch });
      configured(h);
      const kc = await seed(h, { tokens: null, password: 'old-pw-example' });
      fake.on('POST', '/api/auth/login', () => {
        rememberPassword(kc, 'home', {
          origin: ORIGIN,
          username: EMAIL,
          password: 'newer-pw-example',
        }); // another terminal
        return json(401);
      });
      expect(await h.run('login')).toBe(1); // the old one was reused, and refused
      expect(h.err()).toContain('login refused');
      expect(rememberedPassword(kc, 'home', { origin: ORIGIN, username: EMAIL })?.password).toBe(
        'newer-pw-example',
      );
      expect(visible(h)).not.toContain('newer-pw-example');
    });

    it('does not delete a password that was remembered anew between reading it and deleting it, after a login that worked', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      const kc = await seed(h, { tokens: null, password: 'old-pw-example' });
      failKeychain(h, {
        afterGet: (account, nth) => {
          if (account === 'home/password' && nth === 1) {
            rememberPassword(kc, 'home', {
              origin: ORIGIN,
              username: EMAIL,
              password: 'newer-pw-example',
            }); // another terminal
          }
        },
      });
      expect(await h.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({
        passwordRemembered: false,
        passwordForgotten: false,
      });
      expect(rememberedPassword(kc, 'home', { origin: ORIGIN, username: EMAIL })?.password).toBe(
        'newer-pw-example',
      );
    });

    it('is not undone by a keychain that cannot be read after the login worked: it says so and goes on', async () => {
      const h = harness({ fetch: portal().fetch, stdin: `${PW}\n` });
      configured(h);
      failKeychain(h, { get: (account) => account === 'home/password' });
      expect(await h.run('--json', 'login', '--password-stdin')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({
        passwordRemembered: null,
        passwordForgotten: false,
      });
      expect(h.err()).toContain('warning');
      expect(h.err()).toContain('"home/password"');
      expect(visible(h)).not.toContain('keychain locked');
      expect(await tokensOf(h, 'home')).toMatchObject({ accessToken: 'a1' });
    });

    it('stops before it sends anything when the keychain cannot be read', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch });
      configured(h);
      failKeychain(h, { get: () => true });
      expect(await h.run('login')).toBe(10);
      expect(fake.calls).toHaveLength(0);
      expect(h.err()).toContain('OS keychain');
      expect(h.err()).not.toContain('keychain locked');
    });
  });
});

describe('status, whoami, logout, config', () => {
  async function loggedIn(remember = false) {
    const fake = portal();
    const h = harness({ fetch: fake.fetch, stdin: `${PW}\n` });
    expect(
      await h.run(
        'login',
        '--username',
        EMAIL,
        '--password-stdin',
        ...(remember ? ['--remember'] : []),
      ),
    ).toBe(0);
    h.reset();
    return { h, fake };
  }

  describe('status', () => {
    it('lists profiles with session state as JSON', async () => {
      const { h } = await loggedIn(true);
      expect(await h.run('--json', 'status')).toBe(0);
      const s = JSON.parse(h.out());
      expect(s.configPath).toBe(configPath(configDirOf(h)));
      expect(s.profiles).toEqual([
        expect.objectContaining({
          name: 'default',
          username: EMAIL,
          session: 'active',
          sessionExpires: '2027-01-19T00:00:00Z',
          passwordRemembered: true,
          passwordUsable: true,
          default: true,
        }),
      ]);
      expect(h.out()).not.toContain(PW);
    });

    it('prints a table', async () => {
      const { h } = await loggedIn(true);
      expect(await h.run('status')).toBe(0);
      expect(h.out()).toContain('default *');
      expect(h.out()).toContain('active until 2027-01-19');
      expect(h.out()).toContain('remembered');
      expect(h.out()).not.toContain(PW);
    });

    it('says what to do when there is no profile, without touching the keychain', async () => {
      const h = harness();
      failKeychain(h, { get: () => true });
      expect(await h.run('status')).toBe(0);
      expect(h.out()).toContain('facilioo login');
      h.reset();
      expect(await h.run('--json', 'status')).toBe(0);
      expect(JSON.parse(h.out()).profiles).toEqual([]);
    });

    it('tells an expired session, no session, and the session of another portal apart', async () => {
      const h = harness();
      configured(h, {
        profiles: { a: { username: EMAIL }, b: { username: EMAIL }, c: { username: EMAIL } },
        defaultProfile: 'a',
      });
      await seed(h, { profile: 'a', tokens: LIVE });
      await seed(h, { profile: 'b', tokens: EXPIRED });
      await seed(h, { profile: 'c', tokens: LIVE, origin: 'https://stage.test' }); // bound to a portal that c does not use
      expect(await h.run('--json', 'status')).toBe(0);
      const sessions = Object.fromEntries(
        JSON.parse(h.out()).profiles.map((p: { name: string; session: string }) => [
          p.name,
          p.session,
        ]),
      );
      expect(sessions).toEqual({ a: 'active', b: 'expired', c: 'none' });
      h.setNow(new Date('2100-01-01T00:00:00Z'));
      h.reset();
      await h.run('--json', 'status');
      expect(JSON.parse(h.out()).profiles[0].session).toBe('expired');
    });

    it('says when a remembered password belongs to another portal or account, which is not used', async () => {
      const h = harness();
      configured(h);
      await seed(h, { password: PW, origin: 'https://stage.test' });
      expect(await h.run('--json', 'status')).toBe(0);
      expect(JSON.parse(h.out()).profiles[0]).toMatchObject({
        passwordRemembered: true,
        passwordUsable: false,
      });
      h.reset();
      expect(await h.run('status')).toBe(0);
      expect(h.out()).toContain('another portal or account');
      expect(h.out()).not.toContain(PW);
    });
  });

  describe('status: which profile is marked, and a keychain that fails', () => {
    const two = { profiles: { a: { username: EMAIL }, b: { username: EMAIL } } };
    const marked = async (h: Harness, ...args: string[]) => {
      expect(await h.run('--json', ...args, 'status')).toBe(0);
      return JSON.parse(h.out())
        .profiles.filter((p: { selected: boolean }) => p.selected)
        .map((p: { name: string }) => p.name);
    };

    it.each([
      ['the only profile', { profiles: { only: { username: EMAIL } } }, [], undefined, ['only']],
      ['the default profile', { ...two, defaultProfile: 'b' }, [], undefined, ['b']],
      [
        'the profile of the flag',
        { ...two, defaultProfile: 'b' },
        ['--profile', 'a'],
        undefined,
        ['a'],
      ],
      ['the profile of FACILIOO_PROFILE', { ...two, defaultProfile: 'a' }, [], 'b', ['b']],
      ['no profile when there are several and no default', two, [], undefined, []],
      [
        'no profile when the flag names one that does not exist',
        two,
        ['--profile', 'ghost'],
        undefined,
        [],
      ],
    ] as [string, Record<string, unknown>, string[], string | undefined, string[]][])(
      'marks %s',
      async (_name, config, flags, env, expected) => {
        const h = harness();
        configured(h, config);
        if (env) h.deps.env.FACILIOO_PROFILE = env;
        expect(await marked(h, ...flags)).toEqual(expected);
      },
    );

    it('puts the star of the table on that profile, not on the default one when another is picked', async () => {
      const h = harness();
      configured(h, { ...two, defaultProfile: 'b' });
      expect(await h.run('--profile', 'a', 'status')).toBe(0);
      expect(h.out()).toMatch(/^a \*\s/m);
      expect(h.out()).toMatch(/^b\s/m);
      h.reset();
      expect(await h.run('--json', '--profile', 'a', 'status')).toBe(0);
      expect(
        JSON.parse(h.out()).profiles.map((p: { name: string; default: boolean }) => [
          p.name,
          p.default,
        ]),
      ).toEqual([
        ['a', false],
        ['b', true], // "default" is still the configured default
      ]);
    });

    it('shows "unknown" for the profile whose keychain entries cannot be read, and goes on with the others', async () => {
      const h = harness();
      configured(h, two);
      await seed(h, { profile: 'a', tokens: LIVE, password: PW });
      await seed(h, { profile: 'b', tokens: LIVE, password: PW });
      failKeychain(h, { get: (account) => account.startsWith('b/') });
      expect(await h.run('--json', 'status')).toBe(0);
      const [a, b] = JSON.parse(h.out()).profiles;
      expect(a).toMatchObject({
        name: 'a',
        session: 'active',
        passwordRemembered: true,
        passwordUsable: true,
      });
      expect(b).toMatchObject({
        name: 'b',
        session: 'unknown',
        sessionExpires: null,
        passwordRemembered: null,
        passwordUsable: null,
      });
      expect(visible(h)).not.toContain('keychain locked');
      h.reset();
      expect(await h.run('status')).toBe(0);
      expect(h.out()).toMatch(/^b\s.*unknown\s+unknown/m);
    });

    it('tells the session from the password when only one of them cannot be read', async () => {
      const h = harness();
      configured(h);
      await seed(h, { tokens: LIVE, password: PW });
      failKeychain(h, { get: (account) => account === 'home/password' });
      expect(await h.run('--json', 'status')).toBe(0);
      expect(JSON.parse(h.out()).profiles[0]).toMatchObject({
        session: 'active',
        passwordRemembered: null,
        passwordUsable: null,
      });
    });
  });

  describe('whoami', () => {
    it('shows the account', async () => {
      const { h } = await loggedIn();
      expect(await h.run('whoami')).toBe(0);
      expect(h.out()).toContain(EMAIL);
      expect(h.out()).toContain('Erika Mustermann');
      expect(h.out()).toContain('55');
    });

    it('prints JSON', async () => {
      const { h } = await loggedIn();
      expect(await h.run('--json', 'whoami')).toBe(0);
      // the same fields as the result of login, and the profile
      expect(JSON.parse(h.out())).toEqual({
        profile: 'default',
        account: { id: 7, email: EMAIL, fullName: 'Erika Mustermann' },
        party: { id: 55, fullName: 'Erika Mustermann' },
      });
    });

    it('asks for a login when there is no session', async () => {
      const fake = new FakeApi()
        .on('GET', '/api/accounts/myself', json(401))
        .on('GET', '/api/parties/myself', json(401));
      const h = harness({ fetch: fake.fetch });
      configured(h);
      expect(await h.run('whoami')).toBe(1);
      expect(h.err()).toContain('facilioo login');
    });
  });

  describe('logout', () => {
    it('clears the tokens, tells the portal, and keeps the remembered password', async () => {
      const { h, fake } = await loggedIn(true);
      expect(await h.run('--json', 'logout')).toBe(0);
      const kc = keychainOf(h);
      expect(kc.get('default', 'tokens')).toBeUndefined();
      expect(hasRememberedPassword(kc, 'default')).toBe(true);
      expect(rememberedPassword(kc, 'default', { origin: ORIGIN, username: EMAIL })?.password).toBe(
        PW,
      );
      const calls = fake.callsTo('POST', '/api/auth/logout');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.body).toEqual({ refreshToken: 'r1', logoutEverywhere: false });
      expect(JSON.parse(h.out())).toEqual({
        profile: 'default',
        serverConfirmed: true,
        passwordKept: true,
        passwordUsable: true,
        wasLoggedIn: true,
      });
    });

    it('says that the kept password is for the next login, not automatic', async () => {
      const { h } = await loggedIn(true);
      expect(await h.run('logout')).toBe(0);
      expect(h.out()).toContain('Logged out');
      expect(h.out()).toContain('next `facilioo login`');
      expect(h.out()).toContain('facilioo config forget');
      expect(h.out()).not.toContain(PW);
    });

    it('says that a kept password is bound to another portal or account, when it is, and that no login uses it', async () => {
      const h = harness({ fetch: portal().fetch });
      configured(h);
      await seed(h, { tokens: LIVE, password: PW, origin: 'https://stage.test' });
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({ passwordKept: true, passwordUsable: false });
      const t = harness({ fetch: portal().fetch });
      configured(t);
      await seed(t, { tokens: LIVE, password: PW, username: 'someone.else@example.com' });
      expect(await t.run('logout')).toBe(0);
      expect(t.out()).toContain('bound to another portal or account');
      expect(t.out()).toContain('no login uses it');
      expect(t.out()).not.toContain('the next `facilioo login` uses it');
      expect(t.out()).toContain('facilioo config forget');
    });

    it('says that the next login uses a kept password only when it is bound to this profile', async () => {
      const { h } = await loggedIn(true);
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({ passwordKept: true, passwordUsable: true });
    });

    it('still logs out when the session cannot be read first, and says that it is not known whether there was one', async () => {
      const { h, fake } = await loggedIn(true);
      let reads = 0;
      failKeychain(h, { get: (account) => account === 'default/tokens' && reads++ === 0 }); // only the first read fails
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({
        wasLoggedIn: null,
        passwordKept: true,
        serverConfirmed: true,
      });
      expect(h.keyring.store.has('facilioo-cli|default/tokens')).toBe(false);
      expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(1);
      expect(visible(h)).not.toContain('keychain locked');
    });

    it('says it in words, too', async () => {
      const { h } = await loggedIn();
      let reads = 0;
      failKeychain(h, { get: (account) => account === 'default/tokens' && reads++ === 0 });
      expect(await h.run('logout')).toBe(0);
      expect(h.out()).toContain('Logged out');
      expect(h.out()).toContain('not known whether you were logged in');
    });

    it('clears a session that it cannot read, and says that it was deleted but the portal was not told', async () => {
      const { h, fake } = await loggedIn(true);
      failKeychain(h, { get: (account) => account === 'default/tokens' });
      expect(await h.run('logout')).toBe(10);
      expect(h.err()).toContain(
        'the saved session ("default/tokens" in the OS keychain) was deleted, but it could not be read first, so the portal was not told',
      );
      expect(h.err()).toContain('facilioo logout --everywhere'); // the way to end that session sooner than its expiry
      expect(h.err()).not.toContain('could not read'); // it does not read as if the logout had failed
      expect(h.err()).not.toContain('try again');
      expect(h.err()).not.toContain('keychain locked');
      expect(h.keyring.store.has('facilioo-cli|default/tokens')).toBe(false); // gone all the same
      expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(0); // the portal could not be told which session
      expect(h.keyring.store.has('facilioo-cli|default/password')).toBe(true);
    });

    it('does not say that an unreadable session was deleted when it could not be deleted either', async () => {
      const { h, fake } = await loggedIn(true);
      failKeychain(h, {
        get: (account) => account === 'default/tokens',
        delete: (account) => account === 'default/tokens',
      });
      expect(await h.run('logout')).toBe(10);
      expect(h.err()).toContain('could not read "default/tokens" in the OS keychain'); // the first error, as it is
      expect(h.err()).not.toContain('was deleted');
      expect(h.err()).not.toContain('keychain locked');
      expect(h.keyring.store.has('facilioo-cli|default/tokens')).toBe(true); // still there, and the person is told
      expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(0);
    });

    it('says that a session was deleted when only the first delete failed, after a read that failed', async () => {
      const { h } = await loggedIn(true);
      let deletes = 0;
      failKeychain(h, {
        get: (account) => account === 'default/tokens',
        delete: (account) => account === 'default/tokens' && deletes++ === 0,
      });
      expect(await h.run('logout')).toBe(10);
      expect(h.err()).toContain('was deleted, but it could not be read first');
      expect(h.keyring.store.has('facilioo-cli|default/tokens')).toBe(false);
    });

    it('does not claim a deletion when a readable session could not be deleted', async () => {
      const { h, fake } = await loggedIn(true);
      failKeychain(h, { delete: (account) => account === 'default/tokens' });
      expect(await h.run('logout')).toBe(10);
      expect(h.err()).toContain('could not delete "default/tokens" in the OS keychain');
      expect(h.err()).not.toContain('was deleted');
      expect(h.err()).not.toContain('could not be read first');
      expect(h.keyring.store.has('facilioo-cli|default/tokens')).toBe(true);
      expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(0);
    });

    it('still logs out when the remembered password cannot be read afterwards, and says that it does not know', async () => {
      const { h } = await loggedIn(true);
      failKeychain(h, { get: (account) => account === 'default/password' });
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out())).toMatchObject({
        wasLoggedIn: true,
        passwordKept: null,
        passwordUsable: null,
      });
      h.reset();
      const { h: g } = await loggedIn(true);
      failKeychain(g, { get: (account) => account === 'default/password' });
      expect(await g.run('logout')).toBe(0);
      expect(g.out()).toContain('Logged out');
      expect(g.out()).toContain('Could not check whether a password is remembered');
      expect(await tokensOf(g, 'default')).toBeNull();
    });

    it('does not mention a password when none is kept', async () => {
      const { h } = await loggedIn(false);
      expect(await h.run('logout')).toBe(0);
      expect(h.out()).toContain('Logged out');
      expect(h.out()).not.toContain('password');
    });

    it('reports that no password is kept in JSON', async () => {
      const { h } = await loggedIn(false);
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out()).passwordKept).toBe(false);
    });

    it('ends the sessions on all devices with --everywhere', async () => {
      const { h, fake } = await loggedIn();
      expect(await h.run('logout', '--everywhere')).toBe(0);
      expect(fake.callsTo('POST', '/api/auth/logout')[0]?.body).toMatchObject({
        logoutEverywhere: true,
      });
    });

    it('does not claim a confirmation the portal did not give', async () => {
      const { h, fake } = await loggedIn();
      fake.on('POST', '/api/auth/logout', json(500));
      expect(await h.run('--json', 'logout')).toBe(0);
      expect(JSON.parse(h.out()).serverConfirmed).toBe(false);
      expect(await tokensOf(h, 'default')).toBeNull(); // the local session is gone all the same
    });

    it('says in words that the portal did not confirm it', async () => {
      const { h, fake } = await loggedIn();
      fake.on('POST', '/api/auth/logout', json(500));
      expect(await h.run('logout')).toBe(0);
      expect(h.out()).toContain('did not confirm');
    });

    it('says so when there was no session, and sends nothing', async () => {
      const fake = portal();
      const h = harness({ fetch: fake.fetch });
      configured(h);
      await seed(h, { tokens: null, password: PW });
      expect(await h.run('logout')).toBe(0);
      expect(h.out()).toContain('not logged in');
      expect(h.out()).not.toContain('did not confirm');
      expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(0);
      expect(hasRememberedPassword(keychainOf(h), 'home')).toBe(true); // a logout touches only the tokens
    });
  });

  describe('config', () => {
    it('sets, shows and forgets', async () => {
      const { h } = await loggedIn(true);
      const docs = join(h.dir, 'Docs');
      expect(await h.run('config', 'set', 'sync.out', docs)).toBe(0);
      expect(await h.run('config', 'set', 'nonsense', 'x')).toBe(4);
      h.reset();
      expect(await h.run('config', 'show')).toBe(0);
      expect(JSON.parse(h.out()).sync.out).toBe(docs); // an absolute path stays as it is
      expect(await h.run('config', 'forget')).toBe(0);
      expect(h.keyring.store.size).toBe(0);
      expect(loadConfig(configDirOf(h)).profiles).toEqual({});
    });

    it('stores a relative sync path made absolute against the working directory', async () => {
      const h = harness();
      const relative = join('docs', 'sub'); // the separators of the host: the path is read back by the same host
      expect(await h.run('--json', 'config', 'set', 'sync.out', relative)).toBe(0);
      expect(JSON.parse(h.out())).toEqual({ key: 'sync.out', value: resolve(h.dir, relative) });
      expect(await h.run('config', 'set', 'sync.mapping', 'map.json')).toBe(0);
      const config = loadConfig(configDirOf(h));
      expect(config.sync.out).toBe(resolve(h.dir, relative));
      expect(config.sync.mapping).toBe(resolve(h.dir, 'map.json'));
    });

    it('keeps the keys of the config that it does not know', async () => {
      const h = harness();
      configured(h);
      const path = configPath(configDirOf(h));
      writeFileSync(
        path,
        JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), futureThing: { a: 1 } }),
      );
      expect(await h.run('config', 'set', 'sync.out', 'D:/Docs')).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8')).futureThing).toEqual({ a: 1 });
    });

    it('refuses an unknown setting, listing the known ones, and an empty value', async () => {
      const h = harness();
      expect(await h.run('config', 'set', 'nonsense', 'x')).toBe(4);
      expect(h.err()).toContain('unknown setting "nonsense"');
      expect(h.err()).toContain('sync.out');
      expect(await h.run('config', 'set', 'sync.out', '')).toBe(4);
      expect(existsSync(configPath(configDirOf(h)))).toBe(false);
    });

    it('sets the default profile to a profile that exists, with a valid name', async () => {
      const h = harness();
      configured(h, { profiles: { a: { username: EMAIL }, b: { username: EMAIL } } });
      expect(await h.run('config', 'set', 'default-profile', 'b')).toBe(0);
      expect(loadConfig(configDirOf(h)).defaultProfile).toBe('b');
      expect(await h.run('config', 'set', 'default-profile', 'nope')).toBe(4);
      expect(await h.run('config', 'set', 'default-profile', 'B')).toBe(4);
      expect(h.err()).toContain('lowercase');
      expect(loadConfig(configDirOf(h)).defaultProfile).toBe('b');
    });

    it('does not take a name that Object has for a profile: "constructor" is refused as the default unless there is such a profile', async () => {
      const h = harness();
      configured(h, { profiles: { a: { username: EMAIL } } });
      expect(await h.run('config', 'set', 'default-profile', 'constructor')).toBe(4);
      expect(h.err()).toContain('no profile named "constructor"');
      expect(loadConfig(configDirOf(h)).defaultProfile).toBeUndefined();
      // The same for the other commands that look a profile up by its name.
      h.reset();
      expect(
        await h.run(
          '--profile',
          'constructor',
          'config',
          'set',
          'base-url',
          'https://portal.example.com',
        ),
      ).toBe(4);
      expect(h.err()).toContain('no profile named "constructor"');
      expect(loadConfig(configDirOf(h)).profiles).toEqual({ a: { username: EMAIL } });
      // A profile that really has this name is found.
      configured(h, { profiles: { a: { username: EMAIL }, constructor: { username: EMAIL } } });
      expect(await h.run('config', 'set', 'default-profile', 'constructor')).toBe(0);
      expect(loadConfig(configDirOf(h)).defaultProfile).toBe('constructor');
    });

    it('prints where the config is', async () => {
      const h = harness();
      expect(await h.run('config', 'path')).toBe(0);
      expect(h.out()).toBe(`${configPath(configDirOf(h))}\n`);
      h.reset();
      await h.run('--json', 'config', 'path');
      expect(JSON.parse(h.out())).toEqual({ path: configPath(configDirOf(h)) });
    });

    it('shows the config without any secret', async () => {
      const { h } = await loggedIn(true);
      expect(await h.run('config', 'show')).toBe(0);
      expect(h.out()).not.toContain(PW);
      expect(h.out()).not.toContain('a1');
      expect(JSON.parse(h.out()).profiles.default.username).toBe(EMAIL);
    });

    describe('set base-url', () => {
      it('checks the URL with the rule of the client, before it saves anything', async () => {
        const { h } = await loggedIn(true);
        const before = snapshot(h);
        const text = configText(h);
        for (const bad of [
          'http://portal.example.org',
          'https://u:pw@portal.example.org',
          'https://portal.example.org?x=1',
          'nonsense',
        ]) {
          h.reset();
          expect(await h.run('config', 'set', 'base-url', bad), bad).toBe(4);
          expect(h.err()).not.toContain('portal.example.org');
          expect(h.err()).not.toContain('pw@');
        }
        expect(configText(h)).toBe(text);
        expect(snapshot(h)).toEqual(before);
      });

      it('keeps the session and the password when the portal is the same (a path, the explicit default)', async () => {
        const { h } = await loggedIn(true);
        const before = snapshot(h);
        h.reset();
        for (const same of [
          'https://api.facilioo.de/portal',
          'https://api.facilioo.de/',
          'https://API.facilioo.de:443',
        ]) {
          expect(await h.run('--json', 'config', 'set', 'base-url', same), same).toBe(0);
          expect(JSON.parse(h.out())).toMatchObject({
            key: 'base-url',
            value: same,
            profile: 'default',
            portalChanged: false,
          });
          h.reset();
        }
        expect(snapshot(h)).toEqual(before);
        expect(loadConfig(configDirOf(h)).profiles.default?.baseUrl).toBe(
          'https://API.facilioo.de:443',
        );
        expect(await tokensOf(h, 'default')).not.toBeNull();
      });

      it('deletes the session and the remembered password of the profile when the portal changes, and says so', async () => {
        const { h } = await loggedIn(true);
        expect(await h.run('config', 'set', 'base-url', 'https://stage.test')).toBe(0);
        expect(loadConfig(configDirOf(h)).profiles.default?.baseUrl).toBe('https://stage.test');
        expect(h.keyring.store.size).toBe(0);
        expect(h.out()).toContain('base-url = https://stage.test');
        expect(h.out()).toContain('session');
        expect(h.out()).toContain('password');
        expect(h.out()).toContain('deleted');
        expect(h.out()).toContain('facilioo login');
      });

      it('reports the deletion in JSON', async () => {
        const { h } = await loggedIn(true);
        expect(await h.run('--json', 'config', 'set', 'base-url', 'http://localhost:8080')).toBe(0);
        expect(JSON.parse(h.out())).toEqual({
          key: 'base-url',
          value: 'http://localhost:8080',
          profile: 'default',
          portalChanged: true,
          sessionDeleted: true,
          passwordDeleted: true,
        });
      });

      it('saves the config first, so a keychain that fails afterwards does not undo it, and warns', async () => {
        const { h } = await loggedIn(true);
        failKeychain(h, { delete: (account) => account === 'default/tokens' });
        expect(await h.run('--json', 'config', 'set', 'base-url', 'https://stage.test')).toBe(0);
        expect(loadConfig(configDirOf(h)).profiles.default?.baseUrl).toBe('https://stage.test');
        expect(JSON.parse(h.out())).toMatchObject({
          portalChanged: true,
          sessionDeleted: false,
          passwordDeleted: true,
        });
        expect(h.err()).toContain('warning');
        expect(h.err()).toContain('"default/tokens"');
        expect(h.err()).not.toContain('keychain locked');
        // the old session is unusable for the new portal all the same (it is bound to the old one)
        expect(await tokensOf(h, 'default', 'https://stage.test')).toBeNull();
      });

      it.each([
        [
          'only a session',
          { tokens: LIVE },
          { sessionDeleted: true, passwordDeleted: false },
          'saved session',
          'was deleted',
        ],
        [
          'only a remembered password',
          { tokens: null, password: PW },
          { sessionDeleted: false, passwordDeleted: true },
          'remembered password',
          'was deleted',
        ],
        [
          'both',
          { tokens: LIVE, password: PW },
          { sessionDeleted: true, passwordDeleted: true },
          'saved session and the remembered password',
          'were deleted',
        ],
      ] as [string, Parameters<typeof seed>[1], Record<string, boolean>, string, string][])(
        'reports as deleted only what there was: %s',
        async (_name, stored, expected, what, verb) => {
          const h = harness();
          configured(h);
          await seed(h, stored);
          expect(await h.run('--json', 'config', 'set', 'base-url', 'https://stage.test')).toBe(0);
          expect(JSON.parse(h.out())).toMatchObject({ portalChanged: true, ...expected });
          const t = harness();
          configured(t);
          await seed(t, stored);
          expect(await t.run('config', 'set', 'base-url', 'https://stage.test')).toBe(0);
          expect(t.out()).toContain(`the ${what} of profile "home" ${verb}`);
          expect(t.keyring.store.size).toBe(0);
        },
      );

      it('has nothing to report, and does not say "deleted", when nothing was stored', async () => {
        const h = harness();
        configured(h);
        expect(await h.run('--json', 'config', 'set', 'base-url', 'https://stage.test')).toBe(0);
        expect(JSON.parse(h.out())).toMatchObject({
          portalChanged: true,
          sessionDeleted: false,
          passwordDeleted: false,
        });
        h.reset();
        expect(await h.run('config', 'set', 'base-url', 'http://localhost:8080')).toBe(0);
        expect(h.out()).toBe('base-url = http://localhost:8080\n');
        expect(h.err()).toBe('');
      });

      it('leaves an entry that is not a remembered password of this version alone', async () => {
        const h = harness();
        configured(h);
        h.keyring.store.set(
          'facilioo-cli|home/password',
          JSON.stringify({ v: 2, something: 'from a later version' }),
        );
        expect(await h.run('--json', 'config', 'set', 'base-url', 'https://stage.test')).toBe(0);
        expect(JSON.parse(h.out())).toMatchObject({ passwordDeleted: false });
        expect(h.keyring.store.get('facilioo-cli|home/password')).toContain('later version');
      });

      it('needs a profile that exists', async () => {
        const h = harness();
        expect(await h.run('config', 'set', 'base-url', 'https://stage.test')).toBe(1); // no profile yet: log in
        configured(h);
        expect(
          await h.run('--profile', 'ghost', 'config', 'set', 'base-url', 'https://stage.test'),
        ).toBe(4);
        expect(h.err()).toContain('login');
        expect(loadConfig(configDirOf(h)).profiles.ghost).toBeUndefined();
      });
    });

    describe('forget', () => {
      it('deletes the session, the remembered password, and the profile', async () => {
        const { h, fake } = await loggedIn(true);
        expect(await h.run('--json', 'config', 'forget')).toBe(0);
        expect(JSON.parse(h.out())).toEqual({ profile: 'default' });
        expect(h.keyring.store.size).toBe(0);
        const config = loadConfig(configDirOf(h));
        expect(config.profiles).toEqual({});
        expect(config.defaultProfile).toBeUndefined();
        expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(1); // the session is ended at the portal too
      });

      it('also forgets a remembered password that is bound to another portal, and the inbox time', async () => {
        const h = harness();
        configured(h, {
          profiles: { home: { username: EMAIL }, work: { username: EMAIL } },
          defaultProfile: 'home',
          inbox: { home: '2026-12-01T00:00:00Z', work: '2026-12-02T00:00:00Z' },
        });
        await seed(h, { tokens: LIVE, password: PW, origin: 'https://stage.test' });
        await seed(h, { profile: 'work', tokens: LIVE, password: PW });
        expect(await h.run('config', 'forget')).toBe(0);
        expect(h.out()).toContain('Forgot profile "home"');
        expect([...h.keyring.store.keys()].every((key) => key.includes('work/'))).toBe(true);
        const config = loadConfig(configDirOf(h));
        expect(Object.keys(config.profiles)).toEqual(['work']);
        expect(config.defaultProfile).toBeUndefined();
        expect(config.inbox).toEqual({ work: '2026-12-02T00:00:00Z' });
      });

      it('keeps what another process changed in the config meanwhile, and removes only its own profile', async () => {
        const { h, fake } = await loggedIn(true);
        fake.on('POST', '/api/auth/logout', () => {
          editConfig(h, (c) => {
            c.profiles.work = { username: 'work@example.com' }; // a login to another profile, meanwhile
            c.inbox = { default: '2026-12-01T00:00:00Z', work: '2026-12-02T00:00:00Z' };
            c.sync = { out: 'D:\\Docs' };
            c.futureThing = { a: 1 };
          });
          return json(200, {});
        });
        expect(await h.run('config', 'forget')).toBe(0);
        const config = JSON.parse(configText(h));
        expect(Object.keys(config.profiles)).toEqual(['work']);
        expect(config.inbox).toEqual({ work: '2026-12-02T00:00:00Z' });
        expect(config.sync).toEqual({ out: 'D:\\Docs' });
        expect(config.futureThing).toEqual({ a: 1 });
        expect(config.defaultProfile).toBeUndefined();
      });

      it('forgets locally even when the portal cannot be reached', async () => {
        const { h, fake } = await loggedIn(true);
        fake.on('POST', '/api/auth/logout', json(500));
        expect(await h.run('config', 'forget')).toBe(0);
        expect(h.keyring.store.size).toBe(0);
      });

      it('keeps the profile when a secret cannot be deleted, so that it can be run again', async () => {
        const { h } = await loggedIn(true);
        failKeychain(h, { delete: (account) => account === 'default/password' });
        expect(await h.run('config', 'forget')).toBe(10);
        expect(h.err()).toContain('"default/password"');
        expect(h.err()).not.toContain('keychain locked');
        expect(Object.keys(loadConfig(configDirOf(h)).profiles)).toEqual(['default']);
        expect(visible(h)).not.toContain(PW);
      });
    });
  });
});

describe('the commands are registered', () => {
  it('lists them in --help', async () => {
    const h = harness();
    expect(await h.run('--help')).toBe(0);
    for (const name of ['login', 'logout', 'status', 'whoami', 'config'])
      expect(h.out()).toContain(name);
  });

  it('does not offer --password in the help of login', async () => {
    const h = harness();
    expect(await h.run('login', '--help')).toBe(0);
    expect(h.out()).toContain('--password-stdin');
    expect(h.out()).not.toMatch(/--password\b(?!-)/);
  });
});
