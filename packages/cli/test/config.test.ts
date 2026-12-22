import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FaciliooClient, isFaciliooError } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { baseUrlProblem } from '../src/base-url.js';
import {
  assertProfileName,
  ConfigZ,
  configPath,
  hasProfile,
  loadConfig,
  profileOf,
  resolveProfile,
  saveConfig,
  writeJsonAtomic,
} from '../src/config.js';
import { CliError, EXIT, exitCodeFor, formatError } from '../src/errors.js';
import { harness } from './harness.js';

function thrown(fn: () => unknown): CliError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error('expected the call to throw');
}

function configDirIn(): {
  dir: string;
  write: (content: string | object) => void;
  read: () => string;
} {
  const h = harness();
  const dir = join(h.dir, 'cfg');
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    write: (content) =>
      writeFileSync(
        configPath(dir),
        typeof content === 'string' ? content : JSON.stringify(content),
      ),
    read: () => readFileSync(configPath(dir), 'utf8'),
  };
}

describe('profile lookups', () => {
  it('find the profiles that the config has, and only those: a profile may be named like an Object member', () => {
    const cfg = ConfigZ.parse({ profiles: { home: { username: 'owner@example.com' } } });
    expect(profileOf(cfg, 'home')).toEqual({ username: 'owner@example.com' });
    expect(hasProfile(cfg, 'home')).toBe(true);
    for (const name of ['constructor', 'nope', 'tostring']) {
      expect(profileOf(cfg, name), name).toBeUndefined();
      expect(hasProfile(cfg, name), name).toBe(false);
    }
    const own = ConfigZ.parse({ profiles: { constructor: { username: 'owner@example.com' } } });
    expect(profileOf(own, 'constructor')).toEqual({ username: 'owner@example.com' });
    expect(hasProfile(own, 'constructor')).toBe(true);
  });
});

describe('config forward compatibility', () => {
  it('keeps unknown keys at the top, in a profile and in sync, through a load and a save', () => {
    const c = configDirIn();
    c.write({
      version: 1,
      futureField: { a: [1, 2] },
      profiles: { x: { username: 'owner@example.com', clientId: 'abc-123' } },
      sync: { out: 'D:\\Docs', futureOption: true },
    });
    saveConfig(c.dir, loadConfig(c.dir));
    const saved = JSON.parse(c.read());
    expect(saved.futureField).toEqual({ a: [1, 2] });
    expect(saved.profiles.x).toEqual({ username: 'owner@example.com', clientId: 'abc-123' });
    expect(saved.sync).toEqual({ out: 'D:\\Docs', futureOption: true });
    expect(saved.version).toBe(1);
  });

  it('writes version 1 for a new config', () => {
    expect(ConfigZ.parse({}).version).toBe(1);
  });

  it('refuses a config from a newer version, without rewriting it, whatever else is in it', () => {
    const c = configDirIn();
    // Even a shape this version cannot read must give the "newer version" error, not "invalid".
    const text = JSON.stringify({ version: 2, profiles: ['now', 'a', 'list'], extra: 1 });
    c.write(text);
    const e = thrown(() => loadConfig(c.dir));
    expect(e.message).toContain('the config file was written by a newer facilioo version');
    expect(e.hint).toBe('update facilioo');
    expect(e.exitCode).toBe(EXIT.BUG);
    expect(formatError(e)).toBe(`error: ${e.message}\nhint: update facilioo\n`);
    expect(c.read()).toBe(text);
  });

  it.each([0, -1, 1.5, '1', null, true])(
    'rejects the version %j as invalid, not as newer',
    (version) => {
      const c = configDirIn();
      c.write({ version });
      const e = thrown(() => loadConfig(c.dir));
      expect(e.message).toContain('is not a valid facilioo config: version');
      expect(e.message).not.toContain('newer');
      expect(exitCodeFor(e)).toBe(EXIT.BUG);
    },
  );

  it('reads a file that starts with a UTF-8 byte order mark, as Windows editors write it', () => {
    const c = configDirIn();
    c.write('\ufeff{"version":1,"profiles":{"home":{"username":"owner@example.com"}}}');
    expect(loadConfig(c.dir).profiles.home?.username).toBe('owner@example.com');
    // And an unreadable file still says so.
    c.write('\ufeff{ not json');
    expect(thrown(() => loadConfig(c.dir)).message).toMatch(/cannot read .*config\.json/);
  });

  it.skipIf(process.platform === 'win32')('saves the config 0600', () => {
    const c = configDirIn();
    saveConfig(c.dir, ConfigZ.parse({}));
    expect(statSync(configPath(c.dir)).mode & 0o777).toBe(0o600);
  });

  it('keeps writeJsonAtomic for other state files, written the same way', () => {
    const c = configDirIn();
    const path = join(c.dir, 'state.json');
    writeJsonAtomic(path, { a: 1 });
    expect(readFileSync(path, 'utf8')).toBe('{\n  "a": 1\n}\n');
  });
});

