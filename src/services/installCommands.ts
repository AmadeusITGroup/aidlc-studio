import * as path from 'path';

/**
 * Pure, dependency-free builders for the OFFICIAL AI-DLC install commands and
 * the known `aidlc` binary locations, factored out so OS-branching is unit
 * tested without executing real installers. No `vscode` import — callers pass
 * the platform explicitly so tests are deterministic regardless of host OS.
 */

/**
 * Build the AWS official native-install one-liner for the given platform.
 * Windows pipes the remote PowerShell installer into `iex`; Unix pipes the
 * remote shell installer into `sh` — mirroring the upstream README exactly.
 *
 * The `-Yes` flag is passed on Windows so the installer skips its interactive
 * UAC-elevation confirmation prompt.  When the extension runs the installer
 * via `child_process.exec`, stdin is redirected (non-interactive), which
 * causes the installer to abort with "Run the install command from a normal
 * PowerShell window" if `-Yes` is absent.
 */
export function buildNativeInstallCommand(platform: NodeJS.Platform, scriptUrl: string): string {
  if (platform === 'win32') {
    // Download the script text first, then invoke it with -Yes so the
    // non-interactive UAC confirmation check is bypassed.  Using a script
    // block lets us pass named parameters to the piped script.
    return `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${scriptUrl}'))) -Yes"`;
  }
  return `curl -fsSL ${scriptUrl} | sh`;
}

/**
 * Ordered list of known `aidlc` binary locations for the given platform, used
 * to call the freshly-installed binary by absolute path when it isn't yet on
 * PATH in the current process.
 *
 * Windows: the installers put the binary in %LOCALAPPDATA%\aidlc\bin as
 * aidlc.exe, beside an aidlc.cmd launcher (older releases write only the
 * .cmd). The files must be named with their extension: these paths are also
 * checked with an exists test, which does not try PATHEXT the way a shell
 * does. The extensionless name and the legacy guesses are kept as fallbacks.
 */
export function aidlcBinaryCandidates(platform: NodeJS.Platform, home: string): string[] {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local');
    const binDir = path.win32.join(localAppData, 'aidlc', 'bin');
    return [
      path.win32.join(binDir, 'aidlc.exe'),
      path.win32.join(binDir, 'aidlc.cmd'),
      path.win32.join(binDir, 'aidlc'),
      // Legacy / fallback guesses
      path.win32.join(home, '.aidlc', 'bin', 'aidlc.exe'),
      path.win32.join(localAppData, 'aidlc', 'aidlc.exe'),
    ];
  }
  return [
    path.posix.join(home, '.aidlc', 'bin', 'aidlc'),
    path.posix.join(home, '.local', 'bin', 'aidlc'),
    '/usr/local/bin/aidlc',
  ];
}

/** Name of the terminal the official Amadeus installer runs in. */
export const INSTALLER_TERMINAL_NAME = 'AIDLC Installer';

/** A terminal launch spec: the shell to open and the line to send to it. */
export interface InstallerTerminal {
  shellPath: string;
  command: string;
}

/**
 * Build the OFFICIAL Amadeus AI-DLC 2.10 "Set up your machine" command
 * (README section 1) for the given platform, plus the shell it must run in.
 *
 *  - Windows (PowerShell, NOT as administrator): download the ps1 to %TEMP%,
 *    run it, then delete it. Download-then-run is the only valid shape
 *    (`-File <url>` and `irm | iex` do not work with this installer).
 *  - macOS / Linux: `bash <(curl -fsSL <url>)`. Process substitution needs
 *    bash, so the terminal is bash (not sh).
 *
 * `command` is the README command, shown to the user for a manual install.
 * The line Studio sends to the terminal is buildInstallerTerminalLine.
 *
 * No skip flags by default: the README base command has none. `skipBun` adds
 * `--skip-bun` / `-SkipBun`, for when the release it installs needs no bun
 * (BUN_NOT_NEEDED_FROM in variants.ts; on hold, so no caller sets it yet).
 * No `--preview`, and the interactive terminal lets the installer's
 * credentials prompt work.
 */
