import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { FaciliooError, type ErrorCode } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveProfile, saveConfig, ConfigZ } from '../src/config.js';
import type { InputStream } from '../src/deps.js';
import { CliError, EXIT, exitCodeFor, exitCodeForErrorCode, formatError } from '../src/errors.js';
import {
  autoTable,
  day,
  htmlToText,
  kv,
  label,
  READ_STATUS,
  table,
  toJson,
} from '../src/output.js';
import { cacheDir, configDir } from '../src/paths.js';
import { harness } from './harness.js';

/** The error `fn` throws; fails the test when it does not throw. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to throw');
}

/** A stdin that records the name of every property read from it: a read, a listener, isTTY, setRawMode. */
function probedStdin(): { stdin: InputStream; touched: string[] } {
  const touched: string[] = [];
  const stdin = new Proxy(new Readable({ read() {} }), {
    get(target, prop, receiver) {
      touched.push(String(prop));
      return Reflect.get(target, prop, receiver);
    },
  }) as InputStream;
  return { stdin, touched };
}

describe('program', () => {
  it('prints the version', async () => {
    const h = harness();
    expect(await h.run('--version')).toBe(0);
    expect(h.out()).toContain('0.1.0');
  });

  it('exits 4 on an unknown command', async () => {
    const h = harness();
    expect(await h.run('frobnicate')).toBe(4);
  });

  it('prints help to stdout and exits 0', async () => {
    const h = harness();
    expect(await h.run('--help')).toBe(0);
    expect(h.out()).toContain('Usage: facilioo');
    expect(h.out()).toContain('--profile <name>');
    expect(h.out()).toContain('--json');
    expect(h.err()).toBe('');
  });

  it('answers --version and --help without touching the keychain, the network or stdin', async () => {
    const h = harness();
    h.deps.keyring = () => {
      throw new Error('the keychain was touched');
    };
    h.deps.fetch = () => {
      throw new Error('the network was touched');
    };
    const { stdin, touched } = probedStdin();
    h.deps.stdin = stdin;
    expect(await h.run('--version')).toBe(0);
    expect(await h.run('--help')).toBe(0);
    expect(h.err()).toBe('');
    expect(touched).toEqual([]);
  });

  it('would notice a command that uses stdin (the probe works)', () => {
    const { stdin, touched } = probedStdin();
    void stdin.isTTY;
    void stdin.setRawMode;
    stdin.resume();
    expect(touched.slice(0, 3)).toEqual(['isTTY', 'setRawMode', 'resume']);
  });
});

describe('paths', () => {
  it('honours the overrides and the platform defaults', () => {
    expect(configDir({ FACILIOO_CONFIG_DIR: '/x' }, 'linux', '/home/u')).toBe('/x');
    expect(configDir({ APPDATA: 'C:\\U\\AppData\\Roaming' }, 'win32', 'C:\\U')).toMatch(
      /Roaming[\\/]facilioo$/,
    );
    expect(configDir({}, 'linux', '/home/u')).toBe('/home/u/.config/facilioo');
    expect(configDir({ XDG_CONFIG_HOME: '/cfg' }, 'linux', '/home/u')).toBe('/cfg/facilioo');
    expect(cacheDir({ LOCALAPPDATA: 'C:\\U\\AppData\\Local' }, 'win32', 'C:\\U')).toMatch(
      /Local[\\/]facilioo$/,
    );
    expect(cacheDir({}, 'linux', '/home/u')).toBe('/home/u/.cache/facilioo');
  });

  it('falls back to the home directory on Windows and macOS', () => {
    expect(configDir({}, 'win32', 'C:\\U')).toBe('C:\\U\\AppData\\Roaming\\facilioo');
    expect(cacheDir({}, 'win32', 'C:\\U')).toBe('C:\\U\\AppData\\Local\\facilioo');
    expect(configDir({}, 'darwin', '/Users/u')).toBe(
      '/Users/u/Library/Application Support/facilioo',
    );
    expect(cacheDir({}, 'darwin', '/Users/u')).toBe('/Users/u/Library/Caches/facilioo');
    expect(cacheDir({ XDG_CACHE_HOME: '/c' }, 'linux', '/home/u')).toBe('/c/facilioo');
    expect(cacheDir({ FACILIOO_CACHE_DIR: '/y' }, 'win32', 'C:\\U')).toBe('/y');
  });

  it('treats an empty variable as unset, so the directory never becomes the relative path "facilioo"', () => {
    expect(configDir({ APPDATA: '' }, 'win32', 'C:\\U')).toBe('C:\\U\\AppData\\Roaming\\facilioo');
    expect(cacheDir({ LOCALAPPDATA: '' }, 'win32', 'C:\\U')).toBe(
      'C:\\U\\AppData\\Local\\facilioo',
    );
    expect(configDir({ XDG_CONFIG_HOME: '' }, 'linux', '/home/u')).toBe('/home/u/.config/facilioo');
    expect(cacheDir({ XDG_CACHE_HOME: '' }, 'linux', '/home/u')).toBe('/home/u/.cache/facilioo');
    expect(configDir({ FACILIOO_CONFIG_DIR: '', XDG_CONFIG_HOME: '' }, 'linux', '/home/u')).toBe(
      '/home/u/.config/facilioo',
    );
    expect(cacheDir({ FACILIOO_CACHE_DIR: '' }, 'darwin', '/Users/u')).toBe(
      '/Users/u/Library/Caches/facilioo',
    );
  });
});

