import type { Ctx } from '../context.js';
import { invalid } from '../validate.js';
import {
  changedAttachment,
  unattachedRecords,
  uploadAttachments,
  type UploadProgress,
} from './files.js';
import {
  errorInfo,
  failedSend,
  idOf,
  notSent,
  summaryText,
  verify,
  type WritePlan,
  type WriteResult,
} from './plan.js';

/** What a write that can carry attachments needs besides its plan: its requests, as typed calls through the transport. */
export interface AttachedWrite<T> {
  /** What the written object is called in a message about a missing id: "inquiry", "reply". */
  noun: string;
  /** The request that creates the object. Its answer carries the new id. */
  send(): Promise<unknown>;
  /** What to look at when `send` may or may not have gone through. */
  sendCheck: string;
  /** Links an uploaded file to the created object. */
  link(id: number, fileId: number): Promise<unknown>;
  /** Reads the created object back. */
  read(id: number): Promise<T>;
  /** The fields to compare in the read-back: name, what the portal holds, what was sent. */
  fields(readBack: T): [name: string, got: unknown, want: unknown][];
  /** What to look at when the read-back differs. */
  readCheck(id: number): string;
}

/**
 * The sequence that opens an inquiry or posts a process reply: check that the attachments are still what was
 * shown, upload them, create the object, link the files to it, read it back. A failure before the create
 * request is `not-sent`; the create request is classified by {@link failedSend}; file records that were
 * created without being attached are listed in the warnings.
 */
export async function executeWithAttachments<T>(
  c: Ctx,
  plan: WritePlan,
  write: AttachedWrite<T>,
): Promise<WriteResult> {
  // What is sent must be what was shown: the bytes were measured and hashed when the plan was prepared.
  const changed = await changedAttachment(plan.attachments);
  if (changed !== undefined)
    return notSent(plan, invalid(`attachment ${changed} changed since the preview`));

  const progress: UploadProgress = { recordIds: [], possibleRecords: 0 };
  let fileIds: number[];
  try {
    fileIds = await uploadAttachments(c, plan.attachments, progress);
  } catch (e) {
    return notSent(plan, e, unattachedRecords(progress));
  }

  let created: unknown;
  try {
    created = await write.send();
  } catch (e) {
    // The files stay unattached either way: nothing is linked to an object whose id we do not have.
    return failedSend(plan, e, write.sendCheck, unattachedRecords(progress));
  }
  const id = idOf(created);
  if (id === undefined) {
    return {
      kind: plan.kind,
      state: 'done',
      warnings: [
        `the portal accepted the ${write.noun} but returned no usable id${fileIds.length > 0 ? ', so the uploaded attachments were not linked' : ''}`,
        ...unattachedRecords(progress),
      ],
    };
  }

  const warnings: string[] = [];
  for (const [i, fileId] of fileIds.entries()) {
    try {
      await write.link(id, fileId);
    } catch (e) {
      warnings.push(
        `${summaryText(plan.attachments[i]?.filename ?? 'a file')} (file ${fileId}) was uploaded but could not be linked: ${errorInfo(e).message}`,
      );
    }
  }

  return verify(plan, id, warnings, () => write.read(id), write.fields, write.readCheck(id));
}
