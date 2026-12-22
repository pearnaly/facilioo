// Every value the writes look up or assume, in one place, so the first real use can correct it here.
// Source: the white-label web app's JavaScript (design section 2.5).
import type { Ctx } from '../context.js';
import { FaciliooError } from '../errors.js';
import type { PartyRead, PropertyRead, VotingSessionRead } from '../types.js';

/** InquirySource CustomerApp (others: Email 2, FaciliooApp 3, Telephone 4, Website 5, WhatsApp 6). */
export const INQUIRY_SOURCE_CUSTOMER_APP = 1;
/** ProcessFeedType Note. */
export const FEED_TYPE_NOTE = 1;
/** ContactType Web (Phone 1, Fax 2, Email 3, iPhone 4, Web 5, Sms 6, Android 7, Epost 8). */
export const CONTACT_TYPE_WEB = 5;
/** Party type (AccountRole) of a property management company. */
export const PARTY_TYPE_PROPERTY_MANAGEMENT_COMPANY = 2;
/** The web app caps inquiry subjects at 255 characters. */
export const SUBJECT_MAX = 255;
/** VoteType ConferenceVote (MandateVote is 1). */
export const VOTE_TYPE_CONFERENCE = 2;
/** DecisionTypeOfVote. */
export const DECISION = { abstain: 0, yes: 1, no: 2, option: 3 } as const;
/** AttendanceType. */
export const ATTENDANCE = { online: 1, onsite: 2, represented: 3, none: 4 } as const;

/**
 * The receiver of an inquiry: the property management company of the property's tenant. The search is asked
 * for that party type, and the answer is filtered for it again; if there are several, the first is taken.
 */
export async function findInquiryReceiver(c: Ctx, property: PropertyRead): Promise<PartyRead> {
  const parties = await c.client.parties.search({
    ownerOfTenantId: property.tenantId,
    type: PARTY_TYPE_PROPERTY_MANAGEMENT_COMPANY,
  });
  const receiver = parties.find((p) => p.type === PARTY_TYPE_PROPERTY_MANAGEMENT_COMPANY);
  if (!receiver) {
    throw new FaciliooError(
      'INVALID_INPUT',
      `no property management company found for property ${property.id}`,
    );
  }
  return receiver;
}

/** The decisions a vote can carry. */
export type DecisionName = keyof typeof DECISION;

/**
 * Whether a session is open for votes: it has started, neither its voting nor the session has ended, and it
 * has not been deleted.
 */
export function isOpenVotingSession(session: VotingSessionRead): boolean {
  return (
    Boolean(session.startedAt) && !session.votingEndedAt && !session.endedAt && !session.deleted
  );
}

/** Whether a session belongs to this resolution. A session that does not say which one it belongs to is not ruled out. */
export function isSessionOfResolution(session: VotingSessionRead, resolutionId: number): boolean {
  return session.resolutionId == null || session.resolutionId === resolutionId;
}

/**
 * Whether a session may take this decision: an option vote needs an option voting session, yes, no and abstain
 * a regular one. Only a flag that says `false` rules a session out; a flag the portal does not give is no
 * evidence either way (see {@link kindConfirmed}).
 */
export function sessionTakes(session: VotingSessionRead, decision: DecisionName): boolean {
  return decision === 'option'
    ? session.isOptionVotingSession !== false
    : session.isRegularVotingSession !== false;
}

/** Whether the session's own flags say that it takes this decision. Without that, its kind could not be checked. */
export function kindConfirmed(session: VotingSessionRead, decision: DecisionName): boolean {
  return decision === 'option'
    ? session.isOptionVotingSession === true
    : session.isRegularVotingSession === true;
}
