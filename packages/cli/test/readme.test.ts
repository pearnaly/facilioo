import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SAFE_EXTENSIONS } from '../src/fs-names.js';

const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/** The list is the code span after "allowlist:" in the sync section. */
function listedExtensions(): string[] {
  const listed = /allowlist:\s+`([^`]+)`/.exec(README)?.[1];
  expect(
    listed,
    'the README no longer has the allowlist as a code span after "allowlist:"; fix this test or the README',
  ).toBeDefined();
  return listed!.trim().split(/\s+/);
}

describe('the README of the CLI', () => {
  it('lists exactly the extensions that a downloaded file keeps (SAFE_EXTENSIONS)', () => {
    const extensions = listedExtensions();
    expect(new Set(extensions).size, 'an extension is listed twice').toBe(extensions.length);
    expect([...extensions].sort()).toEqual([...SAFE_EXTENSIONS].sort());
  });

  it('does not list anything that opens as a program, a script, a shortcut or a page, or holds macros', () => {
    const extensions = listedExtensions();
    for (const ext of ['svg', 'html', 'htm', 'xlsm', 'docm', 'pptm', 'exe', 'js', 'lnk', 'hta'])
      expect(extensions, ext).not.toContain(ext);
  });

  // Only while an archive type is on the allowlist: without one there is no such risk to name, and the failure of the
  // test of the list above is what tells that the README is out of date.
  const ARCHIVES = ['zip', '7z', 'rar'].filter((ext) => SAFE_EXTENSIONS.includes(ext));

  it.runIf(ARCHIVES.length > 0)(
    'names the archive types that the allowlist keeps as an accepted risk',
    () => {
      const named = /Archives \(((?:`[^`]+`(?:, )?)+)\) can contain programs/.exec(README)?.[1];
      expect(
        named,
        `the allowlist keeps ${ARCHIVES.join(', ')}, so the accepted risks of the README must say "Archives (\`…\`) can contain programs"`,
      ).toBeDefined();
      expect(named!.replaceAll('`', '').split(', ')).toEqual(ARCHIVES);
      expect(README).toContain('carries no Mark of the Web either');
    },
  );

  it('gives the form of the MCP setup that works on native Windows, with both ways of starting the server', () => {
    expect(README).toContain('claude mcp add facilioo -- cmd /c facilioo mcp');
    expect(README).toContain(
      '{ "command": "node", "args": ["C:/path/to/facilioo/packages/cli/dist/index.js", "mcp"] }',
    );
  });

  it('says which Node a clone needs and which one the built CLI runs on', () => {
    const root = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { engines: { node: string } };
    const cli = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      engines: { node: string };
    };
    const rootVersion = /^>=(\d+\.\d+)$/.exec(root.engines.node)?.[1];
    const cliVersion = /^>=(\d+\.\d+)$/.exec(cli.engines.node)?.[1];
    expect(rootVersion).toBeDefined();
    expect(cliVersion).toBeDefined();
    expect(README).toContain(`Node ${cliVersion} or newer`);
    expect(README).toContain(`Node ${rootVersion} or newer`);
  });
});

// The build and smoke-check instructions are in the contributing guide, not in the README of the repository (which is short).
describe('the contributing guide of the repository', () => {
  const ROOT = readFileSync(new URL('../../../CONTRIBUTING.md', import.meta.url), 'utf8');

  it('says which Node a clone needs (the engines of the root package) and the one the built packages run on', () => {
    const root = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { engines: { node: string } };
    const cli = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      engines: { node: string };
    };
    expect(ROOT).toContain(`Node ${/^>=(\d+\.\d+)$/.exec(root.engines.node)![1]} or newer`);
    expect(ROOT).toContain(`Node ${/^>=(\d+\.\d+)$/.exec(cli.engines.node)![1]} or newer`);
  });

  it('shows how the smoke check is started, with a profile, and which program the script runs', () => {
    expect(ROOT).toContain('npm run smoke [-- <profile>]');
    const script = (
      JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
        scripts: { smoke: string };
      }
    ).scripts.smoke;
    // The program that the script starts is the one the README names, and not smoke.js, which only defines the check.
    const program = /node (\S+)$/.exec(script)?.[1];
    expect(program).toBe('packages/cli/dist/smoke-main.js');
    expect(ROOT).toContain(program!);
  });
});
