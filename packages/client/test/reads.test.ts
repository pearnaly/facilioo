import { describe, expect, it } from 'vitest';
import type { FaciliooClient } from '../src/client.js';
import type {
  ConferenceSearchRequest,
  ConsumptionReadingSearchRequest,
  InquirySearchRequest,
  NoticeSearchRequest,
  ProcessFeedSearchRequest,
  ProcessSearchRequest,
  ResolutionSearchRequest,
  WorkOrderAppointmentRequestSearchRequest,
} from '../src/types.js';
import { FakeApi, json, makeClient, page } from './helpers.js';

/** `body` is what a POST search must send, exactly; it is set on every POST case. */
type Case = [
  label: string,
  method: string,
  path: string,
  run: (c: FaciliooClient) => Promise<unknown>,
  reply: unknown,
  body?: object,
];

const SINCE = '2026-12-01T00:00:00Z';
// Each search has its own body, so a resource that drops `body: query` (or sends another one) fails.
const noticeSearch: NoticeSearchRequest = { changedSince: SINCE, unitId: 201, wasRead: false };
const processSearch: ProcessSearchRequest = {
  changedSince: SINCE,
  propertyId: 101,
  isFinished: false,
};
const feedSearch: ProcessFeedSearchRequest = { processId: 40, hasAttachments: true };
const inquirySearch: InquirySearchRequest = {
  changedSince: SINCE,
  propertyId: [101],
  hasDueDate: true,
};
const conferenceSearch: ConferenceSearchRequest = {
  changedSince: SINCE,
  propertyId: 101,
  completed: false,
};
const resolutionSearch: ResolutionSearchRequest = { conferenceId: 30, propertyId: 101 };
const readingSearch: ConsumptionReadingSearchRequest = { consumptionMeterId: 5, unitId: 201 };
const appointmentSearch: WorkOrderAppointmentRequestSearchRequest = {
  changedSince: SINCE,
  ids: [3, 4],
};

