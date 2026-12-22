import { accountUnits } from '../account-units.js';
import { day } from '../output.js';
import type {
  DocumentGroupRead,
  DocumentRead,
  FaciliooClient,
  PropertyRead,
} from '@pearnaly/facilioo';

export interface GroupStep {
  id: number;
  name: string;
}

export interface CollectedDocument {
  doc: DocumentRead;
  /**
   * The property whose search found the document (not the one the record names); undefined for documents assigned to a party
   * and for documents of a unit whose property is not listed.
   */
  property: PropertyRead | undefined;
  /**
   * The account's unit the document belongs to: the document's own `unitId` when that is one of the account's units,
   * otherwise the unit whose search found it, otherwise undefined (documents of a property, of an entrance, or assigned
   * to a party). It does not depend on which search found the document first.
   */
  unitId: number | undefined;
  /** root group first */
  groupPath: GroupStep[];
}

/**
 * What a document is dated, as the portal wrote it (a timestamp, or null or undefined for none): its own date, else when it
 * was created. The one place that decides this, for sorting, for the displays (`day()`, `onDay()`) and for file names.
 *
 * A date that is there but cannot be read as a day stays what it is, so a display shows no day for it and never one that
 * is not the document's. `needsReadableDay` is for a name, which wants a day whenever the document has one: then such a
 * date counts as none, and the creation date takes its place.
 */
export function documentDate(
  d: CollectedDocument,
  opts: { needsReadableDay?: boolean } = {},
): string | null | undefined {
  const own = d.doc.date;
  if (opts.needsReadableDay ? day(own) !== '' : own !== null && own !== undefined) return own;
  return d.doc.created;
}

export interface Collected {
  documents: CollectedDocument[];
  properties: PropertyRead[];
  groups: DocumentGroupRead[];
  /** What a filter named that the account does not have (nothing was searched for it); the command turns it into an error. */
  unmatched: { propertyId?: number; unitId?: number };
}

export interface CollectFilter {
  changedSince?: string;
  propertyId?: number;
  unitId?: number;
}

export function indexGroups(groups: DocumentGroupRead[]): Map<number, DocumentGroupRead> {
  return new Map(groups.map((g) => [g.id, g]));
}

/** `byId` is `indexGroups(groups)`; pass it when many paths are made from the same groups. */
export function groupPathOf(
  groups: DocumentGroupRead[],
  groupId: number | null | undefined,
  byId: ReadonlyMap<number, DocumentGroupRead> = indexGroups(groups),
): GroupStep[] {
  const path: GroupStep[] = [];
  const seen = new Set<number>();
  let id = groupId ?? undefined;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const group = byId.get(id);
    if (!group) {
      path.unshift({ id, name: `group-${id}` });
      break;
    }
    path.unshift({ id: group.id, name: group.name?.trim() || `group-${group.id}` });
    id = group.parentId ?? undefined;
  }
  return path;
}

/**
 * Every document the account can see, de-duplicated by file id (the first record of a file is the one that is kept).
 * `known.properties` is the list of properties when the caller has asked for it already: it is then not asked for again.
 *
 * The account's own units come from `GET /api/units`, each placed in a property (account-units.ts); the units of a property
 * are never asked for (the portal answers 500 to that, design 2.7).
 *
 * For each property: a search by `propertyId`, which matches that property only and not its entrances, so each distinct
 * `entranceId` of its units that is not the property's own id is searched too (attributed to the property, with no unit);
 * then a search by `unitId` for each of its units, because some documents hang only on the unit. Units whose property is not
 * listed are searched by `unitId` alone, with no property. Last, for the whole account, the documents assigned to a party
 * rather than to a property or a unit: to the account's own party, or to another one whose record the account cannot get (the
 * attendees of an owners' meeting, say), so the search names no party (design 2.7). A `unitId` filter searches that unit alone
 * and a `propertyId` filter that property alone; neither searches what is assigned to a party.
 */
export async function collectDocuments(
  c: FaciliooClient,
  filter: CollectFilter = {},
  known: { properties?: PropertyRead[] } = {},
): Promise<Collected> {
  const wholeAccount = filter.propertyId === undefined && filter.unitId === undefined;
  const [properties, groups] = await Promise.all([
    known.properties ?? c.properties.list(),
    c.documents.groups(),
  ]);
  const groupsById = indexGroups(groups);
  const since = filter.changedSince ? { changedSince: filter.changedSince } : {};
  const searched = properties.filter(
    (p) => filter.propertyId === undefined || p.id === filter.propertyId,
  );

  // The units first: whether a document's own unit is one of the account's must be known before any search is read.
  const { byProperty, unlisted, entranceOf } = await accountUnits(c, properties);
  const ownUnits = new Set([...byProperty.values(), unlisted].flat().map((u) => u.id));

  const byFile = new Map<number, CollectedDocument>();
  const add = (docs: DocumentRead[], property: PropertyRead | undefined, foundViaUnit?: number) => {
    for (const doc of docs) {
      if (doc.deleted) continue;
      const own =
        doc.unitId !== null && doc.unitId !== undefined && ownUnits.has(doc.unitId)
          ? doc.unitId
          : undefined;
      const unitId = own ?? foundViaUnit;
      const known = byFile.get(doc.fileId);
      if (known) {
        // A later hit may know the unit that an earlier one did not.
        known.unitId ??= unitId;
        continue;
      }
      byFile.set(doc.fileId, {
        doc,
        property,
        unitId,
        groupPath: groupPathOf(groups, doc.groupId, groupsById),
      });
    }
  };

  let unitFound = false;
  for (const property of searched) {
    const units = byProperty.get(property.id) ?? [];
    if (filter.unitId === undefined) {
      add(await c.documents.search({ propertyId: property.id, ...since }), property);
      const entrances = new Set(
        units
          .map((u) => entranceOf.get(u.id))
          .filter((e): e is number => e !== undefined && e !== property.id),
      );
      for (const entranceId of entrances)
        add(await c.documents.search({ entranceId, ...since }), property);
    }
    for (const unit of units) {
      if (filter.unitId !== undefined && unit.id !== filter.unitId) continue;
      unitFound = true;
      add(await c.documents.search({ unitId: unit.id, ...since }), property, unit.id);
    }
  }
  // A property filter is about that property alone; otherwise the units that no listed property has are searched too.
  if (filter.propertyId === undefined) {
    for (const unit of unlisted) {
      if (filter.unitId !== undefined && unit.id !== filter.unitId) continue;
      unitFound = true;
      add(await c.documents.search({ unitId: unit.id, ...since }), undefined, unit.id);
    }
  }
  if (wholeAccount) add(await c.documents.search({ isSharedForParty: true, ...since }), undefined);

  const unmatched: Collected['unmatched'] = {};
  if (filter.propertyId !== undefined && searched.length === 0)
    unmatched.propertyId = filter.propertyId;
  if (filter.unitId !== undefined && !unitFound) unmatched.unitId = filter.unitId;
  return { documents: [...byFile.values()], properties, groups, unmatched };
}
