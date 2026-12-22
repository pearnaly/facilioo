import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_DOWNLOAD_BYTES, isFaciliooError } from '../src/index.js';
import { FakeApi, makeClient } from './helpers.js';

const SIG = 'SECRET-SIG-4711';
const LINK = `https://storage.test/bucket/9.pdf?sig=${SIG}`;
const MiB = 1024 * 1024;

/** A portal with file 9 and a link to storage; the test says what storage answers. */
function storage(reply: Parameters<FakeApi['on']>[2]): FakeApi {
  return new FakeApi()
    .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
    .on('GET', '/api/files/9/download', { downloadUrl: LINK })
    .on('GET', '/bucket/9.pdf', reply);
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );

/** Storage that sends `chunks` of `size` bytes, one for each read, and says how often it was read and whether it was cancelled. */
function chunked(size: number, chunks: number, headers: Record<string, string> = {}) {
  const seen = { reads: 0, cancelled: 0 };
  const response = () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (seen.reads >= chunks) {
              controller.close();
              return;
            }
            seen.reads += 1;
            controller.enqueue(new Uint8Array(size).fill(7));
          },
          cancel() {
            seen.cancelled += 1;
          },
        },
        { highWaterMark: 0 }, // a chunk is made only when it is asked for
      ),
      { headers },
    );
  return { seen, response };
}

/** An error says nothing about the presigned link: not in its message, not in its JSON. */
function expectNoLink(err: unknown): void {
  const text = `${(err as Error).message}\n${JSON.stringify(err)}`;
  expect(text).not.toContain(SIG);
  expect(text).not.toContain('storage.test');
}

describe('download: the default limit', () => {
  it('is 200 MiB', () => {
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(200 * MiB);
  });

  it('applies when nothing is set: a file that its Content-Length shows to be larger is refused', async () => {
    const body = chunked(1024, 4, { 'content-length': String(200 * MiB + 1) });
    const fake = storage(body.response);
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect((err as Error).message).toContain('200 MiB');
    expect(body.seen.reads).toBe(0);
  });

  it('lets a file of exactly the limit through', async () => {
    const fake = storage(() => new Response('abcd', { headers: { 'content-length': '4' } }));
    const file = await makeClient(fake, { maxDownloadBytes: 4 }).documents.download(9);
    expect(file.bytes.byteLength).toBe(4);
  });
});

describe('download: refused by Content-Length', () => {
  it('before a byte of the body is read, with its own error and without a second try', async () => {
    const body = chunked(1024, 4, { 'content-length': '5000' });
    const fake = storage(body.response);
    const err = await failure(makeClient(fake).documents.download(9, { maxBytes: 4096 }));

    expect(isFaciliooError(err, 'FILE_TOO_LARGE')).toBe(true);
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect((err as Error).message).toBe(
      'file 9 is larger than the limit of 4 KiB: its storage announces 4.9 KiB, so it was not downloaded',
    );
    expect(body.seen.reads).toBe(0);
    expect(body.seen.cancelled).toBe(1); // the connection is let go
    expect(fake.callsTo('GET', '/api/files/9/download')).toHaveLength(1);
    expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(1);
    expectNoLink(err);
  });

  it('ignores a Content-Length that is not a number, and counts', async () => {
    const body = chunked(1024, 8, { 'content-length': 'many' });
    const err = await failure(
      makeClient(storage(body.response)).documents.download(9, { maxBytes: 3000 }),
    );
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(body.seen.reads).toBe(3); // 1024, 2048, 3072: over the limit at the third
  });

  it('accepts a Content-Length within the limit and reads the file', async () => {
    const fake = storage(() => new Response('hello', { headers: { 'content-length': '5' } }));
    const file = await makeClient(fake).documents.download(9, { maxBytes: 5 });
    expect(new TextDecoder().decode(file.bytes)).toBe('hello');
  });
});

