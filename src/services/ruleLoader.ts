import * as vscode from 'vscode';
import * as path from 'path';
import { Shell } from './shell';
import {
  AidlcHarness,
  AidlcVariant,
  getDefaultVariant,
  getVariant,
  HARNESS_LABELS,
  harnessCliName,
  resolveHarness,
} from './variants';
import {
  aidlcBinaryCandidates,
  amadeusInstallNextSteps,
  buildAmadeusInstallerTerminal,
  buildNativeInstallCommand,
  buildRepoInstallerCommand,
  closeTerminalOnSuccess,
  configRefusalLine,
  configStoppedOnPurpose,
  doctorReportsInteractiveOnlyPath,
  HarnessAdditionVerdict,
  harnessAdditionVerdict,
  INSTALLER_TERMINAL_NAME,
  reportsConfigConflict,
} from './installCommands';
import { readAidlcInstall } from './aidlcInstallReader';
import { detectCliPresence } from './cliPresence';
import { refreshToolPath } from './toolPath';
import {
  detectInstalls,
  detectWorkspaceInstall,
  InstalledHarness,
  installMatchesHost,
  installsDisplayName,
  WorkspaceInstall,
} from './harnessLayout';
import { classifyVariant } from './variantDetector';
import {
  applyPathExport,
  buildPathExportBlock,
  nonInteractiveShellEnvFiles,
} from './pathExport';
import * as fs from 'fs';
import * as os from 'os';

/**
 * Thrown when a variant's repository can't be reached because the user lacks
 * access (private/SSO repo, failed auth, or repo-not-found). Carries the
 * variant label and repo URL so callers can show a friendly, variant-aware
 * message ("you don't have access to this version") instead of raw git output.
 */
export class RepoAccessError extends Error {
  constructor(
    message: string,
    readonly variantLabel: string,
    readonly repoUrl: string
  ) {
    super(message);
    this.name = 'RepoAccessError';
  }
}

/**
 * Thrown when `aidlc config` refused on purpose and said why itself (see
 * configRefusalLine): e.g. a harness a release does not allow beside an
 * installed one, or (core 2.11.5+) a project set up with a newer AI-DLC than
 * this computer has. The message is the CLI's own line, or the commands to
 * run when Studio cannot refresh the project by itself, to show the user
 * as-is; no retry, other binary or installer rerun can help.
 */
export class AidlcConfigStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AidlcConfigStoppedError';
  }
}

/** How setup configures the project (see RuleLoader.configureProject). */
export interface ConfigureOptions {
  /** Also set up the host IDE's harness beside the installed ones, when it is not one of them. */
  addHostHarness?: boolean;
  /**
   * Harnesses to set up, in order: on a new project instead of the host
   * IDE's alone, on an installed one beside its harnesses (after refreshing
   * them). Setup only passes harnesses the CLI allows together (see
   * probeHarnessAddition and harnessesAllowedTogether).
   */
  harnesses?: AidlcHarness[];
}

/** globalState key: what each CLI release answered when asked to set two harnesses up together. */
const HARNESS_PAIRS_KEY = 'aidlc.harnessPairs';

/**
 * What a failed command printed (stderr, then stdout, which Shell attaches to
 * its errors); the error message when it carries neither.
 */
function cliOutput(error: Error): string {
  const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
  const printed = [stderr, stdout]
    .filter((text): text is string => typeof text === 'string' && text.trim() !== '')
    .map((text) => text.trim())
    .join('\n');
  return printed || error.message;
}

/** ` --harness <name>` for a named harness, '' for the CLI's own choice. */
function harnessFlag(harness: string | undefined): string {
  return harness ? ` --harness ${harness}` : '';
}

