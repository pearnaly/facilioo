import { randomBytes } from 'node:crypto';
import { DEFAULT_BASE_URL, type StoredTokens, type TokenStore } from '@pearnaly/facilioo';
import type { EntryConstructor, KeyringEntry } from './deps.js';
import { CliError, codeOf, EXIT } from './errors.js';

export const KEYRING_SERVICE = 'facilioo-cli';
/** Windows allows 1280 UTF-16 code units per secret (a `string`'s `length`); 1000 leaves headroom. */
export const MAX_CREDENTIAL_CHARS = 1000;
const NONCE_RE = /^[0-9a-f]{12}$/;
/** Every chunk starts with the save's nonce (12 hex digits) and a colon; the header counts in the budget. */
export const CHUNK_HEADER_CHARS = 13;
/** What of the value one chunk can hold. */
const PIECE_CHARS = MAX_CREDENTIAL_CHARS - CHUNK_HEADER_CHARS;
/** What every marker of every version starts with. A stored value that starts like this is never a plain secret. */
const MARKER_PREFIX = 'facilioo-chunked:';
/** The marker: `facilioo-chunked:v3:<a|b>:<number of chunks>:<nonce>`. Any other marker (an earlier format, a later one) reads as unset. */
const MARKER_RE = /^facilioo-chunked:v3:([ab]):([1-9]\d?):([0-9a-f]{12})$/;
/** What a marker of this version claims, even when it is not quite right, for cleaning up after it. */
const CLAIM_RE = /^facilioo-chunked:v3:([ab]):(\d{1,4})(?::|$)/;
/** The most chunks a secret can have (about 63,000 units of value), and the most that any marker's claim is believed. */
export const MAX_CHUNKS = 64;
/** How often a read starts over when the secret is replaced while it is being read. */
const READ_TRIES = 3;
/** The two messages the keyring module has for an entry that is not there, word for word. */
const NO_ENTRY_MESSAGES: ReadonlySet<string> = new Set([
  'No matching credential found', // @napi-rs/keyring 2.x (keyring-core)
  'No matching entry found in secure storage', // earlier releases
]);

export type SecretName = 'tokens' | 'password';
type ChunkSet = 'a' | 'b';

/** What a keychain call is part of, so that an error names what the person was doing, not the step that failed. */
interface Scope {
  action: 'read' | 'save' | 'delete';
  key: string;
}

/**
 * The module answers null / false for a missing entry and does not throw for it; the code and the two exact
 * messages cover a backend that does. A message that merely sounds like it ("no entry in the locked collection") is a failure.
 */
function isNoEntry(e: unknown): boolean {
  try {
    if (codeOf(e) === 'NoEntry') return true;
    return e instanceof Error && NO_ENTRY_MESSAGES.has(e.message);
  } catch {
    return false;
  }
}

function hintFor(code: string | undefined): string {
  switch (code) {
    case 'NoStorageAccess': // macOS: locked keychain or a refused prompt; Linux: a locked collection
      return 'unlock the OS keychain (and allow access when it asks), then try again';
    case 'PlatformFailure': // Linux without a D-Bus session or a Secret Service
      return 'the OS keychain cannot be reached; on Linux it needs a running Secret Service (GNOME Keyring, KWallet or KeePassXC) in a desktop session';
    default:
      return 'make sure the OS keychain is unlocked and reachable, then try again';
  }
}

/**
 * The error for a failed keychain call. Its message names the secret (`home/tokens`), never its value, and
 * nothing of the native error's own text: that text is not ours to vouch for. The native error stays as `cause`.
 */
function keychainError(cause: unknown, { action, key }: Scope): CliError {
  const error = new CliError(`could not ${action} "${key}" in the OS keychain`, EXIT.BUG, {
    cause,
    hint: hintFor(codeOf(cause)),
  });
  if (action === 'read') readFailures.add(error);
  return error;
}

/** The errors of keychain reads that failed, so that a caller can tell them from a failed save or delete without reading the message. */
const readFailures = new WeakSet<Error>();

