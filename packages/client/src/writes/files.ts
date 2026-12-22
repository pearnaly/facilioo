import type { Ctx } from '../context.js';
import { FaciliooError } from '../errors.js';
import { checkStorageUrl, isRedirectFailure } from '../http.js';
import type { FileTypeRead } from '../types.js';
import { check, FileUploadZ, invalid, WithIdZ } from '../validate.js';
import { mayHaveApplied, summaryText, type PlannedRequest } from './plan.js';

export interface FileInput {
  /** A path is fine: only its last part, the base name, is used and sent. */
  filename: string;
  bytes: Uint8Array;
  /** Guessed from the extension when omitted. */
  contentType?: string;
}

export interface Attachment {
  /** The base name, at most 255 characters. */
  filename: string;
  /** What the upload is sent as: the MIME type of the matched file type, else the one that was given or guessed. */
  contentType: string;
  size: number;
  sha256: string;
  fileTypeId: number;
  /** A copy made when the plan was prepared; execute() checks it against `size` and `sha256` before sending. */
  bytes: Uint8Array<ArrayBuffer>;
}

/** The web app's limit for a file name (the spec's `maxLength` of `originalFilename`). */
export const FILENAME_MAX = 255;

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  txt: 'text/plain',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  odt: 'application/vnd.oasis.opendocument.text',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};

function extension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

/** The last part of a path written with `/` or `\`. */
export function basename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

export function guessContentType(filename: string): string {
  return CONTENT_TYPES[extension(filename)] ?? 'application/octet-stream';
}

/** SHA-256 of exactly the bytes of this view (never of the memory behind it). */
export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Which facilioo file type a file gets: by MIME type, then by extension (as the web app does). */
export function pickFileType(
  types: FileTypeRead[],
  contentType: string,
  filename: string,
): FileTypeRead | undefined {
  const ct = contentType.toLowerCase();
  const ext = extension(filename);
  return (
    types.find((t) => t.mimeType?.toLowerCase() === ct) ??
    types.find((t) => t.fileExtension?.replace(/^\./, '').toLowerCase() === ext)
  );
}

/** A file name for a message: the base name only, on one line (it comes from a disk, or a caller). */
const named = (name: string): string => summaryText(name);

/** A file name for a message where it can be long: cut after 40 characters. */
function shown(name: string): string {
  const chars = Array.from(named(name));
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : chars.join('');
}

/**
 * Whether a portal's MIME type has the shape of one: a type and a subtype of token characters (RFC 6838 names), nothing else. It is
 * shown to a person and sent as a header, and the portal supplies it: text with a line feed or a space in it is no MIME type.
 */
const MIME_SHAPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;

export async function prepareAttachments(c: Ctx, inputs: FileInput[]): Promise<Attachment[]> {
  if (inputs.length === 0) return [];
  // What can be checked without asking the portal comes first.
  const files = inputs.map((input) => {
    const filename = basename(input.filename);
    if (filename.trim() === '') throw invalid('an attachment has no file name');
    if (Array.from(filename).length > FILENAME_MAX) {
      throw invalid(`${shown(filename)}: the file name is longer than ${FILENAME_MAX} characters`);
    }
    if (input.bytes.byteLength === 0) throw invalid(`${named(filename)}: the file is empty`);
    // A real copy of exactly this view. A Node Buffer's slice() shares memory, and its .buffer is a whole pool.
    return { input, filename, bytes: new Uint8Array(input.bytes) };
  });
  const types = await c.client.documents.fileTypes();
  const out: Attachment[] = [];
  for (const { input, filename, bytes } of files) {
    const guessed = input.contentType ?? guessContentType(filename);
    const type = pickFileType(types, guessed, filename);
    if (!type)
      throw invalid(
        `${named(filename)}: files of type ${summaryText(guessed)} cannot be uploaded to this portal`,
      );
    // The portal's own name for the type, when it is one; else the one guessed from the extension (or given by the caller).
    const portalType = type.mimeType?.trim();
    out.push({
      filename,
      contentType: portalType !== undefined && MIME_SHAPE.test(portalType) ? portalType : guessed,
      size: bytes.byteLength,
      sha256: await sha256Hex(bytes),
      fileTypeId: type.id,
      bytes,
    });
  }
  return out;
}

/**
 * The name of the first attachment whose bytes are no longer the ones that were measured and hashed when the
 * plan was prepared, if there is one. What is sent must be what was shown.
 */
