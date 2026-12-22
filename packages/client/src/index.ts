export { FaciliooClient, type FaciliooClientOptions } from './client.js';
export {
  FaciliooError,
  isFaciliooError,
  type ErrorCode,
  type FaciliooErrorDetails,
} from './errors.js';
export { MemoryTokenStore, type StoredTokens, type TokenStore } from './tokens.js';
export type {
  AuthManager,
  AuthState,
  Credentials,
  LoginResult,
  ReauthenticateHook,
} from './auth.js';
export { API_VERSION, DEFAULT_BASE_URL } from './http.js';
export {
  listAll,
  PAGE_SIZE,
  paginate,
  type PageFn,
  type PageQuery,
  type PagingOptions,
} from './paging.js';
export type * from './types.js';
export {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  type DownloadedFile,
  type DownloadOptions,
} from './resources/documents.js';
export {
  describePlan,
  type ErrorInfo,
  type PlannedRequest,
  type PlanOf,
  type PlanView,
  type WriteDone,
  type WriteKind,
  type WriteNotSent,
  type WritePlan,
  type WriteResult,
  type WriteState,
  type WriteUnknown,
} from './writes/plan.js';
export { guessContentType, type Attachment, type FileInput } from './writes/files.js';
export type { CreateInquiryInput } from './writes/inquiry.js';
export type { ProcessReplyInput } from './writes/reply.js';
export type { AttendanceChoice, AttendanceInput } from './writes/attendance.js';
export type { VoteChoice, VoteInput } from './writes/vote.js';
export type { components, paths } from './generated/schema.js';
