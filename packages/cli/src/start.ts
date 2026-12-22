import type { CliDeps } from './deps.js';
import { installProcessGuards, type GuardedProcess } from './process-guards.js';

/** What `start` needs of `process`: the guards' view of it, and the command line. */
export interface StartProcess extends GuardedProcess {
  readonly argv: string[];
  readonly stderr: GuardedProcess['stderr'] & { write(chunk: string): unknown };
}

/** The parts of the program that are loaded only after the guards are in place (see {@link start}). */
export interface Program {
  defaultDeps: () => CliDeps;
  main: (argv: string[], deps: CliDeps) => Promise<number>;
}

/**
 * What index.ts does, as a function so that a test can run it with a stand-in for `process`. It puts the process guards in
 * place, loads the program, and runs it with the real dependencies plus the hold of those same guards: a write that is going
 * out holds them (see `ProcessGuards.hold`), so that a closed stdout or stderr cannot end the process before the outcome of the
 * write has been told. The exit code is set, and the process ends by itself.
 *
 * `load` is called after the guards are installed: what it loads (the whole program, and the client package with it) and
 * what it builds (the real dependencies ask the OS for the home directory) is covered by them. Loading process-guards.js
 * itself is not: it imports the client package, so a broken install of the client fails before the guards exist, and Node
 * then prints its own error and exits 1.
 */
export async function start(proc: StartProcess, load: () => Promise<Program>): Promise<void> {
  const guards = installProcessGuards(proc, proc.stderr);
  const { defaultDeps, main } = await load();
  proc.exitCode = await main(proc.argv, { ...defaultDeps(), holdOnClosedStream: guards.hold });
}
