import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InvalidArgumentError, type Command } from 'commander';
import { FaciliooError, type ErrorCode } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { AUTH_SESSION, FakeApi, json } from '../../client/test/helpers.js';
import { baseUrlProblem } from '../src/base-url.js';
import { ConfigZ } from '../src/config.js';
import { EXIT } from '../src/errors.js';
import { buildProgram } from '../src/program.js';
import {
  commandContext,
  emit,
  globals,
  isRefusal,
  openClient,
  parseDate,
  parseId,
} from '../src/session.js';
import { VERSION } from '../src/version.js';
import { harness } from './harness.js';
import {
  cfg,
  configured,
  EMAIL,
  EXPIRED,
  LIVE,
  refusingPortal,
  runProbe,
  seed,
  thrown,
} from './session-helpers.js';
// What a remembered password does with a refusal, a wait, a changed portal or a changed account is tested in relogin.test.ts.

describe('openClient', () => {
  it('logs in again with the remembered password when the session has expired', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer fresh' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', json(400))
      .on('POST', '/api/auth/login', {
        accessToken: 'fresh',
        refreshToken: AUTH_SESSION('r-fresh'),
        account: { id: 7 },
      });
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'pw-example' });
    const party = await openClient(h.deps, cfg, 'home').parties.myself();
    expect(party.id).toBe(55);
    expect(fake.callsTo('POST', '/api/auth/login')[0]?.body).toMatchObject({
      email: 'owner@example.com',
      password: 'pw-example',
    });
    expect(JSON.parse(kc.get('home', 'tokens')!).accessToken).toBe('fresh');
  });

  it('deletes a remembered password the portal refuses', async () => {
    const fake = refusingPortal(400, 400);
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'wrong' });
    await expect(openClient(h.deps, cfg, 'home').parties.myself()).rejects.toThrow(
      /remembered password was refused/,
    );
    expect(kc.get('home', 'password')).toBeUndefined();
  });

  it('asks for a login when nothing is remembered', async () => {
    const fake = new FakeApi().on('GET', '/api/parties/myself', json(401));
    const h = harness({ fetch: fake.fetch });
    await expect(openClient(h.deps, cfg, 'home').parties.myself()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });

  it('uses the profile base URL and a user agent', async () => {
    const fake = new FakeApi().on('GET', '/api/parties/myself', { id: 55 });
    const h = harness({ fetch: fake.fetch });
    await seed(h, { origin: 'https://stage.test', tokens: LIVE });
    const custom = ConfigZ.parse({
      profiles: { home: { username: 'o@example.com', baseUrl: 'https://stage.test' } },
    });
    await openClient(h.deps, custom, 'home').parties.myself();
    expect(fake.calls[0]?.url.host).toBe('stage.test');
    expect(fake.calls[0]?.headers.get('user-agent')).toBe(`facilioo-cli/${VERSION}`);
    // facilioo asks for these on every API request ("Client identification" in its developer documentation)
    expect(fake.calls[0]?.headers.get('x-client-name')).toBe('pearnaly-facilioo-cli');
    expect(fake.calls[0]?.headers.get('x-client-version')).toBe(VERSION);
  });

  it("accepts the host of facilioo's staging system as the base URL, and asks it for the /api/ routes", async () => {
    // https://developers.facilioo.de/docs/facilioo-api ("Environments"): the REST root of staging is
    // https://stage-api.facilioo.de/api/; the base URL of this tool is the host, and the routes add /api/.
    const STAGING = 'https://stage-api.facilioo.de';
    expect(baseUrlProblem(STAGING)).toBeUndefined();
    const fake = new FakeApi().on('GET', '/api/parties/myself', { id: 55 });
    const h = harness({ fetch: fake.fetch });
    await seed(h, { origin: STAGING, tokens: LIVE });
    const custom = ConfigZ.parse({
      profiles: { home: { username: 'o@example.com', baseUrl: STAGING } },
    });
    await openClient(h.deps, custom, 'home').parties.myself();
    expect(fake.calls[0]?.url.href).toBe(`${STAGING}/api/parties/myself`);
  });

  it('sends the name and version on every API request and on no request to file storage', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
      .on('GET', '/api/files/9/download', { downloadUrl: 'https://storage.test/b/9?sig=1' })
      .on('GET', '/b/9', () => new Response('PDF'));
    const h = harness({ fetch: fake.fetch });
    await seed(h, { tokens: LIVE });
    await openClient(h.deps, cfg, 'home').documents.download(9);
    const api = fake.calls.filter((c) => c.url.host !== 'storage.test');
    expect(api.length).toBeGreaterThan(0);
    for (const call of api) {
      expect(call.headers.get('x-client-name'), call.url.pathname).toBe('pearnaly-facilioo-cli');
      expect(call.headers.get('x-client-version'), call.url.pathname).toBe(VERSION);
    }
    const storage = fake.calls.filter((c) => c.url.host === 'storage.test');
    expect(storage).toHaveLength(1);
    expect(storage[0]?.headers.get('x-client-name')).toBeNull();
    expect(storage[0]?.headers.get('x-client-version')).toBeNull();
    expect(storage[0]?.headers.get('user-agent')).toBeNull();
  });

  it('refreshes the session without the password and never logs in while the refresh works', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/parties/myself', (req) =>
        req.headers.get('authorization') === 'Bearer renewed' ? json(200, { id: 55 }) : json(401),
      )
      .on('POST', '/api/auth/refresh', {
        accessToken: 'renewed',
        refreshToken: AUTH_SESSION('r-renewed'),
      });
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'pw-example' });
    expect((await openClient(h.deps, cfg, 'home').parties.myself()).id).toBe(55);
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
    expect(JSON.parse(kc.get('home', 'tokens')!).refreshToken).toBe('r-renewed');
    expect(JSON.parse(kc.get('home', 'password')!)).toMatchObject({ password: 'pw-example' });
  });

  it('does not log in when the profile has no user name, whatever is in the keychain', async () => {
    const fake = refusingPortal();
    const h = harness({ fetch: fake.fetch });
    const kc = await seed(h, { tokens: EXPIRED, password: 'pw-example' });
    const noUser = ConfigZ.parse({ profiles: { home: {} } });
    await expect(openClient(h.deps, noUser, 'home').parties.myself()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    expect(fake.callsTo('POST', '/api/auth/login')).toHaveLength(0);
    expect(kc.get('home', 'password')).toBeDefined();
  });

  it('copes with a profile that is not in the config', async () => {
    const fake = new FakeApi().on('GET', '/api/parties/myself', json(401));
    const h = harness({ fetch: fake.fetch });
    await expect(
      openClient(h.deps, ConfigZ.parse({}), 'ghost').parties.myself(),
    ).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });
});

