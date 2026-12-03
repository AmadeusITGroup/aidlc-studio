import { beforeEach, describe, expect, it, vi } from 'vitest';

// Workspace paths (joined with '/') that vscode.workspace.fs.stat/readFile resolve.
let files: Map<string, string>;

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { path: string }, ...parts: string[]) => {
      const p = [base.path, ...parts].join('/');
      return { path: p, fsPath: p };
    },
  },
  env: { appName: 'Visual Studio Code' },
  workspace: {
    getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
    fs: {
      stat: async (uri: { path: string }) => {
        if (files.has(uri.path)) { return { type: 1 }; }
        throw new Error(`ENOENT: ${uri.path}`);
      },
      readFile: async (uri: { path: string }) => {
        const content = files.get(uri.path);
        if (content === undefined) { throw new Error(`ENOENT: ${uri.path}`); }
        return Buffer.from(content, 'utf-8');
      },
    },
  },
}));

import {
  detectInstalledHarness,
  harnessProbeOrder,
  isAidlcInstalledInWorkspace,
  resolveEngineDir,
} from './harnessLayout';
import { readRepoAidlcVersion } from './repoVersionReader';

const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;
const COPILOT_SKILL = '/ws/.github/skills/aidlc/SKILL.md';
const KIRO_SKILL = '/ws/.kiro/skills/aidlc/SKILL.md';
const MEMORY = '/ws/aidlc/spaces/default/memory';

beforeEach(() => {
  files = new Map();
});

describe('harnessProbeOrder', () => {
  it('probes the host harness first and the shared .kiro layout once', () => {
    expect(harnessProbeOrder('copilot')).toEqual(['copilot', 'kiro-ide']);
    expect(harnessProbeOrder('kiro-ide')).toEqual(['kiro-ide', 'copilot']);
  });
});

describe('detectInstalledHarness', () => {
  it('detects a copilot install from .github/skills', async () => {
    files.set(COPILOT_SKILL, '');
    expect(await detectInstalledHarness(ws)).toBe('copilot');
    expect(await detectInstalledHarness(ws, 'kiro-ide')).toBe('copilot');
  });

  it('detects a Kiro install from .kiro/skills', async () => {
    files.set(KIRO_SKILL, '');
    expect(await detectInstalledHarness(ws, 'copilot')).toBe('kiro-ide');
  });

  it("prefers the host IDE's harness when both are installed", async () => {
    files.set(COPILOT_SKILL, '');
    files.set(KIRO_SKILL, '');
    expect(await detectInstalledHarness(ws, 'copilot')).toBe('copilot');
    expect(await detectInstalledHarness(ws, 'kiro-ide')).toBe('kiro-ide');
  });

  it('returns null when nothing is installed', async () => {
    expect(await detectInstalledHarness(ws)).toBeNull();
  });
});

describe('isAidlcInstalledInWorkspace', () => {
  it('is true for a copilot install with the workspace shell', async () => {
    files.set(COPILOT_SKILL, '');
    files.set(MEMORY, '');
    expect(await isAidlcInstalledInWorkspace(ws)).toBe(true);
  });

  it('is false without the workspace shell memory dir', async () => {
    files.set(COPILOT_SKILL, '');
    expect(await isAidlcInstalledInWorkspace(ws)).toBe(false);
  });
});

describe('resolveEngineDir', () => {
  it('uses .aidlc for a copilot install even when the host is Kiro', async () => {
    files.set(COPILOT_SKILL, '');
    expect(await resolveEngineDir(ws, 'kiro-ide')).toBe('.aidlc');
  });

  it("falls back to the host harness's engine dir when nothing is installed", async () => {
    expect(await resolveEngineDir(ws, 'copilot')).toBe('.aidlc');
    expect(await resolveEngineDir(ws, 'kiro-ide')).toBe('.kiro');
  });
});

describe('readRepoAidlcVersion (copilot layout)', () => {
  it('reads the version from .aidlc/tools/aidlc-version.ts', async () => {
    files.set(COPILOT_SKILL, '');
    files.set('/ws/.aidlc/tools/aidlc-version.ts', 'export const AIDLC_VERSION = "2.10.0";');
    expect(await readRepoAidlcVersion(ws)).toBe('2.10.0');
  });
});
