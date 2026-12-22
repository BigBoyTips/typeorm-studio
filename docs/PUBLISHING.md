# Publishing typeorm-studio to npm

How to release a new version of `typeorm-studio` to the npm registry.

- [What gets published](#what-gets-published)
- [One-time setup](#one-time-setup)
- [Releasing a version](#releasing-a-version)
- [Checking the release](#checking-the-release)
- [Publishing under a scope](#publishing-under-a-scope)
- [Fixing a bad release](#fixing-a-bad-release)
- [Troubleshooting](#troubleshooting)

---

## What gets published

The `files` field in `package.json` limits the package to:

| Path | Contents |
|---|---|
| `dist/` | Compiled JavaScript and type declarations, built from `src/` by `npm run build` |
| `ui/` | The browser app (`index.html`, `app.js`, `styles.css`) and the bundled CodeMirror editor in `ui/vendor/` |
| `README.md`, `LICENSE`, `package.json` | Always included by npm |

`src/`, `test/`, `example/`, `docs/` and `ui-src/` are **not** published.

> **`dist/` is what users run.** npm publishes whatever is in `dist/` at that moment. If you edit `src/` and forget to build, the old code ships. The `prepublishOnly` script prevents this (see [step 4](#4-build-and-test-before-every-publish)).

The package exposes:

- the library entry point `typeorm-studio` (`dist/index.js`, types in `dist/index.d.ts`). The `exports` map allows only this entry point and `typeorm-studio/package.json`. Anything else a user should import must be re-exported from `src/index.ts`.
- the `typeorm-studio` command, from `dist/cli.js`

`typeorm` (`^0.3.0`) is a peer dependency, so users bring their own copy. The only runtime dependency is `reflect-metadata`.

> **Keep optional packages out of the public types.** If you ever add an optional dependency, don't reference its types from anything exported: a type in `dist/*.d.ts` that imports a package the user hasn't installed breaks their TypeScript build.

---

## One-time setup

### 1. Create an npm account and log in

Create an account at [npmjs.com](https://www.npmjs.com/signup) and turn on two-factor authentication. Then log in from the machine you will publish from:

```sh
npm login
npm whoami    # should print your npm username
```

### 2. Check the package name

```sh
npm view typeorm-studio
```

A `404 Not Found` means the name is free. If someone else owns it, either publish under a scope (see [Publishing under a scope](#publishing-under-a-scope)) or choose another name.

### 3. Complete package.json

`repository`, `homepage` and `bugs` point to
[github.com/BigBoyTips/typeorm-studio](https://github.com/BigBoyTips/typeorm-studio).
If the repository moves, update all three. `author` is set to
`BigBoyTips (https://github.com/BigBoyTips)`; change it to a different name or
add an email (`"Your Name <you@example.com> (https://…)"`) if you prefer.

> **Screenshots need `repository`.** The README shows images from `docs/` by relative path. `docs/` is not in the package, so npmjs.com can only display them by resolving the paths against the GitHub repository in the `repository` field. Without it, the images are broken on the npm page.

### 4. Build and test before every publish

`package.json` has a `prepublishOnly` script, so `npm publish` always builds and tests first and stops if either fails. Keep it:

```json
"prepublishOnly": "npm run build && npm test"
```

The same checks run on GitHub for every push to `main` and every pull request (`.github/workflows/ci.yml`, on Node 20, 22 and 24). It installs with `pnpm install --frozen-lockfile`, so commit `pnpm-lock.yaml` whenever dependencies change.

---

## Releasing a version

### 1. Decide the version number

Use [semantic versioning](https://semver.org/):

| Change | Command | Example |
|---|---|---|
| Bug fixes only | `npm version patch` | 1.2.0 → 1.2.1 |
| New features, nothing broken | `npm version minor` | 1.2.0 → 1.3.0 |
| Breaking change (removed option, changed API, dropped Node or TypeORM version) | `npm version major` | 1.2.0 → 2.0.0 |

### 2. Rebuild the editor bundle (only if needed)

`ui/vendor/codemirror.js` and `ui/vendor/LICENSES.txt` are generated files that are committed to the repo. Rebuild them only if you changed `ui-src/` or upgraded a `@codemirror/*` or `@lezer/*` package:

```sh
npm run build:ui
```

### 3. Build and run the tests

```sh
npm install
npm run typecheck
npm run build
npm test
```

`npm test` uses SQLite. The tests for other databases are skipped unless you point them at a running server. For a release that touches database-specific code, run the matching suite too:

```sh
npm run test:postgres   # also: test:mysql, test:mariadb, test:mssql, test:mongo
```

These scripts work in any shell, including on Windows. Connection settings are in [CONTRIBUTING.md](../CONTRIBUTING.md#tests).

### 4. Try the packed package locally

Build the exact tarball that would be uploaded, and install it in a separate project:

```sh
npm pack                  # creates typeorm-studio-<version>.tgz
npm pack --dry-run        # or just list the files without creating it
```

In a separate TypeORM project:

```sh
npm install /path/to/typeorm-studio-<version>.tgz
npx typeorm-studio -d src/data-source.ts
```

Check that the UI loads, tables list, and rows can be filtered and edited. Delete the `.tgz` afterwards.

### 5. Update the changelog and bump the version, on a release branch

Make a branch such as `release/1.2.1` from `main`.

In `CHANGELOG.md`, rename `## [Unreleased]` to the new version and add the date, for example `## [1.2.1] - 2026-12-01`. Then start a new empty `## [Unreleased]` section above it. The release notes on GitHub are taken from this section, so the release fails before publishing anything if it is missing.

Bump the version without creating a tag, because the release workflow creates it:

```sh
npm version patch --no-git-tag-version     # or minor / major
git commit -am "Prepare 1.2.1"
git push -u origin release/1.2.1
```

Don't push a `v1.2.1` tag yourself. The workflow skips a version that is already tagged, so the release wouldn't happen.

### 6. Merge: GitHub Actions publishes

Open a pull request for the release branch and merge it into `main` once CI is green. The merge changes `version` in `package.json`, which runs `.github/workflows/publish.yml`:

1. It checks that the version changed in this merge, that `v1.2.1` isn't tagged yet and that `CHANGELOG.md` has a `## [1.2.1]` section.
2. It runs `npm publish --provenance --access public`. `prepublishOnly` builds and tests first.
3. Only after npm accepted the package, it creates the tag `v1.2.1` on the merged commit and a GitHub release titled `v1.2.1` whose notes are the changelog section. Edit the release on GitHub afterwards if you want a longer title or an introduction.

A merge that doesn't change the version releases nothing, so feature pull requests never publish.

Publishing from GitHub rather than from your machine gives the release **npm provenance**: a signed statement on npmjs.com that links the tarball to this repository, the commit and the workflow run. Supply-chain scanners such as Socket flag packages without it, and a local `npm publish` cannot produce it.

If a release fails part-way, fix the cause and run it again from *Actions → Release → Run workflow* on `main`. It releases the version in `package.json` from the commit that last changed it, and skips what already happened: a version already on npm isn't published again, and an existing GitHub release isn't recreated.

The workflow needs one of these, set up once:

- **Trusted publishing (recommended, no token):** on npmjs.com open the package → *Settings* → *Trusted publishing*, add GitHub Actions with owner `BigBoyTips`, repository `typeorm-studio` and workflow `publish.yml`. Then set *Publishing access* to disallow tokens.
- **Token:** create a granular automation token on npmjs.com that can publish `typeorm-studio`, and save it as the repository secret `NPM_TOKEN`.

After publishing, the npm page shows a *Provenance* badge under the version.

Publishing by hand (`npm publish` with a one-time code) still works in an emergency, but that version has no provenance.

A pre-release goes through the same steps. A version with a suffix, such as `1.3.0-beta.0`, is published under the `next` dist-tag instead of `latest`, so `npm install typeorm-studio` doesn't pick it up, and its GitHub release is marked as a pre-release:

```sh
npm version prerelease --preid beta --no-git-tag-version   # 1.3.0-beta.0
# installed with: npm install typeorm-studio@next
```

The changelog needs a `## [1.3.0-beta.0]` section for it too.

---

## Checking the release

```sh
npm view typeorm-studio version          # the latest published version
npm view typeorm-studio dist-tags        # which version each tag points to
```

Then install it from the registry in a clean project and run it once:

```sh
npm install -D typeorm-studio
npx typeorm-studio -d src/data-source.ts
```

The package page is at `https://www.npmjs.com/package/typeorm-studio`.

---

## Publishing under a scope

If the unscoped name is taken, or you want the package tied to your account or organisation, rename it:

```jsonc
"name": "@your-scope/typeorm-studio"
```

Scoped packages are private by default, which needs a paid npm plan. To publish publicly:

```sh
npm publish --access public
```

You only need `--access public` on the first publish. Update the install commands in `README.md` to the new name.

---

## Fixing a bad release

You **cannot** reuse a version number, even after unpublishing it. Fix forward:

1. Fix the problem and publish a new patch version.
2. Mark the broken version so installers see a warning:

   ```sh
   npm deprecate typeorm-studio@1.2.1 "Broken build, use 1.2.2"
   ```

`npm unpublish typeorm-studio@<version>` is allowed only within 72 hours of publishing, and only if no other public package depends on it. Prefer deprecating.

If a pre-release was accidentally published as `latest`, point the tag back:

```sh
npm dist-tag add typeorm-studio@1.2.0 latest
```

---

## Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `ENEEDAUTH` / `need auth` | Not logged in | `npm login` |
| `E403 ... You do not have permission to publish` | The name belongs to someone else, or is too similar to an existing package | Use a scope or another name |
| `E403 ... cannot publish over the previously published versions` | That version already exists | `npm version patch` and publish again |
| `EOTP` / one-time password required | Two-factor authentication is on | Enter the code from your authenticator, or pass `--otp=123456` |
| `E402 Payment Required` | Publishing a scoped package without `--access public` | `npm publish --access public` |
| Users report old behaviour after a release | `dist/` was stale when published | Check the `prepublishOnly` script is still in `package.json`, then release a new patch |
| TypeScript users see `Cannot find module '<package>'` | A public type references an optional package | Keep its types out of exported signatures (see [What gets published](#what-gets-published)) |
| `ERR_PACKAGE_PATH_NOT_EXPORTED` | A user imports a file that isn't in the `exports` map | Re-export what they need from `src/index.ts` |
| `typeorm-studio: command not found` after install | `dist/cli.js` missing from the package | Run `npm run build`, then check `npm pack --dry-run` lists `dist/cli.js` |

---

## Release checklist

- [ ] `ui/vendor/` rebuilt if `ui-src/` or CodeMirror packages changed
- [ ] `npm run typecheck`, `npm run build` and `npm test` pass
- [ ] Database-specific suites run, if the release touches that code
- [ ] `npm pack` tarball installed and tried in a real project
- [ ] `CHANGELOG.md` heading has the version and date
- [ ] Version bumped with `npm version --no-git-tag-version`, and no tag pushed
- [ ] CI is green on the release pull request, and it is merged
- [ ] The *Release* workflow succeeded: tag and GitHub release created
- [ ] npm page shows the *Provenance* badge
- [ ] `npm view typeorm-studio version` shows the new version
