import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertInside } from '../src/sync/layout.js';
import { harness } from './harness.js';

// A cold run on Windows takes one to three seconds for a sync test (a process, a keychain, a few hundred file system calls);
// the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

// The real realpathSync, native and plain, wrapped so that a test can make either fail the way an odd volume does.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realpathSync = Object.assign(vi.fn(actual.realpathSync), {
    native: vi.fn(actual.realpathSync.native),
  });
  return { ...actual, realpathSync };
});

const { realpathSync } = await import('node:fs');
const plain = vi.mocked(realpathSync);
const native = vi.mocked(realpathSync.native);

afterEach(() => {
  plain.mockReset(); // back to the real ones
  native.mockReset();
});

const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), { code });
const folderLink = (target: string, path: string) =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
const thrown = (fn: () => void): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a throw');
};

/** A root with a folder in it, and a link in it that leads out. */
function tree() {
  const h = harness();
  const root = join(h.dir, 'root');
  const outside = join(h.dir, 'outside');
  mkdirSync(join(root, 'Real'), { recursive: true });
  mkdirSync(outside);
  folderLink(outside, join(root, 'Link'));
  return { root, outside };
}

describe('assertInside on a volume where the native realpath fails', () => {
  it('uses the plain realpath when the native one fails with a code it does not expect (EISDIR on RAM disks and some virtual drives)', () => {
    const { root } = tree();
    native.mockImplementation(() => {
      throw fsError('EISDIR');
    });
    expect(() => assertInside(root, join(root, 'Real', 'f.pdf'), 'win32')).not.toThrow();
    expect(native).toHaveBeenCalled();
    expect(plain).toHaveBeenCalled();
  });

  it('still refuses a link that leads out of the root when only the plain realpath works', () => {
    const { root } = tree();
    native.mockImplementation(() => {
      throw fsError('EISDIR');
    });
    const path = join(root, 'Link', 'f.pdf');
    expect(thrown(() => assertInside(root, path, 'win32')).message).toBe(
      `${path} leads out of ${root} through a link; nothing was written`,
    );
  });

  it('takes both paths from the same realpath: if one of the two fails natively, both are worked out again with the plain one', () => {
    const { root } = tree();
    let calls = 0;
    native.mockImplementation(((p: string) => {
      calls += 1;
      if (calls === 2) throw fsError('EISDIR'); // the root worked, the folder in it did not
      return p;
    }) as never);
    expect(() => assertInside(root, join(root, 'Real', 'f.pdf'), 'win32')).not.toThrow();
    expect(plain.mock.calls.map((c) => String(c[0]))).toEqual([root, join(root, 'Real')]);
  });

  it('fails as before, with the error of the native call, when the plain realpath fails too', () => {
    const { root } = tree();
    native.mockImplementation(() => {
      throw fsError('EISDIR');
    });
    plain.mockImplementation(() => {
      throw fsError('EACCES');
    });
    const e = thrown(() => assertInside(root, join(root, 'Real', 'f.pdf'), 'win32'));
    expect((e as { code?: string }).code).toBe('EISDIR');
  });

  it('does not try again for a link that leads nowhere (ENOENT, ENOTDIR, ELOOP): that is an answer, and the refusal stands', () => {
    const { root } = tree();
    for (const code of ['ENOENT', 'ENOTDIR', 'ELOOP']) {
      native.mockImplementation(() => {
        throw fsError(code);
      });
      plain.mockClear();
      const path = join(root, 'Real', 'f.pdf');
      expect(thrown(() => assertInside(root, path, 'win32')).message, code).toBe(
        `${path} leads out of ${root} through a link; nothing was written`,
      );
      expect(plain, code).not.toHaveBeenCalled();
    }
  });

  it('refuses when the plain realpath says that the link leads nowhere', () => {
    const { root } = tree();
    native.mockImplementation(() => {
      throw fsError('EISDIR');
    });
    plain.mockImplementation(() => {
      throw fsError('ENOENT');
    });
    const path = join(root, 'Real', 'f.pdf');
    expect(thrown(() => assertInside(root, path, 'win32')).message).toContain('leads out of');
  });

  it('does not use the plain realpath when the native one works', () => {
    const { root } = tree();
    expect(() => assertInside(root, join(root, 'Real', 'f.pdf'), 'win32')).not.toThrow();
    expect(plain).not.toHaveBeenCalled();
  });
});
