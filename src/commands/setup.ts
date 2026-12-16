import * as os from 'os';
import * as vscode from 'vscode';
import { AidlcConfigStoppedError, ConfigureOptions, RuleLoader, RepoAccessError } from '../services/ruleLoader';
import { BunInstaller } from '../services/bunInstaller';
import { VariantAccessChecker, isAccessGated } from '../services/variantAccessChecker';
import { AidlcCli } from '../services/aidlcCli';
import {
  AIDLC_VARIANTS,
  AidlcHarness,
  AidlcVariant,
  detectHostHarness,
  getVariant,
  HARNESS_LABELS,
  resolveHarness,
  variantNeedsBun,
} from '../services/variants';
import {
  amadeusInstallNextSteps,
  amadeusManualInstallHint,
  HarnessAdditionVerdict,
  INSTALLER_TERMINAL_NAME,
} from '../services/installCommands';
import { detectCliPresence } from '../services/cliPresence';
import { readRepoAidlcVersion } from '../services/repoVersionReader';
import {
  engineDirIsFree,
  HARNESS_ENGINE_DIRS,
  harnessesForFreeEngineDirs,
  InstalledHarness,
  installMatchesHost,
  installsDisplayName,
} from '../services/harnessLayout';

/** Button label to add the host editor's harness beside installed ones. */
function addHostHarnessLabel(variant: AidlcVariant | null): string {
  if (variant?.supportedHarnesses?.length) {
    const { harness, fellBack } = resolveHarness(variant);
    if (!fellBack) {
      return `Add ${HARNESS_LABELS[harness] ?? harness}`;
    }
  }
  const host = detectHostHarness();
  return `Add ${HARNESS_LABELS[host] ?? host}`;
}

const CLI_PREREQUISITE = 'the aidlc CLI';

export class SetupCommand {
  /** How this run configures an installed project, as chosen in its first prompt. */
  private configureOptions: ConfigureOptions = {};

  constructor(
    private readonly ruleLoader: RuleLoader,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly onStatusChange: () => Promise<void>
  ) {}