/** Whether `e` is what a failed read of a keychain entry throws (the entry's name is in its message). */
export function isKeychainReadFailure(e: unknown): e is CliError {
  return e instanceof CliError && readFailures.has(e);
}

/** A CliError that already explains itself (the keychain module could not be loaded) is kept as it is. */
function asCliError(e: unknown, scope: Scope): CliError {
  return e instanceof CliError ? e : keychainError(e, scope);
}

/** Pieces of at most PIECE_CHARS UTF-16 units, none ending between the two halves of an emoji. */
function splitIntoChunks(value: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + PIECE_CHARS, value.length);
    const code = value.charCodeAt(end - 1);
    if (end < value.length && code >= 0xd800 && code <= 0xdbff) end -= 1; // never split a surrogate pair
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

const slot = (key: string, set: ChunkSet, index: number) => `${key}__${set}${index}`;
const otherSet = (set: ChunkSet): ChunkSet => (set === 'a' ? 'b' : 'a');

interface Marker {
  set: ChunkSet;
  count: number;
  nonce: string;
}

/** The marker of a chunked secret, or undefined for anything that is not a marker of this version (or claims too many chunks). */
function parseMarker(stored: string): Marker | undefined {
  const m = MARKER_RE.exec(stored);
  if (!m) return undefined;
  const count = Number(m[2]);
  return count <= MAX_CHUNKS ? { set: m[1] as ChunkSet, count, nonce: m[3]! } : undefined;
}

function randomNonce(): string {
  return randomBytes(6).toString('hex');
}

/**
 * Secrets in the OS keychain, one entry per secret: `<profile>/tokens` and `<profile>/password`.
 *
 * A value of up to MAX_CREDENTIAL_CHARS units is the entry itself. A longer one is split into chunks and the
 * entry then holds a marker: `facilioo-chunked:v3:<set>:<count>:<nonce>`. The chunks live in one of two sets,
 * `<key>__a<i>` or `<key>__b<i>`, and each starts with the save's nonce. A save writes its chunks into the set
 * that the entry does not use, switches the entry over with one write (the marker, or a short value), and only
 * then removes the old chunks. So a reader finds either the whole old value or the whole new one, never nothing
 * in between, and a failing save leaves the old value as it was. Once the entry has switched, removing the old
 * chunks is best effort: a failure there is not a failure of the save (see `tidy`). A reader takes a chunk only
 * if its nonce is the marker's: chunks of two saves are never put together, whatever the number of chunks.
 * When a chunk is missing or foreign the reader looks at the entry again; if it changed (a save landed
 * meanwhile) it starts over, and if not, the secret is damaged and reads as unset.
 *
 * Failures of the OS keychain (locked, no Secret Service, an entry that cannot be made) come out as a
 * CliError with exit code 10 and a hint. Nothing a caller passes in is ever part of an error message.
 */
export class Keychain {
  /** @param newNonce 12 lower-case hex digits, new on every call; tests pass their own. */
  constructor(
    private readonly entry: () => EntryConstructor,
    private readonly newNonce: () => string = randomNonce,
  ) {}

  private open(storageKey: string): KeyringEntry {
    const Entry = this.entry();
    return new Entry(KEYRING_SERVICE, storageKey);
  }

  private read(storageKey: string, scope: Scope): string | undefined {
    try {
      return this.open(storageKey).getPassword() ?? undefined;
    } catch (e) {
      if (!(e instanceof CliError) && isNoEntry(e)) return undefined;
      throw asCliError(e, scope);
    }
  }

  private write(storageKey: string, scope: Scope, value: string): void {
    try {
      this.open(storageKey).setPassword(value);
    } catch (e) {
      throw asCliError(e, scope);
    }
  }

  private remove(storageKey: string, scope: Scope): void {
    try {
      this.open(storageKey).deleteCredential();
    } catch (e) {
      if (!(e instanceof CliError) && isNoEntry(e)) return;
      throw asCliError(e, scope);
    }
  }

