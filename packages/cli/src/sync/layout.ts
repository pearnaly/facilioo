import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PropertyRead } from '@pearnaly/facilioo';
import { z } from 'zod';
import { CliError, codeOf, EXIT } from '../errors.js';
import { extensionOf, stripExtension } from '../file-types.js';
import { nameKey, safeFileName, sanitizeSegment } from '../fs-names.js';
import { localFileError } from '../local-files.js';
import { day } from '../output.js';
import { documentDate, type CollectedDocument } from './collect.js';

export const DEFAULT_FILENAME = '{date} {title}{ext}';
/**
 * Top folder for documents with no property: those assigned to a party rather than to a property or a unit, and those of a
 * unit whose property is not listed.
 */
export const ACCOUNT_FOLDER = 'account';

const SUBFOLDER_RULE =
  'must stay inside its root: a relative path without "..", without a drive letter and without a leading slash';

/**
 * What a mapped subfolder may be. The names in it are made safe one by one when a path is built, so nothing here could
 * leave the root anyway; but a `..`, a drive or a network path is a mistake in the file, and it is better said than quietly
 * turned into another folder.
 */
function subfolderProblem(sub: string): string | undefined {
  if (/^[\\/]/.test(sub) || /^[A-Za-z]:/.test(sub)) return SUBFOLDER_RULE;
  if (sub.split(/[\\/]+/).some((part) => /^\.{2,}$/.test(part.trim()))) return SUBFOLDER_RULE;
  return undefined;
}

const subfolder = z.string().superRefine((sub, ctx) => {
  const problem = subfolderProblem(sub);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

/** A folder of a property: not empty, which would be the folder of the mapping file itself (and a typo that must not be filled). */
const propertyRoot = z
  .string()
  .refine((folder) => folder.trim() !== '', 'is empty: name the folder of the property');

export const MappingZ = z.object({
  properties: z.record(z.string(), propertyRoot).default({}),
  groups: z.record(z.string(), subfolder).default({}),
  defaultSubfolder: subfolder.optional(),
  filename: z.string().default(DEFAULT_FILENAME),
});
export type Mapping = z.infer<typeof MappingZ>;

/** Reads a mapping file. Property folders are resolved against the mapping file's own folder. */
export function loadMapping(path: string, platform: NodeJS.Platform = process.platform): Mapping {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw localFileError(path, e, platform, 'read');
  }
  let raw: unknown;
  try {
    // Windows editors save UTF-8 with a byte order mark, which JSON.parse does not accept.
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw new CliError(
      `the sync mapping ${path} is not valid JSON: ${(e as Error).message}`,
      EXIT.USAGE,
      { cause: e },
    );
  }
  const parsed = MappingZ.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CliError(
      `sync mapping ${path}: ${issue?.path.join('.') || '(root)'} ${issue?.message ?? 'is invalid'}`,
      EXIT.USAGE,
    );
  }
  const base = dirname(resolve(path));
  const properties = Object.fromEntries(
    Object.entries(parsed.data.properties).map(([id, folder]) => [id, resolve(base, folder)]),
  );
  return { ...parsed.data, properties };
}

// Where the sync found it first: it lives in file-types.ts now, next to the rest of what names an extension.
export { extensionOf };

const PLACEHOLDER = /\{(date|title|fileId|group|ext)\}/g;

/**
 * Fills {date}, {title}, {fileId}, {group} and {ext}, and makes the whole name one safe path segment (the extension is
 * kept, whatever the limits cut, unless it is not one of a document: then it gets an underscore, see `safeFileName`). The placeholders are filled in one pass with a function, so text that comes from the
 * portal is pasted in as it is: no `$&`-style pattern in a title is expanded, and no placeholder in it is filled in.
 * `{ext}` is `extension`, as `resolveExtension` gives it (the name's own real extension, else the file's type, else the name's own; see file-types.ts): a
 * dot and up to ten letters or digits, which `sanitizeSegment` recognises, or nothing. Without `extension` it is the name's
 * own, `extensionOf(originalFilename)`. There is no extension to append separately. When the title is the file's name, only
 * an extension that is `extension` is taken off it: a name that ends in `.09` keeps it. The name of a file, not of a
 * folder: only `safeFileName` marks an extension.
 */
