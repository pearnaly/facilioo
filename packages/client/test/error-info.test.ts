import { describe, expect, it } from 'vitest';
import { FaciliooError } from '../src/errors.js';
import { errorInfo, type ErrorInfo } from '../src/writes/plan.js';
import { FakeApi, json, makeClient, page } from './helpers.js';
import { inState } from './write-fixtures.js';

describe('errorInfo', () => {
  it('keeps the status and the wait of a FaciliooError', () => {
    const e = new FaciliooError('RATE_LIMITED', 'slow down', {
      status: 429,
      retryAfter: 7,
      method: 'POST',
      path: '/api/inquiries',
    });
    expect(errorInfo(e)).toEqual({
      code: 'RATE_LIMITED',
      message: 'slow down',
      status: 429,
      retryAfter: 7,
    });
  });

  it('has no status or wait when the error had none', () => {
    const info = errorInfo(new FaciliooError('NETWORK', 'no response'));
    expect(Object.keys(info).sort()).toEqual(['code', 'message']);
  });

  it('is UNEXPECTED, without a status, for what is no FaciliooError: neither the portal nor the network said it', () => {
    const e = new Error('keychain locked');
    const info = errorInfo(e);
    expect(info).toEqual({ code: 'UNEXPECTED', message: 'keychain locked' });
    expect(info.cause).toBe(e);
    expect(errorInfo('text')).toEqual({ code: 'UNEXPECTED', message: 'text' });
  });

  it('carries the thrown value as a cause that no serialisation sees', () => {
    const e = new FaciliooError('HTTP_ERROR', 'HTTP 503', {
      status: 503,
      cause: new Error('https://storage.test/upload?sig=secret'),
    });
    const info: ErrorInfo = errorInfo(e);
    expect(info.cause).toBe(e);
    expect(Object.keys(info)).not.toContain('cause');
    expect(Object.getOwnPropertyDescriptor(info, 'cause')?.enumerable).toBe(false);
    expect(JSON.parse(JSON.stringify(info))).toEqual({
      code: 'HTTP_ERROR',
      message: 'HTTP 503',
      status: 503,
    });
    expect(JSON.stringify(info)).not.toContain('secret');
    expect('cause' in structuredClone(info)).toBe(false);
    expect('cause' in { ...info }).toBe(false);
  });
});

function portal() {
  return new FakeApi()
    .on('GET', '/api/accounts/myself', { id: 7, partyId: 55 })
    .on('GET', '/api/parties/myself', { id: 55, fullName: 'Erika Mustermann' })
    .on('GET', '/api/properties/101', { id: 101, tenantId: 9, name: 'Musterhaus' })
    .on(
      'POST',
      '/api/parties/search',
      page([{ id: 900, fullName: 'Muster Hausverwaltung GmbH', type: 2 }]),
    )
    .on(
      'GET',
      '/api/file-types',
      page([{ id: 11, mimeType: 'application/pdf', fileExtension: 'pdf' }]),
    )
    .on('POST', '/api/files', { id: 501 });
}

const PDF = { filename: 'foto.pdf', bytes: new Uint8Array([1, 2, 3]) };
const input = { propertyId: 101, subject: 'Wasserfleck', text: 'Decke im Bad' };

describe('the error of a result that was not sent', () => {
  it('says which status refused the request that creates, and how long to wait', async () => {
    const fake = portal().on(
      'POST',
      '/api/inquiries',
      json(429, undefined, { 'retry-after': '7' }),
    );
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate(input)),
      'not-sent',
    );
    expect(result.error).toEqual({
      code: 'RATE_LIMITED',
      message: expect.any(String),
      status: 429,
      retryAfter: 7,
    });
    expect(result.error.cause).toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(JSON.stringify(result)).not.toContain('"cause"');
  });

  it('says the status of a failed upload, so that an outage can be told from a refusal', async () => {
    const fake = portal().on('POST', '/api/files', json(503));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate({ ...input, attachments: [PDF] })),
      'not-sent',
    );
    expect(result.error).toMatchObject({ code: 'HTTP_ERROR', status: 503 });
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });

  it('says the status of a failed upload to file storage', async () => {
    const fake = portal()
      .on('PUT', '/api/files/501/upload', { uploadUrl: 'https://storage.test/upload/501?sig=1' })
      .on('PUT', '/upload/501', () => new Response(null, { status: 500 }));
    const client = makeClient(fake);
    const result = inState(
      await client.execute(await client.inquiries.prepareCreate({ ...input, attachments: [PDF] })),
      'not-sent',
    );
    expect(result.error).toMatchObject({ code: 'HTTP_ERROR', status: 500 });
    expect(JSON.stringify(result)).not.toContain('sig=');
    expect(fake.callsTo('POST', '/api/inquiries')).toHaveLength(0);
  });
});
