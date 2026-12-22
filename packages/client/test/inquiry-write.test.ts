import { describe, expect, it } from 'vitest';
import { FaciliooError } from '../src/errors.js';
import type { Attachment } from '../src/writes/files.js';
import {
  describePlan,
  mayHaveApplied,
  type PlanFor,
  type WritePlan,
  type WriteResult,
  type WriteState,
} from '../src/writes/plan.js';
import { PAIR } from './auth-harness.js';
import { FakeApi, json, makeClient, page } from './helpers.js';
import { bodyErrors } from './spec-validator.js';

const PDF = { filename: 'foto.pdf', bytes: new Uint8Array([1, 2, 3]) };
const SHA_123 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
const NOW = '2026-12-20T12:00:00.000Z';

function portal() {
  return (
    new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
      .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
      .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: 'Musterhaus' })
      .on(
        'POST',
        '/api/parties/search',
        page([{ id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 }]),
      )
      // The live portal answers 500 here for an owner account; the unit comes from the account's own units.
      .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
      .on(
        'GET',
        '/api/units',
        page([
          { id: 201, number: '12', entranceId: 101 }, // in the property's own entrance
          { id: 202, number: '13', entranceId: 150 }, // in an entrance of the property
          { id: 203, number: '14', entranceId: 160 }, // in an entrance of another property
        ]),
      )
      .on('GET', '/api/units/202/entrance', { id: 150, propertyId: 101, isProperty: false })
      .on('GET', '/api/units/203/entrance', { id: 160, propertyId: 102, isProperty: false })
      .on(
        'GET',
        '/api/inquiry-categories',
        page([{ id: 3, name: 'Schaden', isStandard: false, creatorPartyId: 900 }]),
      )
      .on(
        'GET',
        '/api/file-types',
        page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
      )
  );
}

