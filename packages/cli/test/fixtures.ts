import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { onTestFinished } from 'vitest';
import { FakeApi, json, page } from '../../client/test/helpers.js';
import { createMcpServer } from '../src/mcp/server.js';
import type { Harness } from './harness.js';
import { configured, LIVE, seed } from './session-helpers.js';

/** The fields of a document record that the party filters of the search look at. */
export interface PartyFields {
  partyId?: number | null;
  propertyId?: number | null;
  unitId?: number | null;
  contractId?: number | null;
}

/**
 * What the portal's document search keeps of `records` for the party filters of `body`, as the API spec says them and as a live
 * portal answered: `partyId` keeps the documents assigned to that party; `isSharedForParty: true` keeps the documents assigned
 * to a party only (whichever party), with no property, no unit and no contract; `false` or absent applies no filter. Both
 * must match. The filter does not read the `isSharedForParty` field of a record: on a live portal that field is also true on
 * documents that have a property or a unit.
 */
export function keepByPartyFilters<T extends PartyFields>(
  records: readonly T[],
  body: { partyId?: number; isSharedForParty?: boolean },
): T[] {
  return records.filter(
    (d) =>
      (body.partyId === undefined || d.partyId === body.partyId) &&
      (body.isSharedForParty !== true ||
        (d.partyId != null && d.propertyId == null && d.unitId == null && d.contractId == null)),
  );
}

/** Document 901: on unit 201, and assigned to the account's own party, as the live records of the account's own party were. */
const D901 = {
  id: 11,
  fileId: 901,
  title: 'Einzelabrechnung',
  groupId: 1,
  date: '2026-05-02T00:00:00',
  unitId: 201,
  partyId: 55,
  isSharedForParty: true,
};

