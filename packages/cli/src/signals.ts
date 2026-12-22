/** The signals that ask a process to end: Ctrl+C, `kill`, a closed terminal window (also a closed console window on Windows). */
export const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
export type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];

/** What a process exits with after such a signal, by the convention of shells: 128 plus the number of the signal. */
const EXIT_AFTER: Record<ShutdownSignal, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/**
 * The part of the process that deals with signals, so that tests can pass a stand-in: no test ever signals the test process,
 * or listens on it.
 */
export interface SignalHost {
  on(signal: ShutdownSignal, listener: () => void): unknown;
  off(signal: ShutdownSignal, listener: () => void): unknown;
  /** Ends the process. */
  exit(code: number): unknown;
}

/** The real thing: `process` (or what is passed in its place). */
export function processSignals(
  proc: Pick<NodeJS.Process, 'on' | 'off' | 'exit'> = process,
): SignalHost {
  return {
    on: (signal, listener) => proc.on(signal, listener),
    off: (signal, listener) => proc.off(signal, listener),
    exit: (code) => proc.exit(code),
  };
}

/**
 * Runs `cleanup` when one of the signals comes, then ends the process with the exit code that goes with it (130 for SIGINT,
 * 143 for SIGTERM, 129 for SIGHUP), or with `exitCode` when the caller has a code of its own for being interrupted (a
 * write that may or may not have gone out ends with 5, whichever signal it was). Having a listener turns off Node's own reaction to the signal (ending the process), so
 * the exit is done here. `cleanup` runs once however many signals come, and a cleanup that fails does not keep the process
 * from ending: it is best effort. It must be synchronous: a signal is handled between two awaits of the code that is
 * running, and the process is about to end.
 *
 * A signal that this host cannot listen for (a worker thread, a platform without it) is left out, not an error. Returns the
 * function that takes all the listeners off again: call it when what the cleanup protects is over.
 */
export function onShutdown(host: SignalHost, cleanup: () => void, exitCode?: number): () => void {
  let cleaned = false;
  const listening: [ShutdownSignal, () => void][] = [];
  for (const signal of SHUTDOWN_SIGNALS) {
    const listener = (): void => {
      if (!cleaned) {
        cleaned = true;
        try {
          cleanup();
        } catch {
          // Best effort: the process is ending either way.
        }
      }
      host.exit(exitCode ?? EXIT_AFTER[signal]);
    };
    try {
      host.on(signal, listener);
      listening.push([signal, listener]);
    } catch {
      // not available here
    }
  }
  return () => {
    for (const [signal, listener] of listening.splice(0)) {
      try {
        host.off(signal, listener);
      } catch {
        // nothing left to take off
      }
    }
  };
}