function sendingPortal() {
  return portal()
    .on('POST', '/api/files', { id: 501, typeId: 11, uploadedByAccountId: 7, pendingUpload: true })
    .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501?sig=1' })
    .on('PUT', '/upload/501', () => new Response(null, { status: 200 }))
    .on('POST', '/api/inquiries', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' })
    .on('PUT', '/api/inquiries/700/attachments/501', page([]))
    .on('GET', '/api/inquiries/700', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' });
}

/** Two files: POST /api/files hands out 501, then 502; each has its own storage path and link. */
function twoFilePortal() {
  return sendingPortal()
    .on('POST', '/api/files', (_req, _body, call) =>
      json(200, { id: 500 + call, typeId: 11, pendingUpload: true }),
    )
    .on('PUT', '/api/files/502/upload', { uploadUrl: 'https://storage.test/upload/502?sig=2' })
    .on('PUT', '/upload/502', () => new Response(null, { status: 200 }))
    .on('PUT', '/api/inquiries/700/attachments/502', page([]));
}

const input = {
  propertyId: 101,
  unitId: 201,
  subject: 'Wasserfleck',
  text: 'Decke im Bad',
  categoryId: 3,
  attachments: [PDF],
};
const two = {
  ...input,
  attachments: [PDF, { filename: 'zweites.pdf', bytes: new Uint8Array([4, 5]) }],
};
const plain = { propertyId: 101, subject: 'Wasserfleck', text: 'Decke im Bad' };

/** Narrows a result to one state, failing the test when it is another. */
function inState<S extends WriteState>(
  result: WriteResult,
  state: S,
): Extract<WriteResult, { state: S }> {
  expect(result.state).toBe(state);
  return result as Extract<WriteResult, { state: S }>;
}

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('expected at least one item');
  return item;
}

const dropped = () => {
  throw new TypeError('socket hang up');
};

describe('the spec validator', () => {
  const minimal = { sourceId: 1, report: 'r', connectedPartyId: 1, receiverPartyId: 2 };

  it('accepts a minimal body, and null where the spec allows it (also beside allOf)', () => {
    expect(bodyErrors('InquiryWrite', minimal)).toEqual([]);
    expect(
      bodyErrors('InquiryWrite', {
        ...minimal,
        subject: null,
        categoryId: null,
        priority: null,
        readStatus: null,
      }),
    ).toEqual([]);
  });

  it('rejects what does not fit the schema', () => {
    expect(bodyErrors('InquiryWrite', { subject: 'x' })).not.toEqual([]); // required fields missing
    expect(bodyErrors('InquiryWrite', { ...minimal, extra: 1 })).not.toEqual([]); // additionalProperties: false
    expect(bodyErrors('InquiryWrite', { ...minimal, sourceId: 'one' })).not.toEqual([]); // wrong type
    expect(bodyErrors('InquiryWrite', { ...minimal, sourceId: null })).not.toEqual([]); // not nullable
    expect(bodyErrors('InquiryWrite', { ...minimal, readStatus: 'unread' })).not.toEqual([]); // not an enum value
    expect(bodyErrors('FileWrite', { originalFilename: 'a.pdf' })).not.toEqual([]); // typeId missing
  });
});

describe('inquiries.prepareCreate', () => {
  it('builds a schema-valid body from the lookups and makes only reads', async () => {
    const fake = portal();
    const plan = await makeClient(fake).inquiries.prepareCreate(input);
    expect(plan.payload).toEqual({
      kind: 'inquiry.create',
      body: {
        sourceId: 1,
        categoryId: 3,
        subject: 'Wasserfleck',
        report: 'Decke im Bad',
        connectedPartyId: 55,
        receiverPartyId: 900,
        connectedPropertyId: 101,
        connectedUnitId: 201,
      },
    });
    expect(bodyErrors('InquiryWrite', plan.payload.body)).toEqual([]);
    expect(fake.calls.every((c) => c.method === 'GET' || c.url.pathname.endsWith('/search'))).toBe(
      true,
    );
    expect(plan.attachments[0]).toMatchObject({
      filename: 'foto.pdf',
      contentType: 'application/pdf',
      size: 3,
      fileTypeId: 11,
    });
    expect(plan.attachments[0]?.sha256).toBe(SHA_123);
    expect(plan.summary.join('\n')).toContain('Wasserfleck');
    expect(plan.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/files',
      'PUT /api/files/{file 1}/upload',
      'PUT {presigned upload URL for file 1}',
      'POST /api/inquiries',
      'PUT /api/inquiries/{new inquiry}/attachments/{file 1}',
    ]);
    // the view carries no file content (the summary text may still say "3 bytes")
    const view = describePlan(plan);
    expect(view.attachments[0]).not.toHaveProperty('bytes');
    expect(view.attachments[0]).toMatchObject({ filename: 'foto.pdf', size: 3 });
    expect(JSON.stringify(view)).not.toContain('"bytes"');
  });

  it('shows the name of a file on one line, however it is written: a line break cannot start a line of the summary', async () => {
    const name = 'foto\nSubject: etwas anderes\u202E.pdf';
    const plan = await makeClient(portal()).inquiries.prepareCreate({
      ...input,
      attachments: [{ ...PDF, filename: name }],
    });
    expect(plan.summary.filter((l) => l.startsWith('Attachment:'))).toEqual([
      'Attachment: foto Subject: etwas anderes .pdf (application/pdf, 3 bytes)',
    ]);
    expect(plan.summary.filter((l) => l.startsWith('Subject:'))).toEqual(['Subject: Wasserfleck']);
    expect(plan.requests.map((r) => r.note ?? '').join('')).not.toMatch(/[\n\r\u202E]/);
    expect(plan.attachments[0]?.filename).toBe(name); // what is sent is the name it has
  });

  it('needs no file types and no category lookup for a plain inquiry', async () => {
    const fake = portal();
    const plan = await makeClient(fake).inquiries.prepareCreate({
      propertyId: 101,
      subject: ' Wasserfleck ',
      text: ' Decke im Bad ',
    });
    expect(plan.payload.body).toEqual({
      sourceId: 1,
      subject: 'Wasserfleck',
      report: 'Decke im Bad',
      connectedPartyId: 55,
      receiverPartyId: 900,
      connectedPropertyId: 101,
    });
    expect(bodyErrors('InquiryWrite', plan.payload.body)).toEqual([]);
    expect(plan.attachments).toEqual([]);
    expect(plan.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/inquiries']);
    expect(fake.callsTo('GET', '/api/file-types')).toHaveLength(0);
    expect(fake.callsTo('GET', '/api/inquiry-categories')).toHaveLength(0);
    expect(fake.callsTo('GET', '/api/properties/101/units')).toHaveLength(0);
  });

  describe('the unit of an inquiry', () => {
    const unitPlan = (fake: FakeApi, unitId: number) =>
      makeClient(fake).inquiries.prepareCreate({ ...plain, unitId });

    it("is checked against the account's own units, never against /api/properties/{id}/units", async () => {
      const fake = portal();
      const plan = await unitPlan(fake, 201);
      expect(plan.payload.body.connectedUnitId).toBe(201);
      expect(fake.callsTo('GET', '/api/properties/101/units')).toHaveLength(0);
      expect(fake.callsTo('GET', '/api/units')).toHaveLength(1);
    });

    it("needs no entrance request when the unit's entrance is the property itself", async () => {
      const fake = portal();
      await unitPlan(fake, 201);
      expect(fake.calls.filter((c) => c.url.pathname.endsWith('/entrance'))).toEqual([]);
    });

    it('asks for the entrance of a unit that is in another entrance, and accepts it when that is the property', async () => {
      const fake = portal();
      const plan = await unitPlan(fake, 202);
      expect(plan.payload.body.connectedUnitId).toBe(202);
      expect(fake.callsTo('GET', '/api/units/202/entrance')).toHaveLength(1);
    });

    it('refuses a unit whose entrance belongs to another property', async () => {
      await expect(unitPlan(portal(), 203)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('unit 203'),
      });
    });
  });

  it.each([
    [{ subject: '  ' }, 'subject is empty'],
    [{ subject: 'x'.repeat(256) }, 'longer than 255'],
    [{ text: '' }, 'text is empty'],
    [{ unitId: 999 }, 'unit 999'],
    [{ categoryId: 42 }, 'category 42'],
    [{ attachments: [{ filename: 'a.exe', bytes: new Uint8Array([1]) }] }, 'cannot be uploaded'],
  ])('refuses %o with INVALID_INPUT', async (change, message) => {
    await expect(
      makeClient(portal()).inquiries.prepareCreate({ ...input, ...change }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining(message),
    });
  });

  it.each([
    [{ propertyId: 0 }, 'property id'],
    [{ propertyId: 1.5 }, 'property id'],
    [{ unitId: -1 }, 'unit id'],
    [{ categoryId: Number.NaN }, 'category id'],
  ])('refuses %o before any request is made', async (change, what) => {
    const fake = portal();
    await expect(
      makeClient(fake).inquiries.prepareCreate({ ...input, ...change }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining(what),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses when no management company can be found', async () => {
    const fake = portal().on('POST', '/api/parties/search', page([]));
    await expect(makeClient(fake).inquiries.prepareCreate(input)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('keeps its own copy of the request body: the request preview is not the payload', async () => {
    const plan = await makeClient(portal()).inquiries.prepareCreate(input);
    const create = plan.requests.find((r) => r.path === '/api/inquiries');
    expect(create?.body).toEqual(plan.payload.body);
    expect(create?.body).not.toBe(plan.payload.body);
  });
});

describe('inquiries.prepareCreate: the receiver', () => {
  const parties = [
    { id: 901, fullName: 'Hausmeister Muster', type: 7 },
    { id: 902, fullName: 'Ohne Typ' },
    { id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 },
    { id: 903, fullName: 'Zweite Hausverwaltung', type: 2 },
  ];

  it('takes the first property management company, whatever else the search returns', async () => {
    const fake = portal().on('POST', '/api/parties/search', page(parties));
    const plan = await makeClient(fake).inquiries.prepareCreate(plain);
    expect(plan.payload.body.receiverPartyId).toBe(900);
    expect(plan.summary.join('\n')).toContain('Muster Hausverwaltung GmbH');
    expect(plan.summary.join('\n')).not.toContain('Zweite');
  });

  it.each([
    ['only other party types', [{ id: 901, fullName: 'Hausmeister Muster', type: 7 }]],
    ['parties without a type', [{ id: 902, fullName: 'Ohne Typ' }]],
  ])('refuses when the search returns %s', async (_label, found) => {
    const fake = portal().on('POST', '/api/parties/search', page(found));
    await expect(makeClient(fake).inquiries.prepareCreate(plain)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('no property management company'),
    });
  });

  it('reads the property once', async () => {
    const fake = portal();
    await makeClient(fake).inquiries.prepareCreate(plain);
    expect(fake.callsTo('GET', '/api/properties/101')).toHaveLength(1);
  });
});

describe('inquiries.prepareCreate: attachments', () => {
  it('uploads with the Content-Type of the matched file type, not the guessed one', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const file = {
      filename: 'scan.pdf',
      bytes: new Uint8Array([1]),
      contentType: 'application/x-pdf',
    };
    const plan = await client.inquiries.prepareCreate({ ...plain, attachments: [file] });
    expect(plan.attachments[0]?.contentType).toBe('application/pdf');
    expect(plan.summary.join('\n')).toContain('application/pdf');
    await client.execute(plan);
    expect(fake.callsTo('PUT', '/upload/501')[0]?.headers.get('content-type')).toBe(
      'application/pdf',
    );
  });

  it('falls back to the guessed content type when the file type names no MIME type', async () => {
    const fake = sendingPortal().on(
      'GET',
      '/api/file-types',
      page([{ id: 12, mimeType: null, fileExtension: '.txt' }]),
    );
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename: 'notiz.txt', bytes: new Uint8Array([1]) }],
    });
    expect(plan.attachments[0]).toMatchObject({ contentType: 'text/plain', fileTypeId: 12 });
    await client.execute(plan);
    expect(fake.callsTo('PUT', '/upload/501')[0]?.headers.get('content-type')).toBe('text/plain');
  });

  it.each([
    ['a Windows path', 'C:\\Users\\erika\\Dokumente\\foto.pdf'],
    ['a POSIX path', '/home/erika/foto.pdf'],
    ['mixed separators', 'dir/sub\\foto.pdf'],
  ])('sends only the base name of %s', async (_label, filename) => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename, bytes: new Uint8Array([1, 2, 3]) }],
    });
    expect(plan.attachments[0]?.filename).toBe('foto.pdf');
    expect(plan.summary.join('\n')).not.toContain('erika');
    expect(plan.summary.join('\n')).not.toContain('dir');
    await client.execute(plan);
    expect(fake.callsTo('POST', '/api/files')[0]?.body).toEqual({
      originalFilename: 'foto.pdf',
      typeId: 11,
    });
  });

  it('accepts a name of exactly 255 characters', async () => {
    const filename = `${'a'.repeat(251)}.pdf`;
    const plan = await makeClient(portal()).inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename, bytes: new Uint8Array([1]) }],
    });
    expect(plan.attachments[0]?.filename).toBe(filename);
  });

  it.each([
    [
      'a name over 255 characters',
      { filename: `${'a'.repeat(252)}.pdf`, bytes: new Uint8Array([1]) },
      'longer than 255',
      '',
    ],
    [
      'an empty file',
      { filename: '/home/erika/leer.pdf', bytes: new Uint8Array(0) },
      'leer.pdf: the file is empty',
      'erika',
    ],
    ['no file name', { filename: 'dir/', bytes: new Uint8Array([1]) }, 'no file name', ''],
    [
      'a type the portal does not accept',
      { filename: 'C:\\geheim\\x.exe', bytes: new Uint8Array([1]) },
      'x.exe: files of type',
      'geheim',
    ],
  ])('refuses %s, naming the file by its base name only', async (_label, file, message, absent) => {
    const fake = portal();
    const err = await makeClient(fake)
      .inquiries.prepareCreate({ ...plain, attachments: [file] })
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(err).toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining(message) });
    if (absent) expect(err?.message).not.toContain(absent);
    expect(err?.message.length).toBeLessThan(200);
  });
});