  /**
   * Which chunk set the entry points to and how many chunks it claims (never more than MAX_CHUNKS), for a
   * value that is chunked; undefined for a plain value, no value, or an entry that cannot be read. An entry
   * that cannot be read must still be removable and replaceable, so a failure here is not an error: the
   * callers then clean up by scanning instead of by the claim.
   */
  private currentMarker(key: string, scope: Scope): { set: ChunkSet; count: number } | undefined {
    let stored: string | undefined;
    try {
      stored = this.read(key, scope);
    } catch {
      return undefined;
    }
    const m = stored === undefined ? null : CLAIM_RE.exec(stored);
    return m ? { set: m[1] as ChunkSet, count: Math.min(Number(m[2]), MAX_CHUNKS) } : undefined;
  }

  /**
   * Deletes the chunks of one set from `from` on, up to the one before the first missing slot above `from` or up
   * to `claimed`, whichever reaches further (both are at most MAX_CHUNKS). The scan catches what an interrupted write
   * left (chunks, no marker); the claim catches what is left behind a gap, a chunk that something else deleted.
   * Chunks are written upwards from 0 and removed from the top down, so the slots that exist are a run from 0,
   * however an interruption fell.
   */
  private clearSet(key: string, set: ChunkSet, from: number, claimed: number, scope: Scope): void {
    let end = from;
    while (end < MAX_CHUNKS && this.read(slot(key, set, end), scope) !== undefined) end += 1;
    for (let i = Math.max(end, claimed) - 1; i >= from; i--) this.remove(slot(key, set, i), scope);
  }

  /** The whole value of a marker, or undefined when a chunk is missing, empty or from another save. */
  private readChunks(key: string, marker: Marker, scope: Scope): string | undefined {
    const header = `${marker.nonce}:`;
    const parts: string[] = [];
    for (let i = 0; i < marker.count; i++) {
      const part = this.read(slot(key, marker.set, i), scope);
      if (part === undefined || !part.startsWith(header) || part.length === header.length)
        return undefined;
      parts.push(part.slice(header.length));
    }
    return parts.join('');
  }

  get(profile: string, name: SecretName): string | undefined {
    const key = `${profile}/${name}`;
    const scope: Scope = { action: 'read', key };
    let stored = this.read(key, scope);
    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      if (stored === undefined) return undefined;
      if (!stored.startsWith(MARKER_PREFIX)) return stored;
      const marker = parseMarker(stored);
      if (!marker) return undefined; // a marker of another version, or a damaged one: never its own text as the secret
      const value = this.readChunks(key, marker, scope);
      if (value !== undefined) return value;
      // A chunk is missing or foreign: either the secret is damaged, or a save switched the entry while we were
      // reading. The entry says which: if it changed, read what it points to now.
      const again = this.read(key, scope);
      if (again === stored) return undefined;
      stored = again;
    }
    return undefined;
  }

  set(profile: string, name: SecretName, value: string): void {
    const key = `${profile}/${name}`;
    const scope: Scope = { action: 'save', key };
    // A value that starts like a marker is chunked as well, so that it reads back as itself.
    const chunks =
      value.length > MAX_CREDENTIAL_CHARS || value.startsWith(MARKER_PREFIX)
        ? splitIntoChunks(value)
        : [];
    if (chunks.length > MAX_CHUNKS) {
      throw new CliError(
        `could not save "${key}" in the OS keychain: the value is too long`,
        EXIT.BUG,
      );
    }
    let nonce = '';
    if (chunks.length > 0) {
      nonce = this.newNonce();
      if (!NONCE_RE.test(nonce))
        throw new CliError('the nonce for a chunked save is not 12 hex digits', EXIT.BUG);
    }
    const current = this.currentMarker(key, scope);
    const claimOf = (set: ChunkSet) => (current?.set === set ? current.count : 0);
    if (chunks.length === 0) {
      this.write(key, scope, value); // the switch: from here on the entry is the new value
      this.tidy(
        ...(['a', 'b'] as const).map(
          (set) => () => this.clearSet(key, set, 0, claimOf(set), scope),
        ),
      );
      return;
    }
    const target: ChunkSet = current?.set === 'a' ? 'b' : 'a';
    const old = otherSet(target);
    chunks.forEach((chunk, i) => this.write(slot(key, target, i), scope, `${nonce}:${chunk}`));
    this.write(key, scope, `${MARKER_PREFIX}v3:${target}:${chunks.length}:${nonce}`); // the switch
    this.tidy(
      () => this.clearSet(key, old, 0, claimOf(old), scope),
      () => this.clearSet(key, target, chunks.length, 0, scope), // what a longer earlier write into this set left behind
    );
  }

  /**
   * Removes what the previous value left behind, once the entry points to the new one. Best effort, and a
   * failure here must not fail the save: the new value is stored and read back whole, and what remains is only
   * the chunks of the old value, which nothing reads. The next save or delete finds them (by the scan, or by the
   * count that the entry claims) and removes them. Reporting the failure would tell the caller that its save
   * failed (the client would fail a login that did succeed) for the sake of a leftover that is harmless.
   * `delete` is different and does report: its job is the removal.
   */
  private tidy(...steps: (() => void)[]): void {
    for (const step of steps) {
      try {
        step();
      } catch {
        // leftovers only
      }
    }
  }

  delete(profile: string, name: SecretName): void {
    const key = `${profile}/${name}`;
    const scope: Scope = { action: 'delete', key };
    const current = this.currentMarker(key, scope); // before the entry goes
    this.remove(key, scope); // from here on the secret reads as unset, whatever happens to the chunks
    for (const set of ['a', 'b'] as const)
      this.clearSet(key, set, 0, current?.set === set ? current.count : 0, scope);
  }
}