const item = { id: 1 };
const cases: Case[] = [
  ['notices.list', 'GET', '/api/notices', (c) => c.notices.list(), page([item])],
  [
    'notices.search',
    'POST',
    '/api/notices/search',
    (c) => c.notices.search(noticeSearch),
    page([item]),
    noticeSearch,
  ],
  ['notices.get', 'GET', '/api/notices/5', (c) => c.notices.get(5), item],
  ['notices.files', 'GET', '/api/notices/5/files', (c) => c.notices.files(5), page([item])],
  ['processes.list', 'GET', '/api/processes', (c) => c.processes.list(), page([item])],
  [
    'processes.search',
    'POST',
    '/api/processes/search',
    (c) => c.processes.search(processSearch),
    page([item]),
    processSearch,
  ],
  ['processes.get', 'GET', '/api/processes/5', (c) => c.processes.get(5), item],
  ['processes.feed', 'GET', '/api/processes/5/feed', (c) => c.processes.feed(5), page([item])],
  ['processes.files', 'GET', '/api/processes/5/files', (c) => c.processes.files(5), page([item])],
  [
    'processes.inquiries',
    'GET',
    '/api/processes/5/inquiries',
    (c) => c.processes.inquiries(5),
    page([item]),
  ],
  ['processes.feedEntry', 'GET', '/api/process-feeds/6', (c) => c.processes.feedEntry(6), item],
  [
    'processes.feedAttachments',
    'GET',
    '/api/process-feeds/6/attachments',
    (c) => c.processes.feedAttachments(6),
    page([item]),
  ],
  [
    'processes.searchFeeds',
    'POST',
    '/api/process-feeds/search',
    (c) => c.processes.searchFeeds(feedSearch),
    page([item]),
    feedSearch,
  ],
  ['inquiries.list', 'GET', '/api/inquiries', (c) => c.inquiries.list(), page([item])],
  [
    'inquiries.search',
    'POST',
    '/api/inquiries/search',
    (c) => c.inquiries.search(inquirySearch),
    page([item]),
    inquirySearch,
  ],
  ['inquiries.get', 'GET', '/api/inquiries/5', (c) => c.inquiries.get(5), item],
  [
    'inquiries.attachments',
    'GET',
    '/api/inquiries/5/attachments',
    (c) => c.inquiries.attachments(5),
    page([item]),
  ],
  [
    'inquiries.responseAttachments',
    'GET',
    '/api/inquiries/5/response-attachments',
    (c) => c.inquiries.responseAttachments(5),
    page([item]),
  ],
  [
    'inquiries.categories',
    'GET',
    '/api/inquiry-categories',
    (c) => c.inquiries.categories(),
    page([item]),
  ],
  ['conferences.list', 'GET', '/api/conferences', (c) => c.conferences.list(), page([item])],
  [
    'conferences.search',
    'POST',
    '/api/conferences/search',
    (c) => c.conferences.search(conferenceSearch),
    page([item]),
    conferenceSearch,
  ],
  ['conferences.get', 'GET', '/api/conferences/5', (c) => c.conferences.get(5), item],
  [
    'conferences.topics',
    'GET',
    '/api/conferences/5/topics',
    (c) => c.conferences.topics(5),
    page([item]),
  ],
  [
    'conferences.resolutions',
    'GET',
    '/api/conferences/5/resolutions',
    (c) => c.conferences.resolutions(5),
    page([item]),
  ],
  [
    'conferences.resolutionOptions',
    'GET',
    '/api/conferences/5/resolution-options',
    (c) => c.conferences.resolutionOptions(5),
    page([item]),
  ],
  [
    'conferences.attachments',
    'GET',
    '/api/conferences/5/attachments',
    (c) => c.conferences.attachments(5),
    page([item]),
  ],
  [
    'conferences.attendance',
    'GET',
    '/api/conferences/5/attendances/55',
    (c) => c.conferences.attendance(5, 55),
    item,
  ],
  ['conferences.getVote', 'GET', '/api/conference-votes/8', (c) => c.conferences.getVote(8), item],
  ['resolutions.list', 'GET', '/api/resolutions', (c) => c.resolutions.list(), page([item])],
  [
    'resolutions.search',
    'POST',
    '/api/resolutions/search',
    (c) => c.resolutions.search(resolutionSearch),
    page([item]),
    resolutionSearch,
  ],
  ['resolutions.get', 'GET', '/api/resolutions/5', (c) => c.resolutions.get(5), item],
  [
    'resolutions.attachments',
    'GET',
    '/api/resolutions/5/attachments',
    (c) => c.resolutions.attachments(5),
    page([item]),
  ],
  [
    'resolutions.votingSessions',
    'GET',
    '/api/resolutions/5/voting-sessions',
    (c) => c.resolutions.votingSessions(5),
    page([item]),
  ],
  [
    'consumptions.meters',
    'GET',
    '/api/consumption-meters',
    (c) => c.consumptions.meters(),
    page([item]),
  ],
  [
    'consumptions.meterReadings',
    'GET',
    '/api/consumption-meters/5/readings',
    (c) => c.consumptions.meterReadings(5),
    page([item]),
  ],
  [
    'consumptions.readings',
    'POST',
    '/api/consumption-readings/search',
    (c) => c.consumptions.readings(readingSearch),
    page([item]),
    readingSearch,
  ],
  [
    'consumptions.readingDates',
    'GET',
    '/api/consumption-reading-dates',
    (c) => c.consumptions.readingDates(),
    page([item]),
  ],
  [
    'workOrders.appointments',
    'GET',
    '/api/work-order-appointment-requests',
    (c) => c.workOrders.appointments(),
    page([item]),
  ],
  [
    'workOrders.searchAppointments',
    'POST',
    '/api/work-order-appointment-requests/search',
    (c) => c.workOrders.searchAppointments(appointmentSearch),
    page([item]),
    appointmentSearch,
  ],
];

const isList = (reply: unknown) => 'items' in (reply as object);

