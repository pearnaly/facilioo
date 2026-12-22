import { describe, expect, it } from 'vitest';
import { describePlan } from '../src/writes/plan.js';
import { PAIR } from './auth-harness.js';
import { FakeApi, json, makeClient, page } from './helpers.js';
import { bodyErrors } from './spec-validator.js';
import {
  base,
  closedSession,
  dropped,
  first,
  inState,
  lines,
  openSession,
  optionSession,
  writesOf,
} from './write-fixtures.js';

describe('conferences.prepareVote', () => {
  const portal = () =>
    base()
      .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', completed: false })
      .on(
        'GET',
        '/api/conferences/30/resolutions',
        page([{ id: 61, number: 3, title: 'Dachsanierung' }]),
      )
      .on(
        'GET',
        '/api/resolutions/61/voting-sessions',
        page([closedSession(90), openSession(91), optionSession(92)]),
      )
      .on(
        'GET',
        '/api/conferences/30/resolution-options',
        page([{ id: 71, resolutionId: 61, name: 'Angebot A' }]),
      )
      .on('POST', '/api/conference-votes', {
        id: 95,
        decision: 1,
        type: 2,
        isOptionVote: false,
        isRegularVote: true,
      })
      .on('GET', '/api/conference-votes/95', {
        id: 95,
        decision: 1,
        type: 2,
        isOptionVote: false,
        isRegularVote: true,
      });

  const yes = { conferenceId: 30, resolutionId: 61, choice: { decision: 'yes' } } as const;

  it('votes in the open session with the own party, and makes only reads', async () => {
    const fake = portal();
    const plan = await makeClient(fake).conferences.prepareVote(yes);
    expect(plan.payload).toEqual({
      kind: 'conference.vote',
      body: { type: 2, votingSessionId: 91, decision: 1, ownerId: 55, votedById: 55 },
    });
    expect(bodyErrors('ConferenceVoteWrite', plan.payload.body)).toEqual([]);
    expect(plan.summary.join('\n')).toContain('Dachsanierung');
    expect(plan.summary.join('\n')).toContain(
      'Voting session 91 (regular voting, opened 2027-03-01T18:30:00Z)',
    );
    expect(plan.summary.join('\n')).not.toContain('Warning');
    expect(plan.summary.join('\n')).toContain('least certain');
    // facilioo's Conferences page: owners vote on its conference website, and the votes are uploaded to facilioo afterwards.
    expect(plan.summary.join('\n')).toContain('may not count in the meeting');
    expect(plan.summary.join('\n')).toContain('https://developers.facilioo.de/docs/conferences');
    expect(plan.requests).toEqual([
      { method: 'POST', path: '/api/conference-votes', body: plan.payload.body },
    ]);
    expect(first(plan.requests).body).not.toBe(plan.payload.body);
    expect(plan.attachments).toEqual([]);
    expect(writesOf(fake)).toEqual([]);
    expect(fake.callsTo('GET', '/api/conferences/30/resolution-options')).toHaveLength(0);
  });

  it('says in the summary who votes, what, where and that it cannot be taken back', async () => {
    const text = (await makeClient(portal()).conferences.prepareVote(yes)).summary.join('\n');
    expect(text).toContain('resolution 3 (id 61) "Dachsanierung" in "ETV 2027"');
    expect(text).toContain('Erika Mustermann (party 55)');
    expect(text).toContain('Decision: yes');
    expect(text).toContain('Voting session 91');
    expect(text).toContain('cannot be changed or withdrawn');
  });

  it.each([
    ['yes', 1],
    ['no', 2],
    ['abstain', 0],
  ] as const)('maps %s to decision %i, which the spec accepts', async (decision, value) => {
    const plan = await makeClient(portal()).conferences.prepareVote({
      ...yes,
      choice: { decision },
    });
    expect(plan.payload.body).toEqual({
      type: 2,
      votingSessionId: 91,
      decision: value,
      ownerId: 55,
      votedById: 55,
    });
    expect(bodyErrors('ConferenceVoteWrite', plan.payload.body)).toEqual([]);
  });

  it('votes for an option of the resolution', async () => {
    const plan = await makeClient(portal()).conferences.prepareVote({
      conferenceId: 30,
      resolutionId: 61,
      choice: { decision: 'option', optionId: 71 },
    });
    expect(plan.payload.body).toEqual({
      type: 2,
      votingSessionId: 92,
      decision: 3,
      ownerId: 55,
      votedById: 55,
      resolutionOptionId: 71,
    });
    expect(bodyErrors('ConferenceVoteWrite', plan.payload.body)).toEqual([]);
    expect(plan.summary.join('\n')).toContain('option "Angebot A"');
    expect(plan.summary.join('\n')).toContain(
      'Voting session 92 (option voting, opened 2027-03-01T18:30:00Z)',
    );
  });

  it('names an option without a name by its number', async () => {
    const fake = portal().on(
      'GET',
      '/api/conferences/30/resolution-options',
      page([{ id: 71, resolutionId: 61, name: null }]),
    );
    const plan = await makeClient(fake).conferences.prepareVote({
      conferenceId: 30,
      resolutionId: 61,
      choice: { decision: 'option', optionId: 71 },
    });
    expect(plan.summary.join('\n')).toContain('option "option 71"');
  });

  it.each([['a resolution of another conference', { resolutionId: 62 }]])(
    'refuses %s',
    async (_label, change) => {
      await expect(
        makeClient(portal()).conferences.prepareVote({ ...yes, ...change }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    },
  );

  it('does not look at the voting sessions of a resolution that is not part of the conference', async () => {
    const fake = portal();
    await expect(
      makeClient(fake).conferences.prepareVote({ ...yes, resolutionId: 62 }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('does not belong to conference 30'),
    });
    expect(fake.callsTo('GET', '/api/resolutions/62/voting-sessions')).toHaveLength(0);
  });

  it('refuses an option that exists, but for another resolution of the conference', async () => {
    const fake = portal().on(
      'GET',
      '/api/conferences/30/resolution-options',
      page([{ id: 72, resolutionId: 62, name: 'Angebot B' }]),
    );
    await expect(
      makeClient(fake).conferences.prepareVote({
        ...yes,
        choice: { decision: 'option', optionId: 72 },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('option 72 does not belong to resolution 61'),
    });
  });

  it.each([
    ['no session at all', page([])],
    ['a session that has not started', page([{ id: 92, startedAt: null }])],
    [
      'a session whose voting has ended',
      page([{ id: 90, startedAt: '2027-03-01T18:00:00Z', votingEndedAt: '2027-03-01T18:10:00Z' }]),
    ],
    [
      'a session that has ended',
      page([{ id: 90, startedAt: '2027-03-01T18:00:00Z', endedAt: '2027-03-01T19:00:00Z' }]),
    ],
  ])('refuses when there is %s', async (_label, sessions) => {
    const fake = portal().on('GET', '/api/resolutions/61/voting-sessions', sessions);
    await expect(
      makeClient(fake).conferences.prepareVote({
        conferenceId: 30,
        resolutionId: 61,
        choice: { decision: 'no' },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('no open voting session'),
    });
  });

  it.each([
    [{ conferenceId: 0 }, 'conference id'],
    [{ resolutionId: -1 }, 'resolution id'],
    [{ resolutionId: 1.5 }, 'resolution id'],
    [{ choice: { decision: 'option' as const, optionId: 0 } }, 'option id'],
    [{ choice: { decision: 'option' as const, optionId: Number.NaN } }, 'option id'],
    [{ choice: { decision: 'option' as const } as unknown as { decision: 'yes' } }, 'option id'],
  ])('refuses %o before any request', async (change, what) => {
    const fake = portal();
    await expect(
      makeClient(fake).conferences.prepareVote({ ...yes, ...change }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining(what),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    { decision: 'maybe' },
    { decision: '' },
    { decision: 'constructor' },
    { decision: 1 },
    {},
    null,
    'yes',
  ])(
    'refuses the decision %j, which is none of yes, no, abstain, option, before any request',
    async (choice) => {
      const fake = portal();
      await expect(
        makeClient(fake).conferences.prepareVote({
          ...yes,
          choice: choice as unknown as { decision: 'yes' },
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('yes, no, abstain or option'),
      });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it('refuses a meeting that is marked as completed, before reading any session, and sends nothing', async () => {
    // A vote there cannot count and cannot be withdrawn.
    const fake = portal().on('GET', '/api/conferences/30', {
      id: 30,
      title: 'ETV 2026',
      completed: true,
    });
    await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('conference 30 is marked as completed'),
    });
    expect(fake.callsTo('GET', '/api/resolutions/61/voting-sessions')).toHaveLength(0);
    expect(writesOf(fake)).toEqual([]);
  });

  describe('a meeting that is over', () => {
    // ConferenceState: 0 InPreparation, 1 InProgress, 2 InReview, 3 Completed, 4 Errored.
    const meeting = (fields: object) =>
      portal().on('GET', '/api/conferences/30', {
        id: 30,
        title: 'ETV 2027',
        completed: false,
        ...fields,
      });

    it.each([
      ['state 2 (InReview)', { state: 2 }, 'conference 30 is in review (state 2)'],
      ['state 3 (Completed)', { state: 3 }, 'conference 30 is completed (state 3)'],
      [
        'an end time',
        { state: 1, endedAt: '2027-03-01T20:00:00Z' },
        'conference 30 has ended (endedAt is set)',
      ],
      ['an end time and no state', { endedAt: '2027-03-01T20:00:00Z' }, 'conference 30 has ended'],
      [
        'the completed flag and a running state',
        { completed: true, state: 1 },
        'conference 30 is marked as completed',
      ],
    ])(
      'is refused for %s, before any session is read, and sends nothing',
      async (_what, fields, said) => {
        const fake = meeting(fields);
        await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
          code: 'INVALID_INPUT',
          message: expect.stringContaining(said),
        });
        expect(fake.callsTo('GET', '/api/resolutions/61/voting-sessions')).toHaveLength(0);
        expect(writesOf(fake)).toEqual([]);
      },
    );

    it.each([
      ['a running meeting (state 1, no end time)', { state: 1 }],
      ['a running meeting with a null end time', { state: 1, endedAt: null }],
      ['a meeting in preparation (state 0)', { state: 0 }],
      ['a meeting in the state Errored (4)', { state: 4 }],
      ['no state and no end time', {}],
      ['a state that is null', { state: null }],
      ['a state that is not known (9)', { state: 9 }],
      ['a state that is no number', { state: 'InReview' }],
    ])('still prepares the vote for %s', async (_what, fields) => {
      const plan = await makeClient(meeting(fields)).conferences.prepareVote(yes);
      expect(plan.payload.body.votingSessionId).toBe(91);
      expect(plan.summary.join('\n')).not.toContain('Warning: the meeting');
    });
  });

  describe('which voting session', () => {
    const option = {
      conferenceId: 30,
      resolutionId: 61,
      choice: { decision: 'option', optionId: 71 },
    } as const;
    const withSessions = (sessions: object[]) =>
      portal().on('GET', '/api/resolutions/61/voting-sessions', page(sessions));
    const withResolution = (flags: object) =>
      portal().on(
        'GET',
        '/api/conferences/30/resolutions',
        page([{ id: 61, number: 3, title: 'Dachsanierung', ...flags }]),
      );
    /** Nothing was written on the way to a refusal. */
    const noWrites = (fake: FakeApi) => {
      expect(writesOf(fake)).toEqual([]);
      expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(0);
    };

    it('takes the option session for an option vote, and the regular session for yes, no and abstain', async () => {
      const sessions = [closedSession(90), openSession(91), optionSession(92)];
      const forOption = await makeClient(withSessions(sessions)).conferences.prepareVote(option);
      expect(forOption.payload.body.votingSessionId).toBe(92);
      for (const decision of ['yes', 'no', 'abstain'] as const) {
        const plan = await makeClient(withSessions(sessions)).conferences.prepareVote({
          ...yes,
          choice: { decision },
        });
        expect(plan.payload.body.votingSessionId).toBe(91);
      }
    });

    it('does not depend on the order of the sessions', async () => {
      const sessions = [optionSession(92), openSession(91), closedSession(90)];
      expect(
        (await makeClient(withSessions(sessions)).conferences.prepareVote(yes)).payload.body
          .votingSessionId,
      ).toBe(91);
      expect(
        (await makeClient(withSessions(sessions)).conferences.prepareVote(option)).payload.body
          .votingSessionId,
      ).toBe(92);
    });

    it('takes a session that is both regular and option for either kind of decision', async () => {
      const both = [openSession(91, { isOptionVotingSession: true })];
      expect(
        (await makeClient(withSessions(both)).conferences.prepareVote(yes)).payload.body
          .votingSessionId,
      ).toBe(91);
      expect(
        (await makeClient(withSessions(both)).conferences.prepareVote(option)).payload.body
          .votingSessionId,
      ).toBe(91);
    });

    it('refuses two matching open sessions without an id, lists both, and never guesses', async () => {
      const fake = withSessions([
        closedSession(90),
        openSession(91),
        optionSession(92),
        openSession(93),
      ]);
      await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringMatching(/91, 93.*voting session id/),
      });
      noWrites(fake);
      const twoOptions = withSessions([optionSession(92), optionSession(94)]);
      await expect(makeClient(twoOptions).conferences.prepareVote(option)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('92, 94'),
      });
      noWrites(twoOptions);
    });

    it('does not guess between a session of unknown kind and one of the right kind either', async () => {
      const bare = { id: 91, startedAt: '2027-03-01T18:30:00Z' };
      const fake = withSessions([bare, openSession(93)]);
      await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('91, 93'),
      });
      noWrites(fake);
    });

    it('takes the session that the voting session id names, out of several', async () => {
      const sessions = [closedSession(90), openSession(91), optionSession(92), openSession(93)];
      for (const id of [91, 93]) {
        const plan = await makeClient(withSessions(sessions)).conferences.prepareVote({
          ...yes,
          votingSessionId: id,
        });
        expect(plan.payload.body.votingSessionId).toBe(id);
        expect(plan.summary.join('\n')).toContain(`Voting session ${id} `);
      }
      const forOption = await makeClient(withSessions(sessions)).conferences.prepareVote({
        ...option,
        votingSessionId: 92,
      });
      expect(forOption.payload.body).toMatchObject({
        votingSessionId: 92,
        decision: 3,
        resolutionOptionId: 71,
      });
    });

    it.each([
      ['a session that has ended', 90, yes, 'voting session 90 of resolution 61 is not open'],
      ['a session that has not started', 94, yes, 'voting session 94 of resolution 61 is not open'],
      [
        'a session of another resolution',
        999,
        yes,
        'voting session 999 does not belong to resolution 61',
      ],
      [
        'a regular session, for an option vote',
        91,
        option,
        'voting session 91 of resolution 61 does not take an option vote',
      ],
      [
        'an option session, for a yes vote',
        92,
        yes,
        'voting session 92 of resolution 61 does not take a yes, no or abstain vote',
      ],
    ])(
      'refuses the voting session id of %s, and says why',
      async (_label, votingSessionId, input, message) => {
        const fake = withSessions([
          closedSession(90),
          openSession(91),
          optionSession(92),
          { id: 94, startedAt: null, votingEndedAt: null, endedAt: null },
        ]);
        await expect(
          makeClient(fake).conferences.prepareVote({ ...input, votingSessionId }),
        ).rejects.toMatchObject({
          code: 'INVALID_INPUT',
          message: expect.stringContaining(message),
        });
        noWrites(fake);
      },
    );

    it.each([0, -1, 1.5, Number.NaN, null])(
      'refuses the voting session id %s before any request',
      async (votingSessionId) => {
        const fake = portal();
        await expect(
          makeClient(fake).conferences.prepareVote({
            ...yes,
            votingSessionId: votingSessionId as unknown as number,
          }),
        ).rejects.toMatchObject({
          code: 'INVALID_INPUT',
          message: expect.stringContaining('voting session id'),
        });
        expect(fake.calls).toHaveLength(0);
      },
    );

    it('says in the refusal when only open sessions of another kind are there', async () => {
      const fake = withSessions([closedSession(90), optionSession(92)]);
      await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringMatching(
          /no open voting session for resolution 61 that takes a yes, no or abstain vote.*another kind/,
        ),
      });
      noWrites(fake);
      const regularOnly = withSessions([openSession(91)]);
      await expect(makeClient(regularOnly).conferences.prepareVote(option)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('that takes an option vote'),
      });
      noWrites(regularOnly);
    });

    it.each([
      ['no flags', {}],
      ['flags that are null', { isRegularVotingSession: null, isOptionVotingSession: null }],
    ])(
      'keeps a session with %s as a candidate, and warns that its kind could not be checked',
      async (_label, flags) => {
        const fake = withSessions([{ id: 91, startedAt: '2027-03-01T18:30:00Z', ...flags }]);
        for (const input of [yes, option]) {
          const plan = await makeClient(fake).conferences.prepareVote(input);
          expect(plan.payload.body.votingSessionId).toBe(91);
          const text = plan.summary.join('\n');
          expect(text).toContain('Voting session 91 (opened 2027-03-01T18:30:00Z)');
          expect(text).toContain('Warning: the kind of voting session 91 could not be checked');
        }
        expect(writesOf(fake)).toEqual([]);
      },
    );

    it('does not warn when the flags confirm the kind', async () => {
      const fake = withSessions([openSession(91), optionSession(92)]);
      for (const input of [yes, option]) {
        expect(
          (await makeClient(fake).conferences.prepareVote(input)).summary.join('\n'),
        ).not.toContain('could not be checked');
      }
    });

    it.each([
      ['option votes', { hasOptionsVoting: false }, option, 'resolution 61 has no option voting'],
      ['yes votes', { hasSimpleVoting: false }, yes, 'resolution 61 has no simple voting'],
      [
        'no votes',
        { hasSimpleVoting: false },
        { ...yes, choice: { decision: 'no' } } as const,
        'resolution 61 has no simple voting',
      ],
      [
        'abstentions',
        { hasSimpleVoting: false },
        { ...yes, choice: { decision: 'abstain' } } as const,
        'resolution 61 has no simple voting',
      ],
    ])(
      'refuses %s when the resolution says it has no such voting, before reading any session',
      async (_label, flags, input, message) => {
        const fake = withResolution(flags);
        await expect(makeClient(fake).conferences.prepareVote(input)).rejects.toMatchObject({
          code: 'INVALID_INPUT',
          message: expect.stringContaining(message),
        });
        expect(fake.callsTo('GET', '/api/resolutions/61/voting-sessions')).toHaveLength(0);
        expect(fake.callsTo('GET', '/api/conferences/30/resolution-options')).toHaveLength(0);
        noWrites(fake);
      },
    );

    it.each([null, undefined, true])(
      'does not refuse on a resolution flag that is %s',
      async (flag) => {
        const flags = { hasSimpleVoting: flag, hasOptionsVoting: flag };
        expect(
          (await makeClient(withResolution(flags)).conferences.prepareVote(yes)).payload.body
            .votingSessionId,
        ).toBe(91);
        expect(
          (await makeClient(withResolution(flags)).conferences.prepareVote(option)).payload.body
            .votingSessionId,
        ).toBe(92);
      },
    );

    it('never takes a session that belongs to another resolution, and refuses to vote in one by its id', async () => {
      const fake = withSessions([openSession(91), openSession(93, { resolutionId: 62 })]);
      expect(
        (await makeClient(fake).conferences.prepareVote(yes)).payload.body.votingSessionId,
      ).toBe(91);

      const onlyForeign = withSessions([openSession(93, { resolutionId: 62 })]);
      await expect(makeClient(onlyForeign).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('no open voting session for resolution 61'),
      });
      noWrites(onlyForeign);

      await expect(
        makeClient(fake).conferences.prepareVote({ ...yes, votingSessionId: 93 }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('voting session 93 belongs to resolution 62'),
      });
      noWrites(fake);
    });

    it('does not count a foreign session as a second candidate', async () => {
      const fake = withSessions([
        openSession(91),
        openSession(93, { resolutionId: 62 }),
        openSession(94, { resolutionId: 62 }),
      ]);
      expect(
        (await makeClient(fake).conferences.prepareVote(yes)).payload.body.votingSessionId,
      ).toBe(91);
    });

    it('keeps a session whose resolution is not given as a candidate', async () => {
      const fake = withSessions([openSession(91, { resolutionId: null })]);
      expect(
        (await makeClient(fake).conferences.prepareVote(yes)).payload.body.votingSessionId,
      ).toBe(91);
    });

    it('does not take a session that has been deleted, and refuses its id as not open', async () => {
      const deleted = openSession(91, { deleted: '2027-03-02T09:00:00Z' });
      const fake = withSessions([deleted, openSession(93)]);
      expect(
        (await makeClient(fake).conferences.prepareVote(yes)).payload.body.votingSessionId,
      ).toBe(93);
      await expect(
        makeClient(fake).conferences.prepareVote({ ...yes, votingSessionId: 91 }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('voting session 91 of resolution 61 is not open'),
      });
      const onlyDeleted = withSessions([deleted]);
      await expect(makeClient(onlyDeleted).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('no open voting session'),
      });
      noWrites(onlyDeleted);
    });

    it('refuses a resolution that has been deleted, before reading any session', async () => {
      const fake = withResolution({ deleted: '2027-03-02T09:00:00Z' });
      await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('resolution 61 has been deleted'),
      });
      expect(fake.callsTo('GET', '/api/resolutions/61/voting-sessions')).toHaveLength(0);
      noWrites(fake);
    });

    it('refuses a resolution that has been skipped, before reading any session, and only then', async () => {
      // A vote there cannot count and cannot be withdrawn.
      const fake = withResolution({ hasBeenSkipped: true });
      await expect(makeClient(fake).conferences.prepareVote(yes)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('resolution 61 has been skipped'),
      });
      expect(fake.callsTo('GET', '/api/resolutions/61/voting-sessions')).toHaveLength(0);
      noWrites(fake);
      const plain = (
        await makeClient(withResolution({ hasBeenSkipped: false })).conferences.prepareVote(yes)
      ).summary.join('\n');
      expect(plain).not.toContain('skipped');
    });

    it('does not find an option that has been deleted', async () => {
      const fake = portal().on(
        'GET',
        '/api/conferences/30/resolution-options',
        page([{ id: 71, resolutionId: 61, name: 'Angebot A', deleted: '2027-03-02T09:00:00Z' }]),
      );
      await expect(makeClient(fake).conferences.prepareVote(option)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('option 71 of resolution 61 has been deleted'),
      });
      noWrites(fake);
    });

    it('lets one kind of vote through when only the other is ruled out', async () => {
      const onlyOptions = withResolution({ hasSimpleVoting: false, hasOptionsVoting: true });
      expect(
        (await makeClient(onlyOptions).conferences.prepareVote(option)).payload.body
          .votingSessionId,
      ).toBe(92);
      const onlySimple = withResolution({ hasSimpleVoting: true, hasOptionsVoting: false });
      expect(
        (await makeClient(onlySimple).conferences.prepareVote(yes)).payload.body.votingSessionId,
      ).toBe(91);
    });
  });
});

