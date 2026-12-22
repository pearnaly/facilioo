import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RETRY_DELAYS_MS,
  DOCUMENT_WRITE,
  isAtomicTemp,
  writeFileAtomic,
  type AtomicIo,
  type AtomicOptions,
} from '../src/atomic.js';
import { needsWebMark, SAFE_EXTENSIONS, UNMARKED_EXTENSIONS } from '../src/fs-names.js';
import { saveDownload } from '../src/save-download.js';
import { WEB_MARK_TEXT, webMarkFailed, webMarkFailedFiles, webMarkPath } from '../src/web-mark.js';
import { harness } from './harness.js';

vi.setConfig({ testTimeout: 20_000 });

describe('which files get the mark', () => {
  it('leaves a PDF and a raster picture alone, in any case, and marks everything else', () => {
    for (const name of [
      'a.pdf',
      'A.PDF',
      'b.jpg',
      'b.JPG',
      'c.jpeg',
      'd.png',
      'e.gif',
      'f.bmp',
      'g.tif',
      'h.tiff',
      'i.heic',
      'j.heif',
      'k.webp',
      join('C:', 'folder.with.dots', 'scan.Pdf'),
    ]) {
      expect(needsWebMark(name), name).toBe(false);
    }
    for (const name of [
      'a.docx',
      'a.doc',
      'a.xlsx',
      'a.xls',
      'a.pptx',
      'a.odt',
      'a.rtf',
      'a.csv',
      'a.txt',
      'a.xml',
      'a.json',
      'a.zip',
      'a.7z',
      'a.eml',
      'a.msg',
      'a.ics',
      'a.vcf',
      'a.dwg',
      'a.mp4',
      'a.svg', // not on the allowlist, and not a raster picture
      'a.hta_', // what the allowlist makes of a name it does not keep
      'a.pdf_', // not a pdf
      'a.pdf.exe_',
      'a.09',
      'noextension',
      'noextension_',
      join('C:', 'folder.pdf', 'noextension'), // the dot of a folder is not an extension of the file
    ]) {
      expect(needsWebMark(name), name).toBe(true);
    }
  });

  it('is a short list of files that Windows Explorer must be able to preview, next to the allowlist and part of it', () => {
    expect([...UNMARKED_EXTENSIONS].sort()).toEqual(
      'pdf jpg jpeg png gif bmp tif tiff heic heif webp'.split(' ').sort(),
    );
    for (const ext of UNMARKED_EXTENSIONS) expect(SAFE_EXTENSIONS).toContain(ext);
  });
});

/** Where the stand-in for the writer of the stream is told about: the path it got, and what was on disk at that moment. */
function recordingMark(dir: string) {
  const calls: { path: string; existed: boolean; data: string; finalExisted: boolean }[] = [];
  const markWeb = (path: string) => {
    calls.push({
      path,
      existed: existsSync(path),
      data: existsSync(path) ? readFileSync(path, 'utf8') : '',
      finalExisted: existsSync(path.replace(/\.[0-9a-f]{12}\.tmp$/, '')),
    });
  };
  return { calls, markWeb, dir };
}

