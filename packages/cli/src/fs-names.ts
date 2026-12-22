import { existsSync } from 'node:fs';
import { extname } from 'node:path';

/** Windows device names (also `CONIN$`, `CONOUT$` and the superscript digits some versions accept), with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
/** Characters that no Windows file name may contain; each becomes one underscore. */
const FORBIDDEN = /[<>:"/\\|?*]/g;
/**
 * Control characters and the characters that show nothing or reorder what is shown: C0 and C1 controls and DEL, the soft
 * hyphen, the Arabic letter mark, zero-width characters, left-to-right and right-to-left marks, bidi embeddings and
 * overrides, the word joiner and invisible operators, isolates, and the byte order mark. A run of them is one underscore,
 * so a name made only of them is one underscore.
 */
const INVISIBLE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g;
/** What counts as a file extension: a dot and 1 to 10 letters or digits at the end. */
export const EXTENSION = /\.[A-Za-z0-9]{1,10}$/;

/**
 * The extensions that a file from the portal keeps (design 5.3 step 8): documents, pictures, audio, video, archives and a
 * few exchange formats, in lower case. Any other extension gets an underscore at the end (see {@link safeFileName}), so
 * that nothing the portal delivers opens by itself. A download has no Mark of the Web everywhere that it cannot be written
 * (macOS and Linux, and a Windows file system that cannot keep it; see web-mark.ts), and there Windows would run a
 * `.hta`, a `.js`, a `.settingcontent-ms` or a `.theme`, and open a macro-enabled Office file, without SmartScreen or
 * Protected View. A list of what is dangerous would never be complete; this is the list of what is not. Left out on
 * purpose: `svg`, `html` and `htm` (scripts run from a local file), the macro formats (`docm`, `xlsm`, `pptm` …), and
 * every executable or script type.
 */
export const SAFE_EXTENSIONS: readonly string[] = (
  'pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv xml json md jpg jpeg png gif bmp tif tiff heic heif webp ' +
  'mp4 mov avi mkv mp3 wav m4a ogg zip 7z rar eml msg ics vcf dwg dxf'
).split(' ');
const SAFE = new Set(SAFE_EXTENSIONS);

/**
 * The extensions of the files that a download does NOT mark as coming from the internet (the Mark of the Web, see
 * web-mark.ts): a PDF and the raster pictures, in lower case. Every other file is marked: Office and OpenDocument files,
 * rtf, csv, archives, e-mails, text, anything unknown, and a name that ends in the `_` that {@link safeFileName} puts on an
 * extension it does not keep. The reason is Windows Explorer, which does not preview a marked file, and these types need
 * the warning least (a PDF or a picture does not run anything by itself). They are all on {@link SAFE_EXTENSIONS}.
 */
export const UNMARKED_EXTENSIONS: readonly string[] =
  'pdf jpg jpeg png gif bmp tif tiff heic heif webp'.split(' ');
const UNMARKED = new Set(UNMARKED_EXTENSIONS);

/** Whether a file written at `path` gets the Mark of the Web: by what follows the last dot of its name, as Windows takes it. */
export function needsWebMark(path: string): boolean {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const ext = LAST_EXTENSION.exec(name)?.[1];
  return ext === undefined || !UNMARKED.has(ext.toLowerCase());
}
/** What Windows takes for the extension of a name: what follows the last dot, if that holds no space. */
const LAST_EXTENSION = /\.([^.\s]+)$/;

/** The size of one code point in UTF-8. */
function utf8Size(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
}

/** The longest start of `text` of at most `maxPoints` code points and `maxBytes` UTF-8 bytes. It never ends inside a code point. */
function cut(text: string, maxPoints: number, maxBytes: number): string {
  let points = 0;
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = utf8Size(character.codePointAt(0) ?? 0);
    if (points + 1 > maxPoints || bytes + size > maxBytes) break;
    points += 1;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end);
}

/**
 * One path segment that is safe on Windows, macOS and Linux: no character a Windows name forbids, no invisible or
 * direction-changing character (a name cannot disguise `fdp.exe` as a PDF), no leading dot (no hidden file, no
 * overwriting a dotfile), no trailing dot or space, no reserved device name, and no lone surrogate (it becomes U+FFFD).
 *
 * The name is NFC-normalised (the same name is the same bytes, whoever typed it), and cut to at most `max` code points and
 * `maxBytes` UTF-8 bytes in all, and keeps its extension. UTF-8 bytes are never fewer than UTF-16 units, so the byte limit
 * also keeps the name within the 255 units of NTFS together with the 17 characters of the temporary name of writeFileAtomic
 * and " (9999)" of uniquePath. A reserved name gets a `_` in front: that character is part of the limits, so it is left room
 * for before the cut. The name's extension is not looked at (it makes folder names as well); for a file see {@link safeFileName}.
 */
