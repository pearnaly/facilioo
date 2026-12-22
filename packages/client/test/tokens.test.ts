import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { MemoryTokenStore, type StoredTokens } from '../src/tokens.js';

const TOKENS: StoredTokens = {
  accessToken: 'access-token-value',
  refreshToken: 'refresh-token-value',
  refreshExpiresAt: '2030-01-01T00:00:00Z',
  accountId: 101,
};

describe('MemoryTokenStore', () => {
  it('starts empty, saves, loads and clears', async () => {
    const store = new MemoryTokenStore();
    expect(await store.load()).toBeNull();
    await store.save(TOKENS);
    expect(await store.load()).toEqual(TOKENS);
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it('can start with tokens', async () => {
    expect(await new MemoryTokenStore(TOKENS).load()).toEqual(TOKENS);
  });

  it('keeps copies, so callers cannot change what is stored', async () => {
    const mine = { ...TOKENS };
    const store = new MemoryTokenStore(mine);
    mine.accessToken = 'changed';
    const loaded = await store.load();
    expect(loaded?.accessToken).toBe(TOKENS.accessToken);
    if (loaded) loaded.accessToken = 'changed again';
    expect((await store.load())?.accessToken).toBe(TOKENS.accessToken);
  });

  it('does not show its tokens when printed or serialised', () => {
    const store = new MemoryTokenStore(TOKENS);
    for (const text of [
      JSON.stringify(store),
      inspect(store, { showHidden: true }),
      String(inspect(store)),
    ]) {
      expect(text).not.toContain(TOKENS.accessToken);
      expect(text).not.toContain(TOKENS.refreshToken);
    }
  });
});