/** The four fields of StoredTokens, or null for anything else. Unknown fields are dropped. */
function readTokens(value: unknown): StoredTokens | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { accessToken, refreshToken, refreshExpiresAt, accountId } = value as Record<
    string,
    unknown
  >;
  if (
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof refreshToken !== 'string' ||
    refreshToken === '' ||
    typeof refreshExpiresAt !== 'string' ||
    typeof accountId !== 'number' ||
    !Number.isSafeInteger(accountId)
  ) {
    return null;
  }
  return { accessToken, refreshToken, refreshExpiresAt, accountId };
}

/**
 * The origin (scheme, host and port) that a profile talks to: its base URL, or the default portal. What the
 * stored secrets are bound to. A base URL that is no URL is a CliError (the config was edited by hand).
 */
export function portalOrigin(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl || DEFAULT_BASE_URL).origin;
  } catch (cause) {
    throw new CliError('the base URL of the profile is not a URL', EXIT.USAGE, {
      cause,
      hint: 'fix "baseUrl" of the profile in the config file, or remove it',
    });
  }
}

/**
 * The client's token store, backed by the keychain: one JSON secret per profile, bound to the portal it was
 * issued by (`origin`: tokens of another portal, or of no portal, are not loaded, so a changed base URL never
 * sends one portal's session to another). A stored value that is not tokens (damaged, from another version,
 * edited by hand) counts as no tokens, which logs the person out rather than breaking the run. A keychain
 * that cannot be read is not "no tokens": that is a CliError.
 */
export class KeychainTokenStore implements TokenStore {
  /** @param origin from {@link portalOrigin} */
  constructor(
    private readonly keychain: Keychain,
    private readonly profile: string,
    private readonly origin: string,
  ) {}

  async load(): Promise<StoredTokens | null> {
    const raw = this.keychain.get(this.profile, 'tokens');
    if (!raw) return null;
    try {
      const stored: unknown = JSON.parse(raw);
      if (
        typeof stored !== 'object' ||
        stored === null ||
        (stored as { origin?: unknown }).origin !== this.origin
      ) {
        return null;
      }
      return readTokens(stored);
    } catch {
      return null;
    }
  }

  async save(tokens: StoredTokens): Promise<void> {
    const { accessToken, refreshToken, refreshExpiresAt, accountId } = tokens;
    this.keychain.set(
      this.profile,
      'tokens',
      JSON.stringify({
        origin: this.origin,
        accessToken,
        refreshToken,
        refreshExpiresAt,
        accountId,
      }),
    );
  }

  async clear(): Promise<void> {
    this.keychain.delete(this.profile, 'tokens');
  }
}