describe('writeFileAtomic with mark', () => {
  it('marks the temporary file, once it is written and before it is renamed, so that the file never has its name without it', () => {
    const h = harness();
    const target = join(h.dir, 'a.docx');
    const rec = recordingMark(h.dir);
    const renames: string[] = [];
    const io: AtomicIo = {
      platform: 'win32',
      markWeb: rec.markWeb,
      rename: (from, to) => {
        renames.push(`${rec.calls.length} marks before the rename of ${from}`);
        // the real rename
        writeFileSync(to, readFileSync(from));
        rmSync(from);
      },
    };
    const result = writeFileAtomic(target, 'DATA', { mark: true }, io);
    expect(result).toEqual({ markFailed: false });
    expect(rec.calls).toHaveLength(1);
    const [call] = rec.calls;
    expect(isAtomicTemp(call!.path)).toBe(true);
    expect(call).toMatchObject({ existed: true, data: 'DATA', finalExisted: false });
    expect(renames).toHaveLength(1);
    expect(renames[0]).toMatch(/^1 marks before/);
    expect(readFileSync(target, 'utf8')).toBe('DATA');
  });

  it('marks nothing when it is not asked to: the config and the state of the tools are no downloads', () => {
    const h = harness();
    const rec = recordingMark(h.dir);
    const result = writeFileAtomic(
      join(h.dir, 'config.json'),
      '{}',
      { mode: 0o600 },
      { platform: 'win32', markWeb: rec.markWeb },
    );
    expect(rec.calls).toEqual([]);
    expect(result).toEqual({ markFailed: false });
  });

  it.each(['darwin', 'linux'] as const)(
    'marks nothing on %s: Node cannot set what the system uses there',
    (platform) => {
      const h = harness();
      const rec = recordingMark(h.dir);
      const result = writeFileAtomic(
        join(h.dir, 'a.docx'),
        'DATA',
        { mark: true },
        { platform, markWeb: rec.markWeb },
      );
      expect(rec.calls).toEqual([]);
      expect(result).toEqual({ markFailed: false });
      expect(readFileSync(join(h.dir, 'a.docx'), 'utf8')).toBe('DATA');
    },
  );

  it('writes the file all the same when the mark cannot be written for good, says so in its result, and does not try again', () => {
    const h = harness();
    const target = join(h.dir, 'a.docx');
    let tries = 0;
    const sleeps: number[] = [];
    const result = writeFileAtomic(
      target,
      'DATA',
      { mark: true },
      {
        platform: 'win32',
        markWeb: () => {
          tries += 1;
          throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
        },
        sleep: (ms) => void sleeps.push(ms),
      },
    );
    expect(result).toEqual({ markFailed: 'unsupported' });
    expect(tries).toBe(1);
    expect(sleeps).toEqual([]); // no waiting for it either
    expect(readFileSync(target, 'utf8')).toBe('DATA');
    expect(readdirSync(h.dir).filter(isAtomicTemp)).toEqual([]); // no temporary file left behind
  });

  it('does not take a failure of the mark for a failure of the rename: a rename that fails is still thrown', () => {
    const h = harness();
    expect(() =>
      writeFileAtomic(
        join(h.dir, 'a.docx'),
        'DATA',
        { mark: true, retryDelaysMs: [] },
        {
          platform: 'win32',
          markWeb: () => undefined,
          rename: () => {
            throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
          },
        },
      ),
    ).toThrow(/EXDEV/);
    expect(readdirSync(h.dir).filter(isAtomicTemp)).toEqual([]);
  });
});

/**
 * A write with a stand-in for the writer of the stream that throws what `failing(n)` says for its n-th try (1-based), and a
 * stand-in for the pause. `order` has what happened, in the order: marks, pauses and the rename.
 */
function markedWith(failing: (attempt: number) => Error | undefined, opts: AtomicOptions = {}) {
  const h = harness();
  const target = join(h.dir, 'a.docx');
  const order: string[] = [];
  let tries = 0;
  const result = writeFileAtomic(
    target,
    'DATA',
    { mark: true, ...opts },
    {
      platform: 'win32',
      markWeb: () => {
        tries += 1;
        order.push('mark');
        const error = failing(tries);
        if (error) throw error;
      },
      rename: (from, to) => {
        order.push('rename');
        writeFileSync(to, readFileSync(from));
        rmSync(from);
      },
      sleep: (ms) => void order.push(`pause ${ms}`),
    },
  );
  return { result, tries, order, target, dir: h.dir };
}
const fsError = (code?: string) =>
  Object.assign(new Error(`${code ?? 'failure'}: the file system said no`), code ? { code } : {});

