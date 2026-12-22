import { describe, expect, it } from 'vitest';
import type { EntryConstructor } from '../src/deps.js';
import { CliError, EXIT, exitCodeFor, formatError } from '../src/errors.js';
import {
  CHUNK_HEADER_CHARS,
  forgetPassword,
  forgetPasswordIf,
  hasRememberedPassword,
  inspectRememberedPassword,
  isKeychainReadFailure,
  Keychain,
  KeychainTokenStore,
  KEYRING_SERVICE,
  MAX_CHUNKS,
  MAX_CREDENTIAL_CHARS,
  portalOrigin,
  rememberedPassword,
  rememberPassword,
} from '../src/keychain.js';
import { fakeKeyring } from './harness.js';
import { thrown } from './session-helpers.js';

type ChunkSet = 'a' | 'b';

/** The store key of a secret (or of one of its chunks, with a suffix such as `__a0`), as the fake keyring files it. */
const keyOf = (profile: string, name: string, suffix = '') =>
  `${KEYRING_SERVICE}|${profile}/${name}${suffix}`;
const slotOf = (profile: string, name: string, set: ChunkSet, index: number) =>
  keyOf(profile, name, `__${set}${index}`);
const MAIN = keyOf('home', 'tokens');

/** Text whose characters differ from place to place, so a chunk that is moved or repeated shows up. */
function pattern(length: number): string {
  return Array.from({ length }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join('');
}

/** True when the text has no lone surrogate (half of an emoji). */
function wellFormed(text: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/** What a piece of the value can be at most: the rest of a chunk after its header. */
const PIECE = MAX_CREDENTIAL_CHARS - CHUNK_HEADER_CHARS;

/** The set, the count and the nonce in the marker of a chunked secret. */
function markerOf(store: Map<string, string>, profile = 'home', name = 'tokens') {
  const m = /^facilioo-chunked:v3:([ab]):([1-9]\d?):([0-9a-f]{12})$/.exec(
    store.get(keyOf(profile, name)) ?? '',
  );
  if (!m) throw new Error('the secret has no v3 marker');
  return { set: m[1] as ChunkSet, count: Number(m[2]), nonce: m[3]! };
}

/** The chunks of one set in the fake store, from slot 0 up to the first gap. */
function chunksIn(
  store: Map<string, string>,
  set: ChunkSet,
  profile = 'home',
  name = 'tokens',
): string[] {
  const found: string[] = [];
  for (let i = 0; store.has(slotOf(profile, name, set, i)); i++)
    found.push(store.get(slotOf(profile, name, set, i))!);
  return found;
}

/** The chunks the marker points to. */
const chunksOf = (store: Map<string, string>, profile = 'home', name = 'tokens') =>
  chunksIn(store, markerOf(store, profile, name).set, profile, name);

/** The pieces of the value in the chunks, after checking that each chunk starts with the marker's nonce. */
function piecesOf(store: Map<string, string>, profile = 'home', name = 'tokens'): string[] {
  const { nonce } = markerOf(store, profile, name);
  return chunksOf(store, profile, name).map((chunk) => {
    expect(chunk.slice(0, CHUNK_HEADER_CHARS)).toBe(`${nonce}:`);
    return chunk.slice(CHUNK_HEADER_CHARS);
  });
}

const chunkKeys = (store: Map<string, string>) =>
  [...store.keys()].filter((k) => /__[ab]\d+$/.test(k));

interface Hooks {
  before?: (op: string, account: string) => void;
  after?: (op: string, account: string) => void;
}

/**
 * The fake keyring with every call logged as "get|set|del <account>". `before` runs ahead of the real call
 * and can throw to make it fail; `after` runs once it has happened.
 */
function watched(hooks: Hooks = {}) {
  const kr = fakeKeyring();
  const ops: string[] = [];
  class Watched {
    private readonly inner;
    constructor(
      service: string,
      private readonly account: string,
    ) {
      this.inner = new kr.Entry(service, account);
    }
    private run<T>(op: string, call: () => T): T {
      ops.push(`${op} ${this.account}`);
      hooks.before?.(op, this.account);
      const result = call();
      hooks.after?.(op, this.account);
      return result;
    }
    getPassword() {
      return this.run('get', () => this.inner.getPassword());
    }
    setPassword(password: string) {
      this.run('set', () => this.inner.setPassword(password));
    }
    deleteCredential() {
      return this.run('del', () => this.inner.deleteCredential());
    }
  }
  return { store: kr.store, ops, Entry: Watched as unknown as EntryConstructor };
}

/**
 * Runs `main` on a keychain that holds `before`; right before the `at`-th keychain call of `main`, `intruder`
 * runs to the end on a keychain of its own over the same store. (`at` beyond the calls of `main`: after it.)
 */
function interleaved<T>(
  before: string | undefined,
  at: number,
  main: (kc: Keychain) => T,
  intruder: (kc: Keychain) => void,
) {
  let calls = 0;
  let armed = false;
  let busy = false;
  const run = () => {
    busy = true;
    try {
      intruder(new Keychain(() => kr.Entry));
    } finally {
      busy = false;
    }
  };
  const kr = watched({
    before: () => {
      if (armed && !busy && ++calls === at) run();
    },
  });
  const kc = new Keychain(() => kr.Entry);
  if (before !== undefined) kc.set('home', 'tokens', before);
  armed = true;
  const result = main(kc);
  armed = false;
  if (calls < at) run();
  return { result, kr };
}

/** How many keychain calls `action` makes on a keychain that holds `before`. */
function callsOf(before: string | undefined, action: (kc: Keychain) => unknown): number {
  const kr = watched();
  const kc = new Keychain(() => kr.Entry);
  if (before !== undefined) kc.set('home', 'tokens', before);
  kr.ops.length = 0;
  action(kc);
  return kr.ops.length;
}

type Broken = 'constructor' | 'getPassword' | 'setPassword' | 'deleteCredential';

/** An Entry that fails in one place with an error whose own text and code are given. */
function brokenEntry(where: Broken, message: string, code?: string): EntryConstructor {
  const fail = (): never => {
    throw Object.assign(new Error(message), code === undefined ? {} : { code });
  };
  class Entry {
    constructor() {
      if (where === 'constructor') fail();
    }
    getPassword(): string | null {
      if (where === 'getPassword') fail();
      return null;
    }
    setPassword(): void {
      if (where === 'setPassword') fail();
    }
    deleteCredential(): boolean {
      if (where === 'deleteCredential') fail();
      return false;
    }
  }
  return Entry as unknown as EntryConstructor;
}

describe('Keychain', () => {
  it('stores short values directly', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    kc.set('home', 'password', 'pw');
    expect(kr.store.get(`${KEYRING_SERVICE}|home/password`)).toBe('pw');
    expect(kc.get('home', 'password')).toBe('pw');
    kc.delete('home', 'password');
    expect(kc.get('home', 'password')).toBeUndefined();
  });

  it('chunks long values and cleans up leftovers', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    const long = 'x'.repeat(2500);
    kc.set('home', 'tokens', long);
    expect(kr.store.get(`${KEYRING_SERVICE}|home/tokens`)).toMatch(
      /^facilioo-chunked:v3:a:3:[0-9a-f]{12}$/,
    );
    expect(kc.get('home', 'tokens')).toBe(long);
    kc.set('home', 'tokens', 'short');
    expect(kc.get('home', 'tokens')).toBe('short');
    expect([...kr.store.keys()].filter((k) => k.includes('__'))).toEqual([]);
  });

  it('treats a damaged chunked value as unset', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    kc.set('home', 'tokens', 'y'.repeat(1500));
    kr.store.delete(slotOf('home', 'tokens', 'a', 1));
    expect(kc.get('home', 'tokens')).toBeUndefined();
  });

  it('treats a NoEntry error as unset but surfaces other failures', () => {
    class Throwing {
      getPassword(): string {
        throw new Error('No matching entry found in secure storage');
      }
      setPassword() {}
      deleteCredential() {
        return false;
      }
    }
    expect(new Keychain(() => Throwing as never).get('a', 'password')).toBeUndefined();
    class Locked extends Throwing {
      override getPassword(): string {
        throw new Error('Platform secure storage failure: locked');
      }
    }
    expect(() => new Keychain(() => Locked as never).get('a', 'password')).toThrow(/OS keychain/);
  });

  describe('chunk sizes', () => {
    it.each([
      [1, 0],
      [999, 0],
      [1000, 0],
      [1001, 2],
      [1974, 2], // two full pieces
      [1975, 3],
      [2000, 3],
      [2500, 3],
      [10_000, 11],
      [MAX_CHUNKS * PIECE, MAX_CHUNKS],
    ])('a value of %i characters is stored in %i chunks', (length, chunks) => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      const value = pattern(length);
      kc.set('home', 'tokens', value);
      if (chunks === 0) {
        expect([...kr.store.keys()]).toEqual([MAIN]);
        expect(kr.store.get(MAIN)).toBe(value);
      } else {
        expect(markerOf(kr.store).count).toBe(chunks);
        expect(piecesOf(kr.store)).toHaveLength(chunks);
        expect(kr.store.size).toBe(chunks + 1);
      }
      for (const stored of kr.store.values())
        expect(stored.length).toBeLessThanOrEqual(MAX_CREDENTIAL_CHARS);
      expect(kc.get('home', 'tokens')).toBe(value);
    });

    it('refuses a value that needs more than the largest number of chunks, and writes nothing', () => {
      expect(MAX_CHUNKS).toBe(64);
      const kr = fakeKeyring();
      const e = thrown(() =>
        new Keychain(() => kr.Entry).set('home', 'tokens', pattern(MAX_CHUNKS * PIECE + 1)),
      );
      expect(e).toBeInstanceOf(CliError);
      expect((e as CliError).message).toMatch(/too long/);
      expect(kr.store.size).toBe(0);
    });

    it.each([
      ['accented letters (one unit each)', 'ä'.repeat(1500)],
      ['CJK text (one unit each)', '日本語'.repeat(900)],
      ['emoji (two units each)', '😀'.repeat(1500)],
      ['mixed text', `${'é'.repeat(700)}${'🔑'.repeat(400)}${'z'.repeat(900)}`],
    ])('counts UTF-16 units, not characters: %s', (_name, value) => {
      const kr = fakeKeyring(); // refuses anything over 1280 units
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', value);
      const chunks = chunksOf(kr.store);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(MAX_CREDENTIAL_CHARS);
        expect(wellFormed(chunk)).toBe(true);
      }
      expect(kc.get('home', 'tokens')).toBe(value);
    });

    it.each([
      PIECE - 3,
      PIECE - 2,
      PIECE - 1,
      PIECE,
      PIECE + 1,
      2 * PIECE - 2,
      2 * PIECE - 1,
      2 * PIECE,
    ])('never splits an emoji that sits at a boundary (%i characters before it)', (before) => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      const value = `${pattern(before)}😀${pattern(1500)}`;
      kc.set('home', 'tokens', value);
      for (const chunk of chunksOf(kr.store)) {
        expect(wellFormed(chunk)).toBe(true);
        expect(chunk.length).toBeLessThanOrEqual(MAX_CREDENTIAL_CHARS);
      }
      expect(piecesOf(kr.store).join('')).toBe(value);
      expect(kc.get('home', 'tokens')).toBe(value);
    });

    it('moves the cut one unit earlier when it would fall inside an emoji', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      // The emoji is units PIECE-1 and PIECE of the value: a cut after PIECE units would separate them.
      kc.set('home', 'tokens', `${'x'.repeat(PIECE - 1)}😀${'y'.repeat(20)}`);
      expect(piecesOf(kr.store).map((p) => p.length)).toEqual([PIECE - 1, 22]);
    });
  });

  describe('writing', () => {
    it('writes the new chunks into the set the entry does not use, and alternates', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      const sets: ChunkSet[] = [];
      for (const length of [2500, 1500, 4500, 2500]) {
        kc.set('home', 'tokens', pattern(length));
        sets.push(markerOf(kr.store).set);
        // Only the chunks of the value in use are left.
        expect(chunkKeys(kr.store)).toHaveLength(markerOf(kr.store).count);
        expect(kc.get('home', 'tokens')).toBe(pattern(length));
      }
      expect(sets).toEqual(['a', 'b', 'a', 'b']);
    });

    it('writes the chunks first, switches the entry with one write, and only then deletes the old chunks', () => {
      const kr = watched();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      expect(kr.ops.filter((o) => o.startsWith('set '))).toEqual([
        'set home/tokens__a0',
        'set home/tokens__a1',
        'set home/tokens__a2',
        'set home/tokens',
      ]);
      kr.ops.length = 0;
      kc.set('home', 'tokens', pattern(4500));
      const sets = kr.ops.filter((o) => o.startsWith('set '));
      expect(sets).toEqual(
        [0, 1, 2, 3, 4].map((i) => `set home/tokens__b${i}`).concat('set home/tokens'),
      );
      const switched = kr.ops.indexOf('set home/tokens');
      for (const i of [0, 1, 2]) {
        const at = kr.ops.indexOf(`del home/tokens__a${i}`);
        expect(at).toBeGreaterThan(switched);
      }
      // The entry itself is never deleted by a save.
      expect(kr.ops).not.toContain('del home/tokens');
    });

    it.each([
      ['a chunked value by another chunked one', pattern(2500), pattern(3500)],
      ['a chunked value by a short one', pattern(2500), 'short'],
      ['a short value by a chunked one', 'short', pattern(2500)],
      ['nothing by a chunked value', undefined, pattern(2500)],
    ])('never leaves the entry missing or empty while it replaces %s', (_name, before, after) => {
      const seen: (string | undefined)[] = [];
      let armed = false;
      const kr = watched({ before: () => armed && seen.push(kr.store.get(MAIN)) });
      const kc = new Keychain(() => kr.Entry);
      if (before !== undefined) kc.set('home', 'tokens', before);
      const old = kr.store.get(MAIN);
      armed = true;
      kc.set('home', 'tokens', after);
      armed = false;
      const next = kr.store.get(MAIN);
      for (const value of seen) expect([old, next]).toContain(value);
    });

    it('removes the chunks of a long value that a short one replaces', () => {
      const kr = watched();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      kr.ops.length = 0;
      kc.set('home', 'tokens', 'short');
      expect(kr.ops.findIndex((o) => o.startsWith('set '))).toBeLessThan(
        kr.ops.findIndex((o) => o.startsWith('del ')),
      );
      expect(chunkKeys(kr.store)).toEqual([]);
      expect(kc.get('home', 'tokens')).toBe('short');
    });

    it('cleans up chunks that an interrupted write left without a marker, in either set', () => {
      for (const next of ['short', pattern(1500)]) {
        const kr = fakeKeyring();
        for (let i = 0; i < 4; i++)
          kr.store.set(slotOf('home', 'tokens', 'a', i), `leftover-a${i}`);
        for (let i = 0; i < 3; i++)
          kr.store.set(slotOf('home', 'tokens', 'b', i), `leftover-b${i}`);
        new Keychain(() => kr.Entry).set('home', 'tokens', next);
        expect(chunkKeys(kr.store)).toHaveLength(next === 'short' ? 0 : 2);
        expect(new Keychain(() => kr.Entry).get('home', 'tokens')).toBe(next);
      }
    });

    it('leaves the other secrets and profiles alone', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      kc.set('home', 'password', 'pw-example');
      kc.set('work', 'tokens', pattern(1500));
      kc.set('home', 'tokens', 'short');
      kc.delete('home', 'tokens');
      expect(kc.get('home', 'password')).toBe('pw-example');
      expect(kc.get('work', 'tokens')).toBe(pattern(1500));
    });

    it.each([
      ['a chunked value', pattern(4500), pattern(2500)],
      ['a short value', 'short-old', pattern(2500)],
    ])(
      'keeps %s whole and readable when its replacement fails at any write',
      (_name, old, next) => {
        const writesInReplacement = 4; // three chunks and the switch
        for (let failAt = 1; failAt <= writesInReplacement; failAt++) {
          let armed = false;
          let writes = 0;
          const kr = watched({
            before: (op) => {
              if (armed && op === 'set' && ++writes === failAt) throw new Error('disk full');
            },
          });
          const kc = new Keychain(() => kr.Entry);
          kc.set('home', 'tokens', old);
          armed = true;
          expect(thrown(() => kc.set('home', 'tokens', next))).toBeInstanceOf(CliError);
          armed = false;
          expect(kc.get('home', 'tokens')).toBe(old); // neither unset, nor a mix, nor half of the new one
          // And the next save finds the leftovers and puts everything right.
          kc.set('home', 'tokens', pattern(1500));
          expect(kc.get('home', 'tokens')).toBe(pattern(1500));
          expect(chunkKeys(kr.store)).toHaveLength(2);
          expect(kr.store.size).toBe(3);
        }
      },
    );

    describe('cleaning up after the switch is best effort', () => {
      // Once the entry points to the new value, a failure to remove the old chunks is no failure of the save: the
      // value is stored, only leftovers remain, and the next save or delete removes them.
      it('stores the new value and reports nothing when removing the old chunks fails', () => {
        let armed = false;
        let deletes = 0;
        const kr = watched({
          before: (op) => {
            if (armed && op === 'del' && ++deletes === 2) throw new Error('store went away');
          },
        });
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'tokens', pattern(4500)); // five chunks in set a
        armed = true;
        expect(() => kc.set('home', 'tokens', pattern(2500))).not.toThrow();
        armed = false;
        expect(deletes).toBe(2); // the cleanup did run into the failure
        expect(kc.get('home', 'tokens')).toBe(pattern(2500)); // whole, and in use
        expect(markerOf(kr.store).set).toBe('b');
        expect(chunksIn(kr.store, 'a').length).toBeGreaterThan(0); // the leftovers of the old value
        // The next save removes them.
        kc.set('home', 'tokens', pattern(2500));
        expect(chunkKeys(kr.store)).toHaveLength(3);
        expect(kr.store.size).toBe(4);
      });

      it('does the same when a short value replaces a chunked one', () => {
        let armed = false;
        const kr = watched({
          before: (op) => {
            if (armed && op === 'del') throw new Error('store went away');
          },
        });
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'tokens', pattern(2500));
        armed = true;
        expect(() => kc.set('home', 'tokens', 'short')).not.toThrow();
        armed = false;
        expect(kc.get('home', 'tokens')).toBe('short');
        expect(chunkKeys(kr.store).length).toBeGreaterThan(0);
        kc.set('home', 'tokens', 'short');
        expect(chunkKeys(kr.store)).toEqual([]);
      });

      it('does the same when the leftovers cannot even be looked for', () => {
        let armed = false;
        const kr = watched({
          before: (op, account) => {
            if (armed && op === 'get' && /__[ab]\d+$/.test(account))
              throw new Error('store went away');
          },
        });
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'tokens', pattern(2500));
        armed = true;
        expect(() => kc.set('home', 'tokens', pattern(1500))).not.toThrow();
        expect(() => kc.set('home', 'tokens', 'short')).not.toThrow();
        armed = false;
        expect(kc.get('home', 'tokens')).toBe('short');
      });

      it('still reports a failure of the write that switches the entry, and a failing delete', () => {
        const kr = watched({
          before: (op, account) => {
            if (op === 'set' && account === 'home/tokens') throw new Error('disk full');
          },
        });
        expect(
          thrown(() => new Keychain(() => kr.Entry).set('home', 'tokens', pattern(2500))),
        ).toBeInstanceOf(CliError);
        const stuck = watched({
          before: (op) => {
            if (op === 'del') throw new Error('store went away');
          },
        });
        const kc = new Keychain(() => stuck.Entry);
        kc.set('home', 'tokens', pattern(2500));
        expect(thrown(() => kc.delete('home', 'tokens'))).toBeInstanceOf(CliError); // a delete reports what it could not do
      });
    });

    it('stores a value that starts like a marker, of any version, as a chunk, so that it reads back as itself', () => {
      const lookalikes = [
        'facilioo-chunked:v3:a:2:aaaaaaaaaaaa',
        'facilioo-chunked:v2:3:aaaaaaaaaaaa',
        'facilioo-chunked:v1:3',
        'facilioo-chunked:',
      ];
      for (const lookalike of lookalikes) {
        const kr = fakeKeyring();
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'password', lookalike);
        expect(kc.get('home', 'password')).toBe(lookalike);
        expect(piecesOf(kr.store, 'home', 'password')).toEqual([lookalike]);
      }
    });
  });

  describe('readers and writers at the same time', () => {
    const TRANSITIONS: [string, string | undefined, string][] = [
      ['nothing to a chunked value', undefined, pattern(2500)],
      ['a short value to a chunked one', 'short-old', pattern(2500)],
      ['a chunked value to a short one', pattern(2500), 'short-new'],
      [
        'a chunked value to another with the same number of chunks',
        pattern(2500),
        pattern(2500).toUpperCase(),
      ],
      ['a chunked value to one with fewer chunks', pattern(4500), pattern(1500)],
      ['a chunked value to one with more chunks', pattern(1500), pattern(4500)],
    ];

    it.each(TRANSITIONS)(
      'a reader at every step of a save sees the whole old value or the whole new one: %s',
      (_n, before, after) => {
        const steps = callsOf(before, (kc) => kc.set('home', 'tokens', after));
        for (let at = 1; at <= steps + 1; at++) {
          let seen: string | undefined = 'never read';
          interleaved(
            before,
            at,
            (kc) => kc.set('home', 'tokens', after),
            (kc) => {
              seen = kc.get('home', 'tokens');
            },
          );
          // Never unset in between (unless nothing was there before), and never a mix.
          expect([before, after]).toContain(seen);
        }
      },
    );

    it.each(TRANSITIONS)(
      'a save at every step of a read leaves the reader the whole old value or the whole new one: %s',
      (_n, before, after) => {
        const steps = callsOf(before, (kc) => kc.get('home', 'tokens'));
        const results = new Set<string | undefined>();
        for (let at = 1; at <= steps + 1; at++) {
          const { result } = interleaved(
            before,
            at,
            (kc) => kc.get('home', 'tokens'),
            (kc) => kc.set('home', 'tokens', after),
          );
          expect([before, after]).toContain(result);
          results.add(result);
        }
        // A reader that was overtaken by the whole save ends up with the new value, not with nothing.
        expect(results.has(after)).toBe(true);
      },
    );

    it('gives up after a few tries when a writer keeps overtaking the reader, instead of looping', () => {
      let n = 0;
      let busy = false;
      let armed = false;
      const kr = watched({
        before: (op, account) => {
          // Before each first chunk read of the reader, another save lands.
          if (armed && !busy && op === 'get' && /^home\/tokens__[ab]0$/.test(account) && n < 50) {
            busy = true;
            n += 1;
            new Keychain(() => kr.Entry).set(
              'home',
              'tokens',
              pattern(2500).replace(/a/g, n % 2 ? 'b' : 'c'),
            );
            busy = false;
          }
        },
      });
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      kr.ops.length = 0;
      armed = true;
      const value = kc.get('home', 'tokens');
      expect(typeof value === 'string' || value === undefined).toBe(true);
      expect(n).toBeLessThanOrEqual(3); // a few tries, then it stops
      expect(kr.ops.filter((o) => o.startsWith('get ')).length).toBeLessThan(40);
    });

    describe('two writers that store at the same time', () => {
      const A = pattern(2500);
      const B = pattern(2500).toUpperCase(); // the same number of chunks as A, other text

      it.each([
        ['an empty keychain', undefined],
        ['an old value with the same number of chunks', pattern(2500).replace(/a/g, 'q')],
        ['an old value with more chunks', pattern(4500)],
        ['an old short value', 'short'],
      ])('never leave a mix of the two values behind, starting from %s', (_name, before) => {
        const total = callsOf(before, (kc) => kc.set('home', 'tokens', A));
        const outcomes = new Set<string | undefined>();
        // Writer B runs its whole save before each one of the calls writer A makes, and once after the last.
        for (let at = 1; at <= total + 1; at++) {
          const { kr } = interleaved(
            before,
            at,
            (kc) => kc.set('home', 'tokens', A),
            (kc) => kc.set('home', 'tokens', B),
          );
          const result = new Keychain(() => kr.Entry).get('home', 'tokens');
          outcomes.add(
            result === A
              ? 'A'
              : result === B
                ? 'B'
                : result === undefined
                  ? undefined
                  : `MIX ${result.slice(0, 20)}`,
          );
        }
        // Whole A, whole B, or unset: never a value that nobody stored.
        expect([...outcomes].filter((o) => o !== undefined && o !== 'A' && o !== 'B')).toEqual([]);
        // The interleavings did collide: a test that never got in each other's way would prove nothing.
        expect(outcomes.has(undefined)).toBe(true);
        expect(outcomes.has('A')).toBe(true);
        expect(outcomes.has('B')).toBe(true);
      });

      it('leave a store that the next save puts right', () => {
        // B's whole save lands between A's first and second chunk: the chunks of the two are mixed under A's marker.
        const { kr } = interleaved(
          undefined,
          3,
          (kc) => kc.set('home', 'tokens', A),
          (kc) => kc.set('home', 'tokens', B),
        );
        const kc = new Keychain(() => kr.Entry);
        expect(kc.get('home', 'tokens')).toBeUndefined(); // the nonce stops a mixed value being read
        kc.set('home', 'tokens', A);
        expect(kc.get('home', 'tokens')).toBe(A);
        expect(kr.store.size).toBe(4);
      });
    });
  });

  describe('deleting', () => {
    it('removes the value and every chunk, in both sets', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(4500));
      kr.store.set(slotOf('home', 'tokens', 'b', 0), 'leftover');
      kc.delete('home', 'tokens');
      expect(kr.store.size).toBe(0);
      kc.delete('home', 'tokens'); // nothing there: fine
    });

    it('removes the entry itself first, so that a logout takes effect even when the cleanup fails', () => {
      const kr = watched();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      kr.ops.length = 0;
      kc.delete('home', 'tokens');
      expect(kr.ops.filter((o) => o.startsWith('del '))[0]).toBe('del home/tokens');
    });

    it('reads as unset after an interrupted delete, and the next one finishes the job', () => {
      let armed = false;
      let chunkDeletes = 0;
      const kr = watched({
        before: (op, account) => {
          if (armed && op === 'del' && /__[ab]\d+$/.test(account) && ++chunkDeletes === 2)
            throw new Error('store went away');
        },
      });
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(4500));
      armed = true;
      expect(thrown(() => kc.delete('home', 'tokens'))).toBeInstanceOf(CliError);
      armed = false;
      expect(kc.get('home', 'tokens')).toBeUndefined();
      expect(chunkKeys(kr.store).length).toBeGreaterThan(0);
      kc.delete('home', 'tokens');
      expect(kr.store.size).toBe(0);
    });
  });

  describe('chunks that an outside change left with a gap', () => {
    const FOUR_CHUNKS = pattern(3000); // four pieces

    it.each([0, 1, 2, 3])('delete clears every chunk when chunk %i is missing', (gap) => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', FOUR_CHUNKS);
      expect(markerOf(kr.store).count).toBe(4);
      kr.store.delete(slotOf('home', 'tokens', 'a', gap));
      kc.delete('home', 'tokens');
      expect([...kr.store.keys()]).toEqual([]);
    });

    it.each([
      ['a short value', 'short', 0],
      ['a value in two chunks', pattern(1500), 2],
      ['a value in three chunks', pattern(2500), 3],
    ])('set with %s clears the chunks beyond the gap', (_name, next, chunks) => {
      for (const gap of [0, 1, 2]) {
        const kr = fakeKeyring();
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'tokens', FOUR_CHUNKS);
        kr.store.delete(slotOf('home', 'tokens', 'a', gap));
        kc.set('home', 'tokens', next);
        expect(chunkKeys(kr.store)).toHaveLength(chunks);
        expect(kc.get('home', 'tokens')).toBe(next);
        expect(kr.store.size).toBe(chunks === 0 ? 1 : chunks + 1);
      }
    });

    it('leaves no text of the old value behind once it is replaced or deleted', () => {
      const secret = 'S3CRET-'.repeat(400); // spans several chunks
      for (const act of ['delete', 'replace'] as const) {
        const kr = fakeKeyring();
        const kc = new Keychain(() => kr.Entry);
        kc.set('home', 'tokens', secret);
        kr.store.delete(slotOf('home', 'tokens', 'a', 1));
        if (act === 'delete') kc.delete('home', 'tokens');
        else kc.set('home', 'tokens', 'short');
        for (const stored of kr.store.values()) expect(stored).not.toContain('S3CRET');
      }
    });

    it('clears only its own secret', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', FOUR_CHUNKS);
      kc.set('home', 'password', 'pw-example');
      kc.set('work', 'tokens', FOUR_CHUNKS);
      kr.store.delete(slotOf('home', 'tokens', 'a', 1));
      kc.delete('home', 'tokens');
      expect(kc.get('home', 'password')).toBe('pw-example');
      expect(kc.get('work', 'tokens')).toBe(FOUR_CHUNKS);
    });

    it('does not trust a count above the largest one: it reads as unset and cleanup stays within bounds', () => {
      const kr = watched();
      for (let i = 0; i < 70; i++) kr.store.set(slotOf('home', 'tokens', 'a', i), 'aaaaaaaaaaaa:x');
      kr.store.set(MAIN, 'facilioo-chunked:v3:a:99:aaaaaaaaaaaa');
      const kc = new Keychain(() => kr.Entry);
      expect(kc.get('home', 'tokens')).toBeUndefined();
      kr.ops.length = 0;
      kc.delete('home', 'tokens');
      expect(kr.ops.length).toBeLessThan(2 * (MAX_CHUNKS + 2) + 4);
      expect(kr.store.has(MAIN)).toBe(false);
      expect(chunkKeys(kr.store)).toHaveLength(70 - MAX_CHUNKS); // the scan stops at the cap
    });
  });

  describe('reading', () => {
    it('treats a missing, empty or unreadable chunk as unset', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      kr.store.set(slotOf('home', 'tokens', 'a', 1), '');
      expect(kc.get('home', 'tokens')).toBeUndefined();
      kr.store.delete(slotOf('home', 'tokens', 'a', 0));
      expect(kc.get('home', 'tokens')).toBeUndefined();
      // A marker with no chunks at all.
      kr.store.clear();
      kr.store.set(MAIN, 'facilioo-chunked:v3:a:3:aaaaaaaaaaaa');
      expect(kc.get('home', 'tokens')).toBeUndefined();
    });

    it('takes chunks only from the set the marker names', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(
        () => kr.Entry,
        () => 'aaaaaaaaaaaa',
      );
      kc.set('home', 'tokens', 'x'.repeat(1500));
      const marker = kr.store.get(MAIN)!;
      expect(marker).toBe('facilioo-chunked:v3:a:2:aaaaaaaaaaaa');
      kr.store.set(MAIN, marker.replace(':a:', ':b:'));
      expect(kc.get('home', 'tokens')).toBeUndefined();
    });

    it('reads a chunk of another save as unset, even when the count is the same', () => {
      const one = fakeKeyring();
      const two = fakeKeyring();
      const A = pattern(2500);
      new Keychain(() => one.Entry).set('home', 'tokens', A);
      new Keychain(() => two.Entry).set('home', 'tokens', pattern(2500).toUpperCase());
      for (const i of [0, 1, 2]) {
        const kr = fakeKeyring();
        for (const [k, v] of one.store) kr.store.set(k, v);
        kr.store.set(
          slotOf('home', 'tokens', 'a', i),
          two.store.get(slotOf('home', 'tokens', 'a', i))!,
        );
        expect(new Keychain(() => kr.Entry).get('home', 'tokens')).toBeUndefined();
      }
      expect(new Keychain(() => one.Entry).get('home', 'tokens')).toBe(A); // control
    });

    it('reads a chunk without a nonce, or with a bare one, as unset', () => {
      for (const damage of [
        'no nonce at all',
        `${'a'.repeat(12)}:`,
        'a'.repeat(12),
        `${'A'.repeat(12)}:x`,
      ]) {
        const kr = fakeKeyring();
        const kc = new Keychain(
          () => kr.Entry,
          () => 'aaaaaaaaaaaa',
        );
        kc.set('home', 'tokens', pattern(2500));
        kr.store.set(slotOf('home', 'tokens', 'a', 1), damage);
        expect(kc.get('home', 'tokens')).toBeUndefined();
      }
    });

    it('takes the nonce from the generator it is given and lays the chunks out as documented', () => {
      const kr = fakeKeyring();
      new Keychain(
        () => kr.Entry,
        () => '0123456789ab',
      ).set('home', 'tokens', 'x'.repeat(1500));
      expect(kr.store.get(MAIN)).toBe('facilioo-chunked:v3:a:2:0123456789ab');
      expect(kr.store.get(slotOf('home', 'tokens', 'a', 0))).toBe(
        `0123456789ab:${'x'.repeat(PIECE)}`,
      );
      expect(kr.store.get(slotOf('home', 'tokens', 'a', 1))).toBe(
        `0123456789ab:${'x'.repeat(1500 - PIECE)}`,
      );
    });

    it('makes a nonce of its own for every chunked save', () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', pattern(2500));
      const first = markerOf(kr.store).nonce;
      kc.set('home', 'tokens', pattern(2500));
      expect(markerOf(kr.store).nonce).not.toBe(first);
    });

    it('refuses a generator that does not make a nonce of 12 hex digits, and writes nothing', () => {
      const kr = fakeKeyring();
      const e = thrown(() =>
        new Keychain(
          () => kr.Entry,
          () => 'not-a-nonce',
        ).set('home', 'tokens', pattern(2500)),
      );
      expect(e).toBeInstanceOf(CliError);
      expect(kr.store.size).toBe(0);
    });

    it('reads a marker of an earlier format, and any marker it does not know, as unset', () => {
      const markers = [
        'facilioo-chunked:v1:2',
        'facilioo-chunked:v2:2:aaaaaaaaaaaa',
        'facilioo-chunked:v4:a:2:aaaaaaaaaaaa',
        'facilioo-chunked:v3:c:2:aaaaaaaaaaaa',
        'facilioo-chunked:v3:a:2',
        'facilioo-chunked:v3:a:2:AAAAAAAAAAAA',
        'facilioo-chunked:v3:a:2:aaaaaaaaaaaa:x',
        'facilioo-chunked:v3:a:0:aaaaaaaaaaaa',
        'facilioo-chunked:v3:a:65:aaaaaaaaaaaa',
        'facilioo-chunked:v3:a:100:aaaaaaaaaaaa',
      ];
      for (const marker of markers) {
        const kr = fakeKeyring();
        kr.store.set(MAIN, marker);
        kr.store.set(slotOf('home', 'tokens', 'a', 0), `aaaaaaaaaaaa:${'x'.repeat(PIECE)}`);
        kr.store.set(slotOf('home', 'tokens', 'a', 1), 'aaaaaaaaaaaa:y');
        const kc = new Keychain(() => kr.Entry);
        // Never the marker's own text as if it were the secret.
        expect(kc.get('home', 'tokens')).toBeUndefined();
      }
    });

    it('does not read a marker that claims more than the largest number of chunks, even when all of them are there', () => {
      const kr = fakeKeyring();
      for (let i = 0; i < MAX_CHUNKS + 1; i++)
        kr.store.set(slotOf('home', 'tokens', 'a', i), 'aaaaaaaaaaaa:x');
      kr.store.set(MAIN, `facilioo-chunked:v3:a:${MAX_CHUNKS}:aaaaaaaaaaaa`);
      const kc = new Keychain(() => kr.Entry);
      expect(kc.get('home', 'tokens')).toBe('x'.repeat(MAX_CHUNKS)); // control: the largest count is read
      kr.store.set(MAIN, `facilioo-chunked:v3:a:${MAX_CHUNKS + 1}:aaaaaaaaaaaa`);
      expect(kc.get('home', 'tokens')).toBeUndefined();
    });

    it('treats the NoEntry code as unset whatever the message says', () => {
      const entry = brokenEntry(
        'getPassword',
        'a message that may change with the next release',
        'NoEntry',
      );
      expect(new Keychain(() => entry).get('home', 'password')).toBeUndefined();
      const noDelete = brokenEntry('deleteCredential', 'something else entirely', 'NoEntry');
      expect(() => new Keychain(() => noDelete).delete('home', 'password')).not.toThrow();
    });

    it.each(['No matching credential found', 'No matching entry found in secure storage'])(
      'treats the keyring message "%s", exactly, as unset',
      (message) => {
        expect(
          new Keychain(() => brokenEntry('getPassword', message)).get('home', 'password'),
        ).toBeUndefined();
      },
    );

    it.each([
      'no entry',
      'No entry found in the Secret Service collection that is locked',
      'noentry',
      'No matching credential found.',
      'Platform secure storage failure: no matching entry found',
      'The credential store has no entry for this user because it is locked',
    ])(
      'does not take a message that merely sounds like it ("%s") for a missing entry',
      (message) => {
        const e = thrown(() =>
          new Keychain(() => brokenEntry('getPassword', message)).get('home', 'password'),
        );
        expect(e).toBeInstanceOf(CliError);
      },
    );
  });

  describe('an entry that cannot be read', () => {
    function unreadable() {
      let on = false;
      const kr = watched({
        before: (op, account) => {
          if (on && op === 'get' && account === 'home/tokens') {
            throw Object.assign(new Error('Password data is not valid UTF-8'), {
              code: 'BadEncoding',
            });
          }
        },
      });
      return { kr, kc: new Keychain(() => kr.Entry), set: (value: boolean) => (on = value) };
    }

    it('still reports a read as an error', () => {
      const { kc, set } = unreadable();
      kc.set('home', 'tokens', pattern(2500));
      set(true);
      expect(thrown(() => kc.get('home', 'tokens'))).toBeInstanceOf(CliError);
    });

    it('can still be deleted, with every chunk it had', () => {
      const { kr, kc, set } = unreadable();
      kc.set('home', 'tokens', pattern(4500));
      set(true);
      kc.delete('home', 'tokens');
      set(false);
      expect(kr.store.size).toBe(0);
    });

    it('can still be replaced, and the chunks of the old value go with it', () => {
      const { kr, kc, set } = unreadable();
      kc.set('home', 'tokens', pattern(4500)); // five chunks in set a
      set(true);
      kc.set('home', 'tokens', pattern(2500));
      set(false);
      expect(kc.get('home', 'tokens')).toBe(pattern(2500));
      expect(chunkKeys(kr.store)).toHaveLength(3);
      expect(kr.store.size).toBe(4);
    });

    it('can still be replaced by a short value', () => {
      const { kr, kc, set } = unreadable();
      kc.set('home', 'tokens', pattern(4500));
      set(true);
      kc.set('home', 'tokens', 'short');
      set(false);
      expect(kc.get('home', 'tokens')).toBe('short');
      expect(kr.store.size).toBe(1);
    });
  });

  describe('failures of the OS keychain', () => {
    const SECRET = 'pw-example';
    const actions = [
      ['read', (kc: Keychain) => kc.get('home', 'password')],
      ['save', (kc: Keychain) => kc.set('home', 'password', SECRET)],
      ['delete', (kc: Keychain) => kc.delete('home', 'password')],
    ] as const;
    const breakages: [string, Broken][] = [
      ['getPassword', 'getPassword'],
      ['setPassword', 'setPassword'],
      ['deleteCredential', 'deleteCredential'],
      ['the Entry constructor', 'constructor'],
    ];
    // What each action fails on. A delete also reads, to find leftover chunks; a save does too, but only to clean up
    // after itself once the value is stored, so a failing read does not fail it. The error names the action, not the call.
    const touches: Record<string, Broken[]> = {
      read: ['getPassword', 'constructor'],
      save: ['setPassword', 'constructor'],
      delete: ['deleteCredential', 'getPassword', 'constructor'],
    };

    for (const [action, run] of actions) {
      for (const [label, where] of breakages) {
        if (!touches[action]!.includes(where)) continue;
        it(`a failing ${label} on a ${action} becomes a CliError with a hint and without the secret`, () => {
          // The native error itself repeats the secret: nothing of it may reach the user.
          const entry = brokenEntry(
            where,
            `Platform secure storage failure: locked (while handling ${SECRET})`,
            'PlatformFailure',
          );
          const e = thrown(() => run(new Keychain(() => entry)));
          expect(e).toBeInstanceOf(CliError);
          const err = e as CliError;
          expect(err.message).toMatch(
            new RegExp(`could not ${action} "home/password" in the OS keychain`),
          );
          expect(err.hint).toBeTruthy();
          expect(err.exitCode).toBe(EXIT.BUG);
          expect(exitCodeFor(err)).toBe(10);
          expect(isKeychainReadFailure(err)).toBe(action === 'read'); // only a failed read is one
          expect(err.cause).toBeInstanceOf(Error);
          for (const text of [
            err.message,
            err.hint!,
            formatError(err),
            formatError(err, { debug: true }),
          ]) {
            expect(text).not.toContain(SECRET);
            expect(text).not.toContain('Platform secure storage failure');
          }
        });
      }
    }

    it('says what to do for a locked keychain and for a missing Secret Service', () => {
      const locked = thrown(() =>
        new Keychain(() => brokenEntry('getPassword', 'x', 'NoStorageAccess')).get(
          'home',
          'password',
        ),
      ) as CliError;
      expect(locked.hint).toMatch(/unlock/i);
      const noService = thrown(() =>
        new Keychain(() => brokenEntry('getPassword', 'x', 'PlatformFailure')).get(
          'home',
          'password',
        ),
      ) as CliError;
      expect(noService.hint).toMatch(/Secret Service/);
      const other = thrown(() =>
        new Keychain(() => brokenEntry('getPassword', 'x')).get('home', 'password'),
      ) as CliError;
      expect(other.hint).toMatch(/keychain/);
    });

    it('survives a thrown value that cannot be inspected', () => {
      const hostile = new Error('x');
      Object.defineProperty(hostile, 'code', {
        get() {
          throw new Error('boom');
        },
      });
      Object.defineProperty(hostile, 'message', {
        get() {
          throw new Error('boom');
        },
      });
      class Entry {
        getPassword(): string {
          throw hostile;
        }
      }
      expect(
        thrown(() => new Keychain(() => Entry as never).get('home', 'password')),
      ).toBeInstanceOf(CliError);
      for (const value of ['just a string', null, undefined, 42]) {
        class Odd {
          getPassword(): string {
            throw value;
          }
        }
        expect(
          thrown(() => new Keychain(() => Odd as never).get('home', 'password')),
        ).toBeInstanceOf(CliError);
      }
    });

    it('knows a failed read only by the error that the keychain made for it, not by its words', () => {
      const failed = thrown(() =>
        new Keychain(() => brokenEntry('getPassword', 'x')).get('home', 'password'),
      );
      expect(isKeychainReadFailure(failed)).toBe(true);
      expect(
        isKeychainReadFailure(
          new CliError('could not read "home/password" in the OS keychain', EXIT.BUG),
        ),
      ).toBe(false);
      expect(
        isKeychainReadFailure(new Error('could not read "home/password" in the OS keychain')),
      ).toBe(false);
      expect(isKeychainReadFailure(undefined)).toBe(false);
      expect(isKeychainReadFailure(null)).toBe(false);
    });

    it('passes on the error of a keychain module that could not be loaded, and wraps any other failure of the loader', () => {
      const missing = new CliError(
        'the OS keychain module (@napi-rs/keyring) could not be loaded',
        EXIT.BUG,
        { hint: 'reinstall' },
      );
      expect(
        thrown(() =>
          new Keychain(() => {
            throw missing;
          }).get('home', 'password'),
        ),
      ).toBe(missing);
      const other = thrown(() =>
        new Keychain(() => {
          throw new Error('odd');
        }).get('home', 'password'),
      );
      expect(other).toBeInstanceOf(CliError);
    });
  });
});

