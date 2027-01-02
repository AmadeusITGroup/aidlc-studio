import { beforeEach, describe, expect, it, vi } from 'vitest';

const contexts = vi.hoisted(() => new Map<string, unknown>());
const repo = vi.hoisted(() => ({ version: null as string | null }));

vi.mock('vscode', () => {
  class TreeItem {
    description?: string;
    iconPath?: unknown;
    contextValue?: string;
    tooltip?: unknown;
    command?: { command: string };
    id?: string;
    constructor(public label: string, public collapsibleState: number) {}
  }
  class MarkdownString {
    constructor(public value = '') {}
    appendMarkdown(v: string) { this.value += v; return this; }
    appendText(v: string) { this.value += v; return this; }
  }
  return {
    TreeItem,
    MarkdownString,
    ThemeIcon: class { constructor(public id: string, public color?: unknown) {} },
    ThemeColor: class { constructor(public id: string) {} },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    EventEmitter: class { event = () => undefined; fire() { /* no-op */ } },
    commands: {
      executeCommand: async (id: string, key?: string, value?: unknown) => {
        if (id === 'setContext' && key) { contexts.set(key, value); }
      },
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: '/ws' } }] },
  };
});

vi.mock('../services/repoVersionReader', () => ({
  REPO_VERSION_FILE_RELPATH: 'tools/aidlc-version.ts',
  readRepoAidlcVersion: async () => repo.version,
  readRepoFrameworkVersion: async () => (repo.version ? { version: repo.version, source: 'tools/data/aidlc-stamp.json' } : null),
}));

import { SystemItem, SystemProvider } from './systemProvider';
import { parseDoctorOutput } from '../services/doctorParser';
import { readFileSync } from 'fs';
import { join } from 'path';

const iconColor = (item: SystemItem) => (item.iconPath as { color?: { id: string } }).color?.id;

const systemInlineMenus = (
  JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).contributes.menus['view/item/context'] as
    { command: string; when: string; group?: string }[]
).filter((m) => m.group === 'inline' && m.when.includes('view == amadeus-aidlc.system'));

/** Commands of the row buttons VS Code shows for a System row with this contextValue. */
function inlineCommands(contextValue: string | undefined): string[] {
  return systemInlineMenus
    .filter((m) => {
      const eq = m.when.match(/viewItem == ([\w-]+)/);
      const re = m.when.match(/viewItem =~ \/(.+)\/$/);
      return eq ? eq[1] === contextValue : re ? new RegExp(re[1]).test(contextValue ?? '') : false;
    })
    .map((m) => m.command);
}
import { publishDoctorResult } from '../services/doctorStatus';

let configured: boolean;
let bun: boolean;
let git: boolean;
let cliAbsent: boolean;
let cliVersion: string;
let cliLatest: string;

let installMethod: string;
function makeProvider(): SystemProvider {
  const ruleLoader = {
    workspaceInstall: async () => ({ configured, install: null, installs: [] }),
    get variant() { return { installMethod }; },
  };
  const versionInfo = () => (cliAbsent
    ? { currentVersion: null, latestVersion: 'unknown', updateAvailable: false, variantDisplayId: 'aws', cliAbsent: true }
    : { currentVersion: cliVersion, latestVersion: cliLatest, updateAvailable: cliLatest !== cliVersion, variantDisplayId: 'aws' });
  const updateChecker = { getVersionInfo: async () => versionInfo(), checkForUpdates: async () => versionInfo() };
  const bunInstaller = { check: async () => ({ installed: bun, version: bun ? '1.1.0' : undefined }) };
  const gitInstaller = { check: async () => ({ installed: git, version: git ? '2.40.0' : undefined }) };
  return new SystemProvider(
    ruleLoader as never,
    updateChecker as never,
    bunInstaller as never,
    gitInstaller as never
  );
}

async function loaded(): Promise<SystemProvider> {
  const provider = makeProvider();
  await provider.loadStatus();
  await new Promise((r) => setTimeout(r, 0)); // background version check
  return provider;
}

async function child(provider: SystemProvider, parent: SystemItem | undefined, label: string): Promise<SystemItem> {
  const found = (await provider.getChildren(parent)).find((i) => i.label === label);
  if (!found) { throw new Error(`no ${label}`); }
  return found;
}

const labels = async (provider: SystemProvider, parent?: SystemItem) =>
  (await provider.getChildren(parent)).map((i) => i.label);

