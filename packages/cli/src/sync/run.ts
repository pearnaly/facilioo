import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { isFaciliooError, type DownloadedFile, type FaciliooClient } from '@pearnaly/facilioo';
import {
  DEFAULT_RETRY_DELAYS_MS,
  DOCUMENT_WRITE,
  isAtomicTemp,
  writeFileAtomic,
} from '../atomic.js';
import { webMarkFailedFiles, type UnmarkedEntry } from '../web-mark.js';
import { CliError, EXIT, exitCodeFor, hintFor, messageOf, type FailureCode } from '../errors.js';
import { FileTypeLookup } from '../file-types.js';
import { nameKey, needsWebMark, uniquePath } from '../fs-names.js';
import { localFileError, statEntry, type FileOperation } from '../local-files.js';
import { collectDocuments, type CollectedDocument } from './collect.js';
import { RootIndex, sha256OfBytes, type LocalFile } from './hash-index.js';
import {
  assertInside,
  isBelow,
  needsOut,
  placeOf,
  propertyFolders,
  targetFor,
  type Mapping,
  type Placement,
} from './layout.js';
import { acquireLock, lockPathOf } from './lock.js';
import { loadState, saveState } from './state.js';
import { onShutdown, processSignals, type SignalHost } from '../signals.js';

export type SyncAction = 'new' | 'collision' | 'present' | 'known';

export interface SyncItem {
  fileId: number;
  documentId: number;
  title: string;
  /**
   * new: written (or, in a dry run, would be). collision: the same, under a name with (2), (3)…
   * present: the same content was already under the root. known: recorded by an earlier run.
   */
  action: SyncAction;
  path: string;
}

export interface SyncFailure {
  fileId: number;
  documentId: number;
  title: string;
  message: string;
  hint?: string;
  /** Where the document was meant to go, when that was known when it failed. */
  path?: string;
}

export interface SyncReport {
  dryRun: boolean;
  items: SyncItem[];
  errors: SyncFailure[];
  /** Temporary files of interrupted writes seen under the folders that were looked at. They are left where they are. */
  leftovers: { count: number; paths: string[] };
  /** Folders under the roots that could not be listed: a copy in one of them is not recognised as present. */
  unreadable: string[];
  /**
   * What the run could not do, and went on without: the portal's file types, which name the extension of a file (see
   * file-types.ts), could not be read and the names are those of the original names, or, once, how many files could not be
   * marked as coming from the internet (Windows, see web-mark.ts) and were written without the mark. The field is there only
   * when there is one. It is not a failure: the exit code does not change.
   */
  warnings?: string[];
  /**
   * Every file that was written without the mark of the web (Windows, see web-mark.ts), in the order that they were written,
   * with why. The warning names ten of them at most; this lists all. The field is there only when there is one.
   */
  unmarked?: UnmarkedEntry[];
  /** Why the run ended before it had gone through every document (login, network, rate limit, repeated server errors). The report is what it did until then. */
  stopped?: SyncProblem;
  /** The sync state could not be saved at the end: what the run did is found again by its content next time (exit 4). */
  stateError?: SyncProblem;
}

/** What went wrong, for the report: the exit code it stands for, and what the person is told. */
export interface SyncProblem {
  code: FailureCode;
  message: string;
  hint?: string;
}

const problemOf = (e: unknown): SyncProblem => {
  const hint = hintFor(e);
  return { code: exitCodeFor(e), message: messageOf(e), ...(hint !== undefined ? { hint } : {}) };
};

/** This many documents in a row that the portal answers with a server error (5xx) stop the run: it has a problem, and more requests will not help. */
const SERVER_ERRORS_IN_A_ROW = 3;
const isServerError = (e: unknown): boolean =>
  isFaciliooError(e) && typeof e.status === 'number' && e.status >= 500;