export function buildAmadeusInstallerTerminal(
  platform: NodeJS.Platform,
  urls: { unix: string; windows: string },
  options: { skipBun?: boolean } = {}
): InstallerTerminal {
  if (platform === 'win32') {
    return {
      shellPath: 'powershell.exe',
      command:
        '$f = Join-Path $env:TEMP "install-aidlc.ps1"; ' +
        `curl.exe -fsSL ${urls.windows} -o $f; ` +
        `powershell -ExecutionPolicy Bypass -File $f${options.skipBun ? ' -SkipBun' : ''}; ` +
        'Remove-Item $f',
    };
  }
  return {
    shellPath: '/bin/bash',
    command: `bash <(curl -fsSL ${urls.unix})${options.skipBun ? ' --skip-bun' : ''}`,
  };
}

/**
 * The line Studio sends to the installer terminal: the installer, made to
 * exit its terminal only when it succeeds. The terminal then closes by itself
 * and Setup carries on. On failure the terminal stays open, so the error can
 * be read.
 *
 *  - Windows: the README command, then `exit` when `$LASTEXITCODE` is 0. A
 *    failed download leaves no script, so `powershell -File` fails too.
 *  - macOS / Linux: NOT the README's `bash <(curl ...)`. When curl fails (no
 *    network, HTTP 404), the process substitution is empty: bash runs an
 *    empty script and exits 0, so the terminal would close on a failure.
 *    Like the Windows command, it downloads the script to a temp file first,
 *    runs it only when the download worked, deletes it, and exits only when
 *    both steps succeeded. The script runs in the same bash with the same
 *    terminal, so the installer's prompts work as with the README command.
 */
export function buildInstallerTerminalLine(
  platform: NodeJS.Platform,
  urls: { unix: string; windows: string },
  options: { skipBun?: boolean } = {}
): string {
  if (platform === 'win32') {
    const { command } = buildAmadeusInstallerTerminal(platform, urls, options);
    return `${command}; if ($LASTEXITCODE -eq 0) { exit }`;
  }
  return (
    'f="$(mktemp "${TMPDIR:-/tmp}/install-aidlc.XXXXXX")" && ' +
    `curl -fsSL ${urls.unix} -o "$f" && ` +
    `bash "$f"${options.skipBun ? ' --skip-bun' : ''}; ` +
    's=$?; rm -f "$f"; [ "$s" -eq 0 ] && exit'
  );
}

/**
 * One-line hint with the exact official command, for error messages shown
 * when an Amadeus flow fails and the user must run the installer by hand.
 */
export function amadeusManualInstallHint(
  platform: NodeJS.Platform,
  urls: { unix: string; windows: string }
): string {
  const { command } = buildAmadeusInstallerTerminal(platform, urls);
  const where = platform === 'win32' ? 'PowerShell (not as administrator)' : 'a bash terminal';
  return `To install it manually, run this in ${where}: ${command}`;
}

/**
 * The README next steps shown right after the installer terminal is launched.
 */
export function amadeusInstallNextSteps(platform: NodeJS.Platform): string {
  const after =
    platform === 'win32'
      ? 'It must run in PowerShell, not as administrator. When it succeeds, the terminal closes by itself: ' +
        'AIDLC Studio then adds the new PATH to this window and to new terminals, no restart needed.'
      : 'When it succeeds, the terminal closes by itself: AIDLC Studio then adds the new PATH to this window ' +
        'and to new terminals, no restart needed.';
  return (
    `The Amadeus AI-DLC installer is running in the "AIDLC Installer" terminal. ${after} ` +
    'If you skipped the credentials prompt, ' +
    'run `eve credentials amaiisdom <your-username>` before the first workflow.'
  );
}

/**
 * Build the access probe for a URL-gated installer: a short-timeout HEAD
 * request. `curl.exe` on Windows (so PowerShell's `curl` alias is never hit);
 * `curl` elsewhere. `-f` makes HTTP 4xx/5xx a non-zero exit.
 */
export function buildAccessProbeCommand(platform: NodeJS.Platform, url: string): string {
  const curl = platform === 'win32' ? 'curl.exe' : 'curl';
  return `${curl} -fsS -I --max-time 10 "${url}"`;
}

/**
 * True when `aidlc doctor` output says `aidlc` resolves only through the
 * interactive PATH (so the IDE's hook shells can't find it). The official fix
 * is `aidlc config runtime`.
 */
