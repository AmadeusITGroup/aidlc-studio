import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import {
  AIDLC_TOOL_NAMES,
  expandWindowsEnv,
  knownToolBinDirs,
  missingPathEntries,
  parseRegQueryPath,
  parseShellPathOutput,
  refreshToolPath,
  resolveLoginShellPath,
  toolFolders,
} from './toolPath';

/**
 * A stand-in login shell: like a profile edited by an installer, it puts
 * `extra` on PATH, then runs the `-c` script it is given (args: -i -l -c script).
 */
function fakeLoginShell(dir: string, extra: string[]): string {
  const shell = join(dir, 'fake-shell');
  const exports = extra.map((d) => `PATH="$PATH:${d}"`).join('\n');
  writeFileSync(shell, `#!/bin/sh\necho "profile banner noise"\n${exports}\nexport PATH\nexec /bin/sh -c "$4"\n`);
  chmodSync(shell, 0o755);
  return shell;
}

describe('knownToolBinDirs', () => {
  it('lists the installers\' user bin folders on macOS / Linux', () => {
    expect(knownToolBinDirs('darwin', '/Users/u', {})).toEqual([
      '/Users/u/.local/bin', '/Users/u/.aidlc/bin', '/Users/u/.bun/bin',
    ]);
    expect(knownToolBinDirs('linux', '/home/u', {})[0]).toBe('/home/u/.local/bin');
  });

  it('uses %LOCALAPPDATA%\\aidlc\\bin on Windows', () => {
    expect(knownToolBinDirs('win32', 'C:\\Users\\u', { LOCALAPPDATA: 'D:\\Local' })).toEqual([
      'D:\\Local\\aidlc\\bin', 'C:\\Users\\u\\.aidlc\\bin', 'C:\\Users\\u\\.bun\\bin',
    ]);
  });
});

describe('missingPathEntries', () => {
  it('keeps only folders not already on PATH, in order, without duplicates', () => {
    expect(missingPathEntries('/usr/bin:/home/u/.bun/bin/', ['/home/u/.local/bin', '/home/u/.bun/bin', '/home/u/.local/bin', ''], 'linux'))
      .toEqual(['/home/u/.local/bin']);
  });

  it('compares Windows entries case-insensitively and ignores separators', () => {
    expect(missingPathEntries('C:\\Windows;c:\\users\\u\\.bun\\bin\\', ['C:\\Users\\U\\.bun\\bin', 'C:/Users/u/AppData/Local/aidlc/bin'], 'win32'))
      .toEqual(['C:/Users/u/AppData/Local/aidlc/bin']);
  });

  it('is case-sensitive on Linux', () => {
    expect(missingPathEntries('/opt/Bin', ['/opt/bin'], 'linux')).toEqual(['/opt/bin']);
  });
});

describe('Windows registry PATH', () => {
  it('parses REG_SZ and REG_EXPAND_SZ values from reg query output', () => {
    const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.bun\\bin;C:\\Tools\r\n\r\n';
    expect(parseRegQueryPath(out)).toBe('%USERPROFILE%\\.bun\\bin;C:\\Tools');
    expect(parseRegQueryPath('    Path    REG_SZ    C:\\a;C:\\b\r\n')).toBe('C:\\a;C:\\b');
    expect(parseRegQueryPath('ERROR: The system was unable to find the specified registry key')).toBeNull();
  });

  it('expands %VAR% case-insensitively and keeps unknown ones', () => {
    expect(expandWindowsEnv('%UserProfile%\\.bun\\bin;%NOPE%\\x', { USERPROFILE: 'C:\\Users\\u' }))
      .toBe('C:\\Users\\u\\.bun\\bin;%NOPE%\\x');
  });
});

describe('toolFolders', () => {
  const files = new Set(['/opt/a/bin/aidlc', '/opt/g/bin/git', '/opt/x/bin/x', 'bin/bun']);
  const exists = (file: string) => files.has(file);

  it('keeps the absolute folders holding one of the tools, in order', () => {
    expect(toolFolders(['/opt/x/bin', '/opt/g/bin', '/opt/a/bin', '/missing'], ['aidlc', 'git'], exists))
      .toEqual(['/opt/g/bin', '/opt/a/bin']);
  });

  it('never keeps a relative entry, even holding a tool', () => {
    expect(toolFolders(['bin', '.', ''], ['bun'], exists)).toEqual([]);
  });

  it('checks the tools AI-DLC runs by default', () => {
    expect(AIDLC_TOOL_NAMES).toEqual(expect.arrayContaining(['aidlc', 'bun', 'git']));
  });
});

