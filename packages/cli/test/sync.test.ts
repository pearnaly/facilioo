import {
  existsSync,
  mkdirSync,
  readdirSync as readdirSyncOf,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { json } from '../../client/test/helpers.js';
import type { PropertyRead } from '@pearnaly/facilioo';
import {
  assertInside,
  extensionOf,
  loadMapping,
  propertyFolders,
  renderFilename,
  targetFor,
  type Mapping,
} from '../src/sync/layout.js';
import type { CollectedDocument } from '../src/sync/collect.js';
import { portalWrites, seedLogin } from './fixtures.js';
import { harness } from './harness.js';
import {
  CONTENT,
  downloads,
  fileRequests,
  portalOf,
  renameSettled,
  syncPortal,
  tree,
  type Item,
  type SizeReport,
} from './sync-helpers.js';

// A cold run on Windows takes one to three seconds for a sync test (a process, a keychain, a few hundred file system calls);
// the default of 5 seconds is too close to that.
vi.setConfig({ testTimeout: 20_000 });

async function setup(how: SizeReport = 'bytes') {
  const fake = syncPortal(how);
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, out: join(h.dir, 'out') };
}

// The six documents of documentPortal(), in the order the collection finds them: the date of 902 is 23:00 UTC, which
// is already the next day in the portal's time zone. 905 is assigned to another party than the account's own.
const P900 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', 'Wirtschaftspläne', '2026-11-30 WP 2027.pdf');
const P904 = (out: string) => join(out, 'Musterhaus', 'Sonstiges', '2026-03-01 Hausordnung.pdf');
const P901 = (out: string) =>
  join(out, 'Musterhaus', 'Abrechnungen', '2026-05-02 Einzelabrechnung.pdf');
const P902 = (out: string) => join(out, 'account', 'Abrechnungen', '2026-12-16 Rundschreiben.pdf');
const P903 = (out: string) => join(out, 'account', 'Sonstiges', '2026-01-10 Mietvertrag.pdf');
const P905 = (out: string) => join(out, 'account', 'Sonstiges', '2026-02-20 Beschlussvorlage.pdf');
const STATE = (configDir: string) => join(configDir, 'sync-state.home.json');

