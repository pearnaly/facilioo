import type { Ctx } from '../context.js';
import type {
  ConferenceRead,
  ConferenceVoteWrite,
  ResolutionRead,
  VotingSessionRead,
} from '../types.js';
import { checkId, invalid } from '../validate.js';
import {
  DECISION,
  isOpenVotingSession,
  isSessionOfResolution,
  kindConfirmed,
  sessionTakes,
  VOTE_TYPE_CONFERENCE,
  type DecisionName,
} from './lookups.js';
import {
  failedSend,
  idOf,
  summaryText,
  stampPlan,
  verify,
  type PlanOf,
  type WriteResult,
} from './plan.js';

export type VoteChoice =
  { decision: 'yes' | 'no' | 'abstain' } | { decision: 'option'; optionId: number };

export interface VoteInput {
  conferenceId: number;
  resolutionId: number;
  choice: VoteChoice;
  /**
   * The voting session to vote in. Needed when the resolution has more than one open session that takes this
   * decision; without it, a single open session of the right kind is used, and anything else is refused.
   */
  votingSessionId?: number;
}

/** The decision comes from outside the type system too (a command line, a tool call): refuse anything else. */
function checkChoice(choice: VoteChoice): void {
  // Own properties only: a name such as "constructor" must not find something on Object.prototype.
  if (
    typeof choice !== 'object' ||
    choice === null ||
    typeof choice.decision !== 'string' ||
    !Object.hasOwn(DECISION, choice.decision)
  ) {
    throw invalid('the decision must be yes, no, abstain or option');
  }
  if (choice.decision === 'option') checkId(choice.optionId, 'option id');
}

const WHAT: Record<DecisionName, string> = {
  yes: 'a yes, no or abstain vote',
  no: 'a yes, no or abstain vote',
  abstain: 'a yes, no or abstain vote',
  option: 'an option vote',
};

/** Refuses a decision the resolution says it cannot take. Only an explicit `false` refuses. */
function checkResolutionTakes(resolution: ResolutionRead, decision: DecisionName): void {
  if (decision === 'option') {
    if (resolution.hasOptionsVoting === false) {
      throw invalid(
        `resolution ${resolution.id} has no option voting, so an option vote does not apply`,
      );
    }
  } else if (resolution.hasSimpleVoting === false) {
    throw invalid(
      `resolution ${resolution.id} has no simple voting, so a yes, no or abstain vote does not apply`,
    );
  }
}

/**
 * The voting session this vote goes to. A session is a candidate when it is open and its kind fits the decision.
 * A session id from the caller must be a candidate; without one, exactly one candidate is taken. Never a guess.
 */
async function chooseSession(
  c: Ctx,
  input: VoteInput,
  decision: DecisionName,
): Promise<VotingSessionRead> {
  const resolutionId = input.resolutionId;
  const sessions = await c.client.resolutions.votingSessions(resolutionId);

  if (input.votingSessionId !== undefined) {
    const id = input.votingSessionId;
    const wanted = sessions.find((s) => s.id === id);
    if (!wanted)
      throw invalid(`voting session ${id} does not belong to resolution ${resolutionId}`);
    if (!isSessionOfResolution(wanted, resolutionId)) {
      throw invalid(
        `voting session ${id} belongs to resolution ${wanted.resolutionId}, not to resolution ${resolutionId}`,
      );
    }
    if (!isOpenVotingSession(wanted)) {
      throw invalid(
        `voting session ${id} of resolution ${resolutionId} is not open (it has not started, or its voting or the session has ended)`,
      );
    }
    if (!sessionTakes(wanted, decision)) {
      throw invalid(
        `voting session ${id} of resolution ${resolutionId} does not take ${WHAT[decision]}`,
      );
    }
    return wanted;
  }

  const open = sessions.filter(
    (s) => isSessionOfResolution(s, resolutionId) && isOpenVotingSession(s),
  );
  const candidates = open.filter((s) => sessionTakes(s, decision));
  const [only, ...others] = candidates;
  if (only !== undefined && others.length === 0) return only;
  if (only === undefined) {
    const other = open.length;
    throw invalid(
      `no open voting session for resolution ${resolutionId} that takes ${WHAT[decision]}` +
        (other > 0 ? ` (${other} open session${other === 1 ? '' : 's'} of another kind)` : ''),
    );
  }
  throw invalid(
    `resolution ${resolutionId} has ${candidates.length} open voting sessions that take ${WHAT[decision]} (${candidates.map((s) => s.id).join(', ')}): ` +
      'pass a voting session id to say which one',
  );
}

