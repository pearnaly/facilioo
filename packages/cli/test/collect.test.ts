import type { DocumentSearchRequest } from '@pearnaly/facilioo';
import { describe, expect, it } from 'vitest';
import { FakeApi, json, makeClient, page } from '../../client/test/helpers.js';
import { sanitizeSegment, uniquePath } from '../src/fs-names.js';
import { collectDocuments, groupPathOf, indexGroups, type Collected } from '../src/sync/collect.js';
import { documentPortal } from './fixtures.js';

/** The bodies of the document searches that were sent, in the order they were sent. */
const searches = (fake: FakeApi) =>
  fake.callsTo('POST', '/api/documents/search').map((c) => c.body as Record<string, unknown>);

/** A portal with property 101, its unit 201, and the given answers to the property and the unit search. */
function portal(answers: {
  property?: object[];
  unit?: object[];
  entrance?: object[];
  party?: object[];
}): FakeApi {
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55 })
    .on('GET', '/api/properties', page([{ id: 101, tenantId: 9, name: 'Musterhaus' }]))
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500)) // as on the live portal, for an owner account
    .on('GET', '/api/units', page([{ id: 201, number: '12', entranceId: 150 }]))
    .on('GET', '/api/units/201/entrance', { id: 150, propertyId: 101, isProperty: false })
    .on('GET', '/api/document-groups', page([]))
    .on('POST', '/api/documents/search', (_req, body) => {
      const b = body as {
        propertyId?: number;
        unitId?: number;
        entranceId?: number;
        partyId?: number;
      };
      const items = b.propertyId
        ? answers.property
        : b.unitId
          ? answers.unit
          : b.entranceId
            ? answers.entrance
            : answers.party;
      return Response.json(page(items ?? []));
    });
}

const unitOf = (found: Collected, fileId: number) =>
  found.documents.find((d) => d.doc.fileId === fileId)?.unitId;

describe('the document search of documentPortal()', () => {
  const fileIds = async (query: DocumentSearchRequest) =>
    (await makeClient(documentPortal()).documents.search(query)).map((d) => d.fileId);

  it('reads isSharedForParty as a party only, not as the field of a record, and whichever party it is', async () => {
    // 901 says isSharedForParty: true, and names party 55, but it is on a unit
    expect(
      (await makeClient(documentPortal()).documents.search({ partyId: 55 })).find(
        (d) => d.fileId === 901,
      ),
    ).toMatchObject({ unitId: 201, partyId: 55, isSharedForParty: true });
    expect(await fileIds({ isSharedForParty: true })).toEqual([902, 903, 905]);
  });

  it('ANDs partyId with it, and applies no filter for false', async () => {
    expect(await fileIds({ isSharedForParty: true, partyId: 55 })).toEqual([902, 903]);
    expect(await fileIds({ isSharedForParty: true, partyId: 66 })).toEqual([905]);
    expect(await fileIds({ partyId: 55 })).toEqual([901, 902, 903]);
    expect(await fileIds({ isSharedForParty: false, partyId: 55 })).toEqual([901, 902, 903]);
    expect(await fileIds({ isSharedForParty: false })).toEqual([]); // as a search without any filter does here
  });
});

