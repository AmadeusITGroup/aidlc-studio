import * as vscode from 'vscode';
import { SetupCommand } from './commands/setup';
import { StartWorkflowCommand } from './commands/startWorkflow';
import { ResumeWorkflowCommand } from './commands/resumeWorkflow';
import { SwitchIntentCommand } from './commands/switchIntent';
import { OpenReferenceCommand } from './commands/openReference';
import { DoctorCommand } from './commands/doctor';
import { UpdateCommand } from './commands/update';
import { ApproveCommand } from './commands/approve';
import { AidlcQuickCommand } from './commands/aidlcQuickCommand';
import { SystemProvider } from './views/systemProvider';
import { WorkflowProgressProvider } from './views/workflowProgressProvider';
import { StagesProvider } from './views/stagesProvider';
import { ArtifactsProvider } from './views/artifactsProvider';
import { IntentsProvider } from './views/intentsProvider';
import { ApprovalCodeLensProvider } from './providers/approvalCodeLensProvider';
import { StateManager } from './services/stateManager';
import { RuleLoader } from './services/ruleLoader';
import { BunInstaller } from './services/bunInstaller';
import { GitInstaller } from './services/gitInstaller';
import { UpdateChecker } from './services/updateChecker';
import { refreshToolPath } from './services/toolPath';
import { aidlcBinaryCandidates, INSTALLER_TERMINAL_NAME } from './services/installCommands';
import { watchInstallerTerminal } from './services/installerWatch';
import { Intent } from './types';
import * as fs from 'fs';

let stateManager: StateManager;

