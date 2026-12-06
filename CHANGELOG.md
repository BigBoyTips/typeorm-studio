# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[semantic versioning](https://semver.org/).

## [Unreleased]

### Changed

- Development dependencies updated: `@codemirror/commands` 6.11.2,
  `@codemirror/lint` 6.9.8, `@codemirror/view` 6.44.2, `@types/node` 26.6.11,
  `mysql2` 3.26.1 and `better-sqlite3` 13.2.0.
- The `typeorm` peer dependency range is now `^0.3.31` (was `^0.3.0`).
- pnpm only runs install scripts for `esbuild`.

### Security

- Fixed advisories in development dependencies, reported by `pnpm audit`:
  - `glob` 10.5.0 (absolute `ignore` pattern bypassed when the path contains
    braces; `AbortSignal` cancellation bypass) is now pinned to 15.0.0 or later.
  - `minimatch` 9.0.9 (denial of service through globparts amplification;
    `minimatch.escape()` output matching more or less than the literal input)
    is now pinned to 11.0.10 or later.
- Dropped the deprecated `prebuild-install` by moving to `better-sqlite3` 13.
- These packages are only used while developing and testing Studio and are not
  shipped. The published package depends only on `reflect-metadata`, so users
  were not affected.

## [1.2.1]

### Removed

- The AI assistant ("Ask AI" in the filter menu and the SQL view), the `ai`
  procedure, the `ai` handler option and the `askAi` export. Studio no longer
  has `@anthropic-ai/sdk` as an optional peer dependency.

### Fixed

- Saving an edit to a row that was deleted in the meantime now reports "Row no
  longer exists" on every TypeORM 0.3 release. Early 0.3 versions failed with
  `repo.exist is not a function`.

## [1.2.0] - 2026-11-22

### Changed

- Requires Node.js 20 or later.
- `@anthropic-ai/sdk` is no longer installed automatically. It is now an
  optional peer dependency: install it yourself to use the AI assistant.
- The package now has an `exports` map. Import from `typeorm-studio`;
  deep imports such as `typeorm-studio/dist/adapter` are no longer allowed.
- The UI's files are served gzip-compressed with ETags, so reloads re-use the
  browser's copy instead of downloading about 590 KB again.
- Query Insights does its SQL parsing once per distinct statement instead of on
  every query, which lowers the overhead on your app's own queries.
- Column type detection, entity lookups and the table metadata sent to the UI
  are computed once and reused.

### Fixed

- The MongoDB example's `objectId` column no longer fails the TypeScript check.
