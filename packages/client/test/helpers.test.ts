import { describe, expect, it } from 'vitest';
import { FakeApi, json } from './helpers.js';

describe('FakeApi recording', () => {
  it('keeps the parsed JSON body and the raw bytes of a JSON request', async () => {
    const fake = new FakeApi().on('POST', '/api/x', json(200, {}));
    await fake.fetch('https://api.test/api/x', { method: 'POST', body: JSON.stringify({ a: 1 }) });
    expect(fake.calls[0]?.body).toEqual({ a: 1 });
    expect(fake.calls[0]?.bytes).toEqual(new TextEncoder().encode('{"a":1}'));
  });

  it('keeps uploaded bytes exactly, also when they are not text', async () => {
    const fake = new FakeApi().on('PUT', '/upload', json(200, {}));
    const bytes = new Uint8Array([0, 255, 10, 13, 128, 1]);
    await fake.fetch('https://storage.test/upload', { method: 'PUT', body: bytes });
    expect(fake.calls[0]?.bytes).toEqual(bytes);
  });

  it('records no bytes and no body for a request without a body', async () => {
    const fake = new FakeApi().on('GET', '/api/x', json(200, {}));
    await fake.fetch('https://api.test/api/x');
    expect(fake.calls[0]?.bytes).toEqual(new Uint8Array(0));
    expect(fake.calls[0]?.body).toBeUndefined();
  });

  it('still routes by method and path, and the last matching route wins', async () => {
    const fake = new FakeApi().on('GET', '/api/x', { v: 1 }).on('GET', /^\/api\/x$/, { v: 2 });
    const res = await fake.fetch('https://api.test/api/x');
    expect(await res.json()).toEqual({ v: 2 });
    expect(fake.callsTo('GET', '/api/x')).toHaveLength(1);
  });
});