export function renderFilename(
  template: string,
  d: CollectedDocument,
  originalFilename: string | null | undefined,
  extension: string = extensionOf(originalFilename),
): string {
  const ext = extension;
  const title =
    d.doc.title?.trim() ||
    (originalFilename ? stripExtension(originalFilename, ext).trim() : '') ||
    `document-${d.doc.id}`;
  const values: Record<string, string> = {
    date: day(documentDate(d, { needsReadableDay: true })) || 'undated', // the day it is dated (portal time), else the day it was created
    title,
    fileId: String(d.doc.fileId),
    group: d.groupPath.at(-1)?.name ?? '',
    ext,
  };
  return safeFileName(template.replace(PLACEHOLDER, (_whole, key: string) => values[key] ?? ''));
}

/** A mapped subfolder as safe path segments. */
function segments(sub: string): string[] {
  return sub
    .split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
    .map((s) => sanitizeSegment(s));
}

export interface Target {
  /** Folder searched for copies of the document that already exist. */
  root: string;
  /** Where the document is written. */
  path: string;
  /** The root is a folder of the mapping file: it is never created, and must exist. */
  mapped: boolean;
}

/** Where a document goes, short of its file name: the root, whether the mapping chose it, and the folders below it. */
export interface Placement {
  root: string;
  mapped: boolean;
  /** Path segments below the root, all safe. */
  folders: string[];
}

/** True when the default layout places the document, which needs an output folder. */
export function needsOut(d: CollectedDocument, mapping: Mapping | undefined): boolean {
  return !(d.property && mapping && Object.hasOwn(mapping.properties, String(d.property.id)));
}

/** The deepest entry (a link counts, also one that leads nowhere) on the way from `dir` up to `root`; none if not even `root` is there. */
function nearestEntry(root: string, dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    try {
      if (lstatSync(d, { throwIfNoEntry: false })) return d;
    } catch (e) {
      if (codeOf(e) !== 'ENOTDIR') throw e; // a file in the way of a folder: look one level up
    }
    if (d === root || dirname(d) === d) return undefined;
  }
}

