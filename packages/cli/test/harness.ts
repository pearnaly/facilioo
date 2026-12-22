import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { onTestFinished } from 'vitest';
import type { CliDeps, EntryConstructor, InputStream } from '../src/deps.js';
import { main } from '../src/main.js';
import { SHUTDOWN_SIGNALS, type ShutdownSignal, type SignalHost } from '../src/signals.js';

export function fakeKeyring() {
  const store = new Map<string, string>();
  class Entry {
    constructor(
      private readonly service: string,
      private readonly account: string,
    ) {}
    private get key() {
      return `${this.service}|${this.account}`;
    }
    getPassword() {
      return store.get(this.key) ?? null;
    }
    setPassword(password: string) {
      // Windows Credential Manager refuses more than 1280 UTF-16 code units.
      if (password.length > 1280)
        throw new Error('Attribute value is longer than the platform limit of 2560 chars');
      store.set(this.key, password);
    }
    deleteCredential() {
      return store.delete(this.key);
    }
  }
  return { store, Entry: Entry as unknown as EntryConstructor };
}

/** A terminal for stdin: what a real TTY stream has (isTTY, setRawMode) and a way to type on it. */
export interface FakeTty extends InputStream {
  /** Every call of setRawMode, in order. The last one says what the terminal is left in. */
  rawModes: boolean[];
  /** Types the chunks one after another, each as a separate data event. */
  type(...chunks: (string | Uint8Array)[]): Promise<void>;
  /** Puts the chunk into the stream without waiting: what the terminal has already sent when someone starts to read. */
  write(chunk: string | Uint8Array): unknown;
  /** The terminal closes: no more input. */
  end(): unknown;
}

export function fakeTty(): FakeTty {
  const stream = new PassThrough();
  const rawModes: boolean[] = [];
  return Object.assign(stream, {
    isTTY: true,
    rawModes,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
      return stream;
    },
    type: async (...chunks: (string | Uint8Array)[]) => {
      for (const chunk of chunks) {
        stream.write(chunk);
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  }) as unknown as FakeTty;
}

/**
 * Where a test's run hears Ctrl+C, `kill` and a closed window: no real signal, and nothing listens on the test process.
 * `emit` is what the signal would do; `exits` are the exit codes that were asked for instead of ending the process.
 */
export interface FakeSignals extends SignalHost {
  emit(signal: ShutdownSignal): void;
  /** How many listeners are on now, over all signals. */
  listeners(): number;
  /** Every listener that was ever added: a run that registered none shows 0. */
  added(): number;
  readonly exits: number[];
}

export function fakeSignals(): FakeSignals {
  const on = new Map<ShutdownSignal, Set<() => void>>(SHUTDOWN_SIGNALS.map((s) => [s, new Set()]));
  const exits: number[] = [];
  let added = 0;
  return {
    on: (signal, listener) => {
      on.get(signal)!.add(listener);
      added += 1;
    },
    off: (signal, listener) => {
      on.get(signal)!.delete(listener);
    },
    exit: (code) => {
      exits.push(code);
    },
    emit: (signal) => {
      for (const listener of [...on.get(signal)!]) listener();
    },
    listeners: () => [...on.values()].reduce((n, set) => n + set.size, 0),
    added: () => added,
    exits,
  };
}

export interface Harness {
  deps: CliDeps;
  signals: FakeSignals;
  dir: string;
  keyring: ReturnType<typeof fakeKeyring>;
  run(...args: string[]): Promise<number>;
  out(): string;
  err(): string;
  reset(): void;
  /** Moves the clock the CLI, the client and the MCP server see. */
  setNow(date: Date): void;
}

/** `stdin`: the text a pipe would deliver, or a stream to take its place (see {@link fakeTty}). */
export function harness(
  opts: { fetch?: typeof fetch; stdin?: string | InputStream; now?: Date } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'facilioo-cli-'));
  // Whatever the test wrote (config, cache, documents) goes when the test is over. Call harness() inside a test or a beforeEach.
  onTestFinished(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A file still open on Windows must not fail the test.
    }
  });
  let out = '';
  let err = '';
  let now = opts.now ?? new Date('2026-12-20T12:00:00Z');
  const keyring = fakeKeyring();
  const signals = fakeSignals();
  const deps: CliDeps = {
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    stdin:
      typeof opts.stdin === 'object'
        ? opts.stdin
        : (Readable.from(opts.stdin === undefined ? [] : [opts.stdin]) as InputStream),
    env: { FACILIOO_CONFIG_DIR: join(dir, 'config'), FACILIOO_CACHE_DIR: join(dir, 'cache') },
    platform: 'win32',
    homedir: dir,
    cwd: () => dir,
    keyring: () => keyring.Entry,
    fetch:
      opts.fetch ??
      (async () => {
        throw new Error('no network in tests');
      }),
    now: () => now,
    signals,
  };
  return {
    deps,
    signals,
    dir,
    keyring,
    run: (...args) => main(['node', 'facilioo', ...args], deps),
    out: () => out,
    err: () => err,
    reset: () => {
      out = '';
      err = '';
    },
    setNow: (date) => {
      now = date;
    },
  };
}