describe('collectDocuments', () => {
  it('searches property, entrances, units and what is assigned to a party, without duplicates', async () => {
    const { documents } = await collectDocuments(makeClient(documentPortal()));
    expect(documents.map((d) => [d.doc.fileId, d.property?.id ?? null, d.unitId ?? null])).toEqual([
      [900, 101, 201],
      [904, 101, null],
      [901, 101, 201],
      [902, null, null],
      [903, null, null],
      [905, null, null],
    ]);
    expect(documents[0]?.groupPath).toEqual([
      { id: 1, name: 'Abrechnungen' },
      { id: 2, name: 'Wirtschaftspläne' },
    ]);
  });

  it('searches each entrance that is not the property itself once, for the property, and no unit', async () => {
    const fake = documentPortal();
    await collectDocuments(makeClient(fake), { changedSince: '2026-01-01T00:00:00Z' });
    const since = { changedSince: '2026-01-01T00:00:00Z' };
    expect(searches(fake)).toEqual([
      { propertyId: 101, ...since },
      { entranceId: 150, ...since },
      { unitId: 201, ...since },
      { unitId: 202, ...since },
      { unitId: 203, ...since },
      { isSharedForParty: true, ...since },
    ]);
  });

  it('uses the properties it is given and does not list them again', async () => {
    const fake = documentPortal();
    const client = makeClient(fake);
    const properties = await client.properties.list();
    fake.calls.length = 0;
    const { documents, properties: used } = await collectDocuments(client, {}, { properties });
    expect(documents.map((d) => d.doc.fileId)).toEqual([900, 904, 901, 902, 903, 905]);
    expect(used).toBe(properties);
    expect(fake.callsTo('GET', '/api/properties')).toEqual([]);
  });

  it('passes changedSince and filters by unit, searching the unit alone', async () => {
    const fake = documentPortal();
    const { documents } = await collectDocuments(makeClient(fake), {
      unitId: 201,
      changedSince: '2026-01-01T00:00:00Z',
    });
    expect(documents.map((d) => d.doc.fileId)).toEqual([900, 901]);
    expect(searches(fake)).toEqual([{ unitId: 201, changedSince: '2026-01-01T00:00:00Z' }]);
  });

  it('searches the entrances and units of a property filter, but not what is assigned to a party', async () => {
    const fake = documentPortal();
    const { documents } = await collectDocuments(makeClient(fake), { propertyId: 101 });
    expect(documents.map((d) => d.doc.fileId)).toEqual([900, 904, 901]);
    expect(searches(fake).some((b) => 'isSharedForParty' in b)).toBe(false);
    expect(searches(fake).some((b) => 'entranceId' in b)).toBe(true);
    // a unit filter does not search it either
    const byUnit = documentPortal();
    await collectDocuments(makeClient(byUnit), { unitId: 201 });
    expect(searches(byUnit).some((b) => 'isSharedForParty' in b)).toBe(false);
    // the whole account does
    const all = documentPortal();
    await collectDocuments(makeClient(all));
    expect(searches(all).filter((b) => 'isSharedForParty' in b)).toHaveLength(1);
  });

  it('collects a document that is assigned to a party whose record the account cannot get, for no property and no unit', async () => {
    const fake = documentPortal();
    const { documents } = await collectDocuments(makeClient(fake));
    const other = documents.find((d) => d.doc.fileId === 905);
    expect(other?.doc.partyId).toBe(66); // not the party of the account (55)
    expect(other?.property).toBeUndefined();
    expect(other?.unitId).toBeUndefined();
    // the search that finds it names no party: a search by the account's own party does not
    expect(searches(fake).at(-1)).toEqual({ isSharedForParty: true });
  });

  it('does not ask who the account is: neither the account nor its party are requested', async () => {
    for (const filter of [
      {},
      { propertyId: 101 },
      { unitId: 201 },
      { propertyId: 101, unitId: 201 },
    ]) {
      const fake = documentPortal();
      await collectDocuments(makeClient(fake), filter);
      expect(fake.callsTo('GET', '/api/accounts/myself'), JSON.stringify(filter)).toEqual([]);
      expect(fake.callsTo('GET', '/api/parties/myself'), JSON.stringify(filter)).toEqual([]);
    }
  });

  it('reports a property or unit filter that the account does not have', async () => {
    const client = makeClient(documentPortal());
    expect((await collectDocuments(client, { propertyId: 999 })).unmatched).toEqual({
      propertyId: 999,
    });
    expect((await collectDocuments(client, { unitId: 999 })).unmatched).toEqual({ unitId: 999 });
    expect((await collectDocuments(client, { propertyId: 101, unitId: 999 })).unmatched).toEqual({
      unitId: 999,
    });
    expect((await collectDocuments(client, { propertyId: 999, unitId: 201 })).unmatched).toEqual({
      propertyId: 999,
      unitId: 201,
    });
    expect((await collectDocuments(client, { propertyId: 101, unitId: 201 })).unmatched).toEqual(
      {},
    );
    expect((await collectDocuments(client)).unmatched).toEqual({});
  });

  describe("the account's own units", () => {
    const unitRequests = (fake: FakeApi) =>
      fake.calls
        .map((c) => c.url.pathname)
        .filter((p) => /^\/api\/properties\/\d+\/units$/.test(p) || p.endsWith('/entrance'));

    it('never asks for the units of a property: they come from /api/units, with one entrance request per entrance', async () => {
      const fake = documentPortal();
      const { documents } = await collectDocuments(makeClient(fake));
      expect(documents.map((d) => d.doc.fileId)).toEqual([900, 904, 901, 902, 903, 905]);
      expect(fake.callsTo('GET', '/api/units')).toHaveLength(1);
      // unit 202 is in the property's own entrance; units 201 and 203 share entrance 150, which is asked for once
      expect(unitRequests(fake)).toEqual(['/api/units/201/entrance']);
    });

    it('does the same for a property filter, a unit filter and a run that was given the properties', async () => {
      for (const filter of [
        { propertyId: 101 },
        { unitId: 201 },
        { propertyId: 101, unitId: 201 },
      ]) {
        const fake = documentPortal();
        await collectDocuments(makeClient(fake), filter);
        expect(fake.callsTo('GET', '/api/properties/101/units'), JSON.stringify(filter)).toEqual(
          [],
        );
      }
      const fake = documentPortal();
      const client = makeClient(fake);
      const properties = await client.properties.list();
      await collectDocuments(client, {}, { properties });
      expect(fake.callsTo('GET', '/api/properties/101/units')).toEqual([]);
    });

    /** Property 101 with unit 201 in its own entrance, and unit 401 in an entrance of property 999, which is not listed. */
    function withUnlistedUnit(): FakeApi {
      return new FakeApi()
        .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
        .on('GET', '/api/parties/myself', { id: 55 })
        .on('GET', '/api/properties', page([{ id: 101, tenantId: 9, name: 'Musterhaus' }]))
        .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
        .on(
          'GET',
          '/api/units',
          page([
            { id: 201, number: '12', entranceId: 101 },
            { id: 401, number: '40', entranceId: 170 },
          ]),
        )
        .on('GET', '/api/units/401/entrance', { id: 170, propertyId: 999, isProperty: false })
        .on('GET', '/api/document-groups', page([]))
        .on('POST', '/api/documents/search', (_req, body) => {
          const b = body as { unitId?: number };
          return json(
            200,
            page(
              b.unitId === 401
                ? [{ id: 41, fileId: 940, title: 'Mietvertrag', unitId: 401 }]
                : b.unitId === 201
                  ? [{ id: 11, fileId: 941, title: 'Abrechnung' }]
                  : [],
            ),
          );
        });
    }

    it('searches a unit whose property is not listed by unitId, with no property, in a run for the whole account', async () => {
      const fake = withUnlistedUnit();
      const { documents, unmatched } = await collectDocuments(makeClient(fake), {
        changedSince: '2026-01-01T00:00:00Z',
      });
      const since = { changedSince: '2026-01-01T00:00:00Z' };
      expect(searches(fake)).toEqual([
        { propertyId: 101, ...since },
        { unitId: 201, ...since },
        { unitId: 401, ...since },
        { isSharedForParty: true, ...since },
      ]);
      expect(
        documents.map((d) => [d.doc.fileId, d.property?.id ?? null, d.unitId ?? null]),
      ).toEqual([
        [941, 101, 201],
        [940, null, 401],
      ]);
      expect(unmatched).toEqual({});
    });

    it('searches by unitId alone a unit whose entrance the portal refuses, and still runs for everything else', async () => {
      for (const status of [403, 404]) {
        const fake = documentPortal().on('GET', '/api/units/201/entrance', json(status));
        const { documents, unmatched } = await collectDocuments(makeClient(fake));
        // 203 shares the entrance 150 and is placed through its own lookup; 201 is searched on its own, after the listed ones
        expect(searches(fake), String(status)).toEqual([
          { propertyId: 101 },
          { entranceId: 150 },
          { unitId: 202 },
          { unitId: 203 },
          { unitId: 201 },
          { isSharedForParty: true },
        ]);
        expect(
          documents.map((d) => [d.doc.fileId, d.property?.id ?? null, d.unitId ?? null]),
          String(status),
        ).toEqual([
          [900, 101, 201],
          [904, 101, null],
          [901, null, 201], // found only through unit 201, which has no property now
          [902, null, null],
          [903, null, null],
          [905, null, null],
        ]);
        expect(unmatched).toEqual({});
      }
    });

    it('finds a unit whose entrance is refused through a unit filter, and not through a property filter', async () => {
      const refused = () => documentPortal().on('GET', '/api/units/201/entrance', json(403));
      const byUnit = refused();
      const found = await collectDocuments(makeClient(byUnit), { unitId: 201 });
      expect(searches(byUnit)).toEqual([{ unitId: 201 }]);
      expect(found.documents.map((d) => d.doc.fileId)).toEqual([900, 901]);
      expect(found.unmatched).toEqual({});
      const byProperty = refused();
      await collectDocuments(makeClient(byProperty), { propertyId: 101 });
      expect(searches(byProperty).map((b) => b.unitId)).toEqual([undefined, undefined, 202, 203]);
    });

    it('still fails on any other error of an entrance request', async () => {
      const fake = documentPortal().on('GET', '/api/units/201/entrance', json(500));
      await expect(collectDocuments(makeClient(fake))).rejects.toMatchObject({
        code: 'HTTP_ERROR',
      });
    });

    describe('a unit that names no entranceId', () => {
      /** Units 201 (no entranceId, in the entrance 150 of property 101) and 202 (own entrance 101). */
      function withoutEntranceId(): FakeApi {
        return new FakeApi()
          .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
          .on('GET', '/api/parties/myself', { id: 55 })
          .on('GET', '/api/properties', page([{ id: 101, tenantId: 9, name: 'Musterhaus' }]))
          .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
          .on(
            'GET',
            '/api/units',
            page([
              { id: 201, number: '12' },
              { id: 202, number: '13', entranceId: 101 },
            ]),
          )
          .on('GET', '/api/units/201/entrance', { id: 150, propertyId: 101, isProperty: false })
          .on('GET', '/api/document-groups', page([]))
          .on('POST', '/api/documents/search', (_req, body) =>
            json(
              200,
              page(
                (body as { entranceId?: number }).entranceId === 150
                  ? [{ id: 14, fileId: 904, title: 'Hausordnung' }]
                  : [],
              ),
            ),
          );
      }

      it('has the entrance that the lookup gave searched, for the property', async () => {
        const fake = withoutEntranceId();
        const { documents } = await collectDocuments(makeClient(fake));
        expect(searches(fake)).toEqual([
          { propertyId: 101 },
          { entranceId: 150 },
          { unitId: 201 },
          { unitId: 202 },
          { isSharedForParty: true },
        ]);
        expect(documents.map((d) => [d.doc.fileId, d.property?.id ?? null])).toEqual([[904, 101]]);
      });

      it('does not search an entrance for a unit that is in the own entrance of the property', async () => {
        const fake = withoutEntranceId().on('GET', '/api/units/201/entrance', {
          id: 101,
          propertyId: 101,
          isProperty: true,
        });
        await collectDocuments(makeClient(fake));
        expect(searches(fake).some((b) => 'entranceId' in b)).toBe(false);
      });
    });

    it('leaves a unit whose property is not listed out of a property filter, and finds it through a unit filter', async () => {
      const byProperty = withUnlistedUnit();
      await collectDocuments(makeClient(byProperty), { propertyId: 101 });
      expect(searches(byProperty).map((b) => b.unitId)).toEqual([undefined, 201]);

      const byUnit = withUnlistedUnit();
      const found = await collectDocuments(makeClient(byUnit), { unitId: 401 });
      expect(searches(byUnit)).toEqual([{ unitId: 401 }]);
      expect(found.documents.map((d) => [d.doc.fileId, d.property?.id ?? null, d.unitId])).toEqual([
        [940, null, 401],
      ]);
      expect(found.unmatched).toEqual({});

      // inside a property, that unit does not exist
      const both = await collectDocuments(makeClient(withUnlistedUnit()), {
        propertyId: 101,
        unitId: 401,
      });
      expect(both.unmatched).toEqual({ unitId: 401 });
    });
  });

  it('does not let a deleted document hide a live one with the same file id', async () => {
    const found = await collectDocuments(
      makeClient(
        portal({
          property: [
            { id: 1, fileId: 5, title: 'gelöscht', deleted: '2026-12-01T00:00:00Z' },
            { id: 2, fileId: 5, title: 'gültig' },
          ],
        }),
      ),
    );
    expect(found.documents.map((d) => d.doc.title)).toEqual(['gültig']);
  });

  describe('the unit of a document', () => {
    it("is its own unit when that is one of the account's units, whichever search finds it", async () => {
      const found = await collectDocuments(
        makeClient(
          portal({
            property: [
              { id: 1, fileId: 1, unitId: 201 },
              { id: 2, fileId: 2, unitId: 999 },
              { id: 3, fileId: 3 },
              { id: 4, fileId: 4 },
            ],
            unit: [
              { id: 1, fileId: 1, unitId: 201 },
              { id: 4, fileId: 4 },
              { id: 5, fileId: 5 },
            ],
          }),
        ),
      );
      expect(unitOf(found, 1)).toBe(201); // its own, and the unit search found it again
      expect(unitOf(found, 2)).toBeUndefined(); // the unit is not one of the account's
      expect(unitOf(found, 3)).toBeUndefined(); // the property alone
      expect(unitOf(found, 4)).toBe(201); // the property search came first; the unit search is the more specific hit
      expect(unitOf(found, 5)).toBe(201); // the unit search alone
    });

    it('is its own unit even when only the property search finds the document', async () => {
      const found = await collectDocuments(
        makeClient(portal({ property: [{ id: 1, fileId: 1, unitId: 201 }] })),
      );
      expect(unitOf(found, 1)).toBe(201);
      // under a unit filter, only the unit is searched
      expect(
        unitOf(
          await collectDocuments(makeClient(portal({ unit: [{ id: 1, fileId: 1 }] })), {
            unitId: 201,
          }),
          1,
        ),
      ).toBe(201);
    });

    it('is filled in by a later, more specific hit, from the entrance search as well', async () => {
      const found = await collectDocuments(
        makeClient(portal({ entrance: [{ id: 1, fileId: 1 }], unit: [{ id: 1, fileId: 1 }] })),
      );
      expect(found.documents).toHaveLength(1);
      expect(unitOf(found, 1)).toBe(201);
      const entranceOnly = await collectDocuments(
        makeClient(portal({ entrance: [{ id: 2, fileId: 2 }] })),
      );
      expect(unitOf(entranceOnly, 2)).toBeUndefined();
      expect(entranceOnly.documents[0]?.property?.id).toBe(101);
    });

    it('keeps the property of the search, not the one the record names', async () => {
      const found = await collectDocuments(
        makeClient(portal({ property: [{ id: 1, fileId: 1, propertyId: 150 }] })),
      );
      expect(found.documents[0]?.property?.id).toBe(101);
    });
  });
});