describe('writeFileAtomic with mark: a lock on the file, and a file system that has no streams', () => {
  it.each(['EBUSY', 'EPERM', 'EACCES'])(
    'tries again after each pause of the schedule when the mark fails with %s, and writes the mark once it works',
    (code) => {
      const run = markedWith((n) => (n < 3 ? fsError(code) : undefined), {
        retryDelaysMs: [10, 20, 40],
      });
      expect(run.result).toEqual({ markFailed: false });
      expect(run.tries).toBe(3);
      expect(run.order).toEqual(['mark', 'pause 10', 'mark', 'pause 20', 'mark', 'rename']); // all of it before the rename
      expect(readFileSync(run.target, 'utf8')).toBe('DATA');
    },
  );

  it('gives up after the last pause, says "locked", and still writes the file', () => {
    const run = markedWith(() => fsError('EBUSY'), { retryDelaysMs: [10, 20] });
    expect(run.result).toEqual({ markFailed: 'locked' });
    expect(run.tries).toBe(3); // one try, and one after each pause
    expect(run.order).toEqual(['mark', 'pause 10', 'mark', 'pause 20', 'mark', 'rename']);
    expect(readFileSync(run.target, 'utf8')).toBe('DATA');
    expect(readdirSync(run.dir).filter(isAtomicTemp)).toEqual([]);
  });

  it.each(['EBUSY', 'EPERM', 'EACCES'])(
    'calls a mark that is still refused with %s after the whole schedule locked, and does not try for ever',
    (code) => {
      const run = markedWith(() => fsError(code), { retryDelaysMs: [1, 2, 3] });
      expect(run.result).toEqual({ markFailed: 'locked' });
      expect(run.tries).toBe(4);
    },
  );

  it.each([
    ['ENOENT', 'ENOENT'],
    ['EINVAL', 'EINVAL'],
    ['ENOTSUP', 'ENOTSUP'],
    ['EXDEV', 'EXDEV'],
    ['an error with no code', undefined],
  ])(
    'does not wait for an error that is no lock (%s): it fails at once, says "unsupported", and writes the file',
    (_name, code) => {
      const run = markedWith(() => fsError(code), { retryDelaysMs: [10, 20, 40] });
      expect(run.result).toEqual({ markFailed: 'unsupported' });
      expect(run.tries).toBe(1);
      expect(run.order).toEqual(['mark', 'rename']); // no pause at all
      expect(readFileSync(run.target, 'utf8')).toBe('DATA');
    },
  );

  it('stops waiting when a lock turns into an error that is none: the file system, not a lock, is what it says', () => {
    const run = markedWith((n) => (n === 1 ? fsError('EBUSY') : fsError('EINVAL')), {
      retryDelaysMs: [10, 20],
    });
    expect(run.result).toEqual({ markFailed: 'unsupported' });
    expect(run.order).toEqual(['mark', 'pause 10', 'mark', 'rename']);
  });

  it('uses the schedule of the write: the default one, and the one of the documents', () => {
    const byDefault = markedWith(() => fsError('EBUSY'));
    expect(byDefault.order.filter((o) => o.startsWith('pause'))).toEqual(
      DEFAULT_RETRY_DELAYS_MS.map((ms) => `pause ${ms}`),
    );
    const document = markedWith(() => fsError('EBUSY'), { ...DOCUMENT_WRITE });
    expect(document.order.filter((o) => o.startsWith('pause'))).toEqual(
      DOCUMENT_WRITE.retryDelaysMs.map((ms) => `pause ${ms}`),
    );
  });

  it('gives the mark a schedule of its own with markRetryDelaysMs, and leaves the rename the one of retryDelaysMs', () => {
    const h = harness();
    const target = join(h.dir, 'a.docx');
    const order: string[] = [];
    let renames = 0;
    const result = writeFileAtomic(
      target,
      'DATA',
      { mark: true, retryDelaysMs: [100, 200, 300], markRetryDelaysMs: [1, 2] },
      {
        platform: 'win32',
        markWeb: () => {
          order.push('mark');
          throw fsError('EBUSY'); // held through every try
        },
        rename: (from, to) => {
          order.push('rename');
          if ((renames += 1) === 1) throw fsError('EBUSY');
          writeFileSync(to, readFileSync(from));
          rmSync(from);
        },
        sleep: (ms) => void order.push(`pause ${ms}`),
      },
    );
    expect(result).toEqual({ markFailed: 'locked' });
    expect(order).toEqual([
      'mark',
      'pause 1',
      'mark',
      'pause 2',
      'mark',
      'rename',
      'pause 100',
      'rename',
    ]);
    expect(readFileSync(target, 'utf8')).toBe('DATA');
  });

  it('tries the mark once with a markRetryDelaysMs that is empty, and cleans up a value that is no pause', () => {
    const once = markedWith(() => fsError('EBUSY'), {
      retryDelaysMs: [10, 20],
      markRetryDelaysMs: [],
    });
    expect(once.order).toEqual(['mark', 'rename']);
    const odd = markedWith(() => fsError('EBUSY'), {
      retryDelaysMs: [10],
      markRetryDelaysMs: [Number.NaN, -5, 3],
    });
    expect(odd.order).toEqual([
      'mark',
      'pause 0',
      'mark',
      'pause 0',
      'mark',
      'pause 3',
      'mark',
      'rename',
    ]);
  });

  it('tries once and does not wait when the schedule is empty', () => {
    const run = markedWith(() => fsError('EBUSY'), { retryDelaysMs: [] });
    expect(run.result).toEqual({ markFailed: 'locked' });
    expect(run.order).toEqual(['mark', 'rename']);
  });

  it('retries the mark and the rename on their own: a lock on each costs one pause each, and nothing is lost', () => {
    const h = harness();
    const target = join(h.dir, 'a.docx');
    const order: string[] = [];
    let marks = 0;
    let renames = 0;
    const result = writeFileAtomic(
      target,
      'DATA',
      { mark: true, retryDelaysMs: [5, 6] },
      {
        platform: 'win32',
        markWeb: () => {
          order.push('mark');
          if ((marks += 1) === 1) throw fsError('EBUSY');
        },
        rename: (from, to) => {
          order.push('rename');
          if ((renames += 1) === 1) throw fsError('EBUSY');
          writeFileSync(to, readFileSync(from));
          rmSync(from);
        },
        sleep: (ms) => void order.push(`pause ${ms}`),
      },
    );
    expect(result).toEqual({ markFailed: false });
    expect(order).toEqual(['mark', 'pause 5', 'mark', 'rename', 'pause 5', 'rename']);
    expect(readFileSync(target, 'utf8')).toBe('DATA');
  });

  it('does not retry anything on a platform that does not mark', () => {
    const h = harness();
    let marks = 0;
    const result = writeFileAtomic(
      join(h.dir, 'a.docx'),
      'DATA',
      { mark: true, retryDelaysMs: [5] },
      {
        platform: 'linux',
        markWeb: () => {
          marks += 1;
          throw fsError('EBUSY');
        },
      },
    );
    expect(marks).toBe(0);
    expect(result).toEqual({ markFailed: false });
  });
});

