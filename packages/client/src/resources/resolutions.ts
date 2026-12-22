import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type {
  FileRead,
  ResolutionRead,
  ResolutionSearchRequest,
  VotingSessionRead,
} from '../types.js';
import { check, checkId, FileZ, VotingSessionZ, WithIdZ } from '../validate.js';

export class Resolutions {
  constructor(private readonly c: Ctx) {}

  list(): Promise<ResolutionRead[]> {
    return listChecked(
      WithIdZ,
      'resolution',
      (q) =>
        this.c.t.call('GET', '/api/resolutions', () =>
          this.c.api.GET('/api/resolutions', { params: { query: q } }),
        ),
      { label: '/api/resolutions' },
    );
  }

  search(query: ResolutionSearchRequest = {}): Promise<ResolutionRead[]> {
    return listChecked(
      WithIdZ,
      'resolution',
      (q) =>
        this.c.t.call('POST', '/api/resolutions/search', () =>
          this.c.api.POST('/api/resolutions/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/resolutions/search' },
    );
  }

  async get(id: number): Promise<ResolutionRead> {
    checkId(id, 'resolution id');
    const resolution = await this.c.t.call('GET', '/api/resolutions/{id}', () =>
      this.c.api.GET('/api/resolutions/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, resolution, 'resolution');
    return resolution;
  }

  async attachments(id: number): Promise<FileRead[]> {
    checkId(id, 'resolution id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/resolutions/{id}/attachments', () =>
          this.c.api.GET('/api/resolutions/{id}/attachments', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/resolutions/{id}/attachments' },
    );
  }

  async votingSessions(id: number): Promise<VotingSessionRead[]> {
    checkId(id, 'resolution id');
    return listChecked(
      VotingSessionZ,
      'voting session',
      (q) =>
        this.c.t.call('GET', '/api/resolutions/{id}/voting-sessions', () =>
          this.c.api.GET('/api/resolutions/{id}/voting-sessions', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/resolutions/{id}/voting-sessions' },
    );
  }
}
