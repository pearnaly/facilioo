// The tripwire that keeps tests off the network: it replaces the global fetch with one that throws.
// A plain module with no dependencies, because it is loaded in three places:
//  - vitest.setup.ts imports it, so every test file has it in-process (and reads the recorded attempts);
//  - vitest.config.ts puts it in NODE_OPTIONS (--import), so Node children spawned by tests have it too;
//  - the attempts are recorded in-process only; a child just throws.
export const MESSAGE = 'network disabled in tests: inject a fake fetch';

const attempts = [];

// The URLs fetch was called with since the last call, which forgets them. vitest.setup.ts fails a test
// that leaves attempts behind, even when the code under test caught the error; a test that calls fetch
// on purpose acknowledges its attempts by taking them.
export function takeAttempts() {
  return attempts.splice(0);
}

globalThis.fetch = (input) => {
  attempts.push(String(input?.url ?? input));
  throw new Error(MESSAGE);
};
