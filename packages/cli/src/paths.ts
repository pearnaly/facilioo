import { posix, win32 } from 'node:path';
import { CliError, EXIT } from './errors.js';

type Env = Record<string, string | undefined>;

function joiner(platform: NodeJS.Platform): (...parts: string[]) => string {
  return platform === 'win32' ? win32.join : posix.join;
}

function isAbsolute(platform: NodeJS.Platform, path: string): boolean {
  return platform === 'win32' ? win32.isAbsolute(path) : posix.isAbsolute(path);
}

/**
 * A base directory taken from the environment (APPDATA, XDG_CONFIG_HOME, …). An empty value counts as unset
 * (joining '' would give the relative path 'facilioo'), and so does a relative one, as the XDG spec says.
 */
function base(platform: NodeJS.Platform, value: string | undefined): string | undefined {
  return value && isAbsolute(platform, value) ? value : undefined;
}

/** FACILIOO_CONFIG_DIR and FACILIOO_CACHE_DIR: empty is unset; a relative path would depend on where the CLI is run, so it is refused. */
function override(
  platform: NodeJS.Platform,
  name: string,
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  if (!isAbsolute(platform, value)) {
    throw new CliError(`${name} must be an absolute path (it is "${value}")`, EXIT.USAGE, {
      hint: `set ${name} to a full path, or remove the variable`,
    });
  }
  return value;
}

export function configDir(env: Env, platform: NodeJS.Platform, home: string): string {
  const set = override(platform, 'FACILIOO_CONFIG_DIR', env.FACILIOO_CONFIG_DIR);
  if (set) return set;
  const j = joiner(platform);
  if (platform === 'win32')
    return j(base(platform, env.APPDATA) ?? j(home, 'AppData', 'Roaming'), 'facilioo');
  if (platform === 'darwin') return j(home, 'Library', 'Application Support', 'facilioo');
  return j(base(platform, env.XDG_CONFIG_HOME) ?? j(home, '.config'), 'facilioo');
}

export function cacheDir(env: Env, platform: NodeJS.Platform, home: string): string {
  const set = override(platform, 'FACILIOO_CACHE_DIR', env.FACILIOO_CACHE_DIR);
  if (set) return set;
  const j = joiner(platform);
  if (platform === 'win32')
    return j(base(platform, env.LOCALAPPDATA) ?? j(home, 'AppData', 'Local'), 'facilioo');
  if (platform === 'darwin') return j(home, 'Library', 'Caches', 'facilioo');
  return j(base(platform, env.XDG_CACHE_HOME) ?? j(home, '.cache'), 'facilioo');
}
