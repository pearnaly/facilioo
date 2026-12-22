import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EntryConstructor, KeyringEntry } from '../src/deps.js';
import { Keychain, KEYRING_SERVICE, MAX_CREDENTIAL_CHARS } from '../src/keychain.js';

/**
 * The one test that talks to the real OS keychain, to check what the fake keyring in all the other tests only
 * assumes: the size limit, what a missing entry looks like, what an error carries.
 *
 * It is off unless FACILIOO_REAL_KEYRING_TEST=1. It never touches the service "facilioo-cli" (where the real
 * tokens live): every entry it writes goes under the service "facilioo-cli-selftest" and nowhere else. The
 * name is fixed, so a run that was killed halfway leaves nothing behind for good: the next run starts by
 * removing whatever is under that service (what findCredentials lists, and every account this test knows).
 * Everything it wrote is removed again afterwards.
 *
 *   FACILIOO_REAL_KEYRING_TEST=1 npx vitest run packages/cli/test/keychain-real.test.ts
 */
const enabled = process.env.FACILIOO_REAL_KEYRING_TEST === '1';

interface RealModule {
  Entry: new (service: string, account: string) => KeyringEntry;
  findCredentials(service: string): { account: string }[];
}

/** One line of measurement for whoever runs this test by hand. */
const note = (text: string) => process.stdout.write(`[real keyring] ${text}\n`);

/** What a native failure tells us: its code, and whether it kept the secret out of its text. */
const failureOf = (fn: () => unknown): { code: unknown; message: string } | undefined => {
  try {
    fn();
  } catch (e) {
    return {
      code: (e as { code?: unknown }).code,
      message: e instanceof Error ? e.message : String(e),
    };
  }
  return undefined;
};

/** The only service this test writes to, reads from or deletes from. */
const SELFTEST_SERVICE = 'facilioo-cli-selftest';

/** Every account that this test writes: the ones it names, and the chunks that the Keychain makes of them. */
const KNOWN_ACCOUNTS: readonly string[] = [
  'selftest/never-written',
  'selftest/limit',
  'selftest/direct',
  ...['tokens', 'password'].flatMap((name) => [
    `selftest/${name}`,
    ...['a', 'b'].flatMap((set) =>
      Array.from({ length: 8 }, (_, i) => `selftest/${name}__${set}${i}`),
    ),
  ]),
];

