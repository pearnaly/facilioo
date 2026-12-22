import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { harness } from './harness.js';

// Two tests in a row: the second sees what the first one's harness left behind.
describe('harness cleanup', () => {
  let dir: string | undefined;

  it('makes a temporary directory that the test can fill', async () => {
    const h = harness();
    dir = h.dir;
    mkdirSync(join(h.dir, 'config', 'nested'), { recursive: true });
    writeFileSync(join(h.dir, 'config', 'nested', 'file.txt'), 'x');
    expect(await h.run('--version')).toBe(0);
    expect(existsSync(h.dir)).toBe(true);
  });

  it('removes that directory, with everything in it, when the test is over', () => {
    expect(dir, 'run the whole describe block, not this test alone').toBeDefined();
    expect(existsSync(dir!)).toBe(false);
  });
});
