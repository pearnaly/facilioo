#!/usr/bin/env node
// Downloads facilioo's current OpenAPI document, prunes it (to the endpoints this project uses, and to their
// shape alone) and compares the result with the committed spec/pruned.json. The document itself is not part of
// the repository: it is written to spec/swagger.v2.json, which is git-ignored, and spec/README.md pins it by
// its SHA-256 and download date.
// Everything is checked in memory first. Files are written only when the whole update succeeded,
// so a bad download never leaves spec/ half-updated.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneSpec } from './prune-spec.mjs';

export const SPEC_URL = 'https://api.facilioo.de/swagger/v2.0/swagger.json';
const DOCUMENT_NAME = 'swagger.v2.json';

const DATE_LINE = /Downloaded: (\d{4}-\d{2}-\d{2})/;
const SHA_LINE = /SHA-256: `([0-9a-f]{64})`/;

/** What spec/README.md records of the pinned document: the download date and the SHA-256 (lower case hex), or null. */
export function readPin(readme) {
  return { date: DATE_LINE.exec(readme)?.[1] ?? null, sha256: SHA_LINE.exec(readme)?.[1] ?? null };
}

/** The SHA-256 of a document's text, as the README pins it. */
export const sha256Of = (text) => createHash('sha256').update(text).digest('hex');

// An expected failure: bad download, bad spec, bad README. The command line prints the message
// and exits with exitCode (2 download or spec shape, 3 endpoints.txt not satisfied, 4 README,
// 5 writing the files failed).
export class UpdateError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.name = 'UpdateError';
    this.exitCode = exitCode;
  }
}

// What the command line prints for an UpdateError. Exits 2, 3 and 4 happen before any write, so nothing
// was changed. Exit 5 is a failed write, and its message says by itself what state the files are in.
export function reportFailure(err, write) {
  write(`spec:update failed: ${err.message}`);
  if (err.exitCode !== 5) write('Nothing in spec/ was changed.');
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

// A local copy of the retry rule of packages/cli/src/atomic.ts (this script stays standalone). On Windows
// only, a virus scanner, the indexer or OneDrive can hold a file for a moment, and a rename or a write over
// it fails with EPERM, EBUSY or EACCES. That is retried after each of these delays, in milliseconds.
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([10, 20, 40, 80, 160]);
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

const codeOf = (err) => {
  try {
    return typeof err?.code === 'string' ? err.code : undefined;
  } catch {
    return undefined;
  }
};

// A synchronous pause, as the whole script is synchronous in its file work.
const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// Runs op; on Windows, a transient failure is retried after each of the delays. The last error is thrown.
function withRetries(op, { platform, delays, sleep }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return op();
    } catch (err) {
      const delay = delays[attempt];
      if (platform !== 'win32' || delay === undefined || !TRANSIENT.has(codeOf(err))) throw err;
      sleep(delay);
    }
  }
}

function describeNetworkError(err) {
  const message = err?.message ?? err;
  const cause = err?.cause?.message;
  return oneLine(cause ? `${message} (${cause})` : message);
}

// How to get back files that could not be put back. The document is not in git (see the top of this file), so
// git cannot restore it; downloading it again can, and the tracked files come back from git.
export function restoreAdvice(names) {
  const advice = [];
  if (names.some((name) => name !== DOCUMENT_NAME)) advice.push('git checkout -- spec/');
  if (names.includes(DOCUMENT_NAME))
    advice.push('npm run spec:update (swagger.v2.json is not in git)');
  return advice.join(' and ');
}