describe('attachment bytes', () => {
  it('uploads exactly the bytes of a pooled Node Buffer, never its memory pool', async () => {
    const buf = Buffer.from('AQID', 'base64'); // 01 02 03, in Node's shared pool
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename: 'foto.pdf', bytes: buf }],
    });
    const att = first(plan.attachments);
    expect(att).toMatchObject({ size: 3, sha256: SHA_123 });
    expect(att.bytes.buffer.byteLength).toBe(3);
    const result = inState(await client.execute(plan), 'done');
    expect(result.warnings).toEqual([]);
    const upload = first(fake.callsTo('PUT', '/upload/501'));
    expect([...upload.bytes]).toEqual([1, 2, 3]);
  });

  it('uploads exactly the view of a Buffer on a larger ArrayBuffer', async () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const view = Buffer.from(backing.buffer, 2, 3);
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename: 'foto.pdf', bytes: view }],
    });
    expect(first(plan.attachments)).toMatchObject({ size: 3, sha256: SHA_123 });
    await client.execute(plan);
    expect([...first(fake.callsTo('PUT', '/upload/501')).bytes]).toEqual([1, 2, 3]);
  });

  it('keeps a copy: the caller changing its array afterwards changes nothing', async () => {
    const mine = new Uint8Array([1, 2, 3]);
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate({
      ...plain,
      attachments: [{ filename: 'foto.pdf', bytes: mine }],
    });
    expect(first(plan.attachments).bytes).not.toBe(mine);
    mine.fill(9);
    inState(await client.execute(plan), 'done');
    expect([...first(fake.callsTo('PUT', '/upload/501')).bytes]).toEqual([1, 2, 3]);
  });

  it('sends the bytes exactly, only to the storage host, and bodies that fit the spec', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    // a view into a larger buffer: only the view's bytes may be uploaded
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const view = backing.subarray(2, 5);
    await client.execute(
      await client.inquiries.prepareCreate({
        ...input,
        attachments: [{ filename: 'foto.pdf', bytes: view }],
      }),
    );
    const upload = fake.callsTo('PUT', '/upload/501')[0];
    expect([...(upload?.bytes ?? [])]).toEqual([1, 2, 3]);
    expect(upload?.url.host).toBe('storage.test');
    // the bearer token goes to the API only
    for (const call of fake.calls) {
      const toApi = call.url.host === 'api.test';
      expect(
        call.headers.get('authorization') !== null,
        `${call.method} ${call.url.pathname}`,
      ).toBe(toApi);
    }
    expect(bodyErrors('FileWrite', fake.callsTo('POST', '/api/files')[0]?.body)).toEqual([]);
    expect(
      bodyErrors('UploadFileRequest', fake.callsTo('PUT', '/api/files/501/upload')[0]?.body),
    ).toEqual([]);
    expect(bodyErrors('InquiryWrite', fake.callsTo('POST', '/api/inquiries')[0]?.body)).toEqual([]);
  });
});

