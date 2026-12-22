import { describe, expect, it } from 'vitest';
import { CliError, EXIT, exitCodeFor, formatError } from '../src/errors.js';
import { localFileError, statEntry } from '../src/local-files.js';

const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), { code });

function hintFor(
  platform: NodeJS.Platform,
  code: string,
  operation?: 'read' | 'write',
): string | undefined {
  const e = localFileError('/d/a.pdf', fsError(code), platform, operation);
  expect(e).toBeInstanceOf(CliError);
  expect(exitCodeFor(e)).toBe(EXIT.USAGE);
  expect((e as CliError).message).toBe(`cannot ${operation ?? 'write'} /d/a.pdf: ${code}`);
  return (e as CliError).hint;
}

describe('localFileError', () => {
  it('tells Windows to close the file in other programs when it is refused or busy', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES'])
      expect(hintFor('win32', code), code).toBe('close the file in other programs and try again');
  });

  it.each(['linux', 'darwin', 'freebsd'] as const)(
    'does not tell that on %s: a permission is a permission, and busy is busy',
    (platform) => {
      expect(hintFor(platform, 'EACCES')).toBe('check that you may write to that folder and file');
      expect(hintFor(platform, 'EPERM')).toBe('check that you may write to that folder and file');
      expect(hintFor(platform, 'EBUSY')).toBe('the file is busy; try again in a moment');
    },
  );

  it('has a hint for a full disk and for anything else, on every platform', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(hintFor(platform, 'ENOSPC')).toBe('free some space on the disk, then try again');
      expect(hintFor(platform, 'EROFS')).toBe(
        'check that the folder exists and that you may write to it, then try again',
      );
    }
  });

  it('does not repeat the message of the original error, keeps it as the cause, and is no bug', () => {
    const original = fsError('EACCES');
    const e = localFileError('/d/a.pdf', original, 'linux') as CliError;
    expect(e.cause).toBe(original);
    const text = formatError(e);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('bug');
  });

  it('says "write" unless told otherwise, and "write" when told so', () => {
    expect(hintFor('linux', 'EACCES')).toBe('check that you may write to that folder and file');
    expect(hintFor('linux', 'EACCES', 'write')).toBe(
      'check that you may write to that folder and file',
    );
  });

  describe('for a file that is read', () => {
    it('says "read" in the message, as a local file error and no bug', () => {
      for (const platform of ['win32', 'linux'] as const) {
        const e = localFileError('/d/a.pdf', fsError('EIO'), platform, 'read') as CliError;
        expect(e.message).toBe('cannot read /d/a.pdf: EIO');
        expect(formatError(e)).not.toContain('bug');
      }
    });

    it('tells Windows to close the file in other programs when it is refused or busy', () => {
      for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
        expect(hintFor('win32', code, 'read'), code).toBe(
          'close the file in other programs and try again',
        );
      }
    });

    it.each(['linux', 'darwin', 'freebsd'] as const)(
      'names the permission to read on %s, and busy as busy',
      (platform) => {
        expect(hintFor(platform, 'EACCES', 'read')).toBe('check that you may read that file');
        expect(hintFor(platform, 'EPERM', 'read')).toBe('check that you may read that file');
        expect(hintFor(platform, 'EBUSY', 'read')).toBe('the file is busy; try again in a moment');
      },
    );

    it('says that a file which is not there does not exist, and never talks of writing or of a full disk', () => {
      for (const platform of ['win32', 'linux'] as const) {
        expect(hintFor(platform, 'ENOENT', 'read')).toBe('the file does not exist');
        for (const code of ['ENOSPC', 'EIO', 'EISDIR']) {
          expect(hintFor(platform, code, 'read'), code).toBe(
            'check that the file exists and that you may read it, then try again',
          );
        }
      }
    });

    it('keeps the original error as the cause and does not repeat its message', () => {
      const original = fsError('EACCES');
      const e = localFileError('/d/a.pdf', original, 'linux', 'read') as CliError;
      expect(e.cause).toBe(original);
      expect(formatError(e)).not.toContain('secret');
    });

    it('hands back what is no file system error, as it is', () => {
      const plain = new TypeError('our own mistake');
      expect(localFileError('/d/a.pdf', plain, 'linux', 'read')).toBe(plain);
    });
  });

  it('hands back what is no file system error, as it is', () => {
    const plain = new TypeError('our own mistake');
    expect(localFileError('/d/a.pdf', plain, 'linux')).toBe(plain);
    expect(localFileError('/d/a.pdf', 'text', 'linux')).toBe('text');
    expect(localFileError('/d/a.pdf', null, 'linux')).toBeNull();
    expect(
      localFileError('/d/a.pdf', Object.assign(new Error('x'), { code: 42 }), 'linux'),
    ).toBeInstanceOf(Error);
  });
});

describe('statEntry', () => {
  // A path with a NUL byte is refused by the file system call itself, with a code that is not ENOENT or ENOTDIR.
  const unlookable = '/d/a\0.pdf';

  it('turns a failure to look into a local file error that says "write" unless told otherwise', () => {
    expect(() => statEntry(unlookable, 'linux')).toThrow(/^cannot write .*ERR_INVALID_ARG_VALUE$/);
  });

  it('says "read" for a file that is looked at in order to be read', () => {
    let error: unknown;
    try {
      statEntry(unlookable, 'win32', 'read');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toMatch(/^cannot read .*ERR_INVALID_ARG_VALUE$/);
    expect(exitCodeFor(error)).toBe(EXIT.USAGE);
  });

  it('returns undefined for what is not there, whichever the operation', () => {
    expect(statEntry('/this/does/not/exist/a.pdf', 'linux', 'read')).toBeUndefined();
    expect(statEntry('/this/does/not/exist/a.pdf', 'linux')).toBeUndefined();
  });
});