describe('download: counted while it is read', () => {
  it('stops reading at the first chunk that takes it over the limit, and lets the connection go', async () => {
    const body = chunked(1000, 100); // no Content-Length
    const fake = storage(body.response);
    const err = await failure(makeClient(fake).documents.download(9, { maxBytes: 2500 }));

    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect((err as Error).message).toBe(
      'file 9 is larger than the limit of 2.4 KiB: more than that was received, so reading stopped',
    );
    expect(body.seen.reads).toBe(3); // 1000, 2000, 3000: the third is over
    expect(body.seen.cancelled).toBe(1);
    expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(1);
    expectNoLink(err);
  });

  it('counts when the Content-Length says less than what comes', async () => {
    const body = chunked(1000, 100, { 'content-length': '1000' });
    const err = await failure(
      makeClient(storage(body.response)).documents.download(9, { maxBytes: 2500 }),
    );
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(body.seen.reads).toBe(3);
  });

  it('lets a file of exactly the limit through, and refuses one byte more', async () => {
    const exact = chunked(500, 4); // 2000 bytes
    const file = await makeClient(storage(exact.response)).documents.download(9, {
      maxBytes: 2000,
    });
    expect(file.bytes.byteLength).toBe(2000);
    expect(file.bytes.every((b) => b === 7)).toBe(true);

    const over = chunked(500, 4);
    const err = await failure(
      makeClient(storage(over.response)).documents.download(9, { maxBytes: 1999 }),
    );
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  it('puts the chunks together in order', async () => {
    const parts = [new Uint8Array([1, 2, 3]), new Uint8Array([]), new Uint8Array([4, 5])];
    const fake = storage(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        ),
    );
    const file = await makeClient(fake).documents.download(9);
    expect([...file.bytes]).toEqual([1, 2, 3, 4, 5]);
  });

  it('reads an empty answer as an empty file', async () => {
    const fake = storage(() => new Response(null, { status: 200 }));
    const file = await makeClient(fake).documents.download(9);
    expect(file.bytes.byteLength).toBe(0);
  });

  it('still says NETWORK when the connection breaks while the file is read, not FILE_TOO_LARGE', async () => {
    const fake = storage(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(10));
              controller.error(new TypeError(`terminated: ${LINK}`));
            },
          }),
        ),
    );
    const err = await failure(makeClient(fake).documents.download(9, { maxBytes: 100 }));
    expect(err).toMatchObject({ code: 'NETWORK' });
    expectNoLink(err);
  });
});

describe('download: not retried', () => {
  it('a file that is too large after a refused link is refused for good, with no third link', async () => {
    let links = 0;
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', () => {
        links += 1;
        return new Response(JSON.stringify({ downloadUrl: `${LINK}&n=${links}` }), {
          headers: { 'content-type': 'application/json' },
        });
      })
      .on('GET', '/bucket/9.pdf', (_req, _body, n) =>
        n === 1
          ? new Response('expired', { status: 403 })
          : new Response('x', { headers: { 'content-length': '999999' } }),
      );
    const err = await failure(makeClient(fake).documents.download(9, { maxBytes: 100 }));
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(links).toBe(2); // the expired link and the fresh one: nothing more
    expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(2);
  });
});

