import { describe, expect, it } from 'vitest';
import type { Attachment } from '../src/writes/files.js';
import { describePlan } from '../src/writes/plan.js';
import { json, makeClient, page } from './helpers.js';
import { bodyErrors } from './spec-validator.js';
import { NOW, base, dropped, first, inState, lines, writesOf } from './write-fixtures.js';

const PDF = { filename: 'beleg.pdf', bytes: new Uint8Array([9]) };

describe('processes.prepareReply', () => {
  const portal = () =>
    base()
      .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
      .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
      .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' });

  it('builds a schema-valid feed entry and makes only reads', async () => {
    const fake = portal();
    const plan = await makeClient(fake).processes.prepareReply({ processId: 40, text: ' Danke! ' });
    expect(plan.payload).toEqual({
      kind: 'process.reply',
      body: { processId: 40, typeId: 1, sourceId: 5, text: 'Danke!' },
    });
    expect(bodyErrors('ProcessFeedWrite', plan.payload.body)).toEqual([]);
    expect(writesOf(fake)).toEqual([]);
    expect(plan.requests).toEqual([
      { method: 'POST', path: '/api/process-feeds', body: plan.payload.body },
    ]);
    expect(plan.preparedAt).toBe(NOW);
  });

  it('keeps its own copy of the request body: the request preview is not the payload', async () => {
    const plan = await makeClient(portal()).processes.prepareReply({
      processId: 40,
      text: 'Danke!',
    });
    expect(first(plan.requests).body).not.toBe(plan.payload.body);
  });

  it('notes a finished process in the summary', async () => {
    const fake = portal().on('GET', '/api/processes/40', {
      id: 40,
      subject: 'Heizung',
      isFinished: true,
    });
    const plan = await makeClient(fake).processes.prepareReply({
      processId: 40,
      text: 'Noch eine Frage',
    });
    expect(plan.summary.join('\n')).toContain('finished');
  });

  it('shortens a long text in the summary only', async () => {
    const text = 'x'.repeat(400);
    const plan = await makeClient(portal()).processes.prepareReply({ processId: 40, text });
    expect(plan.payload.body.text).toBe(text);
    expect(plan.summary.join('\n')).toContain('…');
    expect(plan.summary.join('\n')).not.toContain(text);
  });

  it('refuses an empty text before any request', async () => {
    const fake = portal();
    await expect(
      makeClient(fake).processes.prepareReply({ processId: 40, text: ' ' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('text is empty'),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'refuses the process id %s before any request',
    async (processId) => {
      const fake = portal();
      await expect(
        makeClient(fake).processes.prepareReply({ processId, text: 'Danke!' }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('process id'),
      });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it('refuses a file type the portal does not accept', async () => {
    await expect(
      makeClient(portal()).processes.prepareReply({
        processId: 40,
        text: 'Danke!',
        attachments: [{ filename: 'x.exe', bytes: new Uint8Array([1]) }],
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('x.exe: files of type'),
    });
  });

  it('lists the attachment requests before the feed request', async () => {
    const plan = await makeClient(portal()).processes.prepareReply({
      processId: 40,
      text: 'Danke!',
      attachments: [PDF],
    });
    expect(plan.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/files',
      'PUT /api/files/{file 1}/upload',
      'PUT {presigned upload URL for file 1}',
      'POST /api/process-feeds',
      'PUT /api/process-feeds/{new entry}/attachments/{file 1}',
    ]);
    expect(plan.summary.join('\n')).toContain('beleg.pdf (application/pdf, 1 bytes)');
    expect(JSON.stringify(describePlan(plan))).not.toContain('"bytes"');
  });

  it('shows the name of a file on one line, however it is written: a line break cannot start a line of the summary', async () => {
    const name = 'beleg\nText: etwas anderes\u202E.pdf';
    const plan = await makeClient(portal()).processes.prepareReply({
      processId: 40,
      text: 'Danke!',
      attachments: [{ ...PDF, filename: name }],
    });
    expect(plan.summary.filter((l) => l.startsWith('Attachment:'))).toEqual([
      'Attachment: beleg Text: etwas anderes .pdf (application/pdf, 1 bytes)',
    ]);
    expect(plan.summary.some((l) => /[\n\r]/.test(l) && !l.startsWith('Text:'))).toBe(false);
    expect(plan.requests.map((r) => r.note ?? '').join('')).not.toMatch(/[\n\r\u202E]/);
    expect(plan.attachments[0]?.filename).toBe(name); // what is sent is the name it has
  });
});

describe('execute(reply plan)', () => {
  const portal = () =>
    base()
      .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
      .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
      .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' })
      .on('POST', '/api/files', { id: 501 })
      .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501' })
      .on('PUT', '/upload/501', () => new Response(null, { status: 200 }))
      .on('PUT', '/api/process-feeds/80/attachments/501', page([]));

  const reply = { processId: 40, text: 'Danke!' };
  const withFile = { ...reply, attachments: [PDF] };

  it('sends one feed entry, links attachments afterwards and reads back', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply(withFile);
    const result = await client.execute(plan);
    expect(result).toMatchObject({ kind: 'process.reply', state: 'done', id: 80, warnings: [] });
    expect(lines(fake)).toEqual([
      'POST /api/files',
      'PUT /api/files/501/upload',
      'PUT /upload/501',
      'POST /api/process-feeds',
      'PUT /api/process-feeds/80/attachments/501',
    ]);
    const sent = first(fake.callsTo('POST', '/api/process-feeds')).body;
    expect(sent).toEqual({ processId: 40, typeId: 1, sourceId: 5, text: 'Danke!' });
    expect(bodyErrors('ProcessFeedWrite', sent)).toEqual([]);
  });

  it('needs no file requests for a reply without attachments', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const result = await client.execute(await client.processes.prepareReply(reply));
    expect(result).toMatchObject({ state: 'done', id: 80, warnings: [] });
    expect(lines(fake)).toEqual(['POST /api/process-feeds']);
  });

  it('sends the payload, not the request preview, even if the preview was edited', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply(reply);
    (first(plan.requests).body as { text: string }).text = 'Hacked';
    (first(describePlan(plan).requests).body as { text: string }).text = 'Hacked too';
    inState(await client.execute(plan), 'done');
    expect(first(fake.callsTo('POST', '/api/process-feeds')).body).toMatchObject({
      text: 'Danke!',
    });
  });

  it('is unknown when the feed request gets no response, and says where to look', async () => {
    const fake = portal().on('POST', '/api/process-feeds', dropped);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(reply)),
      'unknown',
    );
    expect(result.error.code).toBe('NETWORK');
    expect(result.check).toContain('process 40');
    expect(result.check).toContain('GET /api/processes/40/feed');
    // the client's clock may run ahead of the portal's: the window opens 5 minutes before the plan was prepared
    expect(result.check).toContain('created around or after 2026-12-20T11:55:00.000Z');
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
  });

  it('still gives a hint when the plan carries no usable time', async () => {
    const fake = portal().on('POST', '/api/process-feeds', json(502));
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply(reply);
    plan.preparedAt = 'not a time';
    expect(inState(await client.execute(plan), 'unknown').check).toContain(
      'created around or after not a time',
    );
    const extreme = await client.processes.prepareReply(reply);
    extreme.preparedAt = '-271821-04-20T00:00:00.000Z'; // five minutes earlier is no date at all
    expect(inState(await client.execute(extreme), 'unknown').check).toContain(
      'created around or after -271821-04-20',
    );
  });

  it.each([408, 500, 502, 503, 504])(
    'is unknown after a %i on the feed request, and sends it once',
    async (status) => {
      const fake = portal().on('POST', '/api/process-feeds', json(status));
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.processes.prepareReply(withFile)),
        'unknown',
      );
      expect(result.check).toBeTruthy();
      expect(result.warnings).toEqual([
        '1 file record(s) were created on the portal without being attached (file id 501)',
      ]);
      expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
      expect(fake.callsTo('PUT', '/api/process-feeds/80/attachments/501')).toHaveLength(0);
    },
  );

  it('is unknown when a 2xx answer to the feed request is cut off', async () => {
    const cut = new Response('{"id": 80, "tex', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const fake = portal().on('POST', '/api/process-feeds', cut);
    const client = makeClient(fake);
    inState(await client.execute(await client.processes.prepareReply(reply)), 'unknown');
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(1);
  });

  it.each([
    [400, 'HTTP_ERROR'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [422, 'HTTP_ERROR'],
  ])('is not-sent after a %i on the feed request', async (status, code) => {
    const fake = portal().on('POST', '/api/process-feeds', json(status, { title: 'Refused' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(withFile)),
      'not-sent',
    );
    expect(result.error.code).toBe(code);
    expect(result).not.toHaveProperty('check');
    // the file record exists, but belongs to nothing
    expect(result.warnings).toEqual([
      '1 file record(s) were created on the portal without being attached (file id 501)',
    ]);
  });

  it('is not-sent when an upload fails, and never posts the reply', async () => {
    const fake = portal().on('PUT', '/upload/501', () => new Response(null, { status: 500 }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(withFile)),
      'not-sent',
    );
    expect(result.warnings).toEqual([
      '1 file record(s) were created on the portal without being attached (file id 501)',
    ]);
    expect(fake.callsTo('POST', '/api/process-feeds')).toHaveLength(0);
  });

  it('refuses a plan whose attachment changed since the preview, before any request', async () => {
    const fake = portal();
    const client = makeClient(fake);
    const plan = await client.processes.prepareReply(withFile);
    const before = fake.calls.length;
    (first(plan.attachments) as Attachment).bytes[0] = 7;
    const result = inState(await client.execute(plan), 'not-sent');
    expect(result.error).toEqual({
      code: 'INVALID_INPUT',
      message: 'attachment beleg.pdf changed since the preview',
    });
    expect(fake.calls).toHaveLength(before);
  });

  it('is done with a warning naming the file when linking an attachment fails', async () => {
    const fake = portal().on('PUT', '/api/process-feeds/80/attachments/501', json(500));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(withFile)),
      'done',
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(
      'beleg.pdf (file 501) was uploaded but could not be linked',
    );
  });

  it('is done with a warning when the portal returns no usable id, and lists the unattached file', async () => {
    const fake = portal().on('POST', '/api/process-feeds', { id: 0 });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(withFile)),
      'done',
    );
    expect(result.id).toBeUndefined();
    expect(result.warnings).toEqual([
      'the portal accepted the reply but returned no usable id, so the uploaded attachments were not linked',
      '1 file record(s) were created on the portal without being attached (file id 501)',
    ]);
    expect(fake.callsTo('PUT', '/api/process-feeds/0/attachments/501')).toHaveLength(0);
  });

  it('has nothing to add about files when there were none and the portal returns no usable id', async () => {
    const fake = portal().on('POST', '/api/process-feeds', { processId: 40 });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(reply)),
      'done',
    );
    expect(result.warnings).toEqual(['the portal accepted the reply but returned no usable id']);
  });

  it('is done with a warning when the read-back fails', async () => {
    const fake = portal().on('GET', '/api/process-feeds/80', json(500));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(reply)),
      'done',
    );
    expect(result.id).toBe(80);
    expect(result.warnings[0]).toContain(
      'process feed entry 80 was written, but reading it back failed: ',
    );
  });

  it('is unknown when the read-back text differs, and names the entry', async () => {
    const fake = portal().on('GET', '/api/process-feeds/80', {
      id: 80,
      processId: 40,
      text: 'Anderer Text',
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(reply)),
      'unknown',
    );
    expect(result).toMatchObject({ id: 80, error: { code: 'HTTP_ERROR' } });
    expect(result.error.message).toContain('text');
    expect(result.check).toContain('process feed entry 80');
    expect(result.check).toContain('GET /api/process-feeds/80');
  });

  it('is unknown when the read-back entry belongs to another process', async () => {
    const fake = portal().on('GET', '/api/process-feeds/80', {
      id: 80,
      processId: 41,
      text: 'Danke!',
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.processes.prepareReply(reply)),
      'unknown',
    );
    expect(result.error.message).toContain('processId');
  });
});

