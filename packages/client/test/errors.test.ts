import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FaciliooError, errorFromStatus, isFaciliooError, serverMessage } from '../src/errors.js';

describe('serverMessage', () => {
  it('reads ASP.NET problem details and validation errors', () => {
    expect(serverMessage({ title: 'Validation failed', errors: { Report: ['required'] } })).toBe(
      'Validation failed - Report: required',
    );
  });

  it('returns undefined for empty bodies', () => {
    expect(serverMessage(undefined)).toBeUndefined();
    expect(serverMessage(null)).toBeUndefined();
    expect(serverMessage({})).toBeUndefined();
  });

  it('collapses whitespace in a plain-text body', () => {
    expect(serverMessage('  boom\n\n  bad   thing \t')).toBe('boom bad thing');
  });

  it('ignores blank text and HTML error pages', () => {
    expect(serverMessage(' \n\t ')).toBeUndefined();
    expect(serverMessage('<!DOCTYPE html><html><body>Bad Gateway</body></html>')).toBeUndefined();
    expect(serverMessage('\n  <html><body>Bad Gateway</body></html>')).toBeUndefined();
  });

  it('caps a plain-text body at 200 characters', () => {
    expect(serverMessage('x'.repeat(500))).toHaveLength(200);
  });

  it('keeps only text in the errors map and skips fields without any', () => {
    const msg = serverMessage({
      errors: {
        Name: ['too short', 'required'],
        Report: [{ nested: true }],
        Other: { nested: true },
        Count: 5,
        Plain: 'single text',
      },
    });
    expect(msg).toBe('Name: too short required - Plain: single text');
    expect(msg).not.toContain('[object Object]');
  });
});

describe('errorFromStatus', () => {
  it.each([
    [401, 'AUTH_REQUIRED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [429, 'RATE_LIMITED'],
    [500, 'HTTP_ERROR'],
    [400, 'HTTP_ERROR'],
  ])('maps %i to %s', (status, code) => {
    const e = errorFromStatus(status, 'GET', '/api/x', undefined);
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
    expect(e.method).toBe('GET');
    expect(e.path).toBe('/api/x');
  });

  it('includes the server message on other errors', () => {
    const e = errorFromStatus(400, 'POST', '/api/inquiries', {
      title: 'Bad',
      detail: 'Report missing',
    });
    expect(e.message).toContain('Report missing');
  });

  it('includes the server message on 403', () => {
    const e = errorFromStatus(403, 'GET', '/api/x', { title: 'Module not booked' });
    expect(e.message).toContain('Module not booked');
  });

  it('does not put the server body into 401 and 404 messages', () => {
    expect(errorFromStatus(401, 'GET', '/api/x', { title: 'secret detail' }).message).not.toContain(
      'secret detail',
    );
    expect(errorFromStatus(404, 'GET', '/api/x', { title: 'secret detail' }).message).not.toContain(
      'secret detail',
    );
  });

  it('keeps HTML out of the message of a gateway error', () => {
    const e = errorFromStatus(502, 'GET', '/api/x', '<html><body>Bad Gateway</body></html>');
    expect(e.message).toBe('HTTP 502 (GET /api/x)');
  });

  describe('Retry-After', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const retryAfter = (value?: string) =>
      errorFromStatus(
        429,
        'GET',
        '/api/x',
        undefined,
        value === undefined ? undefined : new Headers({ 'retry-after': value }),
      ).retryAfter;

    it('reads seconds', () => {
      expect(retryAfter('7')).toBe(7);
    });

    it('reads an HTTP date as seconds from now', () => {
      expect(retryAfter(new Date('2030-01-01T00:00:30Z').toUTCString())).toBe(30);
    });

    it('clamps a date in the past to 0', () => {
      expect(retryAfter(new Date('2029-12-31T23:00:00Z').toUTCString())).toBe(0);
    });

    it('leaves retryAfter out when the header is missing or unreadable', () => {
      expect(retryAfter()).toBeUndefined();
      expect(retryAfter('soon')).toBeUndefined();
      expect(
        'retryAfter' in
          errorFromStatus(429, 'GET', '/api/x', undefined, new Headers({ 'retry-after': 'soon' })),
      ).toBe(false);
    });
  });
});

