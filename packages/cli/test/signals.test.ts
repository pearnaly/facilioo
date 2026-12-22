import { describe, expect, it, vi } from 'vitest';
import {
  onShutdown,
  processSignals,
  SHUTDOWN_SIGNALS,
  type ShutdownSignal,
} from '../src/signals.js';
import { fakeSignals } from './harness.js';

describe('onShutdown', () => {
  it('listens for SIGINT, SIGTERM and SIGHUP, and takes every listener off again', () => {
    const host = fakeSignals();
    const stop = onShutdown(host, () => {});
    expect([...SHUTDOWN_SIGNALS]).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    expect(host.listeners()).toBe(3);
    stop();
    expect(host.listeners()).toBe(0);
    stop(); // twice is the same as once
    host.emit('SIGINT');
    expect(host.exits).toEqual([]); // nobody is listening any more
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    '%s: runs the cleanup, then asks for exit code %i (128 and the number of the signal)',
    (signal, code) => {
      const host = fakeSignals();
      const order: string[] = [];
      onShutdown(host, () => order.push('cleanup'));
      const exit = host.exit;
      host.exit = (c) => {
        order.push(`exit ${c}`);
        return exit(c);
      };
      host.emit(signal);
      expect(order).toEqual(['cleanup', `exit ${code}`]);
      expect(host.exits).toEqual([code]);
    },
  );

  it('runs the cleanup once however many signals come, and exits each time', () => {
    const host = fakeSignals();
    const cleanup = vi.fn();
    onShutdown(host, cleanup);
    host.emit('SIGINT');
    host.emit('SIGINT');
    host.emit('SIGTERM');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(host.exits).toEqual([130, 130, 143]);
  });

  it('exits even when the cleanup fails: it is best effort', () => {
    const host = fakeSignals();
    onShutdown(host, () => {
      throw new Error('disk full');
    });
    host.emit('SIGTERM');
    expect(host.exits).toEqual([143]);
  });

  it('leaves out a signal that the host cannot listen for, and listens for the others', () => {
    const host = fakeSignals();
    const real = host.on;
    host.on = (signal, listener) => {
      if (signal === 'SIGHUP') throw new Error('ERR_WORKER_UNSUPPORTED_OPERATION');
      return real(signal, listener);
    };
    const stop = onShutdown(host, () => {});
    expect(host.listeners()).toBe(2);
    host.emit('SIGINT');
    expect(host.exits).toEqual([130]);
    expect(() => stop()).not.toThrow();
    expect(host.listeners()).toBe(0);
  });

  it('does not fail when a listener cannot be taken off', () => {
    const host = fakeSignals();
    host.off = () => {
      throw new Error('gone');
    };
    const stop = onShutdown(host, () => {});
    expect(() => stop()).not.toThrow();
  });
});

describe('onShutdown with an exit code of its own', () => {
  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    '%s ends the process with that code instead of 128 and the signal number, after the cleanup',
    (signal) => {
      const host = fakeSignals();
      const order: string[] = [];
      onShutdown(host, () => order.push('cleanup'), 5);
      host.emit(signal);
      expect(order).toEqual(['cleanup']);
      expect(host.exits).toEqual([5]);
    },
  );

  it('keeps the exit code of the signal when none is given', () => {
    const host = fakeSignals();
    onShutdown(host, () => {});
    host.emit('SIGINT');
    expect(host.exits).toEqual([130]);
  });
});

describe('processSignals', () => {
  it('passes everything on to the process it is given: the listeners, and the exit code', () => {
    const calls: unknown[][] = [];
    const proc = {
      on: (...args: unknown[]) => calls.push(['on', ...args]),
      off: (...args: unknown[]) => calls.push(['off', ...args]),
      exit: (...args: unknown[]) => calls.push(['exit', ...args]),
    };
    const host = processSignals(proc as unknown as Parameters<typeof processSignals>[0]);
    const listener = () => {};
    const signal: ShutdownSignal = 'SIGINT';
    host.on(signal, listener);
    host.off(signal, listener);
    host.exit(130);
    expect(calls).toEqual([
      ['on', 'SIGINT', listener],
      ['off', 'SIGINT', listener],
      ['exit', 130],
    ]);
  });
});
