import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import { listAll } from '../paging.js';
import type {
  ConsumptionMeterRead,
  ConsumptionReadingDate,
  ConsumptionReadingRead,
  ConsumptionReadingSearchRequest,
} from '../types.js';
import { checkId, WithIdZ } from '../validate.js';

export class Consumptions {
  constructor(private readonly c: Ctx) {}

  meters(): Promise<ConsumptionMeterRead[]> {
    return listChecked(
      WithIdZ,
      'consumption meter',
      (q) =>
        this.c.t.call('GET', '/api/consumption-meters', () =>
          this.c.api.GET('/api/consumption-meters', { params: { query: q } }),
        ),
      { label: '/api/consumption-meters' },
    );
  }

  async meterReadings(id: number): Promise<ConsumptionReadingRead[]> {
    checkId(id, 'meter id');
    return listChecked(
      WithIdZ,
      'consumption reading',
      (q) =>
        this.c.t.call('GET', '/api/consumption-meters/{id}/readings', () =>
          this.c.api.GET('/api/consumption-meters/{id}/readings', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/consumption-meters/{id}/readings' },
    );
  }

  readings(query: ConsumptionReadingSearchRequest = {}): Promise<ConsumptionReadingRead[]> {
    return listChecked(
      WithIdZ,
      'consumption reading',
      (q) =>
        this.c.t.call('POST', '/api/consumption-readings/search', () =>
          this.c.api.POST('/api/consumption-readings/search', {
            params: { query: q },
            body: query,
          }),
        ),
      { label: '/api/consumption-readings/search' },
    );
  }

  /** Month, year and number of readings; these items have no id, so there is nothing to check but the page. */
  readingDates(): Promise<ConsumptionReadingDate[]> {
    return listAll(
      (q) =>
        this.c.t.call('GET', '/api/consumption-reading-dates', () =>
          this.c.api.GET('/api/consumption-reading-dates', { params: { query: q } }),
        ),
      { label: '/api/consumption-reading-dates' },
    );
  }
}
