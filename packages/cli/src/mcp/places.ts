import { join, relative, resolve, sep } from 'node:path';
import type { Config } from '../config.js';
import type { CliDeps } from '../deps.js';
import { CliError, EXIT } from '../errors.js';
import { cacheDir } from '../paths.js';
import type { PlaceGuard } from '../save-download.js';
import { assertInside, isBelow, loadMapping } from '../sync/layout.js';

/**
 * Whether a folder name has the shape of an 8.3 short name: a base of at most 8 characters that ends in a tilde and digits
 * (`SOME-R~1`, `GIT~1`), and perhaps an extension of at most 3 characters (`PROGRA~1.EXE`). A long name that only has a
 * tilde and a year in it (`Rechnungen 2025~2026`, `Jahr~2025 Belege`) does not.
 */
export function looksLikeShortName(segment: string): boolean {
  const match = /^([^.~]{0,6}~\d+)(?:\.[^.]{1,3})?$/.exec(segment);
  return match !== null && match[1]!.length <= 8;
}

/**
 * Whether Windows reads a part of a path as another name than it is written: it drops the dots and spaces at the end of a
 * name (`GIT~1.` and `.git ` are `GIT~1` and `.git`), and a colon starts the name of a stream (`x.pdf:stream`).
 */
export const readAsAnotherName = (segment: string): boolean =>
  /[. ]$/.test(segment) || segment.includes(':');

/** What the assistant is told to ask the user for when it needs a place to write that is not allowed. */
export const CONFIGURE_SYNC_OUT = 'facilioo config set sync.out <folder>';

/** What the assistant is told when a file to attach is not where it may be read: the user moves it, and the assistant does not look for a way around. */
const COPY_INTO_SYNC_FOLDER = `ask the user to copy the file into the sync folder (a folder below it whose name does not start with a dot), or to set one with: ${CONFIGURE_SYNC_OUT}`;

/** The folder of `download_document` for downloads that name no path. */
export const downloadsFolder = (deps: Pick<CliDeps, 'env' | 'platform' | 'homedir'>): string =>
  join(cacheDir(deps.env, deps.platform, deps.homedir), 'downloads');

/**
 * The places an MCP tool may write files to: the cache folder of downloads, the folder the user set with
 * `facilioo config set sync.out`, and the property folders of the sync mapping the user set. Nothing else: what a tool
 * writes can be steered by text from the portal, so the user, and not the assistant, decides where files go.
 */
export function allowedRoots(
  deps: Pick<CliDeps, 'env' | 'platform' | 'homedir' | 'cwd'>,
  cfg: Config,
): string[] {
  const roots = [downloadsFolder(deps)];
  if (cfg.sync.out) roots.push(resolve(deps.cwd(), cfg.sync.out));
  if (cfg.sync.mapping)
    roots.push(
      ...Object.values(
        loadMapping(resolve(deps.cwd(), cfg.sync.mapping), deps.platform).properties,
      ),
    );
  return [...new Set(roots)];
}

/** What a tool does with a file at a place: it writes it (a download) or reads it (an attachment). */
type Use = 'write' | 'read';

/** What a refusal says, and tells the assistant to do, for each use. */
const WORDS = {
  write: {
    outside: (roots: readonly string[]) =>
      new CliError(`path must be inside ${roots.join(' or ')}`, EXIT.USAGE, {
        hint: `ask the user to configure a folder with: ${CONFIGURE_SYNC_OUT}`,
      }),
    elsewhere: `choose another folder, or ask the user to configure one with: ${CONFIGURE_SYNC_OUT}`,
    outcome: 'nothing was written',
  },
  read: {
    outside: (roots: readonly string[]) =>
      new CliError(`attachments must be inside ${roots.join(' or ')}`, EXIT.USAGE, {
        hint: COPY_INTO_SYNC_FOLDER,
      }),
    elsewhere: COPY_INTO_SYNC_FOLDER,
    outcome: 'nothing was sent',
  },
} as const;

