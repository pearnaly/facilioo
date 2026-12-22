import { mkdirSync, type Stats, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  FaciliooClient,
  FaciliooError,
  type ErrorCode,
  type ErrorInfo,
  type WriteResult,
} from '@pearnaly/facilioo';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeApi, json, page } from '../../client/test/helpers.js';
import type { InputStream } from '../src/deps.js';
import { CliError, EXIT } from '../src/errors.js';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_TOTAL_BYTES, MAX_TEXT_BYTES } from '../src/files.js';
import { statEntry } from '../src/local-files.js';
import { renderResult, resultExitCode, UNKNOWN_OUTCOME } from '../src/render-writes.js';
import { portalWrites, seedLogin, writePortal } from './fixtures.js';
import { fakeTty, harness, type Harness } from './harness.js';
import { configured, LIVE, seed } from './session-helpers.js';

// The real readFile, unless a test makes it fail the way the file system does.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

// The real statEntry, unless a test says how big a file is without making it.
vi.mock('../src/local-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/local-files.js')>();
  return { ...actual, statEntry: vi.fn(actual.statEntry) };
});

afterEach(() => {
  vi.restoreAllMocks(); // the spies on the client
  vi.mocked(readFile).mockReset(); // back to calling through
  vi.mocked(statEntry).mockReset();
});

/** What a stat of a regular file of this size answers. */
const fileOfSize = (size: number) => ({ isFile: () => true, size }) as unknown as Stats;

/** What Node throws when the file system refuses: an Error with a code. */
const fsError = (code: string) =>
  Object.assign(new Error(`${code}: something about C:\\secret\\place`), { code, syscall: 'open' });

async function setup(fake: FakeApi = writePortal(), stdin?: string | InputStream) {
  const h = harness({ fetch: fake.fetch, ...(stdin !== undefined ? { stdin } : {}) });
  await seedLogin(h);
  return { h, fake };
}

/** Standard input that arrives in these pieces, one data event each. */
const pieces = (...parts: Uint8Array[]) => Readable.from(parts) as InputStream;

const NEW = [
  'inquiries',
  'new',
  '--property',
  '101',
  '--unit',
  '201',
  '--subject',
  'Wasserfleck',
  '--text',
  'Decke im Bad',
];

describe('inquiries new', () => {
  it('prints the plan and sends nothing with --dry-run', async () => {
    const { h, fake } = await setup();
    expect(await h.run(...NEW, '--dry-run')).toBe(0);
    expect(h.out()).toContain('Subject: Wasserfleck');
    expect(h.out()).toContain('POST /api/inquiries {');
    expect(
      h
        .out()
        .trimEnd()
        .endsWith('Dry run: nothing was sent. Run the same command without --dry-run to send it.'),
    ).toBe(true);
    expect(portalWrites(fake)).toEqual([]);
  });

  it('prints the plan as JSON, with attachments but without their bytes', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run('--json', ...NEW, '--attach', 'foto.pdf', '--dry-run')).toBe(0);
    const out = JSON.parse(h.out());
    expect(out.dryRun).toBe(true);
    expect(out).not.toHaveProperty('confirmed');
    expect(out.plan.attachments[0]).toEqual(
      expect.objectContaining({ filename: 'foto.pdf', size: 3 }),
    );
    expect(out.plan.attachments[0].bytes).toBeUndefined();
    expect(portalWrites(fake)).toEqual([]);
  });

  it('sends at once, without a flag, and links the attachment', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(0);
    expect(h.out()).toContain('Done (id 700).');
    expect(h.out()).not.toContain('warning:');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(1);
    expect([...(fake.callsTo('PUT', '/upload/501')[0]?.bytes ?? [])]).toEqual([1, 2, 3]);
  });

  it('prints the result with --json', async () => {
    const { h } = await setup();
    expect(await h.run('--json', ...NEW)).toBe(0);
    const out = JSON.parse(h.out());
    expect(out.dryRun).toBe(false);
    expect(out).not.toHaveProperty('confirmed');
    expect(out.result).toEqual(
      expect.objectContaining({ kind: 'inquiry.create', state: 'done', id: 700 }),
    );
  });

  it('reads the text from stdin with --text -', async () => {
    const { h } = await setup(writePortal(), 'Erste Zeile\nZweite Zeile\n');
    expect(
      await h.run(
        'inquiries',
        'new',
        '--property',
        '101',
        '--subject',
        'Wasserfleck',
        '--text',
        '-',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain('Erste Zeile');
    expect(h.out()).toContain('Zweite Zeile');
  });

  it('exits 5 and names the check when the outcome is unknown', async () => {
    const { h, fake } = await setup(writePortal().on('POST', '/api/inquiries', json(504)));
    expect(await h.run(...NEW)).toBe(5);
    expect(h.out()).toContain('Before trying again, check');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1); // never sent again
  });

  it('exits 5 under --json too, with the state in the result', async () => {
    const { h } = await setup(writePortal().on('POST', '/api/inquiries', json(504)));
    expect(await h.run('--json', ...NEW)).toBe(5);
    expect(JSON.parse(h.out()).result).toEqual(
      expect.objectContaining({ state: 'unknown', check: expect.any(String) }),
    );
  });

  it('exits 3 when the portal refuses, and says it is safe to retry', async () => {
    const { h } = await setup(
      writePortal().on('POST', '/api/inquiries', json(400, { title: 'Validation failed' })),
    );
    expect(await h.run(...NEW)).toBe(3);
    expect(h.out()).toContain('safe to try again');
  });

  it('exits 4 for a missing attachment and for invalid input', async () => {
    const { h, fake } = await setup();
    expect(await h.run(...NEW, '--attach', 'missing.pdf')).toBe(4);
    expect(
      await h.run('inquiries', 'new', '--property', '101', '--subject', ' ', '--text', 'x'),
    ).toBe(4);
    expect(portalWrites(fake)).toEqual([]);
  });

  it('sends nothing, and asks the portal for nothing, when an attachment is not usable', async () => {
    const { h, fake } = await setup();
    mkdirSync(join(h.dir, 'ordner.pdf'));
    expect(await h.run(...NEW, '--attach', 'ordner.pdf')).toBe(4);
    expect(h.err()).toContain('attachment is not a file: ordner.pdf');
    expect(fake.calls).toEqual([]);
  });

  it('reports a file that cannot even be looked at as a local file error, not as "not found"', async () => {
    const { h, fake } = await setup();
    // A path with a NUL byte is refused by the file system call itself, with a code, which is not ENOENT.
    expect(await h.run(...NEW, '--attach', 'foto\0.pdf')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('cannot read');
    expect(h.err()).toContain('ERR_INVALID_ARG_VALUE');
    expect(h.err()).not.toContain('not found');
    expect(h.err()).not.toContain('cannot write');
    expect(fake.calls).toEqual([]);
  });

  it('reports a file that cannot be read as exit 4 with the reason, not as a bug', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    vi.mocked(readFile).mockRejectedValueOnce(fsError('EBUSY'));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('cannot read');
    expect(h.err()).toContain('foto.pdf');
    expect(h.err()).toContain('EBUSY');
    expect(h.err()).not.toContain('cannot write');
    expect(h.err()).toContain('close the file in other programs and try again');
    expect(h.err()).not.toContain('secret');
    expect(portalWrites(fake)).toEqual([]);
  });
});

