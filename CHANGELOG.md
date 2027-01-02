# Changelog

All notable changes to AIDLC Studio are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2027-01-02
### Added
- Agent Office: a live, read-only view of the AI-DLC agents as a virtual
  office (AIDLC Studio: Open Agent Office, or Agent Office in the System
  view). It shows which agent leads the current stage and what it is doing,
  support agents, reviewer agents and their READY or NOT-READY verdict, and
  a banner when the workflow is waiting for your answer or approval. An
  activity feed lists events newest first. It follows the active space and
  intent, updates as the framework writes its state file and audit trail,
  and adapts its layout to the panel size.

## [1.0.3] - 2027-01-01
### Security
- Resolved the open Dependabot alerts for `minimatch` (GHSA-g3hv-75wg-m249,
  GHSA-c859-jr93-m5j4). `npm audit` now reports no vulnerabilities. These
  packages are build tools only and are not shipped in the extension.
### Changed
- Upgraded ESLint to 10 and typescript-eslint to 8, and moved the lint
  configuration to `eslint.config.mjs`. Bumped `cross-spawn` to 7.1.2.
- Errors re-thrown by Setup, Update and intent switching now keep the
  original error as their cause.

## [1.0.2] - 2026-12-16

### Fixed

- Archived intents are no longer shown as active. When the `active-intent`
  pointer is missing, the fallback scan now skips intents marked `archived` in
  `intents.json` and reports no active intent when none remain, matching
  `aidlc engine intent list`.

## [1.0.1] - 2026-12-16

### Added

- Setup offers several harnesses (Kiro IDE, GitHub Copilot) for one project
  when the installed `aidlc` CLI sets them up together, and offers to add
  another harness to an installed project. The CLI answers through a dry run.
  When the CLI keeps harnesses apart, Setup says so and leaves the project as
  it is. The buttons name the harness they set up.
- The System view has a Machine section (Git, bun when needed, Installed CLI,
  Machine Health) and a Workspace section (Setup, AIDLC Framework, Plugins,
  Workspace Health). Each row has its own icon, coloured by its status. Only
  rows that do something show a button on hover; status rows do nothing when
  clicked.
- New Set Up My Machine command: installs the `aidlc` CLI and, when needed,
  bun, without setting the workspace up. While one of them is missing,
  Machine Health becomes Set Up My Machine.
- A newer CLI release shows on the Installed CLI row ("1.2.3 (1.3.0
  available)") with an update button, and as an info line under Machine
  Health. Machine Health warns when the workspace's AIDLC Framework is newer
  than the installed CLI.
- Plugins row listing the AI-DLC plugins composed into the workspace, with
  their versions. Plugins shipped with the framework release are grouped
  under Bundled.
- The Health rows show the last `aidlc doctor` result and list the checks
  that need attention. Doctor warnings also show in a notification, and a
  check's fix command is copied by clicking it.
- For contributors: `scripts/reset-test-machine.sh` and `.ps1` put a test
  machine back to "AI-DLC never installed". With `--project` / `-Project`,
  they also remove what `aidlc config` wrote in a test project.

### Changed

- First setup with no `aidlc` CLI: Setup waits for the official installer
  terminal and sets the workspace up in the same run. The terminal closes by
  itself when the install succeeds and stays open on a failure. Before,
  Setup stopped after launching the installer and had to be run again.
- No IDE restart after installing: Studio picks up the PATH changes the
  installers made, for the window and for new terminals. It reloads PATH and
  the System view as soon as the CLI appears or an installer command ends,
  and Setup, Update and Doctor re-read PATH before they run. From the login
  shell's PATH, only the folders holding a tool AI-DLC runs are added.
- Setup installs the harness matching the editor on a new project.
  Reinstall and Update Workspace keep the project's installed harness.
- Setup on a workspace that is already set up installs only what the
  machine is missing.
