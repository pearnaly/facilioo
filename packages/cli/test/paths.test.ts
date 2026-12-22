import { describe, expect, it } from 'vitest';
import { CliError, EXIT } from '../src/errors.js';
import { cacheDir, configDir } from '../src/paths.js';

function thrown(fn: () => unknown): CliError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error('expected the call to throw');
}

describe('paths: relative values', () => {
  it('ignores a relative XDG_CONFIG_HOME or XDG_CACHE_HOME, as the XDG spec says', () => {
    expect(configDir({ XDG_CONFIG_HOME: 'cfg' }, 'linux', '/home/u')).toBe(
      '/home/u/.config/facilioo',
    );
    expect(configDir({ XDG_CONFIG_HOME: './cfg' }, 'linux', '/home/u')).toBe(
      '/home/u/.config/facilioo',
    );
    expect(cacheDir({ XDG_CACHE_HOME: '../cache' }, 'linux', '/home/u')).toBe(
      '/home/u/.cache/facilioo',
    );
    expect(configDir({ XDG_CONFIG_HOME: '/abs' }, 'linux', '/home/u')).toBe('/abs/facilioo');
  });

  it('ignores a relative APPDATA or LOCALAPPDATA', () => {
    expect(configDir({ APPDATA: 'Roaming' }, 'win32', 'C:\\U')).toBe(
      'C:\\U\\AppData\\Roaming\\facilioo',
    );
    expect(cacheDir({ LOCALAPPDATA: 'C:Local' }, 'win32', 'C:\\U')).toBe(
      'C:\\U\\AppData\\Local\\facilioo',
    );
    expect(cacheDir({ LOCALAPPDATA: 'D:\\Local' }, 'win32', 'C:\\U')).toBe('D:\\Local\\facilioo');
  });

  it('refuses a relative FACILIOO_CONFIG_DIR or FACILIOO_CACHE_DIR with exit 4 and a clear message', () => {
    const a = thrown(() => configDir({ FACILIOO_CONFIG_DIR: 'rel/cfg' }, 'linux', '/home/u'));
    expect(a.exitCode).toBe(EXIT.USAGE);
    expect(a.message).toContain('FACILIOO_CONFIG_DIR');
    expect(a.message).toContain('absolute');
    expect(a.message).toContain('rel/cfg');
    expect(a.hint).toBeTruthy();
    const b = thrown(() => cacheDir({ FACILIOO_CACHE_DIR: '.\\cache' }, 'win32', 'C:\\U'));
    expect(b.exitCode).toBe(EXIT.USAGE);
    expect(b.message).toContain('FACILIOO_CACHE_DIR');
    // A path with a drive but no root is relative to that drive's current directory.
    expect(() => configDir({ FACILIOO_CONFIG_DIR: 'C:cfg' }, 'win32', 'C:\\U')).toThrow(CliError);
  });

  it('accepts an absolute override, and treats an empty one as unset', () => {
    expect(configDir({ FACILIOO_CONFIG_DIR: '/abs/cfg' }, 'linux', '/home/u')).toBe('/abs/cfg');
    expect(configDir({ FACILIOO_CONFIG_DIR: 'D:\\cfg' }, 'win32', 'C:\\U')).toBe('D:\\cfg');
    expect(configDir({ FACILIOO_CONFIG_DIR: '\\\\server\\share\\cfg' }, 'win32', 'C:\\U')).toBe(
      '\\\\server\\share\\cfg',
    );
    expect(configDir({ FACILIOO_CONFIG_DIR: '' }, 'linux', '/home/u')).toBe(
      '/home/u/.config/facilioo',
    );
    expect(cacheDir({ FACILIOO_CACHE_DIR: '' }, 'darwin', '/Users/u')).toBe(
      '/Users/u/Library/Caches/facilioo',
    );
  });
});