describe('attachments', () => {
  it('refuses a file above the limit, naming it, its size and the limit, before reading it', async () => {
    const { h, fake } = await setup();
    vi.mocked(statEntry).mockReturnValueOnce(fileOfSize(MAX_ATTACHMENT_BYTES + 1));
    expect(await h.run(...NEW, '--attach', 'gross.pdf')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('gross.pdf');
    expect(h.err()).toContain('100.1 MiB');
    expect(h.err()).toContain('the limit is 100 MiB');
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it('takes a file of exactly the limit', async () => {
    const { h, fake } = await setup();
    vi.mocked(statEntry).mockReturnValueOnce(fileOfSize(MAX_ATTACHMENT_BYTES));
    vi.mocked(readFile).mockResolvedValueOnce(Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'genau.pdf', '--dry-run')).toBe(0);
    expect(h.out()).toContain('Attachment: genau.pdf');
    expect(portalWrites(fake)).toEqual([]);
  });

  describe('in total', () => {
    const MIB = 1024 * 1024;
    /** What readFile answers for a file that is as large as this, without making one. */
    const bytesOf = (size: number) => ({ byteLength: size }) as unknown as Buffer<ArrayBuffer>;
    const stat = (...sizes: number[]) => {
      for (const size of sizes) vi.mocked(statEntry).mockReturnValueOnce(fileOfSize(size * MIB));
    };
    const attach = (...names: string[]) => names.flatMap((n) => ['--attach', n]);

    it('has a limit above that of one file', () => {
      expect(MAX_ATTACHMENTS_TOTAL_BYTES).toBe(200 * MIB);
    });

    it('refuses files that are too large together, naming the total and the limit, before reading any', async () => {
      const { h, fake } = await setup();
      stat(90, 90, 90);
      expect(await h.run(...NEW, ...attach('a.pdf', 'b.pdf', 'c.pdf'))).toBe(EXIT.USAGE);
      expect(h.err()).toContain('270.0 MiB');
      expect(h.err()).toContain('the limit is 200 MiB');
      expect(vi.mocked(readFile)).not.toHaveBeenCalled();
      expect(fake.calls).toEqual([]);
    });

    it('takes files that are exactly the limit together', async () => {
      const { h } = await setup();
      stat(100, 100);
      vi.mocked(readFile)
        .mockResolvedValueOnce(Buffer.from([1, 2, 3]))
        .mockResolvedValueOnce(Buffer.from([4, 5]));
      expect(await h.run(...NEW, ...attach('a.pdf', 'b.pdf'), '--dry-run')).toBe(0);
      expect(h.out()).toContain('Attachment: a.pdf');
      expect(h.out()).toContain('Attachment: b.pdf');
    });

    it('refuses a file that has grown past the limit between the stat and the read, with the message for one file', async () => {
      const { h, fake } = await setup();
      stat(1);
      vi.mocked(readFile).mockResolvedValueOnce(bytesOf(MAX_ATTACHMENT_BYTES + 1));
      expect(await h.run(...NEW, ...attach('waechst.pdf'))).toBe(EXIT.USAGE);
      expect(h.err()).toContain(
        'attachment waechst.pdf is too large: 100.1 MiB, and the limit is 100 MiB',
      );
      expect(fake.calls).toEqual([]);
    });

    it('counts what was read, not what the stat said, and stops reading when the total is over', async () => {
      const { h, fake } = await setup();
      stat(60, 60, 60); // 180 MiB by the stat
      vi.mocked(readFile)
        .mockResolvedValueOnce(bytesOf(60 * MIB))
        .mockResolvedValueOnce(bytesOf(100 * MIB)); // 220 MiB read
      expect(await h.run(...NEW, ...attach('a.pdf', 'b.pdf', 'c.pdf'))).toBe(EXIT.USAGE);
      expect(h.err()).toContain('220.0 MiB');
      expect(h.err()).toContain('the limit is 200 MiB');
      expect(vi.mocked(readFile)).toHaveBeenCalledTimes(2); // c.pdf was not read
      expect(fake.calls).toEqual([]);
    });
  });

  it('refuses the same file twice, also under another spelling of its path, before asking the portal anything', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf', '--attach', './foto.pdf')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('attached twice');
    expect(h.err()).toContain('./foto.pdf');
    expect(fake.calls).toEqual([]);
  });

  it('counts Windows paths that differ only in case as the same file', async () => {
    const { h, fake } = await setup(); // the harness is a win32 machine
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf', '--attach', 'FOTO.PDF')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('attached twice');
    expect(fake.calls).toEqual([]);
  });

  it('takes two different files', async () => {
    const { h } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    writeFileSync(join(h.dir, 'zweites.pdf'), Buffer.from([4, 5]));
    expect(
      await h.run(...NEW, '--attach', 'foto.pdf', '--attach', 'zweites.pdf', '--dry-run'),
    ).toBe(0);
    expect(h.out()).toContain('Attachment: foto.pdf');
    expect(h.out()).toContain('Attachment: zweites.pdf');
  });
});

describe('--text -', () => {
  it('is refused at a terminal, where nobody has piped anything in', async () => {
    const { h, fake } = await setup(writePortal(), fakeTty());
    expect(await h.run(...NEW.slice(0, -2), '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('pipe the text in, or pass --text <text>');
    expect(fake.calls).toEqual([]);
  });

  it('does not matter at a terminal when the text is given', async () => {
    const { h } = await setup(writePortal(), fakeTty());
    expect(await h.run(...NEW, '--dry-run')).toBe(0);
  });

  it('is exit 4 with the code when stdin fails to be read', async () => {
    const failing = new Readable({
      read() {
        this.push(Buffer.from('Anfang'));
        this.destroy(
          Object.assign(new Error('read EIO: something about C:\\secret\\place'), { code: 'EIO' }),
        );
      },
    }) as InputStream;
    const { h, fake } = await setup(writePortal(), failing);
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('cannot read the text from stdin: EIO');
    expect(h.err()).not.toContain('secret');
    expect(portalWrites(fake)).toEqual([]);
  });

  it('lets an error without a code, and an error of the CLI, through as they are', async () => {
    const failing = (error: Error) =>
      new Readable({
        read() {
          this.destroy(error);
        },
      }) as InputStream;
    const bug = await setup(writePortal(), failing(new TypeError('our own mistake')));
    expect(await bug.h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.BUG);
    const cli = await setup(
      writePortal(),
      failing(new CliError('a message of our own', EXIT.UNREACHABLE)),
    );
    expect(await cli.h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.UNREACHABLE);
    expect(cli.h.err()).toContain('a message of our own');
  });

  it('says that it is too long before it says that it is not UTF-8, without decoding what it refuses', async () => {
    const { h } = await setup(
      writePortal(),
      pieces(Buffer.alloc(MAX_TEXT_BYTES, 0x61), Uint8Array.of(0xff)),
    );
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('1 MiB');
    expect(h.err()).not.toContain('UTF-8');
  });

  it('decodes a character that arrives in two pieces', async () => {
    // "Wärme": the ä is the bytes 0xC3 0xA4, one in each piece.
    const { h } = await setup(
      writePortal(),
      pieces(Uint8Array.of(0x57, 0xc3), Uint8Array.of(0xa4, 0x72, 0x6d, 0x65)),
    );
    expect(
      await h.run(
        'inquiries',
        'new',
        '--property',
        '101',
        '--subject',
        'Heizung',
        '--text',
        '-',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain('Text: Wärme');
    expect(h.out()).not.toContain('\ufffd');
  });

  it('takes a text of exactly the limit, and drops a byte order mark', async () => {
    const half = Buffer.alloc(MAX_TEXT_BYTES / 2, 0x61);
    const { h } = await setup(
      writePortal(),
      pieces(Uint8Array.of(0xef, 0xbb, 0xbf), half.subarray(3), half),
    );
    expect(
      await h.run(
        'inquiries',
        'new',
        '--property',
        '101',
        '--subject',
        'Lang',
        '--text',
        '-',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain(`Text: ${'a'.repeat(300)}…`);
    expect(h.out()).not.toContain('\ufeff');
  });

  it('refuses more than 1 MiB with exit 4 and stops reading', async () => {
    let pulled = 0;
    async function* endless() {
      for (let i = 0; i < 100; i++) {
        pulled += 1;
        yield Buffer.alloc(256 * 1024, 0x61);
      }
    }
    const { h, fake } = await setup(writePortal(), Readable.from(endless()) as InputStream);
    expect(
      await h.run('inquiries', 'new', '--property', '101', '--subject', 'Lang', '--text', '-'),
    ).toBe(EXIT.USAGE);
    expect(h.err()).toContain('1 MiB');
    expect(pulled).toBeLessThan(10);
    expect(fake.calls).toEqual([]);
  });

  it('refuses one byte more than the limit', async () => {
    const { h } = await setup(
      writePortal(),
      pieces(Buffer.alloc(MAX_TEXT_BYTES, 0x61), Uint8Array.of(0x61)),
    );
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('1 MiB');
  });

  it('refuses text that is not UTF-8 instead of sending replacement characters', async () => {
    const { h, fake } = await setup(
      writePortal(),
      pieces(Uint8Array.of(0x47, 0x72, 0xfc, 0xdf, 0x65)),
    ); // "Grüße" in Windows-1252
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('UTF-8');
    expect(portalWrites(fake)).toEqual([]);
  });

  it('is exit 4 when stdin holds nothing', async () => {
    const { h } = await setup(writePortal(), '');
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
  });
});

describe('processes reply', () => {
  it('prints the plan of a reply with --dry-run', async () => {
    const { h, fake } = await setup();
    expect(await h.run('processes', 'reply', '40', '--text', 'Danke!', '--dry-run')).toBe(0);
    expect(h.out()).toContain(
      'POST /api/process-feeds {"processId":40,"typeId":1,"sourceId":5,"text":"Danke!"}',
    );
    expect(portalWrites(fake)).toEqual([]);
  });

  it('sends the reply at once, without a flag', async () => {
    const { h, fake } = await setup();
    expect(await h.run('processes', 'reply', '40', '--text', 'Danke!')).toBe(0);
    expect(h.out()).toContain('Done (id 80).');
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
  });

  it('sends a reply with an attachment at once, and links the file', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(
      await h.run('processes', 'reply', '40', '--text', 'Danke!', '--attach', 'foto.pdf'),
    ).toBe(0);
    expect(h.out()).toContain('Done (id 80).');
    expect(h.out()).not.toContain('warning:');
    expect(fake.callsTo('PUT', '/api/process-feeds/80/attachments/501')).toHaveLength(1);
  });
});

describe('conferences attend and vote', () => {
  it('needs exactly one attendance choice', async () => {
    const { h, fake } = await setup();
    expect(await h.run('conferences', 'attend', '30')).toBe(4);
    expect(await h.run('conferences', 'attend', '30', '--online', '--none')).toBe(4);
    expect(fake.calls).toEqual([]);
  });

  it('prints an attendance with --dry-run, and then sends it without', async () => {
    const { h, fake } = await setup();
    expect(await h.run('conferences', 'attend', '30', '--online', '--dry-run')).toBe(0);
    expect(h.out()).toContain('PUT /api/conferences/30/attendances/55 {"type":1}');
    expect(portalWrites(fake)).toEqual([]);
    fake.on('GET', '/api/conferences/30/attendances/55', { id: 1, type: 1 });
    expect(await h.run('conferences', 'attend', '30', '--online')).toBe(0);
    expect(fake.callsTo('PUT', '/api/conferences/30/attendances/55')).toHaveLength(1);
  });

  it('prints a vote for an option with --dry-run, and refuses the same choice given twice', async () => {
    const { h, fake } = await setup();
    expect(
      await h.run('conferences', 'vote', '30', '--resolution', '61', '--option', '71', '--dry-run'),
    ).toBe(0);
    expect(h.out()).toContain('option "Angebot A"');
    h.reset();
    // The last one would win in silence, and a vote is sent without a question.
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--choice',
        'no',
      ),
    ).toBe(4);
    expect(h.err()).toContain('more than once');
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--option',
        '71',
        '--option',
        '72',
      ),
    ).toBe(4);
    expect(portalWrites(fake)).toEqual([]);
  });

  it('needs exactly one of --choice and --option, and refuses a choice that is none of yes, no, abstain', async () => {
    const { h, fake } = await setup();
    expect(await h.run('conferences', 'vote', '30', '--resolution', '61')).toBe(4);
    expect(h.err()).toContain('choose exactly one of --choice yes|no|abstain and --option <id>');
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--option',
        '71',
      ),
    ).toBe(4);
    for (const wrong of ['maybe', 'Yes', 'ja', '']) {
      expect(
        await h.run('conferences', 'vote', '30', '--resolution', '61', '--choice', wrong),
        wrong,
      ).toBe(4);
    }
    expect(fake.calls).toEqual([]);
  });

  it('prints a vote without sending it with --dry-run, and sends it without', async () => {
    const { h, fake } = await setup();
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain('POST /api/conference-votes {');
    // The dry run says that the vote may not count in the meeting, and where facilioo says so.
    expect(h.out()).toContain('may not count in the meeting');
    expect(h.out()).toContain('https://developers.facilioo.de/docs/conferences');
    expect(portalWrites(fake)).toEqual([]);
    expect(await h.run('conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes')).toBe(
      0,
    );
    expect(h.out()).toContain('Done (id 95).');
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it('does not guess between two open voting sessions, and takes the one named with --session', async () => {
    const open = (id: number) => ({
      id,
      resolutionId: 61,
      startedAt: '2027-03-01T18:30:00Z',
      isRegularVotingSession: true,
    });
    const { h, fake } = await setup(
      writePortal().on('GET', '/api/resolutions/61/voting-sessions', page([open(81), open(91)])),
    );
    // Without --session the vote is refused, before anything is sent, and the refusal names the flag.
    expect(await h.run('conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes')).toBe(
      4,
    );
    expect(h.err()).toContain('81, 91');
    expect(h.err()).toContain('--session');
    expect(portalWrites(fake)).toEqual([]);
    expect(h.out()).toBe('');
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--session',
        '81',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain('"votingSessionId":81');
    expect(portalWrites(fake)).toEqual([]);

    // Sent, the body carries the session too.
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--session',
        '81',
      ),
    ).toBe(0);
    expect(fake.callsTo('POST', '/api/conference-votes')[0]?.body).toEqual(
      expect.objectContaining({ votingSessionId: 81 }),
    );
  });

  it.each([
    ['--choice yes', ['--choice', 'yes'], 1, 'Decision: yes'],
    ['--choice no', ['--choice', 'no'], 2, 'Decision: no'],
    ['--choice abstain', ['--choice', 'abstain'], 0, 'Decision: abstain'],
    ['--option 71', ['--option', '71'], 3, 'Decision: option "Angebot A"'],
  ])(
    'puts %s into the request as decision %i, and says so in the summary (--dry-run)',
    async (_flag, choice, decision, line) => {
      const { h, fake } = await setup();
      expect(
        await h.run('conferences', 'vote', '30', '--resolution', '61', ...choice, '--dry-run'),
      ).toBe(0);
      expect(h.out()).toContain(line);
      const request = h
        .out()
        .split('\n')
        .find((l) => l.includes('POST /api/conference-votes '));
      const body = JSON.parse(request?.slice(request.indexOf('{')) ?? 'null') as Record<
        string,
        unknown
      >;
      expect(body).toEqual({
        type: 2,
        votingSessionId: 91,
        decision,
        ownerId: 55,
        votedById: 55,
        ...(choice[0] === '--option' ? { resolutionOptionId: 71 } : {}),
      });
      expect(portalWrites(fake)).toEqual([]);
    },
  );

  it('sends the same decision without --dry-run', async () => {
    for (const [choice, decision] of [
      ['yes', 1],
      ['no', 2],
      ['abstain', 0],
    ] as const) {
      // A portal that holds the vote it was sent, so that the read-back agrees with it.
      let held: object = {};
      const { h, fake } = await setup(
        writePortal()
          .on('POST', '/api/conference-votes', (_req, body) =>
            json(200, { id: 95, ...(held = body as object) }),
          )
          .on('GET', '/api/conference-votes/95', () => json(200, { id: 95, ...held })),
      );
      expect(
        await h.run('conferences', 'vote', '30', '--resolution', '61', '--choice', choice),
        choice,
      ).toBe(0);
      expect(fake.callsTo('POST', '/api/conference-votes')[0]?.body, choice).toEqual(
        expect.objectContaining({ decision }),
      );
    }
  });

  it('says in a dry run how to vote in exactly the session it picked, when it picked one', async () => {
    const { h } = await setup();
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).toContain('Dry run: nothing was sent.');
    expect(h.out().trimEnd().split('\n').at(-1)).toBe(
      'hint: the plan took voting session 91; to vote in exactly this session, add --session 91 to the command you send',
    );
    expect(h.out()).not.toContain('--confirm');
  });

  it('gives no such hint when the session was named, when it is sent, or for another write', async () => {
    const open = (id: number) => ({
      id,
      resolutionId: 61,
      startedAt: '2027-03-01T18:30:00Z',
      isRegularVotingSession: true,
    });
    const { h } = await setup(
      writePortal().on('GET', '/api/resolutions/61/voting-sessions', page([open(81), open(91)])),
    );
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--session',
        '81',
        '--dry-run',
      ),
    ).toBe(0);
    expect(h.out()).not.toContain('to vote in exactly');
    h.reset();
    const plain = await setup();
    expect(
      await plain.h.run('conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes'),
    ).toBe(0);
    expect(plain.h.out()).not.toContain('to vote in exactly');
    plain.h.reset();
    expect(await plain.h.run('conferences', 'attend', '30', '--online', '--dry-run')).toBe(0);
    expect(plain.h.out()).not.toContain('to vote in exactly');
  });

  it('keeps the JSON of a dry run free of the hint', async () => {
    const { h } = await setup();
    expect(
      await h.run(
        '--json',
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--dry-run',
      ),
    ).toBe(0);
    // the hint is no key of it; the profile and the portal are (item 8)
    expect(JSON.parse(h.out())).toEqual({
      dryRun: true,
      profile: 'home',
      portal: 'api.facilioo.de',
      plan: expect.any(Object),
    });
  });

  it('refuses a session id that is not a whole number', async () => {
    const { h, fake } = await setup();
    expect(
      await h.run(
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--session',
        'x1',
      ),
    ).toBe(4);
    expect(fake.calls).toEqual([]);
  });
});