export class RuleLoader {
  private clonedRepoPath: string | null = null;
  private activeVariant: AidlcVariant = getDefaultVariant();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly outputChannel?: vscode.OutputChannel
  ) { }

  /**
   * Set the variant to install. Called by the Setup command after the user picks.
   * Persists the choice to workspaceState so it survives extension restarts.
   *
   * NOTE: for 'custom' variants (rulesSource override), we persist the base
   * variant id ('aws') rather than 'custom', because 'custom' is not a real
   * AIDLC_VARIANTS entry and getVariant('custom') would fall back to aws anyway.
   * The rulesSource setting itself is the durable override — it is re-applied
   * by getVariant() on every activation.
   */
  setVariant(variant: AidlcVariant): void {
    this.activeVariant = variant;
    // Persist the underlying id; 'custom' is a transient overlay, not a stored id.
    const persistId = variant.id === 'custom' ? 'aws' : variant.id;
    this.context.workspaceState.update('aidlc.variantId', persistId);
  }

  /**
   * Restore the variant on extension activation so version checks, updates, and
   * doctor commands all target the right repo for an already-configured
   * workspace.
   *
   * Strategy (in priority order):
   *  1. AUTHORITATIVE — on-disk install metadata (`readAidlcInstall()`): the
   *     installer's own `aidlc.settings.json` / `versions/<ver>/version.json`
   *     carry the real variant and keep working even when the `aidlc` binary
   *     can't be executed (e.g. the F5 host). This OVERRIDES a stale persisted
   *     value and reconciles the cache so it self-heals.
   *  2. Persisted variant id in workspaceState (set by setVariant()).
   *  3. File heuristic: `.kiro/tools/aidlc-utility.ts` present → Amadeus;
   *     AWS native does not ship this file.
   *  4. Binary `--version` probe: classify the stdout (amadeus vs a plain
   *     awslabs semver → AWS).
   *  5. Default AWS (no persistence).
   *
   * Returns the resolved variant so callers (extension.ts) can sync it into
   * other services (e.g. UpdateChecker) immediately.
   */
  async restoreVariant(): Promise<AidlcVariant> {
    // 1. AUTHORITATIVE: on-disk install metadata.
    const install = await readAidlcInstall();
    if (install) {
      this.setResolved(install.variantId, 'on-disk install metadata');
      return this.activeVariant;
    }

    // 2. Persisted id.
    const persistedId = this.context.workspaceState.get<string>('aidlc.variantId');
    if (persistedId) {
      this.activeVariant = getVariant(persistedId);
      this.outputChannel?.appendLine(
        `Variant resolved from persisted workspaceState: ${persistedId}`
      );
      return this.activeVariant;
    }

    // 3. File heuristic: the bun tool entry point marks an Amadeus/custom clone.
    //    A weak guess: core ships aidlc-utility.ts in every harness's engine
    //    dir, AWS Kiro installs included, so with no install metadata and no
    //    saved variant an AWS Kiro project is taken for Amadeus. Only `.kiro/`
    //    is checked, so AWS copilot projects (`.aidlc/`) at least are not.
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (workspaceFolder) {
      const bunToolUri = vscode.Uri.joinPath(
        workspaceFolder.uri, '.kiro', 'tools', 'aidlc-utility.ts'
      );
      try {
        await vscode.workspace.fs.stat(bunToolUri);
        this.setResolved('amadeus', 'workspace file heuristic (aidlc-utility.ts)');
        return this.activeVariant;
      } catch { /* not found — not an Amadeus clone, fall through */ }
    }

    // 4. Binary `--version` probe (bare PATH).
    try {
      const { stdout } = await Shell.run('aidlc --version', { timeout: 10000 });
      const classified = classifyVariant(stdout, '');
      if (classified.variantId === 'amadeus') {
        this.setResolved('amadeus', 'binary --version probe');
        return this.activeVariant;
      }
      // Plain awslabs semver → AWS default (no persistence).
      this.outputChannel?.appendLine('Variant resolved to AWS from binary --version probe');
    } catch { /* binary not runnable */ }

    // 5. Default: AWS (or unconfigured workspace). No persistence.
    this.outputChannel?.appendLine('Variant resolved to AWS default (no signal matched)');
    return this.activeVariant; // already getDefaultVariant() (aws)
  }

  /**
   * Apply a resolved variant id: stamp the active variant, reconcile the
   * persisted cache, and log which signal won.
   */
  private setResolved(
    variantId: 'aws' | 'amadeus',
    signal: string
  ): void {
    this.activeVariant = getVariant(variantId);
    this.context.workspaceState.update('aidlc.variantId', variantId);
    this.outputChannel?.appendLine(
      `Variant resolved from ${signal}: ${variantId}`
    );
  }

  get variant(): AidlcVariant {
    return this.activeVariant;
  }

  /**
   * Install the AWS variant using its official native release installer.
   * Issues the upstream one-liner directly (no temp-file download/run dance):
   * Windows `irm <url> | iex`, Unix `curl -fsSL <url> | sh`. Then configures
   * the project with `aidlc config` (see configureProject). The installed
   * runtime needs neither git nor bun.
   */
  async installViaNativeInstaller(workspaceUri: vscode.Uri, options: ConfigureOptions = {}): Promise<void> {
    await this.runNativeInstaller(workspaceUri.fsPath);
    await this.configureProject(workspaceUri, this.activeVariant, options);
    // PATH for hook shells is handled after doctor (see fixHookShellPath):
    // `aidlc config runtime` first, the rc-file writer only as a fallback.
  }

  /** Run the variant's official native installer, which installs the `aidlc` CLI on this machine. */
  async runNativeInstaller(cwd: string): Promise<void> {
    const variant = this.activeVariant;
    if (!variant.installScriptUrl) {
      throw new Error(`Variant ${variant.label} has no install script configured.`);
    }

    const scriptUrl = process.platform === 'win32'
      ? variant.installScriptUrl.windows
      : variant.installScriptUrl.unix;

    const installCmd = buildNativeInstallCommand(process.platform, scriptUrl);
    this.outputChannel?.appendLine(`Running official native installer: ${installCmd}`);
    if (this.outputChannel) {
      await Shell.runStreaming(installCmd, this.outputChannel, {
        timeout: 180000,
        cwd,
      });
    } else {
      await Shell.run(installCmd, { timeout: 180000, cwd });
    }
    // The installer just added its folders to PATH: pick them up before
    // `aidlc config` and doctor run, and for new terminals.
    await refreshToolPath(this.context, (line) => this.outputChannel?.appendLine(line));
  }

  /**
   * Launch the OFFICIAL Amadeus AI-DLC 2.10 machine installer (README section
   * 1) in an interactive terminal: PowerShell on Windows (not elevated), bash
   * on macOS/Linux. It installs Git, Bun, the `aidlc` CLI, Python and EVE and
   * may prompt for credentials, so this does NOT wait for completion and does
   * not use child_process. Setup configures the project once the terminal
   * closes and the CLI exists.
   *
   * Returns the terminal so callers/tests can inspect it.
   */
  launchAmadeusInstaller(): vscode.Terminal {
    const variant = this.activeVariant;
    if (!variant.installScriptUrl) {
      throw new Error(`Variant ${variant.label} has no install script configured.`);
    }
    const { shellPath, command } = buildAmadeusInstallerTerminal(
      process.platform,
      variant.installScriptUrl
    );
    this.outputChannel?.appendLine(`Launching the official Amadeus installer in a terminal (${shellPath}):`);
    this.outputChannel?.appendLine(`  ${command}`);
    const terminal = vscode.window.createTerminal({ name: INSTALLER_TERMINAL_NAME, shellPath });
    terminal.show();
    terminal.sendText(closeTerminalOnSuccess(process.platform, command));
    this.outputChannel?.appendLine(amadeusInstallNextSteps(process.platform));
    return terminal;
  }

  /**
   * FALLBACK ONLY. The official fix for an interactive-only `aidlc` PATH is
   * `aidlc config runtime` (see fixHookShellPath); this hand-rolled rc-file
   * writer runs only when that command fails.
   *
   * Ensure the `aidlc` CLI is on PATH for Kiro's
   * NON-INTERACTIVE hook shells. Mirrors BunInstaller.ensureBunOnPath: on
   * Mac/Linux the CLI installs to a user bin dir (e.g. ~/.local/bin or
   * ~/.aidlc/bin) that only the INTERACTIVE login PATH carries, so Kiro's
   * hook shells can't find it (doctor warns "aidlc is interactive-only").
   *
   * - Unix: append an export block to ~/.zshenv (zsh) and ~/.bashrc (bash),
   *   guarded by a unique marker so it's written only once; also update
   *   process.env.PATH for the current session. The bin dir chosen is
   *   whichever of the known candidate dirs actually exists (preferring
   *   ~/.local/bin, then ~/.aidlc/bin). NOTE: /etc/paths.d would be the
   *   system-wide alternative the doctor suggests, but it needs sudo, so the
   *   rc-file approach (same as bun) is the permission-safe equivalent.
   * - Windows: no-op — the native installer updates the user PATH via the
   *   registry (same as bun).
   *
   * Returns true if a config file was written/updated.
   */
  private ensureAidlcOnPath(): boolean {
    if (process.platform === 'win32') {
      this.outputChannel?.appendLine(
        'Windows: the aidlc installer updates the user PATH (registry). Reload to pick it up.'
      );
      return false;
    }

    const home = os.homedir();
    // Prefer ~/.local/bin, then ~/.aidlc/bin — the Mac/Unix CLI install dirs.
    const candidateBinDirs = [
      path.posix.join(home, '.local', 'bin'),
      path.posix.join(home, '.aidlc', 'bin'),
    ];
    const binDir = candidateBinDirs.find((dir) => fs.existsSync(path.join(dir, 'aidlc')))
      ?? candidateBinDirs.find((dir) => fs.existsSync(dir))
      ?? candidateBinDirs[0];

    const marker = 'AIDLC Studio — aidlc on PATH';
    const exportBlock = buildPathExportBlock(marker, binDir);

    const wrote = applyPathExport(
      nonInteractiveShellEnvFiles(home),
      exportBlock,
      marker,
      (m) => this.outputChannel?.appendLine(m)
    );

    // Also update the current process PATH so it works this session.
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`;

    return wrote;
  }

  /**
   * CLI-FIRST workspace configuration. When the `aidlc` CLI is already present
   * on the machine, configuring THIS project is just `aidlc config` (see
   * configureProject) — no clone, no dist-copy, no installer run.
   *
   * Used by both setup (CLI-present branch) and workspace update. Throws on
   * failure so the caller can fall back to the clone/dist path.
   */
  async configureWorkspaceForVariant(
    workspaceUri: vscode.Uri,
    variant: AidlcVariant,
    options: ConfigureOptions = {}
  ): Promise<void> {
    this.outputChannel?.appendLine('Configuring workspace with the installed aidlc CLI...');
    await this.configureProject(workspaceUri, variant, options);
    // PATH for hook shells is handled after doctor (see fixHookShellPath).
  }

  /**
   * `aidlc config` for this workspace.
   *  - A new project gets `harnesses` when given, else the host IDE's harness
   *    clamped to the variant (resolveHarness): kiro-ide or copilot, which
   *    every release accepts.
   *  - An installed project keeps its harnesses, each refreshed as
   *    refreshTargets says (the CLI keeps a lone harness itself).
   *  - With `addHostHarness`, when the host IDE's harness is not installed,
   *    it is then set up beside the others (where the CLI allows it), after
   *    the refresh, since harnesses sharing a block must be on one release.
   *    `harnesses` are set up beside them the same way.
   */
  private async configureProject(
    workspaceUri: vscode.Uri,
    variant: AidlcVariant,
    options: ConfigureOptions = {}
  ): Promise<void> {
    const installs = await detectInstalls(workspaceUri);
    if (installs.length === 0 && options.harnesses?.length) {
      for (const harness of options.harnesses) {
        await this.runAidlcConfig(workspaceUri, harness);
      }
      return;
    }
    if (installs.length > 0) {
      const hostInstalled = installs.some((install) => installMatchesHost(install));
      this.outputChannel?.appendLine(
        `Keeping the project's existing ${installsDisplayName(installs)} install` +
        (hostInstalled ? '.' : ', which does not match this editor.')
      );
      for (const target of await this.refreshTargets(installs)) {
        await this.runAidlcConfig(workspaceUri, target);
      }
      for (const harness of options.harnesses ?? []) {
        this.outputChannel?.appendLine(`Adding ${HARNESS_LABELS[harness]} (${harness}) beside it.`);
        await this.runAidlcConfig(workspaceUri, harness);
      }
      if (hostInstalled || !options.addHostHarness) { return; }
    }
    const { harness, fellBack } = resolveHarness(variant);
    if (fellBack && installs.length > 0) {
      this.outputChannel?.appendLine(`${variant.label} does not provide a harness for this IDE; nothing added.`);
      return;
    }
    if (fellBack) {
      this.outputChannel?.appendLine(
        `Note: ${variant.label} does not provide a harness for this IDE; using "${harness}" instead.`
      );
    }
    if (installs.length > 0) {
      this.outputChannel?.appendLine(`Adding this editor's harness (${harness}) beside it.`);
    }
    await this.runAidlcConfig(workspaceUri, harness);
  }

  /**
   * Whether the installed CLI would set `harness` up beside this project's
   * installed harnesses: a dry run, `aidlc config --harness <h> --dry-run`,
   * which changes nothing (see harnessAdditionVerdict). `harness` is
   * kiro-ide or copilot, typed as is by every release.
   */
  async probeHarnessAddition(workspaceUri: vscode.Uri, harness: AidlcHarness): Promise<HarnessAdditionVerdict> {
    try {
      await this.runAidlcCommand(workspaceUri, `config --harness ${harness} --dry-run`, 60000, { quiet: true });
      return harnessAdditionVerdict(null);
    } catch (e) {
      return harnessAdditionVerdict(e instanceof Error ? `${e.message}\n${cliOutput(e)}` : String(e));
    }
  }

  /**
   * Which of `others` the installed CLI sets up beside `first` in one
   * project. A new project has nothing to dry-run against, so each pair is
   * tried once per CLI release in a scratch folder (`aidlc config --harness
   * <first> --yes`, then probeHarnessAddition), deleted afterwards, and the
   * answer is remembered. Only an allowed pair is returned: none when the
   * CLI release is unknown or the trial fails. Never throws.
   */
  async harnessesAllowedTogether(first: AidlcHarness, others: readonly AidlcHarness[]): Promise<AidlcHarness[]> {
    if (others.length === 0) { return []; }
    const cliVersion = (await detectCliPresence().catch(() => null))?.version ?? null;
    if (!cliVersion) { return []; }
    const known = { ...(this.context.globalState.get<Record<string, HarnessAdditionVerdict>>(HARNESS_PAIRS_KEY) ?? {}) };
    const pairKey = (other: AidlcHarness) => `${cliVersion} ${first} ${other}`;
    const untried = others.filter((other) => known[pairKey(other)] === undefined);
    if (untried.length > 0) {
      for (const [other, verdict] of await this.tryHarnessPairs(first, untried)) {
        // An unknown answer (a failed trial) is not kept: it is tried again next time.
        if (verdict !== 'unknown') { known[pairKey(other)] = verdict; }
      }
      await this.context.globalState.update(HARNESS_PAIRS_KEY, known);
    }
    return others.filter((other) => known[pairKey(other)] === 'allowed');
  }

  /** harnessesAllowedTogether's trial in a scratch folder; every answer unknown when `first` cannot be set up. */
  private async tryHarnessPairs(
    first: AidlcHarness,
    others: readonly AidlcHarness[]
  ): Promise<Map<AidlcHarness, HarnessAdditionVerdict>> {
    const answers = new Map<AidlcHarness, HarnessAdditionVerdict>(others.map((other) => [other, 'unknown']));
    let scratch: string | null = null;
    try {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aidlc-studio-harnesses-'));
      const scratchUri = vscode.Uri.file(scratch);
      this.outputChannel?.appendLine('Checking which harnesses this aidlc CLI sets up together (in a scratch folder)...');
      await this.runAidlcCommand(scratchUri, `config --harness ${first} --yes`, 60000, { quiet: true });
      for (const other of others) {
        answers.set(other, await this.probeHarnessAddition(scratchUri, other));
      }
    } catch (e) {
      this.outputChannel?.appendLine(
        `Could not check which harnesses go together: ${e instanceof Error ? e.message : String(e)}`
      );
    } finally {
      if (scratch) { fs.rmSync(scratch, { recursive: true, force: true }); }
    }
    return answers;
  }

  /**
   * The `--harness` names that refresh an installed project: none for a lone
   * harness (`[undefined]`: the CLI keeps it), each harness by its typed name
   * when there are several, since the CLI then asks which (`pass one
   * --harness`). Throws an AidlcConfigStoppedError naming the commands to run
   * when a name cannot be told (no id recorded, or Kiro CLI V2 with an
   * unknown CLI version).
   */
  private async refreshTargets(installs: readonly InstalledHarness[]): Promise<(string | undefined)[]> {
    if (installs.length <= 1) { return [undefined]; }
    const cliVersion = (await detectCliPresence().catch(() => null))?.version ?? null;
    const names = installs.map((install) => (install.harness ? harnessCliName(install.harness, cliVersion) : null));
    if (names.some((name) => name === null)) {
      throw new AidlcConfigStoppedError(
        `This project has several harnesses (${installsDisplayName(installs)}). ` +
        'Refresh each one in a terminal: aidlc config --harness <name> --yes'
      );
    }
    return names as string[];
  }

  /**
   * Official fix for "aidlc resolves only through the interactive PATH":
   * `aidlc config runtime` (README step 2), so the IDE's hook shells find it
   * too. Call with the raw `aidlc doctor` output after config.
   *
   * - Doctor does not report the problem → nothing to do, returns false.
   * - Otherwise run `aidlc config runtime` and return true (the caller should
   *   re-run doctor). If that command fails, fall back to the rc-file writer
   *   (Unix only; a no-op on Windows).
   *
   * Applies to both AWS and Amadeus. Logged loudly because it changes the
   * machine's runtime configuration.
   */
  async fixHookShellPath(workspaceUri: vscode.Uri, doctorOutput: string | undefined): Promise<boolean> {
    if (!doctorReportsInteractiveOnlyPath(doctorOutput)) {
      return false;
    }
    this.outputChannel?.appendLine(
      '[AIDLC PATH] `aidlc doctor` reports that aidlc resolves only through the interactive PATH. ' +
      'Running the official fix: `aidlc config runtime`.'
    );
    try {
      await this.runAidlcCommand(workspaceUri, 'config runtime');
      this.outputChannel?.appendLine('[AIDLC PATH] `aidlc config runtime` succeeded. Re-running doctor.');
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.outputChannel?.appendLine(
        `[AIDLC PATH] \`aidlc config runtime\` FAILED: ${msg}. ` +
        'Falling back to writing the PATH export into the shell rc files (Unix only).'
      );
      return this.ensureAidlcOnPath();
    }
  }

  /**
   * Resolve the `aidlc` binary expressions to try: each known absolute install
   * path that exists (quoted) first, then bare `aidlc` from PATH. The
   * freshly-installed binary is usually not yet on this process's PATH.
   */
  private async aidlcBinExpressions(): Promise<string[]> {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    const candidates = aidlcBinaryCandidates(process.platform, home);

    const binsToTry: string[] = [];
    for (const bin of candidates) {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.file(bin));
        binsToTry.push(`"${bin}"`);
      } catch {
        // not at this location — skip
      }
    }
    binsToTry.push('aidlc'); // bare PATH attempt last
    return binsToTry;
  }

  /**
   * Run `aidlc <args>` in the workspace, trying each resolved binary in turn.
   * Streams to the output channel and resolves with the combined output.
   * When `aidlc config` stopped on purpose (a conflict report, or a refusal
   * it explains itself) every candidate would stop the same way, so it is
   * thrown at once: a refusal as an AidlcConfigStoppedError carrying the
   * CLI's own line. Otherwise the last error is thrown once all candidates
   * fail.
   */
  private async runAidlcCommand(
    workspaceUri: vscode.Uri,
    args: string,
    timeout = 60000,
    /** quiet: do not stream the CLI's output (a probe, not a step the user follows). */
    { quiet = false }: { quiet?: boolean } = {}
  ): Promise<string> {
    let lastError = new Error(`aidlc ${args} could not run.`);
    for (const binExpr of await this.aidlcBinExpressions()) {
      const cmd = `${binExpr} ${args}`;
      try {
        const res = this.outputChannel && !quiet
          ? await Shell.runStreaming(cmd, this.outputChannel, { timeout, cwd: workspaceUri.fsPath })
          : await Shell.run(cmd, { timeout, cwd: workspaceUri.fsPath });
        return `${res.stdout}\n${res.stderr}`.trim();
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
        this.outputChannel?.appendLine(`aidlc ${args} failed with ${binExpr}: ${lastError.message}`);
        // The refusal line is on stdout, which the error message may not carry.
        const output = `${lastError.message}\n${cliOutput(lastError)}`;
        if (configStoppedOnPurpose(output)) {
          const refusal = configRefusalLine(output);
          throw refusal ? new AidlcConfigStoppedError(refusal) : lastError;
        }
      }
    }
    throw lastError;
  }

  /**
   * UPDATE WORKSPACE, step 1 (README "Updating"): `aidlc config --dry-run`
   * shows what would change without touching anything. Returns the report and
   * whether it mentions conflicts (locally edited files, which `aidlc config`
   * reports instead of overwriting).
   */
  async previewWorkspaceUpdate(
    workspaceUri: vscode.Uri
  ): Promise<{ output: string; conflict: boolean }> {
    this.outputChannel?.appendLine('Previewing workspace changes (aidlc config --dry-run)...');
    const reports: string[] = [];
    let conflict = false;
    for (const target of await this.refreshTargets(await detectInstalls(workspaceUri))) {
      const args = `config${harnessFlag(target)} --dry-run`;
      try {
        const output = await this.runAidlcCommand(workspaceUri, args);
        reports.push(output);
        conflict ||= reportsConfigConflict(output);
      } catch (e) {
        if (e instanceof AidlcConfigStoppedError) {
          throw e;
        }
        const msg = e instanceof Error ? e.message : String(e);
        if (!reportsConfigConflict(msg)) {
          throw new Error(`aidlc ${args} failed: ${msg}`);
        }
        reports.push(msg);
        conflict = true;
      }
    }
    return { output: reports.join('\n\n'), conflict };
  }

  /**
   * UPDATE WORKSPACE, step 2: `aidlc config --yes`. The project is already
   * configured, so its harnesses are kept: no --harness for a lone one, each
   * by name when there are several (refreshTargets). Workflow records under
   * aidlc/ are kept and locally edited files are reported as conflicts, not
   * overwritten. Any other refusal is passed on as the CLI gave it.
   */
  async applyWorkspaceUpdate(workspaceUri: vscode.Uri): Promise<void> {
    this.outputChannel?.appendLine('Applying workspace update (aidlc config --yes)...');
    for (const target of await this.refreshTargets(await detectInstalls(workspaceUri))) {
      try {
        await this.runAidlcCommand(workspaceUri, `config${harnessFlag(target)} --yes`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!(e instanceof AidlcConfigStoppedError) && reportsConfigConflict(msg)) {
          throw new Error(
            `aidlc config reported conflicts: ${msg}\n` +
            'Files you edited locally were left untouched. Review them, then run `aidlc config` again.'
          );
        }
        throw e;
      }
    }
  }

  /**
   * Run `aidlc config --yes`, with `--harness <harness>` when given (a new
   * project, an added harness, or one of several; see configureProject),
   * resolving the binary by absolute path first. A refusal the CLI explains
   * itself (AidlcConfigStoppedError) is passed on as-is; any other failure
   * gives a manual-step error carrying what the CLI printed.
   */
  private async runAidlcConfig(workspaceUri: vscode.Uri, harness?: string): Promise<void> {
    const configArgs = `config${harnessFlag(harness)} --yes`;
    this.outputChannel?.appendLine(`Running aidlc ${configArgs}...`);
    try {
      await this.runAidlcCommand(workspaceUri, configArgs);
      this.outputChannel?.appendLine('Configured this project.');
      return;
    } catch (e) {
      if (e instanceof AidlcConfigStoppedError) {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);

      // Exit code 4 = config conflict (e.g. existing AGENTS.md the installer
      // can't categorise). Surface a clear, actionable message.
      if (msg.includes('config conflict') || msg.includes('legacy root integration')) {
        throw new Error(
          'aidlc config detected a conflict with an existing AGENTS.md file. ' +
          'This happens when the workspace already has an AGENTS.md that is not managed by AIDLC. ' +
          'To fix: open a terminal in your project and run:\n' +
          '  aidlc config --dry-run --verbose   (to preview)\n' +
          `  aidlc ${configArgs}   (to apply)\n` +
          'You may need to move or merge your existing AGENTS.md first.\n' +
          `The CLI reported:\n${e instanceof Error ? cliOutput(e) : msg}`
        );
      }

      throw new Error(
        `AIDLC installed but "aidlc ${configArgs}" could not run:\n` +
        `${e instanceof Error ? cliOutput(e) : msg}\n` +
        'Open a new terminal in your project and run it manually:\n' +
        `  aidlc ${configArgs}`
      );
    }
  }

  /**
   * Check whether the AIDLC framework is installed in THIS workspace.
   *
   * This is workspace-scoped on purpose: it answers "is this project set up?",
   * NOT "is an `aidlc` CLI available on this machine?". A globally-installed
   * CLI with an empty/unconfigured project folder must report `false` so the
   * Setup row offers setup rather than falsely showing "Installed". The
   * machine-wide CLI presence/version is surfaced separately by the
   * "Installed CLI" row (see UpdateChecker / aidlcInstallReader), so we do NOT
   * OR it in here.
   *
   * Configured == an engine dir holding install metadata (`aidlc-stamp.json`
   * or `harness.json`, see harnessLayout) plus the workspace shell memory
   * dir. Every supported install path writes both, so requiring both is a
   * reliable signal.
   */
  async isWorkspaceConfigured(): Promise<boolean> {
    return (await this.workspaceInstall()).configured;
  }

  /**
   * The AI-DLC install in this workspace (engine dir, product name; see
   * harnessLayout), plus whether the project is configured. One detection for
   * callers that need both.
   */
  async workspaceInstall(): Promise<WorkspaceInstall> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    return workspaceFolder
      ? detectWorkspaceInstall(workspaceFolder.uri)
      : { configured: false, install: null, installs: [] };
  }

  /**
   * Step 2: Clone the Amadeus AIDLC repository to a temp location.
   * Always removes any stale temp clone first so a re-run never fails on
   * "destination path already exists".
   */
  async cloneAidlcRepo(): Promise<void> {
    const variant = this.activeVariant;
    const repoUrl = variant.repoUrl;
    const branch = variant.branch;
    this.outputChannel?.appendLine(`Using AIDLC variant: ${variant.label} (${repoUrl} @ ${branch})`);

    const tempBase = path.join(
      process.env.TEMP ?? process.env.TMPDIR ?? '/tmp',
      'amadeus-aidlc-setup'
    );

    // Always clean the temp dir first (fixes "already exists and is not empty")
    await Shell.removeDir(tempBase);

    // Clone
    const cloneCmd = `git clone --depth 1 --branch ${branch} "${repoUrl}" "${tempBase}"`;
    try {
      await Shell.run(cloneCmd, { timeout: 120000 });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      // Clean up partial clone
      await Shell.removeDir(tempBase);

      if (msg.match(/Authentication|403|401|could not read Username|terminal prompts disabled/i)) {
        throw new RepoAccessError(
          `Authentication failed for ${repoUrl}. You may need to sign in (SSO) or configure git credentials. Details: ${msg}`,
          variant.label,
          repoUrl
        );
      }
      if (msg.match(/not found|Repository not found|does not exist/i)) {
        throw new RepoAccessError(
          `Repository not found or inaccessible: ${repoUrl}. Check the URL in settings (amadeus-aidlc.rulesSource).`,
          variant.label,
          repoUrl
        );
      }
      throw new Error(`Failed to clone ${repoUrl}: ${msg}`);
    }

    this.clonedRepoPath = tempBase;
  }

  /**
   * Install the Amadeus variant using its OFFICIAL one-click installer.
   * Clones the (SSO) repo via cloneAidlcRepo() — reusing its auth-failure /
   * not-found error handling and temp-dir cleanup — then runs the shipped
   * scripts/install-aidlc.ps1 (Windows) / scripts/install-aidlc.sh (Unix) with
   * the workspace as target and the resolved harness. If the installer script
   * is absent, or the invocation fails in a way indicating a missing/unsupported
   * script, falls back to the legacy manual-copy path (installFramework) so
   * install still succeeds. Always cleans up the temp clone.
   */
  async installViaRepoInstaller(workspaceUri: vscode.Uri): Promise<void> {
    const variant = this.activeVariant;
    await this.cloneAidlcRepo();

    const clonePath = this.clonedRepoPath;
    if (!clonePath) {
      throw new Error('Repository not cloned. Run cloneAidlcRepo() first.');
    }

    const scriptDir = path.join(clonePath, 'scripts');
    const scriptName = process.platform === 'win32' ? 'install-aidlc.ps1' : 'install-aidlc.sh';
    const scriptPath = path.join(scriptDir, scriptName);

    let scriptPresent = true;
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(scriptPath));
    } catch {
      scriptPresent = false;
    }

    if (scriptPresent) {
      const { harness, fellBack } = resolveHarness(variant);
      if (fellBack) {
        this.outputChannel?.appendLine(
          `Note: ${variant.label} does not provide a harness for this IDE; installing "${harness}" instead.`
        );
      }
      const installCmd = buildRepoInstallerCommand(
        process.platform,
        scriptDir,
        workspaceUri.fsPath,
        harness
      );
      try {
        this.outputChannel?.appendLine(`Using official one-click installer: ${installCmd}`);
        await Shell.run(installCmd, { timeout: 600000, cwd: workspaceUri.fsPath });
        await Shell.removeDir(clonePath);
        this.clonedRepoPath = null;
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.outputChannel?.appendLine(
          `Official installer failed (${msg}) — falling back to manual copy.`
        );
        // Fall through to the manual-copy path; clone is still available.
      }
    } else {
      this.outputChannel?.appendLine('Installer script not found — falling back to manual copy.');
    }

    // Fallback: legacy manual-copy. installFramework cleans up the clone itself.
    await this.installFramework(workspaceUri);
  }

  /**
   * Step 3: Copy the harness-specific dist/<harness>/ into the workspace.
   * This is the Amadeus/custom (git-clone-copy) path, which matches the
   * Amadeus README's manual install steps exactly:
   *   mkdir -p your-project/.kiro your-project/aidlc
   *   cp -R dist/<harness>/.kiro/. your-project/.kiro/
   *   cp -R dist/<harness>/aidlc/. your-project/aidlc/
   *   cp dist/<harness>/AGENTS.md your-project/AGENTS.md
   * The harness is resolved by resolveHarness(): the host IDE's harness clamped
   * to what the variant ships. Amadeus is Kiro-only (kiro-ide / kiro), so in
   * VS Code it falls back to kiro-ide — there is no copilot harness to copy.
   */
  async installFramework(workspaceUri: vscode.Uri): Promise<void> {
    if (!this.clonedRepoPath) {
      throw new Error('Repository not cloned. Run cloneAidlcRepo() first.');
    }

    const variant = this.activeVariant;
    // Derive the dist subfolder from the host IDE's harness, clamped to what
    // this variant ships (e.g. Amadeus is Kiro-only, so VS Code falls back to
    // kiro-ide rather than a non-existent dist/copilot). variant.distPath
    // (e.g. "dist/kiro-ide") provides the base dir; we swap the leaf.
    const { harness, fellBack } = resolveHarness(variant);
    if (fellBack) {
      this.outputChannel?.appendLine(
        `Note: ${variant.label} does not provide a harness for this IDE; installing "${harness}" instead.`
      );
    }
    const distBase = path.dirname(variant.distPath); // "dist"
    const distRel = `${distBase}/${harness}`;
    const distDir = path.join(this.clonedRepoPath, ...distRel.split('/'));
    const workspacePath = workspaceUri.fsPath;
    this.outputChannel?.appendLine(`Installing harness "${harness}" from ${distRel}/`);

    // Verify the dist dir exists
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(distDir));
    } catch {
      await Shell.removeDir(this.clonedRepoPath);
      this.clonedRepoPath = null;
      // This is the LEGACY clone/dist fallback failing on a 2.10+ repo that no
      // longer ships a `dist/<harness>/` tree. Guide the user to the preferred
      // CLI-first path rather than leaving a bare "not found" message.
      this.outputChannel?.appendLine(
        `[AIDLC fallback] The legacy clone/dist path could not find ${distRel}/ in the cloned repo. ` +
        'Modern AI-DLC (2.10+) installs via the `aidlc` CLI and no longer ships this dist layout.'
      );
      throw new Error(
        `${distRel}/ not found in the cloned repo. Modern AI-DLC (2.10+) no longer ships a ` +
        `"dist/${harness}" layout — it installs via the \`aidlc\` CLI instead. ` +
        'Install the `aidlc` CLI (it is detected automatically and avoids this legacy clone/dist path ' +
        'entirely), then re-run setup. This variant may also simply not ship a ' +
        `"${harness}" harness, or its repository structure may have changed.`
      );
    }

    const kiroDir = path.join(workspacePath, '.kiro');
    const aidlcDir = path.join(workspacePath, 'aidlc');

    // Ensure target dirs exist
    await Shell.ensureDir(kiroDir);
    await Shell.ensureDir(aidlcDir);

    // Copy .kiro/ contents
    await Shell.copyDirContents(path.join(distDir, '.kiro'), kiroDir);

    // Copy aidlc/ contents (workspace shell)
    await Shell.copyDirContents(path.join(distDir, 'aidlc'), aidlcDir);

    // Copy AGENTS.md (merge if exists)
    await this.installAgentsFile(distDir, workspacePath);

    // Cleanup temp clone
    await Shell.removeDir(this.clonedRepoPath);
    this.clonedRepoPath = null;
  }

  private async installAgentsFile(distDir: string, workspacePath: string): Promise<void> {
    const sourceAgents = path.join(distDir, 'AGENTS.md');
    const targetAgents = path.join(workspacePath, 'AGENTS.md');

    // Check if source exists
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(sourceAgents));
    } catch {
      return; // No AGENTS.md in dist — skip
    }

    // Check if target exists (merge scenario)
    try {
      const existing = await vscode.workspace.fs.readFile(vscode.Uri.file(targetAgents));
      const existingText = Buffer.from(existing).toString('utf-8');

      if (existingText.includes('AI-DLC') || existingText.includes('AIDLC')) {
        return; // Already has AIDLC content — leave as-is
      }

      // Merge: append AIDLC content to existing
      const newContent = await vscode.workspace.fs.readFile(vscode.Uri.file(sourceAgents));
      const newText = Buffer.from(newContent).toString('utf-8');
      const merged = existingText.trimEnd() + '\n\n' + newText;
      await vscode.workspace.fs.writeFile(vscode.Uri.file(targetAgents), Buffer.from(merged, 'utf-8'));
    } catch {
      // Target doesn't exist — just copy
      await Shell.copyFile(sourceAgents, targetAgents);
    }
  }

  /**
   * Step 4: Add aidlc/ to .gitignore.
   */
  async updateGitignore(workspaceUri: vscode.Uri): Promise<void> {
    const gitignoreUri = vscode.Uri.joinPath(workspaceUri, '.gitignore');
    const entry = '\n# Amadeus AIDLC working directory\naidlc/\n';

    try {
      const existing = await vscode.workspace.fs.readFile(gitignoreUri);
      const content = Buffer.from(existing).toString('utf-8');
      if (!content.includes('aidlc/')) {
        const updated = content + entry;
        await vscode.workspace.fs.writeFile(gitignoreUri, Buffer.from(updated, 'utf-8'));
      }
    } catch {
      await vscode.workspace.fs.writeFile(gitignoreUri, Buffer.from(entry.trim() + '\n', 'utf-8'));
    }
  }
}