/**
 * Which places a tool may use for a file, for a caller that must not be trusted with it (the MCP tools: what they write or
 * send can be steered by text from the portal): {@link writeGuard} for a file that is to be written, {@link readGuard} for one
 * that is to be read. The checks are the same, and differ only in what is looked at on the real file system and in the words.
 *
 * A file may be used where it lies strictly below one of the roots by name and, on the real file system, inside the same
 * root: a link on the way that leads out refuses it (`assertInside`). A path below no root is refused with the list of the
 * roots, and with what to do about it.
 *
 * On Windows no part of the path below the root may end in a dot or a space or have a colon in it: Windows reads it as
 * another name (`GIT~1.` is `GIT~1`). That is checked first, so that the checks that follow see the names as they are. (The
 * name of a file that is written is made safe by `strictFileName` before it gets here; this is for the folders, and a second guard.)
 *
 * Inside a root there are places that programs treat as theirs, by the name of a folder: `.git/hooks`, `.ssh`, `.config`.
 * None of the folders on the way, as written and as they really are (a link or junction to a dot-folder is one), may start
 * with a dot. On Windows a folder of the path that has the shape of a short name (`SOME-R~1`) is refused too: the real path
 * of the fallback does not expand it, and it can be the way to a dot-folder under a name that has no dot.
 *
 * A file that is read has no such safe name made for it, and what it is called can say what it holds (`.env`, `.netrc`): it is
 * refused when its own name starts with a dot, as written and as it really is (a link to such a file is one), and on Windows
 * when its own name has the shape of a short name (`ENV~1`, which Windows can map to `.env`). And a link at the file itself
 * counts, not only one on the way to it: the real path of the file is taken (`assertInside` with `entry`), and none of its
 * real parts, the file's own real name included, may start with a dot.
 */
function guardFor(use: Use, roots: readonly string[], platform: NodeJS.Platform): PlaceGuard {
  const words = WORDS[use];
  return {
    inside(path) {
      if (!roots.some((root) => relative(root, path) === '' || isBelow(root, path)))
        throw words.outside(roots);
    },
    allow(path) {
      // A folder that is itself one of the places: it is not outside, and what is wrong is that it is no file.
      if (use === 'read' && roots.some((root) => relative(root, path) === '')) {
        throw new CliError(
          `${path} is an allowed folder itself, not a file inside it`,
          EXIT.USAGE,
          { hint: 'pass the full path of a file inside it' },
        );
      }
      let problem: CliError | undefined;
      for (const root of roots) {
        if (!isBelow(root, path)) continue;
        const parts = relative(root, path).split(sep);
        const odd = platform === 'win32' ? parts.find(readAsAnotherName) : undefined;
        if (odd !== undefined) {
          problem ??= new CliError(
            `${path} has a part that Windows reads as another name, because it ends in a dot or a space or has a colon (${JSON.stringify(odd)})`,
            EXIT.USAGE,
            { hint: `remove the trailing dot/space or colon; ${words.elsewhere}` },
          );
          continue;
        }
        const folders = parts.slice(0, -1);
        const hidden = folders.find((segment) => segment.startsWith('.'));
        const short = platform === 'win32' ? folders.find(looksLikeShortName) : undefined;
        // A file that is read has no safe name made for it: its own name counts, as written (`.env`, or `ENV~1`, which Windows
        // can map to it; the real name is looked at below, after the links are followed).
        const last = parts.at(-1)!;
        // In this order; the first that holds is what is said.
        const refusals: [boolean, string][] = [
          [hidden !== undefined, `${path} is in a folder whose name starts with a dot (${hidden})`],
          [
            short !== undefined,
            `${path} is in a folder whose name looks like a Windows short name (${short})`,
          ],
          [
            use === 'read' && last.startsWith('.'),
            `${path} is a file whose name starts with a dot (${last})`,
          ],
          [
            use === 'read' && platform === 'win32' && looksLikeShortName(last),
            `${path} is a file whose name looks like a Windows short name (${last}), which can stand for a name that starts with a dot`,
          ],
        ];
        const refusal = refusals.find(([holds]) => holds)?.[1];
        if (refusal !== undefined) {
          problem ??= new CliError(refusal, EXIT.USAGE, { hint: words.elsewhere });
          continue;
        }
        try {
          const real = assertInside(root, path, platform, {
            entry: use === 'read',
            outcome: words.outcome,
          }).folders.find((segment) => segment.startsWith('.'));
          if (real === undefined) return;
          const leadsTo =
            use === 'read'
              ? 'a name that starts with a dot'
              : 'a folder whose name starts with a dot';
          problem ??= new CliError(
            `${path} leads into ${leadsTo} (${real}) through a link`,
            EXIT.USAGE,
            { hint: words.elsewhere },
          );
        } catch (e) {
          if (!(e instanceof CliError)) throw e;
          problem ??= e;
        }
      }
      throw problem ?? words.outside(roots);
    },
  };
}

/** Where a download may be written (see {@link guardFor}). */
export const writeGuard = (roots: readonly string[], platform: NodeJS.Platform): PlaceGuard =>
  guardFor('write', roots, platform);

/**
 * Which files may be read to be sent to the portal as attachments: the same places as {@link writeGuard}. A file that is not
 * there is not refused for that: the reader says so.
 */
export const readGuard = (roots: readonly string[], platform: NodeJS.Platform): PlaceGuard =>
  guardFor('read', roots, platform);
