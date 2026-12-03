import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The host IDE as vscode.env reports it; each test picks one.
const host = { appName: 'Visual Studio Code', uriScheme: 'vscode' };
// Commands the AidlcCli ran through child_process.exec.
const execCalls: string[] = [];

// vscode.workspace.fs backed by the real filesystem, so every test reads an
// actual project folder laid out the way `aidlc config` writes it.
vi.mock('vscode', () => {
  const uri = (p: string) => ({ path: p, fsPath: p });
  return {
    Uri: {
      file: uri,
      joinPath: (base: { fsPath: string }, ...parts: string[]) => uri(join(base.fsPath, ...parts)),
    },
    env: {
      get appName() { return host.appName; },
      get uriScheme() { return host.uriScheme; },
    },
    workspace: {
      getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
      fs: {
        stat: async (u: { fsPath: string }) => stat(u.fsPath),
        readFile: async (u: { fsPath: string }) => readFile(u.fsPath),
      },
    },
  };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  exec: (cmd: string, _opts: unknown, cb: (e: Error | null, r: { stdout: string; stderr: string }) => void) => {
    execCalls.push(cmd);
    cb(null, { stdout: '✓ ok\n', stderr: '' });
  },
}));

import type * as vscodeTypes from 'vscode';
import {
  detectInstalledHarness,
  harnessProbeOrder,
  isAidlcInstalledInWorkspace,
  parseHarnessName,
  resolveEngineDir,
} from './harnessLayout';
import { readRepoAidlcVersion } from './repoVersionReader';
import { AidlcCli } from './aidlcCli';
import { GraphDataCollector } from './graphDataCollector';
import type { AidlcHarness } from './variants';

const HOSTS = {
  vscode: { appName: 'Visual Studio Code', uriScheme: 'vscode' },
  insiders: { appName: 'Visual Studio Code - Insiders', uriScheme: 'vscode-insiders' },
  oss: { appName: 'Code - OSS', uriScheme: 'code-oss' },
  kiro: { appName: 'Kiro', uriScheme: 'kiro' },
} as const;

// The files `aidlc config --harness <h>` (core 2.10.0) writes that Studio reads.
const LAYOUT: Record<AidlcHarness, { engine: string; skill: string }> = {
  copilot: { engine: '.aidlc', skill: '.github/skills/aidlc/SKILL.md' },
  'kiro-ide': { engine: '.kiro', skill: '.kiro/skills/aidlc/SKILL.md' },
  kiro: { engine: '.kiro', skill: '.kiro/skills/aidlc/SKILL.md' },
};

const roots: string[] = [];

function write(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
}

/** A temp project shaped like `aidlc config --harness <h>` output. */
function project(
  harnesses: AidlcHarness[],
  opts: { descriptor?: string | null; memory?: boolean } = {}
): vscodeTypes.Uri {
  const root = mkdtempSync(join(tmpdir(), 'aidlc-studio-'));
  roots.push(root);
  for (const h of harnesses) {
    const { engine, skill } = LAYOUT[h];
    write(root, skill, '# aidlc\n');
    write(root, `${engine}/tools/aidlc-version.ts`, `export const AIDLC_VERSION = "2.10.0-${h}";\n`);
    write(root, `${engine}/tools/aidlc-utility.ts`, '');
    write(root, `${engine}/tools/data/stage-graph.json`, JSON.stringify([
      { slug: `${h}-stage`, number: '1.1', name: 'Stage', phase: 'inception', lead_agent: 'a' },
    ]));
    const descriptor = opts.descriptor === undefined ? JSON.stringify({ schemaVersion: 1, name: h }) : opts.descriptor;
    if (descriptor !== null) { write(root, `${engine}/tools/data/harness.json`, descriptor); }
  }
  if (opts.memory !== false) { mkdirSync(join(root, 'aidlc', 'spaces', 'default', 'memory'), { recursive: true }); }
  return { path: root, fsPath: root } as unknown as vscodeTypes.Uri;
}

beforeEach(() => {
  Object.assign(host, HOSTS.vscode);
  execCalls.length = 0;
});

afterEach(() => {
  for (const r of roots.splice(0)) { rmSync(r, { recursive: true, force: true }); }
});

describe('harnessProbeOrder', () => {
  it('probes the host harness first and the shared .kiro layout once', () => {
    expect(harnessProbeOrder('copilot')).toEqual(['copilot', 'kiro-ide']);
    expect(harnessProbeOrder('kiro-ide')).toEqual(['kiro-ide', 'copilot']);
  });
});

describe('parseHarnessName', () => {
  it('accepts only harnesses Studio supports', () => {
    expect(parseHarnessName('copilot')).toBe('copilot');
    expect(parseHarnessName('kiro')).toBe('kiro');
    expect(parseHarnessName('opencode')).toBeNull();
    expect(parseHarnessName('constructor')).toBeNull();
    expect(parseHarnessName(undefined)).toBeNull();
  });
});

