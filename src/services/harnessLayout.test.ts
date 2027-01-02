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
  detectInstalls,
  detectWorkspaceInstall,
  engineDirIsFree,
  harnessesForFreeEngineDirs,
  installMatchesHost,
  resolveEngineDir,
} from './harnessLayout';
import { harnessAdditionVerdict } from './installCommands';
import { readRepoAidlcVersion } from './repoVersionReader';
import { AidlcCli } from './aidlcCli';
import { GraphDataCollector } from './graphDataCollector';
import type { AidlcHarness } from './variants';

/** True when AI-DLC is installed and the workspace shell is present. */
const configuredIn = async (ws: vscodeTypes.Uri) => (await detectWorkspaceInstall(ws)).configured;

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
  opts: { stamp?: string | null; descriptor?: string | null; memory?: boolean } = {}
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

describe('detectInstall', () => {
  it.each(['copilot', 'kiro-ide', 'kiro'] as const)('finds a %s project: engine dir, harness id, product name', async (h) => {
    expect(await detectInstall(project([h])))
      .toEqual({ engineDir: LAYOUT[h].engine, harness: h, productName: LAYOUT[h].product });
  });

  it("reads the harness id from the stamp first (written at install), then harness.json", async () => {
    const descriptorSays = (h: AidlcHarness) => JSON.stringify({ schemaVersion: 1, distribution: h, harnessDir: '.kiro' });
    expect((await detectInstall(project(['kiro'], { descriptor: descriptorSays('kiro-ide') })))?.harness).toBe('kiro');
    expect((await detectInstall(project(['kiro'], { stamp: null, descriptor: descriptorSays('kiro') })))?.harness).toBe('kiro');
  });

  it.each(Object.keys(HOSTS) as (keyof typeof HOSTS)[])('finds a copilot project in %s', async (name) => {
    Object.assign(host, HOSTS[name]);
    expect((await detectInstall(project(['copilot'])))?.engineDir).toBe('.aidlc');
  });

  it('an aidlc-stamp.json alone marks the install (no product name)', async () => {
    expect(await detectInstall(project(['kiro'], { descriptor: null })))
      .toEqual({ engineDir: '.kiro', harness: 'kiro', productName: null });
  });

  it('a harness.json alone marks the install, legacy (pre-2.8) shape included', async () => {
    const legacy = JSON.stringify({ harnessDir: '.kiro', rulesSubdir: 'rules' });
    expect(await detectInstall(project(['kiro-ide'], { stamp: null, descriptor: legacy })))
      .toEqual({ engineDir: '.kiro', harness: null, productName: null });
  });

  it('finds nothing without metadata, even with the /aidlc skill present', async () => {
    expect(await detectInstall(project(['copilot'], { stamp: null, descriptor: null }))).toBeNull();
  });

  it("prefers the host IDE's engine dir when both carry metadata", async () => {
    const ws = project(['kiro', 'copilot']);
    Object.assign(host, HOSTS.insiders);
    expect((await detectInstall(ws))?.engineDir).toBe('.aidlc');
    Object.assign(host, HOSTS.kiro);
    expect((await detectInstall(ws))?.engineDir).toBe('.kiro');
  });

  it("detectInstalls lists every harness of the project, the host IDE's first", async () => {
    const ws = project(['kiro-ide', 'copilot']);
    Object.assign(host, HOSTS.vscode);
    expect((await detectInstalls(ws)).map((i) => i.harness)).toEqual(['copilot', 'kiro-ide']);
    Object.assign(host, HOSTS.kiro);
    expect((await detectInstalls(ws)).map((i) => i.harness)).toEqual(['kiro-ide', 'copilot']);
    expect((await detectWorkspaceInstall(ws)).installs).toHaveLength(2);
    expect(await detectInstalls(project([]))).toEqual([]);
  });

  it('returns null for a project without AI-DLC', async () => {
    expect(await detectInstall(project([]))).toBeNull();
  });
});

