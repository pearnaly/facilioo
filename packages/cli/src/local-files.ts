import { lstatSync, statSync, type Stats } from 'node:fs';
import { CliError, codeOf, EXIT } from './errors.js';

const BUSY_OR_REFUSED = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** What was being done to the file: a file that is read (an attachment) and one that is written (a download, the sync) fail differently. */
export type FileOperation = 'read' | 'write';

/**
 * A local file or folder that cannot be read or written is a problem with the arguments or the machine, not a bug of this
 * program: exit 4 (design 5.1), naming the file, the operation and the code, with something to try. What carries no code is
 * not a file system error and comes back as it is. The message of the original error (it can name other paths) is not
 * repeated; it stays as the cause. Windows is where another program holds a file open (a virus scanner, OneDrive, a viewer):
 * there EPERM, EBUSY and EACCES all mean "close it elsewhere". Elsewhere EACCES and EPERM are permissions, and only EBUSY is busy.
 * `operation` is "write" unless the file is being read.
 */
export function localFileError(
  target: string,
  e: unknown,
  platform: NodeJS.Platform,
  operation: FileOperation = 'write',
): unknown {
  const code = codeOf(e);
  if (code === undefined) return e;
  const reading = operation === 'read';
  let hint: string;
  if (BUSY_OR_REFUSED.has(code) && platform === 'win32')
    hint = 'close the file in other programs and try again';
  else if (code === 'EBUSY') hint = 'the file is busy; try again in a moment';
  else if (code === 'EACCES' || code === 'EPERM')
    hint = reading
      ? 'check that you may read that file'
      : 'check that you may write to that folder and file';
  else if (reading && code === 'ENOENT') hint = 'the file does not exist';
  else if (reading) hint = 'check that the file exists and that you may read it, then try again';
  else if (code === 'ENOSPC') hint = 'free some space on the disk, then try again';
  else hint = 'check that the folder exists and that you may write to it, then try again';
  return new CliError(`cannot ${operation} ${target}: ${code}`, EXIT.USAGE, { cause: e, hint });
}

/**
 * What is at `path`, or undefined when nothing is (also when a file is in the way of a folder on the path: ENOTDIR). Any
 * other failure to look (no permission, a damaged disk) is a local file error, exit 4, and not a crash. `operation` is
 * what the look is for (see {@link localFileError}): "write" for a target that is about to be written, "read" for a file
 * that is about to be read. A link is followed (so a link that leads nowhere is nothing), unless `links` is "keep": then
 * the link itself is what is there.
 */
export function statEntry(
  path: string,
  platform: NodeJS.Platform,
  operation: FileOperation = 'write',
  links: 'follow' | 'keep' = 'follow',
): Stats | undefined {
  try {
    return links === 'keep'
      ? lstatSync(path, { throwIfNoEntry: false })
      : statSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if (codeOf(e) === 'ENOTDIR') return undefined;
    throw localFileError(path, e, platform, operation);
  }
}