describe('isFaciliooError', () => {
  it('checks the class and optionally the code', () => {
    const e = new FaciliooError('NOT_FOUND', 'x');
    expect(e instanceof FaciliooError).toBe(true);
    expect(isFaciliooError(e)).toBe(true);
    expect(isFaciliooError(e, 'NOT_FOUND')).toBe(true);
    expect(isFaciliooError(e, 'FORBIDDEN')).toBe(false);
    expect(isFaciliooError(new Error('x'))).toBe(false);
    expect(isFaciliooError(undefined)).toBe(false);
    expect(isFaciliooError(null)).toBe(false);
    expect(isFaciliooError('NOT_FOUND')).toBe(false);
  });

  it('recognises an error from another copy of the package by the brand on its prototype', () => {
    const brand = Symbol.for('@pearnaly/facilioo/FaciliooError');
    class OtherCopy extends Error {
      readonly code = 'NOT_FOUND';
    }
    Object.defineProperty(OtherCopy.prototype, brand, { value: true });
    const foreign = new OtherCopy('x');
    expect(foreign instanceof FaciliooError).toBe(false);
    expect(Object.getOwnPropertySymbols(foreign)).toEqual([]);
    expect(isFaciliooError(foreign)).toBe(true);
    expect(isFaciliooError(foreign, 'NOT_FOUND')).toBe(true);
    expect(isFaciliooError(foreign, 'FORBIDDEN')).toBe(false);
  });

  it('recognises an instance of a subclass', () => {
    class MyError extends FaciliooError {}
    const e = new MyError('FORBIDDEN', 'x');
    expect(isFaciliooError(e)).toBe(true);
    expect(isFaciliooError(e, 'FORBIDDEN')).toBe(true);
  });

  it('does not recognise a spread copy of an error', () => {
    const e = new FaciliooError('NOT_FOUND', 'x', { status: 404 });
    const copy = { ...e };
    expect(copy).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(isFaciliooError(copy)).toBe(false);
  });

  it('does not accept look-alikes without the brand', () => {
    expect(isFaciliooError({ code: 'NOT_FOUND', message: 'x' })).toBe(false);
    expect(isFaciliooError(Object.assign(new Error('x'), { code: 'NOT_FOUND' }))).toBe(false);
  });
});

describe('FaciliooError', () => {
  it('has no own properties for details it was not given', () => {
    const e = new FaciliooError('NETWORK', 'x');
    for (const key of ['status', 'method', 'path', 'retryAfter', 'cause']) {
      expect(key in e).toBe(false);
    }
  });

  it('carries the details it was given, including the cause', () => {
    const cause = new TypeError('socket hang up');
    const e = new FaciliooError('NETWORK', 'x', {
      status: 502,
      method: 'GET',
      path: '/api/x',
      retryAfter: 3,
      cause,
    });
    expect(e).toMatchObject({ status: 502, method: 'GET', path: '/api/x', retryAfter: 3 });
    expect(e.cause).toBe(cause);
  });

  it('serialises with its message and without the cause', () => {
    const plain = new FaciliooError('NETWORK', 'boom');
    expect(JSON.parse(JSON.stringify(plain))).toEqual({
      name: 'FaciliooError',
      code: 'NETWORK',
      message: 'boom',
    });

    const full = new FaciliooError('RATE_LIMITED', 'slow down', {
      status: 429,
      method: 'GET',
      path: '/api/x',
      retryAfter: 7,
      cause: new Error('inner'),
    });
    const json = JSON.parse(JSON.stringify(full)) as Record<string, unknown>;
    expect(json).toEqual({
      name: 'FaciliooError',
      code: 'RATE_LIMITED',
      message: 'slow down',
      status: 429,
      method: 'GET',
      path: '/api/x',
      retryAfter: 7,
    });
    expect('cause' in json).toBe(false);
  });
});