describe('groupPathOf', () => {
  it('survives a missing group and a cycle', () => {
    expect(groupPathOf([{ id: 1, name: 'A', parentId: 1 }] as never, 1)).toEqual([
      { id: 1, name: 'A' },
    ]);
    expect(groupPathOf([], 5)).toEqual([{ id: 5, name: 'group-5' }]);
    expect(groupPathOf([], null)).toEqual([]);
  });

  it('takes a map that was built once', () => {
    const groups = [
      { id: 1, name: 'A' },
      { id: 2, name: ' B ', parentId: 1 },
    ] as never[];
    const byId = indexGroups(groups);
    expect(groupPathOf(groups, 2, byId)).toEqual([
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
    ]);
    expect(groupPathOf([], 2, byId)).toEqual(groupPathOf(groups, 2));
  });
});

describe('file names', () => {
  it('sanitises Windows-hostile names', () => {
    expect(sanitizeSegment('a/b:c*?"<>|.')).toBe(`a_b_c${'_'.repeat(7)}`);
    expect(sanitizeSegment('CON')).toBe('_CON');
    expect(sanitizeSegment('   ')).toBe('_');
    expect(sanitizeSegment('x'.repeat(200)).length).toBe(120);
  });

  it('cuts on whole characters, and never leaves a trailing dot or space where it cut', () => {
    expect(sanitizeSegment(`${'x'.repeat(119)}. y`)).toBe(`${'x'.repeat(119)}_`);
    expect(sanitizeSegment(`${'x'.repeat(119)} y`)).toBe('x'.repeat(119));
    expect(sanitizeSegment('CON .txt')).toBe('_CON .txt');
  });

  it('keeps the extension when it cuts a long name', () => {
    const name = `Wirtschaftsplan ${'x'.repeat(153)} 2026.pdf`;
    expect(name.length).toBe(178);
    const out = sanitizeSegment(name);
    expect(out.length).toBe(120);
    expect(out.startsWith('Wirtschaftsplan xxx')).toBe(true);
    expect(out.endsWith('xxx.pdf')).toBe(true);
    expect(out).toBe(`Wirtschaftsplan ${'x'.repeat(100)}.pdf`);
    // no extension: the whole name is cut
    expect(sanitizeSegment('y'.repeat(150))).toBe('y'.repeat(120));
    // not an extension: too long, or not made of letters and digits
    expect(sanitizeSegment(`${'z'.repeat(130)}.abcdefghijk`).endsWith('.abcdefghijk')).toBe(false);
  });

  it('keeps a name within 120 characters and 200 UTF-8 bytes, whatever it is made of', () => {
    const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
    const emoji = sanitizeSegment('😀'.repeat(130));
    expect(Array.from(emoji).length).toBe(50);
    expect(bytes(emoji)).toBe(200);
    const withExt = sanitizeSegment(`${'😀'.repeat(130)}.pdf`);
    expect(withExt.endsWith('😀.pdf')).toBe(true);
    expect(Array.from(withExt).length).toBe(49 + 4);
    expect(bytes(withExt)).toBe(200);
    const umlauts = sanitizeSegment(`${'ä'.repeat(130)}.pdf`);
    expect(bytes(umlauts)).toBe(200);
    expect(umlauts.endsWith('ä.pdf')).toBe(true);
    // the 17-character temporary suffix of writeFileAtomic and " (9999)" still fit the 255 UTF-16 units of NTFS
    expect(withExt.length + 17 + ' (9999)'.length).toBeLessThanOrEqual(255);
  });

  it('replaces invisible and direction-changing characters, DEL and the C1 controls', () => {
    expect(sanitizeSegment('Rechnung\u202Efdp.exe')).toBe('Rechnung_fdp.exe');
    expect(sanitizeSegment('a\u007Fb\u0085c\u009Fd')).toBe('a_b_c_d');
    expect(
      sanitizeSegment(
        'soft\u00ADhyphen \u061Cx \u200Bzero\u200Dwidth \u2060\u2066iso\u2069 bom\uFEFFx',
      ),
    ).toBe('soft_hyphen _x _zero_width _iso_ bom_x');
    // a name of nothing visible is one underscore, however long
    expect(sanitizeSegment('\u200B')).toBe('_');
    expect(sanitizeSegment('\u200B\u202E\uFEFF\u00AD\u2066')).toBe('_');
  });

  it('turns lone surrogates into U+FFFD, and leading dots into underscores', () => {
    expect(sanitizeSegment('a\ud800b\udc00c')).toBe('a\ufffdb\ufffdc');
    expect(sanitizeSegment('.bashrc')).toBe('_bashrc');
    expect(sanitizeSegment('..\\..\\x')).toBe('___.._x');
    expect(sanitizeSegment('...')).toBe('___');
    expect(sanitizeSegment('.pdf')).toBe('_pdf');
    expect(sanitizeSegment('a.b.c')).toBe('a.b.c');
  });

  it('gives every reserved device name a prefix', () => {
    for (const name of [
      'COM¹.txt',
      'com².pdf',
      'COM0',
      'LPT³',
      'lpt9.x',
      'CONOUT$',
      'conin$.txt',
      'NUL',
      'Aux.tar.gz',
      'CON .txt',
    ]) {
      expect(sanitizeSegment(name), name).toBe(`_${name}`);
    }
    for (const name of ['COM10', 'CONSOLE', 'Computer.txt', 'LPT', 'CONIN', 'xCON']) {
      expect(sanitizeSegment(name), name).toBe(name);
    }
  });

  it('keeps a reserved name that gets a prefix within the limits as well', () => {
    const points = (text: string) => Array.from(text).length;
    const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
    // the prefix is decided before the cut and takes its place in the budget: 120 code points
    const dotted = sanitizeSegment(`CON.${'a'.repeat(200)}`);
    expect(dotted).toBe(`_CON.${'a'.repeat(115)}`);
    expect(points(dotted)).toBe(120);
    // ... and 200 bytes, with an extension
    const umlauts = sanitizeSegment(`nul.${'ä'.repeat(150)}.txt`);
    expect(umlauts.startsWith('_nul.ää')).toBe(true);
    expect(umlauts.endsWith('ä.txt')).toBe(true);
    expect(bytes(umlauts)).toBeLessThanOrEqual(200);
    expect(bytes(umlauts)).toBeGreaterThanOrEqual(198); // not cut any shorter than it has to be
    expect(points(umlauts)).toBeLessThanOrEqual(120);
    // every reserved family, long
    for (const stem of ['COM¹', 'lpt3', 'CONOUT$', 'Aux']) {
      for (const filler of ['a', 'ä', '😀']) {
        const out = sanitizeSegment(`${stem}.${filler.repeat(200)}.pdf`);
        expect(out.startsWith(`_${stem}.`), stem).toBe(true);
        expect(points(out), stem).toBeLessThanOrEqual(120);
        expect(bytes(out), stem).toBeLessThanOrEqual(200);
        expect(out.endsWith('.pdf')).toBe(true);
      }
    }
    // a name that is not reserved keeps all of its budget, and a short reserved one is only prefixed
    expect(sanitizeSegment(`CONX.${'a'.repeat(200)}`).length).toBe(120);
    expect(sanitizeSegment('CON')).toBe('_CON');
    expect(sanitizeSegment('CON.')).toBe('CON_');
  });

  it('finds a free name with (2), (3)…', () => {
    const taken = new Set(['/d/a.pdf', '/d/a (2).pdf']);
    expect(uniquePath('/d/a.pdf', (p) => taken.has(p))).toBe('/d/a (3).pdf');
    expect(uniquePath('/d/b.pdf', (p) => taken.has(p))).toBe('/d/b.pdf');
  });
});