describe('the remembered password', () => {
  const binding = { origin: 'https://api.facilioo.de', username: 'owner@example.com' };
  const remember = (kc: Keychain, password = 'pw-example', profile = 'home') =>
    rememberPassword(kc, profile, { ...binding, password });

  it('is stored as one JSON entry that names the portal and the user and has a salt of its own', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc);
    const raw = JSON.parse(kr.store.get(keyOf('home', 'password'))!);
    expect(Object.keys(raw).sort()).toEqual(['origin', 'password', 'salt', 'username', 'v']);
    expect(raw).toMatchObject({
      v: 1,
      origin: binding.origin,
      username: binding.username,
      password: 'pw-example',
    });
    expect(raw.salt).toMatch(/^[0-9a-f]{32}$/);
  });

  it('comes back, with its salt, for the same portal and user', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc);
    const found = rememberedPassword(kc, 'home', binding);
    expect(found?.password).toBe('pw-example');
    expect(found?.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.keys(found!).sort()).toEqual(['password', 'salt']);
  });

  it('matches the user name without regard to case, and the portal exactly', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc);
    expect(
      rememberedPassword(kc, 'home', { ...binding, username: 'Owner@Example.COM' })?.password,
    ).toBe('pw-example');
  });

  it.each([
    ['another portal', { origin: 'https://stage.test' }],
    ['the same host over http', { origin: 'http://api.facilioo.de' }],
    ['another port', { origin: 'https://api.facilioo.de:8443' }],
    ['a longer host name', { origin: 'https://api.facilioo.de.example' }],
    ['another user', { username: 'someone.else@example.com' }],
    ['a user name with something added', { username: 'owner@example.com ' }],
    ['a different user in the same domain', { username: 'owner2@example.com' }],
  ])('is not returned for %s', (_name, change) => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc);
    expect(rememberedPassword(kc, 'home', { ...binding, ...change })).toBeUndefined();
    expect(hasRememberedPassword(kc, 'home')).toBe(true); // the binding does not matter for "is there one"
  });

  it('has a new salt every time it is remembered', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc);
    const first = rememberedPassword(kc, 'home', binding)!.salt;
    remember(kc);
    expect(rememberedPassword(kc, 'home', binding)!.salt).not.toBe(first);
  });

  it('keeps each profile apart', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    remember(kc, 'pw-home', 'home');
    remember(kc, 'pw-work', 'work');
    forgetPassword(kc, 'home');
    expect(rememberedPassword(kc, 'home', binding)).toBeUndefined();
    expect(rememberedPassword(kc, 'work', binding)?.password).toBe('pw-work');
  });

  it('is forgotten with forgetPassword, and forgetting what is not there is fine', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    expect(hasRememberedPassword(kc, 'home')).toBe(false);
    forgetPassword(kc, 'home');
    remember(kc);
    expect(hasRememberedPassword(kc, 'home')).toBe(true);
    forgetPassword(kc, 'home');
    expect(hasRememberedPassword(kc, 'home')).toBe(false);
    expect(kr.store.size).toBe(0);
  });

  it('survives being longer than a chunk', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    const long = `${pattern(1500)}😀${pattern(600)}`;
    remember(kc, long);
    expect(rememberedPassword(kc, 'home', binding)?.password).toBe(long);
  });

  const good = {
    v: 1,
    origin: binding.origin,
    username: binding.username,
    salt: 'a'.repeat(32),
    password: 'pw',
  };
  it.each([
    ['text that is not JSON', 'not json'],
    ['an empty JSON object', '{}'],
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['a JSON string', '"pw-example"'],
    ['the bare password of an earlier format', 'pw-example'],
    ['another version', JSON.stringify({ ...good, v: 2 })],
    ['no version', JSON.stringify({ ...good, v: undefined })],
    ['no origin', JSON.stringify({ ...good, origin: undefined })],
    ['no user name', JSON.stringify({ ...good, username: undefined })],
    ['no password', JSON.stringify({ ...good, password: undefined })],
    ['an empty password', JSON.stringify({ ...good, password: '' })],
    ['no salt', JSON.stringify({ ...good, salt: undefined })],
    ['a salt that is too short', JSON.stringify({ ...good, salt: 'abc' })],
    ['a salt that is not hex', JSON.stringify({ ...good, salt: 'z'.repeat(32) })],
    ['a password that is not text', JSON.stringify({ ...good, password: 5 })],
    ['an origin that is not text', JSON.stringify({ ...good, origin: 5 })],
  ])('treats %s as no remembered password', (_name, raw) => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    kc.set('home', 'password', raw);
    expect(rememberedPassword(kc, 'home', binding)).toBeUndefined();
    expect(hasRememberedPassword(kc, 'home')).toBe(false);
  });

  it('lets a failing keychain through as a CliError, not as "no password"', () => {
    const entry = brokenEntry('getPassword', 'locked', 'NoStorageAccess');
    const kc = new Keychain(() => entry);
    expect(thrown(() => rememberedPassword(kc, 'home', binding))).toBeInstanceOf(CliError);
    expect(thrown(() => hasRememberedPassword(kc, 'home'))).toBeInstanceOf(CliError);
    expect(thrown(() => inspectRememberedPassword(kc, 'home', binding))).toBeInstanceOf(CliError);
    expect(thrown(() => forgetPasswordIf(kc, 'home', 'a'.repeat(32)))).toBeInstanceOf(CliError);
  });
});

