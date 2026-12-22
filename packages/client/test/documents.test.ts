import { describe, expect, it } from 'vitest';
import { FakeApi, json, makeClient, page } from './helpers.js';

const SIG = 'SECRET-SIG-4711';
const LINK = `https://storage.test/bucket/9.pdf?sig=${SIG}`;

/** An error says nothing about the presigned link: not in its message, not in its JSON. */
function expectNoLink(err: unknown): void {
  const text = `${(err as Error).message}\n${JSON.stringify(err)}`;
  expect(text).not.toContain(SIG);
  expect(text).not.toContain('storage.test');
}

/** A portal with file 9 and a link to storage; the test says what storage answers. */
function storage(
  reply: Parameters<FakeApi['on']>[2],
  file: object = { id: 9, originalFilename: 'a.pdf' },
): FakeApi {
  return new FakeApi()
    .on('GET', '/api/files/9', file)
    .on('GET', '/api/files/9/download', { downloadUrl: LINK })
    .on('GET', '/bucket/9.pdf', reply);
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );

describe('me', () => {
  it('returns the account and its party', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55, email: 'owner@example.com' })
      .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' });
    const me = await makeClient(fake).me();
    expect(me.account.id).toBe(7);
    expect(me.party.id).toBe(55);
  });
});

describe('myAccount', () => {
  it('returns the account with one request, and asks nothing about its party', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55, email: 'owner@example.com' })
      .on('GET', '/api/parties/myself', json(500));
    const account = await makeClient(fake).myAccount();
    expect(account).toMatchObject({ id: 7, email: 'owner@example.com' });
    expect(fake.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'GET /api/accounts/myself',
    ]);
  });

  it('is not bothered by a party that the portal refuses, which fails me()', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
      .on('GET', '/api/parties/myself', json(403));
    expect((await makeClient(fake).myAccount()).id).toBe(7);
    expect(await failure(makeClient(fake).me())).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fails with the error of the account request', async () => {
    const refused = new FakeApi().on('GET', '/api/accounts/myself', json(403));
    expect(await failure(makeClient(refused).myAccount())).toMatchObject({ code: 'FORBIDDEN' });
    const missing = new FakeApi().on('GET', '/api/accounts/myself', json(404));
    expect(await failure(makeClient(missing).myAccount())).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses an answer that has no id as a SCHEMA_MISMATCH', async () => {
    const fake = new FakeApi().on('GET', '/api/accounts/myself', { partyId: 55 });
    expect(await failure(makeClient(fake).myAccount())).toMatchObject({
      code: 'SCHEMA_MISMATCH',
    });
  });
});

describe('properties and units', () => {
  it('lists every page', async () => {
    const fake = new FakeApi().on('GET', '/api/properties', (req) => {
      const n = Number(new URL(req.url).searchParams.get('PageNumber'));
      return json(
        200,
        n === 1
          ? page([{ id: 1, tenantId: 9 }], true, 1)
          : page([{ id: 2, tenantId: 9 }], false, 2),
      );
    });
    const props = await makeClient(fake).properties.list();
    expect(props.map((p) => p.id)).toEqual([1, 2]);
    expect(fake.calls[0]?.url.searchParams.get('PageSize')).toBe('100');
  });

  it('gets the units of a property', async () => {
    const fake = new FakeApi().on(
      'GET',
      '/api/properties/101/units',
      page([{ id: 201, number: '12' }]),
    );
    expect((await makeClient(fake).properties.units(101))[0]?.id).toBe(201);
  });

  it('gets the entrance of a unit, with the property it belongs to', async () => {
    const fake = new FakeApi().on('GET', '/api/units/201/entrance', {
      id: 150,
      propertyId: 101,
      isProperty: false,
      name: 'Haus A',
      extra: true,
    });
    const entrance = await makeClient(fake).units.entrance(201);
    expect(entrance).toEqual({
      id: 150,
      propertyId: 101,
      isProperty: false,
      name: 'Haus A',
      extra: true,
    });
    expect(fake.callsTo('GET', '/api/units/201/entrance')).toHaveLength(1);
  });

  it.each([
    ['has no property id', { id: 150, isProperty: false }],
    ['has no id', { propertyId: 101 }],
    ['names a property that is not a number', { id: 150, propertyId: '101' }],
  ])('refuses an entrance that %s as a SCHEMA_MISMATCH', async (_what, body) => {
    const fake = new FakeApi().on('GET', '/api/units/201/entrance', body);
    await expect(makeClient(fake).units.entrance(201)).rejects.toMatchObject({
      code: 'SCHEMA_MISMATCH',
      message: expect.stringContaining('unexpected entrance'),
    });
  });

  it('searches emergency contacts with the property id as a string, as the spec defines', async () => {
    const fake = new FakeApi().on('POST', '/api/property-emergency-contacts/search', page([]));
    await makeClient(fake).properties.emergencyContacts(101);
    expect(fake.calls[0]?.body).toEqual({ propertyId: '101' });
  });
});