describe('config', () => {
  it('round-trips and defaults', () => {
    const h = harness();
    const dir = h.deps.env.FACILIOO_CONFIG_DIR!;
    expect(loadConfig(dir)).toEqual(ConfigZ.parse({}));
    const cfg = ConfigZ.parse({
      profiles: { home: { username: 'owner@example.com' } },
      defaultProfile: 'home',
    });
    saveConfig(dir, cfg);
    expect(loadConfig(dir)).toEqual(cfg);
  });

  it('creates the directory and leaves no temporary file behind', () => {
    const h = harness();
    const dir = join(h.dir, 'not', 'yet', 'there');
    saveConfig(dir, ConfigZ.parse({}));
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('refuses a file that is not valid JSON or not a config, as a bug-class error', () => {
    const h = harness();
    const dir = h.deps.env.FACILIOO_CONFIG_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), '{ not json');
    const unreadable = thrown(() => loadConfig(dir));
    expect(unreadable).toBeInstanceOf(CliError);
    expect((unreadable as Error).message).toMatch(/cannot read .*config\.json/);
    expect(exitCodeFor(unreadable)).toBe(EXIT.BUG);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ version: 'one' }));
    const invalid = thrown(() => loadConfig(dir));
    expect((invalid as Error).message).toMatch(/is not a valid facilioo config: version/);
    expect(exitCodeFor(invalid)).toBe(EXIT.BUG);
  });

  it('does not create anything when it only reads', () => {
    const h = harness();
    loadConfig(h.deps.env.FACILIOO_CONFIG_DIR!);
    expect(existsSync(h.deps.env.FACILIOO_CONFIG_DIR!)).toBe(false);
  });

  it('resolves the profile from flag, environment, default, or the only one', () => {
    const one = ConfigZ.parse({ profiles: { a: {} } });
    const two = ConfigZ.parse({ profiles: { a: {}, b: {} } });
    expect(resolveProfile(two, 'b', {})).toBe('b');
    expect(resolveProfile(two, undefined, { FACILIOO_PROFILE: 'a' })).toBe('a');
    expect(resolveProfile({ ...two, defaultProfile: 'b' }, undefined, {})).toBe('b');
    expect(resolveProfile(one, undefined, {})).toBe('a');
    expect(() => resolveProfile(two, undefined, {})).toThrow(/several profiles/);
    expect(() => resolveProfile(ConfigZ.parse({}), undefined, {})).toThrow(/no profile/);
    expect(() => resolveProfile(one, '../x', {})).toThrow(/invalid profile name/);
  });

  it('prefers the flag over the environment over the default, and checks every source', () => {
    const cfg = ConfigZ.parse({ profiles: { a: {}, b: {}, c: {} }, defaultProfile: 'c' });
    expect(resolveProfile(cfg, 'a', { FACILIOO_PROFILE: 'b' })).toBe('a');
    expect(resolveProfile(cfg, undefined, { FACILIOO_PROFILE: 'b' })).toBe('b');
    expect(resolveProfile(cfg, undefined, {})).toBe('c');
    expect(() => resolveProfile(cfg, undefined, { FACILIOO_PROFILE: '..\\x' })).toThrow(
      /invalid profile name/,
    );
    expect(() => resolveProfile(cfg, undefined, { FACILIOO_PROFILE: 'a/b' })).toThrow(
      /invalid profile name/,
    );
  });

  it('sends a missing profile to login (exit 1) and an ambiguous one to --profile (exit 4)', () => {
    const none = thrown(() => resolveProfile(ConfigZ.parse({}), undefined, {}));
    expect(exitCodeFor(none)).toBe(EXIT.LOGIN);
    expect(formatError(none)).toContain('hint: run: facilioo login');
    const many = thrown(() =>
      resolveProfile(ConfigZ.parse({ profiles: { a: {}, b: {} } }), undefined, {}),
    );
    expect(exitCodeFor(many)).toBe(EXIT.USAGE);
    expect(formatError(many)).toContain('hint: pass --profile <name>');
  });
});