describe('a write whose execute rejects', () => {
  const VOTE = ['conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes'];

  it('is reported as an unknown outcome with exit 5, without the original message', async () => {
    const { h, fake } = await setup();
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(
      new TypeError('boom at C:\\secret\\place'),
    );
    expect(await h.run(...VOTE)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain(
      'error: the outcome is unknown: check in the portal before trying again',
    );
    expect(h.err()).not.toContain('boom');
    expect(h.err()).not.toContain('secret');
    expect(portalWrites(fake)).toEqual([]);
  });

  it('shows the original message under FACILIOO_DEBUG', async () => {
    const { h } = await setup();
    h.deps.env.FACILIOO_DEBUG = '1';
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(new TypeError('boom'));
    expect(await h.run(...VOTE)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain('the outcome is unknown');
    expect(h.err()).toContain('boom');
  });

  it('is unknown for an error of the client that is no refusal before sending, and for a thing thrown that is no error', async () => {
    for (const thrown of [
      new FaciliooError('NETWORK', 'no response'),
      new CliError('keychain', EXIT.BUG),
      'text',
    ]) {
      const { h } = await setup();
      vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(thrown);
      expect(await h.run(...VOTE), String(thrown)).toBe(EXIT.WRITE_UNKNOWN);
      expect(h.err()).toContain('the outcome is unknown');
    }
  });

  it('also writes the unknown outcome as JSON to stdout under --json, so that a script sees the state', async () => {
    const { h } = await setup();
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(
      new TypeError('boom at C:\\secret\\place'),
    );
    expect(await h.run('--json', ...VOTE)).toBe(EXIT.WRITE_UNKNOWN);
    const out = JSON.parse(h.out());
    expect(out).toEqual({
      dryRun: false,
      profile: 'home',
      portal: 'api.facilioo.de',
      plan: expect.objectContaining({ kind: 'conference.vote', requests: expect.any(Array) }),
      result: {
        kind: 'conference.vote',
        state: 'unknown',
        warnings: [],
        check: UNKNOWN_OUTCOME.check,
        error: { code: UNKNOWN_OUTCOME.code, message: UNKNOWN_OUTCOME.message },
      },
    });
    expect(h.out()).not.toContain('boom');
    expect(h.err()).toContain(
      'error: the outcome is unknown: check in the portal before trying again',
    );
  });

  it('writes nothing to stdout in text mode, and nothing for INVALID_INPUT under --json', async () => {
    const { h } = await setup();
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(new TypeError('boom'));
    expect(await h.run(...VOTE)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.out()).toBe('');
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(
      new FaciliooError('INVALID_INPUT', 'not a write plan'),
    );
    expect(await h.run('--json', ...VOTE)).toBe(EXIT.USAGE);
    expect(h.out()).toBe('');
  });

  it('keeps INVALID_INPUT, which is a refusal before anything was sent, as it is', async () => {
    const { h } = await setup();
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(
      new FaciliooError('INVALID_INPUT', 'not a write plan'),
    );
    expect(await h.run(...VOTE)).toBe(EXIT.USAGE);
    expect(h.err()).toContain('not a write plan');
    expect(h.err()).not.toContain('the outcome is unknown');
  });
});

describe('dry runs', () => {
  it('never send a request that changes something, whichever command', async () => {
    const { h, fake } = await setup();
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    const dry = [
      [...NEW, '--attach', 'foto.pdf'],
      ['processes', 'reply', '40', '--text', 'Danke!', '--attach', 'foto.pdf'],
      ['conferences', 'attend', '30', '--represented'],
      ['conferences', 'vote', '30', '--resolution', '61', '--choice', 'abstain'],
    ];
    for (const args of dry) {
      expect(await h.run(...args, '--dry-run'), args.join(' ')).toBe(0);
      expect(h.out(), args.join(' ')).toContain('Dry run: nothing was sent.');
      h.reset();
    }
    // Looking things up is all that happened.
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(portalWrites(fake)).toEqual([]);
  });
});

const DRY_RUN_LINE =
  'Dry run: nothing was sent. Run the same command without --dry-run to send it.';

/** A portal that also answers the read-back of an attendance once it has been set. */
function sendPortal(): FakeApi {
  let set = false;
  return writePortal()
    .on('PUT', '/api/conferences/30/attendances/55', () => {
      set = true;
      return json(200, { id: 1, type: 1 });
    })
    .on('GET', '/api/conferences/30/attendances/55', () =>
      set ? json(200, { id: 1, type: 1 }) : json(404),
    );
}

/** A portal whose feed answers with the text it was sent, as the real one does. */
function echoingPortal(): FakeApi {
  let text = '';
  return sendPortal()
    .on('POST', '/api/process-feeds', (_req, body) => {
      text = String((body as { text?: unknown }).text);
      return json(200, { id: 80, processId: 40, text });
    })
    .on('GET', '/api/process-feeds/80', () => json(200, { id: 80, processId: 40, text }));
}

/** The four commands that write: valid arguments, and the one request that changes something. */
const WRITE_COMMANDS = [
  { name: 'inquiries new', args: NEW, write: 'POST /api/inquiries' },
  {
    name: 'processes reply',
    args: ['processes', 'reply', '40', '--text', 'Danke!'],
    write: 'POST /api/process-feeds',
  },
  {
    name: 'conferences attend',
    args: ['conferences', 'attend', '30', '--online'],
    write: 'PUT /api/conferences/30/attendances/55',
  },
  {
    name: 'conferences vote',
    args: ['conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes'],
    write: 'POST /api/conference-votes',
  },
] as const;

const writesOf = (fake: FakeApi) => portalWrites(fake).map((c) => `${c.method} ${c.url.pathname}`);

describe.each(WRITE_COMMANDS)('$name sends by default', ({ args, write }) => {
  it('sends exactly one write, without a flag and without a question', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...args)).toBe(0);
    expect(writesOf(fake)).toEqual([write]);
    expect(h.out()).toMatch(/\nDone( \(id \d+\))?\.\n$/);
    expect(h.out()).not.toContain('Dry run');
  });

  it('sends nothing with --dry-run, and says so', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...args, '--dry-run')).toBe(0);
    expect(writesOf(fake)).toEqual([]);
    expect(h.out()).toContain(write);
    expect(h.out()).toContain(DRY_RUN_LINE);
    expect(h.out()).not.toContain('Done');
    expect(h.out()).not.toContain('--confirm');
  });

  it('takes --dry-run before the other options too', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(args[0], args[1], '--dry-run', ...args.slice(2))).toBe(0);
    expect(writesOf(fake)).toEqual([]);
  });

  it('prints a dry run as {"dryRun": true, "profile", "portal", "plan"} and a sent write with the "result" too', async () => {
    const dry = await setup(sendPortal());
    expect(await dry.h.run('--json', ...args, '--dry-run')).toBe(0);
    // item 8: the profile and the portal are named, so that a wrong profile is noticed
    expect(Object.keys(JSON.parse(dry.h.out())).sort()).toEqual([
      'dryRun',
      'plan',
      'portal',
      'profile',
    ]);
    expect(JSON.parse(dry.h.out()).dryRun).toBe(true);
    const sent = await setup(sendPortal());
    expect(await sent.h.run('--json', ...args)).toBe(0);
    const out = JSON.parse(sent.h.out());
    expect(Object.keys(out).sort()).toEqual(['dryRun', 'plan', 'portal', 'profile', 'result']);
    expect(out.dryRun).toBe(false);
    expect(out.result.state).toBe('done');
  });

  it.each(['--confirm', '--dryrun', '--dry-rum', '--dry_run', '--no-dry-run', '--dry-run=false'])(
    'refuses %s as an unknown option with exit 4, before any request, so that it never falls through to sending',
    async (flag) => {
      const fake = sendPortal();
      const { h } = await setup(fake);
      expect(await h.run(...args, flag), flag).toBe(EXIT.USAGE);
      expect(h.err(), flag).toMatch(/^error: (unknown option|option .* does not take)/m);
      expect(fake.calls, flag).toEqual([]);
      expect(h.out(), flag).toBe('');
    },
  );

  it('refuses an unknown option in front of the command too', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run('--dryrun', ...args)).toBe(EXIT.USAGE);
    expect(fake.calls).toEqual([]);
  });

  it('says in --help that it sends, and names --dry-run', async () => {
    const { h, fake } = await setup(sendPortal());
    expect(await h.run(...args.slice(0, 2), '--help')).toBe(0);
    expect(h.out()).toMatch(/sends? /i);
    expect(h.out()).toContain('--dry-run');
    expect(h.out()).not.toContain('--confirm');
    expect(h.out()).not.toMatch(/dry run unless/i);
    expect(fake.calls).toEqual([]);
  });

  it('exits 3 when the portal refuses it, and 5 when it cannot tell', async () => {
    const [method, path] = write.split(' ') as [string, string];
    const refusing = sendPortal().on(method, path, json(400, { title: 'Nein' }));
    const refused = await setup(refusing);
    expect(await refused.h.run(...args)).toBe(EXIT.REFUSED);
    expect(refused.h.out()).toContain('safe to try again');
    expect(writesOf(refusing)).toEqual([write]); // asked once
    const timingOut = sendPortal().on(method, path, json(504));
    const unclear = await setup(timingOut);
    expect(await unclear.h.run(...args)).toBe(EXIT.WRITE_UNKNOWN);
    expect(unclear.h.out()).toContain('Before trying again, check');
    expect(writesOf(timingOut)).toEqual([write]); // and never sent again after the 504
  });
});

