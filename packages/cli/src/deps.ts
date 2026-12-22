import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import type { Readable } from 'node:stream';
import { CliError, EXIT } from './errors.js';
import { processSignals, type SignalHost } from './signals.js';

export interface KeyringEntry {
  getPassword(): string | null | undefined;
  setPassword(password: string): void;
  deleteCredential(): boolean;
}

export type EntryConstructor = new (service: string, account: string) => KeyringEntry;

export interface Writable {
  /** `callback` is called when the chunk has been handled (or failed), as with a Node stream. Optional to use. */
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
}

export interface InputStream extends Readable {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

/** Everything the CLI touches outside its own code, so tests can replace it. */
export interface CliDeps {
  stdout: Writable;
  stderr: Writable;
  stdin: InputStream;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homedir: string;
  cwd: () => string;
  /** Loaded on first use, so a broken native keychain module cannot break --help. */
  keyring: () => EntryConstructor;
  fetch: typeof fetch;
  now: () => Date;
  /** What a long run listens to for Ctrl+C, `kill` and a closed window (the process, unless a test passes a stand-in). */
  signals?: SignalHost;
  /**
   * Called once a write is about to go out (see `ProcessGuards.hold`): from then on a closed stdout or stderr must not end the
   * process before the outcome of the write has been reported. The real process passes the hold of its guards; tests leave it out.
   */
  holdOnClosedStream?: () => void;
  /**
   * How a file from the portal is marked as coming from the internet on Windows (see web-mark.ts): given the path of the file,
   * it writes the stream or throws. Default: the NTFS stream `Zone.Identifier`. For tests.
   */
  markWeb?: (path: string) => void;
}

const KEYRING_FAILED = 'the OS keychain module (@napi-rs/keyring) could not be loaded';
const KEYRING_HINT = 'reinstall the package (npm install), then try again';

/**
 * The native keychain module. `requireModule` is how tests keep the real module out of it. Node caches
 * what `require` loads, so asking again is cheap.
 */
export function loadKeyring(
  requireModule: (id: string) => unknown = createRequire(import.meta.url),
): EntryConstructor {
  let entry: unknown;
  try {
    entry = (requireModule('@napi-rs/keyring') as { Entry?: unknown } | null | undefined)?.Entry;
  } catch (e) {
    throw new CliError(KEYRING_FAILED, EXIT.BUG, { cause: e, hint: KEYRING_HINT });
  }
  if (typeof entry !== 'function')
    throw new CliError(KEYRING_FAILED, EXIT.BUG, { hint: KEYRING_HINT });
  return entry as EntryConstructor;
}

export function defaultDeps(): CliDeps {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin as InputStream,
    env: process.env,
    platform: process.platform,
    homedir: homedir(),
    cwd: () => process.cwd(),
    keyring: () => loadKeyring(),
    fetch: globalThis.fetch.bind(globalThis),
    now: () => new Date(),
    signals: processSignals(),
  };
}
