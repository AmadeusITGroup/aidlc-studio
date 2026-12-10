import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Controllable test doubles the mocks read from ---
let cliPresent: boolean;
let detectedVariantId: 'aws' | 'amadeus' | null;
let detectedVersion: string | null; // the installed CLI's version
let frameworkVersion: string | null; // the workspace's AIDLC Framework version
let quickPickId: string | undefined; // what the variant picker returns
let doctorPassed: boolean;
let accessResult: { accessible: boolean; reason?: string };

// Spy calls recorded on the fake RuleLoader.
const calls: string[] = [];
// Options passed to the fake RuleLoader's configureWorkspaceForVariant.
const configureOptionsSeen: ConfigureOptions[] = [];
// Messages passed to vscode.window.showWarningMessage, and the button it returns.
const warnings: string[] = [];
let warningChoice: string | undefined;
// Buttons of the last warning shown.
let warningButtons: string[] = [];
// The harness multi-select: the items it offered (`*` = ticked) and what the user picks (undefined = cancel).
const harnessPicks: string[][] = [];
let harnessesPicked: string[] | undefined;
// Installer terminal close listeners, information messages and their answer, and executed commands.
const closeListeners = new Set<(t: unknown) => void>();
const infos: string[] = [];
let infoChoice: string | undefined;
const executedCommands: string[] = [];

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
      showQuickPick: async (items: { harness?: string; picked?: boolean }[], options?: { canPickMany?: boolean }) => {
        if (options?.canPickMany) {
          harnessPicks.push(items.map((i) => `${i.harness}${i.picked ? '*' : ''}`));
          return harnessesPicked === undefined ? undefined : items.filter((i) => harnessesPicked!.includes(i.harness!));
        }
        return quickPickId ? { id: quickPickId, label: quickPickId, detail: '' } : undefined;
      },
      showWarningMessage: async (msg: string, ...buttons: string[]) => {
        warnings.push(msg);
        warningButtons = buttons;
        return warningChoice !== undefined && buttons.includes(warningChoice) ? warningChoice : undefined;
      },
      showInformationMessage: async (msg: string, ...buttons: string[]) => {
        infos.push(msg);
        return infoChoice !== undefined && buttons.includes(infoChoice) ? infoChoice : undefined;
      },
      showErrorMessage: async () => undefined,
      onDidCloseTerminal: (listener: (t: unknown) => void) => {
        closeListeners.add(listener);
        return { dispose: () => closeListeners.delete(listener) };
      },
      withProgress: async (
        _opts: unknown,
        task: (
          progress: { report: () => void },
          token: { isCancellationRequested: boolean; onCancellationRequested: () => { dispose(): void } }
        ) => Promise<unknown>
      ) => task(
        { report: () => undefined },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) }
      ),
    },
    commands: {
      executeCommand: async (id: string) => { executedCommands.push(id); },
    },
    env: { appName: 'Visual Studio Code', clipboard: { writeText: async () => undefined } },
  };
});

vi.mock('../services/cliPresence', () => ({
  detectCliPresence: async () => ({
    present: cliPresent,
    variantId: detectedVariantId,
    version: detectedVersion,
    source: cliPresent ? 'binary' : 'absent',
  }),
}));

vi.mock('../services/repoVersionReader', () => ({ readRepoAidlcVersion: async () => frameworkVersion }));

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
const bunState = { installed: true, installs: 0 };
vi.mock('../services/bunInstaller', () => ({
  BunInstaller: class {
    async check() { bunChecks.count++; return { installed: bunState.installed, version: bunState.installed ? '1.0.0' : undefined }; }
    async install() { bunState.installs++; bunState.installed = true; return true; }
  },
}));

vi.mock('../services/variantAccessChecker', () => ({
  VariantAccessChecker: class {
    async check() { return accessResult; }
  },
  isAccessGated: (v: { id: string }) => v.id !== 'aws',
}));

import { SetupCommand } from './setup';
import { AidlcConfigStoppedError, type ConfigureOptions } from '../services/ruleLoader';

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

