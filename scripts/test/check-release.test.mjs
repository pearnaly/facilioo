import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkRelease, satisfies } from '../check-release.mjs';

const SCRIPT = fileURLToPath(new URL('../check-release.mjs', import.meta.url));

const pkgs = (over = {}) => ({
  tag: 'v0.1.0',
  cliVersionSource: "export const VERSION = '0.1.0';\n",
  clientVersionSource: "export const VERSION = '0.1.0';\n",
  client: { version: '0.1.0' },
  cli: { version: '0.1.0', dependencies: { '@pearnaly/facilioo': '^0.1.0' } },
  ...over,
});

describe('satisfies', () => {
  it.each([
    ['0.1.0', '0.1.0', true],
    ['0.1.1', '0.1.0', false],
    ['0.1.0', '^0.1.0', true],
    ['0.1.9', '^0.1.0', true],
    ['0.2.0', '^0.1.0', false],
    ['0.0.3', '^0.0.3', true],
    ['0.0.4', '^0.0.3', false],
    ['1.4.2', '^1.2.0', true],
    ['2.0.0', '^1.2.0', false],
    ['1.1.9', '^1.2.0', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.2.2', '~1.2.3', false],
  ])('%s against %s is %s', (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });

  it.each(['*', '>=0.1.0', '^0.1.0 || ^0.2.0', 'workspace:*', '^0.1.0-beta.1', ''])(
    'does not guess for the range "%s"',
    (range) => {
      expect(satisfies('0.1.0', range)).toBeNull();
    },
  );
});

describe('checkRelease', () => {
  it('passes when the tag, both versions and the range agree', () => {
    expect(checkRelease(pkgs())).toEqual([]);
  });

  it.each(['0.1.0', 'v0.1', 'v0.1.0-rc.1', 'v0.1.0+build', 'vv0.1.0', '', undefined])(
    'rejects the tag %j',
    (tag) => {
      expect(checkRelease(pkgs({ tag }))).toHaveLength(1);
    },
  );

  it('names the package whose version differs from the tag', () => {
    const problems = checkRelease(pkgs({ client: { version: '0.1.1' } }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('packages/client');
  });

  it('reports both packages when neither matches', () => {
    // client, cli, the VERSION of each (the client sends its own in x-client-version), and the range ^0.1.0
    expect(checkRelease(pkgs({ tag: 'v0.2.0' }))).toHaveLength(5);
  });

  it('fails when the CLI range does not include the version', () => {
    const cli = { version: '0.2.0', dependencies: { '@pearnaly/facilioo': '^0.1.0' } };
    const cliVersionSource = "export const VERSION = '0.2.0';\n";
    const problems = checkRelease(
      pkgs({
        tag: 'v0.2.0',
        client: { version: '0.2.0' },
        clientVersionSource: cliVersionSource,
        cli,
        cliVersionSource,
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('does not include 0.2.0');
  });

  it('fails when the VERSION constant behind --version was not bumped', () => {
    const problems = checkRelease(pkgs({ cliVersionSource: "export const VERSION = '0.0.9';\n" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('version.ts');
  });

  it('fails when version.ts has no VERSION constant to read', () => {
    expect(checkRelease(pkgs({ cliVersionSource: 'export default 1;\n' }))).toHaveLength(1);
    expect(checkRelease(pkgs({ cliVersionSource: undefined }))).toHaveLength(1);
  });

  it('fails when the VERSION constant that the client sends was not bumped', () => {
    const problems = checkRelease(
      pkgs({ clientVersionSource: "export const VERSION = '0.0.9';\n" }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('packages/client/src/version.ts');
  });

  it('fails when the client version.ts has no VERSION constant to read', () => {
    expect(checkRelease(pkgs({ clientVersionSource: 'export default 1;\n' }))).toHaveLength(1);
    expect(checkRelease(pkgs({ clientVersionSource: undefined }))).toHaveLength(1);
  });

  it('fails when the CLI does not depend on the client', () => {
    expect(checkRelease(pkgs({ cli: { version: '0.1.0', dependencies: {} } }))).toHaveLength(1);
  });

  it('fails loudly on a range it cannot check', () => {
    const cli = { version: '0.1.0', dependencies: { '@pearnaly/facilioo': '>=0.1.0' } };
    expect(checkRelease(pkgs({ cli }))[0]).toContain('cannot check');
  });
});

describe('the script', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('rejects a missing tag', () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('release check failed');
  });

  it('rejects a tag that is not this repository\u2019s version', () => {
    const r = run('v99.0.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('packages/client');
  });
});