/** Whether `path` lies strictly below `root`, by the names alone: a link on the way is not looked at (see {@link assertInside}). */
export function isBelow(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !(rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/** Where a file really goes, as found out by {@link assertInside}. */
export interface RealPlace {
  /**
   * The folders from the real root down to the folder of the file: those that exist, with every link resolved, then those
   * that are not made yet (as they were written). With `entry` (a file that is read) the list ends with the real name of the
   * file itself, as the file system has it, after its links are resolved: it is the last "folder" of the list.
   */
  folders: string[];
}

/**
 * The last check before a document is written to `path` below `root` (design 5.3 step 7), and in a dry run for the same
 * document: nothing may be written outside the root, also not through a link.
 *
 * - Lexically, the path must lie strictly below the root. Every segment is made safe by `sanitizeSegment`, so this cannot
 *   fail; it is a bug if it does.
 * - Of the folders on the way, the deepest that exists (a link counts) must lie, as the file system really has it (links
 *   resolved), inside the real root. A folder that is a link or junction to somewhere else, or to nothing, fails the
 *   document: "<path> leads out of <root> through a link; nothing was written". That is a problem of the folder (exit 4 for
 *   the document, not a bug); it is the person's to fix. A root that is itself a link is fine, and so is a link that
 *   stays inside the root. Folders that do not exist yet have no links in them. Listing never follows links either (the
 *   listing of the root), so a copy behind a link is not found.
 *
 * What it found out is given back: the folders where the file really goes (see {@link RealPlace}), for a caller that cares
 * about their names and not only about the root.
 *
 * `how.entry`: `path` is a file that is read and exists, not one that is about to be written, so a link at `path` itself is
 * what counts, and not only the folders on the way. The real name of the file is then the last of the folders given back.
 * `how.outcome` is what the message of a refusal says about what has not happened ("nothing was written").
 */
export function assertInside(
  root: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
  how: { entry?: boolean; outcome?: string } = {},
): RealPlace {
  if (!isBelow(root, path)) {
    throw new CliError(`refusing to write outside ${root}`, EXIT.USAGE, {
      hint: 'this is a bug of facilioo; please report it',
    });
  }
  const leadsOut = () =>
    new CliError(
      `${path} leads out of ${root} through a link; ${how.outcome ?? 'nothing was written'}`,
      EXIT.USAGE,
      {
        hint: how.entry
          ? 'the file, or a folder on the way to it, is a link (or junction) to somewhere else; copy the file itself into the folder'
          : 'a folder on the way is a link (or junction) to somewhere else; replace it with a real folder, or point the mapping at the real folder',
      },
    );
  const near = nearestEntry(root, how.entry ? path : dirname(path));
  const segments = (from: string, to: string): string[] =>
    relative(from, to)
      .split(sep)
      .filter((s) => s !== '');
  if (near === undefined) return { folders: segments(root, dirname(path)) };
  // A link that leads nowhere is an answer, whichever call gives it.
  const leadsNowhere = (e: unknown): boolean => {
    const code = codeOf(e);
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
  };
  const resolved = (realpath: (p: string) => string): [string, string] => [
    realpath(root),
    realpath(near),
  ];
  let paths: [string, string];
  try {
    paths = resolved(realpathSync.native);
  } catch (e) {
    if (leadsNowhere(e)) throw leadsOut();
    // The native call is known to fail with EISDIR (and other codes) on some volumes on Windows: RAM disks, some virtual
    // drives. The plain one walks the path itself and works there. Both paths are worked out with the same call again, so
    // that one is never compared with the other's way of writing a path. If it fails as well, the first failure is the one.
    try {
      paths = resolved(realpathSync);
    } catch (again) {
      if (leadsNowhere(again)) throw leadsOut();
      throw e;
    }
  }
  const key = nameKey(platform);
  const within = relative(key(paths[0]), key(paths[1]));
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw leadsOut();
  return {
    folders: [
      ...within.split(sep).filter((s) => s !== ''),
      ...(near === path ? [] : segments(near, dirname(path))),
    ],
  };
}

/**
 * The folder of each property in the default layout: its name made safe, or `property-<id>` without one. Properties whose
 * folders would be the same (after sanitising, and without regard to case on Windows and macOS, where they are one folder)
 * ALL get ` (<id>)` appended, so that no path depends on the order the properties come in, and so does a property whose
 * folder would be `account` (any case), which belongs to the documents with no property.
 */
export function propertyFolders(
  properties: readonly PropertyRead[],
  platform: NodeJS.Platform,
): Map<number, string> {
  const key = nameKey(platform);
  const plain = (p: PropertyRead) => sanitizeSegment(p.name?.trim() || `property-${p.id}`);
  const uses = new Map<string, number>();
  for (const p of properties) uses.set(key(plain(p)), (uses.get(key(plain(p))) ?? 0) + 1);
  return new Map(
    properties.map((p) => {
      const name = plain(p);
      const shared = (uses.get(key(name)) ?? 0) > 1 || name.toLowerCase() === ACCOUNT_FOLDER;
      return [p.id, shared ? `${name} (${p.id})` : name];
    }),
  );
}

/** The own value of a record, never what an object inherits: a group called "constructor" is not a function. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * The root and the folders of a document, from where the mapping sends it (or the default layout, under `out`, which must
 * be absolute). `folders` is `propertyFolders(properties)`; without it a property's folder is its plain name.
 */
export function placeOf(
  d: CollectedDocument,
  mapping: Mapping | undefined,
  out: string | undefined,
  propertyFolder?: ReadonlyMap<number, string>,
): Placement {
  const mappedRoot =
    d.property && mapping ? own(mapping.properties, String(d.property.id)) : undefined;
  if (mapping && mappedRoot !== undefined) {
    let sub: string[] | undefined;
    for (const step of [...d.groupPath].reverse()) {
      const mapped = own(mapping.groups, String(step.id)) ?? own(mapping.groups, step.name);
      if (mapped !== undefined) {
        sub = segments(mapped);
        break;
      }
    }
    sub ??=
      mapping.defaultSubfolder !== undefined
        ? segments(mapping.defaultSubfolder)
        : d.groupPath.map((s) => sanitizeSegment(s.name));
    return { root: mappedRoot, mapped: true, folders: sub };
  }
  if (!out)
    throw new CliError('no output folder', EXIT.USAGE, {
      hint: 'pass --out <dir>, or run: facilioo config set sync.out <dir>',
    });
  const top = d.property
    ? (propertyFolder?.get(d.property.id) ??
      sanitizeSegment(d.property.name?.trim() || `property-${d.property.id}`))
    : ACCOUNT_FOLDER;
  return {
    root: join(out, top),
    mapped: false,
    folders: d.groupPath.map((s) => sanitizeSegment(s.name)),
  };
}

/** `out` must be absolute. `extension` is the one of {@link renderFilename}. See {@link placeOf}. */
export function targetFor(
  d: CollectedDocument,
  originalFilename: string | null | undefined,
  mapping: Mapping | undefined,
  out: string | undefined,
  propertyFolder?: ReadonlyMap<number, string>,
  extension?: string,
): Target {
  const place = placeOf(d, mapping, out, propertyFolder);
  const filename = renderFilename(
    mapping?.filename ?? DEFAULT_FILENAME,
    d,
    originalFilename,
    extension,
  );
  return {
    root: place.root,
    mapped: place.mapped,
    path: join(place.root, ...place.folders, filename),
  };
}