/** The route as the spec writes it: `/api/notices/5/files` is `/api/notices/{id}/files`, `/attendances/55` is `/attendances/{ownerId}`. */
function route(path: string): string {
  let n = 0;
  return path.replace(/\/\d+/g, () => (n++ === 0 ? '/{id}' : '/{ownerId}'));
}

describe('reads', () => {
  it.each(cases)('%s calls %s %s', async (_label, method, path, run, reply, body) => {
    const fake = new FakeApi().on(method, path, reply as object);
    const result = await run(makeClient(fake));
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.method).toBe(method);
    expect(fake.calls[0]?.url.pathname).toBe(path);
    expect(Array.isArray(result) ? result : [result]).toEqual([item]);
    // A list asks for the first page at full size; a search also sends exactly the filter it was given.
    if (isList(reply)) {
      expect(fake.calls[0]?.url.searchParams.get('PageNumber')).toBe('1');
      expect(fake.calls[0]?.url.searchParams.get('PageSize')).toBe('100');
    }
    if (method === 'POST') expect(fake.calls[0]?.body).toEqual(body);
  });

  it('gives every POST search its own body', () => {
    const posts = cases.filter(([, method]) => method === 'POST');
    expect(
      posts.every(([, , , , , body]) => body !== undefined && Object.keys(body).length > 0),
    ).toBe(true);
    expect(new Set(posts.map(([, , , , , body]) => JSON.stringify(body))).size).toBe(posts.length);
  });

  // The error's path is the route string a resource gave the transport, so a wrong one shows up here.
  it.each(cases)('%s reports its route in a 404', async (_label, method, path, run) => {
    const fake = new FakeApi().on(method, path, json(404));
    expect(await failure(run(makeClient(fake)))).toMatchObject({
      code: 'NOT_FOUND',
      method,
      path: route(path),
    });
  });
});

describe('searches without a filter', () => {
  // Like documents.search: leaving the filter out is the same as an empty one, and the body is still sent.
  const searches: [path: string, run: (c: FaciliooClient) => Promise<unknown>][] = [
    ['/api/parties/search', (c) => c.parties.search()],
    ['/api/notices/search', (c) => c.notices.search()],
    ['/api/processes/search', (c) => c.processes.search()],
    ['/api/process-feeds/search', (c) => c.processes.searchFeeds()],
    ['/api/inquiries/search', (c) => c.inquiries.search()],
    ['/api/conferences/search', (c) => c.conferences.search()],
    ['/api/resolutions/search', (c) => c.resolutions.search()],
    ['/api/consumption-readings/search', (c) => c.consumptions.readings()],
    ['/api/work-order-appointment-requests/search', (c) => c.workOrders.searchAppointments()],
  ];

  it.each(searches)('%s sends an empty filter', async (path, run) => {
    const fake = new FakeApi().on('POST', path, page([]));
    expect(await run(makeClient(fake))).toEqual([]);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.body).toEqual({});
  });
});

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );

/** Reading dates are counts per month and have no id; every other list and single read has one. */
const withId = cases.filter(([label]) => label !== 'consumptions.readingDates');
const lists = withId.filter(([, , , , reply]) => isList(reply));
const singles = withId.filter(([, , , , reply]) => !isList(reply));