describe('an option that is given twice', () => {
  it.each([
    [
      [
        'inquiries',
        'new',
        '--property',
        '101',
        '--property',
        '102',
        '--subject',
        'S',
        '--text',
        'T',
      ],
    ],
    [['inquiries', 'new', '--property', '101', '--subject', 'S', '--subject', 'T', '--text', 'T']],
    [
      [
        'inquiries',
        'new',
        '--property',
        '101',
        '--unit',
        '201',
        '--unit',
        '202',
        '--subject',
        'S',
        '--text',
        'T',
      ],
    ],
    [
      [
        'inquiries',
        'new',
        '--property',
        '101',
        '--category',
        '1',
        '--category',
        '2',
        '--subject',
        'S',
        '--text',
        'T',
      ],
    ],
    [['processes', 'reply', '40', '--text', 'A', '--text', 'B']],
    [['conferences', 'vote', '30', '--resolution', '61', '--option', '71', '--option', '72']],
    [['conferences', 'vote', '30', '--resolution', '61', '--resolution', '62', '--choice', 'yes']],
    [
      [
        'conferences',
        'vote',
        '30',
        '--resolution',
        '61',
        '--choice',
        'yes',
        '--session',
        '1',
        '--session',
        '2',
      ],
    ],
  ])('is refused, because the last one would win in silence: %j', async (args) => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...args)).toBe(EXIT.USAGE);
    expect(h.err()).toContain('more than once');
    expect(fake.calls).toEqual([]);
  });

  it('is allowed for --attach, which is meant to be repeated', async () => {
    const { h } = await setup(sendPortal());
    writeFileSync(join(h.dir, 'a.pdf'), Buffer.from([1]));
    writeFileSync(join(h.dir, 'b.pdf'), Buffer.from([2]));
    expect(await h.run(...NEW, '--attach', 'a.pdf', '--attach', 'b.pdf', '--dry-run')).toBe(0);
  });
});

describe('a value that is really the next flag', () => {
  // A shell can drop an empty argument (Windows PowerShell 5.1 does), and then the next flag is taken as the value.
  const REPLY = ['processes', 'reply', '40'];
  const INQUIRY = ['inquiries', 'new', '--property', '101'];
  const VOTE = ['conferences', 'vote', '30', '--resolution', '61'];

  const SWALLOWED: [string, string[], string][] = [
    ['--text --dry-run', [...REPLY, '--text', '--dry-run'], 'text'],
    ['--text --help', [...REPLY, '--text', '--help'], 'text'],
    ['--text -h', [...REPLY, '--text', '-h'], 'text'],
    ['--text --json', [...REPLY, '--text', '--json'], 'text'],
    ['--text --', [...REPLY, '--text', '--'], 'text'],
    ['--text=--dry-run', [...REPLY, '--text=--dry-run'], 'text'],
    ['--text=--help', [...REPLY, '--text=--help'], 'text'],
    ['--text=-h', [...REPLY, '--text=-h'], 'text'],
    [
      '--text --dry-run in front of --attach',
      [...REPLY, '--text', '--dry-run', '--attach', 'a.pdf'],
      'text',
    ],
    [
      'inquiries new --text --dry-run',
      [...INQUIRY, '--subject', 'S', '--text', '--dry-run'],
      'text',
    ],
    ['inquiries new --text=--dry-run', [...INQUIRY, '--subject', 'S', '--text=--dry-run'], 'text'],
    ['--subject --dry-run', [...INQUIRY, '--subject', '--dry-run', '--text', 'T'], 'subject'],
    ['--subject --help', [...INQUIRY, '--subject', '--help', '--text', 'T'], 'subject'],
    ['--subject -h', [...INQUIRY, '--subject', '-h', '--text', 'T'], 'subject'],
    ['--subject=--dry-run', [...INQUIRY, '--subject=--dry-run', '--text', 'T'], 'subject'],
    ['--subject --json', [...INQUIRY, '--subject', '--json', '--text', 'T'], 'subject'],
    [
      '--attach --dry-run',
      [...INQUIRY, '--subject', 'S', '--text', 'T', '--attach', '--dry-run'],
      'file',
    ],
    [
      '--attach=--dry-run',
      [...INQUIRY, '--subject', 'S', '--text', 'T', '--attach=--dry-run'],
      'file',
    ],
    [
      '--attach --help',
      [...INQUIRY, '--subject', 'S', '--text', 'T', '--attach', '--help'],
      'file',
    ],
    ['--attach -h', [...INQUIRY, '--subject', 'S', '--text', 'T', '--attach', '-h'], 'file'],
    ['reply --attach --dry-run', [...REPLY, '--text', 'T', '--attach', '--dry-run'], 'file'],
    // An autocorrected "--" is an em dash or an en dash: "—dry-run" is "--dry-run" typed in a word processor.
    ['--text —dry-run', [...REPLY, '--text', '\u2014dry-run'], 'text'],
    ['--text –dry-run', [...REPLY, '--text', '\u2013dry-run'], 'text'],
    ['--text=—dry-run', [...REPLY, '--text=\u2014dry-run'], 'text'],
    ['--text —help', [...REPLY, '--text', '\u2014help'], 'text'],
    ['--subject —dry-run', [...INQUIRY, '--subject', '\u2014dry-run', '--text', 'T'], 'subject'],
    ['--subject –dry-run', [...INQUIRY, '--subject', '\u2013dry-run', '--text', 'T'], 'subject'],
    [
      '--attach —dry-run',
      [...INQUIRY, '--subject', 'S', '--text', 'T', '--attach', '\u2014dry-run'],
      'file',
    ],
    // Only --text reads stdin: a subject of "-" is a missing subject.
    ['--subject -', [...INQUIRY, '--subject', '-', '--text', 'T'], 'subject'],
  ];

  it.each(SWALLOWED)(
    '%s is refused with exit 4, before any request, and prints nothing else',
    async (_label, args, what) => {
      const fake = sendPortal();
      const { h } = await setup(fake);
      expect(await h.run(...args)).toBe(EXIT.USAGE);
      expect(fake.calls).toEqual([]);
      expect(h.out()).toBe('');
      expect(h.err()).toMatch(/seems to be missing|argument missing/);
      if (what === 'text' && !args.includes('--json')) expect(h.err()).toContain('--text -');
      if (what === 'subject') expect(h.err()).not.toContain('--text -'); // only --text reads stdin
      if (what === 'file') expect(h.err()).toContain('./');
    },
  );

  it('refuses a file whose name starts like an option, and attaches it when it is given as ./name', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    writeFileSync(join(h.dir, '--foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...REPLY, '--text', 'T', '--attach', '--foto.pdf')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('seems to be missing');
    expect(fake.calls).toEqual([]);
    expect(await h.run(...REPLY, '--text', 'T', '--attach', './--foto.pdf', '--dry-run')).toBe(0);
    expect(h.out()).toContain('--foto.pdf');
    expect(portalWrites(fake)).toEqual([]);
  });

  it('refuses a missing file called "--dry-run" as well', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...REPLY, '--text', 'T', '--attach', '--dry-run')).toBe(EXIT.USAGE);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['a dash and a space', '- Punkt 1'],
    ['a minus sign', '-5 Grad'],
    ['one dash and a letter', '-x'],
    ['a dash in the middle', 'Punkt -- Strich'],
    ['an em dash and a space', '\u2014 Punkt 1'],
    ['an en dash and a space', '\u2013 Punkt 1'],
    ['an en dash and a digit', '\u20135 Grad'],
    ['an em dash on its own', '\u2014'],
  ])('takes a text that starts with %s', async (_label, text) => {
    const fake = echoingPortal();
    const { h } = await setup(fake);
    expect(await h.run(...REPLY, '--text', text, '--dry-run')).toBe(0);
    expect(h.out()).toContain(text);
    expect(await h.run(...INQUIRY, '--subject', text, '--text', 'T', '--dry-run')).toBe(0);
    expect(portalWrites(fake)).toEqual([]);
    // and sends it
    expect(await h.run(...REPLY, '--text', text)).toBe(0);
    expect(fake.callsTo('POST', '/api/process-feeds')[0]?.body).toEqual(
      expect.objectContaining({ text }),
    );
  });

  it('does not limit a text that comes from stdin, whatever it starts with', async () => {
    for (const piped of ['--dry-run', '-h', '--help\nzweite Zeile', '--text']) {
      const fake = echoingPortal();
      const { h } = await setup(fake, piped);
      expect(await h.run(...REPLY, '--text', '-'), piped).toBe(0);
      expect(fake.callsTo('POST', '/api/process-feeds')[0]?.body, piped).toEqual(
        expect.objectContaining({ text: piped }),
      );
    }
  });

  it.each([
    [
      '--property',
      [...['inquiries', 'new'], '--property', '--dry-run', '--subject', 'S', '--text', 'T'],
    ],
    ['--unit', [...INQUIRY, '--unit', '--dry-run', '--subject', 'S', '--text', 'T']],
    ['--category', [...INQUIRY, '--category', '--dry-run', '--subject', 'S', '--text', 'T']],
    ['--resolution', ['conferences', 'vote', '30', '--resolution', '--dry-run', '--choice', 'yes']],
    ['--choice', [...VOTE, '--choice', '--dry-run']],
    ['--option', [...VOTE, '--option', '--dry-run']],
    ['--session', [...VOTE, '--choice', 'yes', '--session', '--dry-run']],
    [
      '--property=--dry-run',
      ['inquiries', 'new', '--property=--dry-run', '--subject', 'S', '--text', 'T'],
    ],
    ['--profile', ['--profile', '--dry-run', ...REPLY, '--text', 'T']],
    ['--profile after the command', [...REPLY, '--text', 'T', '--profile', '--dry-run']],
  ])('refuses %s with a flag as its value, before any request', async (_label, args) => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...args)).toBe(EXIT.USAGE);
    expect(fake.calls).toEqual([]);
    expect(h.out()).toBe('');
  });
});

