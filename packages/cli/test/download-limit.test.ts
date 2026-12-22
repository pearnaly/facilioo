import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FakeApi } from '../../client/test/helpers.js';
import { connectMcp, seedLogin, toolText } from './fixtures.js';
import { harness } from './harness.js';
import { downloads, filesUnder, syncPortal } from './sync-helpers.js';

// A sync touches the keychain, the file system and a lock; a cold run on Windows takes a while.
vi.setConfig({ testTimeout: 20_000 });

const MiB = 1024 * 1024;

/** Storage that announces 300 MiB and would send them: a body that must never be read. */
function enormous(read: { chunks: number }) {
  return () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read.chunks += 1;
            controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { 'content-length': String(300 * MiB) } },
    );
}

function filePortal(read: { chunks: number }): FakeApi {
  return new FakeApi()
    .on('GET', '/api/files/900', { id: 900, originalFilename: 'WP 2027.pdf' })
    .on('GET', '/api/files/900/download', { downloadUrl: 'https://storage.test/b/900' })
    .on('GET', '/b/900', enormous(read));
}

describe('documents get: a file over the limit', () => {
  it('is refused with exit 3, says what the limit is and what to do, reads nothing and writes nothing', async () => {
    const read = { chunks: 0 };
    const fake = filePortal(read);
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    expect(await h.run('documents', 'get', '900')).toBe(3);
    expect(h.err()).toContain('error: file 900 is larger than the limit of 200 MiB');
    expect(h.err()).toContain('300 MiB');
    expect(h.err()).toContain('hint: ');
    expect(h.err()).toContain('download the file in the portal on the web instead');
    expect(h.out()).toBe('');
    expect(read.chunks).toBe(0);
    expect(downloads(fake)).toBe(1); // asked once, not retried
    expect(readdirSync(h.dir).filter((n) => n.endsWith('.pdf'))).toEqual([]);
    expect(existsSync(join(h.dir, 'WP 2027.pdf'))).toBe(false);
  });

  it('is the same with --json: the error is on stderr, stdout stays empty', async () => {
    const fake = filePortal({ chunks: 0 });
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    expect(await h.run('--json', 'documents', 'get', '900')).toBe(3);
    expect(h.out()).toBe('');
    expect(h.err()).toContain('larger than the limit of 200 MiB');
  });
});

describe('download_document: a file over the limit', () => {
  it('is a tool error with the code FILE_TOO_LARGE and the hint, and leaves nothing in the cache', async () => {
    const read = { chunks: 0 };
    const fake = filePortal(read);
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    const mcp = await connectMcp(h);
    const res = await mcp.callTool({ name: 'download_document', arguments: { file_id: 900 } });
    expect(res.isError).toBe(true);
    const text = toolText(res);
    expect(text).toMatch(/^FILE_TOO_LARGE: file 900 is larger than the limit of 200 MiB/);
    expect(text).toContain('download the file in the portal on the web instead');
    expect(read.chunks).toBe(0);
    const cache = join(h.deps.env.FACILIOO_CACHE_DIR!, 'downloads');
    expect(existsSync(cache) ? filesUnder(cache) : []).toEqual([]);
  });
});

describe('documents sync: a file over the limit', () => {
  const P901 = (out: string) =>
    join(out, 'account', 'Sonstiges', '2026-02-10 Einzelabrechnung.pdf');

  it('is an error of that document, the others are written, and it is not tried again within the run', async () => {
    const read = { chunks: 0 };
    const fake = syncPortal().on('GET', '/b/901', enormous(read));
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    const out = join(h.dir, 'out');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(3);
    const report = JSON.parse(h.out()) as {
      items: { fileId: number; action: string }[];
      errors: { fileId: number; documentId: number; title: string; message: string }[];
    };
    expect(report.items.map((i) => i.fileId)).toEqual([900, 904, 902, 903, 905]);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({
      fileId: 901,
      documentId: 11,
      title: 'Einzelabrechnung',
    });
    expect(report.errors[0]!.message).toMatch(
      /^file 901 is larger than the limit of 200 MiB: its storage announces 300 MiB/,
    );
    expect(read.chunks).toBe(0);
    expect(fake.calls.filter((c) => c.url.pathname === '/b/901')).toHaveLength(1);
    expect(existsSync(P901(out))).toBe(false);
    const state = JSON.parse(
      readFileSync(join(h.deps.env.FACILIOO_CONFIG_DIR!, 'sync-state.home.json'), 'utf8'),
    ) as { files: Record<string, unknown> };
    expect(Object.keys(state.files).sort()).toEqual(['900', '902', '903', '904', '905']);
    // the text form says it too
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(3);
    expect(h.out()).toContain(
      'error: file 901 "Einzelabrechnung": file 901 is larger than the limit',
    );
  });
});
