#!/usr/bin/env node
// The `prepare` script of the root package: points git at .githooks, where the pre-commit hook is.
//
// It does so only when this folder is the root of its own git repository. `prepare` also runs when the package is
// installed from somewhere else (as a git dependency, or from a tarball into a folder inside another project's
// repository); there, `git config` would reach into that repository and set a hook that is none of its business.
// It does nothing, and never fails the install, when git is missing, when there is no repository, or when the
// repository already has a hooks path in effect, whether it was set for the repository, for the worktree, for the user
// (the global configuration) or for the machine.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Returns what it did, for the message and the tests: 'set', or the reason why it did nothing. */
export function setupHooks(root) {
  if (!existsSync(join(root, '.githooks', 'pre-commit'))) return 'no-hook';
  let top;
  try {
    top = git(root, ['rev-parse', '--show-toplevel']);
  } catch {
    return 'no-repository';
  }
  if (realpathSync.native(top) !== realpathSync.native(root)) return 'not-the-root';
  try {
    // Without --local: the value that git would use, whichever configuration file it comes from.
    if (git(root, ['config', '--get', 'core.hooksPath']) !== '') return 'has-hooks-path';
  } catch {
    // `git config --get` exits 1 when the key is not set: that is the case to handle
  }
  git(root, ['config', 'core.hooksPath', '.githooks']);
  return 'set';
}

// Run only when started as a script, not when a test imports it.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    setupHooks(process.cwd());
  } catch {
    // A failed hook setup must not fail the install.
  }
}
