import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Controllable test doubles the mocks read from ---
let cliPresent: boolean;
let detectedVariantId: 'aws' | 'amadeus' | null;
let quickPickId: string | undefined; // what the variant picker returns
let doctorPassed: boolean;
let accessResult: { accessible: boolean; reason?: string };

// Spy calls recorded on the fake RuleLoader.
const calls: string[] = [];
// Messages passed to vscode.window.showWarningMessage.
const warnings: string[] = [];

vi.mock('vscode', () => {
  return {
    Uri: { file: (p: string) => ({ path: p, fsPath: p }) },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Workspace: 2 },
    workspace: {
      workspaceFolders: [{ uri: { path: '/ws', fsPath: '/ws' } }],
      getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
    },
    window: {
      createOutputChannel: () => makeOutputChannel(),
      showQuickPick: async () =>
        quickPickId ? { id: quickPickId, label: quickPickId, detail: '' } : undefined,
      showWarningMessage: async (msg: string) => { warnings.push(msg); return undefined; },
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      withProgress: async (
        _opts: unknown,
        task: (progress: { report: () => void }, token: { isCancellationRequested: boolean }) => Promise<unknown>
      ) => task({ report: () => undefined }, { isCancellationRequested: false }),
    },
    env: { appName: 'Visual Studio Code', clipboard: { writeText: async () => undefined } },
  };
});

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
      return {
        passed: doctorPassed,
        checks: [],
        failures: doctorPassed ? [] : ['x'],
        warnings: [],
      };
    }
  },
}));

const bunChecks = { count: 0 };
vi.mock('../services/bunInstaller', () => ({
  BunInstaller: class {
    async check() { bunChecks.count++; return { installed: true, version: '1.0.0' }; }
    async install() { return true; }
  },
}));

vi.mock('../services/variantAccessChecker', () => ({
  VariantAccessChecker: class {
    async check() { return accessResult; }
  },
  isAccessGated: (v: { id: string }) => v.id !== 'aws',
}));

import { SetupCommand } from './setup';

// Captures appended output lines so tests can assert the LOUD fallback log.
const logLines: string[] = [];
function makeOutputChannel() {
  return {
    appendLine: (line: string) => { logLines.push(line); },
    show: () => undefined,
    clear: () => undefined,
    dispose: () => undefined,
  } as unknown as import('vscode').OutputChannel;
}

/** A RuleLoader double recording the methods setup calls, with toggleable
 *  failures for the CLI-first / bootstrap paths to exercise the fallback. */
function makeRuleLoader(opts: {
  configured?: boolean;
  install?: { harness: string; engineDir: string; productName: string | null; frameworkVersion: string | null } | null;
  configureThrows?: boolean;
  nativeThrows?: boolean;
  amadeusThrows?: boolean;
} = {}) {
  return {
    workspaceInstall: async () => ({ configured: opts.configured ?? false, install: opts.install ?? null }),
    setVariant: () => { calls.push('setVariant'); },
    get variant() {
      return { doctorMode: 'native' };
    },
    configureWorkspaceForVariant: async () => {
      calls.push('configureWorkspaceForVariant');
      if (opts.configureThrows) { throw new Error('config failed'); }
    },
    installViaNativeInstaller: async () => {
      calls.push('installViaNativeInstaller');
      if (opts.nativeThrows) { throw new Error('native failed'); }
    },
    launchAmadeusInstaller: () => {
      calls.push('launchAmadeusInstaller');
      if (opts.amadeusThrows) { throw new Error('terminal failed'); }
      return {};
    },
    fixHookShellPath: async () => { calls.push('fixHookShellPath'); return false; },
    installViaRepoInstaller: async () => { calls.push('installViaRepoInstaller'); },
    cloneAidlcRepo: async () => { calls.push('cloneAidlcRepo'); },
    installFramework: async () => { calls.push('installFramework'); },
    updateGitignore: async () => { calls.push('updateGitignore'); },
  } as unknown as import('../services/ruleLoader').RuleLoader;
}

