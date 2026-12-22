import { isFaciliooError, type FaciliooClient } from '@pearnaly/facilioo';
import { CliError, EXIT, messageOf } from './errors.js';
import { EXTENSION, SAFE_EXTENSIONS } from './fs-names.js';

/**
 * Where the extension of a local file comes from. The portal's `FileRead.originalFilename` can have no extension (the newest
 * files of a live portal had none) or end in something that only looks like one (a name that ends in `.09`), so the file's
 * type says what the file is when the name does not: `FileRead.typeId`, then `GET /api/file-types`, then `fileExtension`.
 * In this order:
 *
 *  1. A name whose own extension is a real one, one of {@link SAFE_EXTENSIONS} (in any case), keeps it, in lower case. The
 *     types are not asked for. A type never overrules a real extension: `Foto.jpeg` typed `jpg` stays `Foto.jpeg`.
 *  2. Otherwise (no extension, or one such as `.09` or `.hta`) the extension of the file's type, when it is known and usable.
 *  3. Otherwise the name's own extension, as before the types were used.
 *
 * The allowlist of `safeFileName` runs after this, so `x.hta` typed `pdf` is `x.hta.pdf`, and a type such as `emlx` still
 * ends in `_`.
 */

/** The extension of a file name as the CLI keeps it: lower case, as `sanitizeSegment` recognises one; empty without. */
export function extensionOf(filename: string | null | undefined): string {
  const m = EXTENSION.exec(filename ?? '');
  return m ? m[0].toLowerCase() : '';
}

/** The extension of each file type of the portal by its id: lower case, without a dot (as `fileExtension` is). */
export type FileTypeExtensions = ReadonlyMap<number, string>;

/** What an extension of a type has to look like to be one of a file name: what {@link EXTENSION} recognises, without the dot. */
const TYPE_EXTENSION = /^[A-Za-z0-9]{1,10}$/;

/**
 * The extensions of a list of file types. One leading dot is taken off (`.pdf` is `pdf`). A type with no usable extension
 * (none, or not one a file name could end in) is left out.
 */
export function fileTypeExtensions(
  types: readonly { id: number; fileExtension?: string | null }[],
): Map<number, string> {
  const extensions = new Map<number, string>();
  for (const type of types) {
    const extension =
      typeof type.fileExtension === 'string' ? type.fileExtension.trim().replace(/^\./, '') : '';
    if (TYPE_EXTENSION.test(extension)) extensions.set(type.id, extension.toLowerCase());
  }
  return extensions;
}

const REAL_EXTENSIONS: ReadonlySet<string> = new Set(SAFE_EXTENSIONS);

/** Whether the name ends in a real extension (rule 1): one of {@link SAFE_EXTENSIONS}, in any case. Then the file's type is not needed. */
export function hasRealExtension(filename: string | null | undefined): boolean {
  return REAL_EXTENSIONS.has(extensionOf(filename).slice(1));
}

/**
 * The extension a local file gets, with its dot (`.pdf`), or `''` for none, by the three rules at the top of this file: the
 * real extension of the name; else the extension of the type `typeId` names, in lower case; else the extension of the name,
 * as {@link extensionOf} finds it (also for a type that is not in the list, a type with no extension, or no list at all).
 */
export function resolveExtension(
  originalFilename: string | null | undefined,
  typeId: number | null | undefined,
  types: FileTypeExtensions | undefined,
): string {
  if (hasRealExtension(originalFilename)) return extensionOf(originalFilename);
  const fromType = typeId === null || typeId === undefined ? undefined : types?.get(typeId);
  return fromType !== undefined ? `.${fromType}` : extensionOf(originalFilename);
}

/** Whether `filename` ends with `extension` (a dot and lower-case letters or digits), in any case. False for no extension. */
function endsWithExtension(filename: string, extension: string): boolean {
  return extension !== '' && filename.slice(-extension.length).toLowerCase() === extension;
}

/** `filename` without `extension` at its end, in any case; the whole name when it does not end with it. */
export function stripExtension(filename: string, extension: string): string {
  return endsWithExtension(filename, extension)
    ? filename.slice(0, filename.length - extension.length)
    : filename;
}

/** `filename` with `extension` at its end: as it is when it ends with it already (in its own case), or when there is none. */
export function nameWithExtension(filename: string, extension: string): string {
  return extension === '' || endsWithExtension(filename, extension)
    ? filename
    : `${filename}${extension}`;
}

/**
 * The failures of the request for the file types that leave every name as it was before the types were used: the portal
 * does not offer them to this account (403) or at all (404, 410), it answers with a server error that is not one of a
 * gateway (500, 501: a bug of the portal that stays, as the 500s seen live did), or its answer is not a list of types
 * (SCHEMA_MISMATCH). That is a portal that will not tell, now and next time. The run goes on, with one warning.
 */
