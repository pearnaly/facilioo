import { describe, expect, it } from 'vitest';
import { FakeApi, json, makeClient, page } from '../../client/test/helpers.js';
import { accountUnits, unitsInProperty } from '../src/account-units.js';

const PROPERTIES = [
  { id: 101, tenantId: 9, name: 'Musterhaus' },
  { id: 102, tenantId: 9, name: 'Beispielhof' },
];

/**
 * A portal like the live one for an owner account: the units of a property answer 500, the account's own units are
 * listed with the entrance they are in, and an entrance names its property.
 */
function portal(
  units: { id: number; entranceId: number }[],
  entrances: Record<number, { id: number; propertyId: number }> = {},
): FakeApi {
  return new FakeApi()
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
    .on('GET', '/api/units', page(units.map((u) => ({ number: String(u.id), ...u }))))
    .on('GET', /^\/api\/units\/\d+\/entrance$/, (req) => {
      const unitId = Number(new URL(req.url).pathname.split('/')[3]);
      const entrance = entrances[unitId];
      return entrance ? json(200, { isProperty: false, ...entrance }) : json(404);
    });
}

const ids = (units: { id: number }[] | undefined) => units?.map((u) => u.id);
const entranceCalls = (fake: FakeApi) =>
  fake.calls.filter((c) => c.url.pathname.endsWith('/entrance')).map((c) => c.url.pathname);

