import { describe, expect, it } from 'vitest';
import type { FileInput } from '../src/writes/files.js';
import { describePlan } from '../src/writes/plan.js';
import { FakeApi, json, makeClient, page } from './helpers.js';
import { base, first, inState } from './write-fixtures.js';

// Text that the portal or the disk supplies, and that a preview shows to a person: none of it may start a line of its own.

const PDF: FileInput = { filename: 'beleg.pdf', bytes: new Uint8Array([9]) };
const FORGED = 'application/x-pdf\nSubject: Kündigung aller Verträge\u202e';

/** A portal that takes a reply with attachments, whose file type for pdf has the given MIME type. */
function portal(mimeType: string | null = 'application/pdf'): FakeApi {
  return base()
    .on('GET', '/api/file-types', page([{ id: 11, mimeType, fileExtension: 'pdf' }]))
    .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
    .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
    .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' })
    .on('POST', '/api/files', { id: 501 })
    .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501' })
    .on('PUT', '/upload/501', () => new Response(null, { status: 200 }))
    .on('PUT', '/api/process-feeds/80/attachments/501', page([]));
}

const reply = (attachments = [PDF]) => ({ processId: 40, text: 'Danke!', attachments });

describe('the MIME type that the portal gives a file type', () => {
  it('is ignored when it does not have the shape of a MIME type: the guessed type is used, in the summary and in the upload header', async () => {
    const fake = portal(FORGED);
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply(reply());
    expect(first(plan.attachments).contentType).toBe('application/pdf');
    expect(plan.summary).toContain('Attachment: beleg.pdf (application/pdf, 1 bytes)');
    expect(plan.summary.join('\n')).not.toContain('Kündigung');
    expect(JSON.stringify(describePlan(plan))).not.toContain('Kündigung');
    inState(await client.execute(plan), 'done');
    expect(first(fake.callsTo('PUT', '/upload/501')).headers.get('content-type')).toBe(
      'application/pdf',
    );
  });

  it.each([
    ['a line feed', 'application/pdf\nSubject: x'],
    ['a space', 'application /pdf'],
    ['no slash', 'pdf'],
    ['two slashes', 'application/x/pdf'],
    ['a parameter', 'application/pdf; charset=x'],
    ['a bidi control', 'application/pdf\u202e'],
    ['only a slash', '/'],
    ['nothing', ''],
    ['white space only', '  '],
  ])('is ignored with %s in it', async (_label, mimeType) => {
    const plan = await makeClient(portal(mimeType)).processes.prepareReply(reply());
    expect(first(plan.attachments).contentType).toBe('application/pdf');
  });

  it('is ignored when there is none', async () => {
    const plan = await makeClient(portal(null)).processes.prepareReply(reply());
    expect(first(plan.attachments).contentType).toBe('application/pdf');
  });

  it.each([
    'application/x-pdf',
    'application/vnd.oasis.opendocument.text',
    'image/svg+xml',
    ' application/x-pdf ',
  ])('is used when it has the shape of one (%j), and is trimmed', async (mimeType) => {
    const plan = await makeClient(portal(mimeType)).processes.prepareReply(reply());
    expect(first(plan.attachments).contentType).toBe(mimeType.trim());
  });
});

describe('what the caller gives as a content type', () => {
  it('is shown on one line in the summary of a reply, whatever the portal says about the type', async () => {
    const odd = 'application/pdf\nSubject: x';
    // the portal gives no usable type, so the one the caller gave stays
    const plan = await makeClient(portal(null)).processes.prepareReply(
      reply([{ ...PDF, contentType: odd }]),
    );
    const line = plan.summary.find((l) => l.startsWith('Attachment:'));
    expect(line).toBe('Attachment: beleg.pdf (application/pdf Subject: x, 1 bytes)');
    expect(plan.summary.filter((l) => l.startsWith('Subject:'))).toEqual([]);
  });
});

describe('the name of a file in the messages of a write', () => {
  const NAME = 'beleg\nError: forged\u202e.pdf';
  const FLAT = 'beleg Error: forged .pdf';
  const file: FileInput = { filename: NAME, bytes: new Uint8Array([9]) };

  it('is on one line in the refusals of prepare: an empty file, and a type the portal does not take', async () => {
    const client = makeClient(portal());
    await expect(
      client.processes.prepareReply(reply([{ ...file, bytes: new Uint8Array(0) }])),
    ).rejects.toThrow(`${FLAT}: the file is empty`);
    await expect(
      client.processes.prepareReply(reply([{ filename: 'x\ny.exe', bytes: new Uint8Array([1]) }])),
    ).rejects.toThrow(
      'x y.exe: files of type application/octet-stream cannot be uploaded to this portal',
    );
    await expect(
      client.processes.prepareReply(
        reply([{ filename: `${'a'.repeat(300)}\n.pdf`, bytes: new Uint8Array([1]) }]),
      ),
    ).rejects.toThrow(/^aaaaaaaa.*: the file name is longer than 255 characters$/s);
    const messages: string[] = [];
    for (const attachments of [
      [{ ...file, bytes: new Uint8Array(0) }],
      [{ filename: 'x\ny.exe', bytes: new Uint8Array([1]) }],
    ]) {
      await client.processes
        .prepareReply(reply(attachments))
        .catch((e: Error) => messages.push(e.message));
    }
    expect(messages.join('')).not.toMatch(/[\n\r\u202e]/);
  });

  it('is on one line in what a failed upload says', async () => {
    const dropped = () => {
      throw new TypeError('socket hang up');
    };
    const client = makeClient(portal().on('PUT', '/upload/501', dropped));
    const lost = inState(
      await client.execute(await client.processes.prepareReply(reply([file]))),
      'not-sent',
    );
    expect(lost.error.message).toBe(`no response from file storage while uploading ${FLAT}`);
    const refused = inState(
      await makeClient(portal().on('PUT', '/upload/501', json(403))).execute(
        await client.processes.prepareReply(reply([file])),
      ),
      'not-sent',
    );
    expect(refused.error.message).toBe(`file storage answered HTTP 403 while uploading ${FLAT}`);
  });

  it('is on one line in the warning for a file that could not be linked', async () => {
    const fake = portal().on('PUT', '/api/process-feeds/80/attachments/501', json(500));
    const client = makeClient(fake);
    const done = inState(
      await client.execute(await client.processes.prepareReply(reply([file]))),
      'done',
    );
    expect(done.warnings[0]).toMatch(
      new RegExp(
        `^${FLAT.replace('.', '\\.')} \\(file 501\\) was uploaded but could not be linked`,
      ),
    );
    expect(done.warnings.join('')).not.toMatch(/[\n\r\u202e]/);
  });

  it('is on one line in the refusal of a plan whose attachment changed, while the plan keeps the name it has', async () => {
    const client = makeClient(portal());
    const plan = await client.processes.prepareReply(reply([file]));
    first(plan.attachments).bytes[0] = 1;
    const result = inState(await client.execute(plan), 'not-sent');
    expect(result.error.message).toBe(`attachment ${FLAT} changed since the preview`);
    expect(first(plan.attachments).filename).toBe(NAME);
  });
});