export function doctorReportsInteractiveOnlyPath(text: string | undefined): boolean {
  return /interactive[\s-]+only|only\s+(?:through|via|in)\s+the\s+interactive|interactive\s+PATH/i.test(
    text ?? ''
  );
}

/**
 * True when `aidlc config` output/error reports a file conflict. Its plan
 * summary always ends with a count (`... remove=0 conflict=0`): a zero count
 * is no conflict.
 */
export function reportsConfigConflict(text: string | undefined): boolean {
  return /conflict/i.test((text ?? '').replace(/\bconflict=0\b/gi, ''));
}

/**
 * Refusals `aidlc config` explains itself, each matched on its own line:
 *  - a project set up with a newer AI-DLC than this computer has (core
 *    2.11.5+, exit 5): `Nothing changed: this project was set up with AI-DLC
 *    <release>, and this computer is on <yours>. To carry on: ...`;
 *  - a project with several harnesses: `... pass one --harness <name>`;
 *  - a harness the project does not use: `project uses <h>; refusing <name>`;
 *  - a section run before setup: `... requires an installed project harness`;
 *  - a harness a release does not allow beside an installed one (exit 4):
 *    `harness <h> shares <file> with installed <h2>; they cannot coexist in
 *    one project`.
 */
const CONFIG_REFUSALS = [
  /Nothing changed:[^\r\n]*/,
  /[^\r\n]*pass one --harness[^\r\n]*/,
  /[^\r\n]*; refusing [^\r\n]*/,
  /[^\r\n]*requires an installed project harness[^\r\n]*/,
  /[^\r\n]*cannot coexist in one project[^\r\n]*/,
];

/**
 * The CLI's own line for a refusal `aidlc config` explains itself (see
 * CONFIG_REFUSALS), without its `error:` prefix; null when there is none.
 */
export function configRefusalLine(text: string | undefined): string | null {
  for (const refusal of CONFIG_REFUSALS) {
    const match = (text ?? '').match(refusal);
    if (match) { return match[0].trim().replace(/^error:\s*/i, ''); }
  }
  return null;
}

/**
 * Whether the installed CLI would set a harness up beside a project's
 * installed ones, read from `aidlc config --harness <h> --dry-run` there:
 *  - allowed: the plan ran (null `failure`), or the CLI only asks to refresh
 *    an installed harness first (an install that predates shared onboarding,
 *    or a shared block from a different release), which setup does anyway
 *    before adding one;
 *  - refused: the release keeps them apart (`... cannot coexist in one
 *    project`, or a shared engine dir);
 *  - unknown: anything else (no CLI, an unrelated failure).
 */
export type HarnessAdditionVerdict = 'allowed' | 'refused' | 'unknown';

export function harnessAdditionVerdict(failure: string | null): HarnessAdditionVerdict {
  if (failure === null) { return 'allowed'; }
  if (/predates shared onboarding|from a different release/i.test(failure)) { return 'allowed'; }
  if (/cannot coexist in one project/i.test(failure)) { return 'refused'; }
  return 'unknown';
}

/**
 * True when `aidlc config` stopped on purpose and said what to do next: a
 * file conflict, or a refusal it explains itself (configRefusalLine).
 * Retrying with another binary, with `--harness` or the installer cannot help.
 */
export function configStoppedOnPurpose(text: string | undefined): boolean {
  return reportsConfigConflict(text) || configRefusalLine(text) !== null;
}

/**
 * Build the Amadeus official one-click repo-installer invocation for the given
 * platform. The script is a LOCAL file inside the cloned repo (not a remote
 * URL), so Windows runs it with `-File` and Unix invokes it with `sh`.
 *
 * LEGACY (AI-DLC 2.5 layout): the `-Target`/`-Harness` flags are legacy-only on
 * the 2.10+ installer. Retained ONLY for the explicit git-clone-copy custom
 * fork path; the Amadeus variant never uses this.
 */
export function buildRepoInstallerCommand(
  platform: NodeJS.Platform,
  scriptDir: string,
  targetDir: string,
  harness: string
): string {
  if (platform === 'win32') {
    const scriptPath = path.win32.join(scriptDir, 'install-aidlc.ps1');
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}" -Target "${targetDir}" -Harness ${harness}`;
  }
  const scriptPath = path.posix.join(scriptDir, 'install-aidlc.sh');
  return `sh "${scriptPath}" --target "${targetDir}" --harness ${harness}`;
}
