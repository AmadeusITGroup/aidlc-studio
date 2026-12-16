import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mutable test state the mocks read from ---
// Set of workspace-relative paths (joined with '/') that vscode.workspace.fs.stat resolves for.
let existingPaths: Set<string>;
// Map of workspaceState keys -> values.
let workspaceState: Map<string, unknown>;
// Function the Shell.run mock delegates to (lets each test drive binary output).
let shellRun: (command: string, options?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;
// Map of absolute file path -> text content for the on-disk install reader.
let diskFiles: Map<string, string>;
// Map of absolute dir path -> entry names for readDirectory.
let diskDirs: Map<string, string[]>;
// Terminals created through vscode.window.createTerminal.
const terminals: { opts: { name: string; shellPath: string }; sent: string[]; shown: boolean }[] = [];

vi.mock('vscode', () => {
  const joinPath = (base: { path: string }, ...parts: string[]) => ({
    path: [base.path, ...parts].join('/'),
    fsPath: [base.path, ...parts].join('/'),
  });
  return {
    Uri: {
      joinPath,
      file: (p: string) => ({ path: p, fsPath: p }),
    },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    env: { appName: 'Kiro' },
    window: {
      createTerminal: (opts: { name: string; shellPath: string }) => {
        terminals.push({ opts, sent: [], shown: false });
        const t = terminals[terminals.length - 1];
        return { show: () => { t.shown = true; }, sendText: (s: string) => { t.sent.push(s); } };
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { path: '/ws', fsPath: '/ws' } }],
      getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
      fs: {
        stat: async (uri: { path: string }) => {
          // The binary candidates use absolute OS paths; the layout files use /ws/...
          const key = uri.path;
          if (existingPaths.has(key)) { return { type: 1 }; }
          throw new Error(`ENOENT: ${key}`);
        },
        readFile: async (uri: { path: string }) => {
          const content = diskFiles.get(uri.path);
          if (content === undefined) { throw new Error(`ENOENT: ${uri.path}`); }
          return Buffer.from(content, 'utf-8');
        },
        readDirectory: async (uri: { path: string }) => {
          const names = diskDirs.get(uri.path);
          if (names === undefined) { throw new Error(`ENOENT: ${uri.path}`); }
          return names.map((n) => [n, 2]);
        },
      },
    },
  };
});

vi.mock('./shell', () => ({
  Shell: {
    run: (command: string, options?: { cwd?: string }) => shellRun(command, options),
  },
}));

import { AidlcConfigStoppedError, RuleLoader } from './ruleLoader';
import { getVariant } from './variants';
import { aidlcBinaryCandidates } from './installCommands';

/** The projection stamp `aidlc config` writes into an engine dir (core 2.8+). */
function stamp(distribution: string, harnessDir: string): void {
  const file = `/ws/${harnessDir}/tools/data/aidlc-stamp.json`;
  existingPaths.add(file);
  diskFiles.set(file, JSON.stringify({ schemaVersion: 1, distribution, harnessDir, frameworkVersion: '2.10.0' }));
}

// Map of globalState keys -> values (kept across RuleLoader instances within a test).
let globalState: Map<string, unknown>;
function makeContext() {
  return {
    workspaceState: {
      get: (key: string) => workspaceState.get(key),
      update: (key: string, value: unknown) => { workspaceState.set(key, value); return Promise.resolve(); },
    },
    globalState: {
      get: (key: string) => globalState.get(key),
      update: (key: string, value: unknown) => { globalState.set(key, value); return Promise.resolve(); },
    },
  } as unknown as import('vscode').ExtensionContext;
}

beforeEach(() => {
  existingPaths = new Set();
  workspaceState = new Map();
  globalState = new Map();
  diskFiles = new Map();
  diskDirs = new Map();
  terminals.length = 0;
  shellRun = async () => { throw new Error('no binary'); };
});

