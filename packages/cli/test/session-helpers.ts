import type { StoredTokens } from '@pearnaly/facilioo';
import type { Command } from 'commander';
import { FakeApi, json } from '../../client/test/helpers.js';
import { ConfigZ, saveConfig } from '../src/config.js';
import { exitCodeFor, formatError } from '../src/errors.js';
import { Keychain, KeychainTokenStore, rememberPassword } from '../src/keychain.js';
import { buildProgram } from '../src/program.js';
import { commandContext } from '../src/session.js';
import type { Harness } from './harness.js';

export const EMAIL = 'owner@example.com';
/** The origin of the default portal: what a profile without a base URL is bound to. */
export const ORIGIN = 'https://api.facilioo.de';

export const cfg = ConfigZ.parse({
  profiles: { home: { username: EMAIL } },
  defaultProfile: 'home',
});

/** A session whose refresh token has run out. */
export const EXPIRED: StoredTokens = {
  accessToken: 'old',
  refreshToken: 'r-old',
  refreshExpiresAt: '2026-01-01T00:00:00Z',
  accountId: 7,
};
/** A session that is good for years. */
export const LIVE: StoredTokens = { ...EXPIRED, refreshExpiresAt: '2099-01-01T00:00:00Z' };

/** Writes the config file the way `facilioo login` would, into the harness's config directory. */
export function configured(h: Harness, config: Parameters<typeof ConfigZ.parse>[0] = cfg): void {
  saveConfig(h.deps.env.FACILIOO_CONFIG_DIR!, ConfigZ.parse(config));
}

export interface Seed {
  profile?: string;
  origin?: string;
  username?: string;
  /** The stored session; null for none. Default: the expired one. */
  tokens?: StoredTokens | null;
  /** The remembered password; undefined for none. */
  password?: string;
}

/** Puts a session and a remembered password into the harness's keychain, bound the way `facilioo login` binds them. */
export async function seed(h: Harness, options: Seed = {}): Promise<Keychain> {
  const {
    profile = 'home',
    origin = ORIGIN,
    username = EMAIL,
    tokens = EXPIRED,
    password,
  } = options;
  const keychain = new Keychain(() => h.keyring.Entry);
  if (tokens !== null) await new KeychainTokenStore(keychain, profile, origin).save(tokens);
  if (password !== undefined) rememberPassword(keychain, profile, { origin, username, password });
  return keychain;
}

/** A portal that answers 401 to everything and refuses the refresh token and the login with the given statuses. */
export function refusingPortal(refresh = 401, login = 401): FakeApi {
  return new FakeApi()
    .on('GET', '/api/parties/myself', json(401))
    .on('POST', '/api/auth/refresh', json(refresh))
    .on('POST', '/api/auth/login', json(login));
}

/** The error a promise rejects with; fails the test when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to fail');
}

/** The error a function throws; fails the test when it does not throw. */
export function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to throw');
}

/** Runs a throwaway command that opens the client the way real commands do, and reports what `main` would. */
export async function runProbe(h: Harness, ...args: string[]) {
  const program = buildProgram(h.deps);
  program.command('probe').action(async (_options: unknown, cmd: Command) => {
    const { client } = commandContext(h.deps, cmd);
    await client.parties.myself();
  });
  try {
    await program.parseAsync(['node', 'facilioo', ...args]);
  } catch (error) {
    return { error, exit: exitCodeFor(error), text: formatError(error) };
  }
  return { error: undefined, exit: 0, text: '' };
}
