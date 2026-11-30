# Contributing to Nodstep

Thank you for helping to improve Nodstep. Contributions of every size are
welcome: bug reports, documentation, use cases, integrations, tests and
code.

## Before you start

- **Bugs and questions:** search the existing issues first, then open a new
  one with the steps to reproduce the problem.
- **Larger changes:** open an issue to discuss the approach before writing
  code, so that the work fits the direction of the project.
- **Security problems:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **Data:** use fictional or anonymised examples in issues, tests and example
  workflows. Never include real names, addresses, documents or credentials.

Everyone taking part is expected to follow the
[code of conduct](CODE_OF_CONDUCT.md).

## Development setup

Requirements: Node.js 22.19 or later, pnpm (the version is set in
`package.json`) and PostgreSQL.

```bash
pnpm install
pnpm build
```

The [technical guide](docs/technical-guide.md#development) explains how to run
the API, the worker and the web interface in development, and which settings
they need.

## Tests

The API tests run against a PostgreSQL database. By default they use
`postgres://localhost:5432/nodstep_test`; set `TEST_DATABASE_URL` to use
another one.

```bash
createdb nodstep_test
pnpm typecheck
pnpm test
```

Every change should keep the type check and all tests passing. A bug fix comes
with a test that fails without it; a new feature comes with tests that show
what it does.

## Guidelines

- **Keep it generic.** Nodstep is for any company. Features should work without
  assumptions about a particular industry, country or business system.
- **Keep it lean.** Prefer a small, clear change over a general framework.
  Add a dependency only when it is clearly worth it.
- **Security first.** Treat everything that arrives from outside (email,
  documents, AI output, connected systems) as untrusted. Changes to sign-in,
  permissions, the action gate, email verification or connectors need extra
  care and tests.
- **Plain language in the interface.** Messages shown to people say what
  happened and what to do next, without technical jargon.
- **Code style.** TypeScript throughout. Follow the style of the surrounding
  code. Comments explain why, not what.
- **Database changes.** Change `apps/api/src/db/schema.ts`, then run
  `pnpm db:generate` to create a migration. Do not edit a migration that has
  been released.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make the change, with tests and documentation where needed.
3. Run `pnpm typecheck` and `pnpm test`.
4. Open a pull request that explains why the change is needed, what it changes
   and how it was tested.

Continuous integration runs the type check, the tests and the build on every
pull request. A maintainer reviews each pull request before it is merged.

## Releasing

For maintainers. Installed servers tell their admins about a new version by
reading the latest GitHub Release, so a version counts as released once its
Release is published.

1. Set the new version in `package.json`, `apps/api/package.json`,
   `apps/web/package.json` and `packages/shared/package.json`. The server
   reports the one in `apps/api/package.json`.
2. Give the version its own section in `CHANGELOG.md`, with the date, and call
   out anything that needs action when upgrading.
3. Merge to `main`, then tag and publish the release with that section as its
   notes, for example:

   ```bash
   git tag v0.2.0 && git push origin v0.2.0
   gh release create v0.2.0 --title "Nodstep 0.2.0" --notes-file notes.md
   ```

   Only a tag of the form `v1.2.3` counts. A release marked as a pre-release
   is not announced.

## Developer Certificate of Origin

Contributions are accepted under the
[Developer Certificate of Origin](https://developercertificate.org/) (DCO).
By signing off a commit, you confirm that you wrote the change or otherwise
have the right to submit it under the project's licence. Sign off every commit:

```bash
git commit -s
```

This adds a `Signed-off-by` line with your name and email address. There is no
separate contributor licence agreement.

## Licence

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
