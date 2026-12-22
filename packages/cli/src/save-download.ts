import { basename, dirname, join, resolve } from 'node:path';
import type { DownloadedFile } from '@pearnaly/facilioo';
import { DOCUMENT_WRITE, writeFileAtomic, type AtomicResult } from './atomic.js';
import { webMarkFailed } from './web-mark.js';
import { CliError, EXIT } from './errors.js';
import { nameWithExtension, type FileTypeLookup } from './file-types.js';
import { needsWebMark, safeFileName, strictFileName, uniquePath } from './fs-names.js';
import { localFileError, statEntry } from './local-files.js';

/** What a person is told to do about a refusal, in the words of the caller: the flags of the command. */
export interface Wording {
  /** The target is a folder, so the file needs a name. */
  nameIt: string;
  /** The target file exists. */
  replaceIt: string;
}

export const CLI_WORDING: Wording = {
  nameIt: 'pass --out <path> to name the file',
  replaceIt: 'pass --force to overwrite it, or --out <path>',
};

/** The name that stands in for the file's own, which is known only after the download, when a guard is asked about a folder. */
export const PENDING_NAME = 'file';

/**
 * Which places a file may be used at, for a caller that must not be trusted with it (the MCP tools: what they write, and what
 * they send, can be steered by text from the portal). Both methods throw a CliError for a place that may not be used. It guards
 * two uses: a file that is written (`download_document`, through {@link SaveRequest.guard}) and a file that is read to be sent
 * (an attachment of a write preview); see `writeGuard` and `readGuard` in `mcp/places.ts`.
 */
export interface PlaceGuard {
  /**
   * First, before anything is looked at on disk: `path` (absolute) is at or below a place that is allowed, by its name alone.
   * A path that is not is refused without a look at the file system, which on Windows can reach out to a network share.
   */
  inside(path: string): void;
  /**
   * `path` is a file that may be used: below an allowed place by name and on the real file system, and not in a hidden folder.
   * A guard for writing must not look at the file's own name (it is made safe elsewhere); one for reading does.
   */
  allow(path: string): void;
}

export interface SaveRequest {
  /** What the caller named: the file to write, or an existing folder to put the file in under its own name. */
  out?: string;
  /** Replace a file that is there. Ignored with a guard: that never replaces anything. */
  force: boolean;
  /** Where the file goes, under its own name, when `out` is not given. It is made if it is not there (and nothing else is). */
  folder: string;
  /** What a refusal tells the caller to do (the CLI's flags by default). Not used with a guard: nothing is refused for a name that is taken or a folder. */
  wording?: Wording;
  /**
   * Confines the write, and then makes it one that never replaces anything. The guard is asked before anything is looked at
   * on disk (by name) and before the download (about the folder the file goes into, or the file named), and again about the
   * file as it will be written. A name the caller gave goes through `strictFileName` as well (the extension allowlist, and an
   * underscore for a name with no extension), and a name that is taken, by a file, a link (even one that leads nowhere) or
   * a folder, gets " (2)", " (3)" and so on. The CLI gives no guard.
   */
  guard?: PlaceGuard;
  /**
   * Where the extension of the file's own name comes from (see file-types.ts): when the name is made from the file's own, the
   * extension that its rules give (the name's own when it is a real one, else its type's) is put at the end of it unless it
   * ends with it already. The types are asked for only then, and only for a file that has a type and no real extension; a name the caller gave is never changed by them. Without it the file's own name is used
   * as it is.
   */
  fileTypes?: FileTypeLookup;
  /**
   * Told, as a line for the person without a prefix and without a line break at its end, what could not be done and was gone
   * on without: the file is written, but could not be marked as coming from the internet (see web-mark.ts).
   */
  warn?: (message: string) => void;
}

export interface SavedFile {
  path: string;
  bytes: number;
  contentType: string;
}

/**
 * Saves one downloaded file: `documents get` and the MCP tool `download_document` share it.
 *
 * Where the file goes: to the file that `out` names, or into the folder that `out` names (an existing one; a path that
 * ends in a separator must be one), or into `request.folder` when there is no `out`. The name in a folder is the file's
 * own, with the extension that file-types.ts gives it at the end if `request.fileTypes` is given (see {@link SaveRequest.fileTypes}), made
 * safe by `safeFileName` (the extension allowlist applies); a name the caller gave is theirs and is not changed,
 * unless there is a guard (see {@link SaveRequest.guard}), which also decides where the file may go and never replaces.
 * No folder is ever created for a name the caller gave: a typo in the path would leave a stray folder behind, and the
 * download would be for nothing. Only `request.folder` is made when it is missing.
 *
 * Whatever can be refused without the file is refused before `download` is called: a target that is a folder, that is
 * there already (without `force`), or that has no folder to go in. A file that is replaced keeps its permissions, but not
 * a setuid, setgid or sticky bit. Problems with a local file or folder are CliErrors (exit 4) with a hint.
 */
