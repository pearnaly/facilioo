import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json, page, type FakeApi } from '../../client/test/helpers.js';
import { configPath, loadConfig, saveConfig } from '../src/config.js';
import { rememberInboxTime } from '../src/commands/inbox.js';
import { CliError, EXIT } from '../src/errors.js';
import {
  documentPortal,
  keepByPartyFilters,
  noticeSearch,
  seedLogin,
  type PartyFields,
} from './fixtures.js';
import { harness } from './harness.js';
import { configured, EMAIL, LIVE, seed, thrown } from './session-helpers.js';

// What saveConfig and loadConfig do when a test sets a failure: they throw it. Otherwise they are the real ones.
const failing = vi.hoisted(() => ({
  save: undefined as Error | undefined,
  load: undefined as Error | undefined,
}));
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    saveConfig: (dir: string, cfg: Parameters<typeof actual.saveConfig>[1]) => {
      if (failing.save) throw failing.save;
      actual.saveConfig(dir, cfg);
    },
    loadConfig: (dir: string) => {
      if (failing.load) throw failing.load;
      return actual.loadConfig(dir);
    },
  };
});
afterEach(() => {
  failing.save = undefined;
  failing.load = undefined;
});

const NOTICE_ITEMS = [{ id: 5, subject: 'Wasser abgestellt', created: '2026-12-10T08:00:00Z' }];
const NOTICES = page(NOTICE_ITEMS);

/**
 * The six files of documentPortal(), with the times of their creation and last change, which the inbox shows and sorts by
 * (it is not the order of their own dates): 902 was created last, 900 was changed last of the others, 901 is the oldest.
 */
