import * as vscode from 'vscode';
import { compareFullVersion, isComparableVersion, UpdateChecker, VersionInfo } from '../services/updateChecker';
import { RuleLoader } from '../services/ruleLoader';
import { BunInstaller } from '../services/bunInstaller';
import { GitInstaller } from '../services/gitInstaller';
import { readRepoFrameworkVersion, REPO_VERSION_FILE_RELPATH } from '../services/repoVersionReader';
import { variantNeedsBun } from '../services/variants';
import { harnessDisplayName, InstalledHarness, installsDisplayName } from '../services/harnessLayout';

/** The numeric x.y.z part of a version; a variant build suffix (e.g. Amadeus `-1a.…`) is dropped. */
const coreVersion = (v: string): string => v.match(/\d+\.\d+\.\d+/)?.[0] ?? v;
import { DoctorCheck, DoctorResult } from '../services/doctorParser';
import {
  lastDoctorResult,
  onDoctorResult,
  splitDoctorResult,
  summarizeDoctorHealth,
} from '../services/doctorStatus';
import { PluginInfo, PluginInventory, readInstalledPlugins } from '../services/pluginReader';

type HealthScope = 'machine' | 'workspace';

/**
 * System view — two collapsible sections, then Analytics and Documentation:
 *   - Machine:   Git, bun (only when this AI-DLC needs it), the installed
 *                `aidlc` CLI, and Machine Health
 *   - Workspace: Setup (harnesses), the AIDLC Framework version, Plugins, and Workspace Health
 * Every row is click-to-act:
 *   - Setup not done → click sets the workspace up
 *   - Git, bun and Installed CLI are status only (not clickable); a missing
 *     CLI, or bun when needed (not for an AWS native install), turns Machine Health into "Set Up My Machine", which
 *     installs them; a missing Git row has an inline install button
 *   - Health → click runs /aidlc --doctor; after a doctor run it shows the
 *              result and expands to the checks needing attention
 *   - Installed CLI → an inline "Update CLI" button when an update is available
 *   - Plugins → expands to the AI-DLC plugins composed into this workspace
 */