export interface SyncOptions {
  out?: string;
  /** What a missing `out` is told to do about it, for a caller that has no `--out`. */
  outHint?: string;
  mapping?: Mapping;
  dryRun: boolean;
  statePath: string;
  /** The profile the sync runs for: named in the message when another sync of it is running. */
  profile: string;
  cwd: string;
  platform: NodeJS.Platform;
  /** How a file is marked as coming from the internet on Windows (see web-mark.ts). Default: the NTFS stream. For tests. */
  markWeb?: (path: string) => void;
  now: () => Date;
  /** Told what the report cannot say: a damaged state was found (and set aside, in a real run). */
  warn?: (message: string) => void;
  /** Where Ctrl+C, `kill` and a closed window are heard while the run goes on. Default: the process. */
  signals?: SignalHost;
  /**
   * The caller gives up (an MCP client cancelled its call). Looked at between documents: the one that is under way is
   * finished, then the run ends like any stopped run (the state is saved, the lock is released) with `stopped` saying
   * "cancelled". Exit code 4: the one of a request that the caller withdrew, not a problem of the portal.
   */
  signal?: AbortSignal;
  /** Told after each document of the list, known ones and failed ones too: how many are done, of how many. */
  onProgress?: (done: number, total: number) => void;
}

/** The state is also saved during a run, after this many written documents or this long, whichever comes first. */
const SAVE_EVERY_DOCUMENTS = 25;
const SAVE_EVERY_MS = 30_000;

/** A problem with a local file or folder of one document (already a CliError with its hint): that document is skipped. */
class LocalFailure extends Error {
  constructor(readonly error: CliError) {
    super(error.message, { cause: error });
    this.name = 'LocalFailure';
  }
}

const asLocal = (e: unknown): unknown => (e instanceof CliError ? new LocalFailure(e) : e);

/** Failures that end the run; any other failure skips one document. */
function isFatal(e: unknown): boolean {
  return (
    e instanceof CliError || // a login that cannot be renewed, a keychain that fails (a problem of a local folder is a LocalFailure)
    isFaciliooError(e, 'AUTH_REQUIRED') ||
    isFaciliooError(e, 'AUTH_FAILED') ||
    isFaciliooError(e, 'NETWORK') ||
    isFaciliooError(e, 'RATE_LIMITED')
  );
}

/**
 * The path of a copy of the content in the first of `roots` that has one. A root that fails when it is looked in (a file that
 * could be the copy cannot be read) does not hide a copy in another; if none has one, the first failure is thrown, so that no
 * second copy is made on a guess.
 */
async function findCopy(
  roots: readonly RootIndex[],
  size: number,
  sha256: string,
): Promise<string | undefined> {
  let failure: { error: unknown } | undefined;
  for (const root of roots) {
    try {
      const found = await root.find(size, sha256);
      if (found !== undefined) return found;
    } catch (e) {
      failure ??= { error: e };
    }
  }
  if (failure) throw failure.error;
  return undefined;
}

/**
 * A root that failed for a document with no property is not the document's own: the message says why this document was
 * looked for there, so that a folder of a property that is not mounted is understood as the reason that nothing was written.
 */
function withNoPropertyReason(e: unknown): unknown {
  if (!(e instanceof CliError)) return e;
  return new CliError(
    `${e.message}; a document with no property is looked for in the output folder and in every property folder of the mapping before it is written`,
    e.exitCode,
    { cause: e, ...(e.hint !== undefined ? { hint: e.hint } : {}) },
  );
}

/**
 * Downloads every document the account can see (design 5.3). Nothing is ever sent to the portal. A dry run decides what
 * would happen and touches nothing: no file, no folder, no state.
 *
 * A real run downloads each document that is not recorded yet and then decides: the same content under the target root is
 * "present", a free name is written, a taken one gets " (2)". A dry run asks for the file's metadata first and downloads
 * only when a file of the root could be a copy.
 */