type Install = { engineDir: string; harness: string | null; productName: string | null };

/** A RuleLoader double recording the methods setup calls, with toggleable
 *  failures for the CLI-first / bootstrap paths to exercise the fallback. */
function makeRuleLoader(opts: {
  configured?: boolean;
  install?: Install | null;
  /** Every install, when there are several (default: just `install`). */
  installs?: Install[];
  configureThrows?: boolean;
  /** The CLI's own refusal line, thrown as an AidlcConfigStoppedError. */
  configureRefuses?: string;
  nativeThrows?: boolean;
  amadeusThrows?: boolean;
  /** Whether the CLI is installed once the installer terminal closes (default: no). */
  installerInstallsCli?: boolean;
  /** What a dry run of adding each harness beside the installs answers (default: unknown). */
  probe?: Record<string, 'allowed' | 'refused' | 'unknown'>;
  /** The harnesses the CLI sets up beside the first one on a new project (default: none). */
  allowedTogether?: string[];
} = {}) {
  const installs = opts.installs ?? (opts.install ? [opts.install] : []);
  return {
    workspaceInstall: async () => ({ configured: opts.configured ?? false, install: installs[0] ?? null, installs }),
    probeHarnessAddition: async (_ws: unknown, harness: string) => {
      calls.push(`probe ${harness}`);
      return opts.probe?.[harness] ?? 'unknown';
    },
    harnessesAllowedTogether: async (first: string, others: string[]) => {
      calls.push(`together ${first} ${others.join(',')}`);
      return others.filter((other) => opts.allowedTogether?.includes(other));
    },
    setVariant: () => { calls.push('setVariant'); },
    get variant() {
      return { doctorMode: 'native' };
    },
    configureWorkspaceForVariant: async (_ws: unknown, _variant: unknown, options?: ConfigureOptions) => {
      calls.push('configureWorkspaceForVariant');
      configureOptionsSeen.push(options ?? {});
      if (opts.configureThrows) { throw new Error('config failed'); }
      if (opts.configureRefuses) { throw new AidlcConfigStoppedError(opts.configureRefuses); }
    },
    installViaNativeInstaller: async () => {
      calls.push('installViaNativeInstaller');
      if (opts.nativeThrows) { throw new Error('native failed'); }
    },
    launchAmadeusInstaller: () => {
      calls.push('launchAmadeusInstaller');
      if (opts.amadeusThrows) { throw new Error('terminal failed'); }
      const terminal = { exitStatus: undefined };
      // The user finishes the installer and closes its terminal.
      setTimeout(() => {
        if (opts.installerInstallsCli) {
          cliPresent = true;
          detectedVariantId = 'amadeus';
        }
        for (const listener of [...closeListeners]) { listener(terminal); }
      }, 0);
      return terminal;
    },
    runNativeInstaller: async () => {
      calls.push('runNativeInstaller');
      cliPresent = true;
      detectedVariantId = 'aws';
    },
    fixHookShellPath: async () => { calls.push('fixHookShellPath'); return false; },
    installViaRepoInstaller: async () => { calls.push('installViaRepoInstaller'); },
    cloneAidlcRepo: async () => { calls.push('cloneAidlcRepo'); },
    installFramework: async () => { calls.push('installFramework'); },
    updateGitignore: async () => { calls.push('updateGitignore'); },
  } as unknown as import('../services/ruleLoader').RuleLoader;
}

