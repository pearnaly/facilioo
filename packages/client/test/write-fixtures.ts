import { expect } from 'vitest';
import type { WriteResult, WriteState } from '../src/writes/plan.js';
import { FakeApi, page } from './helpers.js';

// Test-only fixtures shared by the tests of the writes.

export const NOW = '2026-12-20T12:00:00.000Z';

/** A portal that knows the logged-in account and its party, and the file types. */
export function base() {
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
    .on(
      'GET',
      '/api/file-types',
      page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
    );
}

/** Narrows a result to one state, failing the test when it is another. */
export function inState<S extends WriteState>(
  result: WriteResult,
  state: S,
): Extract<WriteResult, { state: S }> {
  expect(result.state).toBe(state);
  return result as Extract<WriteResult, { state: S }>;
}

export function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('expected at least one item');
  return item;
}

export const dropped = () => {
  throw new TypeError('socket hang up');
};

/** A voting session that is open for votes, and takes yes, no and abstain. */
export const openSession = (id: number, flags: object = {}) => ({
  id,
  resolutionId: 61,
  startedAt: '2027-03-01T18:30:00Z',
  votingEndedAt: null,
  endedAt: null,
  isRegularVotingSession: true,
  isOptionVotingSession: false,
  ...flags,
});
/** An open voting session for option votes. */
export const optionSession = (id: number, flags: object = {}) =>
  openSession(id, { isRegularVotingSession: false, isOptionVotingSession: true, ...flags });
export const closedSession = (id: number) =>
  openSession(id, { votingEndedAt: '2027-03-01T18:10:00Z' });

/** Every call that writes: not a GET, and not a POST to a search endpoint (those only read). Preparing a plan makes none. */
export const writesOf = (fake: FakeApi) =>
  fake.calls.filter((c) => c.method !== 'GET' && !c.url.pathname.endsWith('/search'));
export const lines = (fake: FakeApi) => writesOf(fake).map((c) => `${c.method} ${c.url.pathname}`);