describe('inspectRememberedPassword', () => {
  const binding = { origin: 'https://api.facilioo.de', username: 'owner@example.com' };

  it('shows the entry in one read, with its salt, and whether it is bound to this portal and user', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    rememberPassword(kc, 'home', { ...binding, password: 'pw-example' });
    const salt = rememberedPassword(kc, 'home', binding)!.salt;
    expect(inspectRememberedPassword(kc, 'home', binding)).toEqual({
      salt,
      password: 'pw-example',
      bound: true,
    });
    expect(
      inspectRememberedPassword(kc, 'home', { ...binding, username: 'OWNER@example.com' })?.bound,
    ).toBe(true);
    for (const other of [
      { origin: 'https://stage.test' },
      { username: 'someone.else@example.com' },
    ]) {
      expect(inspectRememberedPassword(kc, 'home', { ...binding, ...other })).toEqual({
        salt,
        password: 'pw-example',
        bound: false,
      });
    }
  });

  it('is undefined when there is no entry, or one that is not a remembered password', () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    expect(inspectRememberedPassword(kc, 'home', binding)).toBeUndefined();
    kc.set('home', 'password', 'the bare password of an earlier format');
    expect(inspectRememberedPassword(kc, 'home', binding)).toBeUndefined();
  });
});

describe('forgetPasswordIf', () => {
  const binding = { origin: 'https://api.facilioo.de', username: 'owner@example.com' };
  const setup = () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    rememberPassword(kc, 'home', { ...binding, password: 'pw-example' });
    return { kr, kc, salt: rememberedPassword(kc, 'home', binding)!.salt };
  };

  it('deletes the entry that carries the salt that was read', () => {
    const { kr, kc, salt } = setup();
    expect(forgetPasswordIf(kc, 'home', salt)).toBe(true);
    expect(hasRememberedPassword(kc, 'home')).toBe(false);
    expect(kr.store.size).toBe(0);
  });

  it('leaves an entry that was replaced after it was read, even by the same password', () => {
    const { kc, salt } = setup();
    rememberPassword(kc, 'home', { ...binding, password: 'pw-example' }); // same text, new salt: a different remembering
    expect(forgetPasswordIf(kc, 'home', salt)).toBe(false);
    expect(rememberedPassword(kc, 'home', binding)?.password).toBe('pw-example');
    rememberPassword(kc, 'home', { ...binding, password: 'newer-pw-example' });
    expect(forgetPasswordIf(kc, 'home', salt)).toBe(false);
    expect(rememberedPassword(kc, 'home', binding)?.password).toBe('newer-pw-example');
  });

  it('does nothing when there is no entry, or a different profile has one', () => {
    const { kc, salt } = setup();
    expect(forgetPasswordIf(kc, 'work', salt)).toBe(false);
    expect(hasRememberedPassword(kc, 'home')).toBe(true);
    forgetPassword(kc, 'home');
    expect(forgetPasswordIf(kc, 'home', salt)).toBe(false);
  });

  it('leaves an entry that is not a remembered password of this version', () => {
    const { kr, kc } = setup();
    kc.set('home', 'password', 'the bare password of an earlier format');
    expect(forgetPasswordIf(kc, 'home', 'a'.repeat(32))).toBe(false);
    expect(kr.store.get(keyOf('home', 'password'))).toBe('the bare password of an earlier format');
  });

  it('lets a keychain that cannot delete through as a CliError', () => {
    const { kr, salt } = setup();
    const Real = kr.Entry;
    class StuckDelete {
      private readonly inner: InstanceType<EntryConstructor>;
      constructor(service: string, account: string) {
        this.inner = new Real(service, account);
      }
      getPassword() {
        return this.inner.getPassword();
      }
      setPassword(value: string) {
        this.inner.setPassword(value);
      }
      deleteCredential(): boolean {
        throw new Error('locked');
      }
    }
    const stuck = new Keychain(() => StuckDelete as unknown as EntryConstructor);
    expect(thrown(() => forgetPasswordIf(stuck, 'home', salt))).toBeInstanceOf(CliError);
    expect(hasRememberedPassword(stuck, 'home')).toBe(true);
  });
});

