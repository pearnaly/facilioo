// Runs scripts/setup-hooks.mjs (the `prepare` script of the root package) against throwaway folders.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../setup-hooks.mjs', import.meta.url));

// No GIT_* variable may leak in and redirect git to another repository.
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')),
);

let root;
let globalConfig;
// The tests read no git configuration of the machine they run on: the global one is a file of their own (empty unless a
// test fills it), and there is no system one. A hooks path in the real global configuration must not change the result.
let env;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
/** The hooks path of the repository around `cwd`, or '' when it has none set. */
const hooksPath = (cwd) => {
  const r = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return r.stdout.trim();
};
const run = (cwd) => spawnSync(process.execPath, [SCRIPT], { cwd, env, encoding: 'utf8' });

/** A package folder with the hook that the script points git at. */
function withHook(dir) {
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  writeFileSync(join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hooks-'));
  globalConfig = join(mkdtempSync(join(tmpdir(), 'hooks-global-')), 'gitconfig');
  writeFileSync(globalConfig, '');
  env = { ...clean, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dirname(globalConfig), { recursive: true, force: true });
});

describe('setup-hooks (the prepare script)', () => {
  it('points git at .githooks when the package folder is the root of its own repository', () => {
    git(root, 'init', '-q');
    withHook(root);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(hooksPath(root)).toBe('.githooks');
  });

  it('leaves another repository alone when the package sits inside it, in a folder of its own', () => {
    // e.g. the package installed from a registry or a git dependency into node_modules of a project
    git(root, 'init', '-q');
    const pkg = join(root, 'node_modules', 'facilioo-monorepo');
    withHook(pkg);
    const r = run(pkg);
    expect(r.status).toBe(0);
    expect(hooksPath(root)).toBe('');
  });

  it('leaves a repository alone when the package folder is only a subfolder of it', () => {
    git(root, 'init', '-q');
    const sub = join(root, 'tools', 'facilioo');
    withHook(sub);
    expect(run(sub).status).toBe(0);
    expect(hooksPath(root)).toBe('');
  });

  it('does nothing and does not fail when there is no git repository at all', () => {
    withHook(root);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('does nothing when the package has no .githooks folder', () => {
    git(root, 'init', '-q');
    expect(run(root).status).toBe(0);
    expect(hooksPath(root)).toBe('');
  });

  it('does not change a hooks path the user set for the repository', () => {
    git(root, 'init', '-q');
    withHook(root);
    git(root, 'config', 'core.hooksPath', 'my-hooks');
    expect(run(root).status).toBe(0);
    expect(hooksPath(root)).toBe('my-hooks');
  });

  it('does not change a hooks path that comes from the global git configuration', () => {
    git(root, 'init', '-q');
    withHook(root);
    writeFileSync(globalConfig, '[core]\n\thooksPath = /somewhere/hooks\n');
    expect(run(root).status).toBe(0);
    // nothing was written to the repository, and the effective path is still the global one
    expect(hooksPath(root)).toBe('');
    expect(git(root, 'config', '--get', 'core.hooksPath').trim()).toBe('/somewhere/hooks');
  });

  it('does not change a hooks path that is set for this worktree only', () => {
    git(root, 'init', '-q');
    withHook(root);
    git(root, 'config', 'extensions.worktreeConfig', 'true');
    git(root, 'config', '--worktree', 'core.hooksPath', 'worktree-hooks');
    expect(run(root).status).toBe(0);
    expect(hooksPath(root)).toBe('');
    expect(git(root, 'config', '--get', 'core.hooksPath').trim()).toBe('worktree-hooks');
  });
});

describe('the prepare script of the root package', () => {
  it('runs this script, and does not run git config by itself (which would reach into any repository around it)', async () => {
    const { readFileSync } = await import('node:fs');
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts.prepare).toBe('node scripts/setup-hooks.mjs');
  });
});