export function sanitizeSegment(s: string, max = 120, maxBytes = 200): string {
  const cleaned = s
    .toWellFormed()
    .normalize('NFC')
    .replace(FORBIDDEN, '_')
    .replace(INVISIBLE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, (dots) => '_'.repeat(dots.length));
  const extension = EXTENSION.exec(cleaned)?.[0] ?? '';
  const base = cleaned.slice(0, cleaned.length - extension.length);
  // `room` is what the name leaves free: 1 code point and 1 byte for the prefix of a reserved name.
  const fit = (room: number): string => {
    let kept = base;
    const fitting = cut(base, max - extension.length - room, maxBytes - extension.length - room);
    if (fitting.length < base.length) kept = fitting.trimEnd();
    let out = (kept === '' && extension !== '' ? '_' : kept) + extension;
    // Windows silently drops trailing dots and spaces, which would make the name on disk another one than intended.
    out = out.replace(/[ .]+$/, (m) => '_'.repeat(m.trim() === '' ? 0 : m.length));
    return out || '_';
  };
  const plain = fit(0);
  // Whether the name is reserved depends on what is before its first dot, which the cut does not change (it only takes from the end).
  return RESERVED.test((plain.split('.')[0] ?? '').trimEnd()) ? `_${fit(1)}` : plain;
}

/** Whether a file of this (already sanitised) name needs the underscore of {@link safeFileName}. */
function needsMark(name: string): boolean {
  const ext = LAST_EXTENSION.exec(name)?.[1];
  // A name that already ends in an underscore is no extension of a program: that is what makes a second call do nothing.
  return ext !== undefined && !ext.endsWith('_') && !SAFE.has(ext.toLowerCase());
}

/**
 * The name of a FILE from the portal: `sanitizeSegment(name)`, and an underscore at the end unless the extension (what
 * follows the last dot, as Windows takes it) is one of {@link SAFE_EXTENSIONS}: `x.hta` becomes `x.hta_`, `desktop.ini`
 * becomes `desktop.ini_`, `x.pdf` stays. A name without an extension is left alone. The underscore is part of the limits
 * (120 code points, 200 bytes): room is made for it before the cut. Never use it for a folder: `Protokolle 2026.12` is a
 * folder name, and as a file name it cannot be told from an extension.
 */
export function safeFileName(name: string, max = 120, maxBytes = 200): string {
  const plain = sanitizeSegment(name, max, maxBytes);
  if (!needsMark(plain)) return plain;
  // One code point and one byte less, for the underscore. The cut can take the extension off a long one that
  // sanitizeSegment does not recognise (one with a hyphen); what is left is then no such name, and needs no mark.
  const room = sanitizeSegment(name, max - 1, maxBytes - 1);
  return needsMark(room) ? `${room}_` : room;
}

/**
 * `safeFileName`, and an underscore at the end of a name without an extension as well: `pre-commit` becomes `pre-commit_`.
 * For a writer that must not make a file that a program looks up by its bare name (a git hook, `config`, `authorized_keys`,
 * `Makefile`). The underscore is part of the limits, like the one of {@link safeFileName}.
 */
export function strictFileName(name: string, max = 120, maxBytes = 200): string {
  const plain = safeFileName(name, max, maxBytes);
  if (LAST_EXTENSION.test(plain)) return plain;
  const room = safeFileName(name, max - 1, maxBytes - 1);
  return LAST_EXTENSION.test(room) ? room : `${room}_`;
}

/**
 * What two paths are compared by: names that differ in case only are one name on Windows and macOS (usually), and a name
 * is the same name whether it was composed or decomposed (NFC). For the names a run has given out, not for the file system.
 */
export function nameKey(platform: NodeJS.Platform): (path: string) => string {
  const caseless = platform === 'win32' || platform === 'darwin';
  return (path) => (caseless ? path.normalize('NFC').toLowerCase() : path.normalize('NFC'));
}

/** `path` if free, otherwise `name (2).ext`, `name (3).ext`, … */
export function uniquePath(path: string, taken: (p: string) => boolean = existsSync): string {
  if (!taken(path)) return path;
  const ext = extname(path);
  const base = path.slice(0, path.length - ext.length);
  for (let n = 2; n < 10000; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  throw new Error(`no free file name for ${path}`);
}