describe('documents sync', () => {
  it('syncs a portal that answers 500 for the units of a property, and never asks for them', async () => {
    const { h, fake, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(P900(out))).toEqual(CONTENT[900]);
    expect(readFileSync(P904(out))).toEqual(CONTENT[904]);
    expect(
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname)),
    ).toEqual([]);
    // the units that the documents of the units are searched for come from the account's own list
    expect(fake.callsTo('GET', '/api/units')).toHaveLength(1);
  });

  it('writes the default layout byte for byte, then skips what it synced before without asking about the files', async () => {
    const { h, fake, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(P900(out))).toEqual(CONTENT[900]);
    expect(readFileSync(P904(out))).toEqual(CONTENT[904]); // binary
    expect(readFileSync(P901(out))).toEqual(CONTENT[901]);
    expect(readFileSync(P902(out))).toEqual(CONTENT[902]);
    expect(readFileSync(P903(out))).toEqual(CONTENT[903]);
    expect(readFileSync(P905(out))).toEqual(CONTENT[905]); // assigned to a party whose record the account cannot get
    const [before, requests] = [downloads(fake), fileRequests(fake)];
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(h.out()).items.map((i: Item) => i.action)).toEqual([
      'known',
      'known',
      'known',
      'known',
      'known',
      'known',
    ]);
    expect(downloads(fake)).toBe(before);
    expect(fileRequests(fake)).toBe(requests); // no request for a file whose copy is there
  });

  it('syncs everything when the portal refuses the entrance of one unit: its documents are found through the unit, and filed with the account', async () => {
    const { h, fake, out } = await setup();
    fake.on('GET', '/api/units/201/entrance', json(403));
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(P900(out))).toEqual(CONTENT[900]); // found by the property
    expect(readFileSync(P904(out))).toEqual(CONTENT[904]); // found by the entrance of unit 203
    // 901 hangs on unit 201 only, which has no property now
    expect(
      readFileSync(join(out, 'account', 'Abrechnungen', '2026-05-02 Einzelabrechnung.pdf')),
    ).toEqual(CONTENT[901]);
    expect(readFileSync(P902(out))).toEqual(CONTENT[902]);
    expect(readFileSync(P903(out))).toEqual(CONTENT[903]);
    expect(readFileSync(P905(out))).toEqual(CONTENT[905]);
    expect(
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname)),
    ).toEqual([]);
  });

  it('writes nothing in a dry run: no file, no folder, no state', async () => {
    const { h, out } = await setup();
    const untouched = tree(h.dir);
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    const report = JSON.parse(h.out());
    expect(report.dryRun).toBe(true);
    expect(report.items.map((i: Item) => [i.action, i.path])).toEqual([
      ['new', P900(out)],
      ['new', P904(out)],
      ['new', P901(out)],
      ['new', P902(out)],
      ['new', P903(out)],
      ['new', P905(out)],
    ]);
    expect(tree(h.dir)).toEqual(untouched); // nothing at all, not even an empty folder or the state
    expect(existsSync(out)).toBe(false);
    expect(existsSync(STATE(h.deps.env.FACILIOO_CONFIG_DIR!))).toBe(false);
  });

  it('does not download in a dry run when no file of the root could be a copy', async () => {
    const { h, fake, out } = await setup();
    mkdirSync(join(out, 'Musterhaus'), { recursive: true });
    writeFileSync(join(out, 'Musterhaus', 'other.txt'), 'x'); // a size no document has
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(downloads(fake)).toBe(0);
  });

  it.each(['bytes', 'kilobytes', 'rounded-kilobytes', 'missing'] as const)(
    'recognises a copy in a dry run whatever the portal reports as the size (%s)',
    async (how) => {
      const { h, fake, out } = await setup(how);
      const old = join(out, 'Musterhaus', 'Scans', 'wirtschaftsplan.pdf');
      mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
      writeFileSync(old, CONTENT[900]!);
      expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
      const items = JSON.parse(h.out()).items as Item[];
      expect(items[0]).toMatchObject({ fileId: 900, action: 'present', path: old });
      expect(items.slice(1).map((i) => i.action)).toEqual(['new', 'new', 'new', 'new', 'new']);
      // With sizes in bytes the one file there matches the size of one document (900). With a size that a portal gives in kilobytes,
      // rounded, or not at all, every one of the six may be the copy: the three of the Musterhaus folder, and the three with no
      // property, which are looked for under the whole output folder as well (design 5.3 step 3).
      expect(downloads(fake)).toBe(how === 'bytes' ? 1 : 6);
    },
  );

  it('asks only about the sizes of files that are there: with sizes in bytes, a dry run downloads the one candidate', async () => {
    const { h, fake, out } = await setup('bytes');
    const old = join(out, 'Musterhaus', 'Scans', 'wirtschaftsplan.pdf');
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(old, CONTENT[900]!);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(downloads(fake)).toBe(1);
  });

  it('takes over a file that is already there under another name, and remembers it', async () => {
    const { h, out } = await setup();
    const old = join(out, 'Musterhaus', 'Scans', 'wirtschaftsplan.pdf');
    mkdirSync(join(out, 'Musterhaus', 'Scans'), { recursive: true });
    writeFileSync(old, 'AAAA');
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(h.out()).items[0]).toMatchObject({
      fileId: 900,
      action: 'present',
      path: old,
    });
    expect(existsSync(P900(out))).toBe(false);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect(JSON.parse(h.out()).items[0]).toMatchObject({ action: 'known', path: old });
  });

  it('downloads again what was recorded but is gone, and takes back a copy that was moved', async () => {
    const { h, fake, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    const moved = join(out, 'Musterhaus', 'moved.pdf');
    rmSync(P900(out)); // gone
    renameSettled(P901(out), moved); // moved, same content
    const before = downloads(fake);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const items = JSON.parse(h.out()).items as Item[];
    expect(items.find((i) => i.fileId === 900)).toMatchObject({ action: 'new', path: P900(out) });
    expect(items.find((i) => i.fileId === 901)).toMatchObject({ action: 'present', path: moved });
    expect(items.filter((i) => i.action === 'known')).toHaveLength(4);
    expect(downloads(fake)).toBe(before + 2); // the two that were looked for, nothing else
    expect(readFileSync(P900(out), 'utf8')).toBe('AAAA');
  });

  it('adds (2) when the name is taken by different content, and never touches what is there', async () => {
    const { h, out } = await setup();
    mkdirSync(join(out, 'Musterhaus', 'Abrechnungen'), { recursive: true });
    writeFileSync(P901(out), 'XXXXX'); // the size of document 901, but not its content
    const mtime = statSync(P901(out)).mtimeMs;
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    const item = (JSON.parse(h.out()).items as Item[]).find((i) => i.fileId === 901)!;
    expect(item).toMatchObject({
      action: 'collision',
      path: P901(out).replace('.pdf', ' (2).pdf'),
    });
    expect(readFileSync(P901(out), 'utf8')).toBe('XXXXX');
    expect(statSync(P901(out)).mtimeMs).toBe(mtime);
    expect(readFileSync(item.path, 'utf8')).toBe('BBBBB');
  });

  it('never writes to a folder that is named like the target; the file gets (2)', async () => {
    const { h, out } = await setup();
    mkdirSync(P901(out), { recursive: true }); // a folder where the file would go
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(statSync(P901(out)).isDirectory()).toBe(true);
    expect(readFileSync(P901(out).replace('.pdf', ' (2).pdf'), 'utf8')).toBe('BBBBB');
  });

  it('follows a mapping file: the deepest mapped group, then the default subfolder, then the file name template', async () => {
    const { h, out } = await setup();
    const root = join(h.dir, 'Verwaltung');
    mkdirSync(root); // a mapped root is never made: it has to be there
    const mappingPath = join(h.dir, 'mapping.json');
    writeFileSync(
      mappingPath,
      JSON.stringify({
        properties: { '101': root },
        groups: { Wirtschaftspläne: 'WP' },
        defaultSubfolder: 'Sonstiges',
        filename: '{date}_{title}{ext}',
      }),
    );
    expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(readFileSync(join(root, 'WP', '2026-11-30_WP 2027.pdf'), 'utf8')).toBe('AAAA');
    expect(readFileSync(join(root, 'Sonstiges', '2026-05-02_Einzelabrechnung.pdf'), 'utf8')).toBe(
      'BBBBB',
    );
    expect(
      readFileSync(join(root, 'Sonstiges', '2026-03-01_Hausordnung.pdf')).equals(CONTENT[904]!),
    ).toBe(true);
    expect(
      readFileSync(join(out, 'account', 'Abrechnungen', '2026-12-16_Rundschreiben.pdf'), 'utf8'),
    ).toBe('CC');
    expect(existsSync(join(out, 'Musterhaus'))).toBe(false); // the mapped property has no folder under --out
  });

  it('stops before writing anything when only some documents are in the mapping and there is no output folder', async () => {
    const { h, fake } = await setup();
    const root = join(h.dir, 'Verwaltung');
    const mappingPath = join(h.dir, 'mapping.json');
    writeFileSync(mappingPath, JSON.stringify({ properties: { '101': root } }));
    expect(await h.run('config', 'set', 'sync.mapping', mappingPath)).toBe(0);
    // The mapping has every property, but three of the documents (902, 903, 905) have no property: no mapping places them, so
    // they need --out, and nothing may be written. The message says why.
    expect(await h.run('documents', 'sync')).toBe(4);
    expect(h.err()).toContain('--out');
    expect(h.err()).toContain(
      'no output folder for documents outside the sync mapping (those of a property that is not in it, or with no property at all)',
    );
    expect(downloads(fake)).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it('needs an output folder when there is neither --out nor a mapping, says so without a word about a mapping, and writes nothing', async () => {
    const { h, fake } = await setup();
    const untouched = tree(h.dir);
    expect(await h.run('documents', 'sync')).toBe(4);
    expect(h.err()).toContain('--out');
    expect(h.err()).toContain('no output folder');
    expect(h.err()).not.toContain('mapping');
    expect(downloads(fake)).toBe(0);
    expect(tree(h.dir)).toEqual(untouched);
  });

  it('takes the output folder from the config when --out is not given', async () => {
    const { h } = await setup();
    expect(await h.run('config', 'set', 'sync.out', join(h.dir, 'configured'))).toBe(0);
    expect(await h.run('documents', 'sync')).toBe(0);
    expect(existsSync(P900(join(h.dir, 'configured')))).toBe(true);
  });

  it('resolves --out against the working directory, and --out wins over the config', async () => {
    const { h } = await setup();
    expect(await h.run('config', 'set', 'sync.out', join(h.dir, 'configured'))).toBe(0);
    expect(await h.run('documents', 'sync', '--out', 'relative')).toBe(0);
    expect(existsSync(P900(join(h.dir, 'relative')))).toBe(true);
    expect(existsSync(join(h.dir, 'configured'))).toBe(false);
  });

  it('never writes to the portal', async () => {
    const { h, fake, out } = await setup();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(portalWrites(fake)).toEqual([]);
  });

  it('writes a file that would open by itself under a name with an underscore, in a dry run and a real run alike, and a document type as it is', async () => {
    const fake = portalOf({
      properties: [{ id: 101, name: 'Haus' }],
      docs: {
        101: [
          { id: 1, fileId: 1, title: 'Setup', date: '2026-01-02T00:00:00' },
          { id: 2, fileId: 2, title: 'Plan', date: '2026-01-02T00:00:00' },
        ],
      },
      files: { 1: { name: 'setup.HTA', content: 'one' }, 2: { name: 'plan.pdf', content: 'two' } },
    });
    const h = harness({ fetch: fake.fetch });
    await seedLogin(h);
    const out = join(h.dir, 'out');
    const expected = [
      join(out, 'Haus', '2026-01-02 Plan.pdf'),
      join(out, 'Haus', '2026-01-02 Setup.hta_'),
    ];
    expect(await h.run('--json', 'documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => i.path).sort()).toEqual(expected);
    h.reset();
    expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
    expect((JSON.parse(h.out()).items as Item[]).map((i) => i.path).sort()).toEqual(expected);
    expect(readFileSync(expected[1]!, 'utf8')).toBe('one');
    expect(tree(out)).toEqual([
      'Haus/',
      'Haus/2026-01-02 Plan.pdf (3)',
      'Haus/2026-01-02 Setup.hta_ (3)',
    ]);
  });

  it('prints what it did, and what it left alone', async () => {
    const { h, out } = await setup();
    mkdirSync(join(out, 'Musterhaus', 'Abrechnungen'), { recursive: true });
    writeFileSync(P901(out), 'XXXXX');
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).toContain(`new      ${P900(out)}`);
    expect(h.out()).toContain(`new (2)  ${P901(out).replace('.pdf', ' (2).pdf')}`);
    expect(h.out()).toContain(
      'Wrote 6 file(s) (1 under a new name); 0 already present; 0 synced before.',
    );
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out)).toBe(0);
    expect(h.out()).toBe('Wrote 0 file(s); 0 already present; 6 synced before.\n');
    h.reset();
    expect(await h.run('documents', 'sync', '--out', out, '--dry-run')).toBe(0);
    expect(h.out()).toContain('Would write 0 file(s); 0 already present; 6 synced before.');
    expect(h.out()).toContain('Dry run: nothing was written.');
  });
});