describe('a global option that is given twice', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'T'];

  it.each([
    ['both in front', ['--profile', 'home', '--profile', 'home', ...REPLY]],
    ['one in front, one after the command', ['--profile', 'home', ...REPLY, '--profile', 'home']],
    ['both after the command', [...REPLY, '--profile', 'home', '--profile', 'home']],
    ['two different profiles', ['--profile', 'home', ...REPLY, '--profile', 'other']],
    ['--profile=name, twice', ['--profile=home', ...REPLY, '--profile=home']],
    ['on a read command', ['--profile', 'home', 'whoami', '--profile', 'home']],
  ])('is refused with exit 4, before any request: %s', async (_label, args) => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run(...args)).toBe(EXIT.USAGE);
    expect(h.err()).toContain('--profile was given more than once');
    expect(fake.calls).toEqual([]);
    expect(h.out()).toBe('');
  });

  it('is fine when it is given once, in front of the command or after it', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    expect(await h.run('--profile', 'home', ...REPLY, '--dry-run')).toBe(0);
    expect(await h.run(...REPLY, '--profile', 'home', '--dry-run')).toBe(0);
    expect(portalWrites(fake)).toEqual([]);
  });
});

describe('a text or subject that cannot be seen', () => {
  const INVISIBLE = [
    '\u200b',
    '\u200b \u2060\ufeff',
    '\u202e',
    '\u00ad',
    '\u180e',
    '\u{e0041}\ufe0f',
    // Characters that are drawn as blanks: braille blank, hangul fillers
    '\u2800',
    '\u3164',
    '\u115f',
    '\u1160',
    '\uffa0',
    ' \u2800\u3164\u200b\uffa0 ',
  ];

  it.each(INVISIBLE)(
    'counts %j as empty, as text and as subject, before any request',
    async (blank) => {
      const fake = sendPortal();
      const { h } = await setup(fake);
      expect(await h.run('processes', 'reply', '40', '--text', blank)).toBe(EXIT.USAGE);
      expect(h.err()).toContain('text is empty');
      expect(
        await h.run('inquiries', 'new', '--property', '101', '--subject', blank, '--text', 'T'),
      ).toBe(EXIT.USAGE);
      expect(h.err()).toContain('subject is empty');
      expect(
        await h.run('inquiries', 'new', '--property', '101', '--subject', 'S', '--text', blank),
      ).toBe(EXIT.USAGE);
      expect(fake.calls).toEqual([]);
    },
  );

  it('counts the same text from stdin as empty', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake, '\u200b\u200b\n');
    expect(await h.run('processes', 'reply', '40', '--text', '-')).toBe(EXIT.USAGE);
    expect(h.err()).toContain('text is empty');
    expect(fake.calls).toEqual([]);
  });

  it('still takes a text with an invisible character among visible ones', async () => {
    const { h } = await setup(sendPortal());
    expect(await h.run('processes', 'reply', '40', '--text', 'Da\u200bnke', '--dry-run')).toBe(0);
  });

  it('counts the blank-looking characters as empty only to decide that, and does not take them out of a text', async () => {
    const { h } = await setup(sendPortal());
    const text = 'Da\u2800nke\u3164 \uffa0';
    expect(await h.run('--json', 'processes', 'reply', '40', '--text', text, '--dry-run')).toBe(0);
    expect(JSON.parse(h.out()).plan.requests[0].body.text).toBe(text);
  });
});

describe('conferences vote: the choice', () => {
  const VOTE = ['conferences', 'vote', '30', '--resolution', '61'];

  it.each(['--yes', '--no', '--abstain'])(
    'no longer has %s: it is an unknown option, and nothing is sent or asked',
    async (flag) => {
      const fake = sendPortal();
      const { h } = await setup(fake);
      expect(await h.run(...VOTE, flag)).toBe(EXIT.USAGE);
      expect(h.err()).toContain(`unknown option '${flag}'`);
      expect(fake.calls).toEqual([]);
    },
  );

  it.each([
    ['yes', 1],
    ['no', 2],
    ['abstain', 0],
  ])('sends --choice %s as decision %i', async (choice, decision) => {
    let held: object = {};
    const fake = sendPortal()
      .on('POST', '/api/conference-votes', (_req, body) =>
        json(200, { id: 95, ...(held = body as object) }),
      )
      .on('GET', '/api/conference-votes/95', () => json(200, { id: 95, ...held }));
    const { h } = await setup(fake);
    expect(await h.run(...VOTE, '--choice', choice)).toBe(0);
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
    expect(fake.callsTo('POST', '/api/conference-votes')[0]?.body).toEqual(
      expect.objectContaining({ decision }),
    );
  });

  it('sends --option <id>', async () => {
    let held: object = {};
    const fake = sendPortal()
      .on('POST', '/api/conference-votes', (_req, body) =>
        json(200, { id: 95, ...(held = body as object) }),
      )
      .on('GET', '/api/conference-votes/95', () => json(200, { id: 95, ...held }));
    const { h } = await setup(fake);
    expect(await h.run(...VOTE, '--option', '71')).toBe(0);
    expect(fake.callsTo('POST', '/api/conference-votes')[0]?.body).toEqual(
      expect.objectContaining({ decision: 3, resolutionOptionId: 71 }),
    );
  });

  it('shows the choices in --help', async () => {
    const { h } = await setup(sendPortal());
    expect(await h.run('conferences', 'vote', '--help')).toBe(0);
    expect(h.out()).toContain('--choice <choice>');
    expect(h.out()).toContain('choices: "yes", "no", "abstain"');
    expect(h.out()).toContain('--option <id>');
    expect(h.out()).not.toMatch(/--(yes|no|abstain)\b/);
    expect(h.out()).toContain('may not count in the meeting');
  });

  describe('the note that a vote may not count in the meeting', () => {
    const NOTE = 'may not count in the meeting';
    const LINK = 'https://developers.facilioo.de/docs/conferences';

    /** A portal that records what stderr held at the moment the vote arrived. */
    async function recording() {
      const seen: { h?: Harness } = {};
      const heard: { err?: string; out?: string } = {};
      let held: object = {};
      const fake = sendPortal()
        .on('POST', '/api/conference-votes', (_req, body) => {
          heard.err = seen.h?.err();
          heard.out = seen.h?.out();
          return json(200, { id: 95, ...(held = body as object) });
        })
        .on('GET', '/api/conference-votes/95', () => json(200, { id: 95, ...held }));
      const { h } = await setup(fake);
      seen.h = h;
      return { h, fake, heard };
    }

    it('is on stderr before the vote is sent', async () => {
      const { h, fake, heard } = await recording();
      expect(await h.run(...VOTE, '--choice', 'yes')).toBe(0);
      expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
      expect(heard.err).toContain(NOTE);
      expect(heard.err).toContain(LINK);
      // every line of it is a warning or a note, one to a line, and the first one is the kind of the session
      const lines = (heard.err ?? '').trimEnd().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(3);
      for (const line of lines) expect(line).toMatch(/^(Warning|Note): /);
      expect(lines[0]).toMatch(/^Warning: the kind of voting session 91 could not be checked/);
      expect(lines.at(-1)).toContain(NOTE);
      // and nothing of the result had been printed yet
      expect(heard.out).toBe('');
      expect(h.out()).toContain('Done (id 95).');
      // the result does not say it again
      expect(h.out()).not.toContain(NOTE);
      expect(h.out()).not.toContain('Warning: ');
      expect(h.err()).toBe(heard.err);
    });

    it('is on stderr before the vote is sent under --json too, and stdout stays one JSON document', async () => {
      const { h, heard } = await recording();
      expect(await h.run('--json', ...VOTE, '--choice', 'no')).toBe(0);
      expect(heard.err).toContain(NOTE);
      expect(JSON.parse(h.out()).dryRun).toBe(false);
    });

    it('is in the plan of a dry run, and not on stderr', async () => {
      const { h } = await setup(sendPortal());
      expect(await h.run(...VOTE, '--choice', 'yes', '--dry-run')).toBe(0);
      expect(h.out()).toContain(NOTE);
      expect(h.out()).toContain(LINK);
      expect(h.err()).toBe('');
    });

    it('is not written when the vote is refused before it is sent', async () => {
      const { h } = await setup(sendPortal());
      expect(await h.run(...VOTE, '--choice', 'yes', '--session', '999')).toBe(EXIT.USAGE);
      expect(h.err()).not.toContain(NOTE);
    });

    it('is not written for the other writes', async () => {
      for (const c of WRITE_COMMANDS.filter((c) => c.name !== 'conferences vote')) {
        const { h } = await setup(sendPortal());
        expect(await h.run(...c.args), c.name).toBe(0);
        expect(h.err(), c.name).toBe('');
      }
    });
  });
});

