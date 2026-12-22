import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type {
  FileRead,
  InquiryRead,
  ProcessFeedRead,
  ProcessFeedSearchRequest,
  ProcessRead,
  ProcessSearchRequest,
} from '../types.js';
import { check, checkId, FileZ, WithIdZ } from '../validate.js';
import type { PlanOf } from '../writes/plan.js';
import { prepareProcessReply, type ProcessReplyInput } from '../writes/reply.js';

export class Processes {
  constructor(private readonly c: Ctx) {}

  list(): Promise<ProcessRead[]> {
    return listChecked(
      WithIdZ,
      'process',
      (q) =>
        this.c.t.call('GET', '/api/processes', () =>
          this.c.api.GET('/api/processes', { params: { query: q } }),
        ),
      { label: '/api/processes' },
    );
  }

  search(query: ProcessSearchRequest = {}): Promise<ProcessRead[]> {
    return listChecked(
      WithIdZ,
      'process',
      (q) =>
        this.c.t.call('POST', '/api/processes/search', () =>
          this.c.api.POST('/api/processes/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/processes/search' },
    );
  }

  async get(id: number): Promise<ProcessRead> {
    checkId(id, 'process id');
    const process = await this.c.t.call('GET', '/api/processes/{id}', () =>
      this.c.api.GET('/api/processes/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, process, 'process');
    return process;
  }

  async feed(id: number): Promise<ProcessFeedRead[]> {
    checkId(id, 'process id');
    return listChecked(
      WithIdZ,
      'process feed entry',
      (q) =>
        this.c.t.call('GET', '/api/processes/{id}/feed', () =>
          this.c.api.GET('/api/processes/{id}/feed', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/processes/{id}/feed' },
    );
  }

  async files(id: number): Promise<FileRead[]> {
    checkId(id, 'process id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/processes/{id}/files', () =>
          this.c.api.GET('/api/processes/{id}/files', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/processes/{id}/files' },
    );
  }

  async inquiries(id: number): Promise<InquiryRead[]> {
    checkId(id, 'process id');
    return listChecked(
      WithIdZ,
      'inquiry',
      (q) =>
        this.c.t.call('GET', '/api/processes/{id}/inquiries', () =>
          this.c.api.GET('/api/processes/{id}/inquiries', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/processes/{id}/inquiries' },
    );
  }

  async feedEntry(id: number): Promise<ProcessFeedRead> {
    checkId(id, 'process feed entry id');
    const entry = await this.c.t.call('GET', '/api/process-feeds/{id}', () =>
      this.c.api.GET('/api/process-feeds/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, entry, 'process feed entry');
    return entry;
  }

  async feedAttachments(id: number): Promise<FileRead[]> {
    checkId(id, 'process feed entry id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/process-feeds/{id}/attachments', () =>
          this.c.api.GET('/api/process-feeds/{id}/attachments', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/process-feeds/{id}/attachments' },
    );
  }

  searchFeeds(query: ProcessFeedSearchRequest = {}): Promise<ProcessFeedRead[]> {
    return listChecked(
      WithIdZ,
      'process feed entry',
      (q) =>
        this.c.t.call('POST', '/api/process-feeds/search', () =>
          this.c.api.POST('/api/process-feeds/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/process-feeds/search' },
    );
  }

  /** Builds the plan for a reply in a process; sends nothing. */
  prepareReply(input: ProcessReplyInput): Promise<PlanOf<'process.reply'>> {
    return prepareProcessReply(this.c, input);
  }
}
