import type { Ctx } from '../context.js';
import { listChecked } from '../list-checked.js';
import type {
  AttendanceRead,
  ConferenceRead,
  ConferenceSearchRequest,
  ConferenceVoteRead,
  FileAttachmentRead,
  ResolutionOptionRead,
  ResolutionRead,
  TopicRead,
} from '../types.js';
import { check, checkId, FileZ, WithIdZ } from '../validate.js';
import {
  prepareAttendance as prepareAttendanceWrite,
  type AttendanceInput,
} from '../writes/attendance.js';
import type { PlanOf } from '../writes/plan.js';
import { prepareVote as prepareVoteWrite, type VoteInput } from '../writes/vote.js';

export class Conferences {
  constructor(private readonly c: Ctx) {}

  list(): Promise<ConferenceRead[]> {
    return listChecked(
      WithIdZ,
      'conference',
      (q) =>
        this.c.t.call('GET', '/api/conferences', () =>
          this.c.api.GET('/api/conferences', { params: { query: q } }),
        ),
      { label: '/api/conferences' },
    );
  }

  search(query: ConferenceSearchRequest = {}): Promise<ConferenceRead[]> {
    return listChecked(
      WithIdZ,
      'conference',
      (q) =>
        this.c.t.call('POST', '/api/conferences/search', () =>
          this.c.api.POST('/api/conferences/search', { params: { query: q }, body: query }),
        ),
      { label: '/api/conferences/search' },
    );
  }

  async get(id: number): Promise<ConferenceRead> {
    checkId(id, 'conference id');
    const conference = await this.c.t.call('GET', '/api/conferences/{id}', () =>
      this.c.api.GET('/api/conferences/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, conference, 'conference');
    return conference;
  }

  async topics(id: number): Promise<TopicRead[]> {
    checkId(id, 'conference id');
    return listChecked(
      WithIdZ,
      'topic',
      (q) =>
        this.c.t.call('GET', '/api/conferences/{id}/topics', () =>
          this.c.api.GET('/api/conferences/{id}/topics', { params: { path: { id }, query: q } }),
        ),
      { label: '/api/conferences/{id}/topics' },
    );
  }

  async resolutions(id: number): Promise<ResolutionRead[]> {
    checkId(id, 'conference id');
    return listChecked(
      WithIdZ,
      'resolution',
      (q) =>
        this.c.t.call('GET', '/api/conferences/{id}/resolutions', () =>
          this.c.api.GET('/api/conferences/{id}/resolutions', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/conferences/{id}/resolutions' },
    );
  }

  async resolutionOptions(id: number): Promise<ResolutionOptionRead[]> {
    checkId(id, 'conference id');
    return listChecked(
      WithIdZ,
      'resolution option',
      (q) =>
        this.c.t.call('GET', '/api/conferences/{id}/resolution-options', () =>
          this.c.api.GET('/api/conferences/{id}/resolution-options', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/conferences/{id}/resolution-options' },
    );
  }

  async attachments(id: number): Promise<FileAttachmentRead[]> {
    checkId(id, 'conference id');
    return listChecked(
      FileZ,
      'file',
      (q) =>
        this.c.t.call('GET', '/api/conferences/{id}/attachments', () =>
          this.c.api.GET('/api/conferences/{id}/attachments', {
            params: { path: { id }, query: q },
          }),
        ),
      { label: '/api/conferences/{id}/attachments' },
    );
  }

  async attendance(id: number, ownerId: number): Promise<AttendanceRead> {
    checkId(id, 'conference id');
    checkId(ownerId, 'owner id');
    const attendance = await this.c.t.call(
      'GET',
      '/api/conferences/{id}/attendances/{ownerId}',
      () =>
        this.c.api.GET('/api/conferences/{id}/attendances/{ownerId}', {
          params: { path: { id, ownerId } },
        }),
    );
    check(WithIdZ, attendance, 'attendance');
    return attendance;
  }

  async getVote(id: number): Promise<ConferenceVoteRead> {
    checkId(id, 'vote id');
    const vote = await this.c.t.call('GET', '/api/conference-votes/{id}', () =>
      this.c.api.GET('/api/conference-votes/{id}', { params: { path: { id } } }),
    );
    check(WithIdZ, vote, 'conference vote');
    return vote;
  }

  /** Builds the plan for setting the own attendance; sends nothing. */
  prepareAttendance(input: AttendanceInput): Promise<PlanOf<'conference.attendance'>> {
    return prepareAttendanceWrite(this.c, input);
  }

  /** Builds the plan for a vote; sends nothing. */
  prepareVote(input: VoteInput): Promise<PlanOf<'conference.vote'>> {
    return prepareVoteWrite(this.c, input);
  }
}