beforeEach(() => {
  bunState.installed = true;
  bunState.installs = 0;
  calls.length = 0;
  configureOptionsSeen.length = 0;
  warningChoice = undefined;
  warnings.length = 0;
  logLines.length = 0;
  bunChecks.count = 0;
  cliPresent = false;
  detectedVariantId = null;
  detectedVersion = null;
  frameworkVersion = null;
  quickPickId = undefined;
  doctorPassed = true;
  accessResult = { accessible: true };
  warningButtons = [];
  harnessPicks.length = 0;
  harnessesPicked = undefined;
  closeListeners.clear();
  infos.length = 0;
  infoChoice = undefined;
  executedCommands.length = 0;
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

  it('CLI PRESENT but config REFUSES (several harnesses): shows the CLI line, never reruns the installer', async () => {
    cliPresent = true;
    detectedVariantId = 'aws'; // would fall back to the native installer
    const several = 'multiple project harnesses are present; pass one --harness <name>';
    const loader = makeRuleLoader({ configureRefuses: several });
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('configureWorkspaceForVariant');
    expect(calls).not.toContain('installViaNativeInstaller');
    expect(warnings).toContain(several);
    expect(logLines.some((l) => l.includes('[AIDLC fallback]'))).toBe(false);
  });

  it('CLI ABSENT: shows the picker and bootstraps the chosen variant CLI, without bun for AWS', async () => {
    cliPresent = false;
    quickPickId = 'aws';
    bunState.installed = false;
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    // Bootstrap the AWS CLI; never the CLI-present config path.
    expect(calls).toContain('installViaNativeInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
    // The native installer needs no bun.
    expect(bunState.installs).toBe(0);
  });

  it('CLI ABSENT + Amadeus: launches the official installer terminal; no bun, no config, no clone', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).toContain('launchAmadeusInstaller');
    // The installer provides Git/Bun; the terminal closed without a CLI, so nothing is configured.
    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(calls).not.toContain('installViaNativeInstaller');
    expect(calls).not.toContain('installViaRepoInstaller');
    expect(calls).not.toContain('cloneAidlcRepo');
    expect(calls).not.toContain('installFramework');
    expect(calls).not.toContain('updateGitignore');
    expect(bunChecks.count).toBe(0);
  });

  it('CLI ABSENT + Amadeus: once the installer terminal closes with the CLI installed, configures the workspace in the same run', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const loader = makeRuleLoader({ installerInstallsCli: true });
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls.filter((c) => c === 'launchAmadeusInstaller')).toHaveLength(1);
    expect(calls.indexOf('configureWorkspaceForVariant')).toBeGreaterThan(calls.indexOf('launchAmadeusInstaller'));
    expect(warnings.some((w) => w.includes('No aidlc CLI found yet'))).toBe(false);
    expect(closeListeners.size).toBe(0);
  });

  it('CLI ABSENT + Amadeus: the installer terminal closes without a CLI → offers Set Up Workspace again', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const loader = makeRuleLoader();
    const cmd = new SetupCommand(loader, makeOutputChannel(), async () => undefined);

    await cmd.execute();

    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(warnings.some((w) => w.includes('No aidlc CLI found yet'))).toBe(true);
    expect(warningButtons).toEqual(['Set Up Workspace']);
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
      makeRuleLoader({ configured: true, install: { engineDir: '.aidlc', harness: 'copilot', productName: 'GitHub Copilot' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).toContain('already installed');
    expect(warnings[0]).toContain('for GitHub Copilot. Reinstall keeps GitHub Copilot.');
    expect(warnings[0]).not.toContain('does not match');
    expect(logLines.some((l) => l.includes('Existing AIDLC install detected: GitHub Copilot.'))).toBe(true);
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  // The mocked host is VS Code, whose harness is copilot.
  it("warns when the install is not this editor's harness, naming it by product name only", async () => {
    cliPresent = true;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: { engineDir: '.kiro', harness: 'kiro-ide', productName: 'Kiro IDE' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).toContain('for Kiro IDE, which does not match this editor. Reinstall keeps Kiro IDE.');
    expect(warnings[0]).not.toMatch(/copilot|kiro-ide/);
  });

  it('warns on a partly set-up project of another harness, and keeps it', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: false, install: { engineDir: '.kiro', harness: 'kiro', productName: 'Kiro CLI' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings).toContain('This project is set up for Kiro CLI, which does not match this editor. Setup keeps Kiro CLI.');
    expect(calls).toContain('configureWorkspaceForVariant');
    expect(configureOptionsSeen).toEqual([{}]);
  });

  it("adds this editor's harness beside the installed one when asked", async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    warningChoice = "Add this editor's harness";
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: { engineDir: '.kiro', harness: 'kiro-ide', productName: 'Kiro IDE' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(configureOptionsSeen).toEqual([{ addHostHarness: true }]);
  });

  it("adds this editor's harness to a partly set-up project when asked", async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    warningChoice = "Add this editor's harness";
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: false, install: { engineDir: '.kiro', harness: 'kiro', productName: 'Kiro CLI' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(configureOptionsSeen).toEqual([{ addHostHarness: true }]);
  });

  it("does not offer to add a harness when this editor's is installed beside another", async () => {
    cliPresent = true;
    warningChoice = "Add this editor's harness";
    const cmd = new SetupCommand(
      makeRuleLoader({
        configured: true,
        installs: [
          { engineDir: '.aidlc', harness: 'copilot', productName: 'GitHub Copilot' },
          { engineDir: '.kiro', harness: 'kiro-ide', productName: 'Kiro IDE' },
        ],
      }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warnings[0]).toContain('for GitHub Copilot and Kiro IDE. Reinstall keeps GitHub Copilot and Kiro IDE.');
    expect(warnings[0]).not.toContain('does not match');
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('does not warn about a new project', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);
    await cmd.execute();
    expect(warnings.some((w) => w.includes('does not match'))).toBe(false);
    expect(calls).toContain('configureWorkspaceForVariant');
  });
});

// The mocked host is VS Code, whose harness is copilot.
describe('SetupCommand — several harnesses, as the installed CLI allows', () => {
  const kiroIde: Install = { engineDir: '.kiro', harness: 'kiro-ide', productName: 'Kiro IDE' };
  const copilot: Install = { engineDir: '.aidlc', harness: 'copilot', productName: 'GitHub Copilot' };

  describe('a new project', () => {
    it("offers every harness the CLI sets up together, this editor's ticked, and sets up the picked ones", async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      harnessesPicked = ['copilot', 'kiro-ide'];
      const cmd = new SetupCommand(makeRuleLoader({ allowedTogether: ['kiro-ide'] }), makeOutputChannel(), async () => undefined);
      await cmd.execute();
      expect(calls).toContain('together copilot kiro-ide');
      expect(harnessPicks).toEqual([['copilot*', 'kiro-ide']]);
      expect(configureOptionsSeen).toEqual([{ harnesses: ['copilot', 'kiro-ide'] }]);
    });

    it('keeps the one-harness setup, with no question, when the CLI keeps harnesses apart', async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      const cmd = new SetupCommand(makeRuleLoader({ allowedTogether: [] }), makeOutputChannel(), async () => undefined);
      await cmd.execute();
      expect(harnessPicks).toEqual([]);
      expect(configureOptionsSeen).toEqual([{}]);
    });

    it('sets nothing up when the harness question is cancelled', async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      harnessesPicked = undefined;
      const cmd = new SetupCommand(makeRuleLoader({ allowedTogether: ['kiro-ide'] }), makeOutputChannel(), async () => undefined);
      await cmd.execute();
      expect(harnessPicks).toHaveLength(1);
      expect(calls).not.toContain('configureWorkspaceForVariant');
    });

    it('asks nothing without a CLI: the bootstrap path sets up one harness', async () => {
      cliPresent = false;
      quickPickId = 'aws';
      const cmd = new SetupCommand(makeRuleLoader({ allowedTogether: ['kiro-ide'] }), makeOutputChannel(), async () => undefined);
      await cmd.execute();
      expect(calls.some((c) => c.startsWith('together'))).toBe(false);
      expect(harnessPicks).toEqual([]);
      expect(calls).toContain('installViaNativeInstaller');
    });
  });

  describe("an installed project without this editor's harness", () => {
    it("the CLI refuses it beside them: warns, offers no add or reinstall, and changes nothing", async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      warningChoice = 'Close';
      const cmd = new SetupCommand(
        makeRuleLoader({ configured: true, install: kiroIde, probe: { copilot: 'refused' } }),
        makeOutputChannel(),
        async () => undefined
      );
      await cmd.execute();
      expect(calls).toContain('probe copilot');
      expect(warnings).toEqual([
        "This workspace is already set up for Kiro IDE. This AI-DLC version can't install this editor's harness " +
        'alongside it, so the workspace stays as it is.',
      ]);
      expect(warningButtons).toEqual(['Run Doctor', 'Close']);
      expect(calls).not.toContain('configureWorkspaceForVariant');
    });

    it('Run Doctor from that warning only runs doctor', async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      warningChoice = 'Run Doctor';
      const cmd = new SetupCommand(
        makeRuleLoader({ configured: true, install: kiroIde, probe: { copilot: 'refused' } }),
        makeOutputChannel(),
        async () => undefined
      );
      await cmd.execute();
      expect(logLines).toContain('--- AI-DLC doctor ---');
      expect(calls).not.toContain('configureWorkspaceForVariant');
    });

    it("a partly set-up project is completed with its own harness only, when the user continues", async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      warningChoice = 'Continue';
      const cmd = new SetupCommand(
        makeRuleLoader({ configured: false, install: kiroIde, probe: { copilot: 'refused' } }),
        makeOutputChannel(),
        async () => undefined
      );
      await cmd.execute();
      expect(warnings[0]).toContain('so Setup completes the Kiro IDE install only.');
      expect(warningButtons).toEqual(['Continue', 'Cancel']);
      expect(configureOptionsSeen).toEqual([{}]);
    });

    it("the CLI allows it: offers to add this editor's harness, as before", async () => {
      cliPresent = true;
      detectedVariantId = 'aws';
      warningChoice = "Add this editor's harness";
      const cmd = new SetupCommand(
        makeRuleLoader({ configured: true, install: kiroIde, probe: { copilot: 'allowed' } }),
        makeOutputChannel(),
        async () => undefined
      );
      await cmd.execute();
      expect(warnings[0]).toContain('for Kiro IDE, which does not match this editor.');
      expect(configureOptionsSeen).toEqual([{ addHostHarness: true }]);
    });
  });

  it("an installed project of this editor's harness: offers to add another the CLI allows beside it", async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    warningChoice = 'Add Kiro IDE';
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot, probe: { 'kiro-ide': 'allowed' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warningButtons).toEqual(['Add Kiro IDE', 'Reinstall (overwrite)', 'Run Doctor Only', 'Cancel']);
    expect(configureOptionsSeen).toEqual([{ harnesses: ['kiro-ide'] }]);
  });

  it('offers no add button when the CLI refuses the other harness', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot, probe: { 'kiro-ide': 'refused' } }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(warningButtons).toEqual(['Reinstall (overwrite)', 'Run Doctor Only', 'Cancel']);
  });
});