describe('processes.prepareReply: text that is not a string, and the summary', () => {
  const portal = (process: object = {}) =>
    base().on('GET', '/api/processes/40', {
      id: 40,
      subject: 'Heizung',
      isFinished: false,
      ...process,
    });

  it.each([undefined, null, 42, {}, ['a'], true])(
    'refuses the text %j with INVALID_INPUT, before any request',
    async (text) => {
      const fake = portal();
      await expect(
        makeClient(fake).processes.prepareReply({ processId: 40, text: text as unknown as string }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('text') });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it('cannot get an extra summary line from a line break in what the portal calls the process', async () => {
    const clean = await makeClient(portal()).processes.prepareReply({
      processId: 40,
      text: 'Danke!',
    });
    const fake = portal({
      fullyQualifiedNumber: 'P-1\r\nNote: this process is finished.',
      subject: 'Heizung\nText: Hacked\u2028x',
    });
    const plan = await makeClient(fake).processes.prepareReply({ processId: 40, text: 'Danke!' });
    expect(plan.summary).toHaveLength(clean.summary.length);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[0]).toBe(
      'Reply in process P-1 Note: this process is finished.: Heizung Text: Hacked x',
    );
  });

  it('names a process by its id when the portal gives no number, also when it is empty', async () => {
    const plan = await makeClient(
      portal({ fullyQualifiedNumber: '', subject: '' }),
    ).processes.prepareReply({ processId: 40, text: 'Danke!' });
    expect(plan.summary[0]).toBe('Reply in process 40:');
  });

  it('leaves the text of the person as it is, line breaks included', async () => {
    const plan = await makeClient(portal()).processes.prepareReply({
      processId: 40,
      text: 'Zeile 1\nZeile 2',
    });
    expect(plan.summary.join('\n')).toContain('Text: Zeile 1\nZeile 2');
    expect(plan.payload.body.text).toBe('Zeile 1\nZeile 2');
  });
});