describe('documents', () => {
  it('searches with the given filter and paging', async () => {
    const fake = new FakeApi().on(
      'POST',
      '/api/documents/search',
      page([{ id: 1, fileId: 9, title: 'Plan' }]),
    );
    const docs = await makeClient(fake).documents.search({ propertyId: 101 });
    expect(docs[0]?.fileId).toBe(9);
    expect(fake.calls[0]?.body).toEqual({ propertyId: 101 });
    expect(fake.calls[0]?.url.searchParams.get('PageNumber')).toBe('1');
  });

  it('downloads in two steps and never sends the bearer token to storage', async () => {
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'Wirtschaftsplan.pdf' })
      .on('GET', '/api/files/9/download', {
        downloadUrl: 'https://storage.test/bucket/9.pdf?sig=1',
      })
      .on(
        'GET',
        '/bucket/9.pdf',
        () => new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } }),
      );
    const file = await makeClient(fake).documents.download(9);
    expect(file).toMatchObject({
      fileId: 9,
      filename: 'Wirtschaftsplan.pdf',
      contentType: 'application/pdf',
    });
    expect([...file.bytes]).toEqual([...pdf]);
    const storageCall = fake.calls.find((c) => c.url.host === 'storage.test');
    expect(storageCall?.headers.get('authorization')).toBeNull();
  });

  it('asks for a fresh link once when storage refuses an expired one', async () => {
    let links = 0;
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
      .on('GET', '/api/files/9/download', () =>
        json(200, { downloadUrl: `https://storage.test/bucket/9.pdf?sig=${++links}` }),
      )
      .on('GET', '/bucket/9.pdf', (req) =>
        new URL(req.url).searchParams.get('sig') === '1'
          ? new Response('expired', { status: 403 })
          : new Response('ok'),
      );
    const file = await makeClient(fake).documents.download(9);
    expect(new TextDecoder().decode(file.bytes)).toBe('ok');
    expect(links).toBe(2);
  });

  it('fails with HTTP_ERROR when storage refuses twice', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', { downloadUrl: 'https://storage.test/bucket/9.pdf' })
      .on('GET', '/bucket/9.pdf', () => new Response('no', { status: 403 }));
    await expect(makeClient(fake).documents.download(9)).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 403,
    });
    expect(fake.callsTo('GET', '/api/files/9/download')).toHaveLength(2); // the first link and one fresh one, no more
    expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(2);
  });

  it('rejects a download response without a link', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', {});
    await expect(makeClient(fake).documents.download(9)).rejects.toMatchObject({
      code: 'SCHEMA_MISMATCH',
    });
  });
});

describe('paging labels', () => {
  const broken = { items: 'not a list', hasNextPage: false };
  // Every paged list names its route (as in the spec) when the portal sends something that is not a page.
  const lists: [string, string, string, (c: ReturnType<typeof makeClient>) => Promise<unknown>][] =
    [
      ['POST', '/api/parties/search', '/api/parties/search', (c) => c.parties.search({})],
      ['GET', '/api/properties', '/api/properties', (c) => c.properties.list()],
      [
        'GET',
        '/api/properties/1/units',
        '/api/properties/{id}/units',
        (c) => c.properties.units(1),
      ],
      [
        'GET',
        '/api/properties/1/bank-account',
        '/api/properties/{id}/bank-account',
        (c) => c.properties.bankAccounts(1),
      ],
      [
        'POST',
        '/api/property-emergency-contacts/search',
        '/api/property-emergency-contacts/search',
        (c) => c.properties.emergencyContacts(1),
      ],
      ['GET', '/api/units', '/api/units', (c) => c.units.list()],
      ['GET', '/api/document-groups', '/api/document-groups', (c) => c.documents.groups()],
      ['POST', '/api/documents/search', '/api/documents/search', (c) => c.documents.search()],
      ['GET', '/api/file-types', '/api/file-types', (c) => c.documents.fileTypes()],
    ];

  it.each(lists)('%s %s names %s in a SCHEMA_MISMATCH', async (method, requested, label, call) => {
    const fake = new FakeApi().on(method, requested, broken);
    const error = await call(makeClient(fake)).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'SCHEMA_MISMATCH',
      message: expect.stringContaining(`(${label})`),
    });
  });
});

