import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { CliDeps } from '../src/deps.js';
import { EXIT } from '../src/errors.js';
import type { GuardedProcess } from '../src/process-guards.js';
import { start, type StartProcess } from '../src/start.js';

/** A stand-in for `process`: its streams are emitters, and `exit` records the code instead of ending the test run. */
class FakeProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = Object.assign(new EventEmitter(), { write: () => true });
  env: Record<string, string | undefined> = {};
  argv = ['node', 'facilioo', 'processes', 'reply', '40'];
  exitCode?: number | string | null;
  readonly exits: (number | undefined)[] = [];
  exit(code?: number): void {
    this.exits.push(code);
  }
}

const closedPipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
const asProcess = (proc: FakeProcess) => proc as unknown as StartProcess & GuardedProcess;

/** The `deps` and `main` of the real program, replaced by stand-ins that can be looked at. */
function program(main: (argv: string[], deps: CliDeps) => Promise<number>) {
  const base = { marker: 'default deps' } as unknown as CliDeps;
  return { base, load: async () => ({ defaultDeps: () => base, main }) };
}

describe('start, which index.ts runs', () => {
  it('runs main with the arguments of the process and its default deps, and sets the exit code from what main returns', async () => {
    const proc = new FakeProcess();
    let seen: { argv: string[]; deps: CliDeps } | undefined;
    const { base, load } = program(async (argv, deps) => {
      seen = { argv, deps };
      return 3;
    });
    await start(asProcess(proc), load);
    expect(seen?.argv).toEqual(proc.argv);
    expect((seen?.deps as unknown as { marker: string }).marker).toBe('default deps');
    expect(seen?.deps).not.toBe(base); // a copy, with the hold added
    expect(proc.exitCode).toBe(3);
    expect(proc.exits).toEqual([]); // it ends by itself, not through process.exit
  });

  it('installs the guards before it loads anything else', async () => {
    const proc = new FakeProcess();
    let heardWhileLoading: number | undefined;
    await start(asProcess(proc), async () => {
      heardWhileLoading = proc.stderr.listenerCount('error');
      return { defaultDeps: () => ({}) as CliDeps, main: async () => 0 };
    });
    expect(heardWhileLoading).toBe(1);
  });

  it('hands main the hold of the very guards it installed: after hold(), a closed stderr does not end the process, before it does', async () => {
    // This is the line of index.ts that a refactoring could drop: without it, a write whose stderr has gone away ends with
    // the exit code so far (0) before its outcome is told.
    const proc = new FakeProcess();
    const { load } = program(async (_argv, deps) => {
      expect(typeof deps.holdOnClosedStream).toBe('function');
      // before the hold: the process ends quietly on a closed pipe, as it does for `facilioo … | head`
      proc.stderr.emit('error', closedPipe());
      expect(proc.exits).toEqual([0]);
      proc.exits.length = 0;
      proc.exitCode = EXIT.WRITE_UNKNOWN;
      deps.holdOnClosedStream?.();
      proc.stderr.emit('error', closedPipe());
      proc.stdout.emit('error', closedPipe());
      return EXIT.WRITE_UNKNOWN;
    });
    await start(asProcess(proc), load);
    expect(proc.exits).toEqual([]);
    expect(proc.exitCode).toBe(EXIT.WRITE_UNKNOWN);
  });

  it('gives main the other default deps untouched', async () => {
    const proc = new FakeProcess();
    const defaults = { marker: 'x', platform: 'win32' } as unknown as CliDeps;
    let got: CliDeps | undefined;
    await start(asProcess(proc), async () => ({
      defaultDeps: () => defaults,
      main: async (_argv: string[], deps: CliDeps) => {
        got = deps;
        return 0;
      },
    }));
    expect(got).toMatchObject({ marker: 'x', platform: 'win32' });
  });
});

describe('index.ts', () => {
  it('hands the real process to start() and does nothing else: the guards, the deps and the hold are start()', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/^await start\(process, /m);
    expect(source).not.toMatch(
      /installProcessGuards|defaultDeps\(\)|holdOnClosedStream|process\.exitCode/,
    );
  });
});
