#!/usr/bin/env node
// Refuses a commit whose staged files contain a pattern from .personal-data.local.
// With --all it checks every tracked file in the index instead (run it from the repo root).
// Without .personal-data.local the commit is let through with one note that it was not checked; --all then fails,
// because there is nothing to check against.
// Patterns match as whole words, case-insensitively and ignoring accents; a run of whitespace in a
// pattern matches any run of whitespace. The matched pattern is never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PATTERNS_FILE = '.personal-data.local';
const MAX_FILE_BYTES = 256 * 1024 * 1024;

export function parsePatterns(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/** Returns why the patterns cannot be used, or null if they are fine. Never includes a pattern. */
export function checkPatterns(patterns) {
  if (patterns.some((p) => p.includes('\0') || p.includes('\uFFFD'))) {
    return `${PATTERNS_FILE} is not valid UTF-8 text (it contains NUL or U+FFFD characters, e.g. it was saved as UTF-16). Save it again as UTF-8.`;
  }
  if (patterns.length === 0) {
    return `${PATTERNS_FILE} contains no patterns (it is empty, or only has comments and blank lines).`;
  }
  if (patterns.some((p) => normalize(p).trim() === '')) {
    return `${PATTERNS_FILE} contains a pattern with nothing left once accents are folded (only accent marks and whitespace); it would match every line.`;
  }
  return null;
}

/** Fold accents: decompose (NFD takes composed and decomposed input alike), drop the combining marks, recompose. */
function normalize(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternRegExp(p) {
  const n = normalize(p);
  // A boundary is only required where the pattern itself starts or ends with a letter or digit.
  const start = /^[\p{L}\p{N}]/u.test(n) ? '(?<![\\p{L}\\p{N}])' : '';
  const end = /[\p{L}\p{N}]$/u.test(n) ? '(?![\\p{L}\\p{N}])' : '';
  const body = n.split(/\s+/u).map(escapeRegExp).join('\\s+');
  return new RegExp(`${start}${body}${end}`, 'iu');
}

const isBinary = (f) => typeof f.content === 'string' && f.content.includes('\0');

/**
 * @param {{path: string, content: string | null}[]} files
 * @param {string[]} patterns
 * @returns {string[]} "path" for a match in the path, "path:line" for a match in a line
 */
export function findPersonalData(files, patterns) {
  const res = patterns.map(patternRegExp);
  const hits = new Set();
  for (const f of files) {
    const path = normalize(f.path);
    if (res.some((re) => re.test(path))) hits.add(f.path);
    if (typeof f.content !== 'string' || isBinary(f)) continue;
    f.content.split('\n').forEach((line, i) => {
      const text = normalize(line);
      if (res.some((re) => re.test(text))) hits.add(`${f.path}:${i + 1}`);
    });
  }
  return [...hits];
}

/** Files whose content cannot be searched: binary ones, and ones git could not hand over. */
export function findUnreadable(files) {
  return files.flatMap((f) => {
    if (f.content === null) return [`${f.path}: cannot be read from the index`];
    if (isBinary(f)) return [`${f.path}: binary file, cannot be checked`];
    return [];
  });
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: MAX_FILE_BYTES });
}

function readIndexFile(path) {
  try {
    // ":0:" names stage 0 explicitly; a bare ":1:foo" would be read as stage 1 of "foo".
    return { path, content: git(['show', `:0:${path}`]) };
  } catch {
    return { path, content: null };
  }
}

function main(args) {
  const unknown = args.filter((a) => a !== '--all');
  if (unknown.length > 0) {
    console.error(`check-personal-data: unknown argument ${unknown[0]} (only --all is supported).`);
    process.exit(1);
  }
  const all = args.includes('--all');
  if (!existsSync(PATTERNS_FILE)) {
    if (!all) {
      // The list is private to each person who commits (it is git-ignored), so a clone has none until its owner makes
      // one. The commit is let through, and this says that nothing was checked.
      console.error(
        `check-personal-data: ${PATTERNS_FILE} is missing, so this commit was NOT checked for personal data. To turn the check on, create it with one pattern per line (see CONTRIBUTING.md).`,
      );
      return;
    }
    console.error(
      `check-personal-data: ${PATTERNS_FILE} is missing. Create it (one pattern per line) to check the tracked files (see CONTRIBUTING.md).`,
    );
    process.exit(1);
  }
  const patterns = parsePatterns(readFileSync(PATTERNS_FILE, 'utf8'));
  const problem = checkPatterns(patterns);
  if (problem) {
    console.error(`check-personal-data: ${problem}`);
    process.exit(1);
  }
  const names = (
    all
      ? git(['ls-files', '-z'])
      : git(['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z'])
  )
    .split('\0')
    .filter(Boolean);
  const files = [...new Set(names)].map(readIndexFile);
  const refusal = all ? 'Check failed' : 'Commit refused';
  const what = all ? 'tracked' : 'staged';
  const hits = findPersonalData(files, patterns);
  const unreadable = findUnreadable(files);
  if (hits.length > 0) {
    console.error(
      `${refusal}: ${what} content matches a pattern from ${PATTERNS_FILE} (pattern not shown):\n  ${hits.join('\n  ')}`,
    );
  }
  if (unreadable.length > 0) {
    console.error(
      `${refusal}: ${what} files that cannot be checked:\n  ${unreadable.join('\n  ')}`,
    );
  }
  if (hits.length > 0 || unreadable.length > 0) process.exit(1);
}

// Compare real paths: argv[1] keeps a symlink or junction path, while import.meta.url is already resolved.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main(process.argv.slice(2));
}