describe('download: what storage and the network can do', () => {
  it('retries once on a 400 as well and asks for a fresh link', async () => {
    const fake = storage((_req, _body, n) =>
      n === 1 ? new Response('bad', { status: 400 }) : new Response('ok'),
    );
    const file = await makeClient(fake).documents.download(9);
    expect(new TextDecoder().decode(file.bytes)).toBe('ok');
    expect(fake.callsTo('GET', '/api/files/9/download')).toHaveLength(2);
  });

  it.each([404, 500])(
    'does not retry a %i from storage: one link request, HTTP_ERROR with the status',
    async (status) => {
      const fake = storage(() => new Response('gone', { status }));
      const err = await failure(makeClient(fake).documents.download(9));
      expect(err).toMatchObject({ code: 'HTTP_ERROR', status });
      expect(fake.callsTo('GET', '/api/files/9/download')).toHaveLength(1);
      expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(1);
      expectNoLink(err);
    },
  );

  it('fails with NETWORK when the storage fetch rejects, without the link in the error', async () => {
    const fake = storage(() => {
      throw new TypeError(`fetch failed: ${LINK}`);
    });
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'NETWORK' });
    expectNoLink(err);
  });

  it('fails with NETWORK when the connection breaks while the file is being read', async () => {
    const fake = storage(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([37, 80]));
              controller.error(new TypeError(`terminated: ${LINK}`));
            },
          }),
        ),
    );
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'NETWORK' });
    expectNoLink(err);
  });

  it('never puts the link into an error: refused twice, missing link, bad link', async () => {
    const refused = await failure(
      makeClient(storage(() => new Response('no', { status: 403 }))).documents.download(9),
    );
    expect(refused).toMatchObject({ code: 'HTTP_ERROR' });
    expectNoLink(refused);

    const bad = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', {
        downloadUrl: `http://storage.test/bucket/9.pdf?sig=${SIG}`,
      });
    const plain = await failure(makeClient(bad).documents.download(9));
    expect(plain).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expectNoLink(plain);
  });

  it.each([
    `http://storage.test/bucket/9.pdf?sig=${SIG}`,
    `ftp://storage.test/bucket/9.pdf?sig=${SIG}`,
    `file:///etc/passwd?sig=${SIG}`,
    `not a url ${SIG}`,
  ])('refuses the link %s before fetching it', async (downloadUrl) => {
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', { downloadUrl });
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect(fake.calls.filter((c) => c.url.host !== 'api.test')).toHaveLength(0);
    expectNoLink(err);
  });

  it('refuses a link that arrives with the second request', async () => {
    let links = 0;
    const fake = new FakeApi()
      .on('GET', '/api/files/9', { id: 9 })
      .on('GET', '/api/files/9/download', () =>
        json(200, { downloadUrl: ++links === 1 ? LINK : `http://storage.test/b?sig=${SIG}` }),
      )
      .on('GET', '/bucket/9.pdf', new Response('no', { status: 403 }));
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect(fake.callsTo('GET', '/bucket/9.pdf')).toHaveLength(1);
    expectNoLink(err);
  });

  it('falls back to file-<id> and application/octet-stream', async () => {
    const fake = storage(() => new Response(new Uint8Array([1, 2, 3])), { id: 9 });
    const file = await makeClient(fake).documents.download(9);
    expect(file).toMatchObject({
      fileId: 9,
      filename: 'file-9',
      contentType: 'application/octet-stream',
    });
    expect([...file.bytes]).toEqual([1, 2, 3]);
  });

  it('returns the file type of the file with its name, and leaves the name as it is', async () => {
    // A name without an extension, as the newest files of a live portal have: the type is what says what the file is.
    const fake = storage(() => new Response(new Uint8Array([1])), {
      id: 9,
      originalFilename: 'Muster - Hausordnung 2031-2033',
      typeId: 1,
    });
    const file = await makeClient(fake).documents.download(9);
    expect(file.typeId).toBe(1);
    expect(file.filename).toBe('Muster - Hausordnung 2031-2033');
    expect(fake.callsTo('GET', '/api/file-types')).toEqual([]); // the client only reports the id; it asks nothing more
  });

  it.each([
    ['is not in the answer', undefined],
    ['is null', null],
    ['is not a number', '1'],
  ])('returns typeId null when the type of the file %s', async (_what, typeId) => {
    const fake = storage(() => new Response(new Uint8Array([1])), {
      id: 9,
      originalFilename: 'a.pdf',
      ...(typeId !== undefined ? { typeId } : {}),
    });
    expect((await makeClient(fake).documents.download(9)).typeId).toBeNull();
  });

  it.each(['', '   ', null])(
    'falls back to file-<id> for the file name %j',
    async (originalFilename) => {
      const fake = storage(() => new Response(new Uint8Array([1])), { id: 9, originalFilename });
      expect((await makeClient(fake).documents.download(9)).filename).toBe('file-9');
    },
  );

  it('trims the file name but does not change it otherwise', async () => {
    const fake = storage(() => new Response(new Uint8Array([1])), {
      id: 9,
      originalFilename: '  ../Plan 2026.pdf ',
    });
    expect((await makeClient(fake).documents.download(9)).filename).toBe('../Plan 2026.pdf');
  });

  it('asks for the file and for the link at the same time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fake = new FakeApi()
      .on('GET', '/api/files/9', async () => {
        await gate; // answers only after the link request has been made
        return json(200, { id: 9, originalFilename: 'a.pdf' });
      })
      .on('GET', '/api/files/9/download', () => {
        release();
        return json(200, { downloadUrl: LINK });
      })
      .on('GET', '/bucket/9.pdf', () => new Response('ok'));
    expect((await makeClient(fake).documents.download(9)).filename).toBe('a.pdf');
  });

  it('cancels the body of a refused answer, before the retry and before giving up', async () => {
    let cancelled = 0;
    const refusal = (status: number) =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
          },
        }),
        { status },
      );
    const retried = storage((_req, _body, n) => (n === 1 ? refusal(403) : new Response('ok')));
    await makeClient(retried).documents.download(9);
    expect(cancelled).toBe(1);

    const gone = storage(() => refusal(404));
    await failure(makeClient(gone).documents.download(9));
    expect(cancelled).toBe(2);
  });

  it('does not send the Authorization header to storage on the retry either', async () => {
    const fake = storage((_req, _body, n) =>
      n === 1 ? new Response('x', { status: 403 }) : new Response('ok'),
    );
    await makeClient(fake).documents.download(9);
    const calls = fake.callsTo('GET', '/bucket/9.pdf');
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.headers.get('authorization')).toBeNull();
  });
});