export async function runSync(client: FaciliooClient, opts: SyncOptions): Promise<SyncReport> {
  const release = takeLock(opts);
  let saveNow: (() => void) | undefined;
  // Ctrl+C, `kill` or a closed window while the run goes on: keep what it did (the state is consistent between two awaits)
  // and give the lock back, then the process ends with the exit code of the signal. Else a killed run would leave its lock
  // for the next one to wait out.
  const stopListening = onShutdown(opts.signals ?? processSignals(), () => {
    try {
      saveNow?.();
    } finally {
      release();
    }
  });
  try {
    return await sync(client, opts, (save) => {
      saveNow = save;
    });
  } finally {
    stopListening();
    release(); // never throws
  }
}

/**
 * One sync per profile at a time (design 5.3 step 5), a dry run as well: both list and hash the same folders. A real run
 * makes the folder of the state if it is not there (as saving does); a dry run writes no folder, and with no folder there is
 * nothing it could collide with.
 */
function takeLock(opts: SyncOptions): () => void {
  const folder = dirname(opts.statePath);
  if (!opts.dryRun) {
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw localFileError(folder, e, opts.platform, 'write');
    }
  } else if (!existsSync(folder)) return () => {};
  return acquireLock(lockPathOf(opts.statePath), {
    profile: opts.profile,
    platform: opts.platform,
    now: opts.now,
  });
}

