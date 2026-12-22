import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type { EntranceRead, UnitRead } from '../types.js';
import { check, checkId, EntranceZ, WithIdZ } from '../validate.js';

export class Units {
  constructor(private readonly c: Ctx) {}

  list(): Promise<UnitRead[]> {
    return listChecked(
      WithIdZ,
      'unit',
      (q) =>
        this.c.t.call('GET', '/api/units', () =>
          this.c.api.GET('/api/units', { params: { query: q } }),
        ),
      { label: '/api/units' },
    );
  }

  async get(id: number): Promise<UnitRead> {
    checkId(id, 'unit id');
    return this.c.t.call('GET', '/api/units/{id}', () =>
      this.c.api.GET('/api/units/{id}', { params: { path: { id } } }),
    );
  }

  /**
   * The entrance a unit is in, with the property that the entrance belongs to (`propertyId`). A unit in the property's
   * own entrance has the property's id as its `entranceId`; for any other unit, this is how it is placed in a property.
   * It answers for an owner account.
   */
  async entrance(id: number): Promise<EntranceRead> {
    checkId(id, 'unit id');
    const entrance = await this.c.t.call('GET', '/api/units/{id}/entrance', () =>
      this.c.api.GET('/api/units/{id}/entrance', { params: { path: { id } } }),
    );
    check(EntranceZ, entrance, 'entrance');
    return entrance;
  }
}
