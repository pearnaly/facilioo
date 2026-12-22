import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type { PartyRead, PartySearchRequest } from '../types.js';
import { check, PartyZ } from '../validate.js';

export class Parties {
  constructor(private readonly c: Ctx) {}

  async myself(): Promise<PartyRead> {
    const party = await this.c.t.call('GET', '/api/parties/myself', () =>
      this.c.api.GET('/api/parties/myself'),
    );
    check(PartyZ, party, 'party');
    return party;
  }

  search(query: PartySearchRequest = {}): Promise<PartyRead[]> {
    return listChecked(
      PartyZ,
      'party',
      (q) =>
        this.c.t.call('POST', '/api/parties/search', () =>
          this.c.api.POST('/api/parties/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/parties/search' },
    );
  }
}