function doctor(checks: unknown[], exitCode: number) {
  publishDoctorResult(parseDoctorOutput(
    JSON.stringify({ schemaVersion: 1, ok: exitCode === 0, message: 'm', data: { checks } }),
    '',
    exitCode
  ));
}

beforeEach(() => {
  configured = true;
  bun = true;
  git = true;
  cliAbsent = false;
  installMethod = 'amadeus-cli'; // a variant that runs on bun
  cliVersion = '1.2.3';
  cliLatest = '1.2.3';
  repo.version = null;
  contexts.clear();
});

describe('SystemProvider sections', () => {
  it('shows a Machine and a Workspace section, both expanded, then Analytics and Documentation', async () => {
    const provider = await loaded();
    expect(await labels(provider)).toEqual(['Machine', 'Workspace', 'Analytics', 'Documentation']);
    const machine = await child(provider, undefined, 'Machine');
    const workspace = await child(provider, undefined, 'Workspace');
    expect(machine.collapsibleState).toBe(2);
    expect(workspace.collapsibleState).toBe(2);
    expect(await labels(provider, machine)).toEqual(['Git', 'bun', 'Installed CLI', 'Machine Health']);
    expect(await labels(provider, workspace)).toEqual(['Setup', 'AIDLC Framework', 'Plugins', 'Workspace Health']);
  });

  it('a missing CLI: the Machine section lists it and Machine Health becomes Set Up My Machine', async () => {
    cliAbsent = true;
    configured = false;
    bun = false;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Missing: bun, aidlc CLI');
    expect(machine.contextValue).toBe('system-section-machine');
    expect(await labels(provider, machine)).toEqual(['Git', 'bun', 'Installed CLI', 'Set Up My Machine']);
    for (const status of ['Git', 'bun', 'Installed CLI']) {
      expect((await child(provider, machine, status)).command).toBeUndefined();
    }
    for (const missing of ['bun', 'Installed CLI']) {
      expect(iconColor(await child(provider, machine, missing))).toBe('notificationsWarningIcon.foreground');
    }
    const setUp = await child(provider, machine, 'Set Up My Machine');
    expect(setUp.command?.command).toBe('amadeus-aidlc.installCli');
    expect(setUp.collapsibleState).toBe(0);
    const workspace = await child(provider, undefined, 'Workspace');
    expect(workspace.description).toBe('Not set up');
    const workspaceHealth = await child(provider, workspace, 'Workspace Health');
    expect(await labels(provider, workspaceHealth)).toEqual(['AIDLC not set up in this workspace']);
  });

  it('a set-up workspace on a machine without the CLI: Machine Health fails and setup is not done', async () => {
    cliAbsent = true;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Missing: aidlc CLI');
    expect((await child(provider, machine, 'Set Up My Machine')).command?.command).toBe('amadeus-aidlc.installCli');
    expect(contexts.get('amadeus-aidlc.setupDone')).toBe(false);
    expect(contexts.get('amadeus-aidlc.workspaceConfigured')).toBe(true);
  });

  it('only bun missing: Machine header gets the setup button and Set Up My Machine uses installCli', async () => {
    bun = false;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.contextValue).toBe('system-section-machine');
    for (const status of ['Git', 'bun', 'Installed CLI']) {
      expect((await child(provider, machine, status)).command).toBeUndefined();
    }
    expect((await child(provider, machine, 'Set Up My Machine')).command?.command).toBe('amadeus-aidlc.installCli');
  });

  it('everything present: setup is done', async () => {
    await loaded();
    expect(contexts.get('amadeus-aidlc.setupDone')).toBe(true);
  });

  it('a native install (AWS) without bun: no bun row, nothing is missing', async () => {
    installMethod = 'native-installer';
    bun = false;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Git, aidlc CLI');
    expect(await labels(provider, machine)).toEqual(['Git', 'Installed CLI', 'Machine Health']);
    expect((await child(provider, machine, 'Machine Health')).description).toBe('Prerequisites met');
    expect(contexts.get('amadeus-aidlc.setupDone')).toBe(true);
  });

  it('a 2.11.4 CLI install without bun: bun is still needed while the bun-free release is on hold', async () => {
    cliVersion = '2.11.4-1a.1.1.0';
    cliLatest = cliVersion;
    repo.version = '2.11.4';
    bun = false;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Missing: bun');
    expect(await labels(provider, machine)).toEqual(['Git', 'bun', 'Installed CLI', 'Set Up My Machine']);
  });

  it('a 2.11.4 CLI on a workspace framework older than 2.11.4: bun is needed', async () => {
    cliVersion = '2.11.4-1a.1.1.0';
    cliLatest = cliVersion;
    repo.version = '2.10.0';
    bun = false;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Missing: bun');
    expect(await labels(provider, machine)).toEqual(['Git', 'bun', 'Installed CLI', 'Set Up My Machine']);
    expect(machine.contextValue).toBe('system-section-machine');
    expect((await child(provider, machine, 'Set Up My Machine')).command?.command).toBe('amadeus-aidlc.installCli');
  });

  it('a native install (AWS) without bun or the CLI: Set Up My Machine installs the CLI only', async () => {
    installMethod = 'native-installer';
    bun = false;
    cliAbsent = true;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(machine.description).toBe('Missing: aidlc CLI');
    const setUp = await child(provider, machine, 'Set Up My Machine');
    expect(setUp.description).toBe('Install the aidlc CLI');
    expect(setUp.command?.command).toBe('amadeus-aidlc.installCli');
  });

  it('a newer CLI release is information: Installed CLI and Machine Health stay non-warning', async () => {
    cliLatest = '1.3.0';
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    const cli = await child(provider, machine, 'Installed CLI');
    expect(cli.description).toBe('AWS 1.2.3 (1.3.0 available)');
    expect((cli.iconPath as { id: string }).id).toBe('terminal');
    expect(iconColor(cli)).toBe('notificationsInfoIcon.foreground');
    expect(cli.contextValue).toBe('system-update');
    const health = await child(provider, machine, 'Machine Health');
    expect(health.contextValue).toBe('system-health-machine-ok');
    expect(health.description).toBe('Prerequisites met');
    const notes = await provider.getChildren(health);
    expect(notes.map((n) => n.label)).toEqual(['aidlc CLI 1.3.0 available']);
    expect(notes[0].contextValue).toBe('system-health-cli-update');
  });

  it('a workspace framework newer than the CLI is a Machine Health warning', async () => {
    repo.version = '1.4.0';
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect(iconColor(await child(provider, machine, 'Installed CLI'))).toBe('notificationsWarningIcon.foreground');
    const health = await child(provider, machine, 'Machine Health');
    expect(health.contextValue).toBe('system-health-machine-warn');
    expect(health.description).toBe('CLI older than the workspace framework');
    expect((await provider.getChildren(health)).map((n) => n.contextValue)).toEqual(['system-health-cli-behind']);
  });

  it('a CLI newer than the workspace framework shows an update on the AIDLC Framework row', async () => {
    cliVersion = '2.11.4-1a.1.1.0';
    cliLatest = cliVersion;
    repo.version = '2.10.0';
    const provider = await loaded();
    const workspace = await child(provider, undefined, 'Workspace');
    const framework = await child(provider, workspace, 'AIDLC Framework');
    expect(framework.description).toBe('2.10.0 (2.11.4 available)');
    expect(framework.contextValue).toBe('system-repo-version-update');
    expect(iconColor(framework)).toBe('notificationsInfoIcon.foreground');
    expect(inlineCommands(framework.contextValue)).toEqual(['amadeus-aidlc.updateWorkspace']);
    expect((framework.tooltip as { value: string }).value).toContain('tools/data/aidlc-stamp.json');
    // The CLI is not older than the framework, so Machine Health stays green.
    const machine = await child(provider, undefined, 'Machine');
    expect((await child(provider, machine, 'Machine Health')).contextValue).toBe('system-health-machine-ok');
  });

  it('a workspace framework at the CLI release shows no update, whatever the build suffix', async () => {
    cliVersion = '2.10.0-1a.1.10.0';
    cliLatest = cliVersion;
    repo.version = '2.10.0';
    const provider = await loaded();
    const framework = await child(provider, await child(provider, undefined, 'Workspace'), 'AIDLC Framework');
    expect(framework.description).toBe('2.10.0');
    expect(framework.contextValue).toBe('system-repo-version');
    expect(inlineCommands(framework.contextValue)).toEqual(['amadeus-aidlc.updateWorkspace']);
  });

  it('no update on the AIDLC Framework row when the workspace is not set up or the CLI is missing', async () => {
    repo.version = '1.0.0';
    cliAbsent = true;
    let provider = await loaded();
    const framework = await child(provider, await child(provider, undefined, 'Workspace'), 'AIDLC Framework');
    expect(framework.contextValue).toBe('system-repo-version');
    cliAbsent = false;
    configured = false;
    provider = await loaded();
    const workspace = await child(provider, undefined, 'Workspace');
    const rows = await provider.getChildren(workspace);
    expect(rows.map((r) => r.contextValue)).not.toContain('system-repo-version-update');
  });

  it('a variant build suffix alone does not make the CLI older than the framework', async () => {
    cliVersion = '2.10.0-1a.1.10.0';
    cliLatest = cliVersion;
    repo.version = '2.10.0';
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    expect((await child(provider, machine, 'Machine Health')).contextValue).toBe('system-health-machine-ok');
  });

  it('doctor checks without a section all show under Workspace Health', async () => {
    doctor([{ pass: false, label: 'Runtime hook PATH' }, { pass: true, label: 'Hooks enabled' }], 1);
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    const workspace = await child(provider, undefined, 'Workspace');
    const machineHealth = await child(provider, machine, 'Machine Health');
    expect(machineHealth.description).toBe('Prerequisites met');
    expect(machineHealth.command).toBeUndefined();
    const health = await child(provider, workspace, 'Workspace Health');
    expect(health.contextValue).toBe('system-health-workspace-fail');
    expect(health.command).toBeUndefined();
    expect(await labels(provider, health)).toEqual(['Runtime hook PATH']);
  });

  it('each row has its own icon; only actionable rows have a row button', async () => {
    configured = false;
    bun = false;
    cliAbsent = true;
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    const workspace = await child(provider, undefined, 'Workspace');
    const rows = [
      ...(await provider.getChildren(machine)),
      ...(await provider.getChildren(workspace)),
      ...(await provider.getChildren()).filter((r) => r.collapsibleState === 0),
    ];
    const ids = rows.map((r) => (r.iconPath as { id: string }).id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of rows.filter((r) => r.command)) {
      expect(inlineCommands(row.contextValue), String(row.label)).toContain(row.command?.command);
    }
    for (const status of ['Git', 'Installed CLI']) {
      expect(inlineCommands((await child(provider, machine, status)).contextValue), status).toEqual([]);
    }
  });

  it('health rows have a different icon per section', async () => {
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    const workspace = await child(provider, undefined, 'Workspace');
    const machineIcon = ((await child(provider, machine, 'Machine Health')).iconPath as { id: string }).id;
    const workspaceIcon = ((await child(provider, workspace, 'Workspace Health')).iconPath as { id: string }).id;
    expect(machineIcon).not.toBe(workspaceIcon);
  });

  it('a set-up workspace: Setup, AIDLC Framework, Plugins (none), and Workspace Health have no click command', async () => {
    const provider = await loaded();
    const workspace = await child(provider, undefined, 'Workspace');
    for (const status of ['Setup', 'AIDLC Framework', 'Plugins', 'Workspace Health']) {
      expect((await child(provider, workspace, status)).command).toBeUndefined();
    }
  });

  it('doctor machine checks show under Machine Health and wire click-to-copy when a fix is present', async () => {
    doctor([
      { pass: false, label: 'Runtime hook PATH', fix: 'aidlc config runtime', section: 'machine' },
      { pass: false, severity: 'warn', label: 'Stage graph', section: 'framework' },
    ], 1);
    const provider = await loaded();
    const machine = await child(provider, undefined, 'Machine');
    const workspace = await child(provider, undefined, 'Workspace');
    const machineHealth = await child(provider, machine, 'Machine Health');
    expect(machineHealth.contextValue).toBe('system-health-machine-fail');
    expect(await labels(provider, machineHealth)).toEqual(['Runtime hook PATH']);
    const fixRow = await child(provider, machineHealth, 'Runtime hook PATH');
    expect(fixRow.command).toEqual({
      command: 'amadeus-aidlc.copyFix',
      title: 'Copy Fix Command',
      arguments: ['aidlc config runtime'],
    });
    const workspaceHealth = await child(provider, workspace, 'Workspace Health');
    expect(workspaceHealth.contextValue).toBe('system-health-workspace-warn');
    expect(await labels(provider, workspaceHealth)).toEqual(['Stage graph']);
    expect((await child(provider, workspaceHealth, 'Stage graph')).command).toBeUndefined();
  });
});
