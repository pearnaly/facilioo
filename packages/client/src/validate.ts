import { z } from 'zod';
import { FaciliooError } from './errors.js';

/** Validates the fields we rely on; all other fields pass through unchanged. */
export function check<S extends z.ZodType>(schema: S, data: unknown, what: string): z.infer<S> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const at = issue && issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)';
  throw new FaciliooError(
    'SCHEMA_MISMATCH',
    `unexpected ${what}: ${at}: ${issue?.message ?? 'invalid'}`,
  );
}

/** A request refused before anything was sent. Internal: not exported from the index. */
export function invalid(message: string): FaciliooError {
  return new FaciliooError('INVALID_INPUT', message);
}

/**
 * An id that goes into a request path must be a positive whole number. Anything else (a string such as `..`,
 * zero, a fraction, NaN) is refused before a request is built. Internal: not exported from the index.
 * The message names the kind of id and never repeats the value.
 */
export function checkId(value: number, what = 'id'): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`the ${what} must be a positive whole number`);
  }
}

/**
 * A limit in bytes: a positive whole number, or `Infinity` for none. Anything else (zero, a fraction, NaN, a string)
 * is refused before anything is sent. Internal: not exported from the index.
 */
export function checkByteLimit(value: unknown, what: string): number {
  if (value === Number.POSITIVE_INFINITY) return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${what} must be a positive whole number of bytes, or Infinity for no limit`);
  }
  return value;
}

/** What facilioo accepts as the name of an integration: lowercase letters, digits and hyphens. */
const CLIENT_NAME = /^[a-z0-9-]+$/;
/** The characters of a semantic version (digits, letters, dots, hyphens, plus), which is what facilioo suggests for a version. */
const CLIENT_VERSION = /^[0-9A-Za-z.+-]+$/;

/**
 * The name and the version that go into `x-client-name` and `x-client-version`. Both are given or neither; anything outside
 * the characters above (so no space and no line break either) is refused before anything is sent, and the message never
 * repeats the value. Internal: not exported from the index.
 */
export function checkClientIdentification(
  name: unknown,
  version: unknown,
): { name: string; version: string } | undefined {
  if (name === undefined && version === undefined) return undefined;
  if (name === undefined || version === undefined)
    throw invalid('clientName and clientVersion go together: give both or neither');
  if (typeof name !== 'string' || !CLIENT_NAME.test(name))
    throw invalid('clientName must be lowercase letters, digits and hyphens, and not empty');
  if (typeof version !== 'string' || !CLIENT_VERSION.test(version))
    throw invalid(
      'clientVersion must be made of letters, digits, dots, hyphens and plus signs (a version number), and not empty',
    );
  return { name, version };
}

const id = z.number().int();
const optionalText = z.string().nullish();
const optionalId = id.nullish();

export const AuthSessionZ = z.looseObject({
  token: z.string().min(1),
  expiresAt: z.string().min(1),
  accountId: id,
});
export const TokenPairZ = z.looseObject({
  accessToken: z.string().min(1),
  refreshToken: AuthSessionZ,
});
export const LoginResponseZ = z.looseObject({
  accessToken: z.string().min(1),
  refreshToken: AuthSessionZ,
  account: z.looseObject({ id }),
  party: z.looseObject({ id }).nullish(),
});
export const PageZ = z.looseObject({ items: z.array(z.unknown()), hasNextPage: z.boolean() });
export const WithIdZ = z.looseObject({ id });
export const AccountZ = z.looseObject({ id, partyId: optionalId, email: optionalText });
export const PartyZ = z.looseObject({ id, fullName: optionalText });
export const PropertyZ = z.looseObject({ id, tenantId: id, name: optionalText });
/** What the tools use an entrance for: the property it belongs to. */
export const EntranceZ = z.looseObject({ id, propertyId: id });
export const DocumentZ = z.looseObject({
  id,
  fileId: id,
  title: optionalText,
  date: optionalText,
  created: optionalText,
  groupId: optionalId,
  propertyId: optionalId,
  unitId: optionalId,
  partyId: optionalId,
});
export const DocumentGroupZ = z.looseObject({ id, name: optionalText, parentId: optionalId });
export const FileZ = z.looseObject({ id, originalFilename: optionalText });
export const FileTypeZ = z.looseObject({ id, mimeType: optionalText, fileExtension: optionalText });
export const FileDownloadZ = z.looseObject({ downloadUrl: z.string().min(1) });
export const FileUploadZ = z.looseObject({ uploadUrl: z.string().min(1) });
export const VotingSessionZ = z.looseObject({
  id,
  resolutionId: optionalId,
  startedAt: optionalText,
  votingEndedAt: optionalText,
  endedAt: optionalText,
});