describe('errors', () => {
  it.each([
    [new FaciliooError('AUTH_REQUIRED', 'x'), 1],
    [new FaciliooError('AUTH_FAILED', 'x'), 1],
    [new FaciliooError('NETWORK', 'x'), 2],
    [new FaciliooError('RATE_LIMITED', 'x'), 2],
    [new FaciliooError('HTTP_ERROR', 'x', { status: 503 }), 2],
    [new FaciliooError('HTTP_ERROR', 'x', { status: 400 }), 3],
    [new FaciliooError('FORBIDDEN', 'x'), 3],
    [new FaciliooError('NOT_FOUND', 'x'), 3],
    [new FaciliooError('INVALID_INPUT', 'x'), 4],
    [new FaciliooError('SCHEMA_MISMATCH', 'x'), 10],
    [new CliError('x', 4), 4],
    [new Error('boom'), 10],
  ])('maps %s to exit %i', (e, code) => {
    expect(exitCodeFor(e)).toBe(code);
  });

  it('maps every error code of the client, and an unknown one to a bug', () => {
    // `satisfies Record<ErrorCode, number>` makes a new client code fail typecheck here too.
    const expected = {
      AUTH_REQUIRED: 1,
      AUTH_FAILED: 1,
      FORBIDDEN: 3,
      NOT_FOUND: 3,
      RATE_LIMITED: 2,
      NETWORK: 2,
      HTTP_ERROR: 3,
      SCHEMA_MISMATCH: 10,
      UNEXPECTED: 10,
      INVALID_INPUT: 4,
      FILE_TOO_LARGE: 3,
    } satisfies Record<ErrorCode, number>;
    for (const [code, exit] of Object.entries(expected)) {
      expect(exitCodeForErrorCode(code as ErrorCode)).toBe(exit);
    }
    expect(exitCodeForErrorCode('HTTP_ERROR', 500)).toBe(2);
    expect(exitCodeForErrorCode('HTTP_ERROR', 499)).toBe(3);
    // A code from a newer client must not turn into exit 0 (undefined).
    expect(exitCodeForErrorCode('SOMETHING_NEW' as ErrorCode)).toBe(10);
  });

  it('recognises a client error by its brand, not by its class', () => {
    class Foreign extends Error {
      code = 'NETWORK';
    }
    expect(exitCodeFor(Object.assign(new Error('x'), { code: 'NETWORK' }))).toBe(10);
    expect(exitCodeFor(new Foreign('x'))).toBe(10);
    Object.defineProperty(Foreign.prototype, Symbol.for('@pearnaly/facilioo/FaciliooError'), {
      value: true,
    });
    expect(exitCodeFor(new Foreign('x'))).toBe(2);
  });

  it('adds a hint for a missing login', () => {
    expect(formatError(new FaciliooError('AUTH_REQUIRED', 'session expired'))).toBe(
      'error: session expired\nhint: run: facilioo login\n',
    );
  });

  it('adds the other hints, and none where there is nothing to say', () => {
    expect(formatError(new FaciliooError('AUTH_FAILED', 'refused'))).toContain(
      'hint: check the e-mail address',
    );
    expect(formatError(new FaciliooError('FORBIDDEN', 'no'))).toContain(
      'hint: your account may not do this',
    );
    expect(formatError(new FaciliooError('SCHEMA_MISMATCH', 'odd'))).toContain(
      'hint: the portal answered',
    );
    expect(formatError(new FaciliooError('NOT_FOUND', 'gone'))).toBe('error: gone\n');
    expect(formatError(new CliError('bad', 4, { hint: 'try again' }))).toBe(
      'error: bad\nhint: try again\n',
    );
    expect(formatError(new CliError('bad', 4))).toBe('error: bad\n');
    expect(formatError('just a string')).toMatch(
      /^error: just a string\nhint: this looks like a bug/,
    );
  });

  it('prints the message and hint only: never the cause or a stack', () => {
    const signed = 'https://files.example.com/x?X-Amz-Signature=SECRET123';
    const cause = new Error(`GET ${signed} failed`);
    for (const e of [
      new FaciliooError('NETWORK', 'could not reach the portal', { cause }),
      new CliError('keychain unavailable', 10, { cause, hint: 'reinstall' }),
      new Error('plain failure', { cause }),
    ]) {
      const text = formatError(e);
      expect(text).not.toContain('SECRET123');
      expect(text).not.toContain(signed);
      expect(text).not.toMatch(/\n\s+at /);
      expect(text.split('\n').filter((l) => l !== '').length).toBeLessThanOrEqual(2);
    }
  });
});

