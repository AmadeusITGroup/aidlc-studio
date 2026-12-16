import { describe, expect, it } from 'vitest';
import {
  aidlcBinaryCandidates,
  amadeusInstallNextSteps,
  amadeusManualInstallHint,
  buildAccessProbeCommand,
  buildAmadeusInstallerTerminal,
  buildNativeInstallCommand,
  buildRepoInstallerCommand,
  closeTerminalOnSuccess,
  configRefusalLine,
  configStoppedOnPurpose,
  doctorReportsInteractiveOnlyPath,
  harnessAdditionVerdict,
  reportsConfigConflict,
} from './installCommands';

describe('harnessAdditionVerdict (a dry run of adding a harness beside installed ones)', () => {
  it('a plan that ran is allowed', () => {
    expect(harnessAdditionVerdict(null)).toBe('allowed');
  });

  it.each([
    'harness copilot shares AGENTS.md with installed kiro; they cannot coexist in one project',
    'harness kiro-ide shares directory .kiro with installed kiro; they cannot coexist in one project',
  ])('"cannot coexist" is refused: %s', (line) => {
    expect(harnessAdditionVerdict(`error: ${line}\nfix: aidlc config --harness <name>`)).toBe('refused');
  });

  it.each([
    'harness copilot shares AGENTS.md with installed kiro-ide, whose install predates shared onboarding; run ' +
      'aidlc config --harness kiro-ide first - if it still refuses afterwards, its AGENTS.md is exclusive and ' +
      'they cannot coexist in one project',
    'shared block is owned by kiro from a different release; refresh copilot from the same release as kiro, ' +
      'or refresh kiro from this release first',
  ])('"refresh the installed harness first" is allowed (setup refreshes before adding): %s', (line) => {
    expect(harnessAdditionVerdict(line)).toBe('allowed');
  });

  it('any other failure is unknown', () => {
    expect(harnessAdditionVerdict('aidlc: command not found')).toBe('unknown');
    expect(harnessAdditionVerdict('')).toBe('unknown');
  });
});

describe('buildNativeInstallCommand', () => {
  const url = 'https://github.com/awslabs/aidlc-workflows/releases/latest/download/install.ps1';
  const shUrl = 'https://github.com/awslabs/aidlc-workflows/releases/latest/download/install.sh';

  it('pipes the remote PowerShell installer into iex on Windows', () => {
    expect(buildNativeInstallCommand('win32', url)).toBe(
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${url}'))) -Yes"`
    );
  });

  it('pipes the remote shell installer into sh on Unix', () => {
    expect(buildNativeInstallCommand('linux', shUrl)).toBe(`curl -fsSL ${shUrl} | sh`);
    expect(buildNativeInstallCommand('darwin', shUrl)).toBe(`curl -fsSL ${shUrl} | sh`);
  });
});