describe('parseShellPathOutput', () => {
  it('reads the PATH between the markers, ignoring profile noise', () => {
    const out = 'Welcome!\n__AIDLC_STUDIO_PATH__"/usr/bin:/opt/x"__AIDLC_STUDIO_PATH__\n';
    expect(parseShellPathOutput(out)).toBe('/usr/bin:/opt/x');
    expect(parseShellPathOutput('no markers')).toBeNull();
    expect(parseShellPathOutput('__AIDLC_STUDIO_PATH__{bad__AIDLC_STUDIO_PATH__')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('resolveLoginShellPath', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns the PATH the user's profile builds", async () => {
    dir = mkdtempSync(join(tmpdir(), 'aidlc-shell-'));
    const resolved = await resolveLoginShellPath(fakeLoginShell(dir, ['/opt/tool/bin']));
    expect(resolved?.split(':')).toContain('/opt/tool/bin');
  });

  it('returns null when the shell cannot run', async () => {
    dir = mkdtempSync(join(tmpdir(), 'aidlc-shell-'));
    expect(await resolveLoginShellPath(join(dir, 'no-such-shell'))).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('refreshToolPath', () => {
  const saved = { PATH: process.env.PATH };
  let home: string;

  afterEach(() => {
    process.env.PATH = saved.PATH;
    rmSync(home, { recursive: true, force: true });
  });

  function makeContext() {
    const calls: [string, string, string][] = [];
    const collection = {
      description: '',
      clear: () => { calls.push(['clear', '', '']); },
      append: (name: string, value: string) => { calls.push(['append', name, value]); },
    };
    return { calls, context: { environmentVariableCollection: collection } as unknown as import('vscode').ExtensionContext };
  }

  /** A bin folder under `home` holding the given (empty) executables. */
  function binWith(dir: string, tools: string[]): string {
    const bin = join(home, dir);
    mkdirSync(bin, { recursive: true });
    for (const tool of tools) { writeFileSync(join(bin, tool), ''); }
    return bin;
  }

  it('appends the profile folders that hold an AI-DLC tool (bun, Python, ...), and only those', async () => {
    home = mkdtempSync(join(tmpdir(), 'aidlc-home-'));
    const bun = binWith('.bun/bin', ['bun']);
    const python = binWith('opt/python/bin', ['python3']);
    const unrelated = binWith('opt/other/bin', ['other-tool']);
    const shell = fakeLoginShell(home, ['/usr/bin', bun, python, unrelated, 'node_modules/.bin']);
    process.env.PATH = '/usr/bin:/bin';
    const added = await refreshToolPath(undefined, undefined, { home, shell });
    expect(added).toEqual([bun, python]);
    expect(process.env.PATH).toBe(`/usr/bin:/bin:${bun}:${python}`);
  });

  it('falls back to the known install folders when the login shell fails', async () => {
    home = mkdtempSync(join(tmpdir(), 'aidlc-home-'));
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    process.env.PATH = '/usr/bin';
    const logs: string[] = [];
    const added = await refreshToolPath(undefined, (l) => logs.push(l), { home, shell: join(home, 'missing-shell') });
    expect(added).toEqual([join(home, '.local', 'bin')]);
    expect(logs.some((l) => l.includes('Could not read the PATH of the login shell'))).toBe(true);
  });

  it('appends a freshly installed bin folder to PATH and to new terminals, once', async () => {
    home = mkdtempSync(join(tmpdir(), 'aidlc-home-'));
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    const shell = fakeLoginShell(home, []);
    process.env.PATH = '/usr/bin:/bin';
    const { calls, context } = makeContext();

    expect(await refreshToolPath(context, undefined, { home, shell })).toEqual([join(home, '.local', 'bin')]);
    expect(process.env.PATH).toBe(`/usr/bin:/bin:${join(home, '.local', 'bin')}`);
    expect(calls.some(([op, name, v]) => op === 'append' && name === 'PATH' && v.startsWith(':') && v.endsWith(join(home, '.local', 'bin')))).toBe(true);

    // Second call (e.g. after setup): nothing new on PATH, terminals keep it.
    calls.length = 0;
    expect(await refreshToolPath(context, undefined, { home, shell })).toEqual([]);
    expect(process.env.PATH).toBe(`/usr/bin:/bin:${join(home, '.local', 'bin')}`);
    expect(calls.some(([op, , v]) => op === 'append' && v.includes(join(home, '.local', 'bin')))).toBe(true);
  });

  it('skips folders that do not exist', async () => {
    home = mkdtempSync(join(tmpdir(), 'aidlc-home-'));
    process.env.PATH = '/usr/bin';
    const shell = fakeLoginShell(home, []);
    expect(await refreshToolPath(undefined, undefined, { home, shell })).toEqual([]);
    expect(process.env.PATH).toBe('/usr/bin');
  });
});