describe('ids are checked before anything is sent', () => {
  const idMethods: [string, (c: ReturnType<typeof makeClient>, id: number) => Promise<unknown>][] =
    [
      ['properties.get', (c, id) => c.properties.get(id)],
      ['properties.units', (c, id) => c.properties.units(id)],
      ['properties.bankAccounts', (c, id) => c.properties.bankAccounts(id)],
      ['properties.emergencyContacts', (c, id) => c.properties.emergencyContacts(id)],
      ['units.get', (c, id) => c.units.get(id)],
      ['units.entrance', (c, id) => c.units.entrance(id)],
      ['documents.get', (c, id) => c.documents.get(id)],
      ['documents.file', (c, id) => c.documents.file(id)],
      ['documents.download', (c, id) => c.documents.download(id)],
    ];
  const badIds: [string, unknown][] = [
    ['..', '..'],
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
  ];

  for (const [name, call] of idMethods) {
    it.each(badIds)(
      `${name} refuses %s as INVALID_INPUT, as a rejection, with no request`,
      async (_label, id) => {
        const fake = new FakeApi();
        const pending = call(makeClient(fake), id as number); // must not throw synchronously
        await expect(pending).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(fake.calls).toHaveLength(0);
      },
    );
  }
});

describe('lists check the fields we rely on', () => {
  const noId = { items: [{ name: 'no id here' }], hasNextPage: false };
  const lists: [string, string, string, (c: ReturnType<typeof makeClient>) => Promise<unknown>][] =
    [
      ['POST', '/api/parties/search', 'party', (c) => c.parties.search({})],
      ['GET', '/api/properties', 'property', (c) => c.properties.list()],
      ['GET', '/api/document-groups', 'document group', (c) => c.documents.groups()],
      ['POST', '/api/documents/search', 'document', (c) => c.documents.search()],
      ['GET', '/api/file-types', 'file type', (c) => c.documents.fileTypes()],
    ];

  it.each(lists)(
    '%s %s: an item without id is a SCHEMA_MISMATCH naming the %s',
    async (method, path, what, call) => {
      const fake = new FakeApi().on(method, path, noId);
      const err = await failure(call(makeClient(fake)));
      expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
      expect((err as Error).message).toContain(`unexpected ${what} (${path})`);
    },
  );

  // A unit without an id would make the sync's document search for it unfiltered, so both unit lists check it.
  // The label is the spec's route, the request goes to the concrete one.
  it.each([
    [
      '/api/properties/101/units',
      '/api/properties/{id}/units',
      (c: ReturnType<typeof makeClient>) => c.properties.units(101),
    ],
    ['/api/units', '/api/units', (c: ReturnType<typeof makeClient>) => c.units.list()],
  ])(
    'GET %s: a unit without id is a SCHEMA_MISMATCH naming the unit',
    async (path, label, call) => {
      const fake = new FakeApi().on('GET', path, noId);
      const err = await failure(call(makeClient(fake)));
      expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
      expect((err as Error).message).toContain(`unexpected unit (${label})`);
    },
  );

  it('lets units with an id through unchanged, other fields included', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/properties/101/units', page([{ id: 201, number: '12', extra: true }]))
      .on('GET', '/api/units', page([{ id: 201 }]));
    const c = makeClient(fake);
    expect(await c.properties.units(101)).toEqual([{ id: 201, number: '12', extra: true }]);
    expect(await c.units.list()).toEqual([{ id: 201 }]);
  });

  it('checks a document that is fetched alone, like one from a search', async () => {
    const fake = new FakeApi().on('GET', '/api/documents/5', { id: 5, title: 'no file id' });
    await expect(makeClient(fake).documents.get(5)).rejects.toMatchObject({
      code: 'SCHEMA_MISMATCH',
    });
    const ok = new FakeApi().on('GET', '/api/documents/5', { id: 5, fileId: 9, title: 'Plan' });
    expect((await makeClient(ok).documents.get(5)).fileId).toBe(9);
  });
});

describe('download: plain http to this machine', () => {
  const LOCAL = `http://localhost:9000/bucket/9.pdf?sig=${SIG}`;
  const local = () =>
    new FakeApi()
      .on('GET', '/api/files/9', { id: 9, originalFilename: 'a.pdf' })
      .on('GET', '/api/files/9/download', { downloadUrl: LOCAL })
      .on('GET', '/bucket/9.pdf', () => new Response(new Uint8Array([1, 2, 3])));

  it('is refused when the base URL is not local', async () => {
    const fake = local();
    const err = await failure(makeClient(fake).documents.download(9));
    expect(err).toMatchObject({ code: 'SCHEMA_MISMATCH' });
    expect(fake.calls.filter((c) => c.url.host !== 'api.test')).toHaveLength(0);
    expectNoLink(err);
  });

  it('is allowed when the base URL is local too', async () => {
    const fake = local();
    const file = await makeClient(fake, { baseUrl: 'http://localhost:8080' }).documents.download(9);
    expect([...file.bytes]).toEqual([1, 2, 3]);
    expect(fake.callsTo('GET', '/bucket/9.pdf')[0]?.headers.get('authorization')).toBeNull();
  });
});