// Stages every file as a temp file next to it, then renames the temp files into place.
// - A failing temp write changes nothing.
// - A failing rename puts back the files already replaced, from the old contents held in memory (a file
//   that did not exist before is deleted again), and removes the temp files. The file whose rename failed
//   was never replaced. If putting a file back fails too, the error names it and suggests git checkout.
// - Each rename, each write or removal that puts a file back and each removal of a temp file is retried on a
//   transient failure (see withRetries) before it counts as failed. Removing the temp files stays best effort.
// This is not atomic: a crash between two renames, or a failed restore, leaves a mix of old and new files.
// writes: [{ file, content, old }], old being the file's previous bytes, or null if it did not exist.
// retry: (op) => the result of op, run with the retries.
function writeAll(writes, rename, retry) {
  const staged = writes.map((write) => ({ ...write, temp: `${write.file}.${process.pid}.tmp` }));
  const removeTemps = () => {
    for (const { temp } of staged) {
      try {
        retry(() => rmSync(temp, { force: true }));
      } catch {
        // A leftover temp file does no harm; *.tmp is git-ignored.
      }
    }
  };

  for (const { file, content, temp } of staged) {
    try {
      writeFileSync(temp, content);
    } catch (err) {
      removeTemps();
      throw new UpdateError(
        `could not write ${basename(file)} (${oneLine(err.message)}); nothing was changed`,
        5,
      );
    }
  }

  const replaced = [];
  for (const write of staged) {
    try {
      retry(() => rename(write.temp, write.file));
    } catch (err) {
      const unrestored = [];
      for (const { file, old } of replaced.reverse()) {
        try {
          if (old === null) retry(() => rmSync(file, { force: true }));
          else retry(() => writeFileSync(file, old));
        } catch {
          unrestored.push(basename(file));
        }
      }
      removeTemps();
      const what = `could not replace ${basename(write.file)} (${oneLine(err.message)})`;
      throw new UpdateError(
        unrestored.length > 0
          ? `${what}; could not restore: ${unrestored.join(', ')} - run: ${restoreAdvice(unrestored)}`
          : `${what}; the old files are in place, nothing was changed`,
        5,
      );
    }
    replaced.push(write);
  }
}

// old: the file's previous bytes (a Buffer) or null; next: the new content as a value. The pruned spec has no
// example values (the pruning leaves them out), so two downloads on different days, whose examples differ in
// dates and times alone, give the same pruned spec.
function differs(old, next) {
  if (old === null) return true;
  try {
    return JSON.stringify(JSON.parse(old.toString('utf8'))) !== JSON.stringify(next);
  } catch {
    return true; // the old file is not valid JSON
  }
}

const readOld = (file) => (existsSync(file) ? readFileSync(file) : null);
const lf = (buffer) => buffer.toString('utf8').replace(/\r\n/g, '\n');

// specDir holds endpoints.txt and README.md, and receives swagger.v2.json and pruned.json.
//
// What is compared and what is written:
// - pruned.json is committed. It is compared with what pruning the download gives, and replaced when that differs.
// - swagger.v2.json is the pinned document, on this machine only. It is replaced together with pruned.json, and
//   also when it is missing (a fresh clone) or is not the document the README pins (its SHA-256 differs): the
//   download then becomes the pinned document, and the README gets its SHA-256 and the date. So the three files
//   always belong together. When pruned.json is up to date and the document on disk is the pinned one, nothing
//   is written, whatever else the download differs in (other endpoints, prose, the example dates).
// fetchImpl, url, timeoutMs, today, rename, platform, sleep and retryDelaysMs are injectable for tests.
// platform (default process.platform) decides whether a transient failure is retried: only 'win32' does.
// sleep(ms) is the pause before a retry, retryDelaysMs the pauses, one retry for each entry (default
// DEFAULT_RETRY_DELAYS_MS, also for null).
export async function updateSpec({
  specDir,
  fetchImpl = fetch,
  url = SPEC_URL,
  timeoutMs = 60_000,
  today = new Date().toISOString().slice(0, 10),
  rename = renameSync,
  platform = process.platform,
  sleep = sleepSync,
  retryDelaysMs,
}) {
  // Read first, so that a broken call fails before it touches the network.
  const endpointLines = readFileSync(join(specDir, 'endpoints.txt'), 'utf8').split(/\r?\n/);

  let text;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new UpdateError(`download failed: HTTP ${res.status}`, 2);
    text = await res.text();
  } catch (err) {
    if (err instanceof UpdateError) throw err;
    throw new UpdateError(`download failed: ${describeNetworkError(err)}`, 2);
  }

  let spec;
  try {
    spec = JSON.parse(text);
  } catch (err) {
    throw new UpdateError(`downloaded content is not valid JSON (${oneLine(err.message)})`, 2);
  }
  if (
    !spec ||
    typeof spec !== 'object' ||
    typeof spec.openapi !== 'string' ||
    !spec.paths ||
    typeof spec.paths !== 'object'
  ) {
    throw new UpdateError(
      'downloaded JSON is not an OpenAPI spec (no "openapi" version string or no "paths")',
      2,
    );
  }

  let pruned;
  try {
    pruned = pruneSpec(spec, endpointLines);
  } catch (err) {
    throw new UpdateError(`new spec no longer satisfies endpoints.txt: ${oneLine(err.message)}`, 3);
  }

  const swaggerPath = join(specDir, DOCUMENT_NAME);
  const prunedPath = join(specDir, 'pruned.json');
  const readmePath = join(specDir, 'README.md');
  const newSwagger = JSON.stringify(spec, null, 2) + '\n';
  const newPruned = JSON.stringify(pruned, null, 2) + '\n';
  const oldSwagger = readOld(swaggerPath);
  const oldPruned = readOld(prunedPath);
  let oldReadme;
  try {
    oldReadme = readFileSync(readmePath);
  } catch (err) {
    throw new UpdateError(`spec/README.md could not be read (${oneLine(err.message)})`, 4);
  }
  const readme = oldReadme.toString('utf8');
  const pin = readPin(readme);

  const prunedChanged = differs(oldPruned, pruned);
  // The document on disk is the pinned one when the README's SHA-256 is that of its text (line ends as LF).
  const pinned = oldSwagger !== null && pin.sha256 === sha256Of(lf(oldSwagger));
  const documentWritten = prunedChanged || !pinned;

  const writes = [];
  if (documentWritten) {
    // Without both lines in the README the pin cannot be kept: stop before anything is written.
    if (pin.date === null) {
      throw new UpdateError(
        'spec/README.md has no "Downloaded: YYYY-MM-DD" line to update; restore it and run again',
        4,
      );
    }
    if (pin.sha256 === null) {
      throw new UpdateError(
        'spec/README.md has no "SHA-256: `<64 hex digits>`" line to update; restore it and run again',
        4,
      );
    }
    // A file that is byte-for-byte the same is not rewritten.
    if (oldSwagger === null || lf(oldSwagger) !== newSwagger) {
      writes.push({ file: swaggerPath, content: newSwagger, old: oldSwagger });
    }
    if (prunedChanged && (oldPruned === null || lf(oldPruned) !== newPruned)) {
      writes.push({ file: prunedPath, content: newPruned, old: oldPruned });
    }
    const pinText = readme
      .replace(DATE_LINE, `Downloaded: ${today}`)
      .replace(SHA_LINE, `SHA-256: \`${sha256Of(newSwagger)}\``);
    if (pinText !== readme) writes.push({ file: readmePath, content: pinText, old: oldReadme });
  }
  // A delay that is not a finite number of at least 0 counts as 0 (Atomics.wait waits forever for NaN).
  const delays = (retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS).map((ms) =>
    Number.isFinite(ms) && ms > 0 ? ms : 0,
  );
  writeAll(writes, rename, (op) => withRetries(op, { platform, delays, sleep }));

  return {
    changed: documentWritten,
    documentWritten,
    prunedChanged,
    written: writes.map(({ file }) => basename(file)),
    paths: Object.keys(pruned.paths).length,
    schemas: Object.keys(pruned.components.schemas).length,
  };
}