async function sync(
  client: FaciliooClient,
  opts: SyncOptions,
  saverIs: (save: () => void) => void,
): Promise<SyncReport> {
  const { platform } = opts;
  // The state first: a state that is broken or from a newer version fails the run before the portal is asked for anything.
  const state = loadState(opts.statePath, {
    platform,
    now: opts.now,
    setAside: !opts.dryRun,
    ...(opts.warn ? { warn: opts.warn } : {}),
  });
  // What a signal saves: nothing in a dry run, which writes no state.
  saverIs(() => {
    if (!opts.dryRun) saveState(opts.statePath, state, platform);
  });
  const { documents, properties } = await collectDocuments(client);
  const folders = propertyFolders(properties, platform);
  const out = opts.out ? resolve(opts.cwd, opts.out) : undefined;
  if (!out && documents.some((d) => needsOut(d, opts.mapping))) {
    // Only a run with a mapping has "documents outside" it; without one, no document has a place and the hint says how to give one.
    const message = opts.mapping
      ? 'no output folder for documents outside the sync mapping (those of a property that is not in it, or with no property at all)'
      : 'no output folder to sync into';
    throw new CliError(message, EXIT.USAGE, {
      hint: opts.outHint ?? 'pass --out <dir>, or run: facilioo config set sync.out <dir>',
    });
  }
  // Names that differ in case only are one name on Windows and macOS (usually), and NFC makes a name one name.
  const key = nameKey(platform);
  const indexes = new Map<string, RootIndex>();
  const indexFor = ({ root, mapped }: Placement): RootIndex => {
    // A root that a mapping names must be there; one of the default layout is made when the first document is written.
    const id = `${mapped ? 'mapped' : 'default'}|${key(root)}`;
    let index = indexes.get(id);
    if (!index) {
      index = new RootIndex(root, state.hashes, platform, { mustExist: mapped });
      indexes.set(id, index);
    }
    return index;
  };
  /**
   * The roots that are looked at for a copy of a document before it is written (design 5.3 step 3). A document with a property
   * is looked for under its own root only: each property folder must be complete, so a copy in another one does not count.
   * A document with no property is written under `<out>/account/`, but it may have been filed by hand into the folder of a
   * property, or moved there after it was synced: it is looked for under the whole output folder and under every mapped
   * property folder. Folders that are the same (as `key` sees names) are one. A mapped folder inside the output folder is
   * NOT left to the walk of the output folder: that does not follow a junction or a link (the mapped folder may be one), and
   * it would make a mapped folder that is missing or cannot be read look empty or a warning. So it has its own index, and its
   * files are listed twice (by it and by the walk of the output folder), which costs a second listing. A file is hashed once
   * when both listings name its path alike (the hash cache is keyed by path), and once for each spelling when they do not.
   * The first root is the output folder: it is where a file just written for such a document is registered first (see
   * `remember`). A root that cannot be listed (a mapped one that is not there, or that cannot be read) fails the document:
   * a copy that might be in it must not be written a second time on a guess.
   */
  let noPropertyRoots: RootIndex[] | undefined;
  const rootsFor = (d: CollectedDocument, place: Placement): RootIndex[] => {
    if (d.property || !out) return [indexFor(place)];
    if (!noPropertyRoots) {
      const outKey = key(out);
      const seen = new Set([outKey]);
      const roots: Placement[] = [{ root: out, mapped: false, folders: [] }];
      for (const root of Object.values(opts.mapping?.properties ?? {})) {
        const id = key(root);
        if (seen.has(id)) continue;
        seen.add(id);
        roots.push({ root, mapped: true, folders: [] });
      }
      noPropertyRoots = roots.map(indexFor);
    }
    return noPropertyRoots;
  };
  /**
   * Registers a file this run wrote with the index it was written for, always (the folder of the file can be spelled in
   * another way than the index's own, which `key` makes one: another case, or composed against decomposed letters, as
   * macOS sees them), and with every other index that is listed already and holds it: a mapped folder, or the output folder
   * itself. Whether another one holds it is told by `key` on both sides, as everything else about names is. An index that is
   * listed later sees the file in its listing. So no document finds a stale listing, whichever order the documents come in
   * (the collection puts those with a property first, but nothing here depends on that).
   */
  const remember = (written: RootIndex, file: LocalFile, sha256: string): void => {
    written.add(file, sha256);
    const where = key(file.path);
    for (const other of indexes.values()) {
      if (other !== written && other.listed && isBelow(key(other.root), where)) {
        other.add(file, sha256);
      }
    }
  };
  const claimed = new Set<string>(); // names given out in this run (a dry run creates no files)
  const report: SyncReport = {
    dryRun: opts.dryRun,
    items: [],
    errors: [],
    leftovers: { count: 0, paths: [] },
    unreadable: [],
  };
  // The portal's file types are asked for at the first document that needs them (it has a type, and its name has no real
  // extension), and only then: a run in which every document is known, or every name has a real extension, asks for none. A
  // portal that will not tell leaves the names as they were, with one warning.
  const fileTypes = new FileTypeLookup(client, (message) => {
    (report.warnings ??= []).push(message);
  });

  /** Runs a step on a local file or folder: what it cannot do becomes a problem of this document, with a hint. */
  const local = <T>(path: string, operation: FileOperation, step: () => T): T => {
    try {
      return step();
    } catch (e) {
      throw asLocal(localFileError(path, e, platform, operation));
    }
  };
  const taken = (path: string): boolean =>
    isAtomicTemp(basename(path)) || // never a name that a later run would take for the leftover of an interrupted write
    claimed.has(key(path)) ||
    local(path, 'write', () => statEntry(path, platform)) !== undefined;
  // Saved during the run as well, so that a run that is interrupted (a closed window, a power cut) keeps what it did.
  let dirty = false;
  let writtenSinceSave = 0;
  let lastSave = opts.now().getTime();
  const record = (fileId: number, documentId: number, path: string, sha256: string) => {
    if (opts.dryRun) return;
    state.files[String(fileId)] = { documentId, path, sha256, syncedAt: opts.now().toISOString() };
    dirty = true;
  };
  const saveSometimes = (): void => {
    if (opts.dryRun || !dirty) return;
    const now = opts.now().getTime();
    if (writtenSinceSave < SAVE_EVERY_DOCUMENTS && now - lastSave < SAVE_EVERY_MS) return;
    lastSave = now;
    writtenSinceSave = 0;
    try {
      saveState(opts.statePath, state, platform);
      dirty = false;
    } catch {
      // The save at the end is the one that reports a failure. Trying again after the next 25 documents or 30 seconds.
    }
  };

  /** `ctx.path` is told where the document is meant to go as soon as that is known, for the failure that may follow. */
  const syncDocument = async (
    d: CollectedDocument,
    ctx: { path?: string; requested?: boolean },
  ): Promise<SyncItem> => {
    const fileId = d.doc.fileId;
    const documentId = d.doc.id;
    const title = d.doc.title?.trim() || `file ${fileId}`;
    const item = (action: SyncAction, path: string): SyncItem => ({
      fileId,
      documentId,
      title,
      action,
      path,
    });

    const known = state.files[String(fileId)];
    if (known && local(known.path, 'read', () => statEntry(known.path, platform, 'read'))?.isFile())
      return item('known', known.path);

    // The root and its listing come first: a root that is not there (a mapped one: an unmounted drive, a typo) or that cannot
    // be listed fails this document before anything is asked of the portal.
    const looked = rootsFor(d, placeOf(d, opts.mapping, out, folders));
    const index = looked[0]!; // where the document is written, or the output folder as a whole for one with no property
    for (const root of looked) {
      try {
        root.scan();
      } catch (e) {
        throw asLocal(!d.property && opts.mapping ? withNoPropertyReason(e) : e);
      }
    }

    let file: DownloadedFile | undefined;
    let filename: string;
    let typeId: number | null;
    let reported: number | undefined;
    ctx.requested = true; // the portal is asked about this document from here on
    if (opts.dryRun) {
      const meta = await client.documents.file(fileId);
      filename = meta.originalFilename?.trim() || `file-${fileId}`;
      typeId = typeof meta.typeId === 'number' ? meta.typeId : null;
      reported = typeof meta.filesize === 'number' ? meta.filesize : undefined;
    } else {
      // The download comes first because the file's type, which the extension may need, is in its answer (typeId). So a document
      // is downloaded even when the lookup of the types has given up already, for the run (it stops with that error after this
      // document) or for the later documents (its failure is kept, see FileTypeLookup): that one download is lost, which is
      // accepted against asking for the type separately for every document.
      file = await client.documents.download(fileId);
      filename = file.filename;
      typeId = file.typeId;
    }
    // The same for a dry run and a real run: the name's own real extension, else the file's type's, else the name's own.
    const extension = await fileTypes.extensionFor(filename, typeId);
    const target = targetFor(d, filename, opts.mapping, out, folders, extension);
    ctx.path = target.path;
    if (!file && looked.some((root) => root.mayHold(reported)))
      file = await client.documents.download(fileId);

    let sha256: string | undefined;
    if (file) {
      sha256 = sha256OfBytes(file.bytes);
      const existing = await findCopy(looked, file.bytes.byteLength, sha256).catch((e: unknown) => {
        throw asLocal(e);
      });
      if (existing) {
        record(fileId, documentId, existing, sha256);
        return item('present', existing);
      }
      // A file may have appeared since the root was listed (another program, a cloud client, a second profile) with the
      // content of this document under the very name it is about to get: that is it, not a reason for a " (2)" (design 5.3 step 9).
      const late = await index
        .sameContent(target.path, file.bytes.byteLength, sha256)
        .catch((e: unknown) => {
          throw asLocal(e);
        });
      if (late) {
        record(fileId, documentId, target.path, sha256);
        return item('present', target.path);
      }
    }
    local(target.path, 'write', () => assertInside(target.root, target.path, platform));
    // No await between the look at the names and the write: nothing else of this process can take the name in between.
    const path = uniquePath(target.path, taken);
    ctx.path = path;
    claimed.add(key(path));
    if (!opts.dryRun) {
      if (!file || !sha256) throw new Error('internal error: no bytes to write');
      const bytes = file.bytes;
      // The file comes from the internet: on Windows it is marked so (but for a PDF and the raster pictures), before it gets its
      // name. A file system that cannot keep the mark still gets the file, and the report says how many.
      const result = local(path, 'write', () =>
        writeFileAtomic(
          path,
          bytes,
          {
            ...DOCUMENT_WRITE,
            ...(needsWebMark(path) ? { mark: true, markRetryDelaysMs: markDelays } : {}),
          },
          { platform, ...(opts.markWeb ? { markWeb: opts.markWeb } : {}) },
        ),
      );
      if (result?.markFailed) unmarked.push({ path, fileId, reason: result.markFailed });
      if (result?.markFailed === 'locked') markDelays = DEFAULT_RETRY_DELAYS_MS;
      try {
        // So that a later document with the same content finds this file, and the next run need not read it again.
        const written = statEntry(path, platform);
        if (written)
          remember(index, { path, size: written.size, mtimeMs: written.mtimeMs }, sha256);
      } catch {
        // The file is written; only the shortcut is lost.
      }
      record(fileId, documentId, path, sha256);
    }
    return item(path === target.path ? 'new' : 'collision', path);
  };

  // Files that were written without the mark of the web, by why they have none: held or refused through the whole wait, or on a
  // file system that keeps no stream.
  const unmarked: UnmarkedEntry[] = [];
  // How long the mark of a file is waited for when something holds it. The first file that stays locked through the whole of the
  // long schedule ends it: a place that holds every mark would otherwise cost every file those seconds. A lock that goes away
  // within it does not (the files that are marked are the ones that can carry macros, and a sync does not write them again).
  let markDelays: readonly number[] = DOCUMENT_WRITE.retryDelaysMs;
  let serverErrors = 0; // documents in a row whose request the portal answered with a 5xx
  let done = 0;
  try {
    for (const d of documents) {
      // Between documents, so that no file is left half done.
      if (opts.signal?.aborted) throw new CliError('cancelled', EXIT.USAGE);
      const ctx: { path?: string; requested?: boolean } = {};
      try {
        const outcome = await syncDocument(d, ctx);
        report.items.push(outcome);
        if (outcome.action === 'new' || outcome.action === 'collision') writtenSinceSave += 1;
        if (ctx.requested) serverErrors = 0; // the portal answered well
      } catch (e) {
        if (isFatal(e)) throw e;
        const failure: SyncFailure = {
          fileId: d.doc.fileId,
          documentId: d.doc.id,
          title: d.doc.title?.trim() || `file ${d.doc.fileId}`,
          message:
            e instanceof LocalFailure
              ? e.error.message
              : e instanceof Error
                ? e.message
                : String(e),
        };
        if (e instanceof LocalFailure && e.error.hint !== undefined) failure.hint = e.error.hint;
        if (ctx.path !== undefined) failure.path = ctx.path;
        report.errors.push(failure);
        // Only a document that the portal was asked about can break the row (a folder that is not there says nothing about the portal).
        if (isServerError(e)) serverErrors += 1;
        else if (ctx.requested) serverErrors = 0;
        if (serverErrors >= SERVER_ERRORS_IN_A_ROW) {
          throw new CliError(
            `the portal answered with a server error ${SERVER_ERRORS_IN_A_ROW} times in a row (the last: ${failure.message})`,
            EXIT.UNREACHABLE,
            {
              cause: e,
              hint: 'the portal seems to have a problem; try again later',
            },
          );
        }
      }
      saveSometimes();
      done += 1;
      opts.onProgress?.(done, documents.length);
    }
  } catch (e) {
    report.stopped = problemOf(e);
  }

  for (const why of ['unsupported', 'locked'] as const) {
    const files = unmarked.filter((u) => u.reason === why);
    if (files.length > 0) (report.warnings ??= []).push(webMarkFailedFiles(files, why));
  }
  if (unmarked.length > 0) report.unmarked = unmarked;

  // What was done is recorded whether the run finished or stopped. A state that cannot be saved is reported next to why the
  // run stopped, if it did, and does not take its place: the exit code is the first failure's.
  if (!opts.dryRun) {
    try {
      saveState(opts.statePath, state, platform);
    } catch (e) {
      report.stateError = problemOf(e);
    }
  }

  const paths = [...new Set([...indexes.values()].flatMap((index) => [...index.leftovers]))].sort();
  report.leftovers = { count: paths.length, paths };
  report.unreadable = [
    ...new Set([...indexes.values()].flatMap((index) => [...index.unreadable])),
  ].sort();
  return report;
}
