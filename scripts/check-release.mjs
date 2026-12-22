#!/usr/bin/env node
// Release pre-flight, run by .github/workflows/release.yml before anything is staged on npm.
//
//   node scripts/check-release.mjs v0.1.0
//
// Exits 1 unless the tag is vX.Y.Z (no pre-release part), both packages are at exactly that version, the
// CLI's dependency range on @pearnaly/facilioo includes it, and the VERSION constants that the packages report
// (packages/cli/src/version.ts, printed by --version and sent as x-client-version; packages/client/src/version.ts,
// sent as x-client-version by the library) say the same. It reads package.json files only: no network,
// no npm. Ranges are checked for the three forms this repo uses (X.Y.Z, ^X.Y.Z, ~X.Y.Z); any other form is a
// failure that says so, rather than a guess.
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const RANGE = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/;

const triple = (m) => [Number(m[1]), Number(m[2]), Number(m[3])];

function compare(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** True/false for X.Y.Z, ^X.Y.Z and ~X.Y.Z against a stable version; null for any other range. */
export function satisfies(version, range) {
  const v = STABLE.exec(version);
  const r = RANGE.exec(range);
  if (!v || !r) return null;
  const ver = triple(v);
  const [major, minor, patch] = [Number(r[2]), Number(r[3]), Number(r[4])];
  const low = [major, minor, patch];
  if (r[1] === '') return compare(ver, low) === 0;
  let high;
  if (r[1] === '~') high = [major, minor + 1, 0];
  else if (major > 0) high = [major + 1, 0, 0];
  else if (minor > 0) high = [0, minor + 1, 0];
  else high = [0, 0, patch + 1];
  return compare(ver, low) >= 0 && compare(ver, high) < 0;
}

/**
 * @param {{tag: string, cliVersionSource: string, clientVersionSource: string, client: {name?: string, version?: string}, cli: {name?: string, version?: string, dependencies?: Record<string, string>}}} input
 * @returns {string[]} one line per problem; empty when the release may go ahead
 */
export function checkRelease({ tag, client, cli, cliVersionSource, clientVersionSource }) {
  const problems = [];
  const m = /^v(.+)$/.exec(tag ?? '');
  if (!m || !STABLE.test(m[1])) {
    return [
      `tag "${tag}" is not of the form vX.Y.Z (pre-release tags are not released by this workflow)`,
    ];
  }
  const version = m[1];
  for (const [label, pkg] of [
    ['packages/client', client],
    ['packages/cli', cli],
  ]) {
    if (pkg.version !== version) {
      problems.push(`${label} is at version ${pkg.version}, but the tag is ${tag}`);
    }
  }
  const constant = /export const VERSION = '([^']*)'/.exec(cliVersionSource ?? '');
  if (!constant) {
    problems.push(
      "packages/cli/src/version.ts has no line of the form: export const VERSION = 'X.Y.Z'",
    );
  } else if (constant[1] !== version) {
    problems.push(
      `packages/cli/src/version.ts says VERSION is ${constant[1]}, so --version would not match the tag ${tag}`,
    );
  }
  const clientConstant = /export const VERSION = '([^']*)'/.exec(clientVersionSource ?? '');
  if (!clientConstant) {
    problems.push(
      "packages/client/src/version.ts has no line of the form: export const VERSION = 'X.Y.Z'",
    );
  } else if (clientConstant[1] !== version) {
    problems.push(
      `packages/client/src/version.ts says VERSION is ${clientConstant[1]}, so the library would send a version that does not match the tag ${tag}`,
    );
  }
  const range = cli.dependencies?.['@pearnaly/facilioo'];
  if (range === undefined) {
    problems.push('packages/cli does not depend on @pearnaly/facilioo');
  } else {
    const ok = satisfies(version, range);
    if (ok === null) {
      problems.push(
        `packages/cli depends on @pearnaly/facilioo "${range}", a range form scripts/check-release.mjs cannot check (supported: X.Y.Z, ^X.Y.Z, ~X.Y.Z)`,
      );
    } else if (!ok) {
      problems.push(
        `packages/cli depends on @pearnaly/facilioo "${range}", which does not include ${version}`,
      );
    }
  }
  return problems;
}

function main() {
  const tag = process.argv[2];
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const read = (dir) =>
    JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  const cliVersionSource = readFileSync(join(root, 'packages', 'cli', 'src', 'version.ts'), 'utf8');
  const clientVersionSource = readFileSync(
    join(root, 'packages', 'client', 'src', 'version.ts'),
    'utf8',
  );
  const problems = checkRelease({
    tag,
    client: read('client'),
    cli: read('cli'),
    cliVersionSource,
    clientVersionSource,
  });
  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`release check failed: ${p}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `release check passed: ${tag} matches both packages, the CLI's dependency range and both VERSION constants\n`,
  );
}

// Run only when started as a script, not when a test imports it.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