// What the command line runs: updateSpec, but with a longer wait before it gives up on a locked file.
// spec:update is rare and interactive, swagger.v2.json is about 4 MB, and editors' file watchers and
// virus scanners react to these files. The schedule is DOCUMENT_WRITE's in packages/cli/src/atomic.ts.
export const COMMAND_RETRY_DELAYS_MS = Object.freeze([100, 200, 400, 800, 1600, 2000]);
export const updateSpecAsCommand = (options) =>
  updateSpec({ ...options, retryDelaysMs: options.retryDelaysMs ?? COMMAND_RETRY_DELAYS_MS });

// Compare real paths: import.meta.url resolves symlinks and junctions, process.argv[1] does not.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const specDir = fileURLToPath(new URL('../spec/', import.meta.url));
  try {
    const result = await updateSpecAsCommand({ specDir });
    if (!result.changed) {
      console.log(
        'No change: spec/pruned.json already matches the download, and spec/swagger.v2.json is the pinned document.',
      );
    } else if (!result.prunedChanged) {
      console.log(
        'spec/swagger.v2.json (not in git) was missing or was not the pinned document, and is now the download; ' +
          'spec/README.md pins it. Nothing changed in the endpoints this project uses: spec/pruned.json is the same.',
      );
    } else {
      console.log(`spec/pruned.json changed: ${result.paths} paths, ${result.schemas} schemas.`);
      try {
        // Display only. Whether anything changed was decided in memory above.
        const repoRoot = fileURLToPath(new URL('..', import.meta.url));
        const stat = execFileSync('git', ['diff', '--stat', '--', 'spec/pruned.json'], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim();
        if (stat) console.log(stat);
      } catch {
        // No git, or not a checkout: the message above is enough.
      }
      console.log(
        'Review: git diff spec/pruned.json spec/README.md   Then: npm run spec:generate   (spec/swagger.v2.json stays out of git)',
      );
    }
  } catch (err) {
    if (!(err instanceof UpdateError)) throw err;
    reportFailure(err, (line) => console.error(line));
    process.exit(err.exitCode);
  }
}