describe('output', () => {
  it('formats tables, key-value blocks and HTML', () => {
    expect(
      table(
        [{ a: 1, b: 'x' }],
        [
          { header: 'A', value: (r) => r.a },
          { header: 'B', value: (r) => r.b },
        ],
      ),
    ).toBe('A  B\n1  x\n');
    expect(table([], [{ header: 'A', value: () => 1 }])).toBe('(none)\n');
    expect(
      kv([
        ['id', 1],
        ['empty', null],
        ['name', 'x'],
      ]),
    ).toBe('id    1\nname  x\n');
    expect(htmlToText('<p>Hallo&nbsp;<b>Welt</b></p><ul><li>a</li></ul>')).toBe('Hallo Welt\n- a');
    expect(autoTable([{ id: 1, created: 'x', value: 3, nested: { a: 1 } }])).toBe(
      'ID  VALUE\n1   3\n',
    );
  });

  it('pads columns, shortens long cells and flattens whitespace', () => {
    const rows = [
      { id: 1, name: 'a\n  b' },
      { id: 22, name: 'x'.repeat(100) },
    ];
    const text = table(rows, [
      { header: 'ID', value: (r) => r.id },
      { header: 'NAME', value: (r) => r.name, max: 10 },
    ]);
    expect(text).toBe(`ID  NAME\n1   a b\n22  ${'x'.repeat(9)}…\n`);
  });

  it('leaves out empty values and prints nothing for an empty block', () => {
    expect(
      kv([
        ['a', undefined],
        ['b', ''],
      ]),
    ).toBe('');
    expect(
      kv([
        ['a', 0],
        ['bb', false],
      ]),
    ).toBe('a   0\nbb  false\n');
  });

  it('turns an auto table into snake-case headers and skips noise and nested values', () => {
    const text = autoTable([
      { id: 7, propertyId: 101, deleted: false, lastModified: 'x', title: 'Roof', tags: ['a'] },
    ]);
    expect(text).toBe('ID  PROPERTY_ID  TITLE\n7   101          Roof\n');
    expect(autoTable([])).toBe('(none)\n');
  });

  it('converts HTML entities and line breaks', () => {
    expect(htmlToText(null)).toBe('');
    expect(htmlToText('a<br/>b<br>c')).toBe('a\nb\nc');
    expect(htmlToText('1 &lt; 2 &amp;&amp; 3 &gt; 2 &quot;q&quot; &#39;s&#39;')).toBe(
      `1 < 2 && 3 > 2 "q" 's'`,
    );
    expect(htmlToText('<p>a</p><p></p><p></p><p>b</p>')).toBe('a\n\nb');
  });

  it('prints dates, labels and JSON', () => {
    expect(day('2026-12-20T12:00:00Z')).toBe('2026-12-20');
    expect(day(null)).toBe('');
    expect(day('nonsense')).toBe('');
    expect(label(READ_STATUS, 1)).toBe('accepted');
    expect(label(READ_STATUS, 9)).toBe('9');
    expect(label(READ_STATUS, null)).toBe('');
    expect(toJson({ a: 1 })).toBe('{\n  "a": 1\n}\n');
  });
});
