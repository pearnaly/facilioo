// Runs scripts/check-personal-data.mjs as a child process against throwaway git repos.
// Only invented patterns are used; the real .personal-data.local is never touched.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../check-personal-data.mjs', import.meta.url));

// No GIT_* variable (GIT_DIR, GIT_INDEX_FILE, ...) may leak in and redirect git to another repository.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')),
);

let root; // temp dir holding the repo and everything else a test needs
let repo;

function git(...args) {
  return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
}

/** Throwaway repos only: signing is off for these commits, never for a real repository. */
function commit(message) {
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
}

function write(name, content) {
  writeFileSync(join(repo, name), content);
}

function run(args = [], { script = SCRIPT } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: repo, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cpd-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'nohooks'));
  git('init', '-q');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.hooksPath', join(root, 'nohooks'));
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.safecrlf', 'false');
  write('.personal-data.local', '# invented patterns\nMuster\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('check-personal-data (staged mode)', () => {
  it('passes when the staged content is clean, even if the working tree is dirty', () => {
    write('a.txt', 'nothing to see\n');
    git('add', 'a.txt');
    write('a.txt', 'Herr Muster\n'); // not staged
    expect(run().code).toBe(0);
  });

  it('refuses when the staged content is dirty, even if the working tree is clean', () => {
    write('a.txt', 'line one\nHerr Muster\n');
    git('add', 'a.txt');
    write('a.txt', 'nothing to see\n'); // not staged
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('a.txt:2');
    expect(r.err).not.toMatch(/muster/i);
  });

  it('reports a renamed file under its new name', () => {
    write('old.txt', 'Herr Muster\n');
    git('add', 'old.txt');
    commit('base');
    git('mv', 'old.txt', 'new.txt');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('new.txt:1');
    expect(r.err).not.toContain('old.txt');
  });

  it('skips a deleted file', () => {
    write('gone.txt', 'Herr Muster\n');
    git('add', 'gone.txt');
    commit('base');
    git('rm', '-q', 'gone.txt');
    expect(run().code).toBe(0);
  });

  it('handles a path with a space', () => {
    write('my file.txt', 'Herr Muster\n');
    git('add', 'my file.txt');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('my file.txt:1');
  });

  it('refuses a staged binary file because it cannot be checked', () => {
    writeFileSync(join(repo, 'blob.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    git('add', 'blob.dat');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('blob.dat: binary file, cannot be checked');
  });

  it('rejects an unknown argument', () => {
    const r = run(['--bogus']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--bogus');
  });
});

describe('check-personal-data (patterns file)', () => {
  beforeEach(() => {
    write('a.txt', 'nothing to see\n');
    git('add', 'a.txt');
  });

  it('lets a commit pass when there is no patterns file, and says once that nothing was checked', () => {
    rmSync(join(repo, '.personal-data.local'));
    write('a.txt', 'Herr Muster\n'); // would match, had there been a pattern
    git('add', 'a.txt');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
    const lines = r.err.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('.personal-data.local');
    expect(lines[0]).toContain('missing');
    expect(lines[0]).toContain('NOT checked');
    expect(lines[0]).toContain('CONTRIBUTING.md');
  });

  it('still refuses to check everything (--all) without a patterns file: there is nothing to check against', () => {
    rmSync(join(repo, '.personal-data.local'));
    const r = run(['--all']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('is missing');
  });

  it('is unchanged when the file is there: a match still refuses the commit', () => {
    write('a.txt', 'Herr Muster\n');
    git('add', 'a.txt');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('a.txt:1');
  });

  it.each([
    ['an empty file', ''],
    ['only comments and blank lines', '# nothing here\n\n   \n# still nothing\n'],
  ])('refuses %s', (_name, content) => {
    write('.personal-data.local', content);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('no patterns');
  });

  it('refuses a UTF-16 patterns file', () => {
    writeFileSync(
      join(repo, '.personal-data.local'),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Muster\r\n', 'utf16le')]),
    );
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('UTF-8');
    expect(r.err).not.toMatch(/muster/i);
  });

  it('refuses a patterns file with replacement characters', () => {
    write('.personal-data.local', 'Mu\uFFFDster\n');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain('UTF-8');
  });

  it('accepts a patterns file with a UTF-8 byte order mark', () => {
    write('.personal-data.local', '\uFEFFMuster\n');
    write('a.txt', 'Herr Muster\n');
    git('add', 'a.txt');
    expect(run().code).toBe(1);
  });
});

describe('check-personal-data (--all)', () => {
  it('finds a committed file', () => {
    write('tracked.txt', 'Herr Muster\n');
    git('add', 'tracked.txt');
    commit('base');
    expect(run().code).toBe(0); // nothing staged
    const r = run(['--all']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('tracked.txt:1');
    expect(r.err).not.toMatch(/muster/i);
  });

  it('passes when every tracked file is clean', () => {
    write('tracked.txt', 'nothing to see\n');
    git('add', 'tracked.txt');
    commit('base');
    expect(run(['--all']).code).toBe(0);
  });

  it('refuses a tracked binary file', () => {
    writeFileSync(join(repo, 'blob.dat'), Buffer.from([0x00, 0x01]));
    git('add', 'blob.dat');
    commit('base');
    const r = run(['--all']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('blob.dat: binary file, cannot be checked');
  });
});

describe('check-personal-data (entry point)', () => {
  it('still checks when the script is reached through a directory junction', () => {
    // The script is copied, so cleanup can never follow the link into the real repository.
    const real = join(root, 'tools');
    mkdirSync(real);
    copyFileSync(SCRIPT, join(real, 'check-personal-data.mjs'));
    const link = join(root, 'tools-link');
    symlinkSync(real, link, 'junction');
    try {
      write('a.txt', 'Herr Muster\n');
      git('add', 'a.txt');
      const r = run([], { script: join(link, 'check-personal-data.mjs') });
      expect(r.code).toBe(1);
      expect(r.err).toContain('a.txt:1');
    } finally {
      unlinkSync(link);
    }
  });
});