describe('download: where the limit comes from', () => {
  const answer = () => new Response(new Uint8Array(100));

  it('the client option replaces the default, the call replaces the client option', async () => {
    const client = makeClient(storage(answer), { maxDownloadBytes: 50 });
    expect(await failure(client.documents.download(9))).toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect((await client.documents.download(9, { maxBytes: 100 })).bytes.byteLength).toBe(100);

    const wide = makeClient(storage(answer), { maxDownloadBytes: 1000 });
    expect((await wide.documents.download(9)).bytes.byteLength).toBe(100);
    expect(await failure(wide.documents.download(9, { maxBytes: 99 }))).toMatchObject({
      code: 'FILE_TOO_LARGE',
    });
  });

  it('Infinity means no limit', async () => {
    const client = makeClient(storage(answer), { maxDownloadBytes: Number.POSITIVE_INFINITY });
    expect((await client.documents.download(9)).bytes.byteLength).toBe(100);
    const call = makeClient(storage(answer), { maxDownloadBytes: 10 });
    expect(
      (await call.documents.download(9, { maxBytes: Number.POSITIVE_INFINITY })).bytes.byteLength,
    ).toBe(100);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 53, '10' as unknown as number])(
    'refuses %s as a limit before anything is sent: in the call',
    async (bad) => {
      const fake = storage(answer);
      const err = await failure(makeClient(fake).documents.download(9, { maxBytes: bad }));
      expect(err).toMatchObject({ code: 'INVALID_INPUT' });
      expect((err as Error).message).toContain('maxBytes');
      expect(fake.calls).toHaveLength(0);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, '10' as unknown as number])(
    'refuses %s as a limit when the client is made',
    (bad) => {
      expect(() => makeClient(storage(answer), { maxDownloadBytes: bad })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    },
  );

  it('a client made without the option has the default', async () => {
    const body = chunked(MiB, 3, { 'content-length': String(3 * MiB) });
    const file = await makeClient(storage(body.response)).documents.download(9);
    expect(file.bytes.byteLength).toBe(3 * MiB);
  });
});

describe('download: the bytes go into one buffer as they come', () => {
  /** Storage that sends `n` chunks of one byte each, the byte being the chunk's number modulo 251, and samples the heap on the way. */
  function oneByteChunks(n: number, headers: Record<string, string> = {}) {
    const heap = { first: 0, peak: 0 };
    let sent = 0;
    const response = () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (sent >= n) {
                controller.close();
                return;
              }
              if (sent === 0) heap.first = process.memoryUsage().heapUsed;
              // a batch of chunks for each pull, so that a test of a million chunks does not take a million turns
              for (let i = 0; i < 1000 && sent < n; i += 1, sent += 1)
                controller.enqueue(Uint8Array.of(sent % 251));
              if (sent % 100_000 === 0)
                heap.peak = Math.max(heap.peak, process.memoryUsage().heapUsed);
            },
          },
          { highWaterMark: 0 },
        ),
        { headers },
      );
    return { heap, response };
  }

  const expected = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

  it.each([
    ['without a Content-Length', {}],
    ['with the right Content-Length', { 'content-length': '5000' }],
    ['with a Content-Length that says less', { 'content-length': '10' }],
    ['with a Content-Length that says more', { 'content-length': '9000' }],
  ])('puts 5000 one-byte chunks together in order, %s', async (_what, headers) => {
    const body = oneByteChunks(5000, headers);
    const file = await makeClient(storage(body.response)).documents.download(9);
    expect(file.bytes).toEqual(expected(5000));
    // the array is the file and nothing around it: it can go to a Blob or a hash as it is
    expect(file.bytes.byteOffset).toBe(0);
    expect(file.bytes.buffer.byteLength).toBe(5000);
  });

  it('leaves an array of exactly the size of the file when the size was announced right', async () => {
    const body = oneByteChunks(3000, { 'content-length': '3000' });
    const file = await makeClient(storage(body.response)).documents.download(9);
    expect(file.bytes.byteLength).toBe(3000);
    expect(file.bytes.buffer.byteLength).toBe(3000);
  });

  it('keeps a million one-byte chunks at about the size of the file, not at many times it', async () => {
    const n = 1_000_000;
    const body = oneByteChunks(n);
    const before = process.memoryUsage().heapUsed;
    const file = await makeClient(storage(body.response)).documents.download(9);
    expect(file.bytes.byteLength).toBe(n);
    expect(file.bytes[n - 1]).toBe((n - 1) % 251);
    // A list of a million small arrays costs about a hundred bytes each (100 MB or more), and is kept until the end;
    // one buffer costs the file (1 MB, outside the heap) and the chunks that are on their way.
    expect(body.heap.peak - before).toBeLessThan(60 * 1024 * 1024);
  });

  it('still refuses by counting when the one-byte chunks run past the limit', async () => {
    const body = oneByteChunks(100_000);
    const err = await failure(
      makeClient(storage(body.response)).documents.download(9, { maxBytes: 4096 }),
    );
    expect(err).toMatchObject({ code: 'FILE_TOO_LARGE' });
  });
});
