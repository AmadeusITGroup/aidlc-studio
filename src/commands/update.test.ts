import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Controllable doubles ---
const executed: string[] = []; // command ids executed via vscode.commands
const calls: string[] = []; // method calls recorded on the checker/loader stubs
let cliPresent: boolean;
let detectedVariantId: 'aws' | 'amadeus' | null;
let workspaceState: {
  configured: boolean;
  cliPresent: boolean;
  workspaceVersion: string | null;
  cliVersion: string | null;
  versionDiffers: boolean;
  refreshApplicable: boolean;
};
let cliInfo: {
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
  variantDisplayId: 'aws' | 'amadeus';
  cliAbsent?: boolean;
};
let modalChoice: string | undefined; // what showInformationMessage modal returns
let previewResult: { output: string; conflict: boolean };
const infoMessages: string[] = [];
const infoButtons: string[][] = [];
let doctorPassed: boolean;

vi.mock('vscode', () => ({
  Uri: { file: (p: string) => ({ path: p, fsPath: p }) },
  ProgressLocation: { Notification: 15 },
  workspace: {
    workspaceFolders: [{ uri: { path: '/ws', fsPath: '/ws' } }],
    getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
  },
  window: {
    showInformationMessage: async (msg: string, ...rest: unknown[]) => {
      infoMessages.push(msg);
      infoButtons.push(rest.filter((r): r is string => typeof r === 'string'));
      return modalChoice;
    },
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    withProgress: async (
      _opts: unknown,
      task: (p: { report: () => void }) => Promise<unknown>
    ) => task({ report: () => undefined }),
  },
  env: { openExternal: async () => true },
  commands: {
    executeCommand: (id: string) => { executed.push(id); },
  },
}));

vi.mock('../services/cliPresence', () => ({
  detectCliPresence: async () => ({
    present: cliPresent,
    variantId: detectedVariantId,
    version: null,
    source: cliPresent ? 'binary' : 'absent',
  }),
}));

vi.mock('../services/aidlcCli', () => ({
  AidlcCli: class {
    async doctor() {
      return { passed: doctorPassed, checks: [], failures: doctorPassed ? [] : ['x'], warnings: [] };
    }
  },
}));

// Keep the real RepoAccessError / getVariant.
vi.mock('../services/variants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/variants')>();
  return actual;
});

import { UpdateCommand } from './update';
import type { UpdateChecker } from '../services/updateChecker';
import type { RuleLoader } from '../services/ruleLoader';

function makeChannel() {
  return {
    appendLine: () => undefined,
    show: () => undefined,
  } as unknown as import('vscode').OutputChannel;
}

function makeChecker() {
  return {
    get variant() { return { id: 'aws', doctorMode: 'native' }; },
    async checkCliUpdate() { return cliInfo; },
    async checkWorkspaceState() { return workspaceState; },
    async updateCliBinary() { calls.push('updateCliBinary'); return true; },
  } as unknown as UpdateChecker;
}

function makeLoader() {
  return {
    setVariant() { calls.push('setVariant'); },
    async previewWorkspaceUpdate() { calls.push('previewWorkspaceUpdate'); return previewResult; },
    async applyWorkspaceUpdate() { calls.push('applyWorkspaceUpdate'); },
    async fixHookShellPath() { calls.push('fixHookShellPath'); return false; },
  } as unknown as RuleLoader;
}

beforeEach(() => {
  executed.length = 0;
  calls.length = 0;
  cliPresent = true;
  detectedVariantId = 'aws';
  doctorPassed = true;
  modalChoice = undefined;
  previewResult = { output: 'would update 3 files', conflict: false };
  infoMessages.length = 0;
  infoButtons.length = 0;
  workspaceState = {
    configured: true,
    cliPresent: true,
    workspaceVersion: '2.10.0',
    cliVersion: '2.10.0',
    versionDiffers: false,
    refreshApplicable: true,
  };
  cliInfo = {
    currentVersion: '2.9.0',
    latestVersion: '2.9.1',
    updateAvailable: true,
    variantDisplayId: 'aws',
  };
});

afterEach(() => vi.clearAllMocks());

describe('UpdateCommand — split operations', () => {
  it('updateCli runs ONLY the CLI binary upgrade (no aidlc config) and offers Refresh Workspace', async () => {
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateCli();
    expect(calls).toContain('updateCliBinary');
    expect(calls).not.toContain('applyWorkspaceUpdate');
    expect(infoButtons[0]).toEqual(['Refresh Workspace']);
  });

  it('updateWorkspace skips the apply modal when dry-run reports no changes', async () => {
    previewResult = { output: '   ', conflict: false };
    modalChoice = 'Apply';
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateWorkspace();
    expect(calls).toContain('previewWorkspaceUpdate');
    expect(calls).not.toContain('applyWorkspaceUpdate');
    expect(infoMessages).toContain('Workspace is already up to date.');
  });

  it('updateWorkspace runs `aidlc config --dry-run`, asks, THEN applies (no CLI upgrade)', async () => {
    modalChoice = 'Apply';
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateWorkspace();
    expect(calls).toContain('previewWorkspaceUpdate');
    expect(calls).toContain('applyWorkspaceUpdate');
    expect(calls.indexOf('previewWorkspaceUpdate')).toBeLessThan(calls.indexOf('applyWorkspaceUpdate'));
    expect(calls).toContain('fixHookShellPath');
    expect(calls).not.toContain('updateCliBinary');
  });

  it('updateWorkspace applies NOTHING when the user declines the modal', async () => {
    modalChoice = undefined; // cancelled
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateWorkspace();
    expect(calls).toContain('previewWorkspaceUpdate');
    expect(calls).not.toContain('applyWorkspaceUpdate');
  });

  it('updateWorkspace refuses when no CLI is present', async () => {
    workspaceState = { ...workspaceState, cliPresent: false, refreshApplicable: false };
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateWorkspace();
    expect(calls).not.toContain('applyWorkspaceUpdate');
  });

  it('updateWorkspace refuses when the workspace is not configured', async () => {
    workspaceState = { ...workspaceState, configured: false, refreshApplicable: false };
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateWorkspace();
    expect(calls).not.toContain('applyWorkspaceUpdate');
  });

  it('updateRules runs CLI FIRST, THEN the workspace refresh (enforced order)', async () => {
    modalChoice = 'Apply';
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.updateRules();
    const cliIdx = calls.indexOf('updateCliBinary');
    const wsIdx = calls.indexOf('applyWorkspaceUpdate');
    expect(cliIdx).toBeGreaterThanOrEqual(0);
    expect(wsIdx).toBeGreaterThanOrEqual(0);
    expect(cliIdx).toBeLessThan(wsIdx); // CLI before workspace
  });

  it('checkForUpdates with cliAbsent does not attempt an upgrade', async () => {
    cliInfo = { ...cliInfo, cliAbsent: true, updateAvailable: false, currentVersion: null, latestVersion: 'unknown' };
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.checkForUpdates();
    expect(calls).not.toContain('updateCliBinary');
  });

  it('checkForUpdates offers the CLI upgrade and runs updateCli when accepted', async () => {
    modalChoice = 'Update CLI Now';
    const cmd = new UpdateCommand(makeChecker(), makeChannel(), makeLoader());
    await cmd.checkForUpdates();
    expect(calls).toContain('updateCliBinary');
  });
});
