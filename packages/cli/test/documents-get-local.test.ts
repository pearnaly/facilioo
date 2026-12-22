import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { statSync } from 'node:fs';
import { FakeApi } from '../../client/test/helpers.js';
import { writeFileAtomic } from '../src/atomic.js';
import { seedLogin } from './fixtures.js';
import { harness } from './harness.js';

// What the file system says about a path is replaced for one path at a time by a test, and is the real answer for every other.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});
vi.mock('../src/atomic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/atomic.js')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});

afterEach(() => {
  vi.mocked(statSync).mockReset(); // back to the real one
  vi.mocked(writeFileAtomic).mockReset();
});

const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), { code, syscall: 'stat' });

function filePortal(): FakeApi {
  return new FakeApi()
    .on('GET', '/api/files/900', { id: 900, originalFilename: 'WP 2027.pdf' })
    .on('GET', '/api/files/900/download', { downloadUrl: 'https://storage.test/b/900' })
    .on('GET', '/b/900', () => new Response('PDFDATA'));
}

async function run(fake: FakeApi) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  vi.mocked(writeFileAtomic).mockClear();
  return h;
}

/** `answer(path)` for the paths a test cares about; anything else gets the real statSync. */
async function statAs(answer: (path: string) => unknown) {
  const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).statSync;
  vi.mocked(statSync).mockImplementation(((path: unknown, options: unknown) => {
    const wanted = answer(String(path));
    return wanted === undefined
      ? (real as (p: unknown, o: unknown) => unknown)(path, options)
      : wanted;
  }) as unknown as typeof statSync);
}

/** What statSync answers for a regular file of this mode (what the file system keeps in the mode, with its type). */
const fileWithMode = (mode: number) => ({ isDirectory: () => false, size: 3, mode });

describe('documents get: a file system that answers badly', () => {
  it.each(['EACCES', 'EPERM'])(
    'turns %s from the stat of a default-name target into exit 4, after the download, and writes nothing',
    async (code) => {
      const h = await run(filePortal());
      const target = join(h.dir, 'WP 2027.pdf');
      await statAs((path) => {
        if (path === target) throw fsError(code);
      });
      expect(await h.run('documents', 'get', '900')).toBe(4);
      expect(h.err()).toContain(`error: cannot write ${target}: ${code}\n`);
      expect(h.err()).toContain('hint:');
      expect(h.err()).not.toContain('bug');
      expect(h.err()).not.toContain('secret');
      expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    },
  );

  it('turns it into exit 4 before the download for a file that --out names', async () => {
    const fake = filePortal();
    const h = await run(fake);
    const target = join(h.dir, 'mine.pdf');
    await statAs((path) => {
      if (path === target) throw fsError('EACCES');
    });
    expect(await h.run('documents', 'get', '900', '--out', 'mine.pdf')).toBe(4);
    expect(h.err()).toContain(`cannot write ${target}: EACCES`);
    expect(fake.callsTo('GET', '/api/files/900/download')).toEqual([]);
  });

  it('does the same for a folder it cannot look at', async () => {
    const fake = filePortal();
    const h = await run(fake);
    const folder = join(h.dir, 'locked');
    await statAs((path) => {
      if (path === folder) throw fsError('EACCES');
    });
    expect(await h.run('documents', 'get', '900', '--out', join('locked', 'f.pdf'))).toBe(4);
    expect(h.err()).toContain(`cannot write ${folder}: EACCES`);
    h.reset();
    expect(await h.run('documents', 'get', '900', '--out', 'locked')).toBe(4);
    expect(h.err()).toContain(`cannot write ${folder}: EACCES`);
    expect(fake.callsTo('GET', '/api/files/900/download')).toEqual([]);
  });

  it('reads "a file is in the way" (ENOTDIR) as no such folder, and an error that has no code as the bug it is', async () => {
    const fake = filePortal();
    const h = await run(fake);
    const folder = join(h.dir, 'sub');
    await statAs((path) => {
      if (path === folder) throw fsError('ENOTDIR');
    });
    expect(await h.run('documents', 'get', '900', '--out', join('sub', 'f.pdf'))).toBe(4);
    expect(h.err()).toContain(`the folder ${folder} does not exist`);
    await statAs((path) => {
      if (path === folder) throw new TypeError('our own mistake');
    });
    expect(await h.run('documents', 'get', '900', '--out', join('sub', 'f.pdf'))).toBe(10);
  });

  it('keeps no setuid, setgid or sticky bit of the file it replaces', async () => {
    const h = await run(filePortal());
    const target = join(h.dir, 'WP 2027.pdf');
    writeFileSync(target, 'OLD');
    // S_IFREG | the special bits | the permission bits
    for (const [mode, kept] of [
      [0o104755, 0o755], // setuid
      [0o102755, 0o755], // setgid
      [0o101755, 0o755], // sticky
      [0o107777, 0o777], // all of them
      [0o100640, 0o640], // none
    ] as const) {
      vi.mocked(writeFileAtomic).mockClear();
      await statAs((path) => (path === target ? fileWithMode(mode) : undefined));
      expect(await h.run('documents', 'get', '900', '--force'), mode.toString(8)).toBe(0);
      expect(vi.mocked(writeFileAtomic).mock.calls[0]?.[2], mode.toString(8)).toMatchObject({
        mode: kept,
      });
    }
  });
});
