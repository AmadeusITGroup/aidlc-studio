# Changelog

All notable changes to AIDLC Studio are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Setup offers several harnesses (Kiro IDE, GitHub Copilot) for one project
  when the installed `aidlc` CLI sets them up together, and offers to add
  another harness to an installed project. The CLI answers through a dry run.
- When the installed CLI keeps harnesses apart, Setup says so for a project
  set up for another harness and leaves the project as it is.
- The System view has a Machine section (Git, bun when needed, the installed
  `aidlc` CLI, Machine Health) and a Workspace section (Setup, AIDLC Framework, Workspace
  Health). Doctor checks show under Machine Health when doctor `--json` names
  their section, and under Workspace Health otherwise. Git, bun and the CLI
  rows show status only; while the CLI, or bun for an AI-DLC version that
  needs it, is missing, Machine Health becomes Set Up My Machine.
- In the System view, each row has its own icon (Git, bun, CLI, health,
  framework...), coloured by its status. Only rows that do something show a
  button on the right on hover; status rows do nothing when clicked. The health check and workspace refresh run from
  the buttons on the Health and AIDLC Framework rows.
- A newer CLI release shows on the Installed CLI row ("1.2.3 (1.3.0
  available)") with an info icon and an update button, and as an info line
  under Machine Health, which stays green. Machine Health warns when the
  workspace's AIDLC Framework is newer than the installed CLI.
- New Set Up My Machine command installs the CLI and, when needed, bun on the
  machine without setting the workspace up.
- System panel **Plugins** row, in the Workspace section, listing the AI-DLC
  plugins composed into the workspace, with each plugin's version when one is
  recorded. Plugins shipped with the framework release are grouped under
  **Bundled** and show the AI-DLC release that brought them. Read from the
  framework's `tools/data/` files in the installed harness folder; updates
  when they change.

### Fixed

- When no `aidlc` CLI is installed, Setup waits for the official installer
  terminal to close and then sets the workspace up in the same run, instead
  of asking for Setup to be run again.
- Update Workspace no longer reports locally edited files when the CLI's plan
  counts no conflict (`conflict=0`).
- The CLI update check reports an available update when `aidlc update --check`
  exits with code 5, instead of an unknown latest version.
- Doctor results come from `aidlc doctor --json` (the text output is still
  read for older CLIs). The Health row shows the last result and lists the
  checks that need attention.
- Projects set up for GitHub Copilot are detected as installed (#19).
- VS Code Insiders and OSS builds are recognized.
- Messages say "the AI chat" instead of "Kiro chat".
- No IDE restart after the first setup: Studio picks up the PATH changes the
  installers made, for the window and for new terminals.
- The installer terminal no longer has to be closed: Studio reloads PATH and
  the System view as soon as the CLI appears or an installer command ends.
  Setup, Update and Doctor re-read PATH before they run. The System view also
  refreshes after an update, and when `aidlc config` runs in a terminal.
  On Windows, Studio looks for `aidlc.exe` and `aidlc.cmd`, so it sees the
  new CLI there too. From the login shell's PATH, only the folders holding a
  tool AI-DLC runs are added.
- The AWS install no longer installs bun: its native installer and the
  projects it sets up run without it.
- From AI-DLC 2.11.4 the installed `aidlc` CLI runs every hook and tool
  itself, so bun is not needed there either: the machine installer Studio
  launches skips it (`--skip-bun`, `-SkipBun`), and Setup and Set Up My
  Machine no longer ask for it. bun is still needed for an older installed
  CLI or workspace framework, and for a copied AI-DLC.
- The System view shows the bun row only when this AI-DLC needs bun,
  instead of a "Not needed" row.
- Switching intent from Studio runs `aidlc engine intent switch` when the
  `aidlc` CLI is installed, so it works without bun. A copied AI-DLC keeps
  using its bun tool.
- The Installed CLI row names the CLI that is installed: an AWS CLI used in
  a Kiro project is no longer shown as Amadeus.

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

[Unreleased]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/AmadeusITGroup/aidlc-studio/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/AmadeusITGroup/aidlc-studio/releases/tag/v0.1.0
