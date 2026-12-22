// Tests never reach the network. Importing the preload replaces the global fetch with one that throws,
// so a test that forgets to inject its fake fetch fails instead of calling the real API.
import { afterEach } from 'vitest';
import { takeAttempts } from './scripts/test/no-network-preload.mjs';

// The code under test can swallow the tripwire's error and wrap it (updateSpec turns it into "download
// failed"), so a test that expects a failure would pass without its fake fetch. Any attempt fails the test.
afterEach(() => {
  const urls = takeAttempts();
  if (urls.length > 0) {
    throw new Error(`the test used the real fetch (${urls.join(', ')}); inject a fake fetch`);
  }
});