function namesStay(e: unknown): boolean {
  if (!isFaciliooError(e)) return false;
  if (e.code === 'HTTP_ERROR') return e.status === 410 || e.status === 500 || e.status === 501;
  return e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND' || e.code === 'SCHEMA_MISMATCH';
}

/** A server error from a gateway or a proxy in front of the portal (502, 503, 504, and any other above 501): it passes. */
const isGatewayError = (e: unknown): boolean =>
  isFaciliooError(e, 'HTTP_ERROR') && typeof e.status === 'number' && e.status >= 502;

/**
 * What stops the command instead of leaving the names: a login that is gone (AUTH_REQUIRED, AUTH_FAILED), a portal that
 * asks to wait (RATE_LIMITED), a request that got no answer (NETWORK), and a gateway error (502 and above 501). Each of them
 * is a moment, not a portal that will not tell, and a name made without its extension would be recorded as synced and never
 * renamed, whereas a command that stopped is simply run again.
 */
function stopsTheRun(e: unknown): boolean {
  return (
    isFaciliooError(e, 'AUTH_REQUIRED') ||
    isFaciliooError(e, 'AUTH_FAILED') ||
    isFaciliooError(e, 'RATE_LIMITED') ||
    isFaciliooError(e, 'NETWORK') ||
    isGatewayError(e)
  );
}

/**
 * What a failure that stops the command is thrown as. A gateway error becomes the error of a portal that cannot be reached
 * (exit 2, with a hint), which the sync also takes for one that ends the run; the others are thrown as they are.
 */
function stopFor(e: unknown): unknown {
  if (!isGatewayError(e)) return e;
  return new CliError(`could not read the portal's file types: ${messageOf(e)}`, EXIT.UNREACHABLE, {
    cause: e,
    hint: 'the portal seems to have a problem; try again later',
  });
}

/**
 * After this many failures in a row that are neither a fallback nor a stop (a 400, 405, 408, 409 or 422, or a bug) the last
 * of them is kept for the rest of the object's life: a request that fails three times like that will not do better for the
 * next document, and one request per document would hit the portal as often as there are documents.
 */
const KEPT_AFTER_FAILURES = 3;

/**
 * The file types of the portal, asked for at the first file that needs one and then kept for the lifetime of the object
 * (one sync run, one `documents get`, one `download_document` call). A file needs none when it has no type, when the name
 * gave none to ask for (a name that the person gave), or when its own extension is a real one (rule 1 at the top of this
 * file), so the portal is not asked for them.
 *
 * If the portal will not tell (see {@link namesStay}), the names are as they were without it, `warn` is told once, and the
 * request is not repeated. A failure that stops the command (see {@link stopsTheRun}) is thrown to whoever asked and is not
 * remembered. Any other failure (a status that is only about that request, or a bug) is thrown to whoever asked, as it would
 * be for any request, and is not remembered either, so that one document that fails does not decide for the ones after it:
 * the next file asks again. But after {@link KEPT_AFTER_FAILURES} of them in a row the last one is kept, and from then on
 * every file that needs the types is given that failure without a request. A request that is answered (with the types, or
 * as a portal that will not tell) or a failure of the other kind ends the row.
 */
export class FileTypeLookup {
  private types: Promise<FileTypeExtensions | undefined> | undefined;
  private failuresInARow = 0;
  private kept: { error: unknown } | undefined;

  constructor(
    private readonly client: Pick<FaciliooClient, 'documents'>,
    /** Told, once, that the types could not be read: a line for the person, without a prefix and without a line break at its end. */
    private readonly warn: (message: string) => void,
  ) {}

  private get(): Promise<FileTypeExtensions | undefined> {
    if (this.kept) return Promise.reject(this.kept.error);
    if (this.types) return this.types;
    const asked: Promise<FileTypeExtensions | undefined> = this.client.documents.fileTypes().then(
      (types) => {
        this.failuresInARow = 0;
        return fileTypeExtensions(types);
      },
      (e: unknown) => {
        if (namesStay(e)) {
          this.failuresInARow = 0;
          this.warn(
            `could not read the portal's file types (${messageOf(e)}); file names take their extension from the original name only`,
          );
          return undefined;
        }
        if (this.types === asked) this.types = undefined; // not kept: the next file asks again
        if (stopsTheRun(e)) {
          this.failuresInARow = 0;
          throw stopFor(e);
        }
        this.failuresInARow += 1;
        if (this.failuresInARow >= KEPT_AFTER_FAILURES) this.kept = { error: e };
        throw e;
      },
    );
    this.types = asked;
    return asked;
  }

  /** {@link resolveExtension} for a file, with the types of the portal asked for if the file needs them (it has a type, and no real extension of its own) and they are not known yet. */
  async extensionFor(
    originalFilename: string | null | undefined,
    typeId: number | null | undefined,
  ): Promise<string> {
    const needsTypes =
      typeId !== null && typeId !== undefined && !hasRealExtension(originalFilename);
    const types = needsTypes ? await this.get() : undefined;
    return resolveExtension(originalFilename, typeId, types);
  }
}