describe('execute: what is sent is what was shown', () => {
  it.each([
    ['a changed byte', (a: Attachment) => void (a.bytes[0] = 9)],
    ['another length', (a: Attachment) => void (a.bytes = new Uint8Array([1, 2, 3, 4]))],
    ['a changed size', (a: Attachment) => void (a.size = 4)],
    ['a changed hash', (a: Attachment) => void (a.sha256 = SHA_123.replace('0', '1'))],
  ])('refuses a plan with %s in an attachment, before any request', async (_label, tamper) => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate(input);
    const before = fake.calls.length;
    tamper(first(plan.attachments));
    const result = inState(await client.execute(plan), 'not-sent');
    expect(result.error).toEqual({
      code: 'INVALID_INPUT',
      message: 'attachment foto.pdf changed since the preview',
    });
    expect(fake.calls).toHaveLength(before);
  });

  it('describePlan returns a copy: editing the view changes neither the plan nor what is sent', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate(input);
    const view = describePlan(plan);
    view.summary.push('extra');
    view.requests.length = 0;
    first(view.attachments).filename = 'evil.exe';
    expect(plan.summary).not.toContain('extra');
    expect(plan.requests).toHaveLength(5);
    expect(first(plan.attachments).filename).toBe('foto.pdf');

    const view2 = describePlan(plan);
    (view2.requests.find((r) => r.path === '/api/inquiries')?.body as { subject: string }).subject =
      'Hacked';
    expect(plan.payload.body.subject).toBe('Wasserfleck');
    expect(plan.requests.find((r) => r.path === '/api/inquiries')?.body).toMatchObject({
      subject: 'Wasserfleck',
    });

    inState(await client.execute(plan), 'done');
    expect(first(fake.callsTo('POST', '/api/inquiries')).body).toMatchObject({
      subject: 'Wasserfleck',
    });
  });

  it('sends the payload, not the request preview, even if the preview was edited', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate(input);
    (plan.requests.find((r) => r.path === '/api/inquiries')?.body as { subject: string }).subject =
      'Hacked';
    inState(await client.execute(plan), 'done');
    expect(first(fake.callsTo('POST', '/api/inquiries')).body).toMatchObject({
      subject: 'Wasserfleck',
    });
  });
});