describe('portalOrigin', () => {
  it('is the origin of the default portal without a base URL', () => {
    expect(portalOrigin(undefined)).toBe('https://api.facilioo.de');
    expect(portalOrigin('')).toBe('https://api.facilioo.de');
  });

  it('is the scheme, host and port of a base URL, whatever follows', () => {
    expect(portalOrigin('https://stage.test')).toBe('https://stage.test');
    expect(portalOrigin('https://Stage.Test:443/api/')).toBe('https://stage.test');
    expect(portalOrigin('http://localhost:8080/some/prefix')).toBe('http://localhost:8080');
    expect(portalOrigin('https://stage.test:8443')).toBe('https://stage.test:8443');
  });

  it('refuses text that is no URL', () => {
    const e = thrown(() => portalOrigin('not a url'));
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(EXIT.USAGE);
    expect((e as CliError).message).not.toContain('not a url');
  });
});

describe('KeychainTokenStore', () => {
  const ORIGIN = 'https://api.facilioo.de';
  const tokens = {
    accessToken: 'a'.repeat(1500),
    refreshToken: 'r',
    refreshExpiresAt: '2027-01-01T00:00:00Z',
    accountId: 7,
  };
  const storeFor = (kc: Keychain, profile = 'home', origin = ORIGIN) =>
    new KeychainTokenStore(kc, profile, origin);

  it('round-trips tokens and ignores garbage', async () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    const store = storeFor(kc);
    expect(await store.load()).toBeNull();
    await store.save(tokens);
    expect(await store.load()).toEqual(tokens);
    kc.set('home', 'tokens', 'not json');
    expect(await store.load()).toBeNull();
    await store.clear();
    expect(kc.get('home', 'tokens')).toBeUndefined();
  });

  it('stores the portal it belongs to with the tokens', async () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    await storeFor(kc).save({ ...tokens, accessToken: 'short' });
    expect(JSON.parse(kc.get('home', 'tokens')!)).toEqual({
      origin: ORIGIN,
      ...tokens,
      accessToken: 'short',
    });
  });

  it('loads tokens only for the portal that they were stored for', async () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    await storeFor(kc).save(tokens);
    expect(await storeFor(kc, 'home', 'https://stage.test').load()).toBeNull();
    expect(await storeFor(kc, 'home', 'http://api.facilioo.de').load()).toBeNull();
    expect(await storeFor(kc, 'home', 'https://api.facilioo.de:8443').load()).toBeNull();
    expect(await storeFor(kc).load()).toEqual(tokens); // control
  });

  it('does not load tokens that name no portal', async () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    kc.set('home', 'tokens', JSON.stringify(tokens));
    expect(await storeFor(kc).load()).toBeNull();
  });

  it('keeps each profile apart', async () => {
    const kr = fakeKeyring();
    const kc = new Keychain(() => kr.Entry);
    await storeFor(kc, 'home').save(tokens);
    expect(await storeFor(kc, 'work').load()).toBeNull();
    await storeFor(kc, 'work').clear();
    expect(await storeFor(kc, 'home').load()).toEqual(tokens);
  });

  describe('a stored value that is not tokens', () => {
    const good = {
      origin: ORIGIN,
      accessToken: 'a',
      refreshToken: 'r',
      refreshExpiresAt: '2027-01-01T00:00:00Z',
      accountId: 7,
    };
    const without = (key: keyof typeof good) => {
      const { [key]: _omitted, ...rest } = good;
      return JSON.stringify(rest);
    };
    it.each([
      ['text that is not JSON', 'not json'],
      ['an unfinished JSON text', '{"accessToken":"a","refresh'],
      ['an empty JSON object', '{}'],
      ['JSON null', 'null'],
      ['a JSON array', '[]'],
      ['a JSON string', '"tokens"'],
      ['a JSON number', '7'],
      ['a missing origin', without('origin')],
      ['an origin that is not text', JSON.stringify({ ...good, origin: 5 })],
      ['a missing access token', without('accessToken')],
      ['a missing refresh token', without('refreshToken')],
      ['a missing expiry', without('refreshExpiresAt')],
      ['a missing account id', without('accountId')],
      ['an access token that is not text', JSON.stringify({ ...good, accessToken: 5 })],
      ['an empty access token', JSON.stringify({ ...good, accessToken: '' })],
      ['an empty refresh token', JSON.stringify({ ...good, refreshToken: '' })],
      ['an expiry that is not text', JSON.stringify({ ...good, refreshExpiresAt: 1798761600 })],
      ['an account id that is text', JSON.stringify({ ...good, accountId: '7' })],
      [
        'an account id that is not finite',
        `{"origin":"${ORIGIN}","accessToken":"a","refreshToken":"r","refreshExpiresAt":"x","accountId":1e999}`,
      ],
      ['an account id with a fraction', JSON.stringify({ ...good, accountId: 7.5 })],
      ['tokens that are nested one level down', JSON.stringify({ tokens: good })],
    ])('is no tokens: %s', async (_name, raw) => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', raw);
      await expect(storeFor(kc).load()).resolves.toBeNull();
    });

    it('is no tokens when the chunks of a long value are damaged', async () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      const store = storeFor(kc);
      await store.save(tokens);
      kr.store.delete(slotOf('home', 'tokens', 'a', 0));
      await expect(store.load()).resolves.toBeNull();
    });

    it('is no tokens when valid JSON is followed by junk', async () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set('home', 'tokens', `${JSON.stringify(good)}${'x'.repeat(1500)}`);
      await expect(storeFor(kc).load()).resolves.toBeNull();
    });

    it('returns only the four fields it knows', async () => {
      const kr = fakeKeyring();
      const kc = new Keychain(() => kr.Entry);
      kc.set(
        'home',
        'tokens',
        `{"origin":"${ORIGIN}","accessToken":"a","refreshToken":"r","refreshExpiresAt":"2027-01-01T00:00:00Z","accountId":7,"extra":"x","__proto__":{"polluted":true}}`,
      );
      const loaded = await storeFor(kc).load();
      expect(loaded).toEqual({
        accessToken: 'a',
        refreshToken: 'r',
        refreshExpiresAt: '2027-01-01T00:00:00Z',
        accountId: 7,
      });
      expect(Object.keys(loaded!)).toEqual([
        'accessToken',
        'refreshToken',
        'refreshExpiresAt',
        'accountId',
      ]);
    });
  });

  describe('when the OS keychain fails', () => {
    const entry = brokenEntry(
      'getPassword',
      'Platform secure storage failure: locked',
      'NoStorageAccess',
    );
    const writeEntry = brokenEntry(
      'setPassword',
      `Platform secure storage failure (${tokens.accessToken})`,
      'PlatformFailure',
    );

    it('reports a failed read as a CliError, not as "no tokens" and not as a raw error', async () => {
      const e = await storeFor(new Keychain(() => entry))
        .load()
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CliError);
      expect((e as CliError).exitCode).toBe(EXIT.BUG);
      expect((e as CliError).hint).toMatch(/unlock/i);
    });

    it('reports a failed save as a CliError that does not contain the tokens', async () => {
      const e = await storeFor(new Keychain(() => writeEntry))
        .save(tokens)
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CliError);
      for (const text of [(e as CliError).message, (e as CliError).hint ?? '', formatError(e)]) {
        expect(text).not.toContain(tokens.accessToken);
        expect(text).not.toContain('Platform secure storage failure');
      }
    });

    it('reports a failed clear as a CliError', async () => {
      const broken = brokenEntry('deleteCredential', 'locked', 'NoStorageAccess');
      await expect(storeFor(new Keychain(() => broken)).clear()).rejects.toBeInstanceOf(CliError);
    });
  });
});
