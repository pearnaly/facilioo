import {
  isFaciliooError,
  type FaciliooClient,
  type PropertyRead,
  type UnitRead,
} from '@pearnaly/facilioo';

/** The account's own units, sorted into the properties that are listed. */
export interface AccountUnits {
  /** By property id: every listed property has an entry (an empty one when the account has no unit in it), in the order of the properties. */
  byProperty: Map<number, UnitRead[]>;
  /** The account's units whose property is not one of the listed ones, and those whose entrance the portal refused to tell. */
  unlisted: UnitRead[];
  /**
   * The entrance each unit is in, by unit id: its `entranceId`, or, for a unit that names none, the id that the entrance
   * request gave. A unit whose entrance was refused has no entry.
   */
  entranceOf: Map<number, number>;
}

/**
 * The account's own units (`GET /api/units`) by the property they are in. The tools never ask for the units of a property
 * (`GET /api/properties/{id}/units`): for an owner account the portal answers that with HTTP 500, every time (design 2.7).
 *
 * A unit is in a listed property when its `entranceId` is that property's id (a unit in the property's own entrance: no
 * further request). Otherwise the entrance is asked for (`GET /api/units/{id}/entrance`) and its `propertyId` says where the
 * unit is; a property that is not listed puts the unit with `unlisted`. The answer for an entrance is kept, so units that
 * share an entrance cost one request. If the portal refuses that request (403 or 404), the unit is put with `unlisted` as
 * well, so that one refused lookup does not block a whole run; the refusal is not remembered for the entrance, since it may
 * be about the unit. Any other failure fails the call.
 */
export async function accountUnits(
  c: FaciliooClient,
  properties: readonly PropertyRead[],
): Promise<AccountUnits> {
  const units = await c.units.list();
  const byProperty = new Map<number, UnitRead[]>(properties.map((p) => [p.id, []]));
  const unlisted: UnitRead[] = [];
  const entranceOf = new Map<number, number>();
  /** The property of an entrance, by the entrance's id. */
  const propertyOfEntrance = new Map<number, number>();

  for (const unit of units) {
    // Typed as a number, as the spec requires; a portal that sent none would otherwise share one answer between unrelated units.
    const named = typeof unit.entranceId === 'number' ? unit.entranceId : undefined;
    let propertyId = named !== undefined && byProperty.has(named) ? named : undefined;
    let entranceId = named;
    if (propertyId === undefined && named !== undefined) propertyId = propertyOfEntrance.get(named);
    if (propertyId === undefined) {
      try {
        const entrance = await c.units.entrance(unit.id);
        propertyId = entrance.propertyId;
        entranceId = named ?? entrance.id;
        if (named !== undefined) propertyOfEntrance.set(named, propertyId);
      } catch (e) {
        if (!isFaciliooError(e, 'FORBIDDEN') && !isFaciliooError(e, 'NOT_FOUND')) throw e;
        unlisted.push(unit);
        continue;
      }
    }
    if (entranceId !== undefined) entranceOf.set(unit.id, entranceId);
    const list = byProperty.get(propertyId);
    if (list) list.push(unit);
    else unlisted.push(unit);
  }
  return { byProperty, unlisted, entranceOf };
}

/**
 * The account's own units in one property (see `accountUnits`), or undefined when the account has no such property: the
 * caller says so in its own words.
 */
export async function unitsInProperty(
  c: FaciliooClient,
  propertyId: number,
): Promise<UnitRead[] | undefined> {
  const properties = await c.properties.list();
  if (!properties.some((p) => p.id === propertyId)) return undefined;
  return (await accountUnits(c, properties)).byProperty.get(propertyId);
}
