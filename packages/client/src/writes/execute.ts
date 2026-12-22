import type { Ctx } from '../context.js';
import { FaciliooError } from '../errors.js';
import { executeAttendance } from './attendance.js';
import { executeCreateInquiry } from './inquiry.js';
import { notSent, type WritePlan, type WriteResult } from './plan.js';
import { executeProcessReply } from './reply.js';
import { executeVote } from './vote.js';

/** The plans that were handed to executeWrite, with what came of each. A plan object runs at most once. */
const started = new WeakMap<WritePlan, Promise<WriteResult>>();

/**
 * Sends the plan exactly as given. Keep the plan object you showed the person who confirms it (hold on to it
 * between the preview and the confirmation), and don't build or edit plans by hand. A failed write is not
 * retried. The only repeat is the single one after a 401 that the session could recover from (the request is
 * sent again with the renewed token; a 401 means the server did nothing).
 *
 * Each plan object runs at most once: executing it again, at the same time or later, sends nothing and gives
 * back the first call's promise, so the same result (a repeat must never look like a fresh "not sent", which
 * would read as safe to retry). A `structuredClone` or a hand-built copy of a plan is another plan and would
 * send again: prepare again instead.
 */
export function executeWrite(c: Ctx, plan: WritePlan): Promise<WriteResult> {
  if (typeof plan !== 'object' || plan === null) {
    return Promise.reject(new FaciliooError('INVALID_INPUT', 'not a write plan'));
  }
  const earlier = started.get(plan);
  if (earlier !== undefined) return earlier;
  // Recorded before anything is awaited: a second call in the same tick finds it.
  const running = run(c, plan);
  started.set(plan, running);
  return running;
}

async function run(c: Ctx, plan: WritePlan): Promise<WriteResult> {
  // What is sent is the payload: it must be the payload of the kind the plan says it is.
  if (plan.kind !== (plan.payload as { kind?: unknown } | null | undefined)?.kind) {
    throw new FaciliooError(
      'INVALID_INPUT',
      'the plan is inconsistent: its kind does not match the kind of its payload',
    );
  }

  // A plan is made in one account's session, and what it shows (the voter, the owner) is that account's.
  let current: number | null;
  try {
    current = await c.client.auth.accountId();
  } catch (e) {
    return notSent(plan, e);
  }
  if (typeof plan.accountId === 'number' && current !== plan.accountId) {
    return notSent(
      plan,
      new FaciliooError(
        'INVALID_INPUT',
        current === null
          ? 'this plan was prepared for an account, but no account is logged in now; log in and prepare it again'
          : 'this plan was prepared for another account than the one that is logged in now; prepare it again',
      ),
    );
  }

  // Switching on `plan.kind` narrows the plan and its payload together.
  switch (plan.kind) {
    case 'inquiry.create':
      return executeCreateInquiry(c, plan);
    case 'process.reply':
      return executeProcessReply(c, plan);
    case 'conference.attendance':
      return executeAttendance(c, plan);
    case 'conference.vote':
      return executeVote(c, plan);
    default: {
      // A kind added to WritePayload without a case above fails to compile here. At run time this is a plan
      // of a kind this version does not know (from a newer version, or not made by prepare*).
      const _exhaustive: never = plan;
      throw new FaciliooError('INVALID_INPUT', 'unknown write kind');
    }
  }
}