- The AWS install no longer installs bun, and the System view shows the bun
  row only when the AI-DLC in use needs bun. Installs through the `aidlc`
  CLI of the Amadeus variant still need it.
- Switching intent runs `aidlc engine intent switch` when the `aidlc` CLI is
  installed, so it works without bun. A copied AI-DLC keeps its bun tool.
- Update Workspace and Refresh Workspace use the same wording, and skip the
  confirmation when the dry run shows nothing to change.
- Messages say "the AI chat" instead of "Kiro chat".

### Fixed

- Projects set up for GitHub Copilot are detected as installed (#19).
- VS Code Insiders and OSS builds are recognized.
- When `aidlc config` refuses a change and explains why (several harnesses,
  a harness the project does not use, a project set up with a newer AI-DLC,
  harnesses that cannot coexist), Setup shows the CLI's message as-is,
  without retrying or rerunning the installer.
- Update Workspace no longer reports locally edited files when the CLI's
  plan counts no conflict (`conflict=0`).
- The CLI update check reports an available update when `aidlc update
  --check` exits with code 5, instead of an unknown latest version.
- Doctor results come from `aidlc doctor --json` (the text output is still
  read for older CLIs).
- A missing `aidlc` CLI fails Machine Health and leaves Setup not done.
  Refresh re-detects the CLI, and a leftover settings file is no longer taken
  for an install.
- The Installed CLI row names the CLI that is installed: an AWS CLI used in
  a Kiro project is no longer shown as Amadeus.
- Windows: Studio finds `aidlc.exe` as well as `aidlc.cmd`, the PowerShell
  installer one-liner runs when Studio streams it, and intent switch keeps
  Windows paths intact.

### Security

- Build and test dependencies updated to clear the npm audit critical and
  high findings (vitest 4, @vscode/vsce 4, and refreshed transitive
  packages). The extension ships no runtime dependencies.

## [1.0.0] - 2026-11-16

### Changed

- Open-source readiness: rewrote `README.md`, added `CODE_OF_CONDUCT.md`,
  `CHANGELOG.md`, issue/PR templates, and removed internal-only files.

## [0.3.0]

### Added

- AI-DLC variant selector during setup. The **AWS** variant is the default; the
  **Amadeus** variant is available as an option.
- AWS variant installs through the native installer (`install.sh` /
  `install.ps1`) followed by `aidlc config --harness kiro-ide`; the Amadeus
  variant installs by cloning the repo and copying the framework into place.
- Extension self-update: checks GitHub releases and can download and install the
  latest `.vsix`.

### Changed

- The variant is chosen only during Setup. There is no persistent post-install
  selector and changing it does not trigger an automatic reinstall.

## [0.2.0]

### Added

- Analytics dashboard webview with per-intent analytics.
- Dependency graph: a force-directed, draggable node-link view of workflow
  relationships.
- Timeline view, Welcome page, and agent dashboard.
- `bun` installer that configures PATH for non-interactive shells on macOS and
  Windows.

### Changed

- Artifacts view shows only real framework files that exist on disk.
- Phase completion logic now accounts for both completed and skipped stages and
  surfaces the active scope.
- System view reordered (Setup, bun, Health, AIDLC Version, Extension,
  Analytics, Documentation) and the framework version row renamed to
  **AIDLC Version**.

## [0.1.0]

### Added

- Initial release of AIDLC Studio for Kiro / VS Code.
- Guided setup that clones and installs the AI-DLC framework.
- System view with setup, health (`/aidlc --doctor`), and version status.
- Workflow Progress, Stages, Artifacts, and Intents tree views.
- Stage approval UI (approve, request changes, skip) and artifact review.
- Read-only companion over AI-DLC framework files the extension reads
  framework state and never writes to framework or user project files.

[Unreleased]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v1.0.2...HEAD
[1.0.2]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.9.0...v1.0.0
[0.3.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/AmadeusITGroup/aidlc-studio/releases/tag/v0.1.0