/** Run `fn` with process.platform forced to `platform` (restored afterwards). */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T> | T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    if (original) { Object.defineProperty(process, 'platform', original); }
  }
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('isWorkspaceConfigured', () => {
  it('returns true when the clone-copy layout exists (pre-2.8 dist: legacy harness.json, no stamp)', async () => {
    existingPaths.add('/ws/.kiro/skills/aidlc/SKILL.md');
    diskFiles.set('/ws/.kiro/tools/data/harness.json', JSON.stringify({ harnessDir: '.kiro', rulesSubdir: 'steering' }));
    existingPaths.add('/ws/aidlc/spaces/default/memory');
    const loader = new RuleLoader(makeContext());
    expect(await loader.isWorkspaceConfigured()).toBe(true);
  });

  it('returns true for a copilot install (.github/skills + .aidlc engine)', async () => {
    existingPaths.add('/ws/.github/skills/aidlc/SKILL.md');
    stamp('copilot', '.aidlc');
    existingPaths.add('/ws/aidlc/spaces/default/memory');
    const loader = new RuleLoader(makeContext());
    expect(await loader.isWorkspaceConfigured()).toBe(true);
  });

  it('workspaceInstall reports the engine dir and the product name harness.json records', async () => {
    existingPaths.add('/ws/aidlc/spaces/default/memory');
    stamp('kiro', '.kiro');
    diskFiles.set('/ws/.kiro/tools/data/harness.json', JSON.stringify({
      schemaVersion: 1, distribution: 'kiro', name: 'kiro', productName: 'Kiro CLI', harnessDir: '.kiro',
    }));
    const loader = new RuleLoader(makeContext());
    const { configured, install } = await loader.workspaceInstall();
    expect(configured).toBe(true);
    expect(install).toEqual({ engineDir: '.kiro', harness: 'kiro', productName: 'Kiro CLI' });
  });

  it('returns FALSE when only a global binary exists but the workspace is empty', async () => {
    // Workspace-scoped: a machine-wide `aidlc` CLI must NOT make an empty
    // project report "configured" (that falsely showed Setup as Installed in
    // an empty folder). The global CLI is surfaced by the Installed CLI row.
    shellRun = async (cmd) =>
      cmd.includes('--version')
        ? { stdout: 'aidlc 2.9.1', stderr: '' }
        : Promise.reject(new Error('no'));
    const loader = new RuleLoader(makeContext());
    expect(await loader.isWorkspaceConfigured()).toBe(false);
  });

  it('returns false when the workspace layout is absent', async () => {
    const loader = new RuleLoader(makeContext());
    expect(await loader.isWorkspaceConfigured()).toBe(false);
  });

  it('returns false when only the skill file exists (partial layout)', async () => {
    existingPaths.add('/ws/.kiro/skills/aidlc/SKILL.md');
    const loader = new RuleLoader(makeContext());
    expect(await loader.isWorkspaceConfigured()).toBe(false);
  });
});

describe('launchAmadeusInstaller (README section 1, interactive terminal)', () => {
  // Placeholder installer locations: the commands are built from the variant's URLs.
  const installScriptUrl = {
    unix: 'https://installer.example.invalid/scripts/install-aidlc.sh',
    windows: 'https://installer.example.invalid/scripts/install-aidlc.ps1',
  };
  const variant = () => ({ ...getVariant('amadeus'), installScriptUrl });
  const winCmd =
    '$f = Join-Path $env:TEMP "install-aidlc.ps1"; ' +
    `curl.exe -fsSL ${installScriptUrl.windows} -o $f; ` +
    'powershell -ExecutionPolicy Bypass -File $f; Remove-Item $f; ' +
    'if ($LASTEXITCODE -eq 0) { exit }';

  it('Windows: opens PowerShell and sends the exact download-then-run command, without child_process', async () => {
    const calls: string[] = [];
    shellRun = async (c) => { calls.push(c); return { stdout: '', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    loader.setVariant(variant());
    await withPlatform('win32', () => { loader.launchAmadeusInstaller(); });
    expect(terminals).toHaveLength(1);
    expect(terminals[0].opts).toEqual({ name: 'AIDLC Installer', shellPath: 'powershell.exe' });
    expect(terminals[0].shown).toBe(true);
    expect(terminals[0].sent).toEqual([winCmd]);
    expect(calls).toEqual([]); // never awaited / never run through Shell
  });

  it('macOS and Linux: opens bash and sends the download-then-run line, exiting only on success', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      terminals.length = 0;
      const loader = new RuleLoader(makeContext());
      loader.setVariant(variant());
      await withPlatform(platform, () => { loader.launchAmadeusInstaller(); });
      expect(terminals[0].opts).toEqual({ name: 'AIDLC Installer', shellPath: '/bin/bash' });
      expect(terminals[0].sent).toEqual([
        'f="$(mktemp "${TMPDIR:-/tmp}/install-aidlc.XXXXXX")" && ' +
          `curl -fsSL ${installScriptUrl.unix} -o "$f" && bash "$f"; ` +
          's=$?; rm -f "$f"; [ "$s" -eq 0 ] && exit',
      ]);
    }
  });
});

