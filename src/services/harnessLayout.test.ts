import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  detectInstall,
  detectInstalledHarness,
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
const LAYOUT: Record<AidlcHarness, { engine: string; skill: string; product: string }> = {
  copilot: { engine: '.aidlc', skill: '.github/skills/aidlc/SKILL.md', product: 'GitHub Copilot' },
  'kiro-ide': { engine: '.kiro', skill: '.kiro/skills/aidlc/SKILL.md', product: 'Kiro IDE' },
  kiro: { engine: '.kiro', skill: '.kiro/skills/aidlc/SKILL.md', product: 'Kiro CLI' },
};

const roots: string[] = [];

function write(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
}

/** Real shapes: aidlc-stamp.json and harness.json as core 2.10.0 writes them. */
const realStamp = (h: AidlcHarness) =>
  JSON.stringify({ schemaVersion: 1, distribution: h, harnessDir: LAYOUT[h].engine, frameworkVersion: '2.10.0' });
const realDescriptor = (h: AidlcHarness) =>
  JSON.stringify({ schemaVersion: 1, distribution: h, name: h, productName: LAYOUT[h].product, harnessDir: LAYOUT[h].engine, rulesSubdir: 'rules' });

/**
 * A temp project shaped like `aidlc config --harness <h>` output. `stamp` /
 * `descriptor` override the metadata files (null = omit).
 */
function project(
  harnesses: AidlcHarness[],
  opts: { stamp?: string | null; descriptor?: string | null; memory?: boolean; skill?: boolean } = {}
): vscodeTypes.Uri {
  const root = mkdtempSync(join(tmpdir(), 'aidlc-studio-'));
  roots.push(root);
  for (const h of harnesses) {
    const { engine, skill } = LAYOUT[h];
    if (opts.skill !== false) { write(root, skill, '# aidlc\n'); }
    write(root, `${engine}/tools/aidlc-version.ts`, `export const AIDLC_VERSION = "2.10.0-${h}";\n`);
    write(root, `${engine}/tools/aidlc-utility.ts`, '');
    write(root, `${engine}/tools/data/stage-graph.json`, JSON.stringify([
      { slug: `${h}-stage`, number: '1.1', name: 'Stage', phase: 'inception', lead_agent: 'a' },
    ]));
    const stamp = opts.stamp === undefined ? realStamp(h) : opts.stamp;
    if (stamp !== null) { write(root, `${engine}/tools/data/aidlc-stamp.json`, stamp); }
    const descriptor = opts.descriptor === undefined ? realDescriptor(h) : opts.descriptor;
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
  it.each(['copilot', 'kiro-ide', 'kiro'] as const)('detects a %s project from its metadata', async (h) => {
    expect(await detectInstalledHarness(project([h]))).toBe(h);
  });

  it.each(Object.keys(HOSTS) as (keyof typeof HOSTS)[])('detects a copilot project in %s', async (name) => {
    Object.assign(host, HOSTS[name]);
    expect(await detectInstalledHarness(project(['copilot']))).toBe('copilot');
  });

  it('the stamp wins over harness.json, as in core', async () => {
    // Stamp says kiro, harness.json says kiro-ide: core trusts the stamp.
    const ws = project(['kiro'], { descriptor: realDescriptor('kiro-ide') });
    expect(await detectInstalledHarness(ws)).toBe('kiro');
  });

  it('reads harness.json `distribution` when there is no stamp', async () => {
    const ws = project(['kiro'], { stamp: null, descriptor: JSON.stringify({ schemaVersion: 1, distribution: 'kiro', harnessDir: '.kiro' }) });
    expect(await detectInstalledHarness(ws)).toBe('kiro');
  });

  it('a broken stamp does not fall back to harness.json (core rule); the skill layout decides', async () => {
    Object.assign(host, HOSTS.kiro);
    expect(await detectInstalledHarness(project(['kiro'], { stamp: '{not json' }))).toBe('kiro-ide');
    expect(await detectInstalledHarness(project(['kiro'], { stamp: '{not json', skill: false }))).toBeNull();
  });

  it('rejects metadata whose harnessDir is not its folder', async () => {
    const bad = JSON.stringify({ schemaVersion: 1, distribution: 'copilot', harnessDir: '.kiro', frameworkVersion: '2.10.0' });
    expect(await detectInstalledHarness(project(['copilot'], { stamp: bad, skill: false }))).toBeNull();
  });

  it('rejects a stamp without a release frameworkVersion', async () => {
    const bad = JSON.stringify({ schemaVersion: 1, distribution: 'copilot', harnessDir: '.aidlc', frameworkVersion: 'latest' });
    expect(await detectInstalledHarness(project(['copilot'], { stamp: bad, skill: false }))).toBeNull();
  });

  it('ignores an opencode install, which shares .aidlc with copilot', async () => {
    const opencode = JSON.stringify({ schemaVersion: 1, distribution: 'opencode', harnessDir: '.aidlc', frameworkVersion: '2.10.0' });
    expect(await detectInstalledHarness(project(['copilot'], { stamp: opencode, descriptor: null, skill: false }))).toBeNull();
  });

  it('a legacy harness.json (no schemaVersion) proves the layout; the host picks within it', async () => {
    const legacy = JSON.stringify({ harnessDir: '.kiro', rulesSubdir: 'rules' });
    const ws = project(['kiro-ide'], { stamp: null, descriptor: legacy });
    Object.assign(host, HOSTS.kiro);
    expect(await detectInstalledHarness(ws)).toBe('kiro-ide');
  });

  it('falls back to the skill layout for a project without metadata', async () => {
    expect(await detectInstalledHarness(project(['copilot'], { stamp: null, descriptor: null }))).toBe('copilot');
  });

  it('reports the engine dir, product name and framework version', async () => {
    expect(await detectInstall(project(['copilot']))).toEqual({
      harness: 'copilot', engineDir: '.aidlc', productName: 'GitHub Copilot', frameworkVersion: '2.10.0',
    });
  });

  it("prefers the host IDE's harness when both engine dirs carry metadata", async () => {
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

describe('no hardcoded .kiro paths outside harnessLayout.ts', () => {
  // Every engine-dir path must come from harnessLayout (detectInstall /
  // resolveEngineDir). Remaining literals are Kiro-only on purpose.
  const ALLOWED: Record<string, number> = {
    'services/harnessLayout.ts': 5, // the layout table and core's engine-dir precedence
    'services/ruleLoader.ts': 3, // legacy aidlc-utility.ts heuristic + legacy dist/.kiro copy (Kiro-only)
    'commands/openReference.ts': 1, // Kiro steering file (no copilot equivalent)
    'views/systemProvider.ts': 1, // setup tooltip text naming both layouts
  };

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? sources(join(dir, e.name))
        : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(dir, e.name)] : []
    );
  }

  it("only the allowed files use a '.kiro' path literal", () => {
    const srcDir = join(__dirname, '..');
    const found: Record<string, number> = {};
    for (const file of sources(srcDir)) {
      const code = readFileSync(file, 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const n = (code.match(/['"`]\.kiro(?:\/[^'"`]*)?['"`]/g) ?? []).length;
      if (n > 0) { found[file.slice(srcDir.length + 1).split('\\').join('/')] = n; }
    }
    expect(found).toEqual(ALLOWED);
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