describe('layout helpers', () => {
  const doc = (
    title: string | null,
    extra: Partial<CollectedDocument['doc']> = {},
    group = 'Plans',
  ) =>
    ({
      doc: { id: 1, fileId: 9, title, date: '2026-01-02T00:00:00', ...extra },
      property: undefined,
      unitId: undefined,
      groupPath: group ? [{ id: 4, name: group }] : [],
    }) as unknown as CollectedDocument;

  it('builds safe file names and keeps the extension', () => {
    expect(extensionOf('a.PDF')).toBe('.pdf');
    expect(extensionOf('noext')).toBe('');
    expect(extensionOf('a.abcdefghij')).toBe('.abcdefghij'); // up to ten characters, as sanitizeSegment keeps
    expect(extensionOf('a.abcdefghijk')).toBe('');
    expect(renderFilename('{date} {title}{ext}', doc('Plan: 2027/28'), 'x.pdf')).toBe(
      '2026-01-02 Plan_ 2027_28.pdf',
    );
    expect(renderFilename('{date} {title}{ext}', doc(null), 'scan 7.pdf')).toBe(
      '2026-01-02 scan 7.pdf',
    );
    expect(renderFilename('{date} {title}{ext}', doc(null), null)).toBe('2026-01-02 document-1');
    const long = renderFilename('{date} {title}{ext}', doc('x'.repeat(300)), 'x.pdf');
    expect(long.endsWith('.pdf')).toBe(true);
    expect([...long]).toHaveLength(120);
  });

  it('cuts a long name by UTF-8 bytes too, and still keeps the extension', () => {
    const name = renderFilename('{date} {title}{ext}', doc('ä'.repeat(200)), 'x.pdf');
    expect(name.endsWith('.pdf')).toBe(true);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  });

  it('uses the portal day (Berlin) for {date}, the creation date when there is no date, and "undated" without either', () => {
    expect(renderFilename('{date}', doc('t', { date: '2026-12-15T23:00:00Z' }), null)).toBe(
      '2026-12-16',
    ); // Berlin midnight, not the day before
    expect(
      renderFilename('{date}', doc('t', { date: null, created: '2026-03-04T10:00:00Z' }), null),
    ).toBe('2026-03-04');
    expect(
      renderFilename('{date}', doc('t', { date: 'soon', created: '2026-03-04T10:00:00Z' }), null),
    ).toBe('2026-03-04');
    expect(renderFilename('{date}', doc('t', { date: null, created: null }), null)).toBe('undated');
  });

  it('fills {fileId}, {group} and {ext}, and puts the extension where the template says', () => {
    expect(renderFilename('{group}_{fileId}{ext}', doc('t'), 'a.PDF')).toBe('Plans_9.pdf');
    expect(renderFilename('{ext} {title}', doc('t'), 'a.pdf')).toBe('_pdf t'); // no hidden file: a leading dot is replaced
    expect(renderFilename('{title}', doc('t'), 'a.pdf')).toBe('t'); // a template without {ext} has none
    expect(renderFilename('{group}', doc('t', {}, ''), null)).toBe('_'); // no group: an empty name is made safe
  });

  it('pastes a title as it is: "$&", "$`" and "$\'" mean nothing, and no placeholder in it is expanded', () => {
    expect(renderFilename('[{title}]{ext}', doc('a $& b'), 'x.pdf')).toBe('[a $& b].pdf');
    expect(renderFilename('[{title}]{ext}', doc('a $` b'), 'x.pdf')).toBe('[a $` b].pdf');
    expect(renderFilename('<{title}>{ext}', doc("a $' b"), 'x.pdf')).toBe("_a $' b_.pdf"); // < and > are replaced, the rest of the template is not pasted in
    expect(renderFilename('{title}-{fileId}{ext}', doc('{fileId}{ext}{date}'), 'x.pdf')).toBe(
      '{fileId}{ext}{date}-9.pdf',
    );
  });

  it('marks a file that would open by itself with an underscore: a download has no Mark of the Web everywhere, so nothing but a document type may keep its extension', () => {
    expect(renderFilename('{date} {title}{ext}', doc('Plan'), 'evil.HTA')).toBe(
      '2026-01-02 Plan.hta_',
    );
    expect(renderFilename('{date} {title}{ext}', doc('Plan'), 'Plan.svg')).toBe(
      '2026-01-02 Plan.svg_',
    );
    expect(renderFilename('{date} {title}{ext}', doc('Plan'), 'Plan.XLSM')).toBe(
      '2026-01-02 Plan.xlsm_',
    );
    expect(renderFilename('{date} {title}{ext}', doc('Plan'), 'Plan.url')).toBe(
      '2026-01-02 Plan.url_',
    );
    expect(renderFilename('{date} {title}{ext}', doc('Plan'), 'Plan.PDF')).toBe(
      '2026-01-02 Plan.pdf',
    ); // a document type is kept
    // also from the title, with a template that does not append the extension, and with an extension {ext} does not know
    expect(renderFilename('{title}', doc('x.settingcontent-ms'), null)).toBe(
      'x.settingcontent-ms_',
    );
    expect(renderFilename('{title}', doc('desktop.ini'), null)).toBe('desktop.ini_');
    expect(renderFilename('{title}.hta', doc('Plan'), null)).toBe('Plan.hta_');
    // and a title that only contains one is a document
    expect(renderFilename('{title}{ext}', doc('Setup.hta Anleitung'), 'x.pdf')).toBe(
      'Setup.hta Anleitung.pdf',
    );
    const long = renderFilename('{date} {title}{ext}', doc('x'.repeat(300)), 'x.hta');
    expect([...long]).toHaveLength(120);
    expect(long.endsWith('.hta_')).toBe(true);
    expect(
      Buffer.byteLength(renderFilename('{title}{ext}', doc('ä'.repeat(200)), 'x.hta')),
    ).toBeLessThanOrEqual(200);
  });

  it('makes reserved and hostile names safe', () => {
    expect(renderFilename('{title}{ext}', doc('CON'), 'x.pdf')).toBe('_CON.pdf');
    expect(renderFilename('{title}{ext}', doc('..\\..\\evil'), 'x.pdf')).toBe('___.._evil.pdf');
    expect(renderFilename('{title}', doc('a/b\\c:d'), null)).toBe('a_b_c_d');
  });
});