describe('config validation', () => {
  it('accepts only lowercase profile names as keys, and says so', () => {
    const c = configDirIn();
    c.write({ profiles: { Home: {} } });
    const e = thrown(() => loadConfig(c.dir));
    expect(e.message).toContain('is not a valid facilioo config: profiles.Home');
    expect(e.message).toContain('lowercase');
    expect(exitCodeFor(e)).toBe(EXIT.BUG);
    expect(e.hint).toMatch(/fix the file|move it away/);
    for (const bad of ['', '-a', '_a', 'a'.repeat(33), 'a b', 'ä', '../x']) {
      c.write({ profiles: { [bad]: {} } });
      expect(() => loadConfig(c.dir), JSON.stringify(bad)).toThrow(CliError);
    }
    for (const good of ['a', '0', 'home-2', 'a_b', 'a'.repeat(32)]) {
      c.write({ profiles: { [good]: {} } });
      expect(Object.keys(loadConfig(c.dir).profiles)).toEqual([good]);
    }
  });

  it('accepts only ISO date-times as inbox times, for a valid profile name', () => {
    const c = configDirIn();
    for (const good of [
      '2026-12-20T12:00:00.000Z',
      '2026-12-20T12:00:00Z',
      '2026-12-20T13:00:00+01:00',
    ]) {
      c.write({ inbox: { home: good } });
      expect(loadConfig(c.dir).inbox.home).toBe(good);
    }
    for (const bad of ['yesterday', '2026-12-20', '2026-12-20 12:00:00', '', 12]) {
      c.write({ inbox: { home: bad } });
      expect(thrown(() => loadConfig(c.dir)).message, JSON.stringify(bad)).toContain('inbox.home');
    }
    c.write({ inbox: { Home: '2026-12-20T12:00:00Z' } });
    expect(thrown(() => loadConfig(c.dir)).message).toContain('inbox.Home');
  });
});

describe('profile names', () => {
  it('refuses an uppercase name with exit 4 and a hint, and never lowercases it silently', () => {
    const cfg = ConfigZ.parse({ profiles: { home: {} } });
    for (const resolve of [
      () => resolveProfile(cfg, 'Home', {}),
      () => resolveProfile(cfg, undefined, { FACILIOO_PROFILE: 'Home' }),
      () => assertProfileName('HOME-2'),
    ]) {
      const e = thrown(resolve);
      expect(e.exitCode).toBe(EXIT.USAGE);
      expect(e.message).toMatch(/^invalid profile name: /);
      expect(e.hint).toBe('profile names are lowercase');
    }
  });

  it('gives the general rule for a name that is wrong in another way', () => {
    for (const bad of ['../x', 'a b', '', '-a', 'a'.repeat(33), 'Ä']) {
      const e = thrown(() => assertProfileName(bad));
      expect(e.exitCode).toBe(EXIT.USAGE);
      expect(e.hint).toContain('1 to 32 lowercase letters, digits');
    }
  });

  it('accepts the valid names', () => {
    for (const good of ['a', '0', 'home-2', 'a_b', 'a'.repeat(32)])
      expect(assertProfileName(good)).toBe(good);
  });

  it('treats an empty FACILIOO_PROFILE as unset', () => {
    const one = ConfigZ.parse({ profiles: { a: {} } });
    const two = ConfigZ.parse({ profiles: { a: {}, b: {} }, defaultProfile: 'b' });
    const many = ConfigZ.parse({ profiles: { a: {}, b: {} } });
    expect(resolveProfile(one, undefined, { FACILIOO_PROFILE: '' })).toBe('a');
    expect(resolveProfile(two, undefined, { FACILIOO_PROFILE: '' })).toBe('b');
    expect(() => resolveProfile(many, undefined, { FACILIOO_PROFILE: '' })).toThrow(
      /several profiles/,
    );
    expect(() => resolveProfile(ConfigZ.parse({}), undefined, { FACILIOO_PROFILE: '' })).toThrow(
      /no profile/,
    );
    expect(resolveProfile(two, undefined, { FACILIOO_PROFILE: 'a' })).toBe('a');
  });
});