describe('what is said when the mark is missing', () => {
  it('names a lock or a refusal for "locked", and the file system for "unsupported"', () => {
    expect(webMarkFailed('locked')).toBe(
      'could not mark the file as coming from the internet (the file is locked, or access to it was denied); it is written without the mark',
    );
    expect(webMarkFailed('unsupported')).toBe(
      'could not mark the file as coming from the internet (the file system keeps no such mark); it is written without the mark',
    );
  });

  const file = (n: number) => ({ path: `C:\\out\\Haus\\Datei ${n}.docx`, fileId: n });
  const named = (n: number) => `"C:\\out\\Haus\\Datei ${n}.docx" (file ${n})`;
  const LOCKED = 'the file is locked, or access to it was denied';
  const MORE = '(all of them are in "unmarked" in the JSON report)';
  const HOW =
    'A later sync does not touch a known file again; to get one again with its mark, run: facilioo documents get <file id> (it writes a copy into the current folder and never replaces a file), then move the copy to where the other one is';

  it('counts the files and lists their paths with the file ids, one line for each reason, with "it" or "they"', () => {
    expect(webMarkFailedFiles([file(1)], 'locked')).toBe(
      `1 file could not be marked as coming from the internet (${LOCKED}); it is written without the mark: ${named(1)}. ${HOW}`,
    );
    expect(webMarkFailedFiles([file(1), file(2), file(3)], 'locked')).toBe(
      `3 files could not be marked as coming from the internet (${LOCKED}); they are written without the mark: ${named(1)}, ${named(2)}, ${named(3)}. ${HOW}`,
    );
  });

  it('suggests no command with a path in it, and no --force: a path pasted into PowerShell or bash in double quotes expands $ and the backtick, and --force would replace the file that the expanded path names', () => {
    const hostile = [
      { path: 'C:\\out\\Haus\\$HOME `whoami` Abrechnung.docx', fileId: 7 },
      { path: 'C:\\out\\Haus\\"$(rm)" x.docx', fileId: 8 },
    ];
    const text = webMarkFailedFiles(hostile, 'locked');
    expect(text).not.toContain('--force');
    expect(text).not.toContain('--out');
    expect(text).not.toContain('<path>');
    expect(text).toContain('run: facilioo documents get <file id> (it writes a copy');
    expect(text).toContain('never replaces a file');
  });

  it('gives no way to get the mark again for a file system that keeps no streams: a new copy would not have one either', () => {
    expect(webMarkFailedFiles([file(1), file(2)], 'unsupported')).toBe(
      `2 files could not be marked as coming from the internet (the file system keeps no such mark); they are written without the mark: ${named(1)}, ${named(2)}`,
    );
  });

  it('lists at most 10 paths, the first ones, and counts the others', () => {
    const files = Array.from({ length: 10 }, (_, i) => file(i + 1));
    const ten = webMarkFailedFiles(files, 'unsupported');
    expect(ten).toMatch(/^10 files could not be marked/);
    expect(ten).not.toContain('more');
    const many = webMarkFailedFiles([...files, file(11), file(12), file(13)], 'locked');
    expect(many).toMatch(/^13 files could not be marked/);
    expect(many).toContain(`${named(10)}, and 3 more ${MORE}. ${HOW}`);
    expect(many).not.toContain(named(11));
    expect(many.match(/\(file \d+\)/g)).toHaveLength(10);
    expect(webMarkFailedFiles([...files, file(11)], 'unsupported')).toMatch(
      /, and 1 more \(all of them are in "unmarked" in the JSON report\)$/,
    );
  });
});