describe('the mapping file', () => {
  const write = (dir: string, content: unknown, name = 'm.json') => {
    const path = join(dir, name);
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
    return path;
  };

  it('refuses a mapping that leaves its root', () => {
    const h = harness();
    const path = write(h.dir, { groups: { A: '../elsewhere' } });
    expect(() => loadMapping(path)).toThrow(/inside its root/);
  });

  it.each([
    '..',
    '../x',
    'a/../b',
    'a\\..\\b',
    'a/..',
    '.. ',
    '...',
    '/etc',
    '\\Windows',
    '\\\\server\\share',
    '//server/share',
    'C:\\Windows',
    'C:/Windows',
    'C:',
    'c:relative',
  ])('refuses the subfolder %j, in a group and as the default', (sub) => {
    const h = harness();
    expect(() => loadMapping(write(h.dir, { groups: { A: sub } }))).toThrow(/inside its root/);
    expect(() => loadMapping(write(h.dir, { defaultSubfolder: sub }, 'd.json'))).toThrow(
      /inside its root/,
    );
  });

  it.each(['WP', 'WP/2027', 'a\\b', '', '.', 'Wirtschaftspläne', 'a.b', '..a', 'a..b'])(
    'accepts the subfolder %j',
    (sub) => {
      const h = harness();
      expect(loadMapping(write(h.dir, { groups: { A: sub } })).groups.A).toBe(sub);
    },
  );

  it('resolves a property folder against the mapping file, and takes an absolute one as it is', () => {
    const h = harness();
    const m = loadMapping(
      write(h.dir, { properties: { '1': 'rel/folder', '2': join(h.dir, 'abs') } }),
    );
    expect(m.properties['1']).toBe(join(h.dir, 'rel', 'folder'));
    expect(m.properties['2']).toBe(join(h.dir, 'abs'));
    expect(m.filename).toBe('{date} {title}{ext}');
  });

  it.each(['', ' ', '\t', '  \n'])(
    'refuses an empty property folder (%j): it would be the folder of the mapping file itself',
    (folder) => {
      const h = harness();
      expect(() => loadMapping(write(h.dir, { properties: { '101': folder } }))).toThrow(
        /properties\.101 .*(empty|name the folder)/,
      );
    },
  );

  it('reads a file that starts with a byte order mark, as Notepad writes it', () => {
    const h = harness();
    expect(
      loadMapping(write(h.dir, `\ufeff${JSON.stringify({ defaultSubfolder: 'X' })}`))
        .defaultSubfolder,
    ).toBe('X');
  });

  it('says what is wrong with a file that is missing, not JSON, or of the wrong shape (exit 4)', async () => {
    const { h, fake, out } = await setup();
    for (const [content, text] of [
      [undefined, 'cannot read'],
      ['{ not json', 'not valid JSON'],
      [JSON.stringify({ properties: { '101': 5 } }), 'properties.101'],
      [JSON.stringify({ groups: { A: '..' } }), 'groups.A'],
      [JSON.stringify({ properties: { '101': ' ' } }), 'properties.101'],
    ] as const) {
      const path = join(h.dir, 'bad.json');
      if (content !== undefined) writeFileSync(path, content);
      h.reset();
      expect(await h.run('config', 'set', 'sync.mapping', path)).toBe(0);
      expect(await h.run('documents', 'sync', '--out', out)).toBe(4);
      expect(h.err()).toContain(text);
      expect(downloads(fake)).toBe(0);
      expect(existsSync(out)).toBe(false);
    }
  });

  describe('targetFor', () => {
    const property = { id: 101, tenantId: 9, name: 'Musterhaus' } as unknown as PropertyRead;
    const d = (names: [number, string][], over: Partial<CollectedDocument> = {}) =>
      ({
        doc: { id: 1, fileId: 9, title: 'T', date: '2026-01-02T00:00:00' },
        property,
        unitId: undefined,
        groupPath: names.map(([id, name]) => ({ id, name })),
        ...over,
      }) as unknown as CollectedDocument;
    const mapping = (m: Partial<Mapping>, root = '/r'): Mapping => ({
      properties: { '101': root },
      groups: {},
      filename: '{title}{ext}',
      ...m,
    });
    const at = (target: { path: string }, root = '/r') =>
      target.path.slice(join(root).length + 1).split(/[\\/]/);

    it('lets the deepest mapped group choose, by id before name, then the default, then the group path', () => {
      const chain: [number, string][] = [
        [1, 'Top'],
        [2, 'Mid'],
        [3, 'Leaf'],
      ];
      expect(
        at(targetFor(d(chain), 'a.pdf', mapping({ groups: { Top: 'A', Mid: 'B' } }), undefined)),
      ).toEqual(['B', 'T.pdf']);
      expect(
        at(
          targetFor(
            d(chain),
            'a.pdf',
            mapping({ groups: { Top: 'A', Mid: 'B', '2': 'C' } }),
            undefined,
          ),
        ),
      ).toEqual(['C', 'T.pdf']);
      expect(
        at(
          targetFor(
            d(chain),
            'a.pdf',
            mapping({ groups: { Leaf: 'L/M' }, defaultSubfolder: 'D' }),
            undefined,
          ),
        ),
      ).toEqual(['L', 'M', 'T.pdf']);
      expect(
        at(
          targetFor(
            d(chain),
            'a.pdf',
            mapping({ groups: { Other: 'O' }, defaultSubfolder: 'D' }),
            undefined,
          ),
        ),
      ).toEqual(['D', 'T.pdf']);
      expect(
        at(targetFor(d(chain), 'a.pdf', mapping({ groups: { Other: 'O' } }), undefined)),
      ).toEqual(['Top', 'Mid', 'Leaf', 'T.pdf']);
      expect(at(targetFor(d([]), 'a.pdf', mapping({}), undefined))).toEqual(['T.pdf']);
    });

    it('marks only the file, never a folder: a group or a mapped subfolder with a dot in its name stays as it is', () => {
      const chain: [number, string][] = [
        [1, 'Protokolle 2026.12'],
        [2, 'Archiv.hta'],
      ];
      expect(at(targetFor(d(chain), 'a.hta', mapping({}), undefined))).toEqual([
        'Protokolle 2026.12',
        'Archiv.hta',
        'T.hta_',
      ]);
      expect(
        at(
          targetFor(
            d(chain),
            'a.pdf',
            mapping({ groups: { 'Archiv.hta': 'Alt.url/Protokolle 2026.12' } }),
            undefined,
          ),
        ),
      ).toEqual(['Alt.url', 'Protokolle 2026.12', 'T.pdf']);
      const byDefault = targetFor(d(chain), 'a.hta', undefined, '/out');
      expect(byDefault.path.slice(join('/out').length + 1).split(/[\\/]/)).toEqual([
        'Musterhaus',
        'Protokolle 2026.12',
        'Archiv.hta',
        '2026-01-02 T.hta_',
      ]);
    });

    it('an empty default subfolder puts the document in the root itself', () => {
      expect(
        at(targetFor(d([[1, 'G']]), 'a.pdf', mapping({ defaultSubfolder: '' }), undefined)),
      ).toEqual(['T.pdf']);
    });

    it('treats a group named like something on Object.prototype as a group like any other', () => {
      for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
        const target = targetFor(
          d([[1, name]]),
          'a.pdf',
          mapping({ groups: { Other: 'O' }, defaultSubfolder: 'D' }),
          undefined,
        );
        expect(at(target), name).toEqual(['D', 'T.pdf']);
      }
    });

    it('keeps whatever the portal calls a group, a property or a file inside the folder it belongs to', () => {
      const hostile = [
        '..',
        '.',
        '../../x',
        '..\\..\\x',
        'C:\\Windows',
        '\\\\server\\share',
        '/etc/passwd',
        'a/../../b',
        'CON',
        ' ',
        '...',
        '',
      ];
      const below = (path: string, root: string) => path.slice(root.length + 1).split(/[\\/]/);
      const plain = (segments: string[]) =>
        segments.every((s) => s !== '..' && s !== '.' && s !== '');
      for (const name of hostile) {
        // with a mapping and no group mapped: the group path below the root
        const mapped = targetFor(
          d([
            [1, name],
            [2, name],
          ]),
          name + '.pdf',
          mapping({}, '/r'),
          undefined,
        );
        expect(mapped.path.startsWith(join('/r') + sep), name).toBe(true);
        const mappedSegments = below(mapped.path, join('/r'));
        expect(mappedSegments, name).toHaveLength(3); // two groups and the file: nothing a name holds makes another level
        expect(plain(mappedSegments), name).toBe(true);
        // the default layout: the property, the groups, the file
        const property = { id: 5, tenantId: 9, name } as unknown as PropertyRead;
        const byDefault = targetFor(
          d(
            [
              [1, name],
              [2, name],
            ],
            { property },
          ),
          name + '.pdf',
          undefined,
          '/out',
        );
        expect(byDefault.root.startsWith(join('/out') + sep), name).toBe(true);
        expect(below(byDefault.root, join('/out')), name).toHaveLength(1);
        expect(byDefault.path.startsWith(byDefault.root + sep), name).toBe(true);
        const defaultSegments = below(byDefault.path, byDefault.root);
        expect(defaultSegments, name).toHaveLength(3);
        expect(plain(defaultSegments), name).toBe(true);
      }
    });

    it('stops at a path that would lie outside its root', () => {
      expect(() => assertInside(join('/r'), join('/r', '..', 'x', 'f.pdf'))).toThrow(/outside/);
      expect(() => assertInside(join('/r'), join('/r', 'a', 'f.pdf'))).not.toThrow();
      expect(() => assertInside(join('/r'), join('/rr', 'f.pdf'))).toThrow(/outside/);
      expect(() => assertInside(join('/r'), join('/r'))).toThrow(/outside/); // the root itself is no file in it
    });

    describe('assertInside, with links on the way', () => {
      const folderLink = (target: string, path: string) =>
        symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
      const leadsOut = (root: string, path: string) =>
        `${path} leads out of ${root} through a link; nothing was written`;
      const thrown = (fn: () => void): { message: string; hint?: string; exitCode: number } => {
        try {
          fn();
        } catch (e) {
          return e as { message: string; hint?: string; exitCode: number };
        }
        throw new Error('expected a throw');
      };

      it('refuses a target whose folder is a link that leads out of the root, with a message that is not about a bug', () => {
        const h = harness();
        const root = join(h.dir, 'root');
        const outside = join(h.dir, 'outside');
        mkdirSync(root);
        mkdirSync(outside);
        folderLink(outside, join(root, 'Link'));
        for (const path of [
          join(root, 'Link', 'f.pdf'),
          join(root, 'Link', 'deeper', 'still', 'f.pdf'),
        ]) {
          const e = thrown(() => assertInside(root, path, 'win32'));
          expect(e.message).toBe(leadsOut(root, path));
          expect(e.exitCode).toBe(4);
          expect(e.hint).not.toMatch(/bug/i);
          expect(e.hint).toBeTruthy();
        }
        expect(readdirSyncOf(outside)).toEqual([]); // looking made nothing
      });

      it('refuses a link that leads nowhere', () => {
        const h = harness();
        const root = join(h.dir, 'root');
        const gone = join(h.dir, 'gone');
        mkdirSync(root);
        mkdirSync(gone);
        folderLink(gone, join(root, 'Link'));
        rmSync(gone, { recursive: true });
        expect(
          thrown(() => assertInside(root, join(root, 'Link', 'a', 'f.pdf'), 'win32')).message,
        ).toBe(leadsOut(root, join(root, 'Link', 'a', 'f.pdf')));
      });

      it('allows a link that stays inside the root, a root that is a link, and folders that are not there yet', () => {
        const h = harness();
        const root = join(h.dir, 'root');
        mkdirSync(join(root, 'Real'), { recursive: true });
        folderLink(join(root, 'Real'), join(root, 'Alias'));
        expect(() => assertInside(root, join(root, 'Alias', 'f.pdf'), 'win32')).not.toThrow();
        expect(() =>
          assertInside(root, join(root, 'Alias', 'new', 'er', 'f.pdf'), 'win32'),
        ).not.toThrow();
        expect(() => assertInside(root, join(root, 'Real', 'f.pdf'), 'win32')).not.toThrow();
        expect(() =>
          assertInside(root, join(root, 'nothing', 'yet', 'f.pdf'), 'win32'),
        ).not.toThrow();
        const viaLink = join(h.dir, 'viaLink');
        folderLink(root, viaLink);
        expect(() => assertInside(viaLink, join(viaLink, 'Real', 'f.pdf'), 'win32')).not.toThrow();
        expect(() =>
          assertInside(join(h.dir, 'no-root'), join(h.dir, 'no-root', 'a', 'f.pdf'), 'win32'),
        ).not.toThrow(); // a root that is not there has no link in it
      });

      it('is not fooled by a name that merely starts like the root', () => {
        const h = harness();
        const root = join(h.dir, 'root');
        const sibling = join(h.dir, 'root-other');
        mkdirSync(root);
        mkdirSync(sibling);
        folderLink(sibling, join(root, 'Link'));
        expect(thrown(() => assertInside(root, join(root, 'Link', 'f.pdf'), 'win32')).message).toBe(
          leadsOut(root, join(root, 'Link', 'f.pdf')),
        );
      });
    });

    it('falls back to the property id for a property without a name, and uses the account folder without a property', () => {
      const noName = d([], {
        property: { id: 5, tenantId: 9, name: ' ' } as unknown as PropertyRead,
      });
      expect(targetFor(noName, 'a.pdf', undefined, '/out').root).toBe(join('/out', 'property-5'));
      expect(targetFor(d([], { property: undefined }), 'a.pdf', undefined, '/out').root).toBe(
        join('/out', 'account'),
      );
    });

    it('refuses to make a default target without an output folder', () => {
      expect(() => targetFor(d([]), 'a.pdf', undefined, undefined)).toThrow(/no output folder/);
    });
  });
});