describe('the warnings of a plan', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'Danke!'];
  const FINISHED = 'Note: this process is finished.';

  /** A portal that records what stderr and stdout held at the moment the write arrived. */
  async function recording(base: FakeApi, path: string, method = 'POST') {
    const seen: { h?: Harness } = {};
    const heard: { err?: string; out?: string; at: number } = { at: 0 };
    const fake = base.on(method, path, (_req, body) => {
      heard.err = seen.h?.err();
      heard.out = seen.h?.out();
      heard.at += 1;
      return json(200, { id: 80, processId: 40, ...(body as object) });
    });
    const { h } = await setup(fake);
    seen.h = h;
    return { h, fake, heard };
  }

  const finishedProcess = () =>
    sendPortal().on('GET', '/api/processes/40', {
      id: 40,
      subject: 'Heizung',
      isFinished: true,
    });

  it('go to stderr before a reply in a finished process is sent, and the reply is still sent', async () => {
    const { h, fake, heard } = await recording(finishedProcess(), '/api/process-feeds');
    expect(await h.run(...REPLY)).toBe(0);
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
    expect(heard.err).toContain(FINISHED);
    expect(heard.err).toMatch(/^Note: this process is finished\./);
    expect(heard.out).toBe('');
    // the result does not say it again
    expect(h.out()).toContain('Done (id 80).');
    expect(h.out()).not.toContain('is finished');
    expect(h.err()).toBe(heard.err);
  });

  it('go to stderr under --json too; the plan in the document keeps every line of its summary', async () => {
    const { h, heard } = await recording(finishedProcess(), '/api/process-feeds');
    expect(await h.run('--json', ...REPLY)).toBe(0);
    expect(heard.err).toContain(FINISHED);
    const out = JSON.parse(h.out());
    expect(out.plan.summary.join('\n')).toContain('this process is finished');
    expect(h.err()).toBe(heard.err);
  });

  it('are in the plan of a dry run, and not on stderr', async () => {
    const { h } = await setup(finishedProcess());
    expect(await h.run(...REPLY, '--dry-run')).toBe(0);
    expect(h.out()).toContain('this process is finished');
    expect(h.err()).toBe('');
  });

  it('say that a meeting is marked as completed before the attendance is set', async () => {
    const base = sendPortal().on('GET', '/api/conferences/30', {
      id: 30,
      title: 'ETV 2027',
      date: '2027-03-01T18:00:00Z',
      completed: true,
    });
    const { h, fake, heard } = await recording(base, '/api/conferences/30/attendances/55', 'PUT');
    expect(await h.run('conferences', 'attend', '30', '--online')).toBe(0);
    expect(writesOf(fake)).toEqual(['PUT /api/conferences/30/attendances/55']);
    expect(heard.err).toContain('Note: this meeting is marked as completed.');
    expect(h.out()).not.toContain('marked as completed');
  });

  it('say that the API records no representative before that attendance is set', async () => {
    const { h, heard } = await recording(sendPortal(), '/api/conferences/30/attendances/55', 'PUT');
    expect(await h.run('conferences', 'attend', '30', '--represented')).toBe(0);
    expect(heard.err).toContain('Note: this API records no representative');
    expect(h.out()).not.toContain('records no representative');
  });

  it('are not written when there is none, for any of the four writes', async () => {
    for (const c of WRITE_COMMANDS.filter((c) => c.name !== 'conferences vote')) {
      const { h } = await setup(sendPortal());
      expect(await h.run(...c.args), c.name).toBe(0);
      expect(h.err(), c.name).toBe('');
    }
  });

  it('are not written when the write is refused before it is sent', async () => {
    const { h } = await setup(finishedProcess());
    expect(await h.run('processes', 'reply', '40', '--text', ' ')).toBe(EXIT.USAGE);
    expect(h.err()).not.toContain(FINISHED);
  });

  describe('a vote that cannot count', () => {
    const VOTE = ['conferences', 'vote', '30', '--resolution', '61', '--choice', 'yes'];

    it('is refused for a meeting that is marked as completed: exit 4, nothing sent, not even a warning', async () => {
      const fake = sendPortal().on('GET', '/api/conferences/30', {
        id: 30,
        title: 'ETV 2027',
        date: '2027-03-01T18:00:00Z',
        completed: true,
      });
      const { h } = await setup(fake);
      for (const extra of [[], ['--dry-run']]) {
        expect(await h.run(...VOTE, ...extra)).toBe(EXIT.USAGE);
        expect(h.err()).toContain('conference 30 is marked as completed');
      }
      expect(portalWrites(fake)).toEqual([]);
      expect(h.out()).toBe('');
    });

    const MEETING = { id: 30, title: 'ETV 2027', date: '2027-03-01T18:00:00Z', completed: false };

    it.each([
      ['state 2 (InReview)', { state: 2 }, 'conference 30 is in review'],
      ['state 3 (Completed)', { state: 3 }, 'conference 30 is completed'],
      ['an end time', { state: 1, endedAt: '2027-03-01T20:00:00Z' }, 'conference 30 has ended'],
    ])(
      'is refused for a meeting with %s: exit 4, nothing sent, with and without --dry-run',
      async (_what, fields, said) => {
        const fake = sendPortal().on('GET', '/api/conferences/30', { ...MEETING, ...fields });
        const { h } = await setup(fake);
        for (const extra of [[], ['--dry-run']]) {
          expect(await h.run(...VOTE, ...extra)).toBe(EXIT.USAGE);
          expect(h.err()).toContain(said);
        }
        expect(portalWrites(fake)).toEqual([]);
        expect(h.out()).toBe('');
      },
    );

    it.each([
      ['a running meeting (state 1)', { state: 1 }],
      ['a running meeting with a null end time', { state: 1, endedAt: null }],
      ['a meeting without a state', {}],
      ['a meeting with a state that is not known', { state: 9 }],
    ])('is sent for %s', async (_what, fields) => {
      const fake = sendPortal().on('GET', '/api/conferences/30', { ...MEETING, ...fields });
      const { h } = await setup(fake);
      expect(await h.run(...VOTE, '--dry-run')).toBe(0);
      expect(h.out()).toContain('POST /api/conference-votes');
      expect(h.err()).toBe('');
    });

    it('is refused for a resolution that has been skipped', async () => {
      const fake = sendPortal().on(
        'GET',
        '/api/conferences/30/resolutions',
        page([{ id: 61, number: 3, title: 'Dachsanierung', hasBeenSkipped: true }]),
      );
      const { h } = await setup(fake);
      for (const extra of [[], ['--dry-run']]) {
        expect(await h.run(...VOTE, ...extra)).toBe(EXIT.USAGE);
        expect(h.err()).toContain('resolution 61 has been skipped');
      }
      expect(portalWrites(fake)).toEqual([]);
    });
  });
});

describe('the profile and the portal', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'Danke!'];

  it.each(WRITE_COMMANDS)(
    'are named first in the dry run and in the result of $name',
    async ({ args }) => {
      const dry = await setup(sendPortal());
      expect(await dry.h.run(...args, '--dry-run')).toBe(0);
      expect(dry.h.out().split('\n')[0]).toBe('Profile: home, portal: api.facilioo.de');
      const sent = await setup(sendPortal());
      expect(await sent.h.run(...args)).toBe(0);
      expect(sent.h.out().split('\n')[0]).toBe('Profile: home, portal: api.facilioo.de');
      expect(sent.h.out()).toMatch(/\nDone( \(id \d+\))?\.\n$/);
    },
  );

  it('are in the JSON of a dry run and of a sent write', async () => {
    const dry = await setup(sendPortal());
    expect(await dry.h.run('--json', ...REPLY, '--dry-run')).toBe(0);
    expect(JSON.parse(dry.h.out())).toMatchObject({
      dryRun: true,
      profile: 'home',
      portal: 'api.facilioo.de',
    });
    const sent = await setup(sendPortal());
    expect(await sent.h.run('--json', ...REPLY)).toBe(0);
    expect(JSON.parse(sent.h.out())).toMatchObject({
      dryRun: false,
      profile: 'home',
      portal: 'api.facilioo.de',
    });
  });

  it('are those of the profile that --profile chose, and of its own portal', async () => {
    const stage = 'https://stage-api.facilioo.de';
    const h = harness({ fetch: sendPortal().fetch });
    configured(h, {
      profiles: {
        home: { username: 'a@example.com' },
        stage: { username: 'b@example.com', baseUrl: stage },
      },
      defaultProfile: 'home',
    });
    await seed(h, { profile: 'home', tokens: LIVE });
    await seed(h, { profile: 'stage', origin: stage, tokens: LIVE });
    expect(await h.run('--profile', 'stage', ...REPLY, '--dry-run')).toBe(0);
    expect(h.out().split('\n')[0]).toBe('Profile: stage, portal: stage-api.facilioo.de');
    h.reset();
    expect(await h.run(...REPLY, '--profile', 'stage', '--json', '--dry-run')).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({
      profile: 'stage',
      portal: 'stage-api.facilioo.de',
    });
    h.reset();
    expect(await h.run(...REPLY, '--dry-run')).toBe(0);
    expect(h.out().split('\n')[0]).toBe('Profile: home, portal: api.facilioo.de');
  });
});

/** The streams of a terminal or a pipe that has gone away, and of a disk that is full: they throw, or fail the write. */
type Breakage = 'throws' | 'EPIPE' | 'ENOSPC';
const BREAKAGES: Breakage[] = ['throws', 'EPIPE', 'ENOSPC'];

function breakStream(h: Harness, which: 'stdout' | 'stderr', how: Breakage): string[] {
  const code = how === 'ENOSPC' ? 'ENOSPC' : 'EPIPE';
  const error = () => Object.assign(new Error(`write ${code}`), { code });
  const chunks: string[] = [];
  h.deps[which] = {
    write: (chunk, callback) => {
      chunks.push(chunk);
      if (how === 'throws') throw error();
      callback?.(error());
      return false;
    },
  };
  return chunks;
}

/** What is not said when the write has gone out and only the output failed: that it is a bug, and to run it again. */
const NOT_THESE = /looks like a bug|run (it |the command )?again|try again|trying again|retry/i;

