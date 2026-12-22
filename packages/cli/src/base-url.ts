/** Plain http is for talking to a server on this machine only. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Why `raw` cannot be used as the portal's base URL, or undefined when it can. The words never repeat the URL, which
 * may hold a password or a token.
 *
 * This is the rule the client applies when it is created (`checkBaseUrl` in the client's http.ts), written out here
 * because the client keeps its checker private: https, or http for localhost, 127.0.0.1 and [::1] only; no query,
 * fragment, user name or password. A test compares the two on a wide set of URLs, so a change on one side shows up
 * on the other.
 */
export function baseUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a valid URL';
  }
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(raw))
    return 'must not have a query string or a fragment';
  if (url.username !== '' || url.password !== '') return 'must not contain a user name or password';
  const plainLocal = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !plainLocal) {
    return 'must use https (plain http is only allowed for localhost, 127.0.0.1 and [::1])';
  }
  return undefined;
}