describe('detectInstalledHarness', () => {
  it.each(['copilot', 'kiro-ide', 'kiro'] as const)('detects a %s project from its harness.json', async (h) => {
    expect(await detectInstalledHarness(project([h]))).toBe(h);
  });

  it.each(Object.keys(HOSTS) as (keyof typeof HOSTS)[])('detects a copilot project in %s', async (name) => {
    Object.assign(host, HOSTS[name]);
    expect(await detectInstalledHarness(project(['copilot']))).toBe('copilot');
  });

  it('falls back to the layout when harness.json is missing or unreadable', async () => {
    expect(await detectInstalledHarness(project(['copilot'], { descriptor: null }))).toBe('copilot');
    expect(await detectInstalledHarness(project(['kiro'], { descriptor: '{not json' }))).toBe('kiro-ide');
  });

  it('ignores a harness.json naming a harness of another layout', async () => {
    const ws = project(['kiro-ide'], { descriptor: JSON.stringify({ name: 'copilot' }) });
    expect(await detectInstalledHarness(ws)).toBe('kiro-ide');
  });

  it("prefers the host IDE's harness when files of both layouts are present", async () => {
    const ws = project(['kiro', 'copilot']);
    Object.assign(host, HOSTS.insiders);
    expect(await detectInstalledHarness(ws)).toBe('copilot');
    Object.assign(host, HOSTS.kiro);
    expect(await detectInstalledHarness(ws)).toBe('kiro');
  });

  it('returns null for a project without AI-DLC', async () => {
    expect(await detectInstalledHarness(project([]))).toBeNull();
  });
});

describe('isAidlcInstalledInWorkspace', () => {
  it('is true for a copilot project, whatever the host', async () => {
    const ws = project(['copilot']);
    for (const h of Object.values(HOSTS)) {
      Object.assign(host, h);
      expect(await isAidlcInstalledInWorkspace(ws)).toBe(true);
    }
  });

  it('is false without the workspace shell memory dir', async () => {
    expect(await isAidlcInstalledInWorkspace(project(['copilot'], { memory: false }))).toBe(false);
  });

  it('is false for an empty folder', async () => {
    expect(await isAidlcInstalledInWorkspace(project([], { memory: false }))).toBe(false);
  });
});

describe('resolveEngineDir', () => {
  it("uses the installed harness's engine dir, not the host's", async () => {
    Object.assign(host, HOSTS.kiro);
    expect(await resolveEngineDir(project(['copilot']))).toBe('.aidlc');
    Object.assign(host, HOSTS.insiders);
    expect(await resolveEngineDir(project(['kiro-ide']))).toBe('.kiro');
  });

  it("falls back to the host harness's engine dir when nothing is installed", async () => {
    const ws = project([]);
    Object.assign(host, HOSTS.insiders);
    expect(await resolveEngineDir(ws)).toBe('.aidlc');
    Object.assign(host, HOSTS.kiro);
    expect(await resolveEngineDir(ws)).toBe('.kiro');
  });
});

describe('readers follow the installed harness', () => {
  it('readRepoAidlcVersion reads .aidlc/tools/aidlc-version.ts for copilot', async () => {
    expect(await readRepoAidlcVersion(project(['copilot']))).toBe('2.10.0-copilot');
  });

  it('GraphDataCollector reads the copilot stage graph', async () => {
    const graph = await new GraphDataCollector().collect(project(['copilot']));
    expect(graph?.nodes.map((n) => n.slug)).toEqual(['copilot-stage']);
  });

  it('AidlcCli doctor runs the bun tool from .aidlc/tools for copilot', async () => {
    const ws = project(['copilot']);
    const out = { appendLine: () => undefined } as unknown as vscodeTypes.OutputChannel;
    const result = await new AidlcCli(out, ws).doctor('auto');
    expect(result.passed).toBe(true);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toContain(join(ws.fsPath, '.aidlc', 'tools', 'aidlc-utility.ts'));
  });
});

// Opt-in end to end check against the real CLI: AIDLC_E2E=1 npx vitest --run
// src/services/harnessLayout.test.ts (needs `aidlc` on PATH).
describe.skipIf(process.env.AIDLC_E2E !== '1')('real `aidlc config` output', () => {
  it.each(['copilot', 'kiro-ide', 'kiro'] as const)('detects a project configured with --harness %s', async (h) => {
    const ws = project([], { memory: false });
    // Windows: `aidlc` has no .exe extension, so it only resolves through a shell.
    const run = { cwd: ws.fsPath, stdio: 'ignore' as const, shell: process.platform === 'win32' };
    execFileSync('git', ['init', '-q'], run);
    execFileSync('aidlc', ['config', '--harness', h, '--yes'], run);
    Object.assign(host, h === 'copilot' ? HOSTS.insiders : HOSTS.kiro);
    expect(await detectInstalledHarness(ws)).toBe(h);
    expect(await isAidlcInstalledInWorkspace(ws)).toBe(true);
    expect(await resolveEngineDir(ws)).toBe(LAYOUT[h].engine);
    expect(await readRepoAidlcVersion(ws)).toMatch(/^\d+\.\d+\.\d+/);
  }, 120_000);
});