describe('fixHookShellPath (`aidlc config runtime` is the official fix)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  it('does nothing when doctor does not report an interactive-only PATH', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); return { stdout: '', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    expect(await loader.fixHookShellPath(ws, '✓ all good')).toBe(false);
    expect(await loader.fixHookShellPath(ws, undefined)).toBe(false);
    expect(seen).toEqual([]);
  });

  it('runs `aidlc config runtime` when doctor reports it, and asks for a re-check', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); return { stdout: 'ok', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    expect(await loader.fixHookShellPath(ws, '⚠ aidlc is interactive-only')).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/aidlc"? config runtime$/);
  });

  it('on failure falls back to the rc-file writer (a no-op on Windows)', async () => {
    shellRun = async () => { throw new Error('config runtime unsupported'); };
    const loader = new RuleLoader(makeContext());
    // Windows is forced so the fallback never touches real rc files.
    const result = await withPlatform('win32', () =>
      loader.fixHookShellPath(ws, 'aidlc resolves only through the interactive PATH')
    );
    expect(result).toBe(false);
  });
});

describe('workspace update (README: aidlc config --dry-run, then aidlc config)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  it('preview runs `config --dry-run` and flags conflicts', async () => {
    const seen: string[] = [];
    shellRun = async (c) => {
      seen.push(c);
      return { stdout: '1 file would change\n1 conflict: .kiro/agents/x.md (edited locally)', stderr: '' };
    };
    const loader = new RuleLoader(makeContext());
    const res = await loader.previewWorkspaceUpdate(ws);
    expect(seen[0]).toMatch(/config --dry-run$/);
    expect(res.conflict).toBe(true);
    expect(res.output).toContain('1 file would change');
  });

  it('apply runs `config --yes` with no --harness for an already-configured project', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); return { stdout: 'done', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    await loader.applyWorkspaceUpdate(ws);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/config --yes$/);
    expect(seen[0]).not.toContain('--harness');
  });

  it('apply passes on what the CLI says, never retrying with a --harness that could switch the project', async () => {
    const seen: string[] = [];
    const refusal = 'multiple project harnesses are present; pass one --harness <name>';
    shellRun = async (c) => { seen.push(c); throw new Error(refusal); };
    const loader = new RuleLoader(makeContext());
    await expect(loader.applyWorkspaceUpdate(ws)).rejects.toThrow(refusal);
    expect(seen.some((c) => c.includes('--harness'))).toBe(false);
  });

  // Host is Kiro (mock appName). An installed project, whichever harness,
  // is reconfigured without --harness, so the CLI keeps it: a copilot
  // project is not switched to kiro-ide, nor a Kiro CLI V2 one (id `kiro`,
  // which a 2.11.4+ CLI would read as Kiro IDE if typed).
  it.each([
    ['copilot', '.aidlc'],
    ['kiro', '.kiro'],
    ['kiro-ide', '.kiro'],
  ] as const)("reinstall (configureWorkspaceForVariant) of a %s project runs plain `config --yes`", async (id, dir) => {
    stamp(id, dir);
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); return { stdout: 'done', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    await loader.configureWorkspaceForVariant(ws, getVariant('amadeus'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/config --yes$/);
    expect(seen[0]).not.toContain('--harness');
  });

  it('a new project is configured with the host harness', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); return { stdout: 'done', stderr: '' }; };
    const loader = new RuleLoader(makeContext());
    await loader.configureWorkspaceForVariant(ws, getVariant('amadeus'));
    expect(seen.some((c) => /config --harness kiro-ide --yes$/.test(c))).toBe(true);
  });

  it('apply surfaces a conflict report without retrying or overwriting', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); throw new Error('1 conflict: file edited locally'); };
    const loader = new RuleLoader(makeContext());
    await expect(loader.applyWorkspaceUpdate(ws)).rejects.toThrow(/conflicts/);
    expect(seen).toHaveLength(1);
  });
});

