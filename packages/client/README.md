# @pearnaly/facilioo

Unofficial TypeScript client for the [facilioo](https://www.facilioo.de) API (`https://api.facilioo.de`, version 2.0). Not affiliated with facilioo. Its types were derived from facilioo's public API document, which is not included in this repository.

**Terms of use and permission.** facilioo has not reviewed or authorised this project. Using this library with a facilioo account is subject to facilioo's [general terms](https://app.facilioo.de/gbt.html) and to the [Scope of Use](https://developers.facilioo.de/docs/facilioo-api#scope-of-use) of its API.

Needs Node 22.12 or newer. It is ESM only; CommonJS can load it only through `require()` of an ES module, which Node supports from 22.12. Consumers that type-check need TypeScript 5.7 or newer. The source imports no Node built-ins (a test checks this) and uses only standard web APIs such as `fetch` and `crypto.subtle`, but it has only been run on Node.

It is not published, so it cannot be installed from npm. It is licensed under the [MIT licence](./LICENSE).

## Use

```ts
import { FaciliooClient } from '@pearnaly/facilioo';

const fc = new FaciliooClient();
await fc.auth.login({ email: 'owner@example.com', password: '…' });

const properties = await fc.properties.list();
const docs = await fc.documents.search({ propertyId: properties[0]!.id });
const file = await fc.documents.download(docs[0]!.fileId); // { fileId, filename, contentType, typeId, bytes }
```

Options of `new FaciliooClient({ … })`: `baseUrl` (https; plain http only for localhost), `tokenStore`, `fetch`, `userAgent`, `clientName`, `clientVersion`, `maxDownloadBytes`, `onReauthenticate`, `now`.

**Client identification.** facilioo asks every integration to send the headers `x-client-name` and `x-client-version` on its API requests ([Client identification](https://developers.facilioo.de/reference/client-identification); requests without them are processed as usual). The client sends both on every API request, by default `pearnaly-facilioo` and the version of this package. If you build your own integration on this library, give it your own name and version: `new FaciliooClient({ clientName: 'acme-erp-sync', clientVersion: '1.4.2' })`. facilioo asks for one name for each integration (not for each customer or installation), made of lowercase letters, digits and hyphens, and with no customer name, personal data or secret in it; the client refuses a name that has other characters, and takes a name and a version together or not at all. The page also asks you to tell facilioo the name you chose. The `User-Agent` is separate: it is sent only when you give a `userAgent`. A request to file storage (a presigned link) carries none of these headers, and no `Authorization` header either.

## Reading

Every list method fetches all pages (100 items each) and returns one array. For a paged request of your own, `paginate(fetchPage, { pageSize?, label? })` yields the items one by one (an async generator), and `listAll` returns them as one array.

- `fc.me()`: the logged-in account and its party. `fc.myAccount()`: the account alone (one request, none for the party, which a portal may refuse).
- `fc.parties`: `myself`, `search`.
- `fc.properties`: `list`, `get`, `units`, `bankAccounts`, `emergencyContacts`. `fc.units`: `list`, `get`, `entrance`.
- `fc.documents`: `groups`, `search`, `get`, `file`, `fileTypes`, `download`.
- `fc.notices`: `list`, `search`, `get`, `files`.
- `fc.processes`: `list`, `search`, `get`, `feed`, `files`, `inquiries`, `feedEntry`, `feedAttachments`, `searchFeeds`.
- `fc.inquiries`: `list`, `search`, `get`, `attachments`, `responseAttachments`, `categories`.
- `fc.conferences`: `list`, `search`, `get`, `topics`, `resolutions`, `resolutionOptions`, `attachments`, `attendance`, `getVote`. `fc.resolutions`: `list`, `search`, `get`, `attachments`, `votingSessions`.
- `fc.consumptions`: `meters`, `meterReadings`, `readings`, `readingDates`. `fc.workOrders`: `appointments`, `searchAppointments`.

For the owner account that was tried, `fc.properties.units(id)` was answered with HTTP 500 by the live portal. Use `fc.units.list()` (the account's own units, each with its `entranceId`) instead. A unit whose `entranceId` is not a property id is placed in its property with `fc.units.entrance(unitId)`, whose `propertyId` is the property.

Likewise, `fc.notices.search({ changedSince })` is answered with HTTP 500 on at least one live portal (any date format; a search with no filter or with `searchTerm` works). To find the notices that changed, call `fc.notices.search()` and compare `created` and `lastModified` with your time yourself. The other `changedSince` searches (documents, process feeds, conferences, work-order appointment requests) work.

`documents.download(fileId)` asks for a presigned storage link and fetches it without the `Authorization` header. `filename` is the name the portal stores, trimmed (`file-<id>` when it has none). It is not made safe for use as a path: it can contain path separators, `..` or characters your file system refuses, so make a safe name before you write a file. `typeId` is the file's type (`FileRead.typeId`, or `null` when the portal gives none): `filename` can have no extension (the newest files of one live portal had none) or end in something that only looks like one, so for the extension look the type up (`fc.documents.fileTypes()` lists the types, each with its `fileExtension`, which has no dot) and use it when the name has no extension that you accept as a real one.

A download reads the whole file into memory, so it has a size limit: 200 MiB by default (`DEFAULT_MAX_DOWNLOAD_BYTES`). Set another one for every download with the client option `maxDownloadBytes`, or for one call with `fc.documents.download(fileId, { maxBytes })`; a positive whole number of bytes, or `Infinity` for no limit. A file over the limit is refused with `FILE_TOO_LARGE`: at once when the storage announces the size (`Content-Length`) and the body is not read, otherwise as soon as more than the limit has been received, so reading stops there. The error is not retried, and its message says the limit and, when known, the announced size.

`fc.raw.get(path, query?)` reads an endpoint the typed methods do not cover. GET only, JSON answers only (an answer that is not JSON is an error). The path must be `/api/` followed by segments of letters, digits and hyphens: no dots, `%`, trailing slash, query or fragment. Pass query parameters in the second argument; their names may only contain the characters `[A-Za-z0-9_.[\]-]`. A path or a query name that does not fit is refused with `INVALID_INPUT` before a request is sent.

The types of what the API returns are exported (`PropertyRead`, `DocumentRead`, and so on). `components` and `paths` are the generated spec types. They cover only the endpoints this client calls, and may change in minor versions.

## Session

- `fc.auth`: `login({ email, password })`, `logout(everywhere?)`, `state()` (`'none' | 'active' | 'expired'`, from the stored refresh token's expiry), `accountId()`.
- `login` asks the API to skip multi-factor authentication (`skipMultiFactorAuthentication: true`, a field that facilioo's [Authentication](https://developers.facilioo.de/docs/authentication) page describes and the spec marks deprecated). What happens for an account that enforces it has not been tested.
- `logout` forgets the tokens locally first, then asks the server to end the session (`logout(true)` sends `logoutEverywhere: true`). It returns `{ serverConfirmed }`, which is true when the server answered with success, and false when there was nothing to end or the request failed. "Locally first" means the client lets go of its tokens in memory before it reads or clears the store, so whatever happens afterwards, once `logout` has returned or thrown the client holds no session and sends no token. If the store cannot be cleared, its error is rethrown (the server is not told, and the session may still be in the store), but the client does not take that session back from the store; call `logout` again once the store works.
- Tokens go to a `TokenStore` (`load`, `save`, `clear`); the default `MemoryTokenStore` forgets them when the process ends. The client never writes to disk itself. Keep stored tokens as safe as a password.
- After a 401 the client refreshes the access token and repeats the request once. Refresh tokens rotate: the new pair is stored, and concurrent requests share one refresh.
- `onReauthenticate: async (auth) => { await auth.login(creds); return true; }` is called when the session cannot be refreshed. Return `false` if you cannot log in again. The hook must not make requests through the same client, except `auth.login`.

## Errors

The client throws `FaciliooError`, with a `code`:

| code              | meaning                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AUTH_REQUIRED`   | no usable tokens and no way to log in again                                                                                                                                                                  |
| `AUTH_FAILED`     | the login was refused (wrong e-mail address or password)                                                                                                                                                     |
| `FORBIDDEN`       | 403: the portal does not allow this for the account (a permission, or a module that is not enabled)                                                                                                          |
| `NOT_FOUND`       | 404                                                                                                                                                                                                          |
| `RATE_LIMITED`    | 429, with `retryAfter` (seconds) when the server sends one                                                                                                                                                   |
| `NETWORK`         | no response, or a redirect answer to a request that sends a body (not followed: see below)                                                                                                                   |
| `HTTP_ERROR`      | any other unexpected status, or a write whose read-back failed                                                                                                                                               |
| `SCHEMA_MISMATCH` | a response is missing a field the tools depend on, for example on a portal that deviates from the spec                                                                                                       |
| `UNEXPECTED`      | an error that came from neither the portal nor the network, for example a token store that threw while a plan was executed; it appears in the `error` of a write result, with what was thrown as its `cause` |
| `INVALID_INPUT`   | the request was refused before anything was sent: an unsupported file type, no open voting session, an option that does not belong to the resolution                                                         |
| `FILE_TOO_LARGE`  | a download was larger than its limit (see `documents.download` above); not retried                                                                                                                           |

An error may also carry `status`, `method` and `path`. Test for one with `isFaciliooError(e, 'NOT_FOUND')`, not `instanceof`. `cause` can contain signed storage links: do not log it.

A request that sends a body (every method but GET, including the upload to file storage) never follows a redirect: a 307 or 308 would send the password, tokens, texts or file bytes again to whatever address it names. Such an answer is a `NETWORK` error. For a write that means the result is `unknown`, for an upload `not-sent`, and for a login or a refresh a plain failure: the refresh token is not treated as refused. GETs, downloads from file storage included, do follow redirects.

There are three exceptions. An `Error` thrown by your own `TokenStore` or `onReauthenticate` hook is not wrapped in a `FaciliooError`: when it reaches you, it is the error you threw. The same goes for an error thrown by the page function you pass to `paginate` or `listAll`. And `execute` reports a failed write in its result instead of throwing (only a plan that is not a valid plan object can make it throw); see below.

## Writing: prepare, then execute

```ts
const plan = await fc.inquiries.prepareCreate({
  propertyId: 101,
  subject: 'Water stain in the stairwell',
  text: 'There is a water stain on the ceiling of the second floor.',
});
console.log(plan.summary, plan.requests); // nothing has been sent yet
const result = await fc.execute(plan);
```

The four writes: `fc.inquiries.prepareCreate`, `fc.processes.prepareReply` (both can carry attachments), `fc.conferences.prepareAttendance` and `fc.conferences.prepareVote`. A `prepare*` method only reads from the portal. It returns a plan: `summary` (lines to show a person), `requests` (what `execute` will send) and the data to send. `describePlan(plan)` returns a JSON-safe view: `kind`, `summary`, `requests`, `attachments` without their bytes, and `preparedAt`. It leaves out `payload` and `accountId`, and editing it does not change the plan. Show the plan, and execute the same object. The library never sends by itself: nothing is sent until you call `execute`. Of the tools built on it, the command line sends at once (and shows the plan instead with `--dry-run`), and the MCP server keeps the plan and sends it only in a second call, `confirm_write`, which the assistant is told to make only after you have said go.

An attachment you pass (a `FileInput`) is `{ filename, bytes, contentType? }`: `bytes` is a `Uint8Array`, and only the last part of `filename` is used. Without `contentType`, `guessContentType(filename)` supplies one from the extension: a fixed table of common types (PDF, JPEG, PNG, GIF, WebP, HEIC, text, CSV, Word, Excel, ODT, MP4, MOV), and `application/octet-stream` for any other extension. A type the portal does not accept is refused with `INVALID_INPUT` when the plan is prepared.

- **A plan runs at most once.** `execute(plan)` on the same plan object, at the same time or later, sends nothing and returns the first call's result. A `structuredClone` or a hand-built copy is a different plan and would send again.
- **A plan is bound to the account that prepared it.** A plan records the account that was logged in when it was prepared. A plan that recorded an account is sent only while that account is logged in; if another account, or none, is logged in, the result is `not-sent`. Prepare the plan again after logging in as someone else.
- **A vote uses an open voting session whose kind fits the decision.** A session is open when it has started, neither its voting nor the session has ended, and it is not deleted. An option vote (`{ decision: 'option', optionId }`) needs option voting, and yes, no and abstain need regular voting, but a session is ruled out only when its flag says so (`isOptionVotingSession: false`, `isRegularVotingSession: false`). A session that gives no flag still qualifies, and the plan's `summary` then warns that its kind could not be checked. In the same way, `prepareVote` refuses a decision the resolution rules out with an explicit `false` (`hasOptionsVoting` for an option vote, `hasSimpleVoting` for yes, no and abstain). If more than one session qualifies, `prepareVote` refuses with `INVALID_INPUT` and lists their ids: pass `votingSessionId` to choose. The client never guesses. If none qualifies, or the session you name is not an open session of that resolution that takes the decision, it refuses too. A vote cannot be changed or withdrawn from this client.
- **Three outcomes**, in `result.state`:
  - `done`: the write was applied. `id` and `readBack` hold the written object where there is one. `warnings` lists things worth knowing, such as an attachment that could not be linked.
  - `not-sent`: the write was not applied (the portal refused the request with a status from 400 to 499 other than 408, a file upload failed, or the request never left). `error` says why, and `warnings` lists any uploaded file records left unattached. It is safe to prepare again and retry.
  - `unknown`: the write may have been applied. When the request that creates or changes something fails, only a refusal counts as `not-sent`: a status from 400 to 499 other than 408, or an error before the request left (a session that could not be renewed after a 401, a failing token store). Every other failure is `unknown`: no answer, an answer that cannot be read, a 408, a 5xx or any other status outside 400 to 499, and an error that carries no status. So is a write whose read-back differs from what was sent. `check` says what to look at. Check before you try again.

`execute` does not retry a failed write. The one repeat is the 401 refresh described above, which is safe because a 401 means the server did nothing.

**The writes have not been run against a live portal.** Their bodies follow the official schema and the requests of the portal's web app. The vote is the least certain: the web app does not vote through this API, so its body follows the schema only. **A vote sent through this API may not count in the meeting:** facilioo's documentation ([Conferences](https://developers.facilioo.de/docs/conferences)) says that owners vote on its conference website and that the votes are uploaded to facilioo afterwards. Every vote plan says so in its `summary`. A vote in a conference that is over (marked as completed, in the state `InReview` or `Completed`, or with an `endedAt`), or on a resolution that has been skipped, is refused (`INVALID_INPUT`, nothing sent): a vote there may not count and cannot be withdrawn. A running conference is not refused, and neither is one whose state is missing or not known.
