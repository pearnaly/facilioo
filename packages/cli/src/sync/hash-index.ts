import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { isAtomicTemp } from '../atomic.js';
import { CliError, codeOf, EXIT } from '../errors.js';
import { localFileError, statEntry } from '../local-files.js';

export interface HashCacheEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
}

export type HashCache = Record<string, HashCacheEntry>;

export interface LocalFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface Listing {
  files: LocalFile[];
  /** Temporary files of a write that was interrupted (see `isAtomicTemp`). They are not files of the person's: they are not in `files`. */
  leftovers: string[];
  /** Folders below the root that could not be listed (not for what they are called, see {@link SYSTEM_FOLDERS}): a copy in one of them is not seen. */
  unreadable: string[];
}

/** Folders that belong to the file system, not to the person: never listed, and not worth a warning when they cannot be (lower case). */
const SYSTEM_FOLDERS = new Set([
  'system volume information',
  '$recycle.bin',
  'lost+found',
  '.spotlight-v100',
  '.trashes',
  '.fseventsd',
]);

const CREATE_OR_CONNECT = 'create the folder, or check that the drive is connected';

export interface ListOptions {
  /** The root must exist (a root that a mapping names: an unmounted drive or a typo must not be filled): it is an error that it does not. */
  mustExist?: boolean;
}

/**
 * Every file under root, recursively, in order (folders and files by name), with size and modification time. No file is read.
 *
 * - A root that is not there is empty (the folder of the default layout is made when the first document is written), unless
 *   `mustExist`: then it is an error that says what to do, and nothing is made.
 * - A root that cannot be read is a local file error (exit 4): what is in it cannot be known, and a copy that is in it must
 *   not be written a second time.
 * - A folder below the root that cannot be read is named in `unreadable`, and the rest is listed: one folder of a share
 *   that denies access must not stop a run. System folders are skipped by name, at any depth.
 * - Links and junctions are not followed. An entry that readdir flags as a link is looked at once more, directly (lstat), and
 *   only what really is a link is left out. That is a guard, not a known need: on Node 25.4 on Windows, readdir does NOT list
 *   OneDrive's online-only placeholders as links (they come as files and folders). Which reparse points readdir reports as
 *   links has differed between Node and libuv versions, and a placeholder that was taken for a link would be missed as a
 *   copy and written a second time, so the second look costs one lstat per link and is kept.
 */
export function listFiles(
  root: string,
  platform: NodeJS.Platform,
  opts: ListOptions = {},
): Listing {
  const listing: Listing = { files: [], leftovers: [], unreadable: [] };
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      const code = codeOf(e);
      const absent = code === 'ENOENT' || code === 'ENOTDIR';
      if (dir === root) {
        if (!absent) throw localFileError(dir, e, platform, 'read');
        if (opts.mustExist) {
          throw new CliError(
            code === 'ENOENT' ? `the folder ${dir} does not exist` : `${dir} is not a folder`,
            EXIT.USAGE,
            { cause: e, hint: CREATE_OR_CONNECT },
          );
        }
        return; // nothing there (yet) to compare with
      }
      if (!absent) listing.unreadable.push(dir); // one that vanished while listing has nothing to say
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, e.name);
      let isDirectory = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const own = lstatSync(p); // not following: a symbolic link or a junction is still one here
          isDirectory = own.isDirectory();
          isFile = own.isFile();
        } catch {
          continue; // gone
        }
      }
      if (isDirectory) {
        if (!SYSTEM_FOLDERS.has(e.name.toLowerCase())) walk(p);
      } else if (isFile) {
        if (isAtomicTemp(e.name)) {
          listing.leftovers.push(p);
          continue;
        }
        try {
          const s = statSync(p);
          listing.files.push({ path: p, size: s.size, mtimeMs: s.mtimeMs });
        } catch {
          // vanished while listing
        }
      }
    }
  };
  walk(root);
  return listing;
}

export function sha256OfBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Whether a file of `local` bytes could be the one the portal reports `reported` for. The API documents `filesize` as
 * KILOBYTES (a double, which the portal may round, and which it fills in later, so it can be missing), but a portal that
 * sent bytes would only differ in the unit. So a local size is a candidate if it equals the reported number as bytes, or
 * as kilobytes of 1024 or of 1000 bytes to within one kilobyte (a rounded value is out by less than one). That can say
 * yes to a file that is not a copy, which costs a download to find out; it never says no to one that is.
 */
export function mayHaveSize(local: number, reported: number): boolean {
  return (
    local === reported ||
    Math.abs(local / 1024 - reported) < 1 ||
    Math.abs(local / 1000 - reported) < 1
  );
}