describe("SetupCommand — this editor's engine dir holds another harness", () => {
  // opencode shares .aidlc with copilot (the mocked host's harness).
  it('warns without a dry run: config would switch that harness in place, not add one', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    warningChoice = 'Close';
    const cmd = new SetupCommand(
      makeRuleLoader({
        configured: true,
        install: { engineDir: '.aidlc', harness: 'opencode', productName: 'opencode' },
        probe: { copilot: 'allowed' },
      }),
      makeOutputChannel(),
      async () => undefined
    );
    await cmd.execute();
    expect(calls).not.toContain('probe copilot');
    expect(warnings[0]).toContain("can't install this editor's harness alongside it");
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });
});

describe('SetupCommand — set-up workspace, machine missing prerequisites', () => {
  const copilot: Install = { engineDir: '.aidlc', harness: 'copilot', productName: 'GitHub Copilot' };

  it('CLI missing: installs the CLI only, never offers to reinstall the workspace', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot, installerInstallsCli: true }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(warnings.some((m) => m.includes('already installed in this workspace'))).toBe(false);
    expect(calls).toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(infos).toContain('AI-DLC CLI installed.');
  });

  it('CLI older than 2.11.4 present, bun missing: installs bun only', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    detectedVersion = '2.10.0-1a.1.10.0';
    bunState.installed = false;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(bunState.installs).toBe(1);
    expect(warnings).toEqual([]);
    expect(calls).not.toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('2.11.4 CLI present, bun missing: bun is still needed while the bun-free release is on hold', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    detectedVersion = '2.11.4-1a.1.1.0';
    frameworkVersion = '2.11.4';
    bunState.installed = false;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(bunState.installs).toBe(1);
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('2.11.4 CLI on a workspace framework older than 2.11.4, bun missing: installs bun only', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    detectedVersion = '2.11.4-1a.1.1.0';
    frameworkVersion = '2.10.0';
    bunState.installed = false;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(bunState.installs).toBe(1);
    expect(calls).not.toContain('configureWorkspaceForVariant');
  });

  it('AWS CLI present, bun missing: bun is not needed, so the reinstall choices show', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    bunState.installed = false;
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(bunState.installs).toBe(0);
    expect(warningButtons).toContain('Reinstall (overwrite)');
  });

  it('nothing missing: still offers the reinstall choices', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    const cmd = new SetupCommand(
      makeRuleLoader({ configured: true, install: copilot }),
      makeOutputChannel(),
      async () => undefined
    );

    await cmd.execute();

    expect(warningButtons).toContain('Reinstall (overwrite)');
  });
});

