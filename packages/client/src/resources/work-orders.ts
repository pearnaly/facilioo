import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type {
  WorkOrderAppointmentRequestRead,
  WorkOrderAppointmentRequestSearchRequest,
} from '../types.js';
import { WithIdZ } from '../validate.js';

export class WorkOrders {
  constructor(private readonly c: Ctx) {}

  appointments(): Promise<WorkOrderAppointmentRequestRead[]> {
    return listChecked(
      WithIdZ,
      'appointment request',
      (q) =>
        this.c.t.call('GET', '/api/work-order-appointment-requests', () =>
          this.c.api.GET('/api/work-order-appointment-requests', { params: { query: q } }),
        ),
      { label: '/api/work-order-appointment-requests' },
    );
  }

  searchAppointments(
    query: WorkOrderAppointmentRequestSearchRequest = {},
  ): Promise<WorkOrderAppointmentRequestRead[]> {
    return listChecked(
      WithIdZ,
      'appointment request',
      (q) =>
        this.c.t.call('POST', '/api/work-order-appointment-requests/search', () =>
          this.c.api.POST('/api/work-order-appointment-requests/search', {
            params: { query: q },
            body: query,
          }),
        ),
      { label: '/api/work-order-appointment-requests/search' },
    );
  }
}
