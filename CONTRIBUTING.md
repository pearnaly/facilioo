# Contributing

Thank you for looking at this project. It is small and maintained in spare time, so an issue that describes a problem precisely is often more useful than a large change. For a larger change, please open an issue first.

## Build and test

You need Node 22.18 or newer, to build and test from a clone. The built packages run on Node 22.12 or newer.

```sh
npm install
npm test             # type check, then the tests
npm run lint
npm run format:check # npm run format fixes it
npm run build
```

A change is ready when all four pass. They are what the CI runs, on Linux, Windows and macOS.

The code is a TypeScript npm workspace: `packages/client` is the library, `packages/cli` is the command-line tool and the MCP server, `scripts/` holds the maintenance scripts, and `spec/` holds the shape of the API. [`docs/design.md`](docs/design.md) explains the design and what is known about the API; keep it true when you change what it describes. A change to code comes with a test that fails without it.

## No real portal data

The tests never reach the network: they run against a fake `fetch`, and a tripwire fails any test that calls the real one. Keep it so.

- No test, script or CI job may call a live portal, and none may send a write to one. The smoke check below is for a maintainer with an account; it is not part of the tests or the CI.
- Nothing in the repository, in a test fixture, in an issue or in a pull request may contain real portal data: names, addresses, e-mail addresses, property or unit names, document titles, ids that belong to a real account, tokens, or the text of a real message. Make up data that looks like the real thing (`Musterhaus`, `owner@example.com`), and when you describe a problem that you saw on a real portal, describe its shape and leave the content out.
- Never paste a token, a password, or a signed storage link (it contains a signature) anywhere.

The repository has a pre-commit hook (`.githooks/pre-commit`). `npm install` turns it on when the folder is the root of its own git repository (`scripts/setup-hooks.mjs`; a hooks path that is already in effect, set for the repository, the worktree or all your repositories (the global git configuration), is left alone). The hook refuses a commit whose staged files contain a string from a git-ignored list, `.personal-data.local`, with one pattern per line. The list is yours: put in the names and addresses that must never reach a commit. Without that file the hook lets the commit through and says once that it was not checked, so create the file before you commit anything that came from a real portal. `node scripts/check-personal-data.mjs --all` checks every tracked file against it.

## Writes

None of the writes (opening an inquiry, replying in a process, meeting attendance, voting) has been exercised on a live portal. facilioo asks integrations to be tested on its staging system first. A maintainer who tries them does so there, with a profile of its own: `facilioo login --profile stage --username <e-mail> --base-url https://stage-api.facilioo.de` (the host of the staging REST root; the tool adds `/api/`, and the base URL rules accept it). The [CLI README](packages/cli/README.md#try-the-writes-on-staging-first) says what to know about staging first, for instance that push notifications there reach real devices and that custom CC and BCC recipients of notification e-mails get real mail. The write commands send at once (add `--dry-run` to see the plan and send nothing), so a maintainer who tries one on staging should run it with `--dry-run` first. No test, script or CI job of this repository sends a write to any live system.

## Smoke check (maintainers)

`npm run smoke [-- <profile>]` is a read-only check against a live portal, after `facilioo login`. It calls every read and prints only names, counts, error codes and ratios. It runs `packages/cli/dist/smoke-main.js`. It stops when the session is turned away or the portal asks to slow down, and does not support a base URL with a path. Its `fetch` refuses everything except GETs, searches and the two calls of a re-login. It saves raw responses under the cache folder, never in the repository.

## The API document and `spec:update`

The types of the client come from facilioo's public API document. The document is facilioo's text and is **not** part of this repository: `spec/swagger.v2.json` is git-ignored, and what is committed is only the shape of the endpoints the project calls (`spec/pruned.json`, made from `spec/endpoints.txt`) and the types generated from it (`packages/client/src/generated/schema.ts`). [`spec/README.md`](spec/README.md) has the details.

```sh
npm run spec:update    # downloads the current document, prunes it, says what changed
npm run spec:types     # regenerates the types from spec/pruned.json
npm run spec:generate  # prunes the document on disk again, then does spec:types
npm run check:spec     # fails when a tracked spec file carries prose, or the document itself is tracked
```

A fresh clone has no `swagger.v2.json`, and the tests and the build work without it. `spec:update` is the only thing that fetches it, and it is the one command that reaches the network (to facilioo's public API document, not to a portal). Review `git diff spec/` before you commit what it writes, and never commit `swagger.v2.json` or text copied from it.

## Pull requests

- One topic for each pull request, with the reason in its description.
- Commit messages in the style of `git log --oneline`: what changed, and where it matters, why.
- Documentation that a change makes untrue is part of the change: the READMEs of the two packages, [`docs/design.md`](docs/design.md), and the comments in the code.
- By contributing you agree that your contribution is licensed under the [MIT licence](LICENSE) of this repository.

To report a vulnerability, do not open an issue: see [SECURITY.md](SECURITY.md).