describe.skipIf(process.platform !== 'win32')(
  'the real stream on NTFS (win32 only: the file system of this machine must keep one)',
  () => {
    const stream = (path: string) => readFileSync(webMarkPath(path), 'utf8');
    const hasStream = (path: string) => existsSync(webMarkPath(path));

    it('writes Zone.Identifier with ZoneId=3 and nothing that names a place, and it survives the rename', () => {
      const h = harness();
      const target = join(h.dir, 'a.docx');
      const result = writeFileAtomic(target, 'DATA', { mark: true });
      expect(result).toEqual({ markFailed: false });
      expect(stream(target)).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');
      expect(stream(target)).toBe(WEB_MARK_TEXT);
      expect(stream(target)).not.toMatch(/HostUrl|ReferrerUrl/);
      expect(readFileSync(target, 'utf8')).toBe('DATA'); // the content of the file is the content, not the stream's
      expect(statSync(target).size).toBe(4);
      expect(readdirSync(h.dir)).toEqual(['a.docx']); // no file of the stream's own in the folder
    });

    it('marks the new file that replaces an old one, and leaves nothing of the old one', () => {
      const h = harness();
      const target = join(h.dir, 'a.docx');
      writeFileAtomic(target, 'ONE', { mark: true });
      writeFileAtomic(target, 'TWO', { mark: true });
      expect(readFileSync(target, 'utf8')).toBe('TWO');
      expect(stream(target)).toBe(WEB_MARK_TEXT);
      // a file of another kind that takes the name of a marked one is a new file: it has the streams of the new one, which are none
      writeFileAtomic(target, 'THREE', {});
      expect(readFileSync(target, 'utf8')).toBe('THREE');
      expect(hasStream(target)).toBe(false);
    });

    it('does not mark a file that is not asked for, and does not mark a folder it makes on the way', () => {
      const h = harness();
      const target = join(h.dir, 'sub', 'deeper', 'config.json');
      writeFileAtomic(target, '{}', { mode: 0o600 });
      expect(hasStream(target)).toBe(false);
      expect(hasStream(join(h.dir, 'sub'))).toBe(false);
    });
  },
);