describe('aidlc config refusals the CLI explains itself (newer AI-DLC, several harnesses)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;
  const refusal =
    'Nothing changed: this project was set up with AI-DLC 2.11.5, and this computer is on 2.11.4. ' +
    'To carry on: `aidlc update --version 2.11.5`, then `aidlc config --yes` in this project. ' +
    'To take the project down to 2.11.4 instead: `aidlc config --pin 2.11.4 --yes` ' +
    '(this pins the version for everyone on the project).';

  beforeEach(() => {
    // Two binaries to try (an absolute install path, then bare PATH), so a retry would show.
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    existingPaths.add(aidlcBinaryCandidates(process.platform, home)[0]);
  });

  /** child_process.exec's failure shape: the message names the command, stdout holds the line. */
  const execFailure = (cmd: string) =>
    Object.assign(new Error(`Command failed: ${cmd}\n`), { code: 5, stdout: `${refusal}\n`, stderr: '' });

  it('apply surfaces the CLI line as-is, with no other binary and no --harness retry', async () => {
    const seen: string[] = [];
    shellRun = async (c) => { seen.push(c); throw execFailure(c); };
    const loader = new RuleLoader(makeContext());
    const error = await loader.applyWorkspaceUpdate(ws).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AidlcConfigStoppedError);
    expect((error as Error).message).toBe(refusal);
    expect(seen).toHaveLength(1);
    expect(seen.some((c) => c.includes('--harness'))).toBe(false);
  });

  it('configure surfaces it too, instead of "could not run"', async () => {
    const seen: string[] = [];
    // Shell.runStreaming's failure shape: the message is stdout when stderr is empty.
    shellRun = async (c) => { seen.push(c); throw new Error(refusal); };
    const loader = new RuleLoader(makeContext());
    await expect(loader.configureWorkspaceForVariant(ws, getVariant('amadeus'))).rejects.toThrow(refusal);
    expect(seen).toHaveLength(1);
  });

  it('the dry-run preview surfaces it as-is', async () => {
    shellRun = async (c) => { throw execFailure(c); };
    const loader = new RuleLoader(makeContext());
    await expect(loader.previewWorkspaceUpdate(ws)).rejects.toThrow(new AidlcConfigStoppedError(refusal));
  });

  it('configure of a project with several harnesses surfaces the CLI line, trying one binary only', async () => {
    stamp('copilot', '.aidlc');
    const several = 'multiple project harnesses are present; pass one --harness <name>';
    const seen: string[] = [];
    // As the CLI prints it (exit 2): on stdout, an `error:` line, then a `fix:` line.
    shellRun = async (c) => {
      seen.push(c);
      throw Object.assign(new Error(`Command failed: ${c}\n`), {
        code: 2, stdout: `error: ${several}\nfix: aidlc config --harness <name>\n`, stderr: '',
      });
    };
    const loader = new RuleLoader(makeContext());
    const error = await loader.configureWorkspaceForVariant(ws, getVariant('aws')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AidlcConfigStoppedError);
    expect((error as Error).message).toBe(several);
    expect(seen).toEqual([expect.stringMatching(/config --yes$/)]);
  });

  it('any other config failure keeps what the CLI printed in the manual-step error', async () => {
    shellRun = async (c) => {
      throw Object.assign(new Error(`Command failed: ${c}\n`), { code: 1, stdout: '', stderr: 'error: disk full\n' });
    };
    const loader = new RuleLoader(makeContext());
    await expect(loader.configureWorkspaceForVariant(ws, getVariant('aws')))
      .rejects.toThrow(/could not run:\nerror: disk full\nOpen a new terminal/);
  });
});

/** The config arguments of a recorded command, without the binary in front. */
const configArgs = (cmd: string) => cmd.slice(cmd.indexOf('config'));

/** Answer `--version` with `cliVersion` (null: no binary) and record every other command. */
function fakeCli(cliVersion: string | null, fail?: (cmd: string) => Error | undefined): string[] {
  const seen: string[] = [];
  shellRun = async (c) => {
    if (/--version$/.test(c)) {
      if (cliVersion === null) { throw new Error('no binary'); }
      return { stdout: `aidlc ${cliVersion}`, stderr: '' };
    }
    seen.push(configArgs(c));
    const error = fail?.(c);
    if (error) { throw error; }
    return { stdout: 'done', stderr: '' };
  };
  return seen;
}