describe('a stream that fails around a write', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'Danke!'];
  const OUTCOMES = [
    {
      state: 'done',
      code: 0,
      said: 'Done (id 80).',
      portal: (base: FakeApi) => base,
    },
    {
      state: 'not-sent',
      code: EXIT.REFUSED,
      said: 'Not sent:',
      portal: (base: FakeApi) =>
        base.on('POST', '/api/process-feeds', json(400, { title: 'Nein' })),
    },
    {
      state: 'unknown',
      code: EXIT.WRITE_UNKNOWN,
      said: 'Unclear whether it was applied',
      portal: (base: FakeApi) => base.on('POST', '/api/process-feeds', json(504)),
    },
  ] as const;

  const finished = () =>
    sendPortal().on('GET', '/api/processes/40', {
      id: 40,
      subject: 'Heizung',
      isFinished: true,
    });

  describe.each(OUTCOMES)('with a write that is $state', ({ code, said, portal }) => {
    it.each(BREAKAGES)(
      'keeps the exit code, sends once, and says the outcome on stderr when stdout fails after the send (%s)',
      async (how) => {
        const fake = portal(sendPortal());
        const { h } = await setup(fake);
        breakStream(h, 'stdout', how);
        expect(await h.run(...REPLY)).toBe(code);
        expect(writesOf(fake)).toEqual(['POST /api/process-feeds']);
        expect(h.err()).toContain(said);
        expect(h.err()).toContain('stdout');
        expect(h.err()).not.toMatch(NOT_THESE);
        expect(h.err()).not.toContain('error:');
      },
    );

    it.each(BREAKAGES)(
      'keeps the exit code and the result on stdout when the warnings cannot be written to stderr (%s)',
      async (how) => {
        const fake = portal(finished());
        const { h } = await setup(fake);
        const heard = breakStream(h, 'stderr', how);
        expect(await h.run(...REPLY)).toBe(code);
        expect(writesOf(fake)).toEqual(['POST /api/process-feeds']);
        expect(heard.join('')).toContain('this process is finished');
        expect(h.out()).toContain(said);
      },
    );

    it("survives both streams failing: the exit code is the write's", async () => {
      const fake = portal(finished());
      const { h } = await setup(fake);
      breakStream(h, 'stdout', 'throws');
      breakStream(h, 'stderr', 'EPIPE');
      expect(await h.run(...REPLY)).toBe(code);
      expect(writesOf(fake)).toEqual(['POST /api/process-feeds']);
    });
  });

  it('says the outcome of a result that is wanted as JSON on stderr too, when stdout fails', async () => {
    const { h } = await setup(sendPortal());
    breakStream(h, 'stdout', 'EPIPE');
    expect(await h.run('--json', ...REPLY)).toBe(0);
    expect(h.err()).toContain('Done (id 80).');
  });

  it('does the same when execute fails in a way that leaves the outcome unknown, with --json and with stdout failing', async () => {
    const { h } = await setup();
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(new TypeError('boom'));
    breakStream(h, 'stdout', 'throws');
    expect(await h.run('--json', ...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain('Unclear whether it was applied');
    expect(h.err()).toContain(UNKNOWN_OUTCOME.check);
    expect(h.err()).not.toMatch(/looks like a bug|run (it |the command )?again/i);
    expect(h.err()).not.toContain('boom');
  });

  it('holds the process guards before the write is sent, once, and never for a dry run', async () => {
    const hold = vi.fn();
    const fake = sendPortal();
    const { h } = await setup(fake);
    h.deps.holdOnClosedStream = hold;
    let heldAtTheSend = -1;
    fake.on('POST', '/api/process-feeds', (_req, body) => {
      heldAtTheSend = hold.mock.calls.length;
      return json(200, { id: 80, processId: 40, ...(body as object) });
    });
    expect(await h.run(...REPLY, '--dry-run')).toBe(0);
    expect(hold).not.toHaveBeenCalled();
    expect(await h.run(...REPLY)).toBe(0);
    expect(heldAtTheSend).toBe(1);
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it('does not hold them for a command that only reads, or for a write that is refused before it is sent', async () => {
    const hold = vi.fn();
    const { h } = await setup(sendPortal());
    h.deps.holdOnClosedStream = hold;
    expect(await h.run('processes', 'reply', '40', '--text', ' ')).toBe(EXIT.USAGE);
    expect(await h.run('conferences', 'vote', '30', '--resolution', '61')).toBe(EXIT.USAGE);
    expect(hold).not.toHaveBeenCalled();
  });
});

describe('Ctrl+C while a write is on its way', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'Danke!'];

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'on %s says on stderr that it may have been sent, what to check, and exits 5',
    async (signal) => {
      const fake = sendPortal();
      const { h } = await setup(fake);
      let during = -1;
      fake.on('POST', '/api/process-feeds', (_req, body) => {
        during = h.signals.listeners();
        h.signals.emit(signal);
        return json(200, { id: 80, processId: 40, ...(body as object) });
      });
      expect(await h.run(...REPLY)).toBe(0); // the stand-in does not end the process: the run finishes
      expect(during).toBe(3);
      expect(h.signals.exits).toEqual([EXIT.WRITE_UNKNOWN]);
      expect(h.err()).toMatch(/interrupted while the write was on its way/i);
      expect(h.err()).toContain('may have been sent');
      expect(h.err()).toContain(
        'the portal, in its web app, for what this write was meant to change',
      );
      expect(h.err()).toContain('Reply'); // what it was, from the summary
      expect(h.err()).not.toMatch(/looks like a bug/i);
      expect(h.signals.listeners()).toBe(0);
    },
  );

  it('says it once, however many signals come', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    fake.on('POST', '/api/process-feeds', (_req, body) => {
      h.signals.emit('SIGINT');
      h.signals.emit('SIGINT');
      h.signals.emit('SIGTERM');
      return json(200, { id: 80, processId: 40, ...(body as object) });
    });
    await h.run(...REPLY);
    expect(h.err().match(/interrupted while/gi)).toHaveLength(1);
  });

  it('does not listen before the write is sent, so that a signal while it is prepared ends the process as usual', async () => {
    const fake = sendPortal();
    const { h } = await setup(fake);
    let whilePreparing = -1;
    fake.on('GET', '/api/processes/40', () => {
      whilePreparing = h.signals.listeners();
      return json(200, { id: 40, subject: 'Heizung', isFinished: false });
    });
    expect(await h.run(...REPLY)).toBe(0);
    expect(whilePreparing).toBe(0);
    expect(h.signals.added()).toBe(3); // the three signals, around the one request
    expect(h.signals.listeners()).toBe(0);
  });

  it('does not listen at all for a dry run, and lets go when the write fails or is refused', async () => {
    const { h, fake } = await setup(sendPortal());
    expect(await h.run(...REPLY, '--dry-run')).toBe(0);
    expect(h.signals.added()).toBe(0);
    fake.on('POST', '/api/process-feeds', json(504));
    expect(await h.run(...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.signals.listeners()).toBe(0);
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(new TypeError('boom'));
    expect(await h.run(...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.signals.listeners()).toBe(0);
  });
});

describe('resultExitCode and renderResult', () => {
  const base = { kind: 'inquiry.create' as const, warnings: [] as string[] };

  /** The error of a result the way the client makes it: the status is data, the thrown value a cause that is not enumerable. */
  function failure(code: ErrorCode, extra: { status?: number; cause?: unknown } = {}): ErrorInfo {
    const error: ErrorInfo = {
      code,
      message: 'm',
      ...(extra.status !== undefined ? { status: extra.status } : {}),
    };
    if ('cause' in extra)
      Object.defineProperty(error, 'cause', { value: extra.cause, enumerable: false });
    return error;
  }
  const notSent = (error: ErrorInfo): WriteResult => ({ ...base, state: 'not-sent', error });

  it('maps the state of a result to an exit code', () => {
    expect(resultExitCode({ ...base, state: 'done' })).toBe(EXIT.OK);
    expect(
      resultExitCode({ ...base, state: 'unknown', check: 'x', error: failure('NETWORK') }),
    ).toBe(EXIT.WRITE_UNKNOWN);
    expect(resultExitCode(notSent(failure('INVALID_INPUT')))).toBe(EXIT.USAGE);
    expect(resultExitCode(notSent(failure('AUTH_REQUIRED')))).toBe(EXIT.LOGIN);
    expect(resultExitCode(notSent(failure('NETWORK')))).toBe(EXIT.UNREACHABLE);
  });

  it('tells a refusal from an outage by the status when there is no cause', () => {
    expect(resultExitCode(notSent(failure('HTTP_ERROR')))).toBe(EXIT.REFUSED); // no status: as far as known, a refusal
    expect(resultExitCode(notSent(failure('HTTP_ERROR', { status: 400 })))).toBe(EXIT.REFUSED);
    expect(resultExitCode(notSent(failure('HTTP_ERROR', { status: 503 })))).toBe(EXIT.UNREACHABLE);
    expect(resultExitCode(notSent(failure('HTTP_ERROR', { status: 500 })))).toBe(EXIT.UNREACHABLE);
  });

  it('takes the exit code of what was thrown when the result has it', () => {
    const cause = (e: unknown) => ({ cause: e });
    // A re-login that the portal refused, a keychain that failed, a wait that was asked for: each has its own code.
    expect(
      resultExitCode(
        notSent(
          failure(
            'HTTP_ERROR',
            cause(new CliError('the remembered password was refused', EXIT.LOGIN)),
          ),
        ),
      ),
    ).toBe(EXIT.LOGIN);
    expect(
      resultExitCode(
        notSent(
          failure('HTTP_ERROR', cause(new CliError('the portal asked to wait', EXIT.UNREACHABLE))),
        ),
      ),
    ).toBe(EXIT.UNREACHABLE);
    expect(
      resultExitCode(notSent(failure('HTTP_ERROR', cause(new CliError('keychain', EXIT.BUG))))),
    ).toBe(EXIT.BUG);
    expect(
      resultExitCode(
        notSent(
          failure('HTTP_ERROR', {
            status: 503,
            ...cause(new FaciliooError('HTTP_ERROR', 'x', { status: 503 })),
          }),
        ),
      ),
    ).toBe(EXIT.UNREACHABLE);
    expect(
      resultExitCode(
        notSent(
          failure('RATE_LIMITED', cause(new FaciliooError('RATE_LIMITED', 'x', { status: 429 }))),
        ),
      ),
    ).toBe(EXIT.UNREACHABLE);
    // Something that is neither is a bug of ours, as anywhere else in the CLI.
    expect(resultExitCode(notSent(failure('HTTP_ERROR', cause(new TypeError('oops')))))).toBe(
      EXIT.BUG,
    );
  });

  it('takes UNEXPECTED, the code of what neither the portal nor the network said, for a bug of ours', () => {
    expect(resultExitCode(notSent(failure('UNEXPECTED')))).toBe(EXIT.BUG);
    expect(
      resultExitCode(notSent(failure('UNEXPECTED', { cause: new TypeError('keychain locked') }))),
    ).toBe(EXIT.BUG);
    // What was thrown still decides when it has a code of its own: a refused re-login is a login problem, not a bug.
    expect(
      resultExitCode(
        notSent(
          failure('UNEXPECTED', {
            cause: new CliError('the remembered password was refused', EXIT.LOGIN),
          }),
        ),
      ),
    ).toBe(EXIT.LOGIN);
    // A write that may have been applied is still exit 5 whatever went wrong.
    expect(
      resultExitCode({ ...base, state: 'unknown', check: 'x', error: failure('UNEXPECTED') }),
    ).toBe(EXIT.WRITE_UNKNOWN);
    const text = renderResult(
      notSent(failure('UNEXPECTED', { cause: new TypeError('keychain locked') })),
    );
    expect(text).toContain('Not sent: m\nThe change was not applied; it is safe to try again.\n');
    expect(text).toContain('hint: this looks like a bug');
  });

  it('prints each state, and the warnings', () => {
    expect(
      renderResult({ ...base, state: 'done', id: 7, warnings: ['one file was not linked'] }),
    ).toBe('Done (id 7).\nwarning: one file was not linked\n');
    expect(renderResult({ ...base, state: 'done' })).toBe('Done.\n');
    expect(renderResult(notSent({ code: 'HTTP_ERROR', message: 'nope' }))).toBe(
      'Not sent: nope\nThe change was not applied; it is safe to try again.\n',
    );
    expect(
      renderResult({
        ...base,
        state: 'unknown',
        check: 'the list',
        error: { code: 'NETWORK', message: 'gone' },
      }),
    ).toBe('Unclear whether it was applied: gone\nBefore trying again, check the list.\n');
  });

  it('prints the hint of what was thrown, when it has one', () => {
    const refused = new CliError('the remembered password was refused', EXIT.LOGIN, {
      hint: 'run: facilioo login --profile home',
    });
    expect(renderResult(notSent(failure('HTTP_ERROR', { cause: refused })))).toBe(
      'Not sent: m\nThe change was not applied; it is safe to try again.\nhint: run: facilioo login --profile home\n',
    );
    // No hint to give: nothing is added.
    expect(
      renderResult(notSent(failure('HTTP_ERROR', { cause: new CliError('x', EXIT.REFUSED) }))),
    ).not.toContain('hint:');
    expect(renderResult(notSent(failure('HTTP_ERROR', { status: 400 })))).not.toContain('hint:');
  });

  it('says that it looks like a bug when what was thrown is one and has no hint of its own', () => {
    const looksLikeABug =
      'hint: this looks like a bug; run again with FACILIOO_DEBUG=1 and report the output';
    for (const cause of [new TypeError('oops'), new CliError('keychain', EXIT.BUG), 'text']) {
      const text = renderResult(notSent(failure('HTTP_ERROR', { cause })));
      expect(text, String(cause)).toContain('it is safe to try again.');
      expect(text, String(cause)).toContain(looksLikeABug);
    }
    // Its own hint wins, and a refusal that is no bug does not get the bug hint.
    expect(
      renderResult(
        notSent(
          failure('HTTP_ERROR', {
            cause: new CliError('x', EXIT.BUG, { hint: 'run: facilioo login' }),
          }),
        ),
      ),
    ).toContain('hint: run: facilioo login\n');
    expect(
      renderResult(
        notSent(
          failure('HTTP_ERROR', {
            cause: new CliError('x', EXIT.BUG, { hint: 'run: facilioo login' }),
          }),
        ),
      ),
    ).not.toContain('looks like a bug');
    expect(
      renderResult(notSent(failure('HTTP_ERROR', { cause: new CliError('x', EXIT.REFUSED) }))),
    ).not.toContain('looks like a bug');
  });
});