describe('saveDownload and the mark', () => {
  const download = (name: string) => () =>
    Promise.resolve({
      fileId: 9,
      filename: name,
      contentType: 'application/octet-stream',
      typeId: null,
      bytes: new TextEncoder().encode('DATA') as Uint8Array<ArrayBuffer>,
    });

  it.each(['darwin', 'linux'] as const)(
    'marks nothing on %s, whatever the stand-in would do',
    async (platform) => {
      const h = harness();
      const marked: string[] = [];
      const warn = vi.fn();
      const saved = await saveDownload(
        { cwd: h.dir, platform, markWeb: (path) => void marked.push(path) },
        { force: false, folder: h.dir, warn },
        download('Vertrag.docx'),
      );
      expect(marked).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(readFileSync(saved.path, 'utf8')).toBe('DATA');
    },
  );

  it('marks on win32 (the stand-in is told), and says it once when the mark fails, with the file written', async () => {
    const h = harness();
    const warn = vi.fn();
    const saved = await saveDownload(
      {
        cwd: h.dir,
        platform: 'win32',
        markWeb: () => {
          throw new Error('EINVAL');
        },
      },
      { force: false, folder: h.dir, warn },
      download('Vertrag.docx'),
    );
    expect(readFileSync(saved.path, 'utf8')).toBe('DATA');
    expect(warn.mock.calls).toEqual([[webMarkFailed('unsupported')]]);
  });

  describe('when something holds the file', () => {
    afterEach(() => vi.restoreAllMocks());
    // The pauses of a write are real (Atomics.wait): not waited for here, but told.
    const pauses = () => vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
    const lock = () =>
      Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

    it('waits and tries again, writes the mark, and says nothing', async () => {
      const waits = pauses();
      const h = harness();
      const warn = vi.fn();
      let tries = 0;
      const saved = await saveDownload(
        {
          cwd: h.dir,
          platform: 'win32',
          markWeb: () => {
            if ((tries += 1) < 3) throw lock();
          },
        },
        { force: false, folder: h.dir, warn },
        download('Vertrag.docx'),
      );
      expect(tries).toBe(3);
      expect(waits.mock.calls.map((c) => c[3])).toEqual(DOCUMENT_WRITE.retryDelaysMs.slice(0, 2));
      expect(warn).not.toHaveBeenCalled();
      expect(readFileSync(saved.path, 'utf8')).toBe('DATA');
    });

    it('says that the file is locked, after the whole schedule, and has written the file', async () => {
      const waits = pauses();
      const h = harness();
      const warn = vi.fn();
      let tries = 0;
      const saved = await saveDownload(
        {
          cwd: h.dir,
          platform: 'win32',
          markWeb: () => {
            tries += 1;
            throw lock();
          },
        },
        { force: false, folder: h.dir, warn },
        download('Vertrag.docx'),
      );
      expect(tries).toBe(DOCUMENT_WRITE.retryDelaysMs.length + 1);
      expect(waits.mock.calls.map((c) => c[3])).toEqual([...DOCUMENT_WRITE.retryDelaysMs]);
      expect(warn.mock.calls).toEqual([[webMarkFailed('locked')]]);
      expect(readFileSync(saved.path, 'utf8')).toBe('DATA');
    });
  });
});