describe('the shape of what comes back', () => {
  it.each(lists)(
    '%s refuses an item without an id and names the route',
    async (_label, method, path, run) => {
      const fake = new FakeApi().on(method, path, page([{ subject: 'no id' }]));
      const err = await failure(run(makeClient(fake)));
      expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
      expect((err as Error).message).toContain(route(path));
    },
  );

  it.each(singles)('%s refuses an answer without an id', async (_label, method, path, run) => {
    const fake = new FakeApi().on(method, path, { subject: 'no id' });
    expect(await failure(run(makeClient(fake)))).toMatchObject({ code: 'SCHEMA_MISMATCH' });
  });

  it.each([
    ['notices.files', '/api/notices/5/files', (c: FaciliooClient) => c.notices.files(5)],
    [
      'conferences.attachments',
      '/api/conferences/5/attachments',
      (c: FaciliooClient) => c.conferences.attachments(5),
    ],
  ])('checks the items of %s against the file shape', async (_label, path, run) => {
    const fake = new FakeApi().on('GET', path, page([{ id: 'x' }]));
    expect(await failure(run(makeClient(fake)))).toMatchObject({ code: 'SCHEMA_MISMATCH' });
  });

  it('checks the items of a voting-session list against the voting-session shape', async () => {
    const fake = new FakeApi().on(
      'GET',
      '/api/resolutions/5/voting-sessions',
      page([{ id: 1, startedAt: 12 }]),
    );
    expect(await failure(makeClient(fake).resolutions.votingSessions(5))).toMatchObject({
      code: 'SCHEMA_MISMATCH',
    });
  });

  it('pages through a list and stops at the last page', async () => {
    const fake = new FakeApi().on('GET', '/api/notices', (req) => {
      const n = Number(new URL(req.url).searchParams.get('PageNumber'));
      return json(200, n === 1 ? page([{ id: 1 }], true, 1) : page([{ id: 2 }], false, 2));
    });
    expect((await makeClient(fake).notices.list()).map((n) => n.id)).toEqual([1, 2]);
    expect(fake.calls).toHaveLength(2);
  });
});

describe('ids', () => {
  const idMethods: [label: string, run: (c: FaciliooClient, id: number) => Promise<unknown>][] = [
    ['notices.get', (c, id) => c.notices.get(id)],
    ['notices.files', (c, id) => c.notices.files(id)],
    ['processes.get', (c, id) => c.processes.get(id)],
    ['processes.feed', (c, id) => c.processes.feed(id)],
    ['processes.files', (c, id) => c.processes.files(id)],
    ['processes.inquiries', (c, id) => c.processes.inquiries(id)],
    ['processes.feedEntry', (c, id) => c.processes.feedEntry(id)],
    ['processes.feedAttachments', (c, id) => c.processes.feedAttachments(id)],
    ['inquiries.get', (c, id) => c.inquiries.get(id)],
    ['inquiries.attachments', (c, id) => c.inquiries.attachments(id)],
    ['inquiries.responseAttachments', (c, id) => c.inquiries.responseAttachments(id)],
    ['conferences.get', (c, id) => c.conferences.get(id)],
    ['conferences.topics', (c, id) => c.conferences.topics(id)],
    ['conferences.resolutions', (c, id) => c.conferences.resolutions(id)],
    ['conferences.resolutionOptions', (c, id) => c.conferences.resolutionOptions(id)],
    ['conferences.attachments', (c, id) => c.conferences.attachments(id)],
    ['conferences.attendance (conference)', (c, id) => c.conferences.attendance(id, 55)],
    ['conferences.attendance (owner)', (c, id) => c.conferences.attendance(5, id)],
    ['conferences.getVote', (c, id) => c.conferences.getVote(id)],
    ['resolutions.get', (c, id) => c.resolutions.get(id)],
    ['resolutions.attachments', (c, id) => c.resolutions.attachments(id)],
    ['resolutions.votingSessions', (c, id) => c.resolutions.votingSessions(id)],
    ['consumptions.meterReadings', (c, id) => c.consumptions.meterReadings(id)],
  ];
  const badIds = [0, -1, 1.5, Number.NaN, '..' as unknown as number];

  it.each(idMethods)('%s refuses a bad id without sending a request', async (_label, run) => {
    for (const bad of badIds) {
      const fake = new FakeApi();
      // A rejected promise, not a synchronous throw: a caller can always `await` the call in a try block.
      const pending = run(makeClient(fake), bad);
      expect(pending).toBeInstanceOf(Promise);
      expect(await failure(pending)).toMatchObject({ code: 'INVALID_INPUT' });
      expect(fake.calls).toHaveLength(0);
    }
  });
});

