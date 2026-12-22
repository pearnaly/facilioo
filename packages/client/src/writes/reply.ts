import type { Ctx } from '../context.js';
import type { ProcessFeedWrite } from '../types.js';
import { checkId, invalid } from '../validate.js';
import { executeWithAttachments } from './attached.js';
import { attachmentRequests, prepareAttachments, type FileInput } from './files.js';
import { CONTACT_TYPE_WEB, FEED_TYPE_NOTE } from './lookups.js';
import { lookFrom, summaryText, stampPlan, type PlanOf, type WriteResult } from './plan.js';

export interface ProcessReplyInput {
  processId: number;
  text: string;
  attachments?: FileInput[];
}

/** What to look at when the request that posts the reply may or may not have gone through. */
function postCheck(body: ProcessFeedWrite, preparedAt: string): string {
  return (
    `the feed of process ${body.processId} (GET /api/processes/${body.processId}/feed) for an entry with this text, ` +
    `created around or after ${lookFrom(preparedAt)}`
  );
}

export async function prepareProcessReply(
  c: Ctx,
  input: ProcessReplyInput,
): Promise<PlanOf<'process.reply'>> {
  // The input can come from outside the type system (a command line, a tool call).
  if (typeof input.text !== 'string') throw invalid('the text must be a string');
  const text = input.text.trim();
  if (!text) throw invalid('text is empty');
  checkId(input.processId, 'process id');

  const proc = await c.client.processes.get(input.processId);
  const attachments = await prepareAttachments(c, input.attachments ?? []);
  const body: ProcessFeedWrite = {
    processId: input.processId,
    typeId: FEED_TYPE_NOTE,
    sourceId: CONTACT_TYPE_WEB,
    text,
  };

  return {
    kind: 'process.reply',
    summary: [
      `Reply in process ${summaryText(proc.fullyQualifiedNumber) || proc.id}: ${summaryText(proc.subject)}`.trimEnd(),
      ...(proc.isFinished
        ? [
            'Note: this process is finished. The web app asks before writing into a finished process.',
          ]
        : []),
      `Text: ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`,
      ...attachments.map(
        (a) =>
          `Attachment: ${summaryText(a.filename)} (${summaryText(a.contentType)}, ${a.size} bytes)`,
      ),
    ],
    requests: [
      ...attachmentRequests(attachments),
      // A copy: editing what is shown must not change what is sent.
      { method: 'POST', path: '/api/process-feeds', body: structuredClone(body) },
      ...attachments.map((a, i) => ({
        method: 'PUT' as const,
        path: `/api/process-feeds/{new entry}/attachments/{file ${i + 1}}`,
        note: `link ${summaryText(a.filename)}`,
      })),
    ],
    attachments,
    payload: { kind: 'process.reply', body },
    ...(await stampPlan(c)),
  };
}

export function executeProcessReply(c: Ctx, plan: PlanOf<'process.reply'>): Promise<WriteResult> {
  const { body } = plan.payload;
  return executeWithAttachments(c, plan, {
    noun: 'reply',
    send: () =>
      c.t.call('POST', '/api/process-feeds', () => c.api.POST('/api/process-feeds', { body })),
    sendCheck: postCheck(body, plan.preparedAt),
    link: (id, fileId) =>
      c.t.call('PUT', '/api/process-feeds/{id}/attachments/{fileId}', () =>
        c.api.PUT('/api/process-feeds/{id}/attachments/{fileId}', {
          params: { path: { id, fileId } },
        }),
      ),
    read: (id) => c.client.processes.feedEntry(id),
    fields: (r) => [
      ['processId', r.processId, body.processId],
      ['text', r.text, body.text],
    ],
    readCheck: (id) =>
      `process feed entry ${id} (GET /api/process-feeds/${id}): it was created, but what it holds differs from what was sent; look at it before sending again`,
  });
}