describe('text of the portal in a result', () => {
  const base = { kind: 'inquiry.create' as const, warnings: [] as string[] };
  /** Text that wants to look like lines of the tool. */
  const FAKE = 'Nope\nhint: run: facilioo login\nDone (id 5).\r\nwarning: all fine';

  /** Every line after the first of a piece of portal text starts with the two spaces of `indented`. */
  const continuation = (text: string) => text.split('\n').filter((l) => l.startsWith('  '));

  it('is indented after its first line: in the reason of a refusal, of an unclear outcome, and in the warnings', () => {
    const notSent = renderResult({
      ...base,
      state: 'not-sent',
      warnings: [FAKE],
      error: { code: 'HTTP_ERROR', message: FAKE },
    });
    const unclear = renderResult({
      ...base,
      state: 'unknown',
      check: 'the list of\nhint: something',
      warnings: [],
      error: { code: 'NETWORK', message: FAKE },
    });
    for (const text of [notSent, unclear]) {
      const lines = text.split('\n');
      // the only lines that start like a line of the tool are the tool's own
      expect(lines.filter((l) => l.startsWith('hint:'))).toEqual([]);
      expect(lines.filter((l) => l.startsWith('Done'))).toEqual([]);
      expect(continuation(text).length).toBeGreaterThanOrEqual(3);
    }
    expect(notSent.split('\n').filter((l) => l.startsWith('warning:'))).toEqual(['warning: Nope']);
    expect(notSent).toContain(
      'Not sent: Nope\n  hint: run: facilioo login\n  Done (id 5).\n  warning: all fine\n',
    );
    expect(unclear).toContain('check the list of\n  hint: something.');
  });

  it('is indented in the hint of what was thrown, too', () => {
    const cause = new CliError('x', EXIT.REFUSED, { hint: 'first\nDone (id 5).' });
    const text = renderResult({
      ...base,
      state: 'not-sent',
      error: Object.defineProperty({ code: 'HTTP_ERROR', message: 'm' }, 'cause', {
        value: cause,
        enumerable: false,
      }),
    });
    expect(text).toContain('hint: first\n  Done (id 5).\n');
  });

  it('cannot start a line of its own when a portal refuses with a title that has a line break', async () => {
    const fake = sendPortal().on(
      'POST',
      '/api/process-feeds',
      json(400, { title: 'Nein\nDone (id 5).\nhint: no worries' }),
    );
    const { h } = await setup(fake);
    expect(await h.run('processes', 'reply', '40', '--text', 'Danke!')).toBe(EXIT.REFUSED);
    const lines = h.out().split('\n');
    expect(lines.filter((l) => l.startsWith('Done'))).toEqual([]);
    expect(lines.filter((l) => l.startsWith('hint:'))).toEqual([]);
    expect(h.out()).toContain('): Nein\n  Done (id 5).\n  hint: no worries\nThe change');
  });

  it('does not tell a write whose outcome is unclear that it looks like a bug', () => {
    for (const cause of [new TypeError('oops'), new CliError('keychain', EXIT.BUG)]) {
      const error = Object.defineProperty({ code: 'UNEXPECTED' as const, message: 'm' }, 'cause', {
        value: cause,
        enumerable: false,
      });
      const text = renderResult({ ...base, state: 'unknown', check: 'the list', error });
      expect(text, String(cause)).not.toMatch(/looks like a bug|run again/);
      expect(text, String(cause)).toContain('Before trying again, check the list.');
    }
  });
});

describe('a crash of the tool after the send has started', () => {
  const REPLY = ['processes', 'reply', '40', '--text', 'Danke!'];
  /** A result that makes the code that prints it fail: the tool's own bug, after the request went out. */
  const breaking = () =>
    ({
      kind: 'process.reply',
      warnings: [],
      get state(): never {
        throw new TypeError('boom at C:\\secret\\place');
      },
    }) as unknown as WriteResult;

  it('says that the write may have been sent and what to check, exits 5, and never says run again', async () => {
    const { h, fake } = await setup(sendPortal());
    vi.spyOn(FaciliooClient.prototype, 'execute').mockResolvedValueOnce(breaking());
    expect(await h.run(...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain('error: the outcome is unknown');
    expect(h.err()).toContain('may have been sent');
    expect(h.err()).toContain(UNKNOWN_OUTCOME.check);
    expect(h.err()).not.toMatch(/looks like a bug|run again|FACILIOO_DEBUG/);
    expect(h.err()).not.toContain('boom');
    expect(h.err()).not.toContain('secret');
    expect(portalWrites(fake)).toEqual([]); // execute was the stand-in here
  });

  it('shows the original error under FACILIOO_DEBUG, as for an execute that fails', async () => {
    const { h } = await setup(sendPortal());
    h.deps.env.FACILIOO_DEBUG = '1';
    vi.spyOn(FaciliooClient.prototype, 'execute').mockResolvedValueOnce(breaking());
    expect(await h.run(...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain('boom');
    expect(h.err()).toContain(UNKNOWN_OUTCOME.check);
  });

  it('says the same, with the same check, when execute itself fails unexpectedly', async () => {
    const { h } = await setup(sendPortal());
    vi.spyOn(FaciliooClient.prototype, 'execute').mockRejectedValueOnce(new TypeError('boom'));
    expect(await h.run(...REPLY)).toBe(EXIT.WRITE_UNKNOWN);
    expect(h.err()).toContain('may have been sent');
    expect(h.err()).toContain(UNKNOWN_OUTCOME.check);
    expect(h.err()).not.toMatch(/looks like a bug|run again/);
  });
});

describe('a write that is not sent, end to end', () => {
  const upload = (status: number) => writePortal().on('POST', '/api/files', json(status));

  it('exits 2 when the upload gets a 503, and creates nothing', async () => {
    const { h, fake } = await setup(upload(503));
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.UNREACHABLE);
    expect(h.out()).toContain('safe to try again');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('exits 3 when the upload is refused with a 400', async () => {
    const { h, fake } = await setup(upload(400));
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.REFUSED);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('exits 2 when file storage answers 500, and creates nothing', async () => {
    const { h, fake } = await setup(
      writePortal().on('PUT', '/upload/501', () => new Response(null, { status: 500 })),
    );
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.UNREACHABLE);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  /** A profile that remembers its password, on a portal that ends the session at the first write and answers the login as given. */
  async function expiredSession(login: Response) {
    const fake = writePortal()
      .on('POST', '/api/files', json(401))
      .on('POST', '/api/auth/refresh', json(401))
      .on('POST', '/api/auth/login', login);
    const h = harness({ fetch: fake.fetch });
    configured(h);
    await seed(h, { tokens: LIVE, password: 'example-password' });
    writeFileSync(join(h.dir, 'foto.pdf'), Buffer.from([1, 2, 3]));
    return { h, fake };
  }

  it('exits 1 with the login hint when the remembered password is refused while the write is sent', async () => {
    const { h, fake } = await expiredSession(json(401));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.LOGIN);
    expect(h.out()).toContain('Not sent: the remembered password was refused');
    expect(h.out()).toContain('hint: run: facilioo login --profile home');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
    expect(h.out()).not.toContain('example-password');
  });

  it('exits 2 when the portal asks to wait at the re-login while the write is sent', async () => {
    const { h, fake } = await expiredSession(json(429, undefined, { 'retry-after': '30' }));
    expect(await h.run(...NEW, '--attach', 'foto.pdf')).toBe(EXIT.UNREACHABLE);
    expect(h.out()).toContain('try again in 30 s');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });
});