describe('execute(inquiry plan)', () => {
  it('uploads, creates, links and reads back', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ kind: 'inquiry.create', state: 'done', id: 700, warnings: [] });
    expect(fake.callsTo('POST', '/api/files')[0]?.body).toEqual({
      originalFilename: 'foto.pdf',
      typeId: 11,
    });
    expect(fake.callsTo('PUT', '/api/files/501/upload')[0]?.body).toEqual({});
    const upload = fake.callsTo('PUT', '/upload/501')[0];
    expect(upload?.headers.get('content-type')).toBe('application/pdf');
    expect(upload?.headers.get('authorization')).toBeNull();
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(1);
  });

  it('creates an inquiry without attachments with one create request and the read-back', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(plain));
    expect(result).toMatchObject({ state: 'done', id: 700, warnings: [] });
    expect(fake.callsTo('POST', '/api/files')).toHaveLength(0);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
  });

  it('is not-sent when an upload fails, and never creates the inquiry', async () => {
    const fake = sendingPortal().on(
      'PUT',
      '/upload/501',
      () => new Response(null, { status: 500 }),
    );
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result.state).toBe('not-sent');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('is not-sent when file storage gives no response, and never creates the inquiry', async () => {
    const fake = sendingPortal().on('PUT', '/upload/501', dropped);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error.code).toBe('NETWORK');
    expect(JSON.stringify(result)).not.toContain('sig=');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it.each([
    ['plain http', 'http://storage.test/upload/501?sig=secret-1'],
    ['no URL at all', 'not a url sig=secret-1'],
    ['another scheme', 'ftp://storage.test/upload/501?sig=secret-1'],
  ])(
    'refuses a storage link with %s: nothing is uploaded, nothing is created',
    async (_label, uploadUrl) => {
      const fake = sendingPortal().on('PUT', '/api/files/501/upload', { uploadUrl });
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.inquiries.prepareCreate(input)),
        'not-sent',
      );
      expect(result.error.code).toBe('SCHEMA_MISMATCH');
      expect(JSON.stringify(result)).not.toContain('secret-1');
      expect(fake.calls.filter((c) => c.url.host === 'storage.test')).toHaveLength(0);
      expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
    },
  );

  it('refuses a plain-http local storage link when the base URL is not local', async () => {
    const fake = sendingPortal().on('PUT', '/api/files/501/upload', {
      uploadUrl: 'http://localhost:9000/upload/501?sig=secret-1',
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error.code).toBe('SCHEMA_MISMATCH');
    expect(JSON.stringify(result)).not.toContain('secret-1');
    expect(fake.calls.filter((c) => c.url.host === 'localhost:9000')).toHaveLength(0);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('allows a plain-http local storage link when the base URL is local too', async () => {
    const fake = sendingPortal().on('PUT', '/api/files/501/upload', {
      uploadUrl: 'http://localhost:9000/upload/501?sig=1',
    });
    const client = makeClient(fake, { baseUrl: 'http://localhost:8080' });
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ state: 'done', id: 700 });
    const upload = first(fake.callsTo('PUT', '/upload/501'));
    expect(upload.url.host).toBe('localhost:9000');
    expect(upload.headers.get('authorization')).toBeNull();
  });

  it('is not-sent when the portal refuses the inquiry', async () => {
    const fake = sendingPortal().on(
      'POST',
      '/api/inquiries',
      json(400, { title: 'Validation failed' }),
    );
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ state: 'not-sent', error: { code: 'HTTP_ERROR' } });
  });

  it('is not-sent when the create request gets a 401 and the session cannot be recovered', async () => {
    const fake = sendingPortal()
      .on('POST', '/api/inquiries', json(401))
      .on('POST', '/api/auth/refresh', json(503, { title: 'down' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result).not.toHaveProperty('check');
    expect(result.error.code).toBe('HTTP_ERROR');
    expect(result.warnings).toEqual([
      '1 file record(s) were created on the portal without being attached (file id 501)',
    ]);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(0);
  });

  it('repeats the create request once after a 401 and a recovered session: two POSTs, done', async () => {
    const fake = sendingPortal()
      .on('POST', '/api/auth/refresh', PAIR('access-2', 'refresh-2'))
      .on('POST', '/api/inquiries', (_req, _body, call) =>
        call === 1
          ? json(401)
          : json(200, { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' }),
      );
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ state: 'done', id: 700, warnings: [] });
    const posts = fake.callsTo('POST', '/api/inquiries');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers.get('authorization')).toBe('Bearer access-1');
    expect(posts[1]?.headers.get('authorization')).toBe('Bearer access-2');
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(1);
  });

  it('is unknown when the repeated create request gets no response', async () => {
    const fake = sendingPortal()
      .on('POST', '/api/auth/refresh', PAIR('access-2', 'refresh-2'))
      .on('POST', '/api/inquiries', (_req, _body, call) => (call === 1 ? json(401) : dropped()));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toBeTruthy();
    expect(result.error.code).toBe('NETWORK');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(2);
  });

  it('is unknown when a 2xx answer to the create request is cut off', async () => {
    const cut = new Response('{"id": 700, "subje', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const fake = sendingPortal().on('POST', '/api/inquiries', cut);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toBeTruthy();
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(0);
  });

  it('is done with a warning naming the file when linking an attachment fails', async () => {
    const fake = sendingPortal().on('PUT', '/api/inquiries/700/attachments/501', json(500));
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result.state).toBe('done');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(
      'foto.pdf (file 501) was uploaded but could not be linked',
    );
  });

  it('is done with one warning when only one of two links fails', async () => {
    const fake = twoFilePortal().on('PUT', '/api/inquiries/700/attachments/502', json(500));
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(two));
    expect(result.state).toBe('done');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(
      'zweites.pdf (file 502) was uploaded but could not be linked',
    );
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(1);
    expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/502')).toHaveLength(1);
  });

  it('is done with a warning when the portal returns no usable id', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', { id: 0, subject: 'Wasserfleck' });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'done',
    );
    expect(result.id).toBeUndefined();
    expect(result.warnings).toEqual([
      'the portal accepted the inquiry but returned no usable id, so the uploaded attachments were not linked',
      '1 file record(s) were created on the portal without being attached (file id 501)',
    ]);
    expect(fake.callsTo('PUT', '/api/inquiries/0/attachments/501')).toHaveLength(0);
  });

  it('lists every uploaded file when the portal returns no usable id for an inquiry with two', async () => {
    const fake = twoFilePortal().on('POST', '/api/inquiries', { subject: 'Wasserfleck' });
    const client = makeClient(fake);
    const result = inState(await client.execute(await client.inquiries.prepareCreate(two)), 'done');
    expect(result.warnings).toEqual([
      'the portal accepted the inquiry but returned no usable id, so the uploaded attachments were not linked',
      '2 file record(s) were created on the portal without being attached (file ids 501, 502)',
    ]);
  });

  it('has nothing to add about files when there were none and the portal returns no usable id', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', { id: -3 });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(plain)),
      'done',
    );
    expect(result.warnings).toEqual(['the portal accepted the inquiry but returned no usable id']);
  });

  it('is done with a warning when the read-back fails', async () => {
    const fake = sendingPortal().on('GET', '/api/inquiries/700', json(500));
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ state: 'done', id: 700 });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('inquiry 700 was written, but reading it back failed: ');
  });

  it('is unknown when the read-back differs', async () => {
    const fake = sendingPortal().on('GET', '/api/inquiries/700', {
      id: 700,
      subject: 'Anders',
      report: 'Decke im Bad',
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result).toMatchObject({ id: 700, error: { code: 'HTTP_ERROR' } });
    expect(result.error.message).toContain('subject');
  });

  it('compares text without regard to line-ending style or Unicode normalisation', async () => {
    const text = 'Caf\u00e9\rZeile 2\r\nZeile 3'; // é composed, a lone CR, a CRLF
    const fake = sendingPortal().on('GET', '/api/inquiries/700', {
      id: 700,
      subject: 'Wasserfleck',
      report: 'Cafe\u0301\nZeile 2\nZeile 3', // é decomposed, LF only
    });
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate({ ...plain, text }));
    expect(result).toMatchObject({ state: 'done', id: 700 });
  });
});

