import { writeFileSync } from 'node:fs';

/**
 * The Mark of the Web: on Windows a file that came from the internet carries an NTFS alternate data stream named
 * `Zone.Identifier`, which says that it did. Explorer, Office (Protected View), SmartScreen and the browsers read it, so
 * that a file from the internet is opened with care: a macro-enabled Office file opens read-only, a program asks before it
 * runs. Zone 3 is the internet zone.
 *
 * The stream holds no `HostUrl` and no `ReferrerUrl`: those would store the (signed) links of the portal next to the file.
 * Only Windows has this; Node cannot set the quarantine attribute of macOS, and Linux has no such mark, so nothing is
 * written there.
 */
export const WEB_MARK_STREAM = 'Zone.Identifier';
export const WEB_MARK_TEXT = '[ZoneTransfer]\r\nZoneId=3\r\n';

/** The name of the stream of a file: Windows takes a colon after the name of a file for the name of a stream of it. */
export const webMarkPath = (path: string): string => `${path}:${WEB_MARK_STREAM}`;

/**
 * Writes the stream onto the file at `path` (which has to be there). Throws what the file system throws: a file system with
 * no streams (FAT, exFAT, some network drives) refuses. The real stream exists only on a Windows host: anywhere else this
 * does nothing, so that a test that says it is on Windows cannot make a file with a colon in its name on a Linux disk.
 */
export function writeWebMark(path: string): void {
  if (process.platform !== 'win32') return;
  writeFileSync(webMarkPath(path), WEB_MARK_TEXT);
}

/**
 * Why a file has no mark, for the person to read: something held the file for longer than the write waited (a virus scanner,
 * an indexer, a cloud client), or refused it (a lock, or no permission: EBUSY, EPERM, EACCES); or the file system cannot keep
 * a stream at all (FAT, exFAT, some network drives). Either way the file stays as it was written, without the mark: a later
 * sync does not write a known file again, so that the lock being gone by then does not give it one. Fetching the file again
 * (`documents get <file id>`) does, but only where the file system can keep the stream.
 */
export type MarkFailure = 'locked' | 'unsupported';

const WHY: Record<MarkFailure, string> = {
  locked: 'the file is locked, or access to it was denied',
  unsupported: 'the file system keeps no such mark',
};

/** What `documents get` and `download_document` say when the stream could not be written: the file is there all the same. */
export function webMarkFailed(why: MarkFailure): string {
  return `could not mark the file as coming from the internet (${WHY[why]}); it is written without the mark`;
}

/** A file of a sync that stayed without the mark: where it is, and which file of the portal it is. */
export interface UnmarkedFile {
  path: string;
  fileId: number;
}

/** What the report of a sync lists for each such file, all of them: the file, and why it has no mark. */
export interface UnmarkedEntry extends UnmarkedFile {
  reason: MarkFailure;
}

/** The most paths that a sync lists for one reason; it counts the others. */
export const MOST_LISTED_UNMARKED = 10;

/**
 * How to get the mark for a file that a lock kept without it. No path is typed and nothing is replaced: `documents get` with
 * no `--out` writes the file under its own name into the current folder and refuses to replace one. A command with the path of
 * the unmarked file and `--force` would be unsafe to paste: PowerShell and bash expand `$` and the backtick inside double
 * quotes (and a path made from the title of a document can hold them), and `--force` would then replace whatever file that names.
 */
const MARK_AGAIN =
  'A later sync does not touch a known file again; to get one again with its mark, run: facilioo documents get <file id> (it writes a copy into the current folder and never replaces a file), then move the copy to where the other one is';

/**
 * What a sync says, once for each reason, for the files that it could not mark for it: how many, the paths of the first
 * ten with their file ids (all of them are in the `unmarked` field of the JSON report), and for a lock how to get the mark
 * later (a sync does not write a known file again). All on one line.
 */
export function webMarkFailedFiles(files: readonly UnmarkedFile[], why: MarkFailure): string {
  const count = files.length;
  const listed = files
    .slice(0, MOST_LISTED_UNMARKED)
    .map((f) => `"${f.path}" (file ${f.fileId})`)
    .join(', ');
  const more =
    count > MOST_LISTED_UNMARKED
      ? `, and ${count - MOST_LISTED_UNMARKED} more (all of them are in "unmarked" in the JSON report)`
      : '';
  const again = why === 'locked' ? `. ${MARK_AGAIN}` : '';
  return `${count} ${count === 1 ? 'file' : 'files'} could not be marked as coming from the internet (${WHY[why]}); ${count === 1 ? 'it is' : 'they are'} written without the mark: ${listed}${more}${again}`;
}