describe('aidlcBinaryCandidates', () => {
  it('lists the Windows install locations in order (LOCALAPPDATA set)', () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    // Use a path that differs from the home-derived fallback so this test
    // can't accidentally pass via the fallback path.
    process.env.LOCALAPPDATA = 'D:\\CustomAppData';
    try {
      expect(aidlcBinaryCandidates('win32', 'C:\\Users\\dev')).toEqual([
        // The installers write aidlc.exe and aidlc.cmd: an exists check needs the extension.
        'D:\\CustomAppData\\aidlc\\bin\\aidlc.exe',
        'D:\\CustomAppData\\aidlc\\bin\\aidlc.cmd',
        'D:\\CustomAppData\\aidlc\\bin\\aidlc',
        'C:\\Users\\dev\\.aidlc\\bin\\aidlc.exe',
        'D:\\CustomAppData\\aidlc\\aidlc.exe',
      ]);
    } finally {
      if (originalLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });

  it('falls back to home-derived path when LOCALAPPDATA is unset', () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    delete process.env.LOCALAPPDATA;
    try {
      expect(aidlcBinaryCandidates('win32', 'C:\\Users\\dev')).toEqual([
        'C:\\Users\\dev\\AppData\\Local\\aidlc\\bin\\aidlc.exe',
        'C:\\Users\\dev\\AppData\\Local\\aidlc\\bin\\aidlc.cmd',
        'C:\\Users\\dev\\AppData\\Local\\aidlc\\bin\\aidlc',
        'C:\\Users\\dev\\.aidlc\\bin\\aidlc.exe',
        'C:\\Users\\dev\\AppData\\Local\\aidlc\\aidlc.exe',
      ]);
    } finally {
      if (originalLocalAppData !== undefined) {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });

  it('lists the Unix install locations in order', () => {
    expect(aidlcBinaryCandidates('linux', '/home/dev')).toEqual([
      '/home/dev/.aidlc/bin/aidlc',
      '/home/dev/.local/bin/aidlc',
      '/usr/local/bin/aidlc',
    ]);
    expect(aidlcBinaryCandidates('darwin', '/Users/dev')).toEqual([
      '/Users/dev/.aidlc/bin/aidlc',
      '/Users/dev/.local/bin/aidlc',
      '/usr/local/bin/aidlc',
    ]);
  });
});

describe('buildAmadeusInstallerTerminal (README section 1)', () => {
  const urls = {
    unix: 'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.sh',
    windows:
      'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.ps1',
  };

  it('Windows: PowerShell, download-then-run, exactly the README one-liner', () => {
    const t = buildAmadeusInstallerTerminal('win32', urls);
    expect(t.shellPath).toBe('powershell.exe');
    expect(t.command).toBe(
      '$f = Join-Path $env:TEMP "install-aidlc.ps1"; ' +
        `curl.exe -fsSL ${urls.windows} -o $f; ` +
        'powershell -ExecutionPolicy Bypass -File $f; Remove-Item $f'
    );
  });

  it('macOS and Linux: bash with process substitution, exactly the README command', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const t = buildAmadeusInstallerTerminal(platform, urls);
      expect(t.shellPath).toBe('/bin/bash');
      expect(t.command).toBe(`bash <(curl -fsSL ${urls.unix})`);
    }
  });

  it('never uses irm|iex, -File <url>, curl | sh, skip flags or preview', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const { command } = buildAmadeusInstallerTerminal(platform, urls);
      expect(command).not.toMatch(/\birm\b|\biex\b|\| sh|-File https?:|skip-|-Skip|preview|-Preview/i);
    }
  });

  it('skipBun adds only the bun skip flag (for when bun is no longer needed)', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const { command } = buildAmadeusInstallerTerminal(platform, urls, { skipBun: true });
      expect(command.match(/--skip-[a-z]+|-Skip[A-Za-z]+/g)).toEqual([platform === 'win32' ? '-SkipBun' : '--skip-bun']);
    }
  });
});

describe('closeTerminalOnSuccess', () => {
  it('exits the terminal only when the installer succeeds', () => {
    expect(closeTerminalOnSuccess('linux', 'bash <(curl -fsSL u)')).toBe('bash <(curl -fsSL u) && exit');
    expect(closeTerminalOnSuccess('darwin', 'x')).toBe('x && exit');
    expect(closeTerminalOnSuccess('win32', 'x; Remove-Item $f')).toBe(
      'x; Remove-Item $f; if ($LASTEXITCODE -eq 0) { exit }'
    );
  });
});

describe('amadeus install messaging', () => {
  const urls = { unix: 'https://x/install-aidlc.sh', windows: 'https://x/install-aidlc.ps1' };

  it('manual hint embeds the exact command for the OS', () => {
    expect(amadeusManualInstallHint('win32', urls)).toContain(
      buildAmadeusInstallerTerminal('win32', urls).command
    );
    expect(amadeusManualInstallHint('win32', urls)).toContain('not as administrator');
    expect(amadeusManualInstallHint('darwin', urls)).toContain('bash <(curl -fsSL https://x/install-aidlc.sh)');
  });

  it('next steps differ per OS and mention eve credentials, with no Setup re-run', () => {
    const win = amadeusInstallNextSteps('win32');
    expect(win).toContain('no restart needed');
    expect(win).not.toContain('quit and reopen');
    expect(win).toContain('not as administrator');
    const mac = amadeusInstallNextSteps('darwin');
    expect(mac).toContain('no restart needed');
    expect(amadeusInstallNextSteps('linux')).toContain('no restart needed');
    for (const s of [win, mac]) {
      expect(s).not.toContain('Setup again');
      expect(s).toContain('eve credentials amaiisdom <your-username>');
    }
  });
});

