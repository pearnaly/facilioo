import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type { FileRead, NoticeRead, NoticeSearchRequest } from '../types.js';
import { check, checkId, FileZ, WithIdZ } from '../validate.js';

export class Notices {
  constructor(private readonly c: Ctx) {}

  list(): Promise<NoticeRead[]> {
    return listChecked(
      WithIdZ,
      'notice',
      (q) =>
        this.c.t.call('GET', '/api/notices', () =>
          this.c.api.GET('/api/notices', { params: { query: q } }),
        ),
      { label: '/api/notices' },
    );
  }

  /**
   * Searches the notices. `changedSince` is answered with HTTP 500 on at least one live portal (for any date format; a
   * search with no filter or with `searchTerm` answers). To find what changed, search without it and compare
   * `created` and `lastModified` yourself.
   */
  search(query: NoticeSearchRequest = {}): Promise<NoticeRead[]> {
    return listChecked(
      WithIdZ,
      'notice',
      (q) =>
        this.c.t.call('POST', '/api/notices/search', () =>
          this.c.api.POST('/api/notices/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/notices/search' },
    );
  }

  async get(id: number): Promise<NoticeRead> {
    checkId(id, 'notice id');
    const notice = await this.c.t.call('GET', '/api/notices/{id}', () =>
      this.c.api.GET('/api/notices/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, notice, 'notice');
    return notice;
  }

  async files(id: number): Promise<FileRead[]> {
    checkId(id, 'notice id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/notices/{id}/files', () =>
          this.c.api.GET('/api/notices/{id}/files', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/notices/{id}/files' },
    );
  }
}
