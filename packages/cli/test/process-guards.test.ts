import { EventEmitter } from 'node:events';
import { FaciliooError } from '@pearnaly/facilioo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT } from '../src/errors.js';
import { installProcessGuards, type GuardedProcess } from '../src/process-guards.js';

const SIGNED = 'https://files.example.com/x?X-Amz-Signature=SECRET123';

/** A stand-in for `process`: the same events, and an `exit` that records its code instead of exiting. */
class FakeProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  env: Record<string, string | undefined> = {};
  exitCode?: number | string | null;
  readonly exits: (number | undefined)[] = [];
  exit(code?: number): void {
    this.exits.push(code);
  }
}

function setup() {
  const proc = new FakeProcess();
  let written = '';
  const stderr = {
    write: (s: string, callback?: (error?: Error | null) => void) => {
      written += s;
      callback?.();
      return true;
    },
  };
  const guards = installProcessGuards(proc as unknown as GuardedProcess, stderr);
  return { proc, written: () => written, stderr, guards };
}

const streamError = (code: string) => Object.assign(new Error(`write ${code}`), { code });

describe('installProcessGuards', () => {
  it("does not listen for signals: SIGINT, SIGTERM and SIGHUP are the sync's (src/signals.ts), so a signal is never handled twice", () => {
    const { proc } = setup();
    expect(proc.eventNames().sort()).toEqual(['uncaughtException', 'unhandledRejection']);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      expect(proc.listenerCount(signal)).toBe(0);
  });

  it.each(['uncaughtException', 'unhandledRejection'])(
    'reports an %s through the safe stderr and exits 10',
    (event) => {
      const { proc, written } = setup();
      proc.emit(
        event,
        new FaciliooError('NETWORK', 'could not reach the portal \u001b]0;pwned\u0007', {
          cause: new Error(SIGNED),
        }),
      );
      expect(written()).toBe('error: could not reach the portal \\u001b]0;pwned\\u0007\n');
      expect(written()).not.toContain('SECRET123');
      expect(proc.exits).toEqual([EXIT.BUG]);
    },
  );

  it('gives a stray error the bug hint, or its stack in debug mode, and never its cause', () => {
    const plain = setup();
    plain.proc.emit('uncaughtException', new Error('boom', { cause: new Error(SIGNED) }));
    expect(plain.written()).toContain(
      'hint: this looks like a bug; run again with FACILIOO_DEBUG=1',
    );
    expect(plain.written()).not.toContain('stack:');

    const debug = setup();
    debug.proc.env.FACILIOO_DEBUG = '1';
    debug.proc.emit('unhandledRejection', new Error('boom', { cause: new Error(SIGNED) }));
    expect(debug.written()).toMatch(/^error: boom\nstack:\n {2}Error: boom\n/);
    expect(debug.written()).not.toContain('SECRET123');
    expect(debug.proc.exits).toEqual([EXIT.BUG]);
  });

  it('copes with values that are not errors', () => {
    const { proc, written } = setup();
    proc.emit('unhandledRejection', null);
    expect(written()).toMatch(/^error: unexpected non-error value: null\n/);
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('still exits 10 when stderr cannot be written', () => {
    const proc = new FakeProcess();
    installProcessGuards(proc as unknown as GuardedProcess, {
      write: () => {
        throw new Error('write EPIPE');
      },
    });
    proc.emit('uncaughtException', new Error('boom'));
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it.each(['stdout', 'stderr'] as const)(
    'exits quietly on EPIPE from %s, with the exit code set so far (default 0)',
    (stream) => {
      // (ECONNRESET, below, is treated the same)
      const a = setup();
      a.proc[stream].emit('error', streamError('EPIPE'));
      expect(a.written()).toBe('');
      expect(a.proc.exits).toEqual([0]);

      const b = setup();
      b.proc.exitCode = 3;
      b.proc[stream].emit('error', streamError('EPIPE'));
      expect(b.written()).toBe('');
      expect(b.proc.exits).toEqual([3]);

      const c = setup();
      c.proc.exitCode = '2';
      c.proc[stream].emit('error', streamError('EPIPE'));
      expect(c.proc.exits).toEqual([2]);

      const d = setup();
      d.proc.exitCode = null;
      d.proc[stream].emit('error', streamError('EPIPE'));
      expect(d.proc.exits).toEqual([0]);
    },
  );

  it.each([
    ['stdout', 'ECONNRESET'],
    ['stderr', 'ECONNRESET'],
  ] as const)('exits quietly on %s %s, like EPIPE: the reader went away', (stream, code) => {
    const a = setup();
    a.proc[stream].emit('error', streamError(code));
    expect(a.written()).toBe('');
    expect(a.proc.exits).toEqual([0]);

    const b = setup();
    b.proc.exitCode = 5;
    b.proc[stream].emit('error', streamError(code));
    expect(b.proc.exits).toEqual([5]);
  });

  it.each(['stdout', 'stderr'] as const)('treats any other error on %s as a crash', (stream) => {
    const { proc, written } = setup();
    proc[stream].emit('error', streamError('EIO'));
    expect(written()).toMatch(/^error: write EIO\n/);
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('exits 10, once, when reporting a crash makes stderr fail with EPIPE', () => {
    const proc = new FakeProcess();
    installProcessGuards(proc as unknown as GuardedProcess, {
      write: (_text: string, callback?: (error?: Error | null) => void) => {
        const error = streamError('EPIPE');
        proc.stderr.emit('error', error);
        callback?.(error);
        return false;
      },
    });
    proc.emit('uncaughtException', new Error('boom'));
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('listens on the process, stdout and stderr, and on nothing else', () => {
    const { proc } = setup();
    expect(proc.eventNames().sort()).toEqual(['uncaughtException', 'unhandledRejection']);
    expect(proc.stdout.eventNames()).toEqual(['error']);
    expect(proc.stderr.eventNames()).toEqual(['error']);
  });
});

describe('installProcessGuards: while a write is on its way (hold)', () => {
  it.each(['stdout', 'stderr'] as const)(
    'ignores a closed pipe on %s once it is held: no exit, nothing written, the exit code left as it is',
    (stream) => {
      for (const code of ['EPIPE', 'ECONNRESET']) {
        const { proc, written, guards } = setup();
        proc.exitCode = 5;
        guards.hold();
        proc[stream].emit('error', streamError(code));
        expect(proc.exits, code).toEqual([]);
        expect(written(), code).toBe('');
        expect(proc.exitCode, code).toBe(5);
      }
    },
  );

  it.each(['stdout', 'stderr'] as const)(
    "ignores any other error on %s once it is held too (a full disk): the write's outcome is still to be reported",
    (stream) => {
      for (const code of ['ENOSPC', 'EIO', 'EBADF']) {
        const { proc, written, guards } = setup();
        guards.hold();
        proc[stream].emit('error', streamError(code));
        expect(proc.exits, code).toEqual([]);
        expect(written(), code).toBe('');
      }
    },
  );

  it('keeps ending the process on a closed pipe until it is held', () => {
    const { proc, guards } = setup();
    proc.stdout.emit('error', streamError('EPIPE'));
    expect(proc.exits).toEqual([0]);
    expect(typeof guards.hold).toBe('function');
  });

  it('reports an uncaught exception and a rejection while it is held as an unknown outcome: the write may have been sent, exit 5', () => {
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      const { proc, written, guards } = setup();
      guards.hold();
      proc.emit(event, new Error('boom at C:\\secret\\place'));
      expect(written(), event).toMatch(
        /^error: the outcome is unknown: check in the portal before trying again\n/,
      );
      expect(written(), event).toContain('may have been sent');
      expect(written(), event).toContain(
        'the portal, in its web app, for what this write was meant to change',
      );
      // it is a crash of the tool, but the one thing to say is what to check: never "looks like a bug; run again"
      expect(written(), event).not.toMatch(/looks like a bug|run again|FACILIOO_DEBUG/);
      expect(written(), event).not.toContain('boom');
      expect(proc.exitCode, event).toBe(EXIT.WRITE_UNKNOWN);
      expect(proc.exits, event).toEqual([EXIT.WRITE_UNKNOWN]);
    }
  });

  it('shows the original error of such a crash under FACILIOO_DEBUG, never its cause', () => {
    const { proc, written, guards } = setup();
    proc.env.FACILIOO_DEBUG = '1';
    guards.hold();
    proc.emit('uncaughtException', new Error('boom', { cause: new Error(SIGNED) }));
    expect(written()).toContain('boom');
    expect(written()).toContain('may have been sent');
    expect(written()).not.toContain('SECRET123');
    expect(proc.exits).toEqual([EXIT.WRITE_UNKNOWN]);
  });

  it('still reports a crash as a bug, exit 10, while it is not held', () => {
    const { proc, written } = setup();
    proc.emit('uncaughtException', new Error('boom'));
    expect(written()).toMatch(/^error: boom\n/);
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('may be asked for twice, and holds from the first call on', () => {
    const { proc, guards } = setup();
    guards.hold();
    guards.hold();
    proc.stderr.emit('error', streamError('EPIPE'));
    expect(proc.exits).toEqual([]);
  });

  it('does not change what a stream error does to the guards that listen: still one listener each', () => {
    const { proc, guards } = setup();
    guards.hold();
    expect(proc.stdout.listenerCount('error')).toBe(1);
    expect(proc.stderr.listenerCount('error')).toBe(1);
  });
});

describe('installProcessGuards: finishing the report before exiting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A stderr that holds on to its write callback, like a full pipe. */
  function slowSetup() {
    const proc = new FakeProcess();
    const pending: (((error?: Error | null) => void) | undefined)[] = [];
    let written = '';
    installProcessGuards(proc as unknown as GuardedProcess, {
      write: (text: string, callback?: (error?: Error | null) => void) => {
        written += text;
        pending.push(callback);
        return false;
      },
    });
    return { proc, pending, written: () => written };
  }

  it('sets the exit code first, writes, and exits only when the write is done', () => {
    const { proc, pending, written } = slowSetup();
    proc.emit('uncaughtException', new Error('boom'));
    expect(proc.exitCode).toBe(EXIT.BUG);
    expect(written()).toContain('error: boom');
    expect(proc.exits).toEqual([]); // the report is still going out
    pending[0]?.();
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('exits when the write reports a failure, too', () => {
    const { proc, pending } = slowSetup();
    proc.emit('unhandledRejection', new Error('boom'));
    pending[0]?.(streamError('EPIPE'));
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('exits 10 anyway after half a second when the write never completes, and then only once', () => {
    const { proc, pending } = slowSetup();
    proc.emit('uncaughtException', new Error('boom'));
    vi.advanceTimersByTime(499);
    expect(proc.exits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(proc.exits).toEqual([EXIT.BUG]);
    pending[0]?.(); // too late: nothing happens twice
    vi.advanceTimersByTime(5000);
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('stops the fallback timer when the write completes, and never lets it keep the process alive', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { proc, pending } = slowSetup();
    proc.emit('uncaughtException', new Error('boom'));
    const timer = spy.mock.results[0]?.value as { hasRef(): boolean };
    expect(timer.hasRef()).toBe(false); // unref'd
    expect(vi.getTimerCount()).toBe(1);
    pending[0]?.();
    expect(vi.getTimerCount()).toBe(0);
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('still exits 10 at once when the write throws', () => {
    const proc = new FakeProcess();
    installProcessGuards(proc as unknown as GuardedProcess, {
      write: () => {
        throw new Error('write EPIPE');
      },
    });
    proc.emit('uncaughtException', new Error('boom'));
    expect(proc.exitCode).toBe(EXIT.BUG);
    expect(proc.exits).toEqual([EXIT.BUG]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exits 10, not quietly, when stderr breaks while the report is being written', () => {
    const { proc, pending } = slowSetup();
    proc.emit('uncaughtException', new Error('boom'));
    proc.stderr.emit('error', streamError('EPIPE'));
    proc.stdout.emit('error', streamError('ECONNRESET'));
    expect(proc.exits).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(proc.exits).toEqual([EXIT.BUG]);
    pending[0]?.();
    expect(proc.exits).toEqual([EXIT.BUG]);
  });

  it('handles a second crash while the first is being reported', () => {
    const { proc, written } = slowSetup();
    proc.emit('uncaughtException', new Error('first'));
    proc.emit('unhandledRejection', new Error('second'));
    expect(written()).toContain('first');
    expect(written()).not.toContain('second');
  });

  it('writes the long debug stack in one piece through the safe stream', () => {
    const { proc, written } = slowSetup();
    proc.env.FACILIOO_DEBUG = '1';
    proc.emit('uncaughtException', new Error('boom \u001b[2J'));
    expect(written()).toMatch(/^error: boom \\u001b\[2J\nstack:\n/);
  });
});