describe('a project with several harnesses (the CLI refuses plain `config` there)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  // Host is Kiro (mock appName), so its engine dir comes first.
  it("reinstall refreshes each harness by name, this editor's first", async () => {
    stamp('copilot', '.aidlc');
    stamp('kiro-ide', '.kiro');
    const seen = fakeCli('2.11.4');
    await new RuleLoader(makeContext()).configureWorkspaceForVariant(ws, getVariant('aws'));
    expect(seen).toEqual(['config --harness kiro-ide --yes', 'config --harness copilot --yes']);
  });

  it.each([
    ['2.10.0', 'kiro'],
    ['2.11.4', 'kiro-v2'],
    ['2.11.5-preview.20261120.1', 'kiro-v2'],
  ])('names Kiro CLI V2 for the CLI release (%s -> %s), never as Kiro IDE', async (cliVersion, name) => {
    stamp('copilot', '.aidlc');
    stamp('kiro', '.kiro');
    const seen = fakeCli(cliVersion);
    await new RuleLoader(makeContext()).configureWorkspaceForVariant(ws, getVariant('aws'));
    expect(seen).toEqual([`config --harness ${name} --yes`, 'config --harness copilot --yes']);
  });

  it('stops with the commands to run when Kiro CLI V2 is installed and the CLI release is unknown', async () => {
    stamp('copilot', '.aidlc');
    stamp('kiro', '.kiro');
    const seen = fakeCli(null);
    const error = await new RuleLoader(makeContext()).configureWorkspaceForVariant(ws, getVariant('aws'))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AidlcConfigStoppedError);
    expect((error as Error).message).toContain('aidlc config --harness <name> --yes');
    expect(seen).toEqual([]);
  });

  it('update previews and applies each harness by name', async () => {
    stamp('copilot', '.aidlc');
    stamp('kiro-ide', '.kiro');
    const seen = fakeCli('2.11.4');
    const loader = new RuleLoader(makeContext());
    const preview = await loader.previewWorkspaceUpdate(ws);
    await loader.applyWorkspaceUpdate(ws);
    expect(seen).toEqual([
      'config --harness kiro-ide --dry-run',
      'config --harness copilot --dry-run',
      'config --harness kiro-ide --yes',
      'config --harness copilot --yes',
    ]);
    expect(preview).toEqual({ output: 'done\n\ndone', conflict: false });
  });
});

describe("adding this editor's harness beside the installed one", () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  // Host is Kiro (mock appName): its harness is kiro-ide.
  it('refreshes the installed harness first, then adds this editor\'s', async () => {
    stamp('copilot', '.aidlc');
    const seen = fakeCli('2.11.4');
    await new RuleLoader(makeContext()).configureWorkspaceForVariant(ws, getVariant('aws'), { addHostHarness: true });
    expect(seen).toEqual(['config --yes', 'config --harness kiro-ide --yes']);
  });

  it("adds nothing when this editor's harness is installed", async () => {
    stamp('kiro-ide', '.kiro');
    const seen = fakeCli('2.11.4');
    await new RuleLoader(makeContext()).configureWorkspaceForVariant(ws, getVariant('aws'), { addHostHarness: true });
    expect(seen).toEqual(['config --yes']);
  });

  it('shows the CLI line when the release keeps one harness per project', async () => {
    stamp('copilot', '.aidlc');
    const refusal = 'harness kiro-ide shares AGENTS.md with installed copilot; they cannot coexist in one project';
    const seen = fakeCli('2.11.4', (c) => (c.includes('--harness kiro-ide')
      ? Object.assign(new Error(`Command failed: ${c}\n`), {
        code: 4, stdout: `error: ${refusal}\nfix: aidlc config --harness <name>\n`, stderr: '',
      })
      : undefined));
    const error = await new RuleLoader(makeContext())
      .configureWorkspaceForVariant(ws, getVariant('aws'), { addHostHarness: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AidlcConfigStoppedError);
    expect((error as Error).message).toBe(refusal);
    expect(seen).toEqual(['config --yes', 'config --harness kiro-ide --yes']);
  });
});