describe('accountUnits', () => {
  it('puts a unit whose entrance is a listed property into that property, without asking for the entrance', async () => {
    const fake = portal([
      { id: 201, entranceId: 101 },
      { id: 301, entranceId: 102 },
    ]);
    const { byProperty, unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(ids(byProperty.get(101))).toEqual([201]);
    expect(ids(byProperty.get(102))).toEqual([301]);
    expect(unlisted).toEqual([]);
    expect(entranceCalls(fake)).toEqual([]);
  });

  it('places a unit in a separate entrance through the entrance of the unit', async () => {
    const fake = portal([{ id: 202, entranceId: 150 }], { 202: { id: 150, propertyId: 101 } });
    const { byProperty, unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(ids(byProperty.get(101))).toEqual([202]);
    expect(ids(byProperty.get(102))).toEqual([]);
    expect(unlisted).toEqual([]);
    expect(entranceCalls(fake)).toEqual(['/api/units/202/entrance']);
  });

  it('makes one entrance request for units that share an entrance', async () => {
    const fake = portal(
      [
        { id: 201, entranceId: 150 },
        { id: 203, entranceId: 150 },
        { id: 204, entranceId: 160 },
      ],
      {
        201: { id: 150, propertyId: 101 },
        203: { id: 150, propertyId: 101 },
        204: { id: 160, propertyId: 102 },
      },
    );
    const { byProperty } = await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(ids(byProperty.get(101))).toEqual([201, 203]);
    expect(ids(byProperty.get(102))).toEqual([204]);
    expect(entranceCalls(fake)).toEqual(['/api/units/201/entrance', '/api/units/204/entrance']);
  });

  it('keeps a unit whose entrance belongs to a property that is not listed apart, and asks for that entrance once', async () => {
    const fake = portal(
      [
        { id: 205, entranceId: 170 },
        { id: 206, entranceId: 170 },
        { id: 201, entranceId: 101 },
      ],
      { 205: { id: 170, propertyId: 999 }, 206: { id: 170, propertyId: 999 } },
    );
    const { byProperty, unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(ids(unlisted)).toEqual([205, 206]);
    expect(ids(byProperty.get(101))).toEqual([201]);
    expect(entranceCalls(fake)).toEqual(['/api/units/205/entrance']);
  });

  it('does not share an entrance answer between units that name no entrance', async () => {
    const fake = new FakeApi()
      .on('GET', '/api/units', page([{ id: 201 }, { id: 202 }])) // a portal that does not send entranceId
      .on('GET', '/api/units/201/entrance', { id: 150, propertyId: 101, isProperty: false })
      .on('GET', '/api/units/202/entrance', { id: 160, propertyId: 102, isProperty: false });
    const { byProperty } = await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(ids(byProperty.get(101))).toEqual([201]);
    expect(ids(byProperty.get(102))).toEqual([202]);
    expect(entranceCalls(fake)).toEqual(['/api/units/201/entrance', '/api/units/202/entrance']);
  });

  it('gives every listed property an entry, even when it has no unit, in the order of the properties', async () => {
    const { byProperty, unlisted } = await accountUnits(
      makeClient(portal([])),
      PROPERTIES as never,
    );
    expect([...byProperty.keys()]).toEqual([101, 102]);
    expect([...byProperty.values()]).toEqual([[], []]);
    expect(unlisted).toEqual([]);
  });

  it('with no listed property, asks for the entrance of every unit that is not in one and lists them all as unlisted', async () => {
    const fake = portal([{ id: 201, entranceId: 150 }], { 201: { id: 150, propertyId: 101 } });
    const { byProperty, unlisted } = await accountUnits(makeClient(fake), []);
    expect(byProperty.size).toBe(0);
    expect(ids(unlisted)).toEqual([201]);
  });

  it('never asks for the units of a property', async () => {
    const fake = portal(
      [
        { id: 201, entranceId: 101 },
        { id: 202, entranceId: 150 },
      ],
      { 202: { id: 150, propertyId: 101 } },
    );
    await accountUnits(makeClient(fake), PROPERTIES as never);
    expect(
      fake.calls.filter((c) => /^\/api\/properties\/\d+\/units$/.test(c.url.pathname)),
    ).toEqual([]);
  });

  describe('an entrance that the portal refuses', () => {
    const refusal = (status: number) => (req: Request) =>
      json(status, { title: `refused ${new URL(req.url).pathname}` });

    it.each([403, 404])(
      'puts a unit whose entrance answers %i with the unlisted units, and goes on with the others',
      async (status) => {
        const fake = portal(
          [
            { id: 201, entranceId: 150 },
            { id: 202, entranceId: 160 },
            { id: 203, entranceId: 101 },
          ],
          { 202: { id: 160, propertyId: 101 } },
        ).on('GET', '/api/units/201/entrance', refusal(status));
        const { byProperty, unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
        expect(ids(unlisted)).toEqual([201]);
        expect(ids(byProperty.get(101))).toEqual([202, 203]);
      },
    );

    it('asks again for the next unit of a refused entrance: a refusal may be about the unit, so it is not remembered', async () => {
      const fake = portal([
        { id: 201, entranceId: 150 },
        { id: 203, entranceId: 150 },
      ]).on('GET', /^\/api\/units\/\d+\/entrance$/, refusal(403));
      const { unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
      expect(ids(unlisted)).toEqual([201, 203]);
      expect(entranceCalls(fake)).toEqual(['/api/units/201/entrance', '/api/units/203/entrance']);
    });

    it.each([
      ['500', json(500), 'HTTP_ERROR'],
      ['a body without the property', json(200, { id: 150 }), 'SCHEMA_MISMATCH'],
    ])('still fails the call on %s', async (_what, reply, code) => {
      const fake = portal([{ id: 201, entranceId: 150 }]).on(
        'GET',
        '/api/units/201/entrance',
        reply,
      );
      await expect(accountUnits(makeClient(fake), PROPERTIES as never)).rejects.toMatchObject({
        code,
      });
    });
  });

  describe('the entrance of each unit', () => {
    it('is the entranceId of the unit, or the id that the entrance request gave when the unit names none', async () => {
      const fake = portal(
        [{ id: 201, entranceId: 101 }, { id: 202, entranceId: 150 }, { id: 203 } as never],
        { 202: { id: 150, propertyId: 101 }, 203: { id: 170, propertyId: 101 } },
      );
      const { entranceOf } = await accountUnits(makeClient(fake), PROPERTIES as never);
      expect([...entranceOf]).toEqual([
        [201, 101],
        [202, 150],
        [203, 170],
      ]);
    });

    it('has no entry for a unit whose entrance was refused', async () => {
      const fake = portal([{ id: 201, entranceId: 150 }]).on(
        'GET',
        '/api/units/201/entrance',
        json(403),
      );
      const { entranceOf, unlisted } = await accountUnits(makeClient(fake), PROPERTIES as never);
      expect(ids(unlisted)).toEqual([201]);
      expect(entranceOf.has(201)).toBe(false);
    });
  });
});

describe('unitsInProperty', () => {
  it("is the account's own units in that property", async () => {
    const fake = portal(
      [
        { id: 201, entranceId: 101 },
        { id: 202, entranceId: 150 },
        { id: 301, entranceId: 102 },
      ],
      { 202: { id: 150, propertyId: 101 } },
    ).on('GET', '/api/properties', page(PROPERTIES));
    expect(ids(await unitsInProperty(makeClient(fake), 101))).toEqual([201, 202]);
    expect(ids(await unitsInProperty(makeClient(fake), 102))).toEqual([301]);
  });

  it('is undefined for a property that the account does not have', async () => {
    const fake = portal([{ id: 201, entranceId: 101 }]).on(
      'GET',
      '/api/properties',
      page(PROPERTIES),
    );
    expect(await unitsInProperty(makeClient(fake), 999)).toBeUndefined();
  });
});
