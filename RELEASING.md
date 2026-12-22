# Releasing

Two packages are released together, always at the same version:

- `@pearnaly/facilioo` (`packages/client`)
- `@pearnaly/facilioo-cli` (`packages/cli`), which depends on the first

Pushing a tag `vX.Y.Z` runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which has two jobs:

1. **`test`** checks the tag (it is on `main`, it is `vX.Y.Z`, it matches both packages: all before anything long runs), then installs, tests, lints and builds. It has no `id-token` permission, so nothing it runs can ask GitHub for an npm token.
2. **`stage`** runs only when `test` has passed. It is the only job with `id-token: write`. It installs with `npm ci --ignore-scripts` (and npm itself, at a pinned version, with `--ignore-scripts` too), so no package runs an install script in it, builds, and **stages** both packages on npm with `npm stage publish`.

Nothing is live until the owner approves each staged version with 2FA. There is no npm token in GitHub: the workflow authenticates with npm trusted publishing (OIDC). The remaining code that runs in `stage` is npm itself and the build (`tsc`, from the lockfile); the two `prepack` scripts (they rebuild each package from a clean `dist`) need nothing but `tsc`, which is in `node_modules/.bin` of the repository root after `npm ci --ignore-scripts`.

Needs npm 11.15.0 or newer and Node 22.14 or newer wherever you run the `npm stage` and `npm trust` commands below (`npm install -g npm@^11.15.0`).

## Before going public

Do these in the GitHub settings of the repository (they cannot be done from the code) when it is made public, and before the first tag:

