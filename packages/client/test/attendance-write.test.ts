import { describe, expect, it } from 'vitest';
import { FakeApi, json, makeClient } from './helpers.js';
import { bodyErrors } from './spec-validator.js';
import { base, dropped, first, inState, lines, writesOf } from './write-fixtures.js';

describe('conferences.prepareAttendance', () => {
  const portal = () =>
    base()
      .on('GET', '/api/conferences/30', {
        id: 30,
        title: 'ETV 2027',
        date: '2027-03-01T18:00:00Z',
        completed: false,
      })
      .on('GET', '/api/conferences/30/attendances/55', json(404))
      .on('PUT', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type: 1,
      });

  it('builds a schema-valid body for the own party and makes only reads', async () => {
    const fake = portal();
    const plan = await makeClient(fake).conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'online',
    });
    expect(plan.payload).toEqual({
      kind: 'conference.attendance',
      conferenceId: 30,
      ownerId: 55,
      body: { type: 1 },
    });
    expect(bodyErrors('SetAttendanceRequest', plan.payload.body)).toEqual([]);
    expect(plan.summary.join('\n')).toContain('not set');
    expect(plan.summary.join('\n')).toContain('ETV 2027');
    expect(plan.summary.join('\n')).toContain('2027-03-01');
    expect(plan.requests).toEqual([
      { method: 'PUT', path: '/api/conferences/30/attendances/55', body: { type: 1 } },
    ]);
    expect(first(plan.requests).body).not.toBe(plan.payload.body);
    expect(plan.attachments).toEqual([]);
    expect(writesOf(fake)).toEqual([]);
  });

  it.each([
    ['online', 1],
    ['onsite', 2],
    ['represented', 3],
    ['none', 4],
  ] as const)('maps %s to type %i, which the spec accepts', async (attendance, type) => {
    const plan = await makeClient(portal()).conferences.prepareAttendance({
      conferenceId: 30,
      attendance,
    });
    expect(plan.payload.body).toEqual({ type });
    expect(bodyErrors('SetAttendanceRequest', plan.payload.body)).toEqual([]);
  });

  it('says that no representative is recorded, for represented only', async () => {
    const represented = await makeClient(portal()).conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'represented',
    });
    expect(represented.summary.join('\n')).toContain(
      'Note: this API records no representative; the representative is set in the portal or by the management.',
    );
    for (const attendance of ['online', 'onsite', 'none'] as const) {
      const plan = await makeClient(portal()).conferences.prepareAttendance({
        conferenceId: 30,
        attendance,
      });
      expect(plan.summary.join('\n')).not.toContain('representative');
    }
  });

  it('shows the attendance that is set now', async () => {
    const fake = portal().on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: 2,
    });
    const plan = await makeClient(fake).conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'online',
    });
    expect(plan.summary.join('\n')).toContain('Currently: on site');
  });

  it('names an attendance type it does not know by its number', async () => {
    const fake = portal().on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: 9,
    });
    const plan = await makeClient(fake).conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'online',
    });
    expect(plan.summary.join('\n')).toContain('Currently: type 9');
  });

  it('notes a meeting that is marked as completed', async () => {
    const fake = portal().on('GET', '/api/conferences/30', {
      id: 30,
      title: 'ETV 2026',
      completed: true,
    });
    const plan = await makeClient(fake).conferences.prepareAttendance({
      conferenceId: 30,
      attendance: 'none',
    });
    expect(plan.summary.join('\n')).toContain('completed');
  });

  it('does not hide other failures of the attendance lookup', async () => {
    const fake = portal().on('GET', '/api/conferences/30/attendances/55', json(403));
    await expect(
      makeClient(fake).conferences.prepareAttendance({ conferenceId: 30, attendance: 'online' }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it.each([0, -3, 2.5, Number.NaN])(
    'refuses the conference id %s before any request',
    async (conferenceId) => {
      const fake = portal();
      await expect(
        makeClient(fake).conferences.prepareAttendance({ conferenceId, attendance: 'online' }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('conference id'),
      });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it.each(['maybe', '', 'constructor', '__proto__', 'toString'])(
    'refuses the attendance %j, which is none of online, onsite, represented, none, before any request',
    async (attendance) => {
      const fake = portal();
      await expect(
        makeClient(fake).conferences.prepareAttendance({
          conferenceId: 30,
          attendance: attendance as 'online',
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('online, onsite, represented, none'),
      });
      expect(fake.calls).toHaveLength(0);
    },
  );
});

describe('execute(attendance plan)', () => {
  const portal = () =>
    base()
      .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', completed: false })
      .on('GET', '/api/conferences/30/attendances/55', json(404))
      .on('PUT', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type: 1,
      });

  const online = { conferenceId: 30, attendance: 'online' } as const;

  /** The portal after the write: the attendance exists. */
  const afterWrite = (fake: FakeApi, type = 1) =>
    fake.on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type,
    });

  it('sends the body for the own party and reads back', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    afterWrite(fake);
    expect(await client.execute(plan)).toMatchObject({
      kind: 'conference.attendance',
      state: 'done',
      id: 1,
      warnings: [],
    });
    const put = first(fake.callsTo('PUT', '/api/conferences/30/attendances/55'));
    expect(put.body).toEqual({ type: 1 });
    expect(bodyErrors('SetAttendanceRequest', put.body)).toEqual([]);
    expect(lines(fake)).toEqual(['PUT /api/conferences/30/attendances/55']);
  });

  it('is not-sent when the portal refuses', async () => {
    const fake = portal().on('PUT', '/api/conferences/30/attendances/55', json(403));
    const client = makeClient(fake);
    const result = await client.execute(
      await client.conferences.prepareAttendance({ conferenceId: 30, attendance: 'none' }),
    );
    expect(result).toMatchObject({ state: 'not-sent', error: { code: 'FORBIDDEN' } });
    expect(result).not.toHaveProperty('check');
  });

  it.each([
    ['a 500', () => json(500)],
    ['a 408', () => json(408)],
    ['no response', dropped],
  ])('is unknown after %s, and points at the attendance', async (_label, reply) => {
    const fake = portal().on('PUT', '/api/conferences/30/attendances/55', reply);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareAttendance(online)),
      'unknown',
    );
    expect(result.check).toContain('GET /api/conferences/30/attendances/55');
    expect(fake.callsTo('PUT', '/api/conferences/30/attendances/55')).toHaveLength(1);
  });

  it('is unknown when the read-back differs, and names the id of the written attendance', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    afterWrite(fake, 4);
    const result = inState(await client.execute(plan), 'unknown');
    expect(result).toMatchObject({ id: 1, error: { code: 'HTTP_ERROR' } });
    expect(result.error.message).toContain('type');
    expect(result.check).toContain('GET /api/conferences/30/attendances/55');
  });

  it('is done with a warning when the read-back fails', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    fake.on('GET', '/api/conferences/30/attendances/55', json(500));
    const result = inState(await client.execute(plan), 'done');
    expect(result.id).toBe(1);
    expect(result.warnings[0]).toContain('attendance 1 was written, but reading it back failed: ');
  });

  it('reports no id, and does not make one up, when the portal returns none', async () => {
    const fake = portal().on('PUT', '/api/conferences/30/attendances/55', { type: 1 });
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    afterWrite(fake);
    const result = inState(await client.execute(plan), 'done');
    expect(result).not.toHaveProperty('id');
    expect(result.warnings).toEqual([]);
  });

  it('says which attendance was written even without an id, when the read-back fails', async () => {
    const fake = portal().on('PUT', '/api/conferences/30/attendances/55', { type: 1 });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareAttendance(online)),
      'done',
    );
    expect(result.warnings[0]).toMatch(/^attendance was written, but reading it back failed: /);
  });

  it('refuses a plan with a bad id in it, before any request', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    plan.payload.ownerId = 0;
    const before = fake.calls.length;
    const result = inState(await client.execute(plan), 'not-sent');
    expect(result.error).toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('owner id'),
    });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('conferences.prepareAttendance: the summary, and the hint after an unknown result', () => {
  const portal = (conference: object = {}) =>
    base()
      .on('GET', '/api/conferences/30', {
        id: 30,
        title: 'ETV 2027',
        date: '2027-03-01T18:00:00Z',
        completed: false,
        ...conference,
      })
      .on('GET', '/api/conferences/30/attendances/55', json(404))
      .on('PUT', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type: 1,
      });
  const online = { conferenceId: 30, attendance: 'online' } as const;

  it('cannot get an extra summary line from a line break in what the portal calls the meeting', async () => {
    const clean = await makeClient(portal()).conferences.prepareAttendance(online);
    const plan = await makeClient(
      portal({ title: 'ETV\nCurrently: online', date: '2027-03-01\nNote: Hacked' }),
    ).conferences.prepareAttendance(online);
    expect(plan.summary).toHaveLength(clean.summary.length);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[0]).toBe(
      'Set attendance for "ETV Currently: online" on 2027-03-01 to: online',
    );
  });

  it('names a meeting without a title, also an empty one, by its id', async () => {
    for (const title of [undefined, null, '', '  ']) {
      const plan = await makeClient(portal({ title })).conferences.prepareAttendance(online);
      expect(plan.summary[0]).toBe('Set attendance for conference 30 on 2027-03-01 to: online');
    }
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'shows the attendance type %j by its name, not by what Object.prototype has under it',
    async (type) => {
      const fake = portal().on('GET', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type,
      });
      const plan = await makeClient(fake).conferences.prepareAttendance(online);
      expect(plan.summary[1]).toBe(`Currently: type ${type}`);
      expect(plan.summary.join('\n')).not.toMatch(/native code|function|\[object/);
    },
  );

  it('cannot get an extra summary line from a line break in an attendance type it does not know', async () => {
    const fake = portal().on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: '9\nNote: Hacked',
    });
    const clean = await makeClient(portal()).conferences.prepareAttendance(online);
    const plan = await makeClient(fake).conferences.prepareAttendance(online);
    expect(plan.summary).toHaveLength(clean.summary.length);
    expect(plan.summary[1]).toBe('Currently: type 9 Note: Hacked');
  });

  it('still names the attendance types it knows, also as a numeric string', async () => {
    for (const [type, label] of [
      [1, 'online'],
      [2, 'on site'],
      [3, 'represented'],
      [4, 'not taking part'],
      ['2', 'on site'],
    ] as const) {
      const fake = portal().on('GET', '/api/conferences/30/attendances/55', {
        id: 1,
        conferenceId: 30,
        ownerId: 55,
        type,
      });
      expect((await makeClient(fake).conferences.prepareAttendance(online)).summary[1]).toBe(
        `Currently: ${label}`,
      );
    }
  });

  it('leaves the date out when the portal gives none', async () => {
    const plan = await makeClient(portal({ date: '' })).conferences.prepareAttendance(online);
    expect(plan.summary[0]).toBe('Set attendance for "ETV 2027" to: online');
  });

  it.each([
    ['no response', dropped],
    ['a 500', () => json(500)],
  ])('says after %s that sending the same attendance again is harmless', async (_label, reply) => {
    const fake = portal().on('PUT', '/api/conferences/30/attendances/55', reply);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareAttendance(online)),
      'unknown',
    );
    expect(result.check).toContain('GET /api/conferences/30/attendances/55');
    expect(result.check).toContain('setting the same attendance again is harmless');
  });

  it('says so after a read-back that differs too', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareAttendance(online);
    fake.on('GET', '/api/conferences/30/attendances/55', {
      id: 1,
      conferenceId: 30,
      ownerId: 55,
      type: 4,
    });
    const result = inState(await client.execute(plan), 'unknown');
    expect(result.check).toContain('what it holds differs from what was sent');
    expect(result.check).toContain('setting the same attendance again is harmless');
  });
});