describe('buildAccessProbeCommand', () => {
  it('uses curl.exe on Windows and curl elsewhere, with a short timeout', () => {
    expect(buildAccessProbeCommand('win32', 'https://h/p')).toBe(
      'curl.exe -fsS -I --max-time 10 "https://h/p"'
    );
    expect(buildAccessProbeCommand('darwin', 'https://h/p')).toBe(
      'curl -fsS -I --max-time 10 "https://h/p"'
    );
    expect(buildAccessProbeCommand('linux', 'https://h/p')).toBe(
      'curl -fsS -I --max-time 10 "https://h/p"'
    );
  });
});

describe('doctor / config output classifiers', () => {
  it('detects the interactive-only PATH report', () => {
    expect(doctorReportsInteractiveOnlyPath('⚠ aidlc is interactive-only (not on the hook PATH)')).toBe(true);
    expect(doctorReportsInteractiveOnlyPath('aidlc resolves only through the interactive PATH')).toBe(true);
    expect(doctorReportsInteractiveOnlyPath('✓ all good')).toBe(false);
    expect(doctorReportsInteractiveOnlyPath(undefined)).toBe(false);
  });

  it('detects conflict reports', () => {
    expect(reportsConfigConflict('2 conflicts: .kiro/x edited locally')).toBe(true);
    expect(reportsConfigConflict('nothing to change')).toBe(false);
    // The plan summary `aidlc config --dry-run` prints: a zero count is no conflict.
    const plan = (n: number) =>
      `config plan for /tmp/p: create=463 update=0 merge=1 preserve=10 remove=0 conflict=${n}`;
    expect(reportsConfigConflict(plan(0))).toBe(false);
    expect(reportsConfigConflict(plan(1))).toBe(true);
    expect(reportsConfigConflict(plan(10))).toBe(true);
    expect(reportsConfigConflict(undefined)).toBe(false);
  });

  it('extracts the line of each refusal `aidlc config` explains itself, and counts it as a stop', () => {
    const newer =
      'Nothing changed: this project was set up with AI-DLC 2.11.5, and this computer is on 2.11.4. ' +
      'To carry on: `aidlc update --version 2.11.5`, then `aidlc config --yes` in this project.';
    expect(configRefusalLine(`Command failed: aidlc config --yes\n${newer}\r\n`)).toBe(newer);
    // As the CLI prints a usage refusal (2.10.0, exit 2): an `error:` line, then a `fix:` line.
    const several = 'multiple project harnesses are present; pass one --harness <name>';
    expect(configRefusalLine(`error: ${several}\nfix: aidlc config --harness <name>\n`)).toBe(several);
    expect(configRefusalLine('error: project uses kiro-ide; refusing copilot')).toBe('project uses kiro-ide; refusing copilot');
    expect(configRefusalLine('error: `aidlc config models` requires an installed project harness; run `aidlc config` first'))
      .toBe('`aidlc config models` requires an installed project harness; run `aidlc config` first');
    const coexist = 'harness copilot shares AGENTS.md with installed kiro-ide; they cannot coexist in one project';
    expect(configRefusalLine(`error: ${coexist}\nfix: aidlc config --harness <name>\n`)).toBe(coexist);
    expect(configRefusalLine('nothing to change')).toBeNull();
    expect(configRefusalLine(undefined)).toBeNull();
    expect(configStoppedOnPurpose(newer)).toBe(true);
    expect(configStoppedOnPurpose(several)).toBe(true);
    expect(configStoppedOnPurpose('1 conflict: .kiro/x edited locally')).toBe(true);
    expect(configStoppedOnPurpose('missing required option --harness')).toBe(false);
  });
});

describe('buildRepoInstallerCommand (legacy custom-fork path)', () => {
  it('runs the cloned install-aidlc.ps1 with -File on Windows', () => {
    expect(
      buildRepoInstallerCommand('win32', 'C:\\tmp\\clone\\scripts', 'C:\\ws', 'kiro-ide')
    ).toBe(
      'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\tmp\\clone\\scripts\\install-aidlc.ps1" -Target "C:\\ws" -Harness kiro-ide'
    );
  });

  it('runs the cloned install-aidlc.sh with sh on Unix', () => {
    expect(
      buildRepoInstallerCommand('linux', '/tmp/clone/scripts', '/ws', 'kiro-ide')
    ).toBe('sh "/tmp/clone/scripts/install-aidlc.sh" --target "/ws" --harness kiro-ide');
  });
});
