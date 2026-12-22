import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import { listAll } from '../paging.js';
import type {
  BankAccountRead,
  DetailedUnitRead,
  PropertyEmergencyContactRead,
  PropertyRead,
} from '../types.js';
import { check, checkId, PropertyZ, WithIdZ } from '../validate.js';

export class Properties {
  constructor(private readonly c: Ctx) {}

  list(): Promise<PropertyRead[]> {
    return listChecked(
      PropertyZ,
      'property',
      (q) =>
        this.c.t.call('GET', '/api/properties', () =>
          this.c.api.GET('/api/properties', { params: { query: q } }),
        ),
      { label: '/api/properties' },
    );
  }

  async get(id: number): Promise<PropertyRead> {
    checkId(id, 'property id');
    const property = await this.c.t.call('GET', '/api/properties/{id}', () =>
      this.c.api.GET('/api/properties/{id}', { params: { path: { id } } }),
    );
    check(PropertyZ, property, 'property');
    return property;
  }

  /**
   * All units of a property, with owner and tenant flags. The live portal that was checked answered 500 to this for an owner account, so
   * for an owner use `units.list()` (the account's own units) and `units.entrance(id)` to place a unit in a property.
   */
  async units(id: number): Promise<DetailedUnitRead[]> {
    checkId(id, 'property id');
    return listChecked(
      WithIdZ,
      'unit',
      (q) =>
        this.c.t.call('GET', '/api/properties/{id}/units', () =>
          this.c.api.GET('/api/properties/{id}/units', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/properties/{id}/units' },
    );
  }

  async bankAccounts(id: number): Promise<BankAccountRead[]> {
    checkId(id, 'property id');
    return listAll(
      (q) =>
        this.c.t.call('GET', '/api/properties/{id}/bank-account', () =>
          this.c.api.GET('/api/properties/{id}/bank-account', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/properties/{id}/bank-account' },
    );
  }

  /** The spec types propertyId as a string in this one search request. */
  async emergencyContacts(id: number): Promise<PropertyEmergencyContactRead[]> {
    checkId(id, 'property id');
    return listAll(
      (q) =>
        this.c.t.call('POST', '/api/property-emergency-contacts/search', () =>
          this.c.api.POST('/api/property-emergency-contacts/search', {
            params: { query: q },
            body: { propertyId: String(id) },
          }),
        ),
      { label: '/api/property-emergency-contacts/search' },
    );
  }
}
