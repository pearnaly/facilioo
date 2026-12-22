import type { Ctx } from '../context.js';
import type { InquiryWrite } from '../types.js';
import { checkId, invalid } from '../validate.js';
import { executeWithAttachments } from './attached.js';
import { attachmentRequests, prepareAttachments, type FileInput } from './files.js';
import { findInquiryReceiver, INQUIRY_SOURCE_CUSTOMER_APP, SUBJECT_MAX } from './lookups.js';
import { lookFrom, summaryText, stampPlan, type PlanOf, type WriteResult } from './plan.js';

export interface CreateInquiryInput {
  propertyId: number;
  unitId?: number;
  subject: string;
  text: string;
  /** Omitted: the portal's default category. */
  categoryId?: number;
  attachments?: FileInput[];
}

/** What to look at when the create request may or may not have gone through. */
function createCheck(body: InquiryWrite, preparedAt: string): string {
  return (
    `the newest inquiries (GET /api/inquiries) for one with the subject ${JSON.stringify(body.subject)} ` +
    `on property ${body.connectedPropertyId}, created around or after ${lookFrom(preparedAt)}`
  );
}

/**
 * Whether the unit is one of the account's own units and lies in the property: its `entranceId` is the property's id, or
 * the entrance it names belongs to the property. (`GET /api/properties/{id}/units` is not used: the portal answers 500 to
 * it for an owner account.)
 */
async function isUnitOfProperty(c: Ctx, unitId: number, propertyId: number): Promise<boolean> {
  const unit = (await c.client.units.list()).find((u) => u.id === unitId);
  if (!unit) return false;
  if (unit.entranceId === propertyId) return true;
  return (await c.client.units.entrance(unitId)).propertyId === propertyId;
}

export async function prepareCreateInquiry(
  c: Ctx,
  input: CreateInquiryInput,
): Promise<PlanOf<'inquiry.create'>> {
  // The input can come from outside the type system (a command line, a tool call).
  if (typeof input.subject !== 'string') throw invalid('the subject must be a string');
  if (typeof input.text !== 'string') throw invalid('the text must be a string');
  const subject = input.subject.trim();
  const text = input.text.trim();
  if (!subject) throw invalid('subject is empty');
  if (subject.length > SUBJECT_MAX)
    throw invalid(`subject is longer than ${SUBJECT_MAX} characters`);
  if (!text) throw invalid('text is empty');
  checkId(input.propertyId, 'property id');
  if (input.unitId !== undefined) checkId(input.unitId, 'unit id');
  if (input.categoryId !== undefined) checkId(input.categoryId, 'category id');

  const [{ party }, { property, receiver }] = await Promise.all([
    c.client.me(),
    (async () => {
      const property = await c.client.properties.get(input.propertyId);
      return { property, receiver: await findInquiryReceiver(c, property) };
    })(),
  ]);
  if (input.unitId !== undefined && !(await isUnitOfProperty(c, input.unitId, input.propertyId))) {
    throw invalid(`unit ${input.unitId} is not one of your units in property ${input.propertyId}`);
  }
  let categoryName: string | undefined;
  if (input.categoryId !== undefined) {
    const category = (await c.client.inquiries.categories()).find((x) => x.id === input.categoryId);
    if (!category) throw invalid(`inquiry category ${input.categoryId} does not exist`);
    categoryName = summaryText(category.name) || `category ${category.id}`;
  }
  const attachments = await prepareAttachments(c, input.attachments ?? []);

  const body: InquiryWrite = {
    sourceId: INQUIRY_SOURCE_CUSTOMER_APP,
    ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
    subject,
    report: text,
    connectedPartyId: party.id,
    receiverPartyId: receiver.id,
    connectedPropertyId: input.propertyId,
    ...(input.unitId !== undefined ? { connectedUnitId: input.unitId } : {}),
  };

  return {
    kind: 'inquiry.create',
    summary: [
      `Open an inquiry with ${summaryText(receiver.fullName) || `party ${receiver.id}`}`,
      `Property: ${summaryText(property.name) || property.id}${input.unitId !== undefined ? `, unit ${input.unitId}` : ''}`,
      `Category: ${categoryName ?? 'the portal default'}`,
      `Subject: ${subject}`,
      `Text: ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`,
      ...attachments.map(
        (a) =>
          `Attachment: ${summaryText(a.filename)} (${summaryText(a.contentType)}, ${a.size} bytes)`,
      ),
    ],
    requests: [
      ...attachmentRequests(attachments),
      // A copy: editing what is shown must not change what is sent.
      { method: 'POST', path: '/api/inquiries', body: structuredClone(body) },
      ...attachments.map((a, i) => ({
        method: 'PUT' as const,
        path: `/api/inquiries/{new inquiry}/attachments/{file ${i + 1}}`,
        note: `link ${summaryText(a.filename)}`,
      })),
    ],
    attachments,
    payload: { kind: 'inquiry.create', body },
    ...(await stampPlan(c)),
  };
}

export function executeCreateInquiry(c: Ctx, plan: PlanOf<'inquiry.create'>): Promise<WriteResult> {
  const { body } = plan.payload;
  return executeWithAttachments(c, plan, {
    noun: 'inquiry',
    send: () => c.t.call('POST', '/api/inquiries', () => c.api.POST('/api/inquiries', { body })),
    sendCheck: createCheck(body, plan.preparedAt),
    link: (id, fileId) =>
      c.t.call('PUT', '/api/inquiries/{id}/attachments/{fileId}', () =>
        c.api.PUT('/api/inquiries/{id}/attachments/{fileId}', { params: { path: { id, fileId } } }),
      ),
    read: (id) => c.client.inquiries.get(id),
    fields: (r) => [
      ['subject', r.subject, body.subject],
      ['report', r.report, body.report],
    ],
    readCheck: (id) =>
      `inquiry ${id} (GET /api/inquiries/${id}): it was created, but what it holds differs from what was sent; look at it before sending again`,
  });
}