  async execute(): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      vscode.window.showErrorMessage('No workspace folder open. Open a folder first.');
      return;
    }

    this.outputChannel.show(true);
    this.outputChannel.appendLine('');
    this.outputChannel.appendLine('=== AIDLC Studio Setup ===');
    this.outputChannel.appendLine(`Target workspace: ${workspaceFolder.uri.fsPath}`);

    try {
      // Check if already configured. An installed project keeps its harnesses
      // (setup never switches one). When none is this editor's, setup warns
      // and offers to add this editor's beside them; a new project gets this
      // editor's (RuleLoader.configureProject).
      this.configureOptions = {};
      const { configured: isConfigured, installs } = await this.ruleLoader.workspaceInstall();

      // CLI-FIRST: both AWS and Amadeus install a binary named `aidlc` to the
      // SAME machine location, so there is only ever ONE `aidlc` on PATH. When
      // one is present its variant is DETECTED from on-disk metadata (no "AWS
      // or Amadeus?" question), and it is what says which harnesses can share
      // this project. The variant picker appears ONLY when no CLI exists.
      const presence = await detectCliPresence();
      const cliVariant = presence.present ? getVariant(presence.variantId ?? 'aws') : null;

      // A set-up workspace on a machine missing bun (when the variant needs
      // it) or the CLI: set the machine up only, never offer to reinstall the
      // workspace.
      if (isConfigured) {
        const missing = await this.missingMachinePrerequisites(cliVariant ?? this.ruleLoader.variant, presence);
        if (missing.length > 0) {
          this.outputChannel.appendLine(
            `AIDLC is already set up in this workspace; this machine is missing ${missing.join(' and ')}. ` +
            'Setting the machine up only: the workspace is left as is.'
          );
          await this.setUpMachine(missing.includes(CLI_PREREQUISITE));
          return;
        }
      }

      const names = installs.length > 0 ? installsDisplayName(installs) : null;
      const mismatch = installs.length > 0 && !installs.some((install) => installMatchesHost(install));
      const setUpFor = mismatch ? `${names}, which does not match this editor` : names;
      if (setUpFor) {
        this.outputChannel.appendLine(`Existing AIDLC install detected: ${setUpFor}.`);
      }
      const hostVerdict = mismatch && cliVariant
        ? await this.hostHarnessVerdict(workspaceFolder.uri, cliVariant, installs)
        : 'unknown';

      const addHostButton = addHostHarnessLabel(cliVariant ?? this.ruleLoader.variant);

      if (installs.length === 0) {
        if (cliVariant && !(await this.pickHarnessesForNewProject(cliVariant))) {
          return;
        }
      } else if (hostVerdict === 'refused') {
        // This CLI keeps the harnesses apart: say so instead of offering to add one.
        if (!(await this.warnHarnessKeptApart(workspaceFolder.uri, names ?? '', isConfigured))) {
          return;
        }
      } else if (isConfigured) {
        const beside = !mismatch && cliVariant
          ? await this.harnessesToAddBeside(workspaceFolder.uri, cliVariant, installs)
          : [];
        const addButtons = new Map(beside.map((harness) => [`Add ${HARNESS_LABELS[harness] ?? harness}`, harness]));
        const summary = setUpFor
          ? `AIDLC is already installed in this workspace for ${setUpFor}. Reinstall keeps ${names}.`
          : 'AIDLC is already installed in this workspace.';
        const choice = await vscode.window.showWarningMessage(
          `${summary} What would you like to do?`,
          ...(mismatch ? [addHostButton] : []),
          ...addButtons.keys(),
          'Reinstall (overwrite)',
          'Run Doctor Only',
          'Cancel'
        );
        if (choice === 'Run Doctor Only') {
          await this.runDoctor(workspaceFolder.uri);
          return;
        }
        const added = choice ? addButtons.get(choice) : undefined;
        if (choice === addHostButton) {
          this.configureOptions = { addHostHarness: true };
        } else if (added) {
          this.configureOptions = { harnesses: [added] };
        } else if (choice !== 'Reinstall (overwrite)') {
          return;
        }
      } else if (mismatch) {
        // Set up partway (no workspace shell yet): setup completes it, adding
        // this editor's harness when asked.
        const choice = await vscode.window.showWarningMessage(
          `This project is set up for ${setUpFor}. Setup keeps ${names}.`,
          addHostButton,
          `Keep ${names} only`
        );
        if (choice === addHostButton) {
          this.configureOptions = { addHostHarness: true };
        }
      }

      // false = setup did not configure this project (Amadeus installer
      // launched in a terminal, or an Amadeus failure already reported).
      const configuredNow = presence.present
        ? await this.executeWithPresentCli(workspaceFolder.uri, presence.variantId)
        : await this.executeWithBootstrap(workspaceFolder.uri);

      if (configuredNow === 'cli-installed') {
        // The installer put the CLI on this machine: set the workspace up with it.
        return this.execute();
      }
      if (!configuredNow) {
        await this.onStatusChange();
        return;
      }

      this.outputChannel.appendLine('');
      this.outputChannel.appendLine('=== Setup Complete ===');
      this.outputChannel.appendLine('');
      this.outputChannel.appendLine('Next steps:');
      this.outputChannel.appendLine('  0. Start a NEW chat session so the agent picks up the new files');
      this.outputChannel.appendLine('  1. In the AI chat, type: /aidlc --doctor   (verify setup)');
      this.outputChannel.appendLine('  2. Then type: /aidlc <description>       (start a workflow)');
      this.outputChannel.appendLine('');

      vscode.window.showInformationMessage(
        'AIDLC installed. Start a new chat session, then type "/aidlc --doctor" in the AI chat to verify, then "/aidlc [description]" to start.',
        'Copy /aidlc --doctor'
      ).then((action) => {
        if (action === 'Copy /aidlc --doctor') {
          vscode.env.clipboard.writeText('/aidlc --doctor');
          vscode.window.showInformationMessage('Copied to clipboard. Paste in the AI chat.');
        }
      });

      // Reload status from disk and refresh all views (awaited so the
      // System panel reflects the newly installed framework immediately)
      await this.onStatusChange();

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';

      // No access to a private/SSO variant repo (e.g. a public user picking the
      // Amadeus internal fork). Show a clear "you don't have access" message
      // instead of raw git output, and log the technical detail for debugging.
      if (error instanceof RepoAccessError) {
        this.reportAccessError(error, 'Setup');
        await this.onStatusChange();
        return;
      }

      // `aidlc config` changed nothing on purpose and said what to do next
      // (e.g. `aidlc update --version <release>`): show its own words.
      if (error instanceof AidlcConfigStoppedError) {
        this.outputChannel.appendLine(`\nSetup stopped: ${message}`);
        vscode.window.showWarningMessage(message);
        await this.onStatusChange();
        return;
      }

      this.outputChannel.appendLine(`\nSetup failed: ${message}`);
      vscode.window.showErrorMessage(`AIDLC setup failed: ${message}`);
      // Still refresh so any partial state is reflected
      await this.onStatusChange();
    }
  }

  /**
   * Install the `aidlc` CLI on this machine (the System view's Machine
   * section), without setting a workspace up. Offers Set Up Workspace after.
   */
  async installCli(): Promise<void> {
    const presence = await detectCliPresence();
    if (presence.present) {
      const cliVariant = presence.variantId ? getVariant(presence.variantId) : this.ruleLoader.variant;
      if ((await this.missingMachinePrerequisites(cliVariant, presence)).length > 0) {
        await this.installBunOnly();
        return;
      }
      const action = await vscode.window.showInformationMessage(
        'The aidlc CLI is already installed on this machine.',
        'Check for Updates'
      );
      if (action) {
        await vscode.commands.executeCommand('amadeus-aidlc.checkForUpdates');
      }
      return;
    }

    this.outputChannel.show(true);
    this.outputChannel.appendLine('');
    this.outputChannel.appendLine('=== Install AI-DLC CLI ===');

    const variant = await this.pickVariant();
    if (!variant) {
      return;
    }

    try {
      let installed: boolean;
      if (variant.installMethod === 'amadeus-cli') {
        await this.checkAccess(variant);
        const terminal = this.launchInstaller(variant);
        if (!terminal) {
          return;
        }
        installed = await this.waitForInstalledCli(terminal);
      } else if (variant.installMethod === 'native-installer') {
        // The native installer and the install it makes need no bun.
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Installing the ${variant.label} CLI`, cancellable: false },
          async (progress) => {
            progress.report({ message: 'Running the official installer...' });
            const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
            await this.ruleLoader.runNativeInstaller(cwd);
          }
        );
        await this.onStatusChange();
        installed = (await detectCliPresence()).present;
        if (!installed) {
          throw new Error('the installer finished, but no aidlc CLI was found');
        }
      } else {
        vscode.window.showInformationMessage(
          `${variant.label} has no aidlc CLI: Set Up Workspace installs it into the workspace.`
        );
        return;
      }
      if (installed) {
        await this.offerWorkspaceSetup();
      }
    } catch (error) {
      if (error instanceof RepoAccessError) {
        this.reportAccessError(error, 'CLI install');
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(`\nCLI install failed: ${message}`);
      vscode.window.showErrorMessage(`AI-DLC CLI install failed: ${message}`);
    }
  }

  /**
   * What this machine lacks to run the workspace's AIDLC: bun when this AI-DLC
   * needs it (variantNeedsBun: by the installed CLI and the workspace framework
   * versions), and the CLI when the variant has one.
   */
  private async missingMachinePrerequisites(
    variant: AidlcVariant,
    cli: { present: boolean; version: string | null }
  ): Promise<string[]> {
    const missing: string[] = [];
    if (
      variantNeedsBun(variant, cli.present ? cli.version : null, await this.workspaceFrameworkVersion()) &&
      !(await new BunInstaller(this.outputChannel).check()).installed
    ) {
      missing.push('bun');
    }
    if (!cli.present && this.ruleLoader.variant.installMethod !== 'git-clone-copy') {
      missing.push(CLI_PREREQUISITE);
    }
    return missing;
  }

  /** The AIDLC framework version of the set-up workspace; null when it has none. */
  private async workspaceFrameworkVersion(): Promise<string | null> {
    const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!workspaceUri) { return null; }
    const { configured, install } = await this.ruleLoader.workspaceInstall();
    return configured ? readRepoAidlcVersion(workspaceUri, install?.engineDir) : null;
  }

  /** Install the CLI when it is missing (an installer that needs bun brings it), else bun only. */
  private async setUpMachine(cliMissing: boolean): Promise<void> {
    if (cliMissing) {
      await this.installCli();
    } else {
      await this.installBunOnly();
    }
  }

  private async installBunOnly(): Promise<void> {
    this.outputChannel.appendLine('');
    this.outputChannel.appendLine('=== Install bun ===');
    const installed = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Installing bun', cancellable: false },
      () => this.ensureBun()
    );
    await this.onStatusChange();
    if (installed) {
      vscode.window.showInformationMessage('bun installed. This machine now meets the AIDLC requirements.');
    } else {
      vscode.window.showErrorMessage('bun install failed. Install manually: https://bun.sh/docs/installation');
    }
  }

  /** After a CLI install: offer to set this workspace up when it is not yet. */
  private async offerWorkspaceSetup(): Promise<void> {
    this.outputChannel.appendLine('AI-DLC CLI installed.');
    const workspaceOpen = !!vscode.workspace.workspaceFolders?.[0];
    if (!workspaceOpen || (await this.ruleLoader.workspaceInstall()).configured) {
      vscode.window.showInformationMessage('AI-DLC CLI installed.');
      return;
    }
    const action = await vscode.window.showInformationMessage(
      'AI-DLC CLI installed. Set this workspace up now?',
      'Set Up Workspace'
    );
    if (action) {
      await vscode.commands.executeCommand('amadeus-aidlc.setup');
    }
  }

  private reportAccessError(error: RepoAccessError, operation: string): void {
    this.outputChannel.appendLine(`\n${operation} failed: ${error.message}`);
    vscode.window.showErrorMessage(
      `You don't have access to "${error.variantLabel}". This version is restricted — ` +
      `make sure you're on the required network and signed in, or choose the open-source version instead.`
    );
  }

  private async pickVariant(): Promise<AidlcVariant | undefined> {
    const picked = await vscode.window.showQuickPick(
      AIDLC_VARIANTS.map((v) => ({
        label: v.label,
        detail: v.repoUrl,
        id: v.id,
      })),
      {
        title: 'No aidlc CLI found — which AI-DLC version do you want to install?',
        placeHolder: 'Select a variant (AWS open source is recommended for most users)',
      }
    );
    if (!picked) {
      return undefined;
    }
    const variant = getVariant(picked.id);
    this.ruleLoader.setVariant(variant);
    this.outputChannel.appendLine(`Selected variant: ${variant.label} (${variant.repoUrl})`);
    return variant;
  }

  /** Access pre-check for a gated variant; throws RepoAccessError without access. */
  private async checkAccess(variant: AidlcVariant): Promise<void> {
    if (!isAccessGated(variant)) {
      return;
    }
    const access = await new VariantAccessChecker(this.outputChannel).check(variant);
    if (!access.accessible) {
      throw new RepoAccessError(
        access.reason ?? `No access to ${variant.label}.`,
        variant.label,
        variant.repoUrl
      );
    }
  }

  /** Launch the official Amadeus installer terminal; undefined (failure reported) when it can't open. */
  private launchInstaller(variant: AidlcVariant): vscode.Terminal | undefined {
    try {
      return this.ruleLoader.launchAmadeusInstaller();
    } catch (e) {
      this.reportAmadeusFailure(
        variant,
        'Launching the official Amadeus installer terminal',
        e instanceof Error ? e.message : String(e)
      );
      return undefined;
    }
  }

  /**
   * Wait for the installer terminal to close, pick its PATH changes up, and
   * say whether the `aidlc` CLI is now installed. False when the user stops
   * waiting or no CLI is found; Set Up Workspace can then be run again.
   */
  private async waitForInstalledCli(terminal: vscode.Terminal): Promise<boolean> {
    this.outputChannel.appendLine('');
    this.outputChannel.appendLine(
      `Waiting for the "${INSTALLER_TERMINAL_NAME}" terminal to close. ${amadeusInstallNextSteps(process.platform)} ` +
        'If the installer fails, its terminal stays open: close it to stop waiting.'
    );
    const closed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Installing the AI-DLC CLI',
        cancellable: true,
      },
      (progress, token) => {
        progress.report({
          message: `Finish the installer in the "${INSTALLER_TERMINAL_NAME}" terminal; it closes by itself when the install succeeds.`,
        });
        return new Promise<boolean>((resolve) => {
          if (terminal.exitStatus !== undefined) {
            resolve(true);
            return;
          }
          const subscriptions: vscode.Disposable[] = [];
          const done = (value: boolean) => {
            subscriptions.forEach((s) => s.dispose());
            resolve(value);
          };
          subscriptions.push(
            vscode.window.onDidCloseTerminal((closedTerminal) => {
              if (closedTerminal === terminal) { done(true); }
            }),
            token.onCancellationRequested(() => done(false))
          );
        });
      }
    );

    if (!closed) {
      this.outputChannel.appendLine(
        `Stopped waiting for the "${INSTALLER_TERMINAL_NAME}" terminal; the installer is still running in the background.`
      );
      vscode.window.showInformationMessage(
        `Installer is still running in the "${INSTALLER_TERMINAL_NAME}" terminal. Studio will refresh automatically once it finishes.`
      );
      return false;
    }

    // Picks the installer's PATH changes up before looking for the CLI.
    await this.onStatusChange();
    if ((await detectCliPresence()).present) {
      return true;
    }
    this.outputChannel.appendLine('The installer terminal closed, but no aidlc CLI was found.');
    vscode.window.showWarningMessage(
      'No aidlc CLI found yet. When the installer has finished, run Set Up Workspace.',
      'Set Up Workspace'
    ).then((action) => {
      if (action === 'Set Up Workspace') {
        vscode.commands.executeCommand('amadeus-aidlc.setup');
      }
    });
    return false;
  }

  /**
   * Whether the installed CLI would add this editor's harness beside the
   * project's installs: refused when its engine dir is taken (config would
   * switch that harness in place) or the CLI's dry run refuses it; unknown
   * when the variant has no harness for this editor.
   */
  private async hostHarnessVerdict(
    workspaceUri: vscode.Uri,
    variant: AidlcVariant,
    installs: readonly InstalledHarness[]
  ): Promise<HarnessAdditionVerdict> {
    const { harness, fellBack } = resolveHarness(variant);
    if (fellBack) { return 'unknown'; }
    if (!engineDirIsFree(harness, installs)) { return 'refused'; }
    return this.ruleLoader.probeHarnessAddition(workspaceUri, harness);
  }

  /**
   * The harnesses the installed CLI would set up beside the project's
   * installs, one per free engine dir, each confirmed by a dry run.
   */
  private async harnessesToAddBeside(
    workspaceUri: vscode.Uri,
    variant: AidlcVariant,
    installs: readonly InstalledHarness[]
  ): Promise<AidlcHarness[]> {
    const allowed: AidlcHarness[] = [];
    for (const harness of harnessesForFreeEngineDirs(variant.supportedHarnesses, installs)) {
      if ((await this.ruleLoader.probeHarnessAddition(workspaceUri, harness)) === 'allowed') {
        allowed.push(harness);
      }
    }
    return allowed;
  }

  /**
   * A new project, with a CLI present: when that CLI sets several harnesses
   * up in one project, ask which (this editor's ticked); otherwise keep the
   * one-harness setup. False when the user cancelled.
   */
  private async pickHarnessesForNewProject(variant: AidlcVariant): Promise<boolean> {
    const { harness: primary, fellBack } = resolveHarness(variant);
    const others = harnessesForFreeEngineDirs(
      variant.supportedHarnesses,
      [{ engineDir: HARNESS_ENGINE_DIRS[primary] }]
    );
    const allowed = await this.ruleLoader.harnessesAllowedTogether(primary, others);
    if (allowed.length === 0) {
      return true;
    }
    const picked = await vscode.window.showQuickPick(
      [primary, ...allowed].map((harness) => ({
        label: HARNESS_LABELS[harness],
        description: harness === primary && !fellBack ? "this editor's harness" : undefined,
        picked: harness === primary,
        harness,
      })),
      {
        canPickMany: true,
        title: 'Set up AI-DLC for which harnesses?',
        placeHolder: 'This AI-DLC version can set up several harnesses in one project',
      }
    );
    if (!picked || picked.length === 0) {
      this.outputChannel.appendLine('Setup cancelled: no harness selected.');
      return false;
    }
    this.configureOptions = { harnesses: picked.map((item) => item.harness) };
    this.outputChannel.appendLine(
      `Setting up ${picked.map((item) => `${item.label} (${item.harness})`).join(' and ')}.`
    );
    return true;
  }

  /**
   * The installed CLI keeps this editor's harness apart from the project's:
   * say so, without offering to add it. An installed project stays as it is
   * (Run Doctor or Close: false). One set up partway can still be completed
   * with its own harnesses (Continue: true).
   */
  private async warnHarnessKeptApart(
    workspaceUri: vscode.Uri,
    names: string,
    configured: boolean
  ): Promise<boolean> {
    const keptApart = "This AI-DLC version can't install this editor's harness alongside it";
    this.outputChannel.appendLine(`${keptApart} (${names}).`);
    if (configured) {
      const choice = await vscode.window.showWarningMessage(
        `This workspace is already set up for ${names}. ${keptApart}, so the workspace stays as it is.`,
        'Run Doctor',
        'Close'
      );
      if (choice === 'Run Doctor') {
        await this.runDoctor(workspaceUri);
      }
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `This project is set up for ${names}. ${keptApart}, so Setup completes the ${names} install only.`,
      'Continue',
      'Cancel'
    );
    return choice === 'Continue';
  }

  /**
   * CLI PRESENT path: detect the variant from on-disk metadata, configure THIS
   * workspace with the installed CLI (`aidlc config`), then run doctor. NO
   * repo clone, NO dist copy, NO installer run — the CLI already exists.
   *
   * On failure, AWS FALLS BACK to the full install path (installMethod switch).
   * Amadeus has NO clone/dist fallback (2.10+ ships no dist/): the failure is
   * logged loudly and reported with the official installer command.
   * Returns false when the project was NOT configured (Amadeus failure).
   */
  private async executeWithPresentCli(
    workspaceUri: vscode.Uri,
    detectedVariantId: 'aws' | 'amadeus' | null
  ): Promise<boolean> {
    // Detect-don't-ask: resolve the variant from what's installed. When
    // detection couldn't classify, fall back to the default (AWS) variant —
    // the config step is variant-agnostic beyond harness resolution.
    const variant = getVariant(detectedVariantId ?? 'aws');
    this.ruleLoader.setVariant(variant);
    this.outputChannel.appendLine(
      `Detected installed aidlc CLI: ${variant.label}. Configuring this workspace (no reinstall).`
    );

    const state = { configured: true };
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Configuring workspace with ${variant.label} CLI`,
        cancellable: false,
      },
      async (progress) => {
        try {
          progress.report({ message: 'Running aidlc config...', increment: 40 });
          await this.ruleLoader.configureWorkspaceForVariant(workspaceUri, variant, this.configureOptions);

          progress.report({ message: 'Updating .gitignore...', increment: 10 });
          await this.ruleLoader.updateGitignore(workspaceUri);

          progress.report({ message: 'Running aidlc doctor...', increment: 50 });
          await this.runDoctor(workspaceUri);
        } catch (e) {
          // `aidlc config` stopped on purpose and named the next step: neither
          // the installer hint nor the clone fallback applies.
          if (e instanceof AidlcConfigStoppedError) { throw e; }
          const msg = e instanceof Error ? e.message : String(e);
          if (variant.installMethod === 'amadeus-cli') {
            state.configured = false;
            this.reportAmadeusFailure(
              variant,
              'Configuring this project with the installed `aidlc` CLI (`aidlc config`)',
              msg
            );
            return;
          }
          this.outputChannel.appendLine(
            `[AIDLC fallback] CLI-first setup was attempted (a present \`aidlc\` CLI was detected ` +
            `and \`aidlc config\` was run), but it FAILED: ${msg}. ` +
            'Now falling back to the LEGACY repo-clone/dist-copy install path.'
          );
          await this.installViaFallback(workspaceUri, variant, progress);
        }
      }
    );
    return state.configured;
  }

  /**
   * CLI ABSENT path: show the AWS/Amadeus picker.
   *  - AWS: bootstrap via the public one-liner, then `aidlc config` + doctor;
   *    on bootstrap failure, FALL BACK to the repo-clone/dist-copy path.
   *  - Amadeus: access pre-check, then launch the OFFICIAL machine installer
   *    in an interactive terminal (README section 1). The installer provides
   *    Git and Bun, so Studio installs nothing first. When its terminal closes
   *    and the CLI is found, returns 'cli-installed' so Setup configures the
   *    project with it; false when the CLI is still missing.
   *
   * Preserves the session ordering: access pre-check BEFORE prerequisites, and
   * a graceful skip when the probe tool is absent (VariantAccessChecker returns
   * accessible with the GIT_UNAVAILABLE_SKIP sentinel).
   */
  private async executeWithBootstrap(workspaceUri: vscode.Uri): Promise<boolean | 'cli-installed'> {
    const variant = await this.pickVariant();
    if (!variant) {
      return true; // User cancelled (unchanged behavior: falls through to the caller)
    }

    const state: { installer?: vscode.Terminal; amadeusFailed: boolean } = { amadeusFailed: false };
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Setting up ${variant.label}`,
        cancellable: true,
      },
      async (progress, token) => {
        // Step 1: access pre-check (before prerequisites). git is NOT a setup
        // prerequisite — the check USES git only if present; a missing git
        // silently skips and we fall through to the real install-time check.
        if (isAccessGated(variant)) {
          progress.report({ message: 'Step 1/3: Checking access...', increment: 10 });
          await this.checkAccess(variant);
          if (token.isCancellationRequested) { return; }
        }

        // Amadeus: the official installer provides Git and Bun, so do NOT
        // install bun first. Launch it interactively; Setup waits for it below.
        if (variant.installMethod === 'amadeus-cli') {
          progress.report({ message: 'Step 2/3: Launching the official installer...', increment: 60 });
          state.installer = this.launchInstaller(variant);
          state.amadeusFailed = !state.installer;
          return;
        }

        // Step 2: Prerequisite — ensure bun, for a variant that runs on it.
        // The AWS native installer and its install need no bun.
        if (variantNeedsBun(variant)) {
          progress.report({ message: 'Step 2/3: Checking bun...', increment: 10 });
          const bunReady = await this.ensureBun();
          if (!bunReady) {
            throw new Error(
              'bun is required for AIDLC. Install manually: https://bun.sh/docs/installation'
            );
          }
          if (token.isCancellationRequested) { return; }
        }

        // Step 3: Bootstrap the CLI, then configure. CLI-first: AWS one-liner /
        // Amadeus machine installer both install the `aidlc` CLI and then run
        // `aidlc config`. On bootstrap failure, fall back to clone/dist.
        try {
          progress.report({ message: 'Step 3/3: Installing the aidlc CLI...', increment: 50 });
          await this.bootstrapCli(workspaceUri, variant);
          if (token.isCancellationRequested) { return; }

          progress.report({ message: 'Updating .gitignore...', increment: 5 });
          await this.ruleLoader.updateGitignore(workspaceUri);

          progress.report({ message: 'Running aidlc doctor...', increment: 25 });
          await this.runDoctor(workspaceUri);
        } catch (e) {
          // A RepoAccessError is an access problem, not a path failure — let it
          // propagate to the friendly "no access" handler rather than clone.
          // Same for a refusal `aidlc config` explains itself: no fallback helps.
          if (e instanceof RepoAccessError || e instanceof AidlcConfigStoppedError) { throw e; }
          const msg = e instanceof Error ? e.message : String(e);
          this.outputChannel.appendLine(
            `[AIDLC fallback] CLI-first setup was attempted (no CLI was present, so the CLI ` +
            `bootstrap installer was run), but it FAILED: ${msg}. ` +
            'Now falling back to the LEGACY repo-clone/dist-copy install path.'
          );
          await this.installViaFallback(workspaceUri, variant, progress);
        }
      }
    );

    if (state.installer) {
      return (await this.waitForInstalledCli(state.installer)) ? 'cli-installed' : false;
    }
    return !state.amadeusFailed;
  }

  /**
   * Amadeus has no clone/dist fallback (2.10+ ships no dist/; the legacy 2.5
   * installer is a different mode Studio does not drive). Log loudly what was
   * attempted and the underlying error, and show the exact official command
   * for this OS plus a button to open it in the installer terminal.
   */
  private reportAmadeusFailure(variant: AidlcVariant, attempted: string, error: string): void {
    const hint = variant.installScriptUrl
      ? amadeusManualInstallHint(process.platform, variant.installScriptUrl)
      : '';
    this.outputChannel.appendLine(
      `[AIDLC Amadeus] ${attempted} FAILED: ${error}. ` +
      'There is no clone/dist-copy fallback for Amadeus AI-DLC 2.10+. ' + hint
    );
    vscode.window.showErrorMessage(
      `Amadeus AI-DLC setup failed: ${error} ${hint}`,
      'Open Installer Terminal'
    ).then((action) => {
      if (action === 'Open Installer Terminal') {
        try {
          this.ruleLoader.launchAmadeusInstaller();
        } catch (e) {
          this.outputChannel.appendLine(
            `[AIDLC Amadeus] Could not open the installer terminal: ${e instanceof Error ? e.message : String(e)}`
          );
        }
      }
    });
  }

  /**
   * Bootstrap the `aidlc` CLI for AWS via its official native one-liner, which
   * is followed by `aidlc config`. (Amadeus never reaches here: its installer
   * is launched in a terminal by executeWithBootstrap.) A custom
   * 'git-clone-copy' fork has no CLI to bootstrap, so it uses the clone-copy
   * path directly.
   */
  private async bootstrapCli(workspaceUri: vscode.Uri, variant: AidlcVariant): Promise<void> {
    switch (variant.installMethod) {
      case 'native-installer':
        await this.ruleLoader.installViaNativeInstaller(workspaceUri, this.configureOptions);
        break;
      default:
        // 'repo-installer' (legacy) and 'git-clone-copy' (custom fork) have no
        // CLI to bootstrap; go straight to the clone-based install.
        await this.installViaFallback(workspaceUri, variant);
        break;
    }
  }

  /**
   * LAYERED FALLBACK for AWS and the explicit custom 'git-clone-copy' fork: the
   * repo-clone + official-installer-script + dist-copy path. NEVER used for the
   * Amadeus 2.10+ variant ('amadeus-cli'), which has no dist/ to copy.
   */
  private async installViaFallback(
    workspaceUri: vscode.Uri,
    variant: AidlcVariant,
    progress?: vscode.Progress<{ message?: string; increment?: number }>
  ): Promise<void> {
    if (variant.installMethod === 'amadeus-cli') {
      throw new Error('No clone/dist-copy fallback exists for Amadeus AI-DLC 2.10+.');
    }
    this.outputChannel.appendLine(
      `[AIDLC fallback] Entering the LEGACY repo-clone/dist-copy install path for ` +
      `${variant.label} (installMethod=${variant.installMethod}). The CLI-first path ` +
      'is preferred; an installed `aidlc` CLI avoids this legacy path entirely.'
    );
    switch (variant.installMethod) {
      case 'native-installer':
        progress?.report({ message: 'Fallback: running official installer...' });
        await this.ruleLoader.installViaNativeInstaller(workspaceUri, this.configureOptions);
        break;
      case 'repo-installer':
        progress?.report({ message: 'Fallback: cloning and running the official installer...' });
        await this.ruleLoader.installViaRepoInstaller(workspaceUri);
        break;
      default: // 'git-clone-copy' (custom / legacy manual copy)
        progress?.report({ message: 'Fallback: cloning AIDLC repo...' });
        await this.ruleLoader.cloneAidlcRepo();
        progress?.report({ message: 'Fallback: installing framework into workspace...' });
        await this.ruleLoader.installFramework(workspaceUri);
        break;
    }

    // Keep the shared post-install steps consistent with the primary path.
    await this.ruleLoader.updateGitignore(workspaceUri);
    await this.runDoctor(workspaceUri);
  }

  private async ensureBun(): Promise<boolean> {
    const bunInstaller = new BunInstaller(this.outputChannel);
    const check = await bunInstaller.check();

    if (check.installed) {
      this.outputChannel.appendLine(`✓ bun v${check.version} found`);
      return true;
    }

    this.outputChannel.appendLine('✗ bun not found — installing...');
    return bunInstaller.install();
  }

  private async runDoctor(workspaceUri: vscode.Uri): Promise<void> {
    const cli = new AidlcCli(this.outputChannel, workspaceUri);

    // Run the doctor command that matches how this variant installs, derived
    // directly from the variant's doctorMode:
    //  - 'native' (AWS) -> `aidlc doctor`
    //  - 'bun-tool' (Amadeus/custom) -> `bun <engine dir>/tools/aidlc-utility.ts doctor`
    const mode = this.ruleLoader.variant.doctorMode;

    this.outputChannel.appendLine('');
    this.outputChannel.appendLine('--- AI-DLC doctor ---');

    let result = await cli.doctor(mode);

    // README step 2: when doctor says aidlc resolves only through the
    // interactive PATH, `aidlc config runtime` is the official fix (the rc-file
    // writer is only its fallback). Re-run doctor to confirm.
    if (await this.ruleLoader.fixHookShellPath(workspaceUri, result.raw)) {
      this.outputChannel.appendLine('--- AI-DLC doctor (after PATH fix) ---');
      result = await cli.doctor(mode);
    }

    if (result.passed) {
      const passCount = result.checks.filter((c) => c.passed).length;
      this.outputChannel.appendLine(`\n✓ All checks passed (${passCount} total)`);
      for (const w of result.warnings) {
        this.outputChannel.appendLine(`  ⚠ ${w}`);
      }
    } else {
      this.outputChannel.appendLine(`\n✗ ${result.failures.length} failure(s):`);
      for (const f of result.failures) {
        this.outputChannel.appendLine(`  ✗ ${f}`);
      }
      if (result.warnings.length > 0) {
        for (const w of result.warnings) {
          this.outputChannel.appendLine(`  ⚠ ${w}`);
        }
      }
    }
  }
}