/**
 * facilioo's Conferences page says that owners vote on its conference website and that the votes are uploaded to facilioo
 * afterwards. A vote sent to this API therefore may not count in the meeting. Shown in every plan for a vote.
 */
const MEETING_NOTE =
  "Note: facilioo's documentation says owners vote on its conference website and that the votes are uploaded to facilioo afterwards, so a vote sent through this tool may not count in the meeting (https://developers.facilioo.de/docs/conferences).";

// ConferenceState of the API: 0 InPreparation, 1 InProgress, 2 InReview, 3 Completed, 4 Errored.
const STATE_IN_REVIEW = 2;
const STATE_COMPLETED = 3;

/**
 * Why a meeting is over, when it is: marked as completed, in the state InReview (2) or Completed (3), or with an end time.
 * A running meeting (InProgress, 1, no end time) is not. Neither is one in preparation or with the state Errored, and neither is
 * one whose state is missing or not a state that is known: the portal is the judge of those, and a vote that it does not
 * accept comes back as a refusal.
 */
function whyMeetingIsOver(
  conference: Pick<ConferenceRead, 'completed' | 'state' | 'endedAt'>,
): string | undefined {
  if (conference.completed) return 'is marked as completed';
  if (conference.state === STATE_COMPLETED) return `is completed (state ${STATE_COMPLETED})`;
  if (conference.state === STATE_IN_REVIEW) return `is in review (state ${STATE_IN_REVIEW})`;
  if (typeof conference.endedAt === 'string' && conference.endedAt !== '')
    return 'has ended (endedAt is set)';
  return undefined;
}