/** What is stored as the remembered password: bound to the portal and the user it belongs to. */
interface PasswordEntry {
  v: 1;
  origin: string;
  username: string;
  /** Random per `rememberPassword`, so that a refusal can be recorded for this one password without recording the password. */
  salt: string;
  password: string;
}

const SALT_RE = /^[0-9a-f]{32}$/;

/** The entry that a stored text is, or undefined for anything else (garbage, the bare password of an earlier format, another version). */
function parsePasswordEntry(raw: string | undefined): PasswordEntry | undefined {
  if (raw === undefined) return undefined;
  try {
    const stored: unknown = JSON.parse(raw);
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return undefined;
    const { v, origin, username, salt, password } = stored as Record<string, unknown>;
    if (
      v !== 1 ||
      typeof origin !== 'string' ||
      origin === '' ||
      typeof username !== 'string' ||
      username === '' ||
      typeof salt !== 'string' ||
      !SALT_RE.test(salt) ||
      typeof password !== 'string' ||
      password === ''
    ) {
      return undefined;
    }
    return { v, origin, username, salt, password };
  } catch {
    return undefined;
  }
}

/**
 * Remembers the password of a profile, for the portal (`origin`, from {@link portalOrigin}) and the user name
 * it was typed for. It is used only for that portal and that user, and has a new salt every time.
 */
export function rememberPassword(
  keychain: Keychain,
  profile: string,
  entry: { origin: string; username: string; password: string },
): void {
  const stored: PasswordEntry = {
    v: 1,
    origin: entry.origin,
    username: entry.username,
    salt: randomBytes(16).toString('hex'),
    password: entry.password,
  };
  keychain.set(profile, 'password', JSON.stringify(stored));
}

const sameUser = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The remembered password, if there is one for exactly this portal and this user (the user name without
 * regard to case). Anything else (none, another portal, another user, a damaged entry) is undefined.
 */
export function rememberedPassword(
  keychain: Keychain,
  profile: string,
  binding: { origin: string; username: string },
): { password: string; salt: string } | undefined {
  const entry = parsePasswordEntry(keychain.get(profile, 'password'));
  if (!entry || entry.origin !== binding.origin || !sameUser(entry.username, binding.username))
    return undefined;
  return { password: entry.password, salt: entry.salt };
}

/**
 * Whatever remembered password is stored, read once, and whether it is bound to this portal and user (`bound`: the
 * kind that is used). For a caller that has to decide what to do with an entry of either kind (`login` keeps the one it
 * just used and drops the others) and then `forgetPasswordIf` the one it saw. Undefined when there is none or it is damaged.
 */
export function inspectRememberedPassword(
  keychain: Keychain,
  profile: string,
  binding: { origin: string; username: string },
): { salt: string; password: string; bound: boolean } | undefined {
  const entry = parsePasswordEntry(keychain.get(profile, 'password'));
  if (!entry) return undefined;
  return {
    salt: entry.salt,
    password: entry.password,
    bound: entry.origin === binding.origin && sameUser(entry.username, binding.username),
  };
}

/** Deletes the remembered password; nothing there is fine. */
export function forgetPassword(keychain: Keychain, profile: string): void {
  keychain.delete(profile, 'password');
}

/**
 * Deletes the remembered password only if the entry still carries `salt`, the salt of the one that was read
 * earlier (every `rememberPassword` makes a new one). For forgetting a password because of what it did (the portal
 * refused it, or the person logged in with another one): if another process remembered a new password in the
 * meantime, that one is not what was judged and stays. Says whether it deleted. A keychain has no compare-and-delete,
 * so a replacement in the instant between this read and the delete is not noticed; the window is that small.
 */
export function forgetPasswordIf(keychain: Keychain, profile: string, salt: string): boolean {
  const entry = parsePasswordEntry(keychain.get(profile, 'password'));
  if (!entry || entry.salt !== salt) return false;
  keychain.delete(profile, 'password');
  return true;
}

/** True when a remembered password is stored, whatever portal and user it is bound to (for `status`). */
export function hasRememberedPassword(keychain: Keychain, profile: string): boolean {
  return parsePasswordEntry(keychain.get(profile, 'password')) !== undefined;
}