export function activate(context: vscode.ExtensionContext): void {
  try {
    activateInternal(context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Surface a clear error instead of letting the extension host crash.
    // The most common cause in development is a stale host still holding the
    // previous registration (e.g. after changing the extension id) — a full
    // window reload clears it.
    vscode.window.showErrorMessage(
      `AIDLC Studio failed to activate: ${message}. Try reloading the window (Developer: Reload Window).`
    );
    console.error('AIDLC Studio activation error:', error);
  }
}

function activateInternal(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('AIDLC Studio');
  outputChannel.appendLine('AIDLC Studio activating...');

  // Initialize services
  stateManager = new StateManager(context);
  const ruleLoader = new RuleLoader(context, outputChannel);
  const bunInstaller = new BunInstaller(outputChannel);
  const gitInstaller = new GitInstaller(outputChannel);

  // Restore the variant that was active in the previous session (or auto-detect
  // from workspace files). Must complete before version checks and loadStatus()
  // so all operations target the correct repo from the start.
  const updateChecker = new UpdateChecker(outputChannel, ruleLoader.variant, ruleLoader);
  // Track whether the extension is still active when the async restore finishes.
  let extensionActive = true;
  context.subscriptions.push({ dispose: () => { extensionActive = false; } });
  // The IDE's PATH is fixed when the app starts, and Reload Window keeps it:
  // re-add install folders created since then (e.g. by the first setup), before
  // anything probes `aidlc` or `bun`.
  const log = (line: string) => outputChannel.appendLine(line);
  const variantRestored = refreshToolPath(context, log).then(() => ruleLoader.restoreVariant()).then((variant) => {
    if (!extensionActive) { return; }
    updateChecker.setVariant(variant);
    outputChannel.appendLine(
      `Active variant: ${variant.label} (${variant.installMethod})`
    );
  });

  // Initialize tree view providers
  const systemProvider = new SystemProvider(ruleLoader, updateChecker, bunInstaller, gitInstaller);
  const workflowProgressProvider = new WorkflowProgressProvider(stateManager);
  const stagesProvider = new StagesProvider(stateManager);
  const artifactsProvider = new ArtifactsProvider(stateManager);
  const intentsProvider = new IntentsProvider(stateManager);

  // Initialize CodeLens provider for approval
  const approvalCodeLensProvider = new ApprovalCodeLensProvider(stateManager);

  // Register CodeLens provider for markdown files in aidlc/ directory
  const codeLensDisposable = vscode.languages.registerCodeLensProvider(
    { pattern: '**/aidlc/**/*.md' },
    approvalCodeLensProvider
  );

  // Register tree views
  const systemView = vscode.window.createTreeView('amadeus-aidlc.system', {
    treeDataProvider: systemProvider,
    showCollapseAll: false,
  });

  const progressView = vscode.window.createTreeView('amadeus-aidlc.workflowProgress', {
    treeDataProvider: workflowProgressProvider,
    showCollapseAll: false,
  });

  const stagesView = vscode.window.createTreeView('amadeus-aidlc.stages', {
    treeDataProvider: stagesProvider,
    showCollapseAll: true,
  });

  const artifactsView = vscode.window.createTreeView('amadeus-aidlc.artifacts', {
    treeDataProvider: artifactsProvider,
    showCollapseAll: true,
  });

  const intentsView = vscode.window.createTreeView('amadeus-aidlc.intents', {
    treeDataProvider: intentsProvider,
    showCollapseAll: false,
  });

  // Callback to refresh all views after state changes
  const refreshAll = () => {
    workflowProgressProvider.refresh();
    stagesProvider.refresh();
    artifactsProvider.refresh();
    intentsProvider.refresh();
    approvalCodeLensProvider.refresh();
  };

  // Callback that reloads system status from disk AND refreshes all views.
  // Used after setup/install/update so the System panel reflects reality.
  // Forces a fresh version check (bypasses cache) so the version is current.
  // Also syncs the active variant into updateChecker so version checks target
  // the correct repo for whichever variant was just installed.
  // Calls that arrive while a reload runs are folded into one more reload.
  let reloading: Promise<void> | null = null;
  let reloadAgain = false;
  const reloadStatusAndViews = async (): Promise<void> => {
    if (reloading) {
      reloadAgain = true;
      return reloading;
    }
    reloading = (async () => {
      do {
        reloadAgain = false;
        await refreshToolPath(context, log);
        updateChecker.setVariant(ruleLoader.variant);
        await systemProvider.loadStatus(true);
        refreshAll();
      } while (reloadAgain);
    })().finally(() => { reloading = null; });
    return reloading;
  };

  // The installer runs in its own terminal, often left open once it is done:
  // pick its PATH changes and the new CLI up as soon as it has installed,
  // without waiting for that terminal (or the IDE) to close.
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  context.subscriptions.push(
    watchInstallerTerminal({
      window: vscode.window,
      terminalName: INSTALLER_TERMINAL_NAME,
      binaryPresent: () => aidlcBinaryCandidates(process.platform, home).some((bin) => fs.existsSync(bin)),
      onInstalled: () => {
        log('Installer activity detected: refreshing PATH and the System view.');
        void reloadStatusAndViews();
      },
    })
  );

  // A setup, update or doctor run may come right after an install made in a
  // terminal (e.g. "Run Setup Again"): re-read PATH first so it finds the new
  // tools, and refresh the views once it is done.
  const withFreshPath = (run: () => Promise<unknown>, reloadAfter = false) => async () => {
    await refreshToolPath(context, log);
    try {
      await run();
    } finally {
      if (reloadAfter) { await reloadStatusAndViews(); }
    }
  };

  // `aidlc config` run from a terminal (or by another tool) changes the
  // project's install: show it without a manual refresh.
  let installChangeTimer: ReturnType<typeof setTimeout> | undefined;
  const onInstallFilesChanged = () => {
    if (installChangeTimer !== undefined) { clearTimeout(installChangeTimer); }
    installChangeTimer = setTimeout(() => {
      installChangeTimer = undefined;
      void systemProvider.loadStatus();
    }, 500);
  };
  for (const pattern of [
    '{.kiro,.aidlc}/tools/data/{aidlc-stamp,harness}.json',
    'aidlc/spaces/default/memory',
  ]) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidCreate(onInstallFilesChanged);
    watcher.onDidChange(onInstallFilesChanged);
    watcher.onDidDelete(onInstallFilesChanged);
    context.subscriptions.push(watcher);
  }
  context.subscriptions.push({
    dispose: () => { if (installChangeTimer !== undefined) { clearTimeout(installChangeTimer); } },
  });

  // Register commands
  const setupCmd = new SetupCommand(ruleLoader, outputChannel, reloadStatusAndViews);
  const doctorCmd = new DoctorCommand(ruleLoader, outputChannel);
  const updateCmd = new UpdateCommand(updateChecker, outputChannel, ruleLoader);
  const startCmd = new StartWorkflowCommand(stateManager, outputChannel);
  const resumeCmd = new ResumeWorkflowCommand(stateManager, outputChannel);
  const switchCmd = new SwitchIntentCommand(stateManager, outputChannel);
  const referenceCmd = new OpenReferenceCommand(context);
  const approveCmd = new ApproveCommand(stateManager, outputChannel, refreshAll);
  const quickCmd = new AidlcQuickCommand(outputChannel);

  context.subscriptions.push(
    // Core setup & diagnostics
    // Setup reloads the views itself when it ends (reloadStatusAndViews).
    vscode.commands.registerCommand('amadeus-aidlc.setup', withFreshPath(() => setupCmd.execute())),
    vscode.commands.registerCommand('amadeus-aidlc.installCli', withFreshPath(() => setupCmd.installCli())),
    vscode.commands.registerCommand('amadeus-aidlc.doctor', withFreshPath(() => doctorCmd.execute())),
    vscode.commands.registerCommand('amadeus-aidlc.doctorExport', withFreshPath(() => doctorCmd.executeExport())),
    vscode.commands.registerCommand('amadeus-aidlc.copyFix', async (fix?: string) => {
      if (typeof fix !== 'string' || !fix.trim()) { return; }
      await vscode.env.clipboard.writeText(fix);
      vscode.window.showInformationMessage(`Copied fix to clipboard: ${fix}`);
    }),

    // bun install
    vscode.commands.registerCommand('amadeus-aidlc.installBun', async () => {
      await bunInstaller.install();
      await reloadStatusAndViews();
    }),

    // git install
    vscode.commands.registerCommand('amadeus-aidlc.installGit', async () => {
      await gitInstaller.install();
      await reloadStatusAndViews();
    }),

    // Update — TWO independent operations plus the legacy combined alias.
    // checkForUpdates = CLI-update availability check (Installed CLI row).
    // updateCli       = upgrade the machine-wide `aidlc` binary (`aidlc update`).
    // updateWorkspace = re-apply the installed CLI into this project (`aidlc config`).
    // updateRules     = legacy combined alias: CLI first, THEN workspace.
    vscode.commands.registerCommand('amadeus-aidlc.checkForUpdates', withFreshPath(() => updateCmd.checkForUpdates())),
    vscode.commands.registerCommand('amadeus-aidlc.updateCli', withFreshPath(() => updateCmd.updateCli(), true)),
    vscode.commands.registerCommand('amadeus-aidlc.updateWorkspace', withFreshPath(() => updateCmd.updateWorkspace(), true)),
    vscode.commands.registerCommand('amadeus-aidlc.updateRules', withFreshPath(() => updateCmd.updateRules(), true)),

    // Workflow lifecycle
    vscode.commands.registerCommand('amadeus-aidlc.startWorkflow', () => startCmd.execute()),
    vscode.commands.registerCommand('amadeus-aidlc.resumeWorkflow', () => resumeCmd.execute()),
    vscode.commands.registerCommand('amadeus-aidlc.showStatus', () => quickCmd.status()),

    // Approval actions
    vscode.commands.registerCommand('amadeus-aidlc.approveStage', (stageId?: string) => approveCmd.approveStage(stageId)),
    vscode.commands.registerCommand('amadeus-aidlc.requestChanges', (stageId?: string) => approveCmd.requestChanges(stageId)),
    vscode.commands.registerCommand('amadeus-aidlc.skipStage', (stageId?: string) => approveCmd.skipStage(stageId)),
    vscode.commands.registerCommand('amadeus-aidlc.reviewArtifact', (stageId?: string) => approveCmd.reviewArtifact(stageId)),

    // Analytics
    vscode.commands.registerCommand('amadeus-aidlc.openAnalytics', async () => {
      const { AnalyticsPanel } = await import('./views/analyticsPanel');
      AnalyticsPanel.show();
    }),
    // Agent Office (live, read-only view of the agents)
    vscode.commands.registerCommand('amadeus-aidlc.openAgentOffice', async () => {
      const { AgentOfficePanel } = await import('./views/agentOfficePanel');
      AgentOfficePanel.show(context);
    }),
    vscode.commands.registerCommand('amadeus-aidlc.openIntentAnalytics', async (intentOrItem?: unknown) => {
      const { AnalyticsPanel } = await import('./views/analyticsPanel');
      // The argument may be an Intent object (from switchIntentDirect) or an IntentTreeItem
      let dirName: string | undefined;
      if (intentOrItem && typeof intentOrItem === 'object') {
        const obj = intentOrItem as Record<string, unknown>;
        // From IntentTreeItem with .intent property
        if (obj.intent && typeof obj.intent === 'object') {
          const intent = obj.intent as Record<string, unknown>;
          if (typeof intent.directory === 'string') {
            dirName = intent.directory.split('/').pop();
          }
        }
        // Direct Intent object
        else if (typeof obj.directory === 'string') {
          dirName = (obj.directory as string).split('/').pop();
        }
      }
      AnalyticsPanel.show(dirName);
    }),

    // Documentation
    vscode.commands.registerCommand('amadeus-aidlc.openDocs', async () => {
      const { DocsPanel } = await import('./views/docsPanel');
      DocsPanel.show();
    }),

    // Welcome
    vscode.commands.registerCommand('amadeus-aidlc.openWelcome', async () => {
      const { WelcomePanel } = await import('./views/welcomePanel');
      WelcomePanel.show(context);
    }),

    // Intent switching — direct click from tree (no QuickPick)
    vscode.commands.registerCommand('amadeus-aidlc.switchIntentDirect', async (intent: Intent) => {
      const confirm = await vscode.window.showInformationMessage(
        `Switch to "${intent.label}" (${intent.scope}, ${intent.createdAt})?`,
        'Switch',
        'Cancel'
      );
      if (confirm === 'Switch') {
        try {
          await stateManager.switchToIntent(intent);
          outputChannel.appendLine(`Switched to intent: ${intent.label}`);
          refreshAll();

          // Also refresh the analytics panel if it's open
          import('./views/analyticsPanel').then(({ AnalyticsPanel }) => {
            if (AnalyticsPanel.currentPanel) {
              AnalyticsPanel.currentPanel.refresh();
            }
          });

          // Copy the /aidlc intent command so user can also switch in chat
          const chatCmd = `/aidlc intent ${intent.label}`;
          await vscode.env.clipboard.writeText(chatCmd);

          vscode.window.showInformationMessage(
            `Switched to "${intent.label}". Copied "${chatCmd}" to clipboard — paste in the AI chat to sync the chat session.`,
            'OK'
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          vscode.window.showErrorMessage(`Failed to switch intent: ${msg}`);
        }
      }
    }),

    // Intent switching — legacy command (from command palette)
    vscode.commands.registerCommand('amadeus-aidlc.switchIntent', () => switchCmd.execute()),

    // Navigation
    vscode.commands.registerCommand('amadeus-aidlc.jumpToStage', () => quickCmd.jumpToStage()),
    vscode.commands.registerCommand('amadeus-aidlc.jumpToPhase', () => quickCmd.jumpToPhase()),

    // Configuration
    vscode.commands.registerCommand('amadeus-aidlc.changeScope', () => quickCmd.changeScope()),
    vscode.commands.registerCommand('amadeus-aidlc.changeDepth', () => quickCmd.changeDepth()),
    vscode.commands.registerCommand('amadeus-aidlc.changeTestStrategy', () => quickCmd.changeTestStrategy()),

    // Advanced
    vscode.commands.registerCommand('amadeus-aidlc.compose', () => quickCmd.compose()),
    vscode.commands.registerCommand('amadeus-aidlc.switchSpace', () => quickCmd.switchSpace()),
    vscode.commands.registerCommand('amadeus-aidlc.knowledge', () => quickCmd.knowledge()),
    vscode.commands.registerCommand('amadeus-aidlc.pluginList', () => quickCmd.pluginList()),
    vscode.commands.registerCommand('amadeus-aidlc.version', () => quickCmd.version()),

    // Reference & refresh
    vscode.commands.registerCommand('amadeus-aidlc.openReference', () => referenceCmd.execute()),
    vscode.commands.registerCommand('amadeus-aidlc.refreshViews', () => {
      // A user refresh re-detects the CLI: it may have been (un)installed in a terminal.
      systemProvider.loadStatus(true);
      refreshAll();
    }),
    vscode.commands.registerCommand('amadeus-aidlc.copyAndContinue', () => startCmd.continueWorkflow()),

    // Views & providers
    systemView,
    progressView,
    stagesView,
    artifactsView,
    intentsView,
    codeLensDisposable,
    outputChannel,
  );

  // --- Startup logic ---

  // Load system status (setup, bun, version) — wait for variant to be restored
  // first so the version check targets the correct repo from the very first load.
  void variantRestored.then(() => systemProvider.loadStatus());

  // Auto-check for updates on startup (5s delay so activation stays snappy)
  const config = vscode.workspace.getConfiguration('amadeus-aidlc');
  if (config.get<boolean>('autoCheckUpdates', true)) {
    setTimeout(() => {
      updateChecker.getVersionInfo().then((info) => {
        if (info?.updateAvailable) {
          systemProvider.refresh();
          const detail = [
            `Current: ${info.currentVersion ?? '?'}`,
            `Latest: ${info.latestVersion}`,
          ].filter(Boolean).join('\n');

          vscode.window.showInformationMessage(
            `AIDLC CLI update available: ${info.currentVersion ?? '?'} → ${info.latestVersion}`,
            { detail },
            'Update CLI Now',
            'View Details',
            'Later'
          ).then((action) => {
            if (action === 'Update CLI Now') {
              vscode.commands.executeCommand('amadeus-aidlc.updateCli');
            } else if (action === 'View Details') {
              vscode.commands.executeCommand('amadeus-aidlc.checkForUpdates');
            }
          });
        }
      });
    }, 5000);
  }

  // Auto-detect setup
  if (config.get<boolean>('autoDetectSetup', true)) {
    checkSetupAndResume(ruleLoader, stateManager, approveCmd);
  }

  // Set initial context for approval menu visibility
  stateManager.getCurrentState().then((state) => {
    const hasAwaiting = state?.stages.some((s) => s.status === 'awaiting-approval') ?? false;
    vscode.commands.executeCommand('setContext', 'amadeus-aidlc.hasAwaitingApproval', hasAwaiting);
  });

  // Watch for state file changes to auto-refresh views.
  // The AWS native binary writes state atomically (temp-file + rename), which
  // fires onDidCreate rather than onDidChange for the first write in an intent.
  // Subscribe to both so views update regardless of write strategy.
  const stateWatcher = vscode.workspace.createFileSystemWatcher('**/aidlc/**/aidlc-state.*');
  const onStateChange = () => {
    outputChannel.appendLine('State file changed — refreshing views.');
    stateManager.invalidateCache();
    refreshAll();
  };
  stateWatcher.onDidChange(onStateChange);
  stateWatcher.onDidCreate(onStateChange);
  context.subscriptions.push(stateWatcher);

  // Also watch the active-intent pointer so switching intents (which rewrites
  // this file without touching aidlc-state.md) is picked up immediately.
  const intentPointerWatcher = vscode.workspace.createFileSystemWatcher(
    '**/aidlc/spaces/default/intents/active-intent'
  );
  intentPointerWatcher.onDidChange(onStateChange);
  intentPointerWatcher.onDidCreate(onStateChange);
  context.subscriptions.push(intentPointerWatcher);

  // Watch intents.json so the Intents panel updates when a new intent is created.
  const intentsJsonWatcher = vscode.workspace.createFileSystemWatcher(
    '**/aidlc/spaces/default/intents/intents.json'
  );
  intentsJsonWatcher.onDidChange(onStateChange);
  intentsJsonWatcher.onDidCreate(onStateChange);
  context.subscriptions.push(intentsJsonWatcher);

  // Watch the framework's plugin data files (in every engine dir, like the
  // install watcher above) so the System panel's Plugins row updates when a
  // plugin is composed or removed. Only the plugin inventory is re-read;
  // harness.json changes already trigger a full loadStatus above.
  const pluginDataWatcher = vscode.workspace.createFileSystemWatcher(
    '{.kiro,.aidlc}/tools/data/{plugin-*,stage-graph,aidlc-manifest}.json'
  );
  const onPluginDataChange = () => { void systemProvider.reloadPlugins(); };
  pluginDataWatcher.onDidChange(onPluginDataChange);
  pluginDataWatcher.onDidCreate(onPluginDataChange);
  pluginDataWatcher.onDidDelete(onPluginDataChange);
  context.subscriptions.push(pluginDataWatcher);

  outputChannel.appendLine('AIDLC Studio activated.');

  // Show welcome page on first install (or if setting is enabled)
  const showWelcome = config.get<boolean>('showWelcomeOnStartup', true);
  const hasSeenWelcome = context.globalState.get<boolean>('hasSeenWelcome', false);
  if (showWelcome && !hasSeenWelcome) {
    context.globalState.update('hasSeenWelcome', true);
    import('./views/welcomePanel').then(({ WelcomePanel }) => WelcomePanel.show(context));
  }
}

export function deactivate(): void {
  // Cleanup handled by disposables in context.subscriptions
}

/**
 * Check if workspace is configured and offer resume if workflow is active.
 * Also auto-opens artifact if a stage is awaiting approval.
 */
async function checkSetupAndResume(
  ruleLoader: RuleLoader,
  stateManager: StateManager,
  approveCmd: ApproveCommand
): Promise<void> {
  const isConfigured = await ruleLoader.isWorkspaceConfigured();

  if (!isConfigured) {
    const action = await vscode.window.showInformationMessage(
      'AIDLC is not configured in this workspace. Set it up now?',
      'Set Up',
      'Not Now',
      "Don't Ask Again"
    );

    if (action === 'Set Up') {
      vscode.commands.executeCommand('amadeus-aidlc.setup');
    } else if (action === "Don't Ask Again") {
      const config = vscode.workspace.getConfiguration('amadeus-aidlc');
      await config.update('autoDetectSetup', false, vscode.ConfigurationTarget.Workspace);
    }
    return;
  }

  // Check for in-progress workflow
  const state = await stateManager.getCurrentState();
  if (!state || state.stagesCompleted >= state.stagesTotal) {
    return;
  }

  // Check if a stage is awaiting approval — auto-open the artifact
  const awaitingStage = state.stages.find((s) => s.status === 'awaiting-approval');
  if (awaitingStage) {
    vscode.commands.executeCommand('setContext', 'amadeus-aidlc.hasAwaitingApproval', true);

    const action = await vscode.window.showInformationMessage(
      `Stage ${awaitingStage.id} (${awaitingStage.name}) is awaiting your approval.`,
      'Review Now',
      'Later'
    );

    if (action === 'Review Now') {
      approveCmd.reviewArtifact(awaitingStage.id);
    }
    return;
  }

  // Otherwise just inform about in-progress workflow
  const phaseName = ['Initialization', 'Ideation', 'Inception', 'Construction', 'Operation'][state.currentPhase] ?? 'Unknown';
  const currentStage = state.stages.find((s) => s.id === state.currentStageId);

  const action = await vscode.window.showInformationMessage(
    `AIDLC workflow in progress: ${phaseName} > ${currentStage?.name ?? state.currentStageId} (${state.stagesCompleted}/${state.stagesTotal}).`,
    'Copy Continue Command',
    'Later'
  );

  if (action === 'Copy Continue Command') {
    const continueCmd = `/aidlc please continue the workflow for the "${state.intent.label}" intent${currentStage ? ` from stage ${currentStage.id} (${currentStage.name})` : ''}`;
    await vscode.env.clipboard.writeText(continueCmd);
    vscode.window.showInformationMessage('Copied to clipboard. Paste in the AI chat to continue.');
  }
}