describe('profile baseUrl', () => {
  const REFUSED = [
    'http://api.test',
    'http://localhost.evil.test',
    'http://127.0.0.1.evil.test',
    'http://[::2]:8080',
    'ftp://api.test',
    'api.test',
    '',
    'http://owner:hunter2-Passw0rd@evil.test',
    'https://owner:hunter2-Passw0rd@api.test',
    'https://api.test/portal?token=hunter2-Passw0rd',
    'https://api.test/?',
    'https://api.test/portal#access-1',
    'https://api.test#',
  ];
  const ACCEPTED = [
    'https://api.facilioo.de',
    'https://api.test/portal',
    'https://API.TEST/',
    'http://localhost:3000',
    'http://127.0.0.1:8080/x',
    'http://[::1]:8080',
  ];

  const writeUrl = (c: ReturnType<typeof configDirIn>, baseUrl: unknown) =>
    c.write({ profiles: { home: { username: 'owner@example.com', baseUrl } } });

  it.each(ACCEPTED)('accepts %s and keeps it as written', (url) => {
    const c = configDirIn();
    writeUrl(c, url);
    expect(loadConfig(c.dir).profiles.home?.baseUrl).toBe(url);
  });

  it.each(REFUSED)(
    'refuses %j as a config error that names the file and the field, and never repeats the value',
    (url) => {
      const c = configDirIn();
      writeUrl(c, url);
      const e = thrown(() => loadConfig(c.dir));
      expect(e.message).toContain(configPath(c.dir));
      expect(e.message).toContain('profiles.home.baseUrl');
      expect(e.exitCode).toBe(EXIT.BUG);
      expect(e.hint).toBeTruthy();
      for (const secret of ['hunter2', 'Passw0rd', 'evil.test', 'access-1'])
        expect(e.message).not.toContain(secret);
      if (url !== '') expect(e.message).not.toContain(url);
    },
  );

  it('refuses a baseUrl that is not text, and accepts a profile without one', () => {
    const c = configDirIn();
    writeUrl(c, 5);
    expect(thrown(() => loadConfig(c.dir)).message).toContain('profiles.home.baseUrl');
    c.write({ profiles: { home: {} } });
    expect(loadConfig(c.dir).profiles.home?.baseUrl).toBeUndefined();
  });

  it('applies the rule of the client, in both directions, to a wider set of URLs', () => {
    const noFetch = (async () => {
      throw new Error('no network');
    }) as typeof fetch;
    const clientRefuses = (baseUrl: string): boolean => {
      try {
        new FaciliooClient({ baseUrl, fetch: noFetch });
        return false;
      } catch (e) {
        expect(isFaciliooError(e, 'INVALID_INPUT'), baseUrl).toBe(true);
        return true;
      }
    };
    const more = [
      'HTTP://LOCALHOST:80',
      'http://localhost.',
      'http://[::1]',
      'http://0.0.0.0',
      'http://127.0.0.2',
      'http://127.1',
      'https://',
      'https:///x',
      'https://api.test:abc',
      'https://api.test:8443/portal/',
      ' https://api.test',
      'https://api.test ',
      'https://api.test/a b',
      'javascript:alert(1)',
      'file:///C:/x',
      'ws://localhost',
      'https://xn--mnchen-3ya.test',
      'https://api.test/\u0000',
    ];
    for (const url of [...REFUSED, ...ACCEPTED, ...more]) {
      expect(baseUrlProblem(url) !== undefined, JSON.stringify(url)).toBe(clientRefuses(url));
    }
  });
});

describe('defaultProfile', () => {
  it('must be a valid profile name: a bad one is a config error, not a usage error', () => {
    const c = configDirIn();
    for (const bad of ['Home', '../x', '', 'a b', 5]) {
      c.write({ defaultProfile: bad });
      const e = thrown(() => loadConfig(c.dir));
      expect(e.message, JSON.stringify(bad)).toContain(
        'is not a valid facilioo config: defaultProfile',
      );
      expect(e.exitCode).toBe(EXIT.BUG);
    }
    c.write({ defaultProfile: 'home', profiles: { home: {} } });
    expect(loadConfig(c.dir).defaultProfile).toBe('home');
  });
});

describe('saveConfig validation', () => {
  const invalid = (profiles: Record<string, object>, rest: object = {}) =>
    ({ ...ConfigZ.parse({}), ...rest, profiles }) as Parameters<typeof saveConfig>[1];

  it('saves what loadConfig reads back unchanged', () => {
    const c = configDirIn();
    const cfg = ConfigZ.parse({
      defaultProfile: 'home',
      profiles: { home: { username: 'owner@example.com', baseUrl: 'http://localhost:8080' } },
    });
    saveConfig(c.dir, cfg);
    expect(loadConfig(c.dir)).toEqual(cfg);
  });

  it.each([
    ['an uppercase profile name', invalid({ Home: {} }), 'profiles.Home'],
    [
      'a base URL that is not https',
      invalid({ home: { baseUrl: 'http://hunter2.evil.test/?token=Passw0rd' } }),
      'profiles.home.baseUrl',
    ],
    [
      'a default profile that is not a name',
      invalid({}, { defaultProfile: '../x' }),
      'defaultProfile',
    ],
    [
      'an inbox time that is not a time',
      invalid({}, { inbox: { home: 'yesterday' } }),
      'inbox.home',
    ],
  ])('refuses %s with exit 4, names the first problem and writes nothing', (_name, bad, where) => {
    const c = configDirIn();
    saveConfig(c.dir, ConfigZ.parse({ profiles: { home: { username: 'owner@example.com' } } }));
    const before = c.read();
    const e = thrown(() => saveConfig(c.dir, bad));
    expect(e.exitCode).toBe(EXIT.USAGE);
    expect(e.message).toContain(where);
    for (const secret of ['hunter2', 'Passw0rd', 'evil.test', 'yesterday'])
      expect(e.message).not.toContain(secret);
    expect(c.read()).toBe(before); // the file is as it was
    expect(() => loadConfig(c.dir)).not.toThrow(); // and can still be loaded
  });

  it('creates no file when the first save is refused', () => {
    const c = configDirIn();
    thrown(() => saveConfig(c.dir, invalid({ Home: {} })));
    expect(existsSync(configPath(c.dir))).toBe(false);
  });
});
