import type { components } from './generated/schema.js';

export type Schemas = components['schemas'];

export type AccountRead = Schemas['AccountRead'];
export type PartyRead = Schemas['PartyRead'];
export type PropertyRead = Schemas['PropertyRead'];
export type DetailedUnitRead = Schemas['DetailedUnitRead'];
export type UnitRead = Schemas['UnitRead'];
export type EntranceRead = Schemas['EntranceRead'];
export type BankAccountRead = Schemas['BankAccountRead'];
export type PropertyEmergencyContactRead = Schemas['PropertyEmergencyContactRead'];
export type DocumentGroupRead = Schemas['DocumentGroupRead'];
export type DocumentRead = Schemas['DocumentRead'];
export type FileRead = Schemas['FileRead'];
export type FileTypeRead = Schemas['FileTypeRead'];
export type FileAttachmentRead = Schemas['FileAttachmentRead'];
export type NoticeRead = Schemas['NoticeRead'];
export type ProcessRead = Schemas['ProcessRead'];
export type ProcessFeedRead = Schemas['ProcessFeedRead'];
export type InquiryRead = Schemas['InquiryRead'];
export type InquiryCategoryRead = Schemas['InquiryCategoryRead'];
export type ConferenceRead = Schemas['ConferenceRead'];
export type TopicRead = Schemas['TopicRead'];
export type ResolutionRead = Schemas['ResolutionRead'];
export type ResolutionOptionRead = Schemas['ResolutionOptionRead'];
export type AttendanceRead = Schemas['AttendanceRead'];
export type VotingSessionRead = Schemas['VotingSessionRead'];
export type ConferenceVoteRead = Schemas['ConferenceVoteRead'];
export type ConsumptionMeterRead = Schemas['ConsumptionMeterRead'];
export type ConsumptionReadingRead = Schemas['ConsumptionReadingRead'];
export type ConsumptionReadingDate = Schemas['ConsumptionReadingDate'];
export type WorkOrderAppointmentRequestRead = Schemas['WorkOrderAppointmentRequestRead'];

export type PartySearchRequest = Schemas['PartySearchRequest'];
export type DocumentSearchRequest = Schemas['DocumentSearchRequest'];
export type NoticeSearchRequest = Schemas['NoticeSearchRequest'];
export type ProcessSearchRequest = Schemas['ProcessSearchRequest'];
export type ProcessFeedSearchRequest = Schemas['ProcessFeedSearchRequest'];
export type InquirySearchRequest = Schemas['InquirySearchRequest'];
export type ConferenceSearchRequest = Schemas['ConferenceSearchRequest'];
export type ResolutionSearchRequest = Schemas['ResolutionSearchRequest'];
export type ConsumptionReadingSearchRequest = Schemas['ConsumptionReadingSearchRequest'];
export type WorkOrderAppointmentRequestSearchRequest =
  Schemas['WorkOrderAppointmentRequestSearchRequest'];

export type InquiryWrite = Schemas['InquiryWrite'];
export type ProcessFeedWrite = Schemas['ProcessFeedWrite'];
export type SetAttendanceRequest = Schemas['SetAttendanceRequest'];
export type ConferenceVoteWrite = Schemas['ConferenceVoteWrite'];

/** One page of a facilioo list response (`PaginatedListOf...`). */
export interface Page<T> {
  items: T[];
  pageNumber: number;
  pageSize: number;
  totalPages: number;
  totalCount: number;
  hasPreviousPage: boolean;
  hasNextPage: boolean;
}
