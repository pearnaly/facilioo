import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Pub from '../src/index.js';
import { ATTENDANCE } from '../src/writes/lookups.js';

/**
 * Every type the index exports and no value. Removing one from `src/index.ts` makes this alias, and so
 * `npm run typecheck`, fail. package.test.ts checks that no exported type is missing from this list.
 */
export type PublicTypes = [
  Pub.AccountRead,
  Pub.Attachment,
  Pub.AttendanceChoice,
  Pub.AttendanceInput,
  Pub.AttendanceRead,
  Pub.AuthManager,
  Pub.AuthState,
  Pub.BankAccountRead,
  Pub.ConferenceRead,
  Pub.ConferenceSearchRequest,
  Pub.ConferenceVoteRead,
  Pub.ConferenceVoteWrite,
  Pub.ConsumptionMeterRead,
  Pub.ConsumptionReadingDate,
  Pub.ConsumptionReadingRead,
  Pub.ConsumptionReadingSearchRequest,
  Pub.CreateInquiryInput,
  Pub.Credentials,
  Pub.DetailedUnitRead,
  Pub.DocumentGroupRead,
  Pub.DocumentRead,
  Pub.DocumentSearchRequest,
  Pub.DownloadOptions,
  Pub.DownloadedFile,
  Pub.EntranceRead,
  Pub.ErrorCode,
  Pub.ErrorInfo,
  Pub.FaciliooClientOptions,
  Pub.FaciliooErrorDetails,
  Pub.FileAttachmentRead,
  Pub.FileInput,
  Pub.FileRead,
  Pub.FileTypeRead,
  Pub.InquiryCategoryRead,
  Pub.InquiryRead,
  Pub.InquirySearchRequest,
  Pub.InquiryWrite,
  Pub.LoginResult,
  Pub.NoticeRead,
  Pub.NoticeSearchRequest,
  Pub.Page<unknown>,
  Pub.PageFn<unknown>,
  Pub.PageQuery,
  Pub.PagingOptions,
  Pub.PartyRead,
  Pub.PartySearchRequest,
  Pub.PlanOf<'inquiry.create'>,
  Pub.PlanView,
  Pub.PlannedRequest,
  Pub.ProcessFeedRead,
  Pub.ProcessFeedSearchRequest,
  Pub.ProcessFeedWrite,
  Pub.ProcessRead,
  Pub.ProcessReplyInput,
  Pub.ProcessSearchRequest,
  Pub.PropertyEmergencyContactRead,
  Pub.PropertyRead,
  Pub.ReauthenticateHook,
  Pub.ResolutionOptionRead,
  Pub.ResolutionRead,
  Pub.ResolutionSearchRequest,
  Pub.Schemas,
  Pub.SetAttendanceRequest,
  Pub.StoredTokens,
  Pub.TokenStore,
  Pub.TopicRead,
  Pub.UnitRead,
  Pub.VoteChoice,
  Pub.VoteInput,
  Pub.VotingSessionRead,
  Pub.WorkOrderAppointmentRequestRead,
  Pub.WorkOrderAppointmentRequestSearchRequest,
  Pub.WriteDone,
  Pub.WriteKind,
  Pub.WriteNotSent,
  Pub.WritePlan,
  Pub.WriteResult,
  Pub.WriteState,
  Pub.WriteUnknown,
  Pub.components,
  Pub.paths,
];

describe('type surface', () => {
  it('hands the bytes of a download to Blob and crypto.subtle without a cast', async () => {
    const file: Pub.DownloadedFile = {
      fileId: 1,
      filename: 'a.pdf',
      contentType: 'application/pdf',
      typeId: 1,
      bytes: new Uint8Array([1, 2, 3]),
    };
    expectTypeOf(file.typeId).toEqualTypeOf<number | null>();
    expectTypeOf(file.bytes).toEqualTypeOf<Uint8Array<ArrayBuffer>>();
    const blob = new Blob([file.bytes]);
    const digest = await crypto.subtle.digest('SHA-256', file.bytes);
    expect(blob.size).toBe(3);
    expect(digest.byteLength).toBe(32);
  });

  it('spells out AttendanceChoice and keeps it equal to the keys of ATTENDANCE', () => {
    expectTypeOf<Pub.AttendanceChoice>().toEqualTypeOf<
      'online' | 'onsite' | 'represented' | 'none'
    >();
    expectTypeOf<Pub.AttendanceChoice>().toEqualTypeOf<keyof typeof ATTENDANCE>();
    expect(Object.keys(ATTENDANCE).sort()).toEqual(['none', 'online', 'onsite', 'represented']);
  });
});