describe('property folders', () => {
  const props = (...items: [number, string | null][]) =>
    items.map(([id, name]) => ({ id, tenantId: 9, name })) as unknown as PropertyRead[];
  const folders = (list: PropertyRead[], platform: NodeJS.Platform) =>
    Object.fromEntries(propertyFolders(list, platform));

  it('is the name of the property, or property-<id> without one, when no other property has it', () => {
    expect(
      folders(props([1, 'Musterhaus'], [2, 'Gartenweg 3'], [3, null], [4, '  ']), 'linux'),
    ).toEqual({
      1: 'Musterhaus',
      2: 'Gartenweg 3',
      3: 'property-3',
      4: 'property-4',
    });
  });

  it.each(['win32', 'darwin'] as const)(
    'adds (<id>) to every property whose name is the same after sanitising and folding case (%s)',
    (platform) => {
      expect(
        folders(
          props([1, 'Haus'], [2, 'haus'], [3, 'HAUS '], [4, 'Other'], [5, 'A/B'], [6, 'A:B']),
          platform,
        ),
      ).toEqual({
        1: 'Haus (1)',
        2: 'haus (2)',
        3: 'HAUS (3)',
        4: 'Other',
        5: 'A_B (5)',
        6: 'A_B (6)',
      });
    },
  );

  it('keeps names that differ in case apart on Linux, where they are two folders, but not names that are the same', () => {
    expect(folders(props([1, 'Haus'], [2, 'haus'], [3, 'Hof'], [4, 'Hof']), 'linux')).toEqual({
      1: 'Haus',
      2: 'haus',
      3: 'Hof (3)',
      4: 'Hof (4)',
    });
  });

  it('does not depend on the order of the properties', () => {
    const list = props([1, 'Haus'], [2, 'haus'], [3, 'Hof'], [4, 'account'], [5, 'Hof']);
    expect(folders([...list].reverse(), 'win32')).toEqual(folders(list, 'win32'));
    expect(folders([list[2]!, list[0]!, list[4]!, list[1]!, list[3]!], 'win32')).toEqual(
      folders(list, 'win32'),
    );
  });

  it('keeps the folder of the documents with no property for them: a property named account, in any case, gets (<id>)', () => {
    expect(
      folders(props([1, 'account'], [2, 'Account'], [3, 'ACCOUNT'], [4, 'accounts']), 'linux'),
    ).toEqual({
      1: 'account (1)',
      2: 'Account (2)',
      3: 'ACCOUNT (3)',
      4: 'accounts',
    });
  });

  it('takes a name that was typed with an accent and one that was composed for the same', () => {
    expect(folders(props([1, 'Caf\u00e9'], [2, 'Cafe\u0301']), 'linux')).toEqual({
      1: 'Caf\u00e9 (1)',
      2: 'Caf\u00e9 (2)',
    });
  });

  it('counts the fallback name too: a property called property-7 and one without a name', () => {
    expect(folders(props([7, null], [8, 'property-7']), 'linux')).toEqual({
      7: 'property-7 (7)',
      8: 'property-7 (8)',
    });
  });

  it('is used for the default layout, and ignored by a mapped property', () => {
    const doc = (id: number) =>
      ({
        doc: { id: 1, fileId: 9, title: 'T' },
        property: { id, tenantId: 9, name: 'Haus' },
        unitId: undefined,
        groupPath: [],
      }) as unknown as CollectedDocument;
    const map = propertyFolders(props([1, 'Haus'], [2, 'Haus']), 'linux');
    expect(targetFor(doc(2), 'a.pdf', undefined, '/out', map).root).toBe(join('/out', 'Haus (2)'));
    const mapped: Mapping = { properties: { '2': '/r' }, groups: {}, filename: '{title}{ext}' };
    expect(targetFor(doc(2), 'a.pdf', mapped, '/out', map).root).toBe('/r');
  });

  it('shows in a dry run, and writes, the same paths whichever property comes first', async () => {
    const files = { 1: { name: 'a.pdf', content: 'one' }, 2: { name: 'b.pdf', content: 'two' } };
    const spec = (order: number[]) => ({
      properties: order.map((id) => ({ id, name: 'Haus' })),
      docs: {
        101: [{ id: 1, fileId: 1, title: 'Plan', date: '2026-01-02T00:00:00' }],
        102: [{ id: 2, fileId: 2, title: 'Plan', date: '2026-01-02T00:00:00' }],
      },
      files,
    });
    for (const order of [
      [101, 102],
      [102, 101],
    ]) {
      const fake = portalOf(spec(order));
      const h = harness({ fetch: fake.fetch });
      await seedLogin(h);
      const out = join(h.dir, 'out');
      expect(await h.run('--json', 'documents', 'sync', '--out', out)).toBe(0);
      expect((JSON.parse(h.out()).items as Item[]).map((i) => i.path).sort()).toEqual([
        join(out, 'Haus (101)', '2026-01-02 Plan.pdf'),
        join(out, 'Haus (102)', '2026-01-02 Plan.pdf'),
      ]);
    }
  });
});