describe('SetupCommand — installCli (Machine section)', () => {
  it('CLI older than 2.11.4 installed but bun missing: installs bun only', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    detectedVersion = '2.10.0-1a.1.10.0';
    bunState.installed = false;
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(bunState.installs).toBe(1);
    expect(calls).not.toContain('launchAmadeusInstaller');
  });

  it('2.11.4 CLI installed, bun missing: installs bun only, while the bun-free release is on hold', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    detectedVersion = '2.11.4-1a.1.1.0';
    bunState.installed = false;
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(bunState.installs).toBe(1);
    expect(calls).not.toContain('launchAmadeusInstaller');
  });

  it('AWS CLI installed, bun missing: installs nothing, as AWS needs no bun', async () => {
    cliPresent = true;
    detectedVariantId = 'aws';
    bunState.installed = false;
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(bunState.installs).toBe(0);
    expect(infos.some((m) => m.includes('already installed'))).toBe(true);
  });

  it('CLI already installed: launches no installer, offers an update check', async () => {
    cliPresent = true;
    detectedVariantId = 'amadeus';
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(calls).not.toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('runNativeInstaller');
    expect(infos.some((m) => m.includes('already installed'))).toBe(true);
  });

  it('Amadeus: installs the CLI only, then offers to set the workspace up', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    infoChoice = 'Set Up Workspace';
    const cmd = new SetupCommand(makeRuleLoader({ installerInstallsCli: true }), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(calls).toContain('launchAmadeusInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(infos.some((m) => m.includes('Set this workspace up now?'))).toBe(true);
    expect(executedCommands).toEqual(['amadeus-aidlc.setup']);
  });

  it('AWS: runs the native installer without bun or configuring the workspace', async () => {
    cliPresent = false;
    quickPickId = 'aws';
    bunState.installed = false;
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(bunState.installs).toBe(0);
    expect(calls).toContain('runNativeInstaller');
    expect(calls).not.toContain('installViaNativeInstaller');
    expect(calls).not.toContain('configureWorkspaceForVariant');
    expect(infos.some((m) => m.includes('Set this workspace up now?'))).toBe(true);
  });

  it('Amadeus without access: no installer launched', async () => {
    cliPresent = false;
    quickPickId = 'amadeus';
    accessResult = { accessible: false, reason: 'no access' };
    const cmd = new SetupCommand(makeRuleLoader(), makeOutputChannel(), async () => undefined);

    await cmd.installCli();

    expect(calls).not.toContain('launchAmadeusInstaller');
  });
});