describe('execute(inquiry plan): how a failed create request is classified', () => {
  it.each([408, 500, 501, 502, 503, 504, 507, 520, 524])(
    'is unknown after a %i on the create request, with a check hint',
    async (status) => {
      const fake = sendingPortal().on('POST', '/api/inquiries', json(status));
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.inquiries.prepareCreate(input)),
        'unknown',
      );
      expect(result.check).toBeTruthy();
      expect(result.error).toMatchObject({ code: 'HTTP_ERROR' });
      expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
      expect(fake.callsTo('PUT', '/api/inquiries/700/attachments/501')).toHaveLength(0);
    },
  );

  it.each([
    ['no response', dropped],
    [
      'a cut-off answer',
      () =>
        new Response('{"id":', { status: 200, headers: { 'content-type': 'application/json' } }),
    ],
  ])('is unknown after %s on the create request', async (_label, reply) => {
    const fake = sendingPortal().on('POST', '/api/inquiries', reply);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toBeTruthy();
  });

  it('is unknown after a 302 on the create request: nothing says the portal refused it', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', json(302));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toBeTruthy();
    expect(result.error).toMatchObject({ code: 'HTTP_ERROR' });
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
  });

  it.each([
    [400, 'HTTP_ERROR'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'HTTP_ERROR'],
    [418, 'HTTP_ERROR'],
    [422, 'HTTP_ERROR'],
  ])('is not-sent after a %i on the create request', async (status, code) => {
    const fake = sendingPortal().on('POST', '/api/inquiries', json(status, { title: 'Refused' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error.code).toBe(code);
    expect(result).not.toHaveProperty('check');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(1);
  });
});

describe('execute(inquiry plan): check hints', () => {
  it('names the subject, the property and a time window after an unknown create', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', json(502));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toContain('Wasserfleck');
    expect(result.check).toContain('property 101');
    // the client's clock may run ahead of the portal's: the window opens 5 minutes before the plan was prepared
    expect(result.check).toContain('created around or after 2026-12-20T11:55:00.000Z');
    expect(result.check).not.toContain(NOW);
  });

  it('still gives a hint when the plan carries no usable time', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', json(502));
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate(input);
    plan.preparedAt = 'not a time';
    const result = inState(await client.execute(plan), 'unknown');
    expect(result.check).toContain('created around or after not a time');
  });

  it('names the inquiry after a read-back mismatch, whose id is known', async () => {
    const fake = sendingPortal().on('GET', '/api/inquiries/700', {
      id: 700,
      subject: 'Anders',
      report: 'Decke im Bad',
    });
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.check).toContain('inquiry 700');
    expect(result.check).toContain('GET /api/inquiries/700');
  });
});

