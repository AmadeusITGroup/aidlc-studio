# Contributing

Thanks for helping improve AIDLC Studio. By participating, you agree to abide by the project's [Code of Conduct](CODE_OF_CONDUCT.md).

## Start With an Issue

Before writing code, please open an issue so we can agree on the problem and approach first. This avoids duplicated effort and wasted work on changes that may not be accepted.

- **Bugs** — open a [bug report](https://github.com/AmadeusITGroup/aidlc-studio/issues/new?template=bug_report.md) with steps to reproduce, what you expected, and what happened.
- **Features or changes** — open a [feature request](https://github.com/AmadeusITGroup/aidlc-studio/issues/new?template=feature_request.md) describing the use case before you start building.
- **Questions or ideas** — use [Discussions](https://github.com/AmadeusITGroup/aidlc-studio/discussions) rather than an issue.
- **Security vulnerabilities** — do **not** open a public issue. Report privately via a [security advisory](https://github.com/AmadeusITGroup/aidlc-studio/security/advisories/new) and see [SECURITY.md](SECURITY.md).

For anything beyond a trivial fix (typos, small docs), wait for a maintainer to confirm the issue before opening a pull request.

## Fork and Branch

This project uses the standard GitHub fork-and-pull-request workflow. You do not have write access to the main repository, so work from your own fork.

1. **Fork** the repository to your own account using the **Fork** button on GitHub.
2. **Clone your fork** and add the upstream remote:

   ```bash
   git clone https://github.com/<your-username>/aidlc-studio.git
   cd aidlc-studio
   git remote add upstream https://github.com/AmadeusITGroup/aidlc-studio.git
   ```

3. **Create a branch** off an up-to-date `main`. Use a short, descriptive name:

   ```bash
   git fetch upstream
   git checkout -b fix/welcome-logo-uri upstream/main
   ```

   Do not work directly on `main` — keep it clean so you can sync it with upstream.

4. **Keep your branch current** by rebasing on upstream `main` as it moves:

   ```bash
   git fetch upstream
   git rebase upstream/main
   ```

## Development Setup

Requirements: Node.js 24 and npm. CI runs on Node 24 on Linux, macOS and Windows.

```bash
npm ci
npm run compile
```

Press `F5` in VS Code or Kiro to launch the Extension Development Host.

### Testing first-time setup on a clean machine

To test Setup as on a new computer, reset the AI-DLC install of your **test**
machine first. The scripts remove the `aidlc` CLI, bun, the PATH changes
the installers made, and AIDLC Studio itself. They show the plan and ask you
to type `RESET` before changing anything:

```bash
scripts/reset-test-machine.sh --dry-run                     # macOS / Linux: show the plan only
scripts/reset-test-machine.sh --project ~/work/test-pod     # also clean a test project
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\reset-test-machine.ps1 -DryRun
```

`--prerequisites` / `-Prerequisites` also removes Git and Python 3.12 (Homebrew
on macOS, winget on Windows; never on Linux). Quit the IDE completely afterwards.

## Commits

- Reference the issue you're addressing (for example, `Fixes #123`) in the commit body or the pull request description.
- Write focused commits with clear messages explaining the *why*, not just the *what*.
- Do not commit credentials, personal data, or generated build/package output (`out/`, `*.vsix`).

## Before Opening a Pull Request

Run the checks that apply to your change and make sure they pass:

```bash
npm run lint
npx tsc --noEmit
npm test
```

- Add or update tests for any behavior change.
- Keep the change focused — unrelated refactors belong in a separate issue and PR.
- If your change affects users, update `CHANGELOG.md` and bump the version (see below).

### Changelog and version (for changes that affect users)

Bump the version and add a `CHANGELOG.md` entry only when your pull request changes what users get. Every version bump on `main` creates a release, so internal changes are merged without one.

| Your change | Version bump | Changelog entry |
|---|---|---|
| **User-facing**: behavior, UI, webviews, commands, settings, menus or views (`package.json` `contributes`), icons and resources, dependencies that ship in the VSIX | Required | Required |
| **Internal**: `AGENTS.md`, `CONTRIBUTING.md` and other contributor docs, CI/CD workflows, `.github/` templates, `.kiro/` steering, tests, lint or build config, dev-only dependencies, refactors with no behavior change | No | No |

If a PR mixes both, treat it as user-facing. If you are not sure, say so in the PR description and the reviewer will decide.

For a user-facing change:

1. **Choose the version** with [Semantic Versioning](https://semver.org/), starting from the version on `main`:
   - **Patch** (`1.0.2` → `1.0.3`): bug fixes.
   - **Minor** (`1.0.2` → `1.1.0`): new features that do not break existing behavior.
   - **Major** (`1.0.2` → `2.0.0`): breaking changes.
2. **Set it** without creating a tag. This updates `package.json` and `package-lock.json`:

   ```bash
   npm version 1.0.4 --no-git-tag-version
   ```

3. **Add a changelog section** directly under the empty `## [Unreleased]` heading, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):

   ```markdown
   ## [Unreleased]

   ## [1.0.4] - 2027-01-15
   ### Fixed
   - Archived intents are no longer shown as active.
   ```

   Write entries for users: what they can now do, what looks or behaves differently, what was fixed. Do not list internal work such as CI, tooling, lint rules, dev dependencies, refactors or tests, even if your PR also contains some.
4. **Keep them in the same commit** as the change. If the PR is squashed to a single commit, the changelog and version change are part of it.
5. **If `main` moves on** to a newer version before your PR merges, rebase and take the next version after the one on `main`.

### What CI checks

Every pull request runs these checks. A PR can be merged when they pass and an admin has approved it.

- **Build, Lint & Test** on Linux, macOS and Windows.
- **Changelog & Version**: fails if the version changed without a matching `CHANGELOG.md` section, if the version is not higher than `main`, or if a changelog section was added without a version bump. It warns (without failing) when files users usually notice changed without a version bump.
- **Security Scan**: `npm audit` and Trivy. High or critical findings that already exist on `main` are shown as warnings; they do not block your PR, but they block the next release.
- **Dependency Review** (when `package.json` or `package-lock.json` changes): fails if your PR adds a dependency with a known high or critical vulnerability.
- **CodeQL**: code scanning for the TypeScript code and the workflows.
- **Package VSIX**: checks that the extension still packages.

### How releases work

Releases are automatic. You never create tags or releases by hand.

1. A PR that bumps the version is merged to `main`.
2. CI runs the checks again on `main`, builds the VSIX once, and creates the GitHub Release `vX.Y.Z` for that exact commit. The release notes are the version's section from `CHANGELOG.md`, and the VSIX, `checksums.txt` and SLSA provenance are attached.
3. The same VSIX is published to the VS Code Marketplace and Open VSX.

A PR that does not change the version (an internal change) is merged without a release. If publishing to a registry fails, a maintainer can retry it with the **Publish (manual)** workflow, which re-publishes the files attached to an existing release without rebuilding.

## Opening the Pull Request

1. Push your branch to your fork:

   ```bash
   git push -u origin fix/welcome-logo-uri
   ```

2. Open a pull request from your fork's branch against `AmadeusITGroup/aidlc-studio`'s `main` branch.
3. In the description, link the issue (`Closes #123`), explain the problem, the approach, any user-visible effects, and the checks you ran. Fill out the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).
4. Keep the PR up to date with `main` and respond to review feedback. A maintainer will review the change and required CI checks before merging.

Thanks again for contributing.
