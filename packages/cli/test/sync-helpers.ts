import { readdirSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FakeApi, json, page } from '../../client/test/helpers.js';
import { documentPortal } from './fixtures.js';

/** What the portal's storage holds for each file of `documentPortal()`: six files (905 is the only one of seven bytes). */
export const CONTENT: Record<number, Buffer> = {
  900: Buffer.from('AAAA'),
  901: Buffer.from('BBBBB'),
  902: Buffer.from('CC'),
  903: Buffer.from('DDDDDD'),
  // not text: a byte that is not UTF-8 and a NUL, so a write that goes through a string would damage it
  904: Buffer.from([0x25, 0x50, 0xff, 0x00, 0x0a, 0x80]),
  905: Buffer.from('EEEEEEE'),
};
export const NAMES: Record<number, string> = {
  900: 'wp.pdf',
  901: 'abrechnung.pdf',
  902: 'rundschreiben.pdf',
  903: 'mietvertrag.pdf',
  904: 'hausordnung.pdf',
  905: 'beschlussvorlage.pdf',
};

/**
 * What `GET /api/file-types` lists in the fakes (the live portal lists 46; these are the ones the tests need): the portal's
 * own type says what a file is when its name does not (no extension, or one that is none). `DOCX` is upper case on purpose,
 * `emlx` is not on the allowlist of extensions, and 5 is a type without an extension.
 */
export const FILE_TYPES = [
  { id: 1, fileExtension: 'pdf', mimeType: 'application/pdf', description: 'PDF Dokument' },
  { id: 2, fileExtension: 'xlsx', mimeType: 'application/vnd.ms-excel', description: 'Excel' },
  { id: 3, fileExtension: 'DOCX', mimeType: 'application/msword', description: 'Word' },
  { id: 4, fileExtension: 'emlx', mimeType: 'message/rfc822', description: 'E-Mail (Apple)' },
  { id: 5, fileExtension: '', mimeType: 'application/octet-stream', description: 'Sonstiges' },
  { id: 6, fileExtension: 'jpg', mimeType: 'image/jpeg', description: 'JPEG' },
];

/** The type of every file of `syncPortal()`: all six are PDF documents, as their names say (so no run needs the types for them). */
const PDF = 1;

const idAt = (req: Request, index: number) => Number(new URL(req.url).pathname.split('/')[index]);

/** What file storage answers for a file: its bytes. */
export const stored = (fileId: number): Response => new Response(new Uint8Array(CONTENT[fileId]!));

/**
 * How the portal reports `filesize` of a file. The API documents it as KILOBYTES (a double, perhaps rounded, and "generated
 * asynchronously", so it can be missing); a fake that gave bytes would test a portal that does not exist.
 */
export type SizeReport = 'bytes' | 'kilobytes' | 'rounded-kilobytes' | 'missing';

function reportedSize(bytes: number, how: SizeReport): { filesize?: number } {
  switch (how) {
    case 'bytes':
      return { filesize: bytes };
    case 'kilobytes':
      return { filesize: bytes / 1024 };
    case 'rounded-kilobytes':
      return { filesize: Math.ceil(bytes / 1024) };
    case 'missing':
      return {};
  }
}

/** `documentPortal()` with file metadata, download links and the bytes behind them. */
export function syncPortal(how: SizeReport = 'bytes'): FakeApi {
  return documentPortal()
    .on('GET', /^\/api\/files\/\d+$/, (req) => {
      const id = idAt(req, 3);
      return json(200, {
        id,
        originalFilename: NAMES[id],
        typeId: PDF,
        ...reportedSize(CONTENT[id]!.length, how),
      });
    })
    .on('GET', '/api/file-types', page(FILE_TYPES))
    .on('GET', /^\/api\/files\/\d+\/download$/, (req) =>
      json(200, { downloadUrl: `https://storage.test/b/${idAt(req, 3)}` }),
    )
    .on('GET', /^\/b\/\d+$/, (req) => stored(idAt(req, 2)));
}

/** The requests that went to file storage, i.e. the downloads. */
export const downloads = (fake: FakeApi) =>
  fake.calls.filter((c) => c.url.host === 'storage.test').length;
/** The requests about a file (metadata and download link), whatever came of them. */
export const fileRequests = (fake: FakeApi) =>
  fake.calls.filter((c) => c.url.pathname.startsWith('/api/files/')).length;

/** Every file and folder under `dir`, as paths relative to it with `/`, with the size of each file: what a run left behind. */
export function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split('\\').join('/');
      if (e.isDirectory()) {
        out.push(`${rel}/`);
        walk(p);
      } else out.push(`${rel} (${statSync(p).size})`);
    }
  };
  walk(dir);
  return out;
}

/** Only the files under `dir`, as absolute paths. */
export function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

export interface Item {
  fileId: number;
  action: string;
  path: string;
}

// A portal that is made from a few lists, for the cases the fixture portal does not have.

export interface Spec {
  properties: { id: number; name: string | null }[];
  groups?: { id: number; name: string; parentId?: number }[];
  /** by property id */
  docs: Record<
    number,
    { id: number; fileId: number; title: string | null; groupId?: number; date?: string }[]
  >;
  /** by file id; `typeId` is what the portal says the file is (left out: the portal's answer has no `typeId`) */
  files: Record<number, { name: string | null; content: string; typeId?: number | null }>;
}

export function portalOf(spec: Spec): FakeApi {
  const idAt = (req: Request) => Number(new URL(req.url).pathname.split('/')[3]);
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55 })
    .on(
      'GET',
      '/api/properties',
      page(spec.properties.map((p) => ({ id: p.id, tenantId: 9, name: p.name }))),
    )
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500)) // as on the live portal, for an owner account
    .on('GET', '/api/units', page([]))
    .on('GET', '/api/document-groups', page(spec.groups ?? []))
    .on('POST', '/api/documents/search', (_req, body) => {
      const { propertyId } = body as { propertyId?: number };
      return json(200, page(propertyId === undefined ? [] : (spec.docs[propertyId] ?? [])));
    })
    .on('GET', /^\/api\/files\/\d+$/, (req) => {
      const file = spec.files[idAt(req)]!;
      return json(200, {
        id: idAt(req),
        originalFilename: file.name,
        ...(file.typeId !== undefined ? { typeId: file.typeId } : {}),
      });
    })
    .on('GET', '/api/file-types', page(FILE_TYPES))
    .on('GET', /^\/api\/files\/\d+\/download$/, (req) =>
      json(200, { downloadUrl: `https://storage.test/b/${idAt(req)}` }),
    )
    .on(
      'GET',
      /^\/b\/\d+$/,
      (req) => new Response(spec.files[Number(new URL(req.url).pathname.split('/')[2])]!.content),
    );
}

/** A link to a folder that needs no privilege on Windows (a junction), and a symbolic link elsewhere: neither is followed by a listing. */
export const folderLink = (target: string, path: string): void =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');

/**
 * `renameSync` that waits out a lock of the host. On Windows a virus scanner, the indexer or OneDrive has a file that was
 * just written open for a moment, and the rename fails with EPERM, EBUSY or EACCES (as `host.settle` of
 * scripts/test/update-spec.test.mjs waits out). For a test that moves a file right after a sync wrote it. Any other failure,
 * and the same failure on another platform, is thrown at once.
 */
export function renameSettled(from: string, to: string): void {
  for (const ms of [10, 20, 40, 80, 160, 320, 640, 1280]) {
    try {
      return renameSync(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  }
  return renameSync(from, to);
}