/** The documents of documentPortal() that are assigned to a party: 901 (on a unit as well) and the party-only 902, 903, 905. */
const ASSIGNED_TO_A_PARTY = [
  D901,
  {
    id: 12,
    fileId: 902,
    title: 'Rundschreiben',
    groupId: 1,
    date: '2026-12-15T23:00:00Z',
    partyId: 55,
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
  {
    id: 13,
    fileId: 903,
    title: 'Mietvertrag',
    groupId: 3,
    date: '2026-01-10T00:00:00',
    partyId: 55,
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
  {
    id: 15,
    fileId: 905,
    title: 'Beschlussvorlage',
    groupId: 3,
    date: '2026-02-20T00:00:00',
    partyId: 66,
    propertyId: null,
    unitId: null,
    contractId: null,
    isSharedForParty: true,
  },
];

/**
 * One property (101) with three units (201, 202, 203), three document groups (2 below 1, 3 apart), and six files:
 * - 900 on the property, and on unit 201 (found by both searches)
 * - 901 on unit 201 only; its record says `isSharedForParty: true` and names the account's own party (55), as the live records
 *   of that party did, but the search for `isSharedForParty: true` does not return it: that filter means a party only
 * - 902 and 903 assigned to the account's own party (55), to a party only, with no property, unit or contract
 * - 904 on the entrance 150 only: unit 201 and unit 203 are in entrance 150, unit 202 in the property's own entrance (101)
 * - 905 assigned to another party (66), to a party only. The account cannot get that party's record (`GET /api/parties/66`
 *   answers 404), as with the attendees of an owners' meeting. A search by `isSharedForParty: true` finds it, a search by
 *   the account's own `partyId` does not.
 *
 * The search answers the party filters as the portal does (see `keepByPartyFilters`): `isSharedForParty: true` means a party
 * only, `partyId` must match, `false` or absent is no filter.
 *
 * It answers like the live portal does for an owner account: `GET /api/properties/{id}/units` is HTTP 500, the account's
 * units are those of `GET /api/units`, and a unit's entrance (`GET /api/units/{id}/entrance`) names its property.
 *
 * The dates are not in the order the files arrive in: 902 is the newest.
 */
export function documentPortal(): FakeApi {
  return (
    new FakeApi()
      .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
      .on('GET', '/api/parties/myself', { id: 55 })
      .on('GET', '/api/parties/66', json(404)) // the party of 905: the account cannot get its record
      .on('GET', '/api/properties', page([{ id: 101, tenantId: 9, name: 'Musterhaus' }]))
      // The units of a property answer 500 for an owner account on the live portal, so nothing may ask for them.
      .on('GET', /^\/api\/properties\/\d+\/units$/, json(500))
      .on(
        'GET',
        '/api/units',
        page([
          { id: 201, number: '12', entranceId: 150 },
          { id: 202, number: '13', entranceId: 101 },
          { id: 203, number: '14', entranceId: 150 },
        ]),
      )
      .on('GET', /^\/api\/units\/(201|203)\/entrance$/, {
        id: 150,
        propertyId: 101,
        isProperty: false,
      })
      .on(
        'GET',
        '/api/document-groups',
        page([
          { id: 1, name: 'Abrechnungen' },
          { id: 2, name: 'Wirtschaftspläne', parentId: 1 },
          { id: 3, name: 'Sonstiges' },
        ]),
      )
      .on('POST', '/api/documents/search', (_req, body) => {
        const b = body as {
          propertyId?: number;
          unitId?: number;
          entranceId?: number;
          partyId?: number;
          isSharedForParty?: boolean;
        };
        if (b.propertyId === 101) {
          return Response.json(
            page([
              { id: 10, fileId: 900, title: 'WP 2027', groupId: 2, date: '2026-11-30T00:00:00' },
            ]),
          );
        }
        if (b.entranceId === 150) {
          return Response.json(
            page([
              {
                id: 14,
                fileId: 904,
                title: 'Hausordnung',
                groupId: 3,
                date: '2026-03-01T00:00:00',
              },
            ]),
          );
        }
        if (b.unitId === 201) {
          return Response.json(page([{ id: 10, fileId: 900, title: 'WP 2027', groupId: 2 }, D901]));
        }
        if (b.partyId !== undefined || b.isSharedForParty === true) {
          return Response.json(page(keepByPartyFilters(ASSIGNED_TO_A_PARTY, b)));
        }
        return Response.json(page([]));
      })
  );
}

/**
 * A profile with a live session, written the way `facilioo login` writes it (config file, tokens bound to the portal),
 * so the format is the one of session-helpers.ts and not a copy of it.
 */
export async function seedLogin(h: Harness): Promise<void> {
  configured(h);
  await seed(h, { tokens: LIVE });
}

/** A portal on which every write of the CLI and the MCP server succeeds. */
export function writePortal(): FakeApi {
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
    .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: 'Musterhaus' })
    .on(
      'POST',
      '/api/parties/search',
      page([{ id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 }]),
    )
    .on('GET', /^\/api\/properties\/\d+\/units$/, json(500)) // as on the live portal, for an owner account
    .on('GET', '/api/units', page([{ id: 201, number: '12', entranceId: 101 }]))
    .on(
      'GET',
      '/api/file-types',
      page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
    )
    .on('POST', '/api/files', { id: 501 })
    .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501' })
    .on('PUT', '/upload/501', () => new Response(null, { status: 200 }))
    .on('POST', '/api/inquiries', (_req, body) => json(200, { id: 700, ...(body as object) }))
    .on('PUT', '/api/inquiries/700/attachments/501', page([]))
    .on('GET', '/api/inquiries/700', { id: 700, subject: 'Wasserfleck', report: 'Decke im Bad' })
    .on('GET', '/api/processes/40', { id: 40, subject: 'Heizung', isFinished: false })
    .on('POST', '/api/process-feeds', { id: 80, processId: 40, text: 'Danke!' })
    .on('PUT', '/api/process-feeds/80/attachments/501', page([]))
    .on('GET', '/api/process-feeds/80', { id: 80, processId: 40, text: 'Danke!' })
    .on('GET', '/api/conferences/30', {
      id: 30,
      title: 'ETV 2027',
      date: '2027-03-01T18:00:00Z',
      completed: false,
    })
    .on('GET', '/api/conferences/30/attendances/55', json(404))
    .on('PUT', '/api/conferences/30/attendances/55', { id: 1, type: 1 })
    .on(
      'GET',
      '/api/conferences/30/resolutions',
      page([{ id: 61, number: 3, title: 'Dachsanierung' }]),
    )
    .on(
      'GET',
      '/api/resolutions/61/voting-sessions',
      page([{ id: 91, startedAt: '2027-03-01T18:30:00Z' }]),
    )
    .on(
      'GET',
      '/api/conferences/30/resolution-options',
      page([{ id: 71, resolutionId: 61, name: 'Angebot A' }]),
    )
    .on('POST', '/api/conference-votes', { id: 95, decision: 1, type: 2 })
    .on('GET', '/api/conference-votes/95', { id: 95, decision: 1, type: 2 });
}

/**
 * What the live portal does with a notice search: HTTP 500 whenever `changedSince` is set (design 2.7), otherwise the notices.
 * Use it as the reply of `POST /api/notices/search`.
 */
export function noticeSearch(notices: object[]) {
  return (_req: Request, body: unknown): Response =>
    typeof body === 'object' && body !== null && 'changedSince' in body
      ? json(500)
      : json(200, page(notices));
}

/** Calls that could change something on the portal (everything except GETs and searches). */
export function portalWrites(fake: FakeApi) {
  return fake.calls.filter((c) => c.method !== 'GET' && !c.url.pathname.endsWith('/search'));
}

/** An MCP client connected in memory to a server that uses the harness's deps. */
export async function connectMcp(h: Harness, profile?: string): Promise<Client> {
  const server = createMcpServer(h.deps, profile);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  onTestFinished(async () => {
    await client.close();
  });
  return client;
}

export function toolText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? '').join('');
}

/** Parsed tool output; `any` keeps the assertions in tests short. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toolJson(result: unknown): any {
  return JSON.parse(toolText(result));
}
