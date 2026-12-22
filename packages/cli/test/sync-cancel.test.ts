import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeClient } from '../../client/test/helpers.js';
import { EXIT } from '../src/errors.js';
import { lockPathOf } from '../src/sync/lock.js';
import { runSync, type SyncOptions } from '../src/sync/run.js';
import { fakeSignals, harness, type Harness } from './harness.js';
import { downloads, stored, syncPortal } from './sync-helpers.js';

const statePathOf = (h: Harness) => join(h.dir, 'config', 'sync-state.home.json');

function options(h: Harness, extra: Partial<SyncOptions> = {}): SyncOptions {
  return {
    out: join(h.dir, 'out'),
    dryRun: false,
    statePath: statePathOf(h),
    profile: 'home',
    signals: fakeSignals(),
    cwd: h.dir,
    platform: process.platform,
    now: () => new Date('2026-12-20T12:00:00Z'),
    ...extra,
  };
}

const recorded = (h: Harness): string[] =>
  Object.keys((JSON.parse(readFileSync(statePathOf(h), 'utf8')) as { files: object }).files).sort();

describe('a sync that is cancelled (an AbortSignal, as an MCP client sends it)', () => {
  it('ends after the document it is at, like a stopped run: the state is saved, the lock is released, and it says why', async () => {
    const fake = syncPortal();
    const h = harness();
    const controller = new AbortController();
    fake.on('GET', '/b/901', () => {
      controller.abort(); // the client cancels while the second document of the run is being downloaded
      return stored(901);
    });
    const report = await runSync(makeClient(fake), options(h, { signal: controller.signal }));
    expect(report.stopped).toEqual({ code: EXIT.USAGE, message: 'cancelled' });
    // 900 and 904 came first (as in the run of the signal tests); 901 was being downloaded and is finished, the rest is not started
    expect(report.items.map((i) => i.fileId)).toEqual([900, 904, 901]);
    expect(downloads(fake)).toBe(3);
    expect(recorded(h)).toEqual(['900', '901', '904']);
    expect(existsSync(lockPathOf(statePathOf(h)))).toBe(false);
    expect(
      readdirSync(join(h.dir, 'out', 'Musterhaus'), { recursive: true }).length,
    ).toBeGreaterThan(0);
  });

  it('does not start when the signal was aborted already, and still releases the lock', async () => {
    const fake = syncPortal();
    const h = harness();
    const report = await runSync(makeClient(fake), options(h, { signal: AbortSignal.abort() }));
    expect(report.stopped).toEqual({ code: EXIT.USAGE, message: 'cancelled' });
    expect(report.items).toEqual([]);
    expect(downloads(fake)).toBe(0);
    expect(existsSync(lockPathOf(statePathOf(h)))).toBe(false);
  });

  it('leaves no state behind in a dry run, and says the same', async () => {
    const fake = syncPortal();
    const h = harness();
    const controller = new AbortController();
    fake.on('GET', /^\/api\/files\/\d+$/, () => {
      controller.abort();
      return Response.json({ id: 900, originalFilename: 'wp.pdf' });
    });
    const report = await runSync(
      makeClient(fake),
      options(h, { dryRun: true, signal: controller.signal }),
    );
    expect(report.stopped).toEqual({ code: EXIT.USAGE, message: 'cancelled' });
    expect(existsSync(statePathOf(h))).toBe(false);
    expect(existsSync(join(h.dir, 'out'))).toBe(false);
  });

  it('is unchanged without a signal that is aborted', async () => {
    const h = harness();
    const report = await runSync(
      makeClient(syncPortal()),
      options(h, { signal: new AbortController().signal }),
    );
    expect(report.stopped).toBeUndefined();
    expect(report.items).toHaveLength(6);
  });
});

describe('progress of a sync', () => {
  it('is told after each document, with the number of documents, whatever came of it', async () => {
    const h = harness();
    const told: [number, number][] = [];
    await runSync(
      makeClient(syncPortal()),
      options(h, { onProgress: (done, total) => told.push([done, total]) }),
    );
    expect(told).toEqual([1, 2, 3, 4, 5, 6].map((n) => [n, 6]));
    // the documents that the state knows are counted as well
    const again: [number, number][] = [];
    const second = await runSync(
      makeClient(syncPortal()),
      options(h, { onProgress: (done, total) => again.push([done, total]) }),
    );
    expect(second.items.every((i) => i.action === 'known')).toBe(true);
    expect(again).toEqual(told);
  });

  it('counts a document that failed', async () => {
    const h = harness();
    const fake = syncPortal().on('GET', '/api/files/901/download', () =>
      Response.json({}, { status: 404 }),
    );
    const told: number[] = [];
    const report = await runSync(
      makeClient(fake),
      options(h, { onProgress: (done) => told.push(done) }),
    );
    expect(report.errors.map((e) => e.fileId)).toEqual([901]);
    expect(told).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('stops at the document where it was cancelled', async () => {
    const h = harness();
    const controller = new AbortController();
    const told: number[] = [];
    await runSync(
      makeClient(syncPortal()),
      options(h, {
        signal: controller.signal,
        onProgress: (done) => {
          told.push(done);
          if (done === 2) controller.abort();
        },
      }),
    );
    expect(told).toEqual([1, 2]);
  });
});
