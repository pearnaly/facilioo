#!/usr/bin/env node
// Fails when a tracked file under spec/ carries facilioo's prose.
//
// The repository keeps the shape of the API (names, paths, types, enums), not the text that explains it: that
// text is facilioo's, and their document, which holds all of it, stays out of the repository (it is
// git-ignored; see spec/README.md). So no tracked spec/**/*.json may have a description, summary, title,
// example, external link, tag, contact, terms or extension key where it is a keyword (the list is PROSE_KEYS in
// prune-spec.mjs), and spec/swagger.v2.json may not be tracked at all.
//
//   node scripts/check-spec-prose.mjs
//
// Run by `npm test` (scripts/test/spec-files.test.mjs) and by CI.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findProse } from './prune-spec.mjs';

/** facilioo's own document, which is kept on one machine only. */
export const PINNED_DOCUMENT = 'spec/swagger.v2.json';

const SPEC_JSON = /^spec\/.+\.json$/;

/**
 * @param {{path: string, text: string}[]} files the tracked files, with paths relative to the repository root
 * @returns {string[]} one line per problem; empty when all is well
 */
export function checkSpecFiles(files) {
  const problems = [];
  for (const { path, text } of files) {
    if (path === PINNED_DOCUMENT) {
      problems.push(
        `${path} is tracked: facilioo's own document must stay out of the repository (git rm --cached ${path})`,
      );
    } else if (SPEC_JSON.test(path)) {
      let document;
      try {
        document = JSON.parse(text);
      } catch {
        problems.push(`${path} is not valid JSON`);
        continue;
      }
      const found = findProse(document);
      if (found.length > 0) {
        problems.push(
          `${path} carries prose: ${found.length} ${found.length === 1 ? 'key' : 'keys'}, the first at ${found[0]}`,
        );
      }
    }
  }
  return problems;
}

/**
 * The tracked files under spec/ of the repository at root, read from the work tree. Without git (a source
 * archive, say) nothing is tracked, so it reads the JSON files that are there, except the pinned document: that
 * one is git-ignored and nobody can commit it from such a folder.
 * @returns {{path: string, text: string}[]}
 */
export function readSpecFiles(root, { useGit = true } = {}) {
  let paths;
  if (useGit) {
    try {
      paths = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', 'spec'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split('\0')
        .filter(Boolean);
    } catch {
      paths = undefined;
    }
  }
  paths ??= listJson(root, 'spec').filter((path) => path !== PINNED_DOCUMENT);
  return paths
    .filter((path) => existsSync(join(root, path))) // tracked but deleted in the work tree
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }));
}

function listJson(root, dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return listJson(root, path);
    return SPEC_JSON.test(path) ? [path] : [];
  });
}

// Run only when started as a script, not when a test imports it.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = readSpecFiles(root);
  const problems = checkSpecFiles(files);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`spec check failed: ${problem}`);
    process.exit(1);
  }
  const count = files.filter((file) => SPEC_JSON.test(file.path)).length;
  console.log(`spec check passed: ${count} JSON file(s) under spec/ carry no prose`);
}
