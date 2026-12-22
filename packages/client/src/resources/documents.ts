import type { Ctx } from '../context.js';
import { FaciliooError } from '../errors.js';
import { checkStorageUrl } from '../http.js';
import { listChecked } from '../list-checked.js';
import type {
  DocumentGroupRead,
  DocumentRead,
  DocumentSearchRequest,
  FileRead,
  FileTypeRead,
} from '../types.js';
import {
  check,
  checkId,
  DocumentGroupZ,
  DocumentZ,
  checkByteLimit,
  FileDownloadZ,
  FileTypeZ,
  FileZ,
} from '../validate.js';

/** The largest file `documents.download()` reads into memory unless a limit is set: 200 MiB. */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export interface DownloadOptions {
  /**
   * The largest file to read, in bytes, for this call: it replaces the client's `maxDownloadBytes`. A positive whole
   * number, or `Infinity` for no limit. A larger file is refused with `FILE_TOO_LARGE` and not retried.
   */
  maxBytes?: number;
}

export interface DownloadedFile {
  fileId: number;
  /**
   * The file name as the portal stores it (trimmed; `file-<id>` when it has none). It is NOT sanitized: it may
   * hold path separators, `..`, reserved Windows names or characters a file system refuses. Never use it as a
   * path as it is; make a safe name from it first.
   */
  filename: string;
  /** What storage says, or `application/octet-stream` when it says nothing. Not guessed from the name. */
  contentType: string;
  /**
   * The id of the file's type (`FileRead.typeId`; the types are listed by `documents.fileTypes()`, with their
   * `fileExtension`), or `null` when the portal's answer has none. Use it to find the extension of a file: the name
   * above can lack an extension, or end in something that only looks like one (a name that ends in `.09`).
   */
  typeId: number | null;
  /** An ArrayBuffer-backed view, so it can go straight to `new Blob([…])` and `crypto.subtle.digest`. */
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * Tells the network stack that a response will not be read, so it can free the connection. The cancel is
 * started here but not waited for: on a stream that is not the network's (a cloned or tee'd body, a test
 * double) it settles only when every branch is cancelled, and a download must not hang on that. Errors from
 * it are of no interest.
 */
function discard(res: Response): void {
  try {
    res.body?.cancel().catch(() => undefined);
  } catch {
    // nothing to do: the body was only being dropped
  }
}