export async function prepareVote(c: Ctx, input: VoteInput): Promise<PlanOf<'conference.vote'>> {
  checkId(input.conferenceId, 'conference id');
  checkId(input.resolutionId, 'resolution id');
  checkChoice(input.choice);
  const choice = input.choice;
  if (input.votingSessionId !== undefined) checkId(input.votingSessionId, 'voting session id');

  const [conference, resolutions, { party }] = await Promise.all([
    c.client.conferences.get(input.conferenceId),
    c.client.conferences.resolutions(input.conferenceId),
    c.client.me(),
  ]);
  checkId(party.id, 'own party id');
  const resolution = resolutions.find((r) => r.id === input.resolutionId);
  if (!resolution)
    throw invalid(
      `resolution ${input.resolutionId} does not belong to conference ${input.conferenceId}`,
    );

  if (resolution.deleted) throw invalid(`resolution ${resolution.id} has been deleted`);
  // A vote in a meeting that is over, or on a resolution that was skipped, may not count, and a vote cannot be withdrawn.
  const over = whyMeetingIsOver(conference);
  if (over)
    throw invalid(
      `conference ${conference.id} ${over}: a vote there may not count and cannot be withdrawn`,
    );
  if (resolution.hasBeenSkipped)
    throw invalid(
      `resolution ${resolution.id} has been skipped: a vote on it may not count and cannot be withdrawn`,
    );
  checkResolutionTakes(resolution, choice.decision);

  // Only now: the sessions of a resolution that is not part of this conference are none of our business.
  const session = await chooseSession(c, input, choice.decision);

  let optionLabel: string | undefined;
  if (choice.decision === 'option') {
    const optionId = choice.optionId;
    const options = await c.client.conferences.resolutionOptions(input.conferenceId);
    const option = options.find((o) => o.id === optionId && o.resolutionId === input.resolutionId);
    if (!option)
      throw invalid(`option ${optionId} does not belong to resolution ${input.resolutionId}`);
    if (option.deleted)
      throw invalid(`option ${optionId} of resolution ${input.resolutionId} has been deleted`);
    optionLabel = summaryText(option.name) || `option ${option.id}`;
  }

  const body: ConferenceVoteWrite = {
    type: VOTE_TYPE_CONFERENCE,
    votingSessionId: session.id,
    decision: DECISION[choice.decision],
    ownerId: party.id,
    votedById: party.id,
    ...(choice.decision === 'option' ? { resolutionOptionId: choice.optionId } : {}),
  };

  // What the portal says, shown to the person who confirms. Every text it supplied becomes one line, with a
  // name of our own when it gave none.
  const { isRegularVotingSession: regularSession, isOptionVotingSession: optionSession } = session;
  const kind =
    regularSession && optionSession
      ? 'regular and option voting'
      : regularSession
        ? 'regular voting'
        : optionSession
          ? 'option voting'
          : undefined;
  const opened = summaryText(session.startedAt);
  const details = [kind, opened ? `opened ${opened}` : undefined].filter(Boolean).join(', ');
  const resolutionTitle = summaryText(resolution.title);
  const resolutionNumber = summaryText(String(resolution.number ?? '')) || '?';
  const conferenceTitle = summaryText(conference.title);
  const voter = summaryText(party.fullName);

  return {
    kind: 'conference.vote',
    summary: [
      `Vote on resolution ${resolutionNumber} (id ${resolution.id})${resolutionTitle ? ` "${resolutionTitle}"` : ' (no title)'} in ${conferenceTitle ? `"${conferenceTitle}"` : `conference ${conference.id}`}`,
      `Voter: ${voter ? `${voter} (party ${party.id})` : `party ${party.id}`}, as the owner and as the person voting`,
      `Decision: ${optionLabel !== undefined ? `option "${optionLabel}"` : choice.decision}`,
      `Voting session ${session.id}${details ? ` (${details})` : ''}`,
      ...(kindConfirmed(session, choice.decision)
        ? []
        : [
            `Warning: the kind of voting session ${session.id} could not be checked, so it may not take ${WHAT[choice.decision]}.`,
          ]),
      'Note: this is the least certain write: the portal app itself does not vote through this API. A vote cannot be changed or withdrawn from here.',
      MEETING_NOTE,
    ],
    // A copy: editing what is shown must not change what is sent.
    requests: [{ method: 'POST', path: '/api/conference-votes', body: structuredClone(body) }],
    attachments: [],
    payload: { kind: 'conference.vote', body },
    ...(await stampPlan(c)),
  };
}

export async function executeVote(c: Ctx, plan: PlanOf<'conference.vote'>): Promise<WriteResult> {
  const { body } = plan.payload;
  // This API has no list of votes, so the check is a look at the portal itself.
  const check =
    `whether your vote on voting session ${body.votingSessionId ?? '?'} was recorded (this API cannot list votes: ` +
    `look at the resolution in the portal's web app); do not vote again until you know`;

  let created: unknown;
  try {
    created = await c.t.call('POST', '/api/conference-votes', () =>
      c.api.POST('/api/conference-votes', { body }),
    );
  } catch (e) {
    return failedSend(plan, e, check);
  }
  const id = idOf(created);
  if (id === undefined) {
    return {
      kind: plan.kind,
      state: 'done',
      warnings: ['the portal accepted the vote but returned no usable id'],
    };
  }

  return verify(
    plan,
    id,
    [],
    () => c.client.conferences.getVote(id),
    (r) => [
      ['decision', r.decision, body.decision],
      // A field the portal does not send back, or sends as null, is no evidence either way: only the decision is always compared.
      [
        'resolutionOptionId',
        r.resolutionOptionId ?? body.resolutionOptionId,
        body.resolutionOptionId,
      ],
      // Who voted, and where.
      ['votingSessionId', r.votingSessionId ?? body.votingSessionId, body.votingSessionId],
      ['ownerId', r.ownerId ?? body.ownerId, body.ownerId],
      ['votedById', r.votedById ?? body.votedById, body.votedById],
    ],
    `vote ${id} (GET /api/conference-votes/${id}): it was recorded, but what it holds differs from what was sent; look at it before voting again`,
  );
}
