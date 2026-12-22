import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type { FileRead, InquiryCategoryRead, InquiryRead, InquirySearchRequest } from '../types.js';
import { check, checkId, FileZ, WithIdZ } from '../validate.js';
import { prepareCreateInquiry, type CreateInquiryInput } from '../writes/inquiry.js';
import type { PlanOf } from '../writes/plan.js';

export class Inquiries {
  constructor(private readonly c: Ctx) {}

  list(): Promise<InquiryRead[]> {
    return listChecked(
      WithIdZ,
      'inquiry',
      (q) =>
        this.c.t.call('GET', '/api/inquiries', () =>
          this.c.api.GET('/api/inquiries', { params: { query: q } }),
        ),
      { label: '/api/inquiries' },
    );
  }

  search(query: InquirySearchRequest = {}): Promise<InquiryRead[]> {
    return listChecked(
      WithIdZ,
      'inquiry',
      (q) =>
        this.c.t.call('POST', '/api/inquiries/search', () =>
          this.c.api.POST('/api/inquiries/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/inquiries/search' },
    );
  }

  async get(id: number): Promise<InquiryRead> {
    checkId(id, 'inquiry id');
    const inquiry = await this.c.t.call('GET', '/api/inquiries/{id}', () =>
      this.c.api.GET('/api/inquiries/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, inquiry, 'inquiry');
    return inquiry;
  }

  async attachments(id: number): Promise<FileRead[]> {
    checkId(id, 'inquiry id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/inquiries/{id}/attachments', () =>
          this.c.api.GET('/api/inquiries/{id}/attachments', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/inquiries/{id}/attachments' },
    );
  }

  async responseAttachments(id: number): Promise<FileRead[]> {
    checkId(id, 'inquiry id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/inquiries/{id}/response-attachments', () =>
          this.c.api.GET('/api/inquiries/{id}/response-attachments', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/inquiries/{id}/response-attachments' },
    );
  }

  categories(): Promise<InquiryCategoryRead[]> {
    return listChecked(
      WithIdZ,
      'inquiry category',
      (q) =>
        this.c.t.call('GET', '/api/inquiry-categories', () =>
          this.c.api.GET('/api/inquiry-categories', { params: { query: q } }),
        ),
      { label: '/api/inquiry-categories' },
    );
  }

  /** Builds the plan for a new inquiry; sends nothing. */
  prepareCreate(input: CreateInquiryInput): Promise<PlanOf<'inquiry.create'>> {
    return prepareCreateInquiry(this.c, input);
  }
}
