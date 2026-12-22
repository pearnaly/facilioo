import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { takeAttempts } from './no-network-preload.mjs';

// vitest.setup.ts and the NODE_OPTIONS in vitest.config.ts put a tripwire on fetch in every test file and
// in every Node child process a test spawns. If these fail, a test that forgets to inject its fake fetch
// would call the real API. The URLs point at this machine, so even a broken backstop sends nothing out.
const TRIPWIRE = 'network disabled in tests: inject a fake fetch';
const LOCAL = 'http://127.0.0.1:9/';

describe('network backstop', () => {
  it('has replaced the global fetch with one that throws, and records the attempt', () => {
    expect(() => fetch(LOCAL)).toThrow(TRIPWIRE);
    expect(() => fetch(new URL('/second', LOCAL))).toThrow(TRIPWIRE);
    // vitest.setup.ts fails any test that leaves attempts behind; taking them acknowledges them.
    expect(takeAttempts()).toEqual([LOCAL, 'http://127.0.0.1:9/second']);
    expect(takeAttempts()).toEqual([]);
  });

  it('is also active in Node children spawned by a test', () => {
    const script = `try { fetch(${JSON.stringify(LOCAL)}); console.log('REACHED THE NETWORK'); } catch (err) { console.log(err.message); }`;
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    expect(child.error).toBeUndefined();
    expect(child.stdout.trim()).toBe(TRIPWIRE);
    expect(child.status).toBe(0);
  });
});