describe('execute(inquiry plan): file records left on the portal', () => {
  const ONE = '1 file record(s) were created on the portal without being attached (file id 501)';
  const POSSIBLY = 'possibly 1 file record(s) were created on the portal without being attached';

  it('warns about every file record when the second upload fails', async () => {
    const fake = twoFilePortal().on(
      'PUT',
      '/upload/502',
      () => new Response(null, { status: 500 }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(two)),
      'not-sent',
    );
    expect(result.warnings).toEqual([
      '2 file record(s) were created on the portal without being attached (file ids 501, 502)',
    ]);
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('warns about the record whose upload failed', async () => {
    const fake = sendingPortal().on(
      'PUT',
      '/upload/501',
      () => new Response(null, { status: 500 }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.warnings).toEqual([ONE]);
  });

  it('warns when the upload link cannot be had, after the record was created', async () => {
    const fake = sendingPortal().on('PUT', '/api/files/501/upload', json(500));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.warnings).toEqual([ONE]);
  });

  it.each([400, 403, 404, 422])(
    'counts nothing when POST /api/files is refused with %i',
    async (status) => {
      const fake = sendingPortal().on('POST', '/api/files', json(status, { title: 'Refused' }));
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.inquiries.prepareCreate(input)),
        'not-sent',
      );
      expect(result.warnings).toEqual([]);
    },
  );

  it('counts nothing when the 401 on POST /api/files could not be recovered from', async () => {
    const fake = sendingPortal()
      .on('POST', '/api/files', json(401))
      .on('POST', '/api/auth/refresh', json(503, { title: 'down' }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.warnings).toEqual([]);
    expect(fake.callsTo('POST', '/api/files')).toHaveLength(1);
  });

  it.each([408, 500, 502, 503])(
    'says "possibly" when POST /api/files fails with %i',
    async (status) => {
      const fake = sendingPortal().on('POST', '/api/files', json(status));
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.inquiries.prepareCreate(input)),
        'not-sent',
      );
      expect(result.warnings).toEqual([POSSIBLY]);
      expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
    },
  );

  it('says "possibly" when POST /api/files gets no response', async () => {
    const fake = sendingPortal().on('POST', '/api/files', dropped);
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error.code).toBe('NETWORK');
    expect(result.warnings).toEqual([POSSIBLY]);
  });

  it('lists the known record and a possible one when the second file fails with a 500', async () => {
    const fake = twoFilePortal().on('POST', '/api/files', (_req, _body, call) =>
      call === 1 ? json(200, { id: 501, typeId: 11 }) : json(500),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(two)),
      'not-sent',
    );
    expect(result.warnings).toEqual([`${ONE}, and possibly 1 more`]);
  });

  it('counts only the records that exist when the second file is refused', async () => {
    const fake = twoFilePortal().on('POST', '/api/files', (_req, _body, call) =>
      call === 1 ? json(200, { id: 501, typeId: 11 }) : json(400, { title: 'Refused' }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(two)),
      'not-sent',
    );
    expect(result.warnings).toEqual([ONE]);
  });

  it('warns when the portal then refuses the inquiry', async () => {
    const fake = sendingPortal().on(
      'POST',
      '/api/inquiries',
      json(400, { title: 'Validation failed' }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.warnings).toEqual([ONE]);
  });

  it('warns on an unknown result too: nothing was attached', async () => {
    const fake = sendingPortal().on('POST', '/api/inquiries', json(500));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'unknown',
    );
    expect(result.warnings).toEqual([ONE]);
  });

  it('does not warn when there were no files', async () => {
    const fake = sendingPortal().on(
      'POST',
      '/api/inquiries',
      json(400, { title: 'Validation failed' }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(plain)),
      'not-sent',
    );
    expect(result.warnings).toEqual([]);
  });

  it('does not warn when everything worked', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const result = await client.execute(await client.inquiries.prepareCreate(input));
    expect(result).toMatchObject({ state: 'done', warnings: [] });
  });

  it.each([
    ['no id', {}],
    ['a text id', { id: 'abc' }],
    ['a fractional id', { id: 1.5 }],
    ['id 0', { id: 0 }],
    ['a negative id', { id: -4 }],
  ])(
    'is not-sent with SCHEMA_MISMATCH for a created file with %s, and nothing is requested with it',
    async (_label, created) => {
      const fake = sendingPortal().on('POST', '/api/files', created);
      const client = makeClient(fake);
      const result = inState(
        await client.execute(await client.inquiries.prepareCreate(input)),
        'not-sent',
      );
      expect(result.error.code).toBe('SCHEMA_MISMATCH');
      expect(result.error.message).toContain('created file');
      expect(fake.calls.filter((c) => c.url.pathname.includes('/upload'))).toHaveLength(0);
      expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
      // the portal did answer the create request, so a record may exist, but nothing says which
      expect(result.warnings).toEqual([POSSIBLY]);
    },
  );
});

describe('mayHaveApplied', () => {
  const failed = (status?: number) =>
    new FaciliooError('HTTP_ERROR', 'failed', status === undefined ? {} : { status });

  it.each([199, 302, 399, 408, 500, 501, 504, 520, 599])(
    'says a request that failed with %i may have been applied',
    (status) => {
      expect(mayHaveApplied(failed(status))).toBe(true);
    },
  );

  it.each([400, 401, 403, 404, 407, 409, 418, 422, 429, 499])(
    'says a request the portal refused with %i was not applied',
    (status) => {
      expect(mayHaveApplied(failed(status))).toBe(false);
    },
  );

  it('says a failure without a status, without a response, or of another kind may have been applied', () => {
    expect(mayHaveApplied(failed())).toBe(true);
    expect(mayHaveApplied(new FaciliooError('NETWORK', 'no response'))).toBe(true);
    expect(mayHaveApplied(new FaciliooError('SCHEMA_MISMATCH', 'cut off'))).toBe(true);
    expect(mayHaveApplied(new TypeError('socket hang up'))).toBe(true);
    expect(mayHaveApplied('boom')).toBe(true);
  });
});

