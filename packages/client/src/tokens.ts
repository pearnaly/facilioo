/** What the client needs to keep between runs. */
export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp from the API's AuthSession.expiresAt. */
  refreshExpiresAt: string;
  accountId: number;
}

/** Where the client keeps its tokens. The client never touches disk itself. */
export interface TokenStore {
  load(): Promise<StoredTokens | null>;
  save(tokens: StoredTokens): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  // A real private field: unlike TypeScript's `private`, it does not show up in console.log or JSON.stringify.
  #tokens: StoredTokens | null;

  constructor(initial: StoredTokens | null = null) {
    this.#tokens = initial ? { ...initial } : null;
  }

  async load(): Promise<StoredTokens | null> {
    return this.#tokens ? { ...this.#tokens } : null;
  }

  async save(tokens: StoredTokens): Promise<void> {
    this.#tokens = { ...tokens };
  }

  async clear(): Promise<void> {
    this.#tokens = null;
  }
}