describe('commandContext', () => {
  it('reads the config from the config directory and opens a client for the chosen profile', async () => {
    const fake = new FakeApi().on('GET', '/api/parties/myself', { id: 55 });
    const h = harness({ fetch: fake.fetch });
    configured(h, {
      profiles: {
        home: { username: EMAIL, baseUrl: 'https://stage.test' },
        work: { username: 'w@example.com' },
      },
      defaultProfile: 'home',
    });
    await seed(h, { profile: 'work', username: 'w@example.com', tokens: LIVE });
    const seen: { profile?: string; dir?: string; json?: boolean; id?: number } = {};
    const program = buildProgram(h.deps);
    program.command('probe').action(async (_options: unknown, cmd: Command) => {
      const ctx = commandContext(h.deps, cmd);
      seen.profile = ctx.profile;
      seen.dir = ctx.dir;
      seen.json = ctx.g.json;
      seen.id = (await ctx.client.parties.myself()).id;
    });
    await program.parseAsync(['node', 'facilioo', '--profile', 'work', '--json', 'probe']);
    expect(seen).toEqual({
      profile: 'work',
      dir: h.deps.env.FACILIOO_CONFIG_DIR,
      json: true,
      id: 55,
    });
    expect(fake.calls[0]?.url.host).toBe('api.facilioo.de'); // the work profile has no base URL of its own
  });

  it('takes the profile from FACILIOO_PROFILE and then from the config', async () => {
    const h = harness();
    configured(h, {
      profiles: { home: { username: EMAIL }, work: { username: 'w@example.com' } },
      defaultProfile: 'home',
    });
    const names: string[] = [];
    const program = buildProgram(h.deps);
    program.command('probe').action((_options: unknown, cmd: Command) => {
      names.push(commandContext(h.deps, cmd).profile);
    });
    await program.parseAsync(['node', 'facilioo', 'probe']);
    h.deps.env.FACILIOO_PROFILE = 'work';
    await program.parseAsync(['node', 'facilioo', 'probe']);
    expect(names).toEqual(['home', 'work']);
  });

  it('fails with the config error when there is no profile yet, and when the config is broken', async () => {
    const h = harness();
    const none = await runProbe(h, 'probe');
    expect(none.exit).toBe(EXIT.LOGIN);
    expect(none.text).toContain('no profile yet');
    const dir = h.deps.env.FACILIOO_CONFIG_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), '{ not json');
    const broken = await runProbe(h, 'probe');
    expect(broken.exit).toBe(EXIT.BUG);
    expect(broken.text).toContain('config.json');
  });
});

