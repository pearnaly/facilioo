import { describe, expect, it } from 'vitest';
import { MemoryTokenStore } from '../src/tokens.js';
import type { PlanOf, WritePlan, WriteResult } from '../src/writes/plan.js';
import { FakeApi, json, makeClient, page, TOKENS } from './helpers.js';
import { NOW, base, lines, writesOf } from './write-fixtures.js';

/** A portal with everything that the four kinds of write read, and an answer for each of their writes. */
function portal() {
  const recorded = {
    id: 95,
    decision: 1,
    type: 2,
    votingSessionId: 91,
    ownerId: 55,
    votedById: 55,
  };
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
    .on(
      'GET',
      '/api/file-types',
      page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
    )
    .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: 'Musterhaus' })
    .on(
      'POST',
      '/api/parties/search',
      page([{ id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 }]),
    )
    .on('POST', '/api/inquiries', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' })
    .on('GET', '/api/inquiries/700', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' })
    .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
    .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
    .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' })
    .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', completed: false })
    .on('GET', '/api/conferences/30/attendances/55', json(404))
    .on('PUT', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: 4,
    })
    .on(
      'GET',
      '/api/conferences/30/resolutions',
      page([{ id: 61, number: 3, title: 'Dachsanierung' }]),
    )
    .on(
      'GET',
      '/api/resolutions/61/voting-sessions',
      page([
        {
          id: 91,
          startedAt: '2027-03-01T18:30:00Z',
          isRegularVotingSession: true,
          isOptionVotingSession: false,
        },
      ]),
    )
    .on('POST', '/api/conference-votes', recorded)
    .on('GET', '/api/conference-votes/95', recorded);
}

/** One way to prepare a plan of each kind. */
const KINDS = [
  [
    'inquiry.create',
    (c: ReturnType<typeof makeClient>) =>
      c.inquiries.prepareCreate({ propertyId: 101, subject: 'Wasserfleck', text: 'Decke im Bad' }),
  ],
  [
    'process.reply',
    (c: ReturnType<typeof makeClient>) =>
      c.processes.prepareReply({ processId: 40, text: 'Danke!' }),
  ],
  [
    'conference.attendance',
    (c: ReturnType<typeof makeClient>) =>
      c.conferences.prepareAttendance({ conferenceId: 30, attendance: 'none' }),
  ],
  [
    'conference.vote',
    (c: ReturnType<typeof makeClient>) =>
      c.conferences.prepareVote({
        conferenceId: 30,
        resolutionId: 61,
        choice: { decision: 'yes' },
      }),
  ],
] as const;