describe('raw.get', () => {
  it('passes the path and query through', async () => {
    const fake = new FakeApi().on('GET', '/api/faqs', { ok: true });
    expect(await makeClient(fake).raw.get('/api/faqs', { PageSize: 5 })).toEqual({ ok: true });
    expect(fake.calls[0]?.url.searchParams.get('PageSize')).toBe('5');
  });

  it.each(['/api/faqs', '/api/properties/101', '/api/consumption-meters/5/readings'])(
    'accepts %s',
    async (path) => {
      const fake = new FakeApi().on('GET', path, { ok: true });
      expect(await makeClient(fake).raw.get(path)).toEqual({ ok: true });
      expect(fake.calls[0]?.url.pathname).toBe(path);
    },
  );

  it('sends GET only and the bearer token, like every other read', async () => {
    const fake = new FakeApi().on('GET', '/api/faqs', { ok: true });
    await makeClient(fake).raw.get('/api/faqs');
    expect(fake.calls[0]?.method).toBe('GET');
    expect(fake.calls[0]?.headers.get('authorization')).toBe('Bearer access-1');
  });

  it('reports a failure under the path it was asked for', async () => {
    const fake = new FakeApi().on('GET', '/api/faqs', json(404));
    expect(await failure(makeClient(fake).raw.get('/api/faqs'))).toMatchObject({
      code: 'NOT_FOUND',
      path: '/api/faqs',
    });
  });

  it.each([
    '/other',
    'api/x',
    '/api',
    '/api/',
    '/api/../auth/login',
    '/api/x/./y',
    '/api/x/%2e%2e/auth/login',
    '/api/x/%2e%2e/y',
    '/api/x/%2E/y',
    '/api/x/%252e%252e/auth',
    '/api/x%2Fy',
    '/api/x\\y',
    '/api/x?y=1',
    '/api/x#f',
    '/api//auth/login',
    '/api/x/',
    '/api/x%00',
    '/api/x\n',
    '/api/%zz',
    '/api/{id}',
    '/api/x_y',
    '/api/x.json',
    'https://evil.test/api/x',
    '//evil.test/api/x',
  ])('refuses %s without sending a request', async (path) => {
    const fake = new FakeApi();
    const pending = makeClient(fake).raw.get(path);
    // A rejected promise, not a synchronous throw, like every method that checks its input.
    expect(pending).toBeInstanceOf(Promise);
    expect(await failure(pending)).toMatchObject({ code: 'INVALID_INPUT' });
    expect(fake.calls).toHaveLength(0);
  });

  it('does not repeat a refused path or query key in its message', async () => {
    const client = makeClient(new FakeApi());
    const path = await failure(client.raw.get('/api/secret-4711?token=abc'));
    expect((path as Error).message).not.toMatch(/secret-4711|token|abc/);
    const key = await failure(client.raw.get('/api/faqs', { 'secret-4711#': 1 }));
    expect(key).toMatchObject({ code: 'INVALID_INPUT' });
    expect((key as Error).message).not.toContain('secret-4711');
    expect(JSON.stringify(key)).not.toContain('secret-4711');
  });

  it.each(['x#', 'a=1&PageSize', 'a b', 'a/b', '', 'PageSize%00'])(
    'refuses the query key %j',
    async (key) => {
      const fake = new FakeApi();
      expect(await failure(makeClient(fake).raw.get('/api/faqs', { [key]: 1 }))).toMatchObject({
        code: 'INVALID_INPUT',
      });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it('accepts the usual query keys, including the bracketed ones', async () => {
    const fake = new FakeApi().on('GET', '/api/faqs', { ok: true });
    await makeClient(fake).raw.get('/api/faqs', {
      PageSize: 5,
      'ids[0]': 7,
      'Filter.Name': 'x',
      'order-by': 'id',
      flag: true,
    });
    const q = fake.calls[0]?.url.searchParams;
    expect([
      q?.get('PageSize'),
      q?.get('ids[0]'),
      q?.get('Filter.Name'),
      q?.get('order-by'),
      q?.get('flag'),
    ]).toEqual(['5', '7', 'x', 'id', 'true']);
  });
});