const FILES: Record<number, PartyFields & Record<string, unknown>> = {
  900: {
    id: 10,
    fileId: 900,
    title: 'WP 2027',
    groupId: 2,
    date: '2026-11-30T00:00:00',
    created: '2026-11-02T08:00:00Z',
    lastModified: '2026-12-18T09:00:00Z',
  },
  901: {
    id: 11,
    fileId: 901,
    title: 'Einzelabrechnung',
    groupId: 1,
    date: '2026-05-02T00:00:00',
    created: '2026-05-03T08:00:00Z',
    unitId: 201, // on a unit; names the account's own party and says isSharedForParty: true, as in documentPortal()
    partyId: 55,
    isSharedForParty: true,
  },
  902: {
    id: 12,
    fileId: 902,
    title: 'Rundschreiben',
    groupId: 1,
    date: '2026-12-15T23:00:00Z',
    created: '2026-12-19T23:30:00Z',
    partyId: 55, // party only: no property, no unit, no contract
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
  903: {
    id: 13,
    fileId: 903,
    title: 'Mietvertrag',
    groupId: 3,
    date: '2026-01-10T00:00:00',
    created: '2026-12-01T08:00:00Z',
    lastModified: '2026-12-05T08:00:00Z',
    partyId: 55,
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
  904: {
    id: 14,
    fileId: 904,
    title: 'Hausordnung',
    groupId: 3,
    date: '2026-03-01T00:00:00',
    created: '2026-12-10T08:00:00Z',
  },
  905: {
    id: 15,
    fileId: 905,
    title: 'Beschlussvorlage',
    groupId: 3,
    date: '2026-02-20T00:00:00',
    created: '2026-11-25T08:00:00Z',
    partyId: 66, // another party than the account's own
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
};

type SearchBody = {
  propertyId?: number;
  unitId?: number;
  entranceId?: number;
  partyId?: number;
  isSharedForParty?: boolean;
};

/**
 * What documentPortal()'s searches answer, as the files above: by property, entrance and unit as it does, and for the party
 * filters as the portal applies them (keepByPartyFilters: `isSharedForParty: true` is a party only, `partyId` must match too).
 */
function documentsFor(body: unknown): object[] {
  const b = body as SearchBody;
  if (b.propertyId === 101) return [FILES[900]!];
  if (b.entranceId === 150) return [FILES[904]!];
  if (b.unitId === 201) return [FILES[900]!, FILES[901]!];
  if (b.partyId !== undefined || b.isSharedForParty === true)
    return keepByPartyFilters([FILES[901]!, FILES[902]!, FILES[903]!, FILES[905]!], b);
  return [];
}

async function setup() {
  const fake = documentPortal()
    .on('POST', '/api/documents/search', (_req, body) => json(200, page(documentsFor(body))))
    .on('POST', '/api/notices/search', noticeSearch(NOTICE_ITEMS))
    .on(
      'POST',
      '/api/process-feeds/search',
      page([
        { id: 81, processId: 40, text: '<p>Techniker kommt</p>', created: '2026-12-11T09:00:00Z' },
      ]),
    )
    .on('POST', '/api/conferences/search', page([]))
    .on('POST', '/api/work-order-appointment-requests/search', json(403));
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return { h, fake, dir: h.deps.env.FACILIOO_CONFIG_DIR! };
}

/** The changedSince of the last search that is sent with one (the notice search is not: the portal fails it, design 2.7). */
const sinceSent = (fake: FakeApi) =>
  (
    fake.callsTo('POST', '/api/process-feeds/search').at(-1)?.body as
      { changedSince?: string } | undefined
  )?.changedSince;
const remembered = (configDir: string) => loadConfig(configDir).inbox.home;
/** Makes the CLI think that the inbox was last run at that time. */
function remember(dir: string, iso: string): void {
  const config = loadConfig(dir);
  config.inbox.home = iso;
  saveConfig(dir, config);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Json = {
  since: string;
  until: string;
  sections: {
    key: string;
    available: boolean;
    entries: {
      id: number;
      date: string | null;
      documentDate?: string | null;
      title: string;
      context?: string;
    }[];
  }[];
};
const entriesOf = (out: string, key: string) =>
  (JSON.parse(out) as Json).sections.find((s) => s.key === key)!.entries;

describe('inbox', () => {
  it('shows the last 30 days the first time, then remembers when it ran', async () => {
    const { h, fake, dir } = await setup();
    expect(await h.run('inbox')).toBe(0);
    expect(sinceSent(fake)).toBe('2026-11-20T12:00:00.000Z'); // the default has no overlap
    expect(h.out()).toContain('Wasser abgestellt');
    expect(h.out()).toContain('Techniker kommt  [process 40]');
    expect(h.out()).toContain('WP 2027');
    expect(h.out()).toContain("Owners' meetings: nothing new");
    expect(h.out()).toContain('Appointment requests: not available on this portal');
    expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
    expect(fake.callsTo('GET', '/api/properties')).toHaveLength(1); // the documents section asks for the properties once

    h.setNow(new Date('2026-12-21T08:00:00Z'));
    expect(await h.run('inbox')).toBe(0);
    expect(sinceSent(fake)).toBe('2026-12-20T11:55:00.000Z'); // five minutes before the remembered time
    expect(remembered(dir)).toBe('2026-12-21T08:00:00.000Z'); // the start of the run, with no overlap in it
  });

  it('works on a portal that answers 500 for the units of a property, and never asks for them', async () => {
    const { h, fake } = await setup();
    expect(await h.run('inbox')).toBe(0);
    expect(h.out()).toContain('WP 2027');
    expect(h.out()).toContain('Hausordnung');
    expect(
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname)),
    ).toEqual([]);
  });

  it('fails, prints nothing and stores nothing when the entrance of a unit gives a portal error', async () => {
    const { h, fake, dir } = await setup();
    fake.on('GET', '/api/units/201/entrance', json(500));
    expect(await h.run('inbox')).toBe(2);
    expect(h.out()).toBe('');
    expect(remembered(dir)).toBeUndefined();
  });

  it('still shows the inbox when the portal refuses the entrance of one unit: its documents are found through the unit', async () => {
    const { h, fake } = await setup();
    fake.on('GET', '/api/units/201/entrance', json(403));
    expect(await h.run('--json', 'inbox')).toBe(0);
    expect(entriesOf(h.out(), 'documents').map((e) => e.id)).toEqual([
      902, 900, 904, 903, 905, 901,
    ]);
    expect(fake.callsTo('POST', '/api/documents/search').map((c) => c.body)).toContainEqual(
      expect.objectContaining({ unitId: 201 }),
    );
  });

  it('prints the time it looks back to, and each entry with the day it was last changed in the portal time zone, newest first', async () => {
    const { h } = await setup();
    expect(await h.run('inbox')).toBe(0);
    // 12:00 UTC is 13:00 in Berlin; 902 was created at 23:30 UTC on the 19th, which is the 20th in Berlin
    expect(h.out()).toBe(
      [
        'New since 2026-11-20 13:00:',
        'Documents (6)',
        '  2026-12-20  Rundschreiben  [Abrechnungen]  #902',
        '  2026-12-18  WP 2027  [Abrechnungen / Wirtschaftspläne]  #900',
        '  2026-12-10  Hausordnung  [Sonstiges]  #904',
        '  2026-12-05  Mietvertrag  [Sonstiges]  #903',
        '  2026-11-25  Beschlussvorlage  [Sonstiges]  #905',
        '  2026-05-03  Einzelabrechnung  [Abrechnungen]  #901',
        'Notices (1)',
        '  2026-12-10  Wasser abgestellt  #5',
        'Process feed (1)',
        '  2026-12-11  Techniker kommt  [process 40]  #81',
        "Owners' meetings: nothing new",
        'Appointment requests: not available on this portal',
        '',
      ].join('\n'),
    );
  });

  it('orders the entries of a section by the moment, not by the text', async () => {
    const { h, fake } = await setup();
    fake.on(
      'POST',
      '/api/notices/search',
      noticeSearch([
        { id: 1, subject: 'zehn Uhr in Berlin', created: '2026-12-01T10:00:00+02:00' }, // 08:00 UTC
        { id: 2, subject: 'neun Uhr UTC', created: '2026-12-01T09:00:00Z' },
        { id: 3, subject: 'ohne Datum', lastModified: '2026-12-02T00:00:00Z' }, // in the window by its change, not shown by a date
        { id: 4, subject: 'halb acht UTC', created: '2026-12-01T07:30:00Z' },
      ]),
    );
    expect(await h.run('--json', 'inbox')).toBe(0);
    expect(entriesOf(h.out(), 'notices').map((e) => e.id)).toEqual([2, 1, 4, 3]);
  });

  it('lists an entry once if the portal sends it twice, the first one', async () => {
    const { h, fake } = await setup();
    fake.on(
      'POST',
      '/api/notices/search',
      noticeSearch([
        { id: 5, subject: 'erste', created: '2026-12-10T08:00:00Z' },
        { id: 6, subject: 'andere', created: '2026-12-09T08:00:00Z' },
        { id: 5, subject: 'zweite', created: '2026-12-12T08:00:00Z' },
      ]),
    );
    expect(await h.run('--json', 'inbox')).toBe(0);
    expect(entriesOf(h.out(), 'notices').map((e) => [e.id, e.title])).toEqual([
      [5, 'erste'],
      [6, 'andere'],
    ]);
  });

  describe('the notices section: the portal fails a notice search with changedSince', () => {
    // The default window starts at 2026-11-20T12:00:00Z (30 days before the run).
    const IN = '2026-12-05T08:00:00Z';
    const OLD = '2026-10-01T08:00:00Z';

    async function noticesOf(items: object[], ...args: string[]) {
      const { h, fake } = await setup();
      fake.on('POST', '/api/notices/search', noticeSearch(items));
      expect(await h.run('--json', 'inbox', ...args), h.err()).toBe(0);
      return { fake, ids: entriesOf(h.out(), 'notices').map((e) => e.id), h };
    }

    it('asks for all notices, with no changedSince, and for nothing else about notices', async () => {
      const { fake } = await noticesOf([{ id: 1, created: IN }]);
      const searches = fake.callsTo('POST', '/api/notices/search');
      expect(searches).toHaveLength(1);
      expect(searches[0]?.body).toEqual({});
      expect(fake.callsTo('GET', '/api/notices')).toEqual([]);
      for (const call of searches) expect(call.body).not.toHaveProperty('changedSince');
    });

    it('reads every page of the notices, and finds the one that matches on the second', async () => {
      const { h, fake } = await setup();
      fake.on('POST', '/api/notices/search', (req, body) => {
        expect(body).not.toHaveProperty('changedSince');
        const n = Number(new URL(req.url).searchParams.get('PageNumber'));
        return json(
          200,
          n === 1
            ? page([{ id: 1, subject: 'alt', created: OLD }], true, 1)
            : page([{ id: 2, subject: 'neu', created: IN }], false, 2),
        );
      });
      expect(await h.run('--json', 'inbox')).toBe(0);
      expect(entriesOf(h.out(), 'notices').map((e) => [e.id, e.title])).toEqual([[2, 'neu']]);
      expect(fake.callsTo('POST', '/api/notices/search')).toHaveLength(2);
    });

    it('keeps the notices that were created or changed on or after the time, and leaves out the older ones', async () => {
      const { ids } = await noticesOf([
        { id: 1, created: IN }, // created in the window
        { id: 2, created: OLD }, // old
        { id: 3, created: OLD, lastModified: IN }, // old, but changed in the window
        { id: 4, created: IN, lastModified: OLD }, // created in the window (a change date before it does not matter)
        { id: 5, created: OLD, lastModified: OLD },
        { id: 6, lastModified: IN }, // no creation date
      ]);
      expect([...ids].sort()).toEqual([1, 3, 4, 6]);
    });

    it('is on or after: a notice at exactly the time is kept, one second before it is not', async () => {
      const { ids } = await noticesOf([
        { id: 1, created: '2026-11-20T12:00:00Z' },
        { id: 2, created: '2026-11-20T11:59:59Z' },
        { id: 3, created: '2026-11-20T11:59:59Z', lastModified: '2026-11-20T12:00:00.000Z' },
      ]);
      expect([...ids].sort()).toEqual([1, 3]);
    });

    it('compares moments, not texts: an offset and a fraction of a second are taken into account', async () => {
      const { ids } = await noticesOf([
        { id: 1, created: '2026-11-20T13:00:00+01:00' }, // 12:00:00 UTC: on the time
        { id: 2, created: '2026-11-20T13:59:59+02:00' }, // 11:59:59 UTC: before it, though "13" sorts after "12"
        { id: 3, created: '2026-11-20T11:59:59.999Z' }, // a millisecond before
        { id: 4, created: '2026-11-20T12:00:00.001Z' }, // a millisecond after
      ]);
      expect([...ids].sort()).toEqual([1, 4]);
    });

    it('does not match a notice with no date or a date that cannot be read', async () => {
      const { ids } = await noticesOf([
        { id: 1, subject: 'ohne Datum' },
        { id: 2, created: null, lastModified: null },
        { id: 3, created: 'gestern' },
        { id: 4, created: 'gestern', lastModified: 'heute' },
        { id: 5, created: 20261205 },
        { id: 6, created: 'gestern', lastModified: IN }, // one date that reads is enough
      ]);
      expect(ids).toEqual([6]);
    });

    it('takes the time of a typed day, and of a remembered run, as the portal does with changedSince', async () => {
      const items = [
        { id: 1, created: '2026-12-01T08:00:00Z' },
        { id: 2, created: '2026-12-10T08:00:00Z' },
        { id: 3, created: '2026-11-30T22:59:59Z' }, // just before midnight in Berlin on the 1st
        { id: 4, created: '2026-11-30T23:00:00Z' }, // midnight in Berlin on the 1st
      ];
      expect([...(await noticesOf(items, '--since', '2026-12-01')).ids].sort()).toEqual([1, 2, 4]);
      expect([...(await noticesOf(items, '--since', '2026-12-05')).ids].sort()).toEqual([2]);

      const { h, fake, dir } = await setup();
      fake.on('POST', '/api/notices/search', noticeSearch(items));
      remember(dir, '2026-12-10T08:04:00.000Z'); // five minutes before: 08:04 - 5 = 07:59
      expect(await h.run('--json', 'inbox')).toBe(0);
      expect(entriesOf(h.out(), 'notices').map((e) => e.id)).toEqual([2]);
    });

    it('shows the creation date of a notice that is in the window only because it was changed', async () => {
      const { h } = await noticesOf([
        { id: 3, subject: 'alt, geändert', created: OLD, lastModified: IN },
      ]);
      expect(entriesOf(h.out(), 'notices')).toEqual([{ id: 3, date: OLD, title: 'alt, geändert' }]);
    });

    it('shows a notice that is on the portal twice once, and makes no notice search with changedSince in any of the runs', async () => {
      const { h, fake } = await setup();
      fake.on(
        'POST',
        '/api/notices/search',
        noticeSearch([
          { id: 5, subject: 'erste', created: IN },
          { id: 5, subject: 'zweite', created: IN },
        ]),
      );
      expect(await h.run('--json', 'inbox')).toBe(0);
      expect(await h.run('--json', 'inbox', '--since', '2026-12-01')).toBe(0);
      for (const call of fake.callsTo('POST', '/api/notices/search'))
        expect(call.body).not.toHaveProperty('changedSince');
    });

    it('shows the section as not available when the first notice search answers 403, and the others as they are', async () => {
      const { h, fake } = await setup();
      fake.on('POST', '/api/notices/search', json(403));
      expect(await h.run('inbox')).toBe(0);
      expect(h.out()).toContain('Notices: not available on this portal');
      expect(h.out()).toContain('Techniker kommt');
      expect(fake.callsTo('POST', '/api/notices/search')).toHaveLength(1);
    });

    it('fails on any other error of the notice search, and stores nothing', async () => {
      const { h, fake, dir } = await setup();
      fake.on('POST', '/api/notices/search', json(500));
      expect(await h.run('inbox')).toBe(2);
      expect(h.out()).toBe('');
      expect(remembered(dir)).toBeUndefined();
    });
  });

  describe('--since and the overlap', () => {
    it('--since does not move the remembered time, and a typed day means midnight in Berlin', async () => {
      const { h, fake, dir } = await setup();
      expect(await h.run('--json', 'inbox', '--since', '2026-12-01')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-11-30T23:00:00.000Z');
      const result = JSON.parse(h.out()) as Json;
      // both times in one format, the one that is stored
      expect(result.since).toBe('2026-11-30T23:00:00.000Z');
      expect(result.until).toBe('2026-12-20T12:00:00.000Z');
      expect(result.sections.map((s) => [s.key, s.available, s.entries.length])).toEqual([
        ['documents', true, 6],
        ['notices', true, 1],
        ['feed', true, 1],
        ['conferences', true, 0],
        ['appointments', false, 0],
      ]);
      expect(remembered(dir)).toBeUndefined();
    });

    it('--since reads back as the day that was typed, in summer too', async () => {
      const { h, fake } = await setup();
      expect(await h.run('inbox', '--since', '2026-07-01')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-06-30T22:00:00.000Z');
      expect(h.out().split('\n')[0]).toBe('New since 2026-07-01 00:00:');
      h.reset();
      expect(await h.run('inbox', '--since', '2026-02-30')).toBe(4);
      expect(h.out()).toBe('');
    });

    it('--since is exactly the day that was typed, with a remembered time or not: no overlap', async () => {
      const { h, fake, dir } = await setup();
      remember(dir, '2026-12-19T10:00:00.000Z');
      expect(await h.run('inbox', '--since', '2026-12-01')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-11-30T23:00:00.000Z');
      expect(remembered(dir)).toBe('2026-12-19T10:00:00.000Z');
    });

    it('searches from five minutes before the remembered time', async () => {
      const { h, fake, dir } = await setup();
      remember(dir, '2026-12-20T09:00:00.000Z');
      expect(await h.run('--json', 'inbox')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-12-20T08:55:00.000Z');
      expect((JSON.parse(h.out()) as Json).since).toBe('2026-12-20T08:55:00.000Z');
      expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
    });

    it('never searches from after the start of the run: a remembered time in the future is capped', async () => {
      const { h, fake, dir } = await setup();
      remember(dir, '2026-12-25T00:00:00.000Z'); // a clock that was wrong when it was stored
      expect(await h.run('inbox')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-12-20T12:00:00.000Z');
      expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z'); // and it is right again
    });

    it('takes the overlap from a remembered time just before the start of the run, and from one just after it', async () => {
      const { h, fake, dir } = await setup();
      remember(dir, '2026-12-20T11:58:00.000Z');
      expect(await h.run('inbox')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-12-20T11:53:00.000Z');
      remember(dir, '2026-12-20T12:03:00.000Z'); // three minutes ahead of this PC's clock: its overlap is still before the start
      expect(await h.run('inbox')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-12-20T11:58:00.000Z');
    });
  });

  it('stores the time the run started, not the time it ended', async () => {
    const { h, fake, dir } = await setup();
    fake.on('POST', '/api/notices/search', () => {
      h.setNow(new Date('2026-12-20T12:05:00Z')); // the run takes five minutes
      return json(200, NOTICES);
    });
    expect(await h.run('inbox')).toBe(0);
    expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
  });

  it('shows a portal that offers none of the modules as such, and still remembers the run', async () => {
    const { h, fake, dir } = await setup();
    fake
      .on('GET', '/api/properties', json(403))
      .on('POST', '/api/notices/search', json(403))
      .on('POST', '/api/process-feeds/search', json(403))
      .on('POST', '/api/conferences/search', json(403));
    expect(await h.run('inbox')).toBe(0);
    expect(h.out().split('\n').slice(1, -1)).toEqual([
      'Documents: not available on this portal',
      'Notices: not available on this portal',
      'Process feed: not available on this portal',
      "Owners' meetings: not available on this portal",
      'Appointment requests: not available on this portal',
    ]);
    expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
  });

  describe('a refusal after the first request of a section', () => {
    it.each([
      ['a unit search', 'unitId'],
      ['a property search', 'propertyId'],
      ['an entrance search', 'entranceId'],
      ['the search for what is assigned to a party', 'isSharedForParty'],
    ])('exits 3, prints nothing and stores nothing when %s answers 403', async (_name, key) => {
      const { h, fake, dir } = await setup();
      fake.on('POST', '/api/documents/search', (_req, body) =>
        key in (body as object) ? json(403) : json(200, page(documentsFor(body))),
      );
      expect(await h.run('inbox')).toBe(3);
      expect(h.out()).toBe('');
      expect(h.err()).toContain('error: ');
      expect(remembered(dir)).toBeUndefined();
    });

    it.each([
      ['the document groups', 'GET', '/api/document-groups'],
      ['the units of the account', 'GET', '/api/units'],
    ])('exits 3 and stores nothing when %s answer 403', async (_name, method, path) => {
      const { h, fake, dir } = await setup();
      fake.on(method, path, json(403));
      expect(await h.run('inbox')).toBe(3);
      expect(h.out()).toBe('');
      expect(remembered(dir)).toBeUndefined();
    });

    // Changed on purpose: the inbox now asks who the account is to leave its own replies out of the feed, but only when the
    // feed search found an entry (see inbox-own.test.ts), so this holds for an empty feed.
    it('does not ask who the account is when the feed is empty: a portal that refuses that makes no difference', async () => {
      const { h, fake, dir } = await setup();
      fake
        .on('POST', '/api/process-feeds/search', page([]))
        .on('GET', '/api/accounts/myself', json(403))
        .on('GET', '/api/parties/myself', json(403));
      expect(await h.run('inbox')).toBe(0);
      expect(fake.callsTo('GET', '/api/accounts/myself')).toEqual([]);
      expect(fake.callsTo('GET', '/api/parties/myself')).toEqual([]);
      expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
    });

    it('is not "not available" even when the other sections are', async () => {
      const { h, fake, dir } = await setup();
      fake
        .on('POST', '/api/notices/search', json(403))
        .on('POST', '/api/documents/search', (_req, body) =>
          (body as SearchBody).unitId === 202 ? json(403) : json(200, page(documentsFor(body))),
        );
      expect(await h.run('inbox')).toBe(3);
      expect(remembered(dir)).toBeUndefined();
    });
  });

  it.each([
    ['a section that is not found', json(404), 3],
    ['a portal error in a section', json(500), 2],
  ])(
    'fails, prints nothing and stores nothing when %s, so the next run shows those changes again',
    async (_name, failure, exit) => {
      const { h, fake, dir } = await setup();
      fake.on('POST', '/api/process-feeds/search', failure);
      expect(await h.run('inbox')).toBe(exit);
      expect(h.out()).toBe('');
      expect(remembered(dir)).toBeUndefined();
      // the portal is well again: the same 30 days are asked for, and now they are shown and remembered
      fake.on(
        'POST',
        '/api/process-feeds/search',
        page([{ id: 81, processId: 40, text: 'Techniker kommt', created: '2026-12-11T09:00:00Z' }]),
      );
      h.setNow(new Date('2026-12-20T12:10:00Z'));
      expect(await h.run('inbox')).toBe(0);
      expect(sinceSent(fake)).toBe('2026-11-20T12:10:00.000Z'); // 30 days before the second run: nothing was stored by the first
      expect(h.out()).toContain('Techniker kommt');
      expect(remembered(dir)).toBe('2026-12-20T12:10:00.000Z');
    },
  );

  it('reports the first failing section in the order of the sections, even when a later one fails sooner, and leaves no requests running', async () => {
    const { h, fake } = await setup();
    fake
      .on('POST', '/api/notices/search', async () => {
        await sleep(40); // the notices answer after the meetings
        return json(500);
      })
      .on('POST', '/api/conferences/search', json(404));
    expect(await h.run('inbox')).toBe(2); // the notices come before the meetings
    expect(h.err()).toContain('error: HTTP 500');
    const sent = fake.calls.length;
    await sleep(40);
    expect(fake.calls.length).toBe(sent);
  });

  describe('the text of the portal', () => {
    // a line break, a carriage return, an escape sequence, a right-to-left override, a next-line character and a line separator
    const HOSTILE = 'x\nNotices: nothing new\r\u001b[31m\u202eevil\u0085\u2028end';
    const FLAT = 'x Notices: nothing new \u001b[31m\u202eevil end';
    const SHOWN = 'x Notices: nothing new \\u001b[31m\\u202eevil end'; // as the terminal-safe output writes it

    async function hostilePortal() {
      const { h, fake, dir } = await setup();
      fake
        .on('GET', '/api/document-groups', page([{ id: 1, name: HOSTILE }]))
        .on('POST', '/api/documents/search', (_req, body) =>
          json(
            200,
            page(
              (body as SearchBody).propertyId === 101
                ? [
                    {
                      id: 10,
                      fileId: 900,
                      title: HOSTILE,
                      groupId: 1,
                      created: '2026-12-17T09:00:00Z',
                    },
                  ]
                : [],
            ),
          ),
        )
        .on(
          'POST',
          '/api/notices/search',
          noticeSearch([{ id: 5, subject: HOSTILE, created: '2026-12-10T08:00:00Z' }]),
        )
        .on(
          'POST',
          '/api/process-feeds/search',
          page([
            {
              id: 81,
              processId: 40,
              text: `<p>Techniker</p>\n<p>${HOSTILE}</p><br>Appointment requests: not available`,
              created: '2026-12-11T09:00:00Z',
            },
          ]),
        )
        .on('POST', '/api/work-order-appointment-requests/search', page([]));
      return { h, dir };
    }

    it('shows each entry on one line, with the control characters written out', async () => {
      const { h } = await hostilePortal();
      expect(await h.run('inbox')).toBe(0);
      const lines = h.out().split('\n');
      // the since line, then three sections with a heading and one entry each, two sections without one, and what follows the last newline
      expect(lines).toHaveLength(10);
      expect([1, 3, 5].map((i) => lines[i])).toEqual([
        'Documents (1)',
        'Notices (1)',
        'Process feed (1)',
      ]);
      expect(lines.slice(7)).toEqual([
        "Owners' meetings: nothing new",
        'Appointment requests: nothing new',
        '',
      ]);
      for (const i of [2, 4, 6])
        expect(lines[i], lines[i]).toMatch(/^ {2}\d{4}-\d{2}-\d{2} {2}\S.* {2}#\d+$/);
      expect(lines[2]).toBe(`  2026-12-17  ${SHOWN}  [${SHOWN}]  #900`);
      expect(lines[4]).toBe(`  2026-12-10  ${SHOWN}  #5`);
      expect(lines[6]).toMatch(
        /^ {2}2026-12-11 {2}Techniker .*Appointment requests: not available {2}\[process 40\] {2}#81$/,
      );
      // nothing that acts on a terminal or breaks a line is left; the escapes are written out
      expect(h.out()).not.toMatch(
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/,
      );
      expect(h.out()).toContain('\\u001b[31m\\u202e');
    });

    it('keeps the whole text in --json, on one line, and cuts only the text output', async () => {
      const { h } = await hostilePortal();
      expect(await h.run('--json', 'inbox')).toBe(0);
      const [doc] = entriesOf(h.out(), 'documents');
      const [notice] = entriesOf(h.out(), 'notices');
      const [feed] = entriesOf(h.out(), 'feed');
      expect([doc?.title, doc?.context, notice?.title]).toEqual([FLAT, FLAT, FLAT]);
      expect(feed?.title).toContain('Techniker');
      for (const text of [doc?.title, doc?.context, notice?.title, feed?.title])
        expect(text).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
    });

    it('cuts a long text to 160 characters in the text output only', async () => {
      const { h, fake } = await setup();
      const LONG = `${'y'.repeat(150)} ${'z'.repeat(150)}`;
      fake.on(
        'POST',
        '/api/notices/search',
        noticeSearch([{ id: 5, subject: LONG, created: '2026-12-10T08:00:00Z' }]),
      );
      expect(await h.run('inbox')).toBe(0);
      const line = h
        .out()
        .split('\n')
        .find((l) => l.endsWith('#5'))!;
      const title = /^ {2}\S+ {2}(.*) {2}#5$/.exec(line)?.[1];
      expect(title).toBe(`${LONG.slice(0, 159)}…`);
      expect(title).toHaveLength(160);
      h.reset();
      // the first run stored its time, and the notice is older than that: ask from an earlier day
      expect(await h.run('--json', 'inbox', '--since', '2026-12-01')).toBe(0);
      expect(entriesOf(h.out(), 'notices')[0]?.title).toBe(LONG);
    });

    it('cuts a long group path from its start in the text output, keeping the innermost groups, and keeps all of it in --json', async () => {
      const { h, fake } = await setup();
      const [outer, middle, inner, huge] = [
        'A'.repeat(100),
        'B'.repeat(100),
        '2026',
        'C'.repeat(300),
      ];
      fake
        .on(
          'GET',
          '/api/document-groups',
          page([
            { id: 1, name: outer },
            { id: 2, name: middle, parentId: 1 },
            { id: 3, name: inner, parentId: 2 },
            { id: 4, name: huge },
          ]),
        )
        .on('POST', '/api/documents/search', (_req, body) =>
          json(
            200,
            page(
              (body as SearchBody).propertyId === 101
                ? [
                    {
                      id: 10,
                      fileId: 900,
                      title: 'tief',
                      groupId: 3,
                      created: '2026-12-17T09:00:00Z',
                    },
                    {
                      id: 11,
                      fileId: 901,
                      title: 'riesig',
                      groupId: 4,
                      created: '2026-12-16T09:00:00Z',
                    },
                  ]
                : [],
            ),
          ),
        );
      expect(await h.run('inbox')).toBe(0);
      const lines = h.out().split('\n');
      expect(lines.find((l) => l.endsWith('#900'))).toBe(
        `  2026-12-17  tief  [… / ${middle} / ${inner}]  #900`,
      );
      expect(lines.find((l) => l.endsWith('#901'))).toBe(
        `  2026-12-16  riesig  […${'C'.repeat(159)}]  #901`,
      );
      h.reset();
      expect(await h.run('--json', 'inbox')).toBe(0);
      expect(entriesOf(h.out(), 'documents').map((e) => e.context)).toEqual([
        `${outer} / ${middle} / ${inner}`,
        huge,
      ]);
    });
  });

  it('puts the date of a document next to the time it was last changed in --json', async () => {
    const { h } = await setup();
    expect(await h.run('--json', 'inbox')).toBe(0);
    expect(entriesOf(h.out(), 'documents').map((e) => [e.id, e.date, e.documentDate])).toEqual([
      [902, '2026-12-19T23:30:00Z', '2026-12-15T23:00:00Z'], // created, never changed
      [900, '2026-12-18T09:00:00Z', '2026-11-30T00:00:00'], // changed
      [904, '2026-12-10T08:00:00Z', '2026-03-01T00:00:00'],
      [903, '2026-12-05T08:00:00Z', '2026-01-10T00:00:00'],
      [905, '2026-11-25T08:00:00Z', '2026-02-20T00:00:00'], // assigned to a party whose record the account cannot get
      [901, '2026-05-03T08:00:00Z', '2026-05-02T00:00:00'],
    ]);
    expect(entriesOf(h.out(), 'notices')[0]).not.toHaveProperty('documentDate');
  });

  it('keeps and uses what another command changed in the config meanwhile', async () => {
    const { h, fake, dir } = await setup();
    fake.on('POST', '/api/notices/search', () => {
      const latest = loadConfig(dir);
      latest.sync = { out: 'D:\\Dokumente' };
      latest.inbox.other = '2026-01-01T00:00:00.000Z';
      saveConfig(dir, latest);
      return json(200, NOTICES);
    });
    expect(await h.run('inbox')).toBe(0);
    const after = loadConfig(dir);
    expect(after.sync.out).toBe('D:\\Dokumente');
    expect(after.inbox).toEqual({
      other: '2026-01-01T00:00:00.000Z',
      home: '2026-12-20T12:00:00.000Z',
    });
  });

  it('does not bring back a profile that `config forget` deleted while the inbox was loading, and says that it stored nothing', async () => {
    const { h, fake, dir } = await setup();
    fake.on('POST', '/api/notices/search', () => {
      const latest = loadConfig(dir);
      delete latest.profiles.home;
      delete latest.defaultProfile;
      saveConfig(dir, latest);
      return json(200, NOTICES);
    });
    expect(await h.run('inbox')).toBe(0);
    expect(h.out()).toContain('Wasser abgestellt');
    expect(h.err()).toBe(
      'warning: the last-seen time was not stored: profile home no longer exists\n',
    );
    const after = loadConfig(dir);
    expect(after.profiles).toEqual({});
    expect(after.inbox).toEqual({});
  });

  describe('a time that cannot be saved', () => {
    it('exits 4 and says so when it cannot be written after the inbox was shown', async () => {
      const { h, dir } = await setup();
      failing.save = Object.assign(new Error('EPERM: operation not permitted, rename'), {
        code: 'EPERM',
      });
      expect(await h.run('inbox')).toBe(4);
      expect(h.out()).toContain('Wasser abgestellt'); // it was shown
      expect(h.err()).toContain(
        'error: the inbox was shown, but the last-seen time could not be saved: cannot write ',
      );
      expect(h.err()).toContain('config.json: EPERM');
      expect(h.err()).toContain('hint: close the file in other programs and try again');
      failing.save = undefined;
      expect(remembered(dir)).toBeUndefined();
    });

    it('exits 4 with the config error when the config cannot be parsed again for the save', async () => {
      const { h, fake, dir } = await setup();
      fake.on('POST', '/api/notices/search', () => {
        writeFileSync(configPath(dir), '{ "profiles": '); // cut off, as if a crash left it so
        return json(200, NOTICES);
      });
      expect(await h.run('--json', 'inbox')).toBe(4);
      expect(JSON.parse(h.out())).toMatchObject({ since: '2026-11-20T12:00:00.000Z' }); // it was shown
      expect(h.err()).toContain(
        'error: the inbox was shown, but the last-seen time could not be saved: cannot read ',
      );
      expect(h.err()).toContain('hint: fix the file, or move it away and log in again');
    });

    it('exits 4 with the hint of the file system error when the config cannot be read again for the save', async () => {
      const { h, fake } = await setup();
      fake.on('POST', '/api/notices/search', () => {
        rmSync(configPath(h.deps.env.FACILIOO_CONFIG_DIR!));
        mkdirSync(configPath(h.deps.env.FACILIOO_CONFIG_DIR!)); // reading it fails with a code, not with a bad shape
        return json(200, NOTICES);
      });
      expect(await h.run('inbox')).toBe(4);
      expect(h.err()).toMatch(
        /error: the inbox was shown, but the last-seen time could not be saved: cannot read .*config\.json: E[A-Z]+\n/,
      );
      expect(h.err()).toContain(
        'hint: check that the file exists and that you may read it, then try again',
      );
      expect(h.err()).not.toContain('move it away');
    });

    it('gives the hint of a lock when the config is busy for the re-read', async () => {
      const { h, dir } = await setup();
      const busy = Object.assign(new Error('EBUSY: resource busy or locked, open'), {
        code: 'EBUSY',
      });
      failing.load = new CliError(`cannot read ${configPath(dir)}: ${busy.message}`, EXIT.BUG, {
        cause: busy,
        hint: 'fix the file, or move it away and log in again',
      });
      const e = thrown(() =>
        rememberInboxTime(dir, 'home', '2026-12-20T12:00:00.000Z', h.deps.platform),
      );
      expect(e).toBeInstanceOf(CliError);
      expect(e).toMatchObject({
        exitCode: EXIT.USAGE,
        message: `the inbox was shown, but the last-seen time could not be saved: cannot read ${configPath(dir)}: EBUSY`,
        hint: 'close the file in other programs and try again',
      });
    });

    it('does not turn an error that is no file or config error into one: it exits 10', async () => {
      const { h } = await setup();
      failing.save = new TypeError('unexpected thing');
      expect(await h.run('inbox')).toBe(10);
      expect(h.out()).toContain('Wasser abgestellt');
      expect(h.err()).toContain('error: unexpected thing');
      expect(h.err()).not.toContain('the inbox was shown');
    });
  });

  it('treats a profile named like an Object method as having no last-seen time yet', async () => {
    const fake = documentPortal()
      .on('POST', '/api/notices/search', noticeSearch(NOTICE_ITEMS))
      .on('POST', '/api/process-feeds/search', page([]))
      .on('POST', '/api/conferences/search', page([]))
      .on('POST', '/api/work-order-appointment-requests/search', page([]));
    const h = harness({ fetch: fake.fetch });
    configured(h, {
      profiles: { constructor: { username: EMAIL } },
      defaultProfile: 'constructor',
    });
    await seed(h, { profile: 'constructor', tokens: LIVE });
    expect(await h.run('inbox')).toBe(0);
    expect(sinceSent(fake)).toBe('2026-11-20T12:00:00.000Z'); // not "undefined" and not a function
    expect(Object.hasOwn(loadConfig(h.deps.env.FACILIOO_CONFIG_DIR!).inbox, 'constructor')).toBe(
      true,
    );
  });
});

describe('rememberInboxTime', () => {
  it('stores the time for a profile that exists and says so', async () => {
    const { h, dir } = await setup();
    expect(rememberInboxTime(dir, 'home', '2026-12-20T12:00:00.000Z', h.deps.platform)).toBe(true);
    expect(remembered(dir)).toBe('2026-12-20T12:00:00.000Z');
  });

  it('leaves the file alone for a profile that is not there, and says so', async () => {
    const { h, dir } = await setup();
    const before = readFileSync(configPath(dir), 'utf8');
    expect(rememberInboxTime(dir, 'gone', '2026-12-20T12:00:00.000Z', h.deps.platform)).toBe(false);
    expect(rememberInboxTime(dir, 'constructor', '2026-12-20T12:00:00.000Z', h.deps.platform)).toBe(
      false,
    ); // inherited, not there
    expect(readFileSync(configPath(dir), 'utf8')).toBe(before);
  });
});