export async function changedAttachment(attachments: Attachment[]): Promise<string | undefined> {
  for (const a of attachments) {
    try {
      if (a.bytes.byteLength === a.size && (await sha256Hex(a.bytes)) === a.sha256) continue;
    } catch {
      // not something that can be hashed: it has changed
    }
    return named(basename(a.filename));
  }
  return undefined;
}

/** The id of a file the portal just created. It goes into request paths, so it must be positive. */
const CreatedFileZ = WithIdZ.refine((file) => file.id >= 1, {
  path: ['id'],
  error: 'must be a positive whole number',
});

/** Filled in by uploadAttachments() as it goes, so a caller still knows what exists after a failure. */
export interface UploadProgress {
  /** Ids of file records the portal reported creating. */
  recordIds: number[];
  /** Records that may exist although their id is not known: the request may have gone through, or the answer was unusable. */
  possibleRecords: number;
}

/** The warning for file records that exist on the portal without belonging to an inquiry. */
export function unattachedRecords(progress: UploadProgress): string[] {
  const known = progress.recordIds.length;
  const possible = progress.possibleRecords;
  if (known === 0) {
    return possible > 0
      ? [`possibly ${possible} file record(s) were created on the portal without being attached`]
      : [];
  }
  const ids = progress.recordIds.join(', ');
  const text = `${known} file record(s) were created on the portal without being attached (file id${known === 1 ? '' : 's'} ${ids})`;
  return [possible > 0 ? `${text}, and possibly ${possible} more` : text];
}

/** The requests uploadAttachments() makes, for the plan. */
export function attachmentRequests(attachments: Attachment[]): PlannedRequest[] {
  return attachments.flatMap((a, i) => [
    {
      method: 'POST' as const,
      path: '/api/files',
      body: { originalFilename: a.filename, typeId: a.fileTypeId },
    },
    { method: 'PUT' as const, path: `/api/files/{file ${i + 1}}/upload`, body: {} },
    {
      method: 'PUT' as const,
      path: `{presigned upload URL for file ${i + 1}}`,
      note: `${a.size} bytes of ${summaryText(a.filename)}`,
    },
  ]);
}

/**
 * Creates each file and uploads its bytes; returns the new file ids. A file's content can be
 * uploaded only once, so a failure here means starting again from POST /api/files. `progress` says
 * which file records exist at that point.
 */
export async function uploadAttachments(
  c: Ctx,
  attachments: Attachment[],
  progress: UploadProgress = { recordIds: [], possibleRecords: 0 },
): Promise<number[]> {
  const ids: number[] = [];
  for (const a of attachments) {
    let created: unknown;
    try {
      created = await c.t.call('POST', '/api/files', () =>
        c.api.POST('/api/files', { body: { originalFilename: a.filename, typeId: a.fileTypeId } }),
      );
    } catch (e) {
      // Refused (a 4xx) or never sent: no record. Anything else may have made one.
      if (mayHaveApplied(e)) progress.possibleRecords += 1;
      throw e;
    }
    let file: { id: number };
    try {
      file = check(CreatedFileZ, created, 'created file');
    } catch (e) {
      progress.possibleRecords += 1; // the portal accepted the request, but nothing says which record it made
      throw e;
    }
    progress.recordIds.push(file.id);
    const { uploadUrl } = check(
      FileUploadZ,
      await c.t.call('PUT', '/api/files/{id}/upload', () =>
        c.api.PUT('/api/files/{id}/upload', { params: { path: { id: file.id } }, body: {} }),
      ),
      'file upload response',
    );
    // Presigned storage link: https only (plain http for this machine, when the client talks to this machine
    // too), and never our Authorization header.
    const url = checkStorageUrl(uploadUrl, { allowLocalHttp: c.allowLocalStorageHttp });
    let res: Response;
    try {
      // The bytes go to this link only: a redirect (a 307 or 308 would send them again, to any URL, over plain
      // http too) is an error, not something to follow.
      res = await c.fetch(url.href, {
        method: 'PUT',
        redirect: 'error',
        headers: { 'Content-Type': a.contentType },
        body: a.bytes,
      });
    } catch (e) {
      throw new FaciliooError(
        'NETWORK',
        isRedirectFailure(e)
          ? `file storage answered with a redirect, which is not followed, while uploading ${named(a.filename)}`
          : `no response from file storage while uploading ${named(a.filename)}`,
        { cause: e },
      );
    }
    if (!res.ok) {
      throw new FaciliooError(
        'HTTP_ERROR',
        `file storage answered HTTP ${res.status} while uploading ${named(a.filename)}`,
        {
          status: res.status,
        },
      );
    }
    ids.push(file.id);
  }
  return ids;
}