describe('installMatchesHost', () => {
  const install = (engineDir: string, harness: string | null) => ({ engineDir, harness, productName: null });

  it("matches the host IDE's harness by the recorded id", () => {
    expect(installMatchesHost(install('.aidlc', 'copilot'), 'copilot')).toBe(true);
    expect(installMatchesHost(install('.kiro', 'kiro-ide'), 'kiro-ide')).toBe(true);
    expect(installMatchesHost(install('.aidlc', 'copilot'), 'kiro-ide')).toBe(false);
    expect(installMatchesHost(install('.kiro', 'kiro-ide'), 'copilot')).toBe(false);
    // Kiro CLI V2 shares .kiro with Kiro IDE but is another harness.
    expect(installMatchesHost(install('.kiro', 'kiro'), 'kiro-ide')).toBe(false);
    expect(installMatchesHost(install('.aidlc', 'opencode'), 'copilot')).toBe(false);
  });

  it('matches by engine dir when no id is recorded', () => {
    expect(installMatchesHost(install('.kiro', null), 'kiro-ide')).toBe(true);
    expect(installMatchesHost(install('.kiro', null), 'copilot')).toBe(false);
  });
});

describe('harnessesForFreeEngineDirs', () => {
  const all: AidlcHarness[] = ['kiro-ide', 'kiro', 'copilot'];

  it('offers one harness per engine dir, the first supported one using it', () => {
    expect(harnessesForFreeEngineDirs(all, [])).toEqual(['kiro-ide', 'copilot']);
  });

  it('prefers the given harness for its own dir', () => {
    expect(harnessesForFreeEngineDirs(all, [], 'kiro')).toEqual(['kiro', 'copilot']);
  });

  it('never offers a harness for a taken dir (config would switch that install in place)', () => {
    expect(harnessesForFreeEngineDirs(all, [{ engineDir: '.kiro' }])).toEqual(['copilot']);
    expect(harnessesForFreeEngineDirs(all, [{ engineDir: '.kiro' }, { engineDir: '.aidlc' }])).toEqual([]);
  });

  it('offers only harnesses the variant supports', () => {
    expect(harnessesForFreeEngineDirs(['kiro-ide', 'kiro'], [{ engineDir: '.kiro' }])).toEqual([]);
  });

  it('engineDirIsFree tells whether a harness has its dir to itself', () => {
    expect(engineDirIsFree('kiro-ide', [{ engineDir: '.kiro' }])).toBe(false);
    expect(engineDirIsFree('copilot', [{ engineDir: '.kiro' }])).toBe(true);
  });
});