export async function saveDownload(
  host: { cwd: string; platform: NodeJS.Platform; markWeb?: (path: string) => void },
  request: SaveRequest,
  download: () => Promise<DownloadedFile>,
): Promise<SavedFile> {
  const { platform } = host;
  const { wording = CLI_WORDING, guard } = request;
  /** What is at the target now (undefined: nothing), or the refusal to write over it. */
  const refuse = (target: string) => {
    const existing = statEntry(target, platform);
    if (existing?.isDirectory())
      throw new CliError(`${target} is a folder`, EXIT.USAGE, { hint: wording.nameIt });
    if (existing && !request.force && existing.size > 0) {
      throw new CliError(`${target} already exists`, EXIT.USAGE, { hint: wording.replaceIt });
    }
    return existing;
  };
  // Where the file goes: into a folder under its own name, or to the file that `out` names. The name in a folder is known
  // only after the download, a named file before it.
  let folder = request.folder;
  let named: string | undefined;
  if (request.out !== undefined) {
    const out = resolve(host.cwd, request.out);
    guard?.inside(out);
    const closed = (platform === 'win32' ? /[\\/]$/ : /\/$/).test(request.out);
    if (statEntry(out, platform)?.isDirectory() === true) folder = out;
    else if (closed) {
      // A guard is asked first, so that a place it does not allow is refused as that, and not described.
      guard?.allow(join(out, PENDING_NAME));
      throw new CliError(`${out} is not an existing folder`, EXIT.USAGE, {
        hint: 'create it first, or leave off the closing separator to name the file',
      });
    } else named = out;
  }
  if (named !== undefined) {
    const parent = dirname(named);
    if (guard) {
      // Not even a name the caller gave is trusted: it has to be a name that is safe to write.
      named = join(parent, strictFileName(basename(named)));
      guard.allow(named);
    }
    const folderOfFile = statEntry(parent, platform);
    if (!folderOfFile?.isDirectory()) {
      throw new CliError(
        folderOfFile ? `${parent} is not a folder` : `the folder ${parent} does not exist`,
        EXIT.USAGE,
        {
          hint: 'create the folder first, or name a file in a folder that exists',
        },
      );
    }
    if (!guard) refuse(named);
  } else guard?.allow(join(folder, PENDING_NAME));
  const file = await download();
  // The file's own name is needed only when the caller named no file; then, and only then, its type is looked up.
  const ownName =
    named === undefined && request.fileTypes
      ? nameWithExtension(
          file.filename,
          await request.fileTypes.extensionFor(file.filename, file.typeId),
        )
      : file.filename;
  const wanted = named ?? join(folder, guard ? strictFileName(ownName) : safeFileName(ownName));
  // With a guard nothing is replaced: a name that is taken (by a file, a folder or a link, also one that leads nowhere: a
  // write would replace the link) gets " (2)", and so on.
  const target = guard
    ? uniquePath(wanted, (p) => statEntry(p, platform, 'write', 'keep') !== undefined)
    : wanted;
  guard?.allow(target);
  const replaced = guard ? undefined : refuse(target);
  // A file that is replaced keeps its permissions, but not a setuid, setgid or sticky bit.
  const mode = (replaced?.mode ?? DOCUMENT_WRITE.mode) & 0o777;
  // writeFileAtomic waits synchronously when a file is busy (up to a few seconds, Windows): nothing else of this process runs meanwhile.
  let written: AtomicResult | undefined;
  try {
    // The file comes from the internet: on Windows it is marked so, but for the types that Explorer has to preview.
    written = writeFileAtomic(
      target,
      file.bytes,
      { ...DOCUMENT_WRITE, mode, ...(needsWebMark(target) ? { mark: true } : {}) },
      { platform, ...(host.markWeb ? { markWeb: host.markWeb } : {}) },
    );
  } catch (e) {
    throw localFileError(target, e, platform);
  }
  if (written?.markFailed) request.warn?.(webMarkFailed(written.markFailed));
  return { path: target, bytes: file.bytes.byteLength, contentType: file.contentType };
}
