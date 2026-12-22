import type { Ctx } from '../context.js';
import { isFaciliooError } from '../errors.js';
import type { AttendanceRead, SetAttendanceRequest } from '../types.js';
import { checkId, invalid } from '../validate.js';
import { ATTENDANCE } from './lookups.js';
import {
  failedSend,
  idOf,
  notSent,
  summaryText,
  stampPlan,
  verify,
  type PlanOf,
  type WriteResult,
} from './plan.js';

/** How the owner takes part. Written out, so the declarations need no other file; a test checks it against the keys of `ATTENDANCE`. */
export type AttendanceChoice = 'online' | 'onsite' | 'represented' | 'none';

export interface AttendanceInput {
  conferenceId: number;
  attendance: AttendanceChoice;
}

/** How each AttendanceType is called in the summary. */
const LABEL: Record<number, string> = {
  1: 'online',
  2: 'on site',
  3: 'represented',
  4: 'not taking part',
};

export async function prepareAttendance(
  c: Ctx,
  input: AttendanceInput,
): Promise<PlanOf<'conference.attendance'>> {
  checkId(input.conferenceId, 'conference id');
  // Own properties only: a name such as "constructor" must not find something on Object.prototype.
  if (typeof input.attendance !== 'string' || !Object.hasOwn(ATTENDANCE, input.attendance)) {
    throw invalid(`the attendance must be one of ${Object.keys(ATTENDANCE).join(', ')}`);
  }

  const [conference, { party }] = await Promise.all([
    c.client.conferences.get(input.conferenceId),
    c.client.me(),
  ]);
  checkId(party.id, 'own party id');
  let current: AttendanceRead | null = null;
  try {
    current = await c.client.conferences.attendance(input.conferenceId, party.id);
  } catch (e) {
    // No attendance set yet is the normal case; anything else is not for us to hide.
    if (!isFaciliooError(e, 'NOT_FOUND')) throw e;
  }

  const body: SetAttendanceRequest = { type: ATTENDANCE[input.attendance] };
  const title = summaryText(conference.title);
  const date = summaryText(conference.date).slice(0, 10);
  return {
    kind: 'conference.attendance',
    summary: [
      `Set attendance for ${title ? `"${title}"` : `conference ${conference.id}`}${date ? ` on ${date}` : ''} to: ${LABEL[body.type]}`,
      `Currently: ${current ? (Object.hasOwn(LABEL, current.type) ? LABEL[current.type] : `type ${summaryText(String(current.type))}`) : 'not set'}`,
      ...(conference.completed ? ['Note: this meeting is marked as completed.'] : []),
      ...(input.attendance === 'represented'
        ? [
            'Note: this API records no representative; the representative is set in the portal or by the management.',
          ]
        : []),
    ],
    // A copy: editing what is shown must not change what is sent.
    requests: [
      {
        method: 'PUT',
        path: `/api/conferences/${input.conferenceId}/attendances/${party.id}`,
        body: structuredClone(body),
      },
    ],
    attachments: [],
    payload: {
      kind: 'conference.attendance',
      conferenceId: input.conferenceId,
      ownerId: party.id,
      body,
    },
    ...(await stampPlan(c)),
  };
}

export async function executeAttendance(
  c: Ctx,
  plan: PlanOf<'conference.attendance'>,
): Promise<WriteResult> {
  const { conferenceId, ownerId, body } = plan.payload;
  // The ids go into the request path.
  try {
    checkId(conferenceId, 'conference id');
    checkId(ownerId, 'owner id');
  } catch (e) {
    return notSent(plan, e);
  }

  const look = `the attendance (GET /api/conferences/${conferenceId}/attendances/${ownerId})`;
  // The request sets a value, so sending it again does the same again.
  const again =
    'setting the same attendance again is harmless, because the request only sets the value';
  let written: unknown;
  try {
    written = await c.t.call('PUT', '/api/conferences/{id}/attendances/{ownerId}', () =>
      c.api.PUT('/api/conferences/{id}/attendances/{ownerId}', {
        params: { path: { id: conferenceId, ownerId } },
        body,
      }),
    );
  } catch (e) {
    return failedSend(plan, e, `${look}; ${again}`);
  }

  return verify(
    plan,
    idOf(written),
    [],
    () => c.client.conferences.attendance(conferenceId, ownerId),
    (r) => [['type', r.type, body.type]],
    `${look}: it was written, but what it holds differs from what was sent; ${again}`,
  );
}
