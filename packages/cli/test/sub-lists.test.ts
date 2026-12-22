import { describe, expect, it } from 'vitest';
import { FakeApi, json, page } from '../../client/test/helpers.js';
import { seedLogin } from './fixtures.js';
import { harness } from './harness.js';

async function run(fake: FakeApi) {
  const h = harness({ fetch: fake.fetch });
  await seedLogin(h);
  return h;
}

const process40 = () =>
  new FakeApi().on('GET', '/api/processes/40', {
    id: 40,
    subject: 'Heizung',
    fullyQualifiedNumber: 'V-40',
    isFinished: false,
  });
const notice5 = () =>
  new FakeApi().on('GET', '/api/notices/5', {
    id: 5,
    subject: 'Wasser',
    content: '<p>Kein Wasser.</p>',
    created: '2026-12-01T08:00:00Z',
  });
const inquiry60 = () =>
  new FakeApi().on('GET', '/api/inquiries/60', {
    id: 60,
    subject: 'Dachfenster',
    report: '<p>Klemmt.</p>',
    readStatus: 1,
  });
const conference30 = () =>
  new FakeApi()
    .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', date: '2027-03-01T18:00:00Z' })
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55 })
    .on('GET', '/api/conferences/30/attendances/55', json(404));

describe('a list that belongs to a record and that the portal does not offer', () => {
  it.each([403, 404])(
    'processes show still shows the process when its files answer %i, and says the files are not available',
    async (status) => {
      const h = await run(process40().on('GET', '/api/processes/40/files', json(status)));
      expect(await h.run('processes', 'show', '40')).toBe(0);
      expect(h.out()).toContain('V-40');
      expect(h.out()).toContain('Heizung');
      expect(h.out()).toMatch(/Files: not available/);
    },
  );

  it('processes show --json has the process, and null for the files that are not available (an empty list means: none)', async () => {
    const h = await run(process40().on('GET', '/api/processes/40/files', json(403)));
    expect(await h.run('processes', 'show', '40', '--json')).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ id: 40, subject: 'Heizung', files: null });
    const none = await run(process40().on('GET', '/api/processes/40/files', page([])));
    expect(await none.run('processes', 'show', '40', '--json')).toBe(0);
    expect(JSON.parse(none.out())).toMatchObject({ id: 40, files: [] });
    expect(none.out()).not.toContain('not available');
  });

  it('processes show --feed shows the feed and the process next to files that are not available', async () => {
    const h = await run(
      process40()
        .on('GET', '/api/processes/40/files', json(403))
        .on(
          'GET',
          '/api/processes/40/feed',
          page([
            { id: 1, processId: 40, text: 'Techniker kommt', created: '2026-12-02T09:00:00Z' },
          ]),
        ),
    );
    expect(await h.run('processes', 'show', '40', '--feed')).toBe(0);
    expect(h.out()).toContain('Techniker kommt');
    expect(h.out()).toContain('Files: not available');
  });

  it('notices show --files, inquiries show and conferences show do the same', async () => {
    const n = await run(notice5().on('GET', '/api/notices/5/files', json(404)));
    expect(await n.run('notices', 'show', '5', '--files')).toBe(0);
    expect(n.out()).toContain('Kein Wasser.');
    expect(n.out()).toContain('Files: not available');

    const i = await run(
      inquiry60()
        .on('GET', '/api/inquiries/60/attachments', json(403))
        .on(
          'GET',
          '/api/inquiries/60/response-attachments',
          page([{ id: 701, originalFilename: 'angebot.pdf' }]),
        ),
    );
    expect(await i.run('inquiries', 'show', '60')).toBe(0);
    expect(i.out()).toContain('Klemmt.');
    expect(i.out()).toContain('angebot.pdf'); // what is available is still shown
    expect(i.out()).toContain('Attachments: not available');
    expect(i.out()).not.toContain('Answer attachments: not available');

    const c = await run(
      conference30()
        .on('GET', '/api/conferences/30/topics', json(403))
        .on(
          'GET',
          '/api/conferences/30/resolutions',
          page([{ id: 9, number: '1.1', title: 'Neues Dach' }]),
        ),
    );
    expect(await c.run('conferences', 'show', '30', '--topics', '--resolutions')).toBe(0);
    expect(c.out()).toContain('ETV 2027');
    expect(c.out()).toContain('Agenda: not available');
    expect(c.out()).toContain('Neues Dach');
  });

  it.each([
    [500, 2],
    [401, 1],
  ])('any other answer to the files is still an error (%i, exit %i)', async (status, exit) => {
    const h = await run(
      process40()
        .on('GET', '/api/processes/40/files', json(status))
        .on('POST', '/api/auth/refresh', json(401))
        .on('POST', '/api/auth/login', json(401)),
    );
    expect(await h.run('processes', 'show', '40')).toBe(exit);
  });

  it('the process itself that the portal refuses is still an error', async () => {
    const h = await run(
      new FakeApi()
        .on('GET', '/api/processes/40', json(403))
        .on('GET', '/api/processes/40/files', json(403)),
    );
    expect(await h.run('processes', 'show', '40')).toBe(3);
  });
});