describe('globals and emit', () => {
  it('globals reads --profile and --json from the program, wherever they are written', async () => {
    const h = harness();
    const seen: unknown[] = [];
    const program = buildProgram(h.deps);
    program.command('probe').action((_options: unknown, cmd: Command) => {
      seen.push(globals(cmd));
    });
    await program.parseAsync(['node', 'facilioo', '--profile', 'a', 'probe', '--json']);
    await program.parseAsync(['node', 'facilioo', 'probe']);
    expect(seen[0]).toMatchObject({ profile: 'a', json: true });
    expect(seen[1]).not.toHaveProperty('profile');
  });

  it('emit prints JSON under --json and the text otherwise, and builds only the one it prints', () => {
    const h = harness();
    let textBuilt = 0;
    const text = () => {
      textBuilt += 1;
      return 'hello\n';
    };
    emit(h.deps, { json: true }, { a: 1 }, text);
    expect(h.out()).toBe('{\n  "a": 1\n}\n');
    expect(textBuilt).toBe(0);
    h.reset();
    emit(h.deps, {}, { a: 1 }, text);
    expect(h.out()).toBe('hello\n');
    expect(textBuilt).toBe(1);
  });

  it('emit prints null for data that JSON cannot hold', () => {
    const h = harness();
    emit(h.deps, { json: true }, undefined, () => 'x');
    expect(h.out()).toBe('null\n');
  });
});

describe('parseId', () => {
  it.each(['1', '7', '101', '9007199254740991'])('accepts %s', (text) => {
    expect(parseId(text)).toBe(Number(text));
  });

  it.each([
    ['an exponent', '1e3'],
    ['hexadecimal', '0x10'],
    ['spaces around it', ' 5 '],
    ['a leading space', ' 5'],
    ['a trailing space', '5 '],
    ['a decimal point', '5.0'],
    ['a fraction', '5.5'],
    ['a plus sign', '+5'],
    ['a minus sign', '-5'],
    ['zero', '0'],
    ['a leading zero', '007'],
    ['an empty string', ''],
    ['a newline after the digits', '5\n'],
    ['words', 'five'],
    ['a separator', '1,000'],
    ['an underscore', '1_000'],
    ['Arabic-Indic digits', '٥'],
    ['full-width digits', '５'],
    ['the first unsafe integer', '9007199254740992'],
    ['more than any safe integer', '9007199254740993'],
    ['an absurdly long number', '9'.repeat(400)],
    ['Infinity', 'Infinity'],
    ['NaN', 'NaN'],
  ])('refuses %s', (_name, text) => {
    const e = thrown(() => parseId(text));
    expect(e).toBeInstanceOf(InvalidArgumentError);
    expect((e as Error).message).toBe('expected a positive whole number');
  });
});