/** A size for a message: "200 MiB", "4.9 KiB", "17 bytes". */
function sizeText(bytes: number): string {
  if (bytes >= 1024 ** 2) return `${Number((bytes / 1024 ** 2).toFixed(1))} MiB`;
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KiB`;
  return `${bytes} bytes`;
}

/**
 * The size that storage announces in `Content-Length`, when it is there and is a plain number. A value that is not
 * (a list, a sign, a fraction, nothing) says nothing: the bytes are counted as they arrive in any case.
 */
function announcedSize(res: Response): number | undefined {
  const text = res.headers.get('content-length')?.trim();
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
}

type Body =
  { bytes: Uint8Array<ArrayBuffer> } | { tooLarge: { announced: number } | { received: true } };

/** The buffer that a read starts with when storage does not announce a size, and the least that it grows by. */
const START_CAPACITY = 64 * 1024;
/** The most that is allocated at once on the strength of an announced size, which is only what storage says. */
const MOST_PREALLOCATED = 1024 ** 3;

/** A buffer of `capacity` bytes that holds the first `used` bytes of `old`. */
function grown(
  old: Uint8Array<ArrayBuffer>,
  used: number,
  capacity: number,
): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(capacity);
  next.set(old.subarray(0, used));
  return next;
}

/**
 * Reads the answer of storage into one array, at most `maxBytes` of it. A `Content-Length` above the limit refuses the
 * file before a byte is read; without one, or when it is wrong, the bytes are counted as they arrive and the read stops
 * at the first chunk that takes the total over the limit. In both cases the rest of the body is dropped, so the
 * connection is let go and the file never sits in memory.
 *
 * The chunks are copied into one buffer as they come, never kept in a list: a body of tiny chunks (a byte each) would
 * cost a hundred bytes or more for every one of them, and joining a list at the end needs the file twice. The buffer is
 * as large as the announced size when there is one (and it is within the limit), so a right figure means one allocation
 * and no copy at the end; otherwise it doubles, never beyond the limit.
 */
async function readBody(res: Response, maxBytes: number): Promise<Body> {
  const announced = announcedSize(res);
  if (announced !== undefined && announced > maxBytes) {
    discard(res);
    return { tooLarge: { announced } };
  }
  if (!res.body) return { bytes: new Uint8Array(0) };
  const reader = res.body.getReader();
  let buffer = new Uint8Array(
    announced !== undefined && announced <= MOST_PREALLOCATED
      ? announced
      : Math.min(START_CAPACITY, maxBytes),
  );
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) throw new TypeError('the body of the answer has no bytes');
    const needed = total + value.byteLength;
    if (needed > maxBytes) {
      reader.cancel().catch(() => undefined); // not waited for, as in discard()
      return { tooLarge: { received: true } };
    }
    if (needed > buffer.byteLength) {
      const doubled = Math.min(Math.max(buffer.byteLength * 2, START_CAPACITY), maxBytes);
      buffer = grown(buffer, total, Math.max(needed, doubled));
    }
    buffer.set(value, total);
    total = needed;
  }
  // A figure that was right leaves nothing to cut off; one that was too high, or a body of unknown size, costs one copy.
  return { bytes: total === buffer.byteLength ? buffer : buffer.slice(0, total) };
}

export class Documents {
  constructor(private readonly c: Ctx) {}

  groups(): Promise<DocumentGroupRead[]> {
    return listChecked(
      DocumentGroupZ,
      'document group',
      (q) =>
        this.c.t.call('GET', '/api/document-groups', () =>
          this.c.api.GET('/api/document-groups', { params: { query: q } }),
        ),
      { label: '/api/document-groups' },
    );
  }

  search(query: DocumentSearchRequest = {}): Promise<DocumentRead[]> {
    return listChecked(
      DocumentZ,
      'document',
      (q) =>
        this.c.t.call('POST', '/api/documents/search', () =>
          this.c.api.POST('/api/documents/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/documents/search' },
    );
  }

  async get(id: number): Promise<DocumentRead> {
    checkId(id, 'document id');
    const doc = await this.c.t.call('GET', '/api/documents/{id}', () =>
      this.c.api.GET('/api/documents/{id}', { params: { path: { id } } }),
    );
    check(DocumentZ, doc, 'document');
    return doc;
  }

  async file(fileId: number): Promise<FileRead> {
    checkId(fileId, 'file id');
    const file = await this.c.t.call('GET', '/api/files/{id}', () =>
      this.c.api.GET('/api/files/{id}', { params: { path: { id: fileId } } }),
    );
    check(FileZ, file, 'file');
    return file;
  }

  fileTypes(): Promise<FileTypeRead[]> {
    return listChecked(
      FileTypeZ,
      'file type',
      (q) =>
        this.c.t.call('GET', '/api/file-types', () =>
          this.c.api.GET('/api/file-types', { params: { query: q } }),
        ),
      { label: '/api/file-types' },
    );
  }

  /** Asks for a presigned storage link and checks that it is one we may fetch. */
  private async downloadLink(fileId: number): Promise<URL> {
    const link = check(
      FileDownloadZ,
      await this.c.t.call('GET', '/api/files/{id}/download', () =>
        this.c.api.GET('/api/files/{id}/download', { params: { path: { id: fileId } } }),
      ),
      'file download response',
    );
    return checkStorageUrl(link.downloadUrl, { allowLocalHttp: this.c.allowLocalStorageHttp });
  }

  /**
   * GET /api/files/{id}/download returns JSON {downloadUrl}, a short-lived presigned link (its lifetime is not documented),
   * not the bytes. The link is fetched at once, without our Authorization header.
   *
   * Storage that refuses the link with 400 or 403 gets one retry with a fresh link; any other failure ends
   * the download. A connection that breaks while the file is being read is a NETWORK error, like one that
   * cannot be made. No error repeats the link: it carries a signature.
   *
   * The whole file is read into memory, so it is limited (`options.maxBytes`, else the client's
   * `maxDownloadBytes`, else 200 MiB). A file over the limit fails with `FILE_TOO_LARGE`, without a retry: when
   * storage announces the size (`Content-Length`) before any of it is read, and otherwise, or when the figure is
   * wrong, as soon as more than the limit has arrived.
   */
  async download(fileId: number, options: DownloadOptions = {}): Promise<DownloadedFile> {
    checkId(fileId, 'file id');
    const maxBytes =
      options.maxBytes === undefined
        ? this.c.maxDownloadBytes
        : checkByteLimit(options.maxBytes, 'maxBytes');
    const [file, first] = await Promise.all([this.file(fileId), this.downloadLink(fileId)]);
    let url = first;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      let body: Body | undefined;
      try {
        res = await this.c.fetch(url.href);
        if (res.ok) body = await readBody(res, maxBytes);
      } catch (e) {
        throw new FaciliooError(
          'NETWORK',
          `no complete response from file storage (file ${fileId})`,
          { cause: e },
        );
      }
      if (body && 'tooLarge' in body) {
        const { tooLarge } = body;
        throw new FaciliooError(
          'FILE_TOO_LARGE',
          'announced' in tooLarge
            ? `file ${fileId} is larger than the limit of ${sizeText(maxBytes)}: its storage announces ${sizeText(tooLarge.announced)}, so it was not downloaded`
            : `file ${fileId} is larger than the limit of ${sizeText(maxBytes)}: more than that was received, so reading stopped`,
        );
      }
      if (body) {
        return {
          fileId,
          filename: file.originalFilename?.trim() || `file-${fileId}`,
          contentType: res.headers.get('content-type') ?? 'application/octet-stream',
          typeId: typeof file.typeId === 'number' ? file.typeId : null,
          bytes: body.bytes,
        };
      }
      discard(res);
      if (attempt === 1 && (res.status === 400 || res.status === 403)) {
        url = await this.downloadLink(fileId); // link expired: ask once more
        continue;
      }
      throw new FaciliooError(
        'HTTP_ERROR',
        `file storage answered HTTP ${res.status} for file ${fileId}`,
        {
          status: res.status,
        },
      );
    }
  }
}