describe('setting several harnesses up (ConfigureOptions.harnesses)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  it('a new project gets each picked harness, in order, instead of the host one alone', async () => {
    const seen = fakeCli('2.11.4');
    await new RuleLoader(makeContext())
      .configureWorkspaceForVariant(ws, getVariant('aws'), { harnesses: ['kiro-ide', 'copilot'] });
    expect(seen).toEqual(['config --harness kiro-ide --yes', 'config --harness copilot --yes']);
  });

  it('an installed project is refreshed first, then the harness is added beside it', async () => {
    stamp('kiro-ide', '.kiro');
    const seen = fakeCli('2.11.4');
    await new RuleLoader(makeContext())
      .configureWorkspaceForVariant(ws, getVariant('aws'), { harnesses: ['copilot'] });
    expect(seen).toEqual(['config --yes', 'config --harness copilot --yes']);
  });
});

/** The CLI's refusal of a harness beside an installed one (exit 4), as it prints it. */
const coexistRefusal = (cmd: string, line: string) =>
  Object.assign(new Error(`Command failed: ${cmd}\n`), { code: 4, stdout: `error: ${line}\n`, stderr: '' });

describe('probeHarnessAddition (a dry run of adding a harness)', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

  it('runs `config --harness <h> --dry-run` and reads a clean plan as allowed', async () => {
    const seen = fakeCli('2.11.4');
    expect(await new RuleLoader(makeContext()).probeHarnessAddition(ws, 'copilot')).toBe('allowed');
    expect(seen).toEqual(['config --harness copilot --dry-run']);
  });

  it('reads "cannot coexist" as refused', async () => {
    fakeCli('2.11.4', (c) => coexistRefusal(c,
      'harness copilot shares AGENTS.md with installed kiro; they cannot coexist in one project'));
    expect(await new RuleLoader(makeContext()).probeHarnessAddition(ws, 'copilot')).toBe('refused');
  });

  it('reads "refresh the older install first" as allowed: setup refreshes installed harnesses before adding', async () => {
    fakeCli('2.11.4', (c) => coexistRefusal(c,
      'harness copilot shares AGENTS.md with installed kiro-ide, whose install predates shared onboarding; ' +
      'run aidlc config --harness kiro-ide first - if it still refuses afterwards, its AGENTS.md is exclusive ' +
      'and they cannot coexist in one project'));
    expect(await new RuleLoader(makeContext()).probeHarnessAddition(ws, 'copilot')).toBe('allowed');
  });

  it('reads any other failure as unknown', async () => {
    fakeCli('2.11.4', () => new Error('aidlc: command not found'));
    expect(await new RuleLoader(makeContext()).probeHarnessAddition(ws, 'copilot')).toBe('unknown');
  });
});