describe('parseDate', () => {
  // A typed day means midnight in Europe/Berlin (design 5.1): an hour before midnight UTC in winter, two in summer.
  it.each([
    ['2026-02-28', '2026-02-27T23:00:00Z'],
    ['2026-12-31', '2026-12-30T23:00:00Z'],
    ['2024-02-29', '2024-02-28T23:00:00Z'], // a leap day
    ['2000-02-29', '2000-02-28T23:00:00Z'], // a leap day in a century year
    ['2026-01-01', '2025-12-31T23:00:00Z'],
    ['2026-12-01', '2026-11-30T23:00:00Z'],
    ['2026-07-01', '2026-06-30T22:00:00Z'], // summer time
    ['2026-03-29', '2026-03-28T23:00:00Z'], // the day the clocks go forward: its midnight is still winter time
    ['2026-03-30', '2026-03-29T22:00:00Z'],
    ['2026-10-25', '2026-10-24T22:00:00Z'], // the day the clocks go back: its midnight is still summer time
    ['2026-10-26', '2026-10-25T23:00:00Z'],
  ])('turns %s into %s', (text, iso) => {
    expect(parseDate(text)).toBe(iso);
  });

  it.each([
    ['a day that the month does not have', '2026-02-30'],
    ['the 29th of February in a common year', '2026-02-29'],
    ['the 29th of February in a century year that is no leap year', '1900-02-29'],
    ['the 31st of a 30-day month', '2026-04-31'],
    ['month 13', '2026-13-01'],
    ['month 0', '2026-00-10'],
    ['day 0', '2026-05-00'],
    ['day 32', '2026-01-32'],
    ['single-digit month and day', '2026-1-1'],
    ['a two-digit year', '26-01-01'],
    ['a date with a time', '2026-01-01T00:00:00Z'],
    ['a leading space', ' 2026-01-01'],
    ['a trailing newline', '2026-01-01\n'],
    ['the German order', '01.01.2026'],
    ['the day first', '01-01-2026'],
    ['slashes', '2026/01/01'],
    ['an empty string', ''],
    ['words', 'tomorrow'],
    ['Arabic-Indic digits', '٢٠٢٦-٠١-٠١'],
  ])('refuses %s', (_name, text) => {
    const e = thrown(() => parseDate(text));
    expect(e).toBeInstanceOf(InvalidArgumentError);
    expect((e as Error).message).toBe('expected a date as YYYY-MM-DD');
  });
});

describe('isRefusal', () => {
  const failure = (code: ErrorCode, status?: number) =>
    new FaciliooError(code, 'something', status === undefined ? {} : { status });

  it.each([
    ['a login refused with 400', failure('AUTH_FAILED', 400)],
    ['a login refused with 401', failure('AUTH_FAILED', 401)],
    ['a login refused with 403', failure('AUTH_FAILED', 403)],
    ['a refusal that names no status', failure('AUTH_FAILED')],
    ['a 404', failure('NOT_FOUND', 404)],
    ['a 405', failure('HTTP_ERROR', 405)],
    ['a 409', failure('HTTP_ERROR', 409)],
    ['a 422', failure('HTTP_ERROR', 422)],
    ['a 423', failure('HTTP_ERROR', 423)],
    ['a 451', failure('HTTP_ERROR', 451)],
    ['the last 4xx', failure('HTTP_ERROR', 499)],
    ['a 403 that is not a login', failure('FORBIDDEN', 403)],
  ])('is true for %s', (_name, error) => {
    expect(isRefusal(error)).toBe(true);
  });

  it.each([
    ['a 408 (the request timed out)', failure('HTTP_ERROR', 408)],
    ['a 429 (the portal asks to wait)', failure('RATE_LIMITED', 429)],
    ['a 500', failure('HTTP_ERROR', 500)],
    ['a 502', failure('HTTP_ERROR', 502)],
    ['a 503', failure('HTTP_ERROR', 503)],
    ['a redirect', failure('HTTP_ERROR', 302)],
    ['the status before 4xx', failure('HTTP_ERROR', 399)],
    ['a lost connection', failure('NETWORK')],
    ['a session that is gone', failure('AUTH_REQUIRED')],
    ['a response that does not fit', failure('SCHEMA_MISMATCH')],
    [
      "an error that is not the client's, with a status of its own",
      Object.assign(new Error('x'), { status: 400 }),
    ],
    [
      "an error that is not the client's, with a code of its own",
      Object.assign(new Error('x'), { code: 'AUTH_FAILED' }),
    ],
    ['a plain error', new Error('x')],
    ['a string', 'AUTH_FAILED'],
    ['null', null],
    ['undefined', undefined],
    ['a number', 400],
  ])('is false for %s', (_name, error) => {
    expect(isRefusal(error)).toBe(false);
  });
});