/**
 * The files under one root, indexed by size. A file is read (hashed) only when a document of the same size is looked up.
 * The root is listed once, on first use; if that fails, it fails the same way for every later look (a run has decided what
 * is under a root, and a drive that comes back half way through is for the next run).
 *
 * The hash cache is keyed by (path, size, modification time): a file whose three are as they were is not read again. FAT
 * keeps modification times to two seconds, and a copy can keep the time of its original, so a file that is replaced by
 * another of the same size within that time (or by a copy that keeps its time) is believed to be what it was. That is
 * accepted: it takes a deliberate replacement that keeps the size and the time, and it costs a wrong "present", not a lost file.
 */
export class RootIndex {
  private bySize: Map<number, LocalFile[]> | undefined;
  private failure: { error: unknown } | undefined;
  private found: string[] = [];
  private notListed: string[] = [];

  constructor(
    readonly root: string,
    private readonly cache: HashCache,
    private readonly platform: NodeJS.Platform,
    private readonly options: ListOptions = {},
  ) {}

  /** Lists the root now if that has not happened yet; throws what `listFiles` throws, and the same again after that. */
  scan(): void {
    this.sizes();
  }

  /** Whether the root has been listed (and could be): a file written since is only in the listing if it was registered with `add`. */
  get listed(): boolean {
    return this.bySize !== undefined;
  }

  /** The temporary files of interrupted writes seen under the root (after it was listed). */
  get leftovers(): readonly string[] {
    return this.found;
  }

  /** The folders under the root that could not be listed (after it was listed). */
  get unreadable(): readonly string[] {
    return this.notListed;
  }

  private sizes(): Map<number, LocalFile[]> {
    if (this.failure) throw this.failure.error;
    if (!this.bySize) {
      let listing: Listing;
      try {
        listing = listFiles(this.root, this.platform, this.options);
      } catch (e) {
        this.failure = { error: e };
        throw e;
      }
      const bySize = new Map<number, LocalFile[]>();
      for (const f of listing.files) {
        const same = bySize.get(f.size);
        if (same) same.push(f);
        else bySize.set(f.size, [f]);
      }
      this.found = listing.leftovers;
      this.notListed = listing.unreadable;
      this.bySize = bySize;
    }
    return this.bySize;
  }

  /** The hash of a file: the cached one if its path, size and time are as they were, else read (and cached). Throws what reading throws. */
  private async hashOf(f: LocalFile): Promise<string> {
    const cached = this.cache[f.path];
    if (cached && cached.size === f.size && cached.mtimeMs === f.mtimeMs) return cached.sha256;
    const hash = await sha256OfFile(f.path);
    this.cache[f.path] = { size: f.size, mtimeMs: f.mtimeMs, sha256: hash };
    return hash;
  }

  /** Whether a file under the root could have the size the portal reports (see `mayHaveSize`); with no size reported, whether there is any file. */
  mayHold(reported: number | undefined): boolean {
    for (const [size, same] of this.sizes()) {
      if (same.length > 0 && (reported === undefined || mayHaveSize(size, reported))) return true;
    }
    return false;
  }

  /**
   * The path of a file with exactly this content, if there is one. A file that cannot be read is skipped; if the content
   * is found in no other, that file could have been it, so the failure is thrown (a local file error, exit 4) and no second
   * copy is made on a guess.
   */
  async find(size: number, sha256: string): Promise<string | undefined> {
    let unreadable: { path: string; error: unknown } | undefined;
    for (const f of this.sizes().get(size) ?? []) {
      let hash: string;
      try {
        hash = await this.hashOf(f);
      } catch (e) {
        unreadable ??= { path: f.path, error: e };
        continue;
      }
      if (hash === sha256) return f.path;
    }
    if (unreadable) throw localFileError(unreadable.path, unreadable.error, this.platform, 'read');
    return undefined;
  }

  /**
   * Whether the file at `path` is there now with exactly this content: a file that appeared after the root was listed (another
   * program, a cloud client, a second profile) and that holds the name a document is about to get. Looks at the file system
   * as it is now, not at the listing. A file that cannot be read when it could be the content is a local file error (exit 4):
   * no second copy is made on a guess.
   */
  async sameContent(path: string, size: number, sha256: string): Promise<boolean> {
    const now = statEntry(path, this.platform, 'read');
    if (!now?.isFile() || now.size !== size) return false;
    try {
      return (await this.hashOf({ path, size: now.size, mtimeMs: now.mtimeMs })) === sha256;
    } catch (e) {
      throw localFileError(path, e, this.platform, 'read');
    }
  }

  /** Registers a file this run wrote, so a later document with the same content finds it. */
  add(file: LocalFile, sha256: string): void {
    const sizes = this.sizes();
    const same = sizes.get(file.size);
    if (same) same.push(file);
    else sizes.set(file.size, [file]);
    this.cache[file.path] = { size: file.size, mtimeMs: file.mtimeMs, sha256 };
  }
}