beforeEach(() => {
  calls.length = 0;
  warnings.length = 0;
  logLines.length = 0;
  bunChecks.count = 0;
  cliPresent = false;
  detectedVariantId = null;
  quickPickId = undefined;
  doctorPassed = true;
  accessResult = { accessible: true };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('SetupCommand — CLI-first branching', () => {
  it('CLI PRESENT: detects variant, runs aidlc config, skips the variant picker', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    // Configured via the CLI, never cloned/installed.
    expect(calls).toContain('configureWorkspaceForVariant');
    expect(calls).not.toContain('installViaNativeInstaller');
    expect(calls).not.toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('cloneAidlcRepo');
  });

  it('CLI PRESENT but config FAILS: falls back to the full install path', async () => {
    cliPresent = true;
    detectedVariantId = 'aws'; // native-installer fallback
    const loader = makeRuleLoader({ configureThrows: true });
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('configureWorkspaceForVariant');
    // Fallback for an AWS variant is the native installer.
    expect(calls).toContain('installViaNativeInstaller');
    // The fall-through must be LOUD and explicit (why + that it's the legacy path).
    expect(logLines.some((l) => l.includes('[AIDLC fallback]') && /CLI-first/i.test(l))).toBe(true);
    expect(logLines.some((l) => /legacy repo-clone\/dist-copy/i.test(l))).toBe(true);
  });

  it('CLI ABSENT: shows the picker and bootstraps the chosen variant CLI', async () => {
    cliPresent = false;
    quickPickId = 'aws';
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    // Bootstrap the AWS CLI; never the CLI-present config path.
    expect(calls).toContain('installViaNativeInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('CLI ABSENT + Amadeus: launches the official installer terminal; no bun, no config, no clone', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('launchAmadeusInstaller');
    // The installer provides Git/Bun; Studio configures only after a re-run.
    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(calls).not.toContain('installViaNativeInstaller');
    expect(calls).not.toContain('installViaRepoInstaller');
    expect(calls).not.toContain('cloneAidlcRepo');
    expect(calls).not.toContain('installFramework');
    expect(calls).not.toContain('updateGitignore');
    expect(bunChecks.count).toBe(0);
  });

  it('CLI ABSENT + Amadeus: no network access → friendly error, installer NOT launched', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    accessResult = { accessible: false, reason: "You don't have access" };
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).not.toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('installViaRepoInstaller');
  });

  it('CLI ABSENT + Amadeus terminal launch FAILS: loud log with the official command, NO clone fallback', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const loader = makeRuleLoader({ amadeusThrows: true });
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('installViaRepoInstaller');
    expect(calls).not.toContain('cloneAidlcRepo');
    expect(calls).not.toContain('installFramework');
    expect(logLines.some((l) => l.includes('[AIDLC Amadeus]') && l.includes('terminal failed'))).toBe(true);
    expect(logLines.some((l) => l.includes('install-aidlc'))).toBe(true);
  });

  it('CLI PRESENT + Amadeus config FAILS: loud log, NO clone/dist fallback', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    const loader = makeRuleLoader({ configureThrows: true });
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('configureWorkspaceForVariant');
    expect(calls).not.toContain('installViaRepoInstaller');
    expect(calls).not.toContain('cloneAidlcRepo');
    expect(calls).not.toContain('installFramework');
    expect(logLines.some((l) => l.includes('[AIDLC Amadeus]') && l.includes('config failed'))).toBe(true);
  });

  it('CLI ABSENT: a cancelled picker does nothing', async () => {
    cliPresent = false;
    quickPickId = undefined; // user cancels
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).not.toContain('installViaNativeInstaller');
    expect(calls).not.toContain('launchAmadeusInstaller');
  });
});

describe('SetupCommand — existing install', () => {
  it('names the detected harness and does not reinstall when the user cancels', async () => {
    cliPresent = true;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: { harness: 'copilot', engineDir: '.aidlc', productName: 'GitHub Copilot', frameworkVersion: '2.10.0' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).toContain('already installed');
    expect(warnings[0]).toContain('for GitHub Copilot');
    expect(logLines.some((l) => l.includes('GitHub Copilot (harness "copilot")'))).toBe(true);
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('explains that reinstall keeps a harness other than this editor\'s', async () => {
    cliPresent = true;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: { harness: 'kiro-ide', engineDir: '.kiro', productName: 'Kiro IDE', frameworkVersion: '2.10.0' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).toContain('Reinstall keeps Kiro IDE');
    expect(warnings[0]).toContain('"copilot" harness cannot be added');
  });

  it('adds no switch note when the installed harness is this editor\'s', async () => {
    cliPresent = true;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: { harness: 'copilot', engineDir: '.aidlc', productName: 'GitHub Copilot', frameworkVersion: '2.10.0' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).not.toContain('cannot be added');
  });
});