describe('execute: plans of a kind this version does not know', () => {
  it('throws INVALID_INPUT and sends nothing', async () => {
    const fake = sendingPortal();
    const client = makeClient(fake);
    const plan = await client.inquiries.prepareCreate(input);
    const odd = {
      ...plan,
      kind: 'nope',
      payload: { kind: 'nope', body: {} },
    } as unknown as WritePlan;
    const before = fake.calls.length;
    await expect(client.execute(odd)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'unknown write kind',
    });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('the public types', () => {
  const base = { summary: [], requests: [], attachments: [], preparedAt: NOW, accountId: 7 };
  type A = { kind: 'a'; body: { x: number } };
  type B = { kind: 'b'; body: { y: string } };
  const inquiryBody = { sourceId: 1, report: 'r', connectedPartyId: 1, receiverPartyId: 2 };

  it('derives a plan per kind, so kind and payload.kind cannot differ', () => {
    const fine: PlanFor<A | B>[] = [
      { ...base, kind: 'a', payload: { kind: 'a', body: { x: 1 } } },
      { ...base, kind: 'b', payload: { kind: 'b', body: { y: 'z' } } },
    ];
    // @ts-expect-error a plan of kind a cannot carry the payload of kind b
    const mixed: PlanFor<A | B> = { ...base, kind: 'a', payload: { kind: 'b', body: { y: 'z' } } };
    // @ts-expect-error a plan of kind process.reply cannot carry the payload of an inquiry
    const other: WritePlan = {
      ...base,
      kind: 'process.reply',
      payload: { kind: 'inquiry.create', body: inquiryBody },
    };
    expect([fine, mixed, other]).toHaveLength(3);
  });

  it('makes a result of each state carry what that state needs', () => {
    const done: WriteResult = { kind: 'inquiry.create', state: 'done', warnings: [], id: 1 };
    // @ts-expect-error a not-sent result must carry its error
    const noError: WriteResult = { kind: 'inquiry.create', state: 'not-sent', warnings: [] };
    // @ts-expect-error an unknown result must say what to check
    const noCheck: WriteResult = {
      kind: 'inquiry.create',
      state: 'unknown',
      warnings: [],
      error: { code: 'NETWORK', message: 'x' },
    };
    const doneWithError: WriteResult = {
      kind: 'inquiry.create',
      state: 'done',
      warnings: [],
      // @ts-expect-error a done result has no error
      error: { code: 'NETWORK', message: 'x' },
    };
    expect([done, noError, noCheck, doneWithError]).toHaveLength(4);
  });
});

describe('inquiries.prepareCreate: a subject or text that is not a string', () => {
  it.each([undefined, null, 42, {}, ['a'], true])(
    'refuses the subject %j with INVALID_INPUT, before any request',
    async (subject) => {
      const fake = portal();
      await expect(
        makeClient(fake).inquiries.prepareCreate({
          ...input,
          subject: subject as unknown as string,
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('subject'),
      });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it.each([undefined, null, 42, {}, ['a'], true])(
    'refuses the text %j with INVALID_INPUT, before any request',
    async (text) => {
      const fake = portal();
      await expect(
        makeClient(fake).inquiries.prepareCreate({ ...input, text: text as unknown as string }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('text') });
      expect(fake.calls).toHaveLength(0);
    },
  );
});

describe('inquiries.prepareCreate: what the portal calls things, in the summary', () => {
  const clean = async () => (await makeClient(portal()).inquiries.prepareCreate(input)).summary;

  it('cannot get an extra summary line from a line break in a name the portal gave', async () => {
    const fake = portal()
      .on('GET', '/api/properties/101', {
        id: 101,
        tenantId: 9,
        name: 'Musterhaus\nSubject: Hacked',
      })
      .on(
        'POST',
        '/api/parties/search',
        page([{ id: 900, fullName: 'Muster\r\nHausverwaltung\u2028GmbH', type: 2 }]),
      )
      .on('GET', '/api/inquiry-categories', page([{ id: 3, name: 'Schaden\nText: Hacked' }]));
    const plan = await makeClient(fake).inquiries.prepareCreate(input);
    expect(plan.summary).toHaveLength((await clean()).length);
    expect(plan.summary.every((line) => !/[\r\n\u2028\u2029]/.test(line))).toBe(true);
    expect(plan.summary[0]).toBe('Open an inquiry with Muster Hausverwaltung GmbH');
    expect(plan.summary[1]).toBe('Property: Musterhaus Subject: Hacked, unit 201');
    expect(plan.summary[2]).toBe('Category: Schaden Text: Hacked');
  });

  it('names a property, a receiver and a category without a name by their ids, also when the name is empty', async () => {
    const fake = portal()
      .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: '' })
      .on('POST', '/api/parties/search', page([{ id: 900, fullName: '', type: 2 }]))
      .on('GET', '/api/inquiry-categories', page([{ id: 3, name: ' ' }]));
    const plan = await makeClient(fake).inquiries.prepareCreate(input);
    expect(plan.summary[0]).toBe('Open an inquiry with party 900');
    expect(plan.summary[1]).toBe('Property: 101, unit 201');
    expect(plan.summary[2]).toBe('Category: category 3');
  });

  it('leaves the text of the person as it is, line breaks included', async () => {
    const plan = await makeClient(portal()).inquiries.prepareCreate({
      ...input,
      text: 'Zeile 1\nZeile 2',
    });
    expect(plan.summary.join('\n')).toContain('Text: Zeile 1\nZeile 2');
    expect(plan.payload.body.report).toBe('Zeile 1\nZeile 2');
  });
});