1. **Private vulnerability reporting.** **Settings**, **Advanced Security** (or **Code security**), **Private vulnerability reporting**, **Enable**. [`SECURITY.md`](SECURITY.md) tells reporters to use it, so it has to be on before they read that.
2. **Protect `main`** with a ruleset (**Settings**, **Rules**, **Rulesets**, target the default branch): require a pull request before merging, require the CI checks of [`ci.yml`](.github/workflows/ci.yml) to pass, block force pushes, and restrict deletion. The release workflow trusts a tag only when it is on `main`, so what reaches `main` decides what can be released.
3. **Protect the `v*` tags** with a second ruleset (target: tags, pattern `v*`): restrict creation, update and deletion to the maintainers, and block force pushes. A pushed `vX.Y.Z` tag starts the release workflow, which stages the packages on npm; nobody else may be able to push one, and a tag that was released must not be moved.
4. **Tell facilioo the client names.** facilioo asks integrations to tell it the name they send in `x-client-name` ([Client identification](https://developers.facilioo.de/reference/client-identification)), so that its logs can be matched to an integration: `pearnaly-facilioo` (the library) and `pearnaly-facilioo-cli` (the CLI and the MCP server), by e-mail to the address on that page.
5. Before the first npm release, offer facilioo a review of the project: it has not reviewed or authorised it (see the terms note in the READMEs).

## One-time bootstrap

The packages do not exist on npm yet, and trusted publishing cannot create a package. Create them from a local login, once.

1. `npm login` as `pearnaly`, the user that owns the `@pearnaly` scope.
2. In the repo root: `npm ci && npm test && npm run build`.
3. Update the install sections of both package READMEs (`packages/client/README.md`, `packages/cli/README.md`): they describe a clone install and say "not published" while nothing is on npm. npm shows the README of the version that is published, so do this before the first `npm stage publish`, and keep the change on `main` too. The READMEs also link to this GitHub repository (the client package, the clone instructions): the repository must be public by then, or they are dead links on npmjs.com.
4. Stage the client, then the CLI:

   ```sh
   cd packages/client && npm stage publish
   cd ../cli && npm stage publish
   ```

   Each command creates its package (npm publishes a public placeholder version `0.0.0-stage`) and stages the version in `package.json`, `0.1.0`, as non-public. Each prints `staged with id <stage-id>`; `npm stage list @pearnaly/facilioo` shows it again later.

5. Approve both, the client first. Either `npm stage approve <stage-id>` (asks for 2FA), or the **Staged Packages** tab of the package on npmjs.com. Check with `npm view @pearnaly/facilioo version`.

Do not use `npm publish`; the staged approval is the gate.

Alternative to the local login: create a granular access token whose package permission is **Read and write (stage only)**, run the same two `npm stage publish` commands once in a CI job with the token as `NODE_AUTH_TOKEN`, then delete the token. Tokens can only be created on the npm website.

## Then configure trusted publishing

Do this only when the next release is ready to tag. A trusted publisher that has not completed a successful publish within 2 days expires, and then has to be deleted and created again. The first release through CI must be a higher version than the bootstrap one (the bootstrap used `0.1.0`).

For **each** package, on npmjs.com under the package's **Settings**, **Trusted Publisher**, **GitHub Actions**:

| Field                | Value                                                          |
| -------------------- | -------------------------------------------------------------- |
| Organization or user | `pearnaly`                                                     |
| Repository           | `facilioo`                                                     |
| Workflow filename    | `release.yml` (the file name only, with the extension)         |
| Environment          | empty                                                          |
| Allowed actions      | `npm stage publish` only; leave `npm publish` and dist-tag off |

npm does not check the entry when it is saved; a typo only shows up as `ENEEDAUTH` during a release. The same can be done from a terminal (needs 2FA):

```sh
npm trust github @pearnaly/facilioo --file release.yml --repo pearnaly/facilioo --allow-stage-publish
npm trust github @pearnaly/facilioo-cli --file release.yml --repo pearnaly/facilioo --allow-stage-publish
```

Once a release has gone through, consider **Settings**, **Publishing access**, **Require two-factor authentication and disallow tokens** for each package.

## Regular release

1. Pick `X.Y.Z` and set it in all of these:
   - `version` in `packages/client/package.json` and `packages/cli/package.json`;
   - the `@pearnaly/facilioo` range in `packages/cli/package.json`, so that it includes `X.Y.Z` (`^0.1.0` does not include `0.2.0`);
   - `VERSION` in `packages/cli/src/version.ts` (what `facilioo --version` prints, and the `x-client-version` that the CLI sends) and `VERSION` in `packages/client/src/version.ts` (the `x-client-version` that the library sends).
2. `npm install --package-lock-only`, then `npm test && npm run lint && npm run build`.
3. `node scripts/check-release.mjs vX.Y.Z` must print `release check passed`. The release workflow runs the same check.
4. Merge to `main`.
5. Tag `main` and push the tag:

   ```sh
   git switch main && git pull
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

   The `test` job refuses a tag that is not on `main`, and a tag that is not `vX.Y.Z` or does not match the packages; then nothing is staged. Watch it with `gh run watch`. To run it again for the same tag, use **Run workflow** on the Release workflow and choose the tag, not a branch. If `stage` fails after the client was staged, look at `npm stage list @pearnaly/facilioo` before running it again.

6. Approve the two staged versions with 2FA, the client first: `npm stage list @pearnaly/facilioo`, then `npm stage approve <stage-id>`, and the same for `@pearnaly/facilioo-cli`. Or use the **Staged Packages** tab on npmjs.com. `npm stage reject <stage-id>` discards a staged version for good.

## Provenance

npm adds provenance automatically when it publishes a **public** package from a **public** GitHub repository, through trusted publishing as here. A package staged by hand from a local login (the bootstrap above) carries none; the releases from the workflow do, once the repository is public.

## Docs

- [Trusted publishing](https://docs.npmjs.com/trusted-publishers)
- [Staged publishing](https://docs.npmjs.com/staged-publishing) and [`npm stage`](https://docs.npmjs.com/cli/v11/commands/npm-stage)
- [`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust)
- [Access tokens](https://docs.npmjs.com/creating-and-viewing-access-tokens) and [requiring 2FA](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification)