export class SystemProvider implements vscode.TreeDataProvider<SystemItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<SystemItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private setupConfigured: boolean | null = null;
  private install: InstalledHarness | null = null;
  private installs: InstalledHarness[] = [];
  private bunInstalled: boolean | null = null;
  private bunVersion: string | null = null;
  private gitInstalled: boolean | null = null;
  private gitVersion: string | null = null;
  private versionInfo: VersionInfo | null = null;
  private repoVersion: string | null = null;
  /** Engine-dir-relative file the workspace framework version was read from. */
  private repoVersionSource: string | null = null;
  /** undefined = not loaded yet; null = no framework data dir; empty plugins = none composed. */
  private plugins: PluginInventory | null | undefined = undefined;

  constructor(
    private readonly ruleLoader: RuleLoader,
    private readonly updateChecker: UpdateChecker,
    private readonly bunInstaller: BunInstaller,
    private readonly gitInstaller: GitInstaller
  ) {
    onDoctorResult(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  /**
   * Reload system status.
   * @param forceVersionCheck When true, bypasses the version cache and does a
   *   fresh check (used right after setup/update so the version reflects reality).
   */
  async loadStatus(forceVersionCheck = false): Promise<void> {
    // --- Phase 1: fast, local checks (filesystem + bun) ---
    // These must never block on network calls, so the System panel updates
    // immediately instead of sitting on "Checking..." while version lookups
    // (curl / git ls-remote) run in the background.
    const workspaceInstall = await this.ruleLoader.workspaceInstall();
    this.setupConfigured = workspaceInstall.configured;
    this.install = workspaceInstall.install;
    this.installs = workspaceInstall.installs;

    const bunCheck = await this.bunInstaller.check();
    this.bunInstalled = bunCheck.installed;
    this.bunVersion = bunCheck.version ?? null;

    // git is a fast LOCAL check — run it in the same fast/local phase as bun,
    // never the async network phase below.
    const gitCheck = await this.gitInstaller.check();
    this.gitInstalled = gitCheck.installed;
    this.gitVersion = gitCheck.version ?? null;

    await this.updateSetupContext();

    // Plugins are a fast LOCAL read of the framework's compiled data files.
    await this.readPlugins();

    // Render the fast results right away.
    this.refresh();

    // --- Phase 2: slow, network-bound checks (fire-and-forget) ---
    // Run these without blocking loadStatus; refresh the view when each
    // resolves. Failures are swallowed so a network issue never hangs the UI.
    void this.loadVersionInfo(forceVersionCheck);
  }

  /**
   * Re-read only the plugin inventory and refresh the view. Used by the file
   * watcher on the framework's plugin data files, so a plugin change does not
   * re-run the slower setup and version checks.
   */
  async reloadPlugins(): Promise<void> {
    await this.readPlugins();
    this.refresh();
  }

  private async readPlugins(): Promise<void> {
    const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    try {
      this.plugins = workspaceUri ? await readInstalledPlugins(workspaceUri, this.install?.engineDir) : null;
    } catch {
      this.plugins = null;
    }
  }

  /**
   * Background version checks. Never throws; refreshes the view as results
   * arrive so the slow network lookups don't block the fast local status.
   */
  private async loadVersionInfo(forceVersionCheck: boolean): Promise<void> {
    // Row A — installed CLI version (variant + channel). MACHINE-scoped: always
    // probe for a globally-installed `aidlc` CLI, independent of whether THIS
    // workspace is configured. (Previously gated on setupConfigured, which made
    // the CLI row wrongly read "not installed" in an empty project even when a
    // global CLI was present.) The checker reads on-disk install metadata /
    // `aidlc --version` and resolves to null when no CLI exists.
    try {
      this.versionInfo = forceVersionCheck
        ? await this.updateChecker.checkForUpdates()
        : await this.updateChecker.getVersionInfo();
    } catch {
      this.versionInfo = null;
    }

    // Row B — the framework version installed in this workspace: the install stamp
    // (<engine dir>/tools/data/aidlc-stamp.json), else the manifest, else the legacy
    // tools/aidlc-version.ts. Independent of the installed CLI; read as text (never
    // executed). Swallow failures → null (rendered as "Not configured").
    const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    const framework = workspaceUri ? await readRepoFrameworkVersion(workspaceUri, this.install?.engineDir) : null;
    this.repoVersion = framework?.version ?? null;
    this.repoVersionSource = framework?.source ?? null;

    await this.updateSetupContext();
    this.refresh();
  }

  /** Setup is "done" only when the workspace is set up and the machine has the CLI and, when needed, bun. */
  private async updateSetupContext(): Promise<void> {
    const setupDone = this.setupConfigured && !this.bunMissing && !this.cliMissing;
    await vscode.commands.executeCommand('setContext', 'amadeus-aidlc.setupDone', setupDone);
    await vscode.commands.executeCommand('setContext', 'amadeus-aidlc.workspaceConfigured', this.setupConfigured);
  }

  /** No `aidlc` CLI on this machine, for a variant that needs one (a custom fork runs without). */
  private get cliMissing(): boolean {
    return !!this.versionInfo?.cliAbsent && this.ruleLoader.variant?.installMethod !== 'git-clone-copy';
  }

  /**
   * Whether this AI-DLC needs bun (variantNeedsBun, which reads the installed
   * CLI and workspace framework versions): never for an AWS native install.
   * When it does not, the System view has no bun row at all.
   */
  private get bunNeeded(): boolean {
    const cliVersion = this.versionInfo?.cliAbsent ? null : this.versionInfo?.currentVersion;
    return variantNeedsBun(this.ruleLoader.variant, cliVersion, this.setupConfigured ? this.repoVersion : null);
  }

  /** No bun on this machine, for a variant that needs it. */
  private get bunMissing(): boolean {
    return this.bunInstalled === false && this.bunNeeded;
  }

  /** A newer CLI release than the installed one. Informational: the installed CLI still works. */
  private get cliUpdate(): { current: string; latest: string } | null {
    const info = this.versionInfo;
    if (!info || info.cliAbsent || !info.updateAvailable || !info.currentVersion) {
      return null;
    }
    return { current: info.currentVersion, latest: info.latestVersion };
  }

  /**
   * The workspace's framework is newer than the installed CLI, so the CLI may not
   * understand it. Only the numeric versions are compared: a variant's build
   * suffix (e.g. Amadeus `-1a.…`) may be on one side only.
   */
  private get cliBehindFramework(): { current: string; framework: string } | null {
    const current = this.versionInfo?.cliAbsent ? null : this.versionInfo?.currentVersion;
    const framework = this.setupConfigured ? this.repoVersion : null;
    if (!current || !framework || !isComparableVersion(current) || !isComparableVersion(framework)) {
      return null;
    }
    return compareFullVersion(coreVersion(framework), coreVersion(current)) > 0 ? { current, framework } : null;
  }

  /**
   * The installed CLI is newer than the workspace's framework, so refreshing the
   * workspace (`aidlc config`) brings it up to the CLI's release. As above, only
   * the numeric versions are compared.
   */
  private get workspaceBehindCli(): { framework: string; cli: string } | null {
    const current = this.versionInfo?.cliAbsent ? null : this.versionInfo?.currentVersion;
    const framework = this.setupConfigured ? this.repoVersion : null;
    if (!current || !framework || !isComparableVersion(current) || !isComparableVersion(framework)) {
      return null;
    }
    return compareFullVersion(coreVersion(current), coreVersion(framework)) > 0
      ? { framework, cli: coreVersion(current) }
      : null;
  }

  getTreeItem(element: SystemItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: SystemItem): Promise<SystemItem[]> {
    const context = element?.contextValue ?? '';
    if (!element) {
      return [
        this.buildMachineSection(),
        this.buildWorkspaceSection(),
        this.buildAnalyticsItem(),
        this.buildDocsItem(),
      ];
    }
    if (context.startsWith('system-section-machine')) {
      return [
        this.buildGitItem(),
        ...(this.bunNeeded ? [this.buildBunItem()] : []),
        this.buildVersionItem(),
        this.buildHealthItem('machine'),
      ];
    }
    if (context.startsWith('system-section-workspace')) {
      return [
        this.buildSetupItem(),
        this.buildRepoVersionItem(),
        this.buildPluginsItem(),
        this.buildHealthItem('workspace'),
      ];
    }
    if (context.startsWith('system-health-machine')) {
      return this.buildHealthChildren('machine');
    }
    if (context.startsWith('system-health-workspace')) {
      return this.buildHealthChildren('workspace');
    }
    // Other expandable rows (Plugins, Bundled) carry their own children.
    return element.children;
  }

  // --- Item builders ---

  private buildMachineSection(): SystemItem {
    const missing = [
      this.gitInstalled === false ? 'Git' : null,
      this.bunMissing ? 'bun' : null,
      this.cliMissing ? 'aidlc CLI' : null,
    ].filter((m): m is string => m !== null);
    const item = new SystemItem(
      'Machine',
      missing.length > 0 ? `Missing: ${missing.join(', ')}` : this.bunNeeded ? 'Git, bun, aidlc CLI' : 'Git, aidlc CLI',
      new vscode.ThemeIcon('device-desktop'),
      'system-section-machine'
    );
    item.id = 'system-section-machine';
    item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    item.tooltip = new vscode.MarkdownString(
      '**Machine**\n\nWhat AI-DLC needs on this machine, shared by every workspace: Git and the `aidlc` CLI' +
      (this.bunNeeded ? ', and bun for this AI-DLC version.' : '.')
    );
    return item;
  }

  private buildWorkspaceSection(): SystemItem {
    const description = this.setupConfigured === null
      ? 'Checking...'
      : this.setupConfigured
        ? (this.installs.length > 0 ? `Set up (${installsDisplayName(this.installs)})` : 'Set up')
        : 'Not set up';
    const item = new SystemItem(
      'Workspace',
      description,
      new vscode.ThemeIcon('root-folder'),
      'system-section-workspace'
    );
    item.id = 'system-section-workspace';
    item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    item.tooltip = new vscode.MarkdownString(
      '**Workspace**\n\nAI-DLC in this workspace: its harnesses, its framework version and its health.'
    );
    return item;
  }

  // Plugins — the AI-DLC plugins composed into THIS workspace, read from the
  // framework's compiled data files (<engine dir>/tools/data/plugin-*.json and
  // the stage graph). Expands to one child row per plugin.
  private buildPluginsItem(): SystemItem {
    if (this.plugins === undefined) {
      return new SystemItem('Plugins', 'Checking...', new vscode.ThemeIcon('loading~spin'), 'system-plugins-loading');
    }

    if (this.plugins === null) {
      const item = new SystemItem(
        'Plugins',
        'Not configured',
        new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('descriptionForeground')),
        'system-plugins-na'
      );
      item.tooltip = new vscode.MarkdownString(
        `**No plugin data.**\n\nThis workspace has no \`${this.install?.engineDir ?? '<engine dir>'}/tools/data/\` directory, so AI-DLC is not set up here.`
      );
      return item;
    }

    const { plugins, frameworkVersion } = this.plugins;

    if (plugins.length === 0) {
      const item = new SystemItem(
        'Plugins',
        'None installed',
        new vscode.ThemeIcon('extensions', new vscode.ThemeColor('descriptionForeground')),
        'system-plugins-none'
      );
      item.tooltip = new vscode.MarkdownString(
        '**No plugins installed.**\n\nThis workspace runs the base AI-DLC framework only.\n\n*Run `/aidlc --doctor` for the framework\'s own view.*'
      );
      return item;
    }

    const installed = plugins.filter((p) => !p.bundled);
    const bundled = plugins.filter((p) => p.bundled);

    const children = installed.map((plugin) => this.buildPluginChild(plugin, plugin.version));
    if (bundled.length > 0) {
      children.push(this.buildBundledGroup(bundled, frameworkVersion));
    }

    const notSelected = plugins.filter((p) => p.selected === false).length;
    const countParts = [`${installed.length} installed`];
    if (bundled.length > 0) { countParts.push(`${bundled.length} bundled`); }
    if (notSelected > 0) { countParts.push(`${notSelected} not selected`); }
    const item = new SystemItem(
      'Plugins',
      countParts.join(' · '),
      new vscode.ThemeIcon(
        'extensions',
        new vscode.ThemeColor(notSelected > 0 ? 'notificationsWarningIcon.foreground' : 'charts.blue')
      ),
      'system-plugins',
      children
    );
    item.tooltip = new vscode.MarkdownString(
      `**AI-DLC plugins: ${plugins.length}**\n\nPlugins composed into this workspace, read from \`${this.install?.engineDir ?? '<engine dir>'}/tools/data/\`. Plugins shipped with the framework release are grouped under **Bundled**.\n\n*Expand to see each plugin. Run \`/aidlc --doctor\` for the framework's own health check.*`
    );
    return item;
  }

  // Bundled — plugins the framework release itself shipped (their files are
  // listed in aidlc-manifest.json). Each shows the release that brought it
  // rather than a plugin version of its own. The release is taken from the
  // Installed CLI row (variant + full version, same source); before that
  // background check resolves, or without a CLI, the manifest's core
  // frameworkVersion is used.
  private buildBundledGroup(bundled: PluginInfo[], frameworkVersion: string | null): SystemItem {
    const cliVersion = this.versionInfo && !this.versionInfo.cliAbsent
      ? this.versionInfo.currentVersion
      : null;
    const version = cliVersion ?? frameworkVersion;
    const release = cliVersion
      ? `${this.variantLabel(this.versionInfo?.variantDisplayId ?? 'aws')} ${cliVersion}`
      : frameworkVersion ? `AI-DLC ${frameworkVersion}` : null;
    const item = new SystemItem(
      'Bundled',
      release ?? '',
      new vscode.ThemeIcon('package', new vscode.ThemeColor('charts.blue')),
      'system-plugins-bundled',
      bundled.map((plugin) => this.buildPluginChild(plugin, version, true))
    );
    item.tooltip = new vscode.MarkdownString(
      `**Bundled plugins: ${bundled.length}**\n\nShipped with the AI-DLC release${release ? ` (\`${release}\`)` : ''}, not installed separately.`
    );
    return item;
  }

  private buildPluginChild(plugin: PluginInfo, version: string | null, bundled = false): SystemItem {
    // Show only the version; with no version recorded, show nothing.
    const item = new SystemItem(
      plugin.name,
      version ? `v${version}` : '',
      plugin.selected === false
        ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('notificationsWarningIcon.foreground'))
        : new vscode.ThemeIcon('plug', new vscode.ThemeColor('testing.iconPassed')),
      plugin.selected === false ? 'system-plugin-unselected' : 'system-plugin'
    );

    // Values come from workspace files: render them as inline code and strip
    // backticks so file content cannot inject markdown.
    const code = (value: string) => `\`${value.replace(/`/g, '')}\``;
    const lines = [`**${code(plugin.name)}**${version ? ` ${code(version)}` : ''}`];
    if (bundled) {
      lines.push('', `Bundled with the AI-DLC framework${version ? ` ${code(version)}` : ''}.`);
    }
    if (plugin.selected === false) {
      lines.push('', '*Found in the install but not in the `plugins` selection of `harness.json`.*');
    }
    item.tooltip = new vscode.MarkdownString(lines.join('\n'));
    return item;
  }

  private buildDocsItem(): SystemItem {
    const item = new SystemItem(
      'Documentation',
      'Extension guide & AIDLC reference',
      rowIcon('book'),
      'system-docs'
    );
    item.tooltip = new vscode.MarkdownString(
      '**Documentation**\n\nOpen the built-in guide covering:\n- Getting started with the extension\n- Sidebar views explained\n- All commands\n- AIDLC workflow overview & scopes\n- Quick reference & troubleshooting\n\n*Click to open.*'
    );
    item.command = { command: 'amadeus-aidlc.openDocs', title: 'Open Documentation' };
    return item;
  }

  private buildAnalyticsItem(): SystemItem {
    const item = new SystemItem(
      'Analytics',
      'View workflow analytics',
      rowIcon('graph'),
      'system-analytics'
    );
    item.tooltip = new vscode.MarkdownString(
      '**Analytics Dashboard**\n\nOpen a detailed dashboard showing intent progress, stage breakdowns, artifact counts, and scope distribution.\n\n*Click to open.*'
    );
    item.command = { command: 'amadeus-aidlc.openAnalytics', title: 'Open Analytics' };
    return item;
  }

  /** Where this project's framework version was read from (the installed harness's engine dir). */
  private versionFilePath(): string {
    return `${this.install?.engineDir ?? '<engine dir>'}/${this.repoVersionSource ?? REPO_VERSION_FILE_RELPATH}`;
  }

  private buildSetupItem(): SystemItem {
    if (this.setupConfigured === null) {
      const item = new SystemItem('Setup', 'Checking...', new vscode.ThemeIcon('loading~spin'), 'system-setup-loading');
      return item;
    }

    if (this.setupConfigured) {
      const item = new SystemItem(
        'Setup',
        this.installs.length > 0 ? `Installed (${installsDisplayName(this.installs)})` : 'Installed',
        rowIcon('plug', 'ok'),
        'system-setup-ok'
      );
      item.tooltip = new vscode.MarkdownString(
        '**AIDLC is installed.**\n\nThe framework (skills, tools, hooks, agents) is present in this workspace' +
        (this.installs.length > 0
          ? ` for ${this.installs.map((i) => `${harnessDisplayName(i)} (\`${i.engineDir}/\`)`).join(' and ')}`
          : '') +
        '.\n\n`/aidlc` is available in the AI chat.\n\nTo add a harness or reinstall, use the gear on the Workspace header.'
      );
      return item;
    }

    // Not configured — click sets up
    const item = new SystemItem(
      'Setup',
      'Not set up',
      rowIcon('plug', 'warn'),
      'system-setup-missing'
    );
    item.tooltip = new vscode.MarkdownString(
      '**AIDLC is not set up in this workspace.**\n\nClick to set the workspace up:\n- Installs the `aidlc` CLI first if this machine has none, then carries on\n- Installs the framework into `aidlc/` and the AI tool folder (`.kiro/`, or `.github/` and `.aidlc/` for copilot)\n- Runs `/aidlc --doctor` to verify\n\n*Click to start initial setup.*'
    );
    item.command = { command: 'amadeus-aidlc.setup', title: 'Set Up AIDLC Workspace' };
    return item;
  }

  private buildBunItem(): SystemItem {
    if (this.bunInstalled === null) {
      return new SystemItem('bun', 'Checking...', new vscode.ThemeIcon('loading~spin'), 'system-bun-loading');
    }

    if (this.bunInstalled) {
      const item = new SystemItem(
        'bun',
        `v${this.bunVersion ?? 'installed'}`,
        rowIcon('package', 'ok'),
        'system-bun-ok'
      );
      item.tooltip = new vscode.MarkdownString(
        `**bun v${this.bunVersion ?? 'unknown'}**\n\nRequired runtime for AIDLC hooks and tools. Installed and on PATH.`
      );
      return item;
    }

    // Not installed: Machine Health turns into "Set Up My Machine".
    const item = new SystemItem(
      'bun',
      'Not installed',
      rowIcon('package', 'warn'),
      'system-bun-missing'
    );
    item.tooltip = new vscode.MarkdownString(
      '**bun is not installed.**\n\nbun is the JavaScript runtime AIDLC uses for its hooks and deterministic tools.\n\n*Use Set Up My Machine below to install it.*'
    );
    return item;
  }

  private buildGitItem(): SystemItem {
    if (this.gitInstalled === null) {
      return new SystemItem('Git', 'Checking...', new vscode.ThemeIcon('loading~spin'), 'system-git-loading');
    }

    if (this.gitInstalled) {
      const item = new SystemItem(
        'Git',
        `v${this.gitVersion ?? 'installed'}`,
        rowIcon('source-control', 'ok'),
        'system-git-ok'
      );
      item.tooltip = new vscode.MarkdownString(
        `**Git v${this.gitVersion ?? 'unknown'}**\n\nUsed to check variant access (\`git ls-remote\`) and clone custom forks. Installed and on PATH.`
      );
      return item;
    }

    // Not installed: the row's inline button installs Git.
    const item = new SystemItem(
      'Git',
      'Not installed',
      rowIcon('source-control', 'warn'),
      'system-git-missing'
    );
    item.tooltip = new vscode.MarkdownString(
      '**Git is not installed.**\n\nGit is used to check whether you have access to a variant (`git ls-remote`) and to clone custom forks.\n\n*Use the install button on this row to install Git.*'
    );
    return item;
  }

  /**
   * Prerequisite issues of each scope. Git is purely informational (its own
   * row) and must not affect Health pass/fail. The CLI counts unless the
   * variant runs without one (a custom fork).
   */
  private prerequisiteIssues(scope: HealthScope): string[] {
    const issues: string[] = [];
    if (scope === 'machine') {
      if (this.bunMissing) { issues.push('bun not installed'); }
      if (this.cliMissing) { issues.push('aidlc CLI not installed'); }
    } else if (this.setupConfigured === false) {
      issues.push('AIDLC not set up in this workspace');
    }
    return issues;
  }

  /** This scope's part of the last doctor run, or null when it has no part. */
  private doctorPart(scope: HealthScope): DoctorResult | null {
    const doctor = lastDoctorResult();
    if (!doctor) {
      return null;
    }
    const split = splitDoctorResult(doctor);
    return scope === 'machine' ? split.machine : split.workspace;
  }

  private buildHealthItem(scope: HealthScope): SystemItem {
    const label = scope === 'machine' ? 'Machine Health' : 'Workspace Health';
    const contextPrefix = `system-health-${scope}`;
    const issues = this.prerequisiteIssues(scope);
    if (scope === 'machine' && issues.length > 0) {
      return this.buildSetUpMachineItem();
    }
    const doctor = this.doctorPart(scope);
    const behind = scope === 'machine' ? this.cliBehindFramework : null;
    const update = scope === 'machine' ? this.cliUpdate : null;
    const behindNote = behind
      ? `The workspace's AIDLC Framework (${behind.framework}) is newer than the installed CLI (${behind.current}): update the CLI.`
      : null;
    const updateNote = update ? `aidlc CLI ${update.latest} is available (installed: ${update.current}).` : null;
    const notes = [behindNote, updateNote].filter((n): n is string => n !== null);

    const healthIcon = scope === 'machine' ? 'heart' : 'pulse';

    if (doctor) {
      const summary = summarizeDoctorHealth(doctor);
      const state = issues.length > 0 ? 'fail' : behind && summary.state === 'pass' ? 'warn' : summary.state;
      const icon = rowIcon(healthIcon, state === 'pass' ? 'ok' : state);
      const description = behind && summary.state === 'pass' ? 'CLI older than the workspace framework' : summary.description;
      const item = new SystemItem(label, description, icon, `${contextPrefix}-${state}`);
      if (issues.length > 0 || notes.length > 0 || doctor.checks.some((c) => !c.passed)) {
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      }
      const lines = [`**Last doctor run:** ${doctor.summary ?? summary.description}`];
      if (issues.length > 0 || notes.length > 0) {
        lines.push('', ...[...issues, ...notes].map((i) => `- ${i}`));
      }
      lines.push('', 'Run the health check again with the button on this row.');
      item.tooltip = new vscode.MarkdownString(lines.join('\n'));
      return item;
    }

    if (issues.length === 0) {
      const item = new SystemItem(
        label,
        behind ? 'CLI older than the workspace framework' : 'Prerequisites met',
        behind
          ? rowIcon(healthIcon, 'warn')
          : rowIcon(healthIcon, 'ok'),
        `${contextPrefix}-${behind ? 'warn' : 'ok'}`
      );
      if (notes.length > 0) {
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      }
      item.tooltip = new vscode.MarkdownString(
        (behind ? '**Prerequisites met, with a warning.**' : '**Prerequisites met.**') +
        (notes.length > 0 ? `\n\n${notes.map((n) => `- ${n}`).join('\n')}` : '') +
        (scope === 'machine' && lastDoctorResult()
          ? '\n\nThe last doctor run named no machine checks, so they show under Workspace Health.'
          : '') +
        '\n\nRun the full `/aidlc --doctor` health check with the button on this row.'
      );
      return item;
    }

    const item = new SystemItem(
      label,
      `${issues.length} issue(s)`,
      rowIcon(healthIcon, 'fail'),
      `${contextPrefix}-failing`
    );
    item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    item.tooltip = new vscode.MarkdownString(
      `**Issues found:**\n\n${issues.map((i) => `- ${i}`).join('\n')}\n\nRun the full health check with the button on this row.`
    );
    return item;
  }

  /**
   * Stands in for Machine Health while bun or the CLI is missing: the rows
   * above already show what is missing, this one installs it.
   */
  private buildSetUpMachineItem(): SystemItem {
    const item = new SystemItem(
      'Set Up My Machine',
      this.cliMissing ? 'Install the aidlc CLI' : 'Install bun',
      rowIcon('tools', 'warn'),
      'system-health-machine-setup'
    );
    item.tooltip = new vscode.MarkdownString(
      '**This machine is missing a prerequisite.**\n\n*Click to install what is missing. The workspace is left as is.*'
    );
    item.command = { command: 'amadeus-aidlc.installCli', title: 'Set Up My Machine' };
    return item;
  }

  /** Prerequisite issues and the doctor checks that need attention (failures first). */
  private buildHealthChildren(scope: HealthScope): SystemItem[] {
    const children = this.prerequisiteIssues(scope).map((issue) => new SystemItem(
      issue,
      '',
      new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
      'system-health-issue'
    ));
    const behind = scope === 'machine' ? this.cliBehindFramework : null;
    if (behind) {
      const item = new SystemItem(
        'CLI older than the workspace framework',
        `framework ${behind.framework}, CLI ${behind.current}`,
        new vscode.ThemeIcon('warning', new vscode.ThemeColor('notificationsWarningIcon.foreground')),
        'system-health-cli-behind'
      );
      item.tooltip = new vscode.MarkdownString(
        `**The workspace's AIDLC Framework (\`${behind.framework}\`) is newer than the installed CLI (\`${behind.current}\`).**\n\nThe CLI may not understand this workspace. Update the CLI with the button on this row.`
      );
      children.push(item);
    }
    const update = scope === 'machine' ? this.cliUpdate : null;
    const updateChild = update ? this.buildCliUpdateNote(update) : null;
    const doctor = this.doctorPart(scope);
    if (!doctor) {
      return updateChild ? [...children, updateChild] : children;
    }
    const ordered: DoctorCheck[] = [
      ...doctor.checks.filter((c) => c.severity === 'fail'),
      ...doctor.checks.filter((c) => c.severity === 'warn'),
    ];
    for (const check of ordered) {
      const failed = check.severity === 'fail';
      const child = new SystemItem(
        check.message,
        check.fix ? `fix: ${check.fix}` : '',
        failed
          ? new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'))
          : new vscode.ThemeIcon('warning', new vscode.ThemeColor('notificationsWarningIcon.foreground')),
        failed ? 'system-health-check-fail' : 'system-health-check-warn'
      );
      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown(`**${failed ? 'Failed' : 'Warning'}:** `);
      tooltip.appendText(check.message);
      if (check.fix) {
        tooltip.appendMarkdown('\n\n**Fix:** ');
        tooltip.appendText(check.fix);
        tooltip.appendMarkdown('\n\n*Click to copy the fix command.*');
        child.command = {
          command: 'amadeus-aidlc.copyFix',
          title: 'Copy Fix Command',
          arguments: [check.fix],
        };
      }
      child.tooltip = tooltip;
      children.push(child);
    }
    return updateChild ? [...children, updateChild] : children;
  }

  /** Information under Machine Health: a newer CLI exists. It never changes the health state. */
  private buildCliUpdateNote(update: { current: string; latest: string }): SystemItem {
    const item = new SystemItem(
      `aidlc CLI ${update.latest} available`,
      `installed ${update.current}`,
      new vscode.ThemeIcon('info', new vscode.ThemeColor('notificationsInfoIcon.foreground')),
      'system-health-cli-update'
    );
    item.tooltip = new vscode.MarkdownString(
      `**A newer \`aidlc\` CLI is available: \`${update.latest}\`** (installed: \`${update.current}\`).\n\nThe installed CLI still works. Update it (\`aidlc update\`) with the button on this row, then refresh the workspace from the AIDLC Framework row.`
    );
    return item;
  }

  /**
   * Render a variant display id as a human label, e.g. "AWS" or "Amadeus".
   * Shared by both the installed-CLI row and the AIDLC Framework (repo) row so
   * the two read identically.
   */
  private variantLabel(variantDisplayId: VersionInfo['variantDisplayId']): string {
    switch (variantDisplayId) {
      case 'amadeus': return 'Amadeus';
      case 'aws':
      default: return 'AWS';
    }
  }

  // Row A — Installed CLI (global aidlc binary): variant + channel + version.
  // This is MACHINE-scoped and independent of whether THIS workspace is
  // configured (the Workspace section's Setup row answers that). A globally-installed CLI
  // must show here even in an empty/unconfigured project, so this row is driven
  // purely by `versionInfo` (from UpdateChecker / on-disk install metadata),
  // never gated on `setupConfigured`.
  private buildVersionItem(): SystemItem {
    if (!this.versionInfo) {
      const item = new SystemItem(
        'Installed CLI',
        'Unknown',
        rowIcon('terminal'),
        'system-version-unknown'
      );
      item.tooltip = new vscode.MarkdownString(
        '**Installed CLI**\n\nThe globally-installed `aidlc` CLI variant, channel, and version.'
      );
      return item;
    }

    const { currentVersion, latestVersion, updateAvailable, variantDisplayId, cliAbsent } = this.versionInfo;
    const variant = this.variantLabel(this.versionInfo.variantDisplayId);

    // No CLI installed → nothing to update, no latest shown (by design).
    // Machine Health turns into "Set Up My Machine".
    if (cliAbsent) {
      const item = new SystemItem(
        'Installed CLI',
        'Not installed',
        rowIcon('terminal', 'warn'),
        'system-version-absent'
      );
      item.tooltip = new vscode.MarkdownString(
        '**No `aidlc` CLI installed.**\n\nThere is no machine-wide `aidlc` CLI, so there is nothing to update and no latest version to show.\n\n*Use Set Up My Machine below to install it.*'
      );
      return item;
    }

    const behind = this.cliBehindFramework;
    if (currentVersion && (updateAvailable || behind)) {
      const item = new SystemItem(
        'Installed CLI',
        updateAvailable ? `${variant} ${currentVersion} (${latestVersion} available)` : `${variant} ${currentVersion}`,
        behind
          ? rowIcon('terminal', 'warn')
          : rowIcon('terminal', 'info'),
        'system-update'
      );
      const lines = [`**Installed CLI: ${variant} \`${currentVersion}\`** (${variantDisplayId})`];
      if (behind) {
        lines.push('', `The workspace's AIDLC Framework (\`${behind.framework}\`) is newer than this CLI, which may not understand it.`);
      }
      if (updateAvailable) {
        lines.push('', `A newer CLI is available: \`${latestVersion}\`.`);
      }
      lines.push('', 'Update the CLI (`aidlc update`) with the button on this row, then refresh the workspace from the AIDLC Framework row.');
      item.tooltip = new vscode.MarkdownString(lines.join('\n'));
      return item;
    }

    // Could not determine the installed version — show Unknown with warning style
    if (!currentVersion) {
      const item = new SystemItem(
        'Installed CLI',
        'Version unknown',
        rowIcon('terminal', 'warn'),
        'system-version-unknown'
      );
      item.tooltip = new vscode.MarkdownString(
        `**Installed CLI version unknown.**\n\nCould not read the installed \`aidlc\` CLI version.${latestVersion !== 'unknown' ? `\n\nLatest available: \`${latestVersion}\`` : ''}`
      );
      return item;
    }

    // On latest version
    const item = new SystemItem(
      'Installed CLI',
      `${variant} ${currentVersion}`,
      rowIcon('terminal', 'ok'),
      'system-version-current'
    );
    item.tooltip = new vscode.MarkdownString(
      `**Installed CLI: ${variant} \`${currentVersion}\`**\n\nThe globally-installed \`aidlc\` CLI.${latestVersion !== 'unknown' ? ` You are on the latest version.` : ''}`
    );
    return item;
  }

  // Row B — AIDLC Framework: per-repo AIDLC framework-rules version read from
  // <engine dir>/tools/aidlc-version.ts (the AIDLC_VERSION constant). This answers a
  // different question from the installed CLI and can legitimately differ.
  private buildRepoVersionItem(): SystemItem {
    const behind = this.workspaceBehindCli;
    if (this.repoVersion && behind) {
      const item = new SystemItem(
        'AIDLC Framework',
        `${this.repoVersion} (${behind.cli} available)`,
        rowIcon('tag', 'info'),
        'system-repo-version-update'
      );
      item.tooltip = new vscode.MarkdownString(
        `**AIDLC Framework: \`${this.repoVersion}\`, update available**\n\nThe installed CLI is \`${behind.cli}\`, newer than the framework in this workspace (read from \`${this.versionFilePath()}\`).\n\nClick **Refresh AIDLC Workspace** on this row to update the workspace to the CLI's release (\`aidlc config\`). It shows what would change first, and files you edited are kept.`
      );
      return item;
    }
    if (this.repoVersion) {
      const item = new SystemItem(
        'AIDLC Framework',
        this.repoVersion,
        rowIcon('tag', 'ok'),
        'system-repo-version'
      );
      item.tooltip = new vscode.MarkdownString(
        `**AIDLC Framework: \`${this.repoVersion}\`**\n\nThe AIDLC framework version installed in this workspace (read from \`${this.versionFilePath()}\`).\n\nThis is distinct from the installed CLI in the Machine section. This row shows an update when the CLI is newer, and Machine Health warns when this framework is newer than the CLI.\n\nTo refresh this workspace against the installed CLI (\`aidlc config\`), use the button on this row.`
      );
      return item;
    }

    const item = new SystemItem(
      'AIDLC Framework',
      'Not configured',
      rowIcon('tag', 'off'),
      'system-repo-version-na'
    );
    item.tooltip = new vscode.MarkdownString(
      '**No AIDLC framework version in this workspace.**\n\nNone of `' + (this.install?.engineDir ?? '<engine dir>') + '/tools/data/aidlc-stamp.json`, `aidlc-manifest.json` or `tools/aidlc-version.ts` has a readable version. This is distinct from the installed CLI in the Machine section.\n\nRun **Set Up AIDLC Workspace** from the Setup row above to configure this workspace.'
    );
    return item;
  }
}

type RowState = 'ok' | 'warn' | 'fail' | 'info' | 'off';

const ROW_STATE_COLORS: Record<RowState, string> = {
  ok: 'testing.iconPassed',
  warn: 'notificationsWarningIcon.foreground',
  fail: 'testing.iconFailed',
  info: 'notificationsInfoIcon.foreground',
  off: 'descriptionForeground',
};

/** Each row keeps its own icon; the colour gives its status. Actions are row buttons, not icons. */
function rowIcon(id: string, state?: RowState): vscode.ThemeIcon {
  return state ? new vscode.ThemeIcon(id, new vscode.ThemeColor(ROW_STATE_COLORS[state])) : new vscode.ThemeIcon(id);
}

export class SystemItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    icon: vscode.ThemeIcon,
    contextValue: string,
    /** Child rows; a non-empty list makes the item expandable. */
    readonly children: SystemItem[] = []
  ) {
    super(
      label,
      children.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    this.description = description;
    this.iconPath = icon;
    this.contextValue = contextValue;
  }
}
