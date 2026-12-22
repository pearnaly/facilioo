import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeJsonAtomic } from '../config.js';
import { CliError, codeOf, EXIT } from '../errors.js';
import { localFileError } from '../local-files.js';

/** The state version this program reads and writes. A file with a higher one comes from a newer facilioo. */
export const STATE_VERSION = 1;

// Loose objects keep the keys this version does not know, so that a load followed by a save does not drop what a newer
// version wrote (the same rule as the config).
export const SyncStateZ = z.looseObject({
  version: z.literal(STATE_VERSION).default(STATE_VERSION),
  /** file id -> where it was put */
  files: z
    .record(
      z.string(),
      z.looseObject({
        documentId: z.number(),
        path: z.string(),
        sha256: z.string(),
        syncedAt: z.string(),
      }),
    )
    .default({}),
  /** path -> hash cache */
  hashes: z
    .record(
      z.string(),
      z.looseObject({ size: z.number(), mtimeMs: z.number(), sha256: z.string() }),
    )
    .default({}),
});
export type SyncState = z.infer<typeof SyncStateZ>;

export function statePath(configDir: string, profile: string): string {
  return join(configDir, `sync-state.${profile}.json`);
}

export interface LoadOptions {
  platform: NodeJS.Platform;
  now: () => Date;
  /** A real run sets a damaged state aside; a dry run writes nothing, so it only says so. */
  setAside: boolean;
  /** Told that a damaged state was found (it is not an error: the run starts empty). */
  warn?: (message: string) => void;
  /** What tests replace. */
  rename?: (from: string, to: string) => void;
}

/** `20261220T120000`: sorts by time, and has no character that a file name on any system refuses. */
function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d+Z$/, '')
    .replace(/[-:]/g, '');
}

/**
 * The sync state at `path`.
 *
 * - No file: empty. That is the only read failure that means empty; any other (a folder in the way, no permission, a disk
 *   error) is a local file error (exit 4), because starting empty would hide it and the next save would replace what is there.
 * - A state of a newer version: refused (exit 10, "update facilioo"), untouched.
 * - A file that is not a state (not JSON, or of another shape): damaged. It is renamed to `<path>.damaged-<time>` and the
 *   run starts empty; the next run still recognises files that are on disk by their content, so only time is lost.
 */
export function loadState(path: string, opts: LoadOptions): SyncState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return SyncStateZ.parse({});
    throw localFileError(path, e, opts.platform, 'read');
  }
  let raw: unknown;
  try {
    // Windows editors save UTF-8 with a byte order mark, which JSON.parse does not accept.
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return damaged(path, opts);
  }
  // Before the shape is checked: a newer version may have changed the shape, and "damaged" would mislead.
  const version =
    typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined;
  if (typeof version === 'number' && Number.isInteger(version) && version > STATE_VERSION) {
    throw new CliError(
      `the sync state was written by a newer facilioo version (${path} has version ${version}; this one reads version ${STATE_VERSION})`,
      EXIT.BUG,
      { hint: 'update facilioo' },
    );
  }
  const parsed = SyncStateZ.safeParse(raw);
  return parsed.success ? parsed.data : damaged(path, opts);
}

function damaged(path: string, opts: LoadOptions): SyncState {
  if (!opts.setAside) {
    opts.warn?.(
      `warning: the sync state ${path} is damaged; this dry run ignores it, and a real run sets it aside and starts again from an empty state`,
    );
    return SyncStateZ.parse({});
  }
  const base = `${path}.damaged-${stamp(opts.now())}`;
  let aside = base;
  for (let n = 2; existsSync(aside); n += 1) aside = `${base}-${n}`; // never over an earlier one
  try {
    (opts.rename ?? renameSync)(path, aside);
  } catch (e) {
    throw localFileError(path, e, opts.platform, 'write');
  }
  opts.warn?.(
    `warning: the sync state ${path} is damaged; it was set aside as ${aside}, and this run starts from an empty state (files that are on disk are recognised again by their content)`,
  );
  return SyncStateZ.parse({});
}

/** Written atomically and readable by the owner only. A state that cannot be written is a local file error (exit 4). */
export function saveState(
  path: string,
  state: SyncState,
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    writeJsonAtomic(path, state);
  } catch (e) {
    throw localFileError(path, e, platform);
  }
}