describe('execute: a plan runs at most once', () => {
  it.each(KINDS)(
    '%s: two executes at the same time send one request and give one result',
    async (_kind, prepare) => {
      const fake = portal();
      const client = makeClient(fake);
      const plan = await prepare(client);
      const first = client.execute(plan);
      const second = client.execute(plan);
      expect(second).toBe(first);
      const [a, b] = await Promise.all([first, second]);
      expect(b).toBe(a);
      expect(a.state).toBe('done');
      expect(writesOf(fake)).toHaveLength(1);
    },
  );

  it.each(KINDS)(
    '%s: a second execute after the first has finished sends nothing and gives the same result',
    async (_kind, prepare) => {
      const fake = portal();
      const client = makeClient(fake);
      const plan = await prepare(client);
      const a = await client.execute(plan);
      const before = fake.calls.length;
      const b = await client.execute(plan);
      expect(b).toBe(a);
      expect(fake.calls).toHaveLength(before);
      expect(writesOf(fake)).toHaveLength(1);
    },
  );

  it('does not turn an unknown result into a retry: the second call gives the same unknown result', async () => {
    const fake = portal().on('POST', '/api/conference-votes', json(500));
    const client = makeClient(fake);
    const plan = await client.conferences.prepareVote({
      conferenceId: 30,
      resolutionId: 61,
      choice: { decision: 'yes' },
    });
    const a = await client.execute(plan);
    const b = await client.execute(plan);
    expect(a.state).toBe('unknown');
    expect(b).toBe(a);
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it('gives the same rejection when the first execute rejected', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    const odd = {
      ...plan,
      kind: 'conference.nope',
      payload: { kind: 'conference.nope', body: {} },
    } as unknown as WritePlan;
    const first = client.execute(odd);
    const second = client.execute(odd);
    expect(second).toBe(first);
    await expect(first).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'unknown write kind',
    });
    await expect(second).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('counts a structuredClone of a plan as another plan: it sends again', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    await client.execute(plan);
    await client.execute(structuredClone(plan));
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(2);
  });

  it('is by plan object, not by client: another client does not send a plan again either', async () => {
    const fake = portal();
    const plan = await makeClient(fake).processes.prepareReply({ processId: 40, text: 'Danke!' });
    const a = await makeClient(fake).execute(plan);
    const b = await makeClient(fake).execute(plan);
    expect(b).toBe(a);
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
  });

  it.each([null, undefined, 'plan', 42])('rejects %j as no plan, sending nothing', async (not) => {
    const fake = portal();
    const client = makeClient(fake);
    await expect(client.execute(not as unknown as WritePlan)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('execute: a plan whose kind and payload disagree', () => {
  it.each([
    ['another kind in the payload', (p: WritePlan) => ({ ...p, kind: 'conference.vote' })],
    ['no payload', (p: WritePlan) => ({ ...p, payload: undefined })],
    ['a null payload', (p: WritePlan) => ({ ...p, payload: null })],
    ['a payload without a kind', (p: WritePlan) => ({ ...p, payload: { body: p.payload } })],
  ])('is refused with INVALID_INPUT before any request: %s', async (_label, damage) => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    const before = fake.calls.length;
    await expect(client.execute(damage(plan) as unknown as WritePlan)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('kind'),
    });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('execute: a plan belongs to the account that prepared it', () => {
  it.each(KINDS)('%s: the plan records the account of the session', async (_kind, prepare) => {
    const plan = await prepare(makeClient(portal()));
    expect(plan.accountId).toBe(7);
  });

  it.each(KINDS)(
    '%s: is not-sent, before any request, when another account is logged in now',
    async (_kind, prepare) => {
      const fake = portal();
      const store = new MemoryTokenStore(TOKENS);
      const client = makeClient(fake, { tokenStore: store });
      const plan = await prepare(client);
      await store.save({ ...TOKENS, accountId: 8 });
      const before = fake.calls.length;
      const result = (await client.execute(plan)) as Extract<WriteResult, { state: 'not-sent' }>;
      expect(result.state).toBe('not-sent');
      expect(result.error).toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringMatching(/another account.*prepare it again/),
      });
      expect(result).not.toHaveProperty('check');
      expect(fake.calls).toHaveLength(before);
      expect(writesOf(fake)).toEqual([]);
    },
  );

  it('is not-sent too when nobody is logged in now', async () => {
    const fake = portal();
    const store = new MemoryTokenStore(TOKENS);
    const client = makeClient(fake, { tokenStore: store });
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    await store.clear();
    const before = fake.calls.length;
    const result = (await client.execute(plan)) as Extract<WriteResult, { state: 'not-sent' }>;
    expect(result.state).toBe('not-sent');
    expect(result.error.message).toMatch(/no account is logged in.*prepare it again/);
    expect(fake.calls).toHaveLength(before);
  });

  it('is not-sent when the stored session cannot be read, before any request', async () => {
    const fake = portal();
    const store = new MemoryTokenStore(TOKENS);
    const client = makeClient(fake, { tokenStore: store });
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    store.load = async () => {
      throw new Error('keychain locked');
    };
    const before = fake.calls.length;
    const result = await client.execute(plan);
    expect(result.state).toBe('not-sent');
    // Not a failure of the portal and not of the network: its own code, and what was thrown stays the cause.
    expect(result).toMatchObject({ error: { code: 'UNEXPECTED', message: 'keychain locked' } });
    expect((result as Extract<WriteResult, { state: 'not-sent' }>).error.cause).toBeInstanceOf(
      Error,
    );
    expect(fake.calls).toHaveLength(before);
  });

  it('is not-sent with UNEXPECTED when what the re-login hook throws is no error of the client', async () => {
    const fake = portal()
      .on('POST', '/api/process-feeds', json(401))
      .on('POST', '/api/auth/refresh', json(400));
    const boom = new RangeError('the hook broke');
    const client = makeClient(fake, {
      onReauthenticate: async () => {
        throw boom;
      },
    });
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    const result = await client.execute(plan);
    expect(result).toMatchObject({
      state: 'not-sent',
      error: { code: 'UNEXPECTED', message: 'the hook broke' },
    });
    expect((result as Extract<WriteResult, { state: 'not-sent' }>).error.cause).toBe(boom);
    expect(JSON.stringify(result)).not.toContain('"cause"');
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1); // not sent again
  });

  it('sends when the session was renewed meanwhile, for the same account', async () => {
    const fake = portal();
    const store = new MemoryTokenStore(TOKENS);
    const client = makeClient(fake, { tokenStore: store });
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    await store.save({ ...TOKENS, accessToken: 'access-2', refreshToken: 'refresh-2' });
    expect((await client.execute(plan)).state).toBe('done');
  });

  it('sends a plan that records no account, as when the account was not known at prepare time', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    plan.accountId = null;
    expect((await client.execute(plan)).state).toBe('done');
  });

  it('is read from the stored tokens: auth.accountId() follows the store', async () => {
    const store = new MemoryTokenStore(TOKENS);
    const client = makeClient(portal(), { tokenStore: store });
    expect(await client.auth.accountId()).toBe(7);
    await store.save({ ...TOKENS, accountId: 8 });
    expect(await client.auth.accountId()).toBe(8);
    await store.clear();
    expect(await client.auth.accountId()).toBeNull();
  });
});

describe('execute: the kinds of plan', () => {
  it('sends each kind to its own endpoint and to no other', async () => {
    const fake = base()
      .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
      .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
      .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' })
      .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', completed: false })
      .on('GET', '/api/conferences/30/attendances/55', json(404))
      .on('PUT', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type: 4,
      });
    const client = makeClient(fake);
    const reply = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    const attendance = await client.conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'none',
    });
    expect(writesOf(fake)).toEqual([]);
    fake.on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: 4,
    });
    expect(await client.execute(reply)).toMatchObject({ kind: 'process.reply', state: 'done' });
    expect(lines(fake)).toEqual(['POST /api/process-feeds']);
    expect(await client.execute(attendance)).toMatchObject({
      kind: 'conference.attendance',
      state: 'done',
    });
    expect(lines(fake)).toEqual([
      'POST /api/process-feeds',
      'PUT /api/conferences/30/attendances/55',
    ]);
  });

  it('throws INVALID_INPUT and sends nothing for a kind this version does not know', async () => {
    const fake = base().on('GET', '/api/processes/40', { id: 40 });
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply({ processId: 40, text: 'Danke!' });
    const odd = {
      ...plan,
      kind: 'conference.nope',
      payload: { kind: 'conference.nope', body: {} },
    } as unknown as WritePlan;
    const before = fake.calls.length;
    await expect(client.execute(odd)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'unknown write kind',
    });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('the public types of the other writes', () => {
  const base = { summary: [], requests: [], attachments: [], preparedAt: NOW, accountId: 7 };

  it('ties each plan to the payload of its own kind', () => {
    const reply: PlanOf<'process.reply'> = {
      ...base,
      kind: 'process.reply',
      payload: { kind: 'process.reply', body: { processId: 1, typeId: 1, sourceId: 5, text: 't' } },
    };
    const attendance: PlanOf<'conference.attendance'> = {
      ...base,
      kind: 'conference.attendance',
      payload: { kind: 'conference.attendance', conferenceId: 1, ownerId: 2, body: { type: 1 } },
    };
    const vote: PlanOf<'conference.vote'> = {
      ...base,
      kind: 'conference.vote',
      payload: { kind: 'conference.vote', body: { type: 2, decision: 1 } },
    };
    const plans: WritePlan[] = [reply, attendance, vote];
    // @ts-expect-error a vote plan cannot carry the payload of an attendance
    const mixed: WritePlan = { ...base, kind: 'conference.vote', payload: attendance.payload };
    const badType: WritePlan = {
      ...attendance,
      // @ts-expect-error an attendance body only takes the four attendance types
      payload: { ...attendance.payload, body: { type: 5 } },
    };
    const badDecision: WritePlan = {
      ...vote,
      // @ts-expect-error a decision is a number the spec lists
      payload: { kind: 'conference.vote', body: { type: 2, decision: 'yes' } },
    };
    expect([plans, mixed, badType, badDecision]).toHaveLength(4);
  });
});