describe('harnessesAllowedTogether (a new project: tried once per CLI release in a scratch folder)', () => {
  /** A CLI that sets `first` up, then answers the dry run of each other per `refuse`; records each command's folder. */
  function scratchCli(cliVersion: string | null, refuse: (cmd: string) => boolean) {
    const runs: { args: string; cwd: string | undefined }[] = [];
    shellRun = async (c: string, opts?: { cwd?: string }) => {
      if (/--version$/.test(c)) {
        if (cliVersion === null) { throw new Error('no binary'); }
        return { stdout: `aidlc ${cliVersion}`, stderr: '' };
      }
      runs.push({ args: configArgs(c), cwd: opts?.cwd });
      if (refuse(c)) { throw coexistRefusal(c, 'they cannot coexist in one project'); }
      return { stdout: 'done', stderr: '' };
    };
    return runs;
  }

  it('sets the first harness up in a scratch folder, dry-runs the others there, then deletes it', async () => {
    const runs = scratchCli('2.11.4', () => false);
    const allowed = await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide']);
    expect(allowed).toEqual(['kiro-ide']);
    expect(runs.map((r) => r.args)).toEqual(['config --harness copilot --yes', 'config --harness kiro-ide --dry-run']);
    const scratch = runs[0].cwd!;
    expect(scratch).not.toBe('/ws');
    expect(runs[1].cwd).toBe(scratch);
    expect(existsSync(scratch)).toBe(false);
  });

  it('returns none when the CLI refuses the pair', async () => {
    scratchCli('2.11.4', (c) => c.includes('--dry-run'));
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual([]);
  });

  it('remembers the answer for the CLI release, and asks again for another release', async () => {
    let runs = scratchCli('2.11.4', () => false);
    await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide']);
    runs = scratchCli('2.11.4', () => true);
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual(['kiro-ide']);
    expect(runs).toEqual([]);
    runs = scratchCli('2.11.5', (c) => c.includes('--dry-run'));
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual([]);
    expect(runs).toHaveLength(2);
  });

  it('a failed trial gives none and is tried again next time', async () => {
    let runs = scratchCli('2.11.4', (c) => !c.includes('--dry-run'));
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual([]);
    expect(runs.some((r) => r.args.includes('--dry-run'))).toBe(false);
    runs = scratchCli('2.11.4', () => false);
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual(['kiro-ide']);
    expect(runs).toHaveLength(2);
  });

  it('tries nothing when the CLI release is unknown', async () => {
    const runs = scratchCli(null, () => false);
    expect(await new RuleLoader(makeContext()).harnessesAllowedTogether('copilot', ['kiro-ide'])).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe('restoreVariant', () => {
  it('classifies a binary-only Amadeus install (pre-release tail) as amadeus (not AWS)', async () => {
    // No persisted id, no aidlc-utility.ts; binary reports an Amadeus version
    // with a pre-release tail.
    shellRun = async (cmd) =>
      cmd.includes('--version')
        ? { stdout: 'aidlc 2.10.0-1a.1.0.0', stderr: '' }
        : Promise.reject(new Error('no'));
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('amadeus');
    expect(workspaceState.get('aidlc.variantId')).toBe('amadeus');
  });

  it('defaults to AWS when the binary reports a plain awslabs semver', async () => {
    shellRun = async (cmd) =>
      cmd.includes('--version')
        ? { stdout: 'aidlc 2.9.1', stderr: '' }
        : Promise.reject(new Error('no'));
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('aws');
  });

  it('does not take an AWS copilot project for Amadeus (core ships aidlc-utility.ts too)', async () => {
    existingPaths.add('/ws/.github/skills/aidlc/SKILL.md');
    stamp('copilot', '.aidlc');
    existingPaths.add('/ws/.aidlc/tools/aidlc-utility.ts');
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('aws');
  });

  it('keeps the legacy .kiro/tools/aidlc-utility.ts heuristic when there is no CLI to ask', async () => {
    existingPaths.add('/ws/.kiro/tools/aidlc-utility.ts');
    const loader = new RuleLoader(makeContext());
    expect((await loader.restoreVariant()).id).toBe('amadeus');
  });

  it('an AWS CLI wins over the .kiro heuristic and a stale saved variant (AWS Kiro project)', async () => {
    // AWS writes no ~/.aidlc metadata on macOS / Linux: its --version is the signal.
    existingPaths.add('/ws/.kiro/tools/aidlc-utility.ts');
    stamp('kiro-ide', '.kiro');
    workspaceState.set('aidlc.variantId', 'amadeus');
    shellRun = async (cmd) =>
      cmd.includes('--version')
        ? { stdout: 'aidlc 2.11.5 (runtime 2.11.5)', stderr: '' }
        : Promise.reject(new Error('no'));
    const loader = new RuleLoader(makeContext());
    expect((await loader.restoreVariant()).id).toBe('aws');
    expect(workspaceState.get('aidlc.variantId')).toBe('aws');
  });

  it('restores a persisted amadeus variant', async () => {
    workspaceState.set('aidlc.variantId', 'amadeus');
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('amadeus');
  });

  it('uses persisted state when there is no on-disk install metadata', async () => {
    // No disk files/dirs seeded → readAidlcInstall() returns null → fall back
    // to the persisted cache.
    workspaceState.set('aidlc.variantId', 'amadeus');
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('amadeus');
  });

  it('falls back to the binary probe / aws default when nothing persisted and no on-disk metadata', async () => {
    // Nothing persisted, no on-disk metadata, binary reports a plain awslabs
    // semver → AWS.
    shellRun = async (cmd) =>
      cmd.includes('--version')
        ? { stdout: 'aidlc 2.9.1', stderr: '' }
        : Promise.reject(new Error('no'));
    const loader = new RuleLoader(makeContext());
    const variant = await loader.restoreVariant();
    expect(variant.id).toBe('aws');
  });
});