describe.skipIf(!enabled)('the real OS keychain (opt-in: FACILIOO_REAL_KEYRING_TEST=1)', () => {
  const service = SELFTEST_SERVICE;
  const written = new Set<string>();
  let real: RealModule;
  let Entry: EntryConstructor;

  /** The real Entry, always on the self-test service, whatever service the code under test asks for. */
  function selfTestEntry(): EntryConstructor {
    class SelfTestEntry {
      private readonly inner: KeyringEntry;
      constructor(
        askedService: string,
        private readonly account: string,
      ) {
        expect(askedService).toBe(KEYRING_SERVICE); // the code under test files its secrets there ...
        this.inner = new real.Entry(service, account); // ... and we move them away
      }
      getPassword() {
        return this.inner.getPassword();
      }
      setPassword(password: string) {
        written.add(this.account);
        this.inner.setPassword(password);
      }
      deleteCredential() {
        return this.inner.deleteCredential();
      }
    }
    return SelfTestEntry as unknown as EntryConstructor;
  }

  /**
   * Removes everything under the self-test service: what findCredentials lists, every account this test knows,
   * and what this run wrote. Only ever through an Entry of that one service. Returns what could not be done.
   */
  function purge(): string[] {
    const problems: string[] = [];
    const accounts = new Set<string>([...KNOWN_ACCOUNTS, ...written]);
    try {
      for (const credential of real.findCredentials(service)) accounts.add(credential.account);
    } catch (e) {
      problems.push(`could not list the self-test service: ${(e as Error).message}`);
    }
    for (const account of accounts) {
      try {
        new real.Entry(service, account).deleteCredential();
      } catch (e) {
        problems.push(`could not delete ${account}: ${(e as Error).message}`);
      }
    }
    return problems;
  }

  /** What is still there under the self-test service, found by listing it and by reading each known account. */
  function remaining(): string[] {
    const found = new Set<string>();
    const problems: string[] = [];
    try {
      for (const credential of real.findCredentials(service))
        found.add(`still listed: ${credential.account}`);
    } catch (e) {
      problems.push(`could not list the self-test service: ${(e as Error).message}`);
    }
    for (const account of new Set([...KNOWN_ACCOUNTS, ...written])) {
      try {
        if (new real.Entry(service, account).getPassword() !== null)
          found.add(`still readable: ${account}`);
      } catch (e) {
        problems.push(`could not re-read ${account}: ${(e as Error).message}`);
      }
    }
    return [...found, ...problems];
  }

  beforeAll(() => {
    // The guard that matters most: never the service the real tokens are filed under.
    expect(service).not.toBe(KEYRING_SERVICE);
    expect(service).toBe('facilioo-cli-selftest');
    real = createRequire(import.meta.url)('@napi-rs/keyring') as RealModule;
    Entry = selfTestEntry();
    note(`platform ${process.platform}, self-test service ${service}`);
    // A run that was killed before its cleanup left entries behind: start from nothing.
    const problems = purge();
    const left = remaining();
    note(
      `cleared the self-test service before the run; problems: ${problems.length}, still there: ${left.length}`,
    );
    if (problems.length + left.length > 0) {
      throw new Error(
        `the self-test service could not be cleared before the run: ${[...problems, ...left].join('; ')}`,
      );
    }
  });

  afterAll(() => {
    const failures = [...purge(), ...remaining()];
    note(`entries written during the test: ${written.size}, cleanup problems: ${failures.length}`);
    if (failures.length > 0)
      throw new Error(`the real-keyring test left entries behind: ${failures.join('; ')}`);
  });

  it('answers null for an entry that does not exist, and false when deleting one', () => {
    const entry = new real.Entry(service, 'selftest/never-written');
    expect(entry.getPassword()).toBeNull();
    expect(entry.deleteCredential()).toBe(false);
    note('getPassword of a missing entry -> null; deleteCredential of a missing entry -> false');
  });

  it('stores a value of 1280 UTF-16 units and, on Windows, refuses 1281 with an error that carries a code', () => {
    const account = 'selftest/limit';
    const entry = new real.Entry(service, account);
    written.add(account);

    entry.setPassword('x'.repeat(1280));
    expect(entry.getPassword()).toBe('x'.repeat(1280));
    note('1280 ASCII units: stored and read back whole');

    const tooLong = failureOf(() => entry.setPassword('x'.repeat(1281)));
    note(
      `1281 ASCII units: ${tooLong === undefined ? 'accepted' : `refused, code ${String(tooLong.code)}`}`,
    );
    if (process.platform === 'win32') {
      expect(tooLong).toBeDefined();
      expect(typeof tooLong?.code).toBe('string');
      note(`1281 units, error code: ${String(tooLong?.code)}`);
      // The refused write did not damage the stored one.
      expect(entry.getPassword()).toBe('x'.repeat(1280));
    }

    // Counted in UTF-16 units, not characters or bytes: 640 emoji are 1280 units (and 2560 UTF-8 bytes).
    const emoji = '😀';
    expect(emoji.repeat(640).length).toBe(1280);
    entry.setPassword(emoji.repeat(640));
    expect(entry.getPassword()).toBe(emoji.repeat(640));
    const tooManyEmoji = failureOf(() => entry.setPassword(emoji.repeat(641)));
    note(
      `640 emoji (1280 units): stored; 641 emoji (1282 units): ${tooManyEmoji === undefined ? 'accepted' : `refused, code ${String(tooManyEmoji.code)}`}`,
    );
    if (process.platform === 'win32') expect(tooManyEmoji).toBeDefined();

    // The value that the code under test allows (MAX_CREDENTIAL_CHARS, with its header) fits with room to spare.
    expect(MAX_CREDENTIAL_CHARS).toBeLessThanOrEqual(1280);
    entry.deleteCredential();
    expect(entry.getPassword()).toBeNull();
  });

  it('round-trips a chunked value through the Keychain and removes every chunk again', () => {
    const kc = new Keychain(() => Entry);
    const value = `${'abc é €'.repeat(500)}😀`; // 3500+ units, with non-ASCII and a surrogate pair
    kc.set('selftest', 'tokens', value);
    expect(kc.get('selftest', 'tokens')).toBe(value);

    // A second save of another length takes the other chunk set and leaves no stale chunk behind.
    const shorter = 'z'.repeat(1500);
    kc.set('selftest', 'tokens', shorter);
    expect(kc.get('selftest', 'tokens')).toBe(shorter);
    const afterSecond = real.findCredentials(service).map((c) => c.account);
    note(`entries after a 3500-unit save and a 1500-unit save: ${afterSecond.sort().join(', ')}`);
    expect(afterSecond.length).toBe(1 + 2); // the marker and its two chunks

    kc.set('selftest', 'tokens', 'short');
    expect(kc.get('selftest', 'tokens')).toBe('short');
    expect(real.findCredentials(service).map((c) => c.account)).toEqual(['selftest/tokens']);

    kc.set('selftest', 'tokens', value);
    kc.delete('selftest', 'tokens');
    expect(kc.get('selftest', 'tokens')).toBeUndefined();
    expect(real.findCredentials(service)).toEqual([]);
    note('chunked round trip, a save that switches the chunk set, and delete: all clean');
  });

  it('keeps a value of 2000 units out of the platform limit by chunking it', () => {
    const direct = new real.Entry(service, 'selftest/direct');
    written.add('selftest/direct');
    const native = failureOf(() => direct.setPassword('y'.repeat(2000)));
    if (process.platform === 'win32') expect(typeof native?.code).toBe('string'); // the platform alone would refuse it
    const kc = new Keychain(() => Entry);
    kc.set('selftest', 'password', 'y'.repeat(2000));
    expect(kc.get('selftest', 'password')).toBe('y'.repeat(2000));
    kc.delete('selftest', 'password');
    direct.deleteCredential();
  });
});