describe('execute(vote plan)', () => {
  /** What the portal answers for a yes vote in session 91: the vote as it was recorded. */
  const recorded = {
    id: 95,
    decision: 1,
    type: 2,
    votingSessionId: 91,
    ownerId: 55,
    votedById: 55,
    isOptionVote: false,
    isRegularVote: true,
  };
  const portal = () =>
    base()
      .on('GET', '/api/conferences/30', { id: 30, title: 'ETV 2027', completed: false })
      .on(
        'GET',
        '/api/conferences/30/resolutions',
        page([{ id: 61, number: 3, title: 'Dachsanierung' }]),
      )
      .on('GET', '/api/resolutions/61/voting-sessions', page([openSession(91), optionSession(92)]))
      .on(
        'GET',
        '/api/conferences/30/resolution-options',
        page([{ id: 71, resolutionId: 61, name: 'Angebot A' }]),
      )
      .on('POST', '/api/conference-votes', recorded)
      .on('GET', '/api/conference-votes/95', recorded);

  const yes = { conferenceId: 30, resolutionId: 61, choice: { decision: 'yes' } } as const;
  const option = {
    conferenceId: 30,
    resolutionId: 61,
    choice: { decision: 'option', optionId: 71 },
  } as const;

  it('sends and reads back, with exactly the body that was shown', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareVote(yes);
    expect(await client.execute(plan)).toMatchObject({
      kind: 'conference.vote',
      state: 'done',
      id: 95,
      warnings: [],
    });
    expect(lines(fake)).toEqual(['POST /api/conference-votes']);
    const sent = first(fake.callsTo('POST', '/api/conference-votes')).body;
    expect(sent).toEqual({ type: 2, votingSessionId: 91, decision: 1, ownerId: 55, votedById: 55 });
    expect(bodyErrors('ConferenceVoteWrite', sent)).toEqual([]);
  });

  it('sends the option and checks it in the read-back', async () => {
    const readBack = {
      ...recorded,
      decision: 3,
      votingSessionId: 92,
      resolutionOptionId: 71,
      isOptionVote: true,
      isRegularVote: false,
    };
    const fake = portal()
      .on('POST', '/api/conference-votes', readBack)
      .on('GET', '/api/conference-votes/95', readBack);
    const client = makeClient(fake);
    expect(await client.execute(await client.conferences.prepareVote(option))).toMatchObject({
      state: 'done',
      id: 95,
    });
    const sent = first(fake.callsTo('POST', '/api/conference-votes')).body;
    expect(sent).toEqual({
      type: 2,
      votingSessionId: 92,
      decision: 3,
      ownerId: 55,
      votedById: 55,
      resolutionOptionId: 71,
    });
    expect(bodyErrors('ConferenceVoteWrite', sent)).toEqual([]);
  });

  it('sends the payload, not the request preview, even if the preview was edited', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.conferences.prepareVote(yes);
    (first(plan.requests).body as { decision: number }).decision = 2;
    (first(describePlan(plan).requests).body as { decision: number }).decision = 0;
    await client.execute(plan);
    expect(first(fake.callsTo('POST', '/api/conference-votes')).body).toMatchObject({
      decision: 1,
    });
  });

  it('is unknown when the read-back decision differs', async () => {
    const fake = portal().on('GET', '/api/conference-votes/95', { ...recorded, decision: 2 });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'unknown',
    );
    expect(result).toMatchObject({ id: 95, error: { code: 'HTTP_ERROR' } });
    expect(result.error.message).toContain('decision');
    expect(result.check).toContain('vote 95');
  });

  it('is unknown when the read-back option differs', async () => {
    const written = {
      ...recorded,
      decision: 3,
      votingSessionId: 92,
      resolutionOptionId: 72,
      isOptionVote: true,
      isRegularVote: false,
    };
    const fake = portal()
      .on('POST', '/api/conference-votes', written)
      .on('GET', '/api/conference-votes/95', written);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(option)),
      'unknown',
    );
    expect(result.error.message).toContain('resolutionOptionId');
  });

  it.each([
    ['votingSessionId', { votingSessionId: 92 }],
    ['ownerId', { ownerId: 56 }],
    ['votedById', { votedById: 56 }],
  ])('is unknown when the read-back %s differs', async (name, change) => {
    const fake = portal().on('GET', '/api/conference-votes/95', { ...recorded, ...change });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'unknown',
    );
    expect(result).toMatchObject({ id: 95, error: { code: 'HTTP_ERROR' } });
    expect(result.error.message).toContain(name);
    expect(result.check).toContain('vote 95');
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it.each([
    [
      'carries none of the fields',
      { id: 95, decision: 1, type: 2, isOptionVote: false, isRegularVote: true },
    ],
    [
      'carries them as null',
      { ...recorded, votingSessionId: null, ownerId: null, votedById: null },
    ],
  ])('does not take a read-back that %s for a difference', async (_label, readBack) => {
    const fake = portal().on('GET', '/api/conference-votes/95', readBack);
    const client = makeClient(fake);
    expect(await client.execute(await client.conferences.prepareVote(yes))).toMatchObject({
      state: 'done',
      id: 95,
      warnings: [],
    });
  });

  it('does not take a null resolutionOptionId in the read-back of an option vote for a difference', async () => {
    const written = {
      ...recorded,
      decision: 3,
      votingSessionId: 92,
      resolutionOptionId: 71,
      isOptionVote: true,
      isRegularVote: false,
    };
    for (const readBack of [
      { ...written, resolutionOptionId: null },
      (({ resolutionOptionId: _o, ...rest }) => rest)(written),
    ]) {
      const fake = portal()
        .on('POST', '/api/conference-votes', written)
        .on('GET', '/api/conference-votes/95', readBack);
      const client = makeClient(fake);
      expect(await client.execute(await client.conferences.prepareVote(option))).toMatchObject({
        state: 'done',
        id: 95,
        warnings: [],
      });
    }
  });

  it('still compares the decision when the read-back carries no option', async () => {
    const written = {
      ...recorded,
      decision: 3,
      votingSessionId: 92,
      resolutionOptionId: 71,
      isOptionVote: true,
      isRegularVote: false,
    };
    const fake = portal()
      .on('POST', '/api/conference-votes', written)
      .on('GET', '/api/conference-votes/95', { ...written, decision: 1, resolutionOptionId: null });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(option)),
      'unknown',
    );
    expect(result.error.message).toContain('decision');
  });

  it('is unknown when the read-back names an option that a yes vote did not send', async () => {
    const fake = portal().on('GET', '/api/conference-votes/95', {
      ...recorded,
      resolutionOptionId: 71,
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'unknown',
    );
    expect(result.error.message).toContain('resolutionOptionId');
  });

  it('is done with a warning when the read-back fails', async () => {
    const fake = portal().on('GET', '/api/conference-votes/95', json(500));
    const client = makeClient(fake);
    const result = inState(await client.execute(await client.conferences.prepareVote(yes)), 'done');
    expect(result.id).toBe(95);
    expect(result.warnings[0]).toContain('vote 95 was written, but reading it back failed: ');
  });

  it('is done with a warning when the portal returns no usable id', async () => {
    const fake = portal().on('POST', '/api/conference-votes', { decision: 1 });
    const client = makeClient(fake);
    const result = inState(await client.execute(await client.conferences.prepareVote(yes)), 'done');
    expect(result.id).toBeUndefined();
    expect(result.warnings).toEqual(['the portal accepted the vote but returned no usable id']);
    expect(fake.callsTo('GET', '/api/conference-votes/95')).toHaveLength(0);
  });

  it.each([
    [400, 'HTTP_ERROR'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'HTTP_ERROR'],
    [422, 'HTTP_ERROR'],
  ])('is not-sent after a %i on the vote request', async (status, code) => {
    const fake = portal().on('POST', '/api/conference-votes', json(status, { title: 'Refused' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'not-sent',
    );
    expect(result.error.code).toBe(code);
    expect(result).not.toHaveProperty('check');
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it.each([408, 500, 502, 503, 504])(
    'is unknown after a %i on the vote request, and sends it once',
    async (status) => {
      const fake = portal().on('POST', '/api/conference-votes', json(status));
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.conferences.prepareVote(yes)),
        'unknown',
      );
      expect(result.check).toContain('voting session 91');
      expect(result.check).toContain('do not vote again');
      expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
      expect(fake.callsTo('GET', '/api/conference-votes/95')).toHaveLength(0);
    },
  );

  it.each([
    ['no response', dropped],
    [
      'a cut-off answer',
      () =>
        new Response('{"id":', { status: 200, headers: { 'content-type': 'application/json' } }),
    ],
  ])('is unknown after %s on the vote request', async (_label, reply) => {
    const fake = portal().on('POST', '/api/conference-votes', reply);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'unknown',
    );
    expect(result.check).toBeTruthy();
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it('is not-sent when the vote request gets a 401 and the session cannot be recovered', async () => {
    const fake = portal()
      .on('POST', '/api/conference-votes', json(401))
      .on('POST', '/api/auth/refresh', json(503, { title: 'down' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.conferences.prepareVote(yes)),
      'not-sent',
    );
    expect(result).not.toHaveProperty('check');
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(1);
  });

  it('repeats the vote request once after a 401 and a recovered session: the first was refused, so one vote counts', async () => {
    const fake = portal()
      .on('POST', '/api/auth/refresh', PAIR('access-2', 'refresh-2'))
      .on('POST', '/api/conference-votes', (_req, _body, call) =>
        call === 1 ? json(401) : json(200, recorded),
      );
    const client = makeClient(fake);
    expect(await client.execute(await client.conferences.prepareVote(yes))).toMatchObject({
      state: 'done',
      id: 95,
    });
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(2);
  });

  it('is unknown when the repeated vote request gets no response, and does not send a third', async () => {
    const fake = portal()
      .on('POST', '/api/auth/refresh', PAIR('access-2', 'refresh-2'))
      .on('POST', '/api/conference-votes', (_req, _body, call) =>
        call === 1 ? json(401) : dropped(),
      );
    const client = makeClient(fake);
    inState(await client.execute(await client.conferences.prepareVote(yes)), 'unknown');
    expect(fake.callsTo('POST', '/api/conference-votes')).toHaveLength(2);
  });
});

describe('conferences.prepareVote: the summary', () => {
  const portal = (
    over: { conference?: object; resolution?: object; party?: object; options?: object[] } = {},
  ) =>
    base()
      .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann', ...over.party })
      .on('GET', '/api/conferences/30', {
        id: 30,
        title: 'ETV 2027',
        completed: false,
        ...over.conference,
      })
      .on(
        'GET',
        '/api/conferences/30/resolutions',
        page([{ id: 61, number: 3, title: 'Dachsanierung', ...over.resolution }]),
      )
      .on('GET', '/api/resolutions/61/voting-sessions', page([openSession(91), optionSession(92)]))
      .on(
        'GET',
        '/api/conferences/30/resolution-options',
        page(over.options ?? [{ id: 71, resolutionId: 61, name: 'Angebot A' }]),
      );
  const yes = { conferenceId: 30, resolutionId: 61, choice: { decision: 'yes' } } as const;
  const option = {
    conferenceId: 30,
    resolutionId: 61,
    choice: { decision: 'option', optionId: 71 },
  } as const;

  it('names a resolution by number, id and title', async () => {
    const plan = await makeClient(portal()).conferences.prepareVote(yes);
    expect(plan.summary[0]).toBe('Vote on resolution 3 (id 61) "Dachsanierung" in "ETV 2027"');
  });

  it.each([
    [
      'no number and no title',
      { number: undefined, title: undefined },
      'resolution ? (id 61) (no title)',
    ],
    [
      'a null number and a null title',
      { number: null, title: null },
      'resolution ? (id 61) (no title)',
    ],
    ['an empty title', { title: '' }, 'resolution 3 (id 61) (no title)'],
    ['a title of blanks and line breaks', { title: ' \n ' }, 'resolution 3 (id 61) (no title)'],
  ])('shows a resolution with %s', async (_label, resolution, expected) => {
    const plan = await makeClient(portal({ resolution })).conferences.prepareVote(yes);
    expect(plan.summary[0]).toBe(`Vote on ${expected} in "ETV 2027"`);
  });

  it('cannot get an extra summary line from a line break in the number of the resolution', async () => {
    const clean = await makeClient(portal()).conferences.prepareVote(yes);
    const plan = await makeClient(
      portal({ resolution: { number: '3\nDecision: no' } }),
    ).conferences.prepareVote(yes);
    expect(plan.summary).toHaveLength(clean.summary.length);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[0]).toBe(
      'Vote on resolution 3 Decision: no (id 61) "Dachsanierung" in "ETV 2027"',
    );
  });

  it.each([
    ['a missing number', undefined, '?'],
    ['a null number', null, '?'],
    ['an empty number', '', '?'],
    ['a number of blanks and line breaks', ' \n ', '?'],
    ['the number 0', 0, '0'],
    ['a number', 12, '12'],
  ])('shows %s in the summary as the placeholder or the number', async (_label, number, shown) => {
    const plan = await makeClient(portal({ resolution: { number } })).conferences.prepareVote(yes);
    expect(plan.summary[0]).toBe(
      `Vote on resolution ${shown} (id 61) "Dachsanierung" in "ETV 2027"`,
    );
  });

  it('names a conference without a title, also an empty one, by its id', async () => {
    for (const title of [undefined, null, '', ' ']) {
      const plan = await makeClient(portal({ conference: { title } })).conferences.prepareVote(yes);
      expect(plan.summary[0]).toBe('Vote on resolution 3 (id 61) "Dachsanierung" in conference 30');
    }
  });

  it('names the voter by party when the portal gives no name, also an empty one', async () => {
    for (const fullName of [undefined, null, '', ' ']) {
      const plan = await makeClient(portal({ party: { fullName } })).conferences.prepareVote(yes);
      expect(plan.summary[1]).toBe('Voter: party 55, as the owner and as the person voting');
    }
  });

  it('names an option without a name, also an empty one, by its id', async () => {
    for (const name of [undefined, null, '', ' ']) {
      const plan = await makeClient(
        portal({ options: [{ id: 71, resolutionId: 61, name }] }),
      ).conferences.prepareVote(option);
      expect(plan.summary[2]).toBe('Decision: option "option 71"');
    }
  });

  it('cannot get an extra summary line from a line break in anything the portal calls things', async () => {
    const clean = await makeClient(portal()).conferences.prepareVote(option);
    const fake = portal({
      conference: { title: 'ETV\nDecision: no' },
      resolution: { title: 'Dach\r\nVoter: someone else' },
      party: { fullName: 'Erika\nMustermann\u2028x' },
      options: [{ id: 71, resolutionId: 61, name: 'Angebot\nA' }],
    });
    const plan = await makeClient(fake).conferences.prepareVote(option);
    expect(plan.summary).toHaveLength(clean.summary.length);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[0]).toBe(
      'Vote on resolution 3 (id 61) "Dach Voter: someone else" in "ETV Decision: no"',
    );
    expect(plan.summary[1]).toBe(
      'Voter: Erika Mustermann x (party 55), as the owner and as the person voting',
    );
    expect(plan.summary[2]).toBe('Decision: option "Angebot A"');
  });

  it('cannot get an extra summary line from a line break in the time a session was opened', async () => {
    const fake = portal().on(
      'GET',
      '/api/resolutions/61/voting-sessions',
      page([openSession(91, { startedAt: '2027-03-01T18:30:00Z\nDecision: no' })]),
    );
    const plan = await makeClient(fake).conferences.prepareVote(yes);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[3]).toBe(
      'Voting session 91 (regular voting, opened 2027-03-01T18:30:00Z Decision: no)',
    );
  });
});