describe('detectWorkspaceInstall', () => {
  it('is true for a copilot project, whatever the host', async () => {
    const ws = project(['copilot']);
    for (const h of Object.values(HOSTS)) {
      Object.assign(host, h);
      expect(await configuredIn(ws)).toBe(true);
    }
  });

  it('is false without the workspace shell memory dir', async () => {
    expect(await configuredIn(project(['copilot'], { memory: false }))).toBe(false);
  });

  it('is false for an empty folder', async () => {
    expect(await configuredIn(project([], { memory: false }))).toBe(false);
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
  it('readRepoAidlcVersion reads the install stamp under .aidlc/ for copilot', async () => {
    // A copilot-only project has no .kiro/, so a version means .aidlc/ was read. The stamp
    // (2.10.0) wins over the per-harness aidlc-version.ts constant (2.10.0-copilot).
    expect(await readRepoAidlcVersion(project(['copilot']))).toBe('2.10.0');
  });

  it('GraphDataCollector reads the copilot stage graph', async () => {
    const graph = await new GraphDataCollector().collect(project(['copilot']));
    expect(graph?.nodes.map((n) => n.slug)).toEqual(['copilot-stage']);
  });

  const out = { appendLine: () => undefined } as unknown as vscodeTypes.OutputChannel;

  it("AidlcCli doctor runs `aidlc doctor` in 'native' mode, though core ships aidlc-utility.ts", async () => {
    const ws = project(['copilot']);
    const result = await new AidlcCli(out, ws).doctor('native');
    expect(result.passed).toBe(true);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toMatch(/aidlc(\.exe|\.cmd)?"? "doctor" "--json"$/);
    expect(execCalls[0]).not.toContain('aidlc-utility.ts');
  });

  it("AidlcCli doctor runs <engineDir>/tools/aidlc-utility.ts in 'bun-tool' mode", async () => {
    const ws = project(['copilot']);
    const result = await new AidlcCli(out, ws).doctor('bun-tool');
    expect(result.passed).toBe(true);
    expect(execCalls).toEqual([`bun "${join(ws.fsPath, '.aidlc', 'tools', 'aidlc-utility.ts')}" "doctor" "--json"`]);
  });
});

describe('no hardcoded .kiro paths outside harnessLayout.ts', () => {
  // Every engine-dir path must come from harnessLayout (detectInstall /
  // resolveEngineDir). Remaining literals are Kiro-only on purpose.
  const ALLOWED: Record<string, number> = {
    'services/harnessLayout.ts': 2, // the engine-dir table (kiro-ide and kiro)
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
  // The two names Studio passes for a new project, which every release accepts.
  it.each(['copilot', 'kiro-ide'] as const)('detects a project configured with --harness %s', async (h) => {
    const ws = project([], { memory: false });
    // Windows: older releases install only an `aidlc.cmd` launcher, which only resolves through a shell.
    const run = { cwd: ws.fsPath, stdio: 'ignore' as const, shell: process.platform === 'win32' };
    const distribution = () =>
      JSON.parse(readFileSync(join(ws.fsPath, LAYOUT[h].engine, 'tools', 'data', 'aidlc-stamp.json'), 'utf-8')).distribution;
    execFileSync('git', ['init', '-q'], run);
    execFileSync('aidlc', ['config', '--harness', h, '--yes'], run);
    Object.assign(host, h === 'copilot' ? HOSTS.insiders : HOSTS.kiro);
    expect(await detectInstall(ws)).toMatchObject({ engineDir: LAYOUT[h].engine, harness: h });
    expect(await configuredIn(ws)).toBe(true);
    expect(await resolveEngineDir(ws)).toBe(LAYOUT[h].engine);
    expect(await readRepoAidlcVersion(ws)).toMatch(/^\d+\.\d+\.\d+/);
    // Reinstall/update run plain `aidlc config --yes`: the CLI keeps the harness.
    expect(distribution()).toBe(h);
    execFileSync('aidlc', ['config', '--yes'], run);
    expect(distribution()).toBe(h);
  }, 120_000);

  // Whichever answer this release gives, Studio must read it: a CLI that sets
  // the pair up allows it and then lists both installs; one that keeps them
  // apart refuses it. Never unknown.
  it.each([['kiro-ide', 'copilot'], ['copilot', 'kiro-ide']] as const)(
    'reads the dry run of adding %s beside %s',
    async (second, first) => {
      const ws = project([], { memory: false });
      const run = { cwd: ws.fsPath, stdio: 'pipe' as const, shell: process.platform === 'win32', encoding: 'utf-8' as const };
      execFileSync('aidlc', ['config', '--harness', first, '--yes'], run);
      let failure: string | null = null;
      try {
        execFileSync('aidlc', ['config', '--harness', second, '--dry-run'], run);
      } catch (e) {
        const { stdout, stderr } = e as { stdout?: string; stderr?: string };
        failure = `${stderr ?? ''}\n${stdout ?? ''}`;
      }
      const verdict = harnessAdditionVerdict(failure);
      expect(verdict).not.toBe('unknown');
      if (verdict === 'allowed') {
        execFileSync('aidlc', ['config', '--harness', second, '--yes'], run);
        expect((await detectInstalls(ws)).map((i) => i.harness).sort()).toEqual(['copilot', 'kiro-ide']);
      }
    },
    120_000
  );
});
