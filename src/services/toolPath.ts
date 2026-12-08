import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Keeps the `aidlc` / `bun` install folders on PATH without restarting the
 * IDE.
 *
 * The IDE reads PATH once, when the app starts; "Reload Window" restarts the
 * extension host with that same environment. So after a first install, the
 * binaries stay invisible until the whole app is quit. Studio therefore
 * re-reads the PATH the installers persisted, on every activation and after
 * an install:
 *  - macOS / Linux: the installers (aidlc, bun, Git, Python, Homebrew, ...)
 *    write `export PATH=...` lines to the shell profile (~/.zshenv,
 *    ~/.bashrc, ~/.bash_profile, ~/.profile). Studio asks the user's login
 *    shell for its PATH, as VS Code does at startup, and keeps only the
 *    folders that hold one of the tools AI-DLC runs (AIDLC_TOOL_NAMES), not
 *    the whole shell PATH;
 *  - Windows: the installers write the user / machine PATH in the registry,
 *    which Studio reads back;
 *  - the known aidlc / bun folders are a fallback when that fails.
 * Missing entries are added
 *  - to this extension host's `process.env.PATH`, which Studio's commands
 *    (and other extensions in the same host) inherit;
 *  - to new integrated terminals, through the extension's
 *    EnvironmentVariableCollection.
 * Entries are only ever APPENDED when missing, so nothing already on PATH is
 * shadowed. Pure helpers take the platform explicitly so tests are
 * deterministic on every OS.
 */

/** User-level folders the AI-DLC and bun installers put their binaries in. */
export function knownToolBinDirs(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv
): string[] {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local');
    return [
      path.win32.join(localAppData, 'aidlc', 'bin'),
      path.win32.join(home, '.aidlc', 'bin'),
      path.win32.join(home, '.bun', 'bin'),
    ];
  }
  return [
    path.posix.join(home, '.local', 'bin'),
    path.posix.join(home, '.aidlc', 'bin'),
    path.posix.join(home, '.bun', 'bin'),
  ];
}

/**
 * The tools AI-DLC and its installers put on PATH, and Studio or the AI-DLC
 * hooks then run. A folder from the login shell's PATH is only added when it
 * holds one of them.
 */
export const AIDLC_TOOL_NAMES: readonly string[] = ['aidlc', 'bun', 'git', 'python3', 'python'];

/**
 * The login-shell PATH entries to add: absolute folders that hold one of
 * `toolNames`. A relative entry (`.`, `bin`) would resolve against whatever
 * folder a command runs in, so it is never taken. Order kept.
 */
export function toolFolders(
  entries: string[],
  toolNames: readonly string[] = AIDLC_TOOL_NAMES,
  exists: (file: string) => boolean = fs.existsSync
): string[] {
  return entries.filter(
    (dir) => path.posix.isAbsolute(dir) && toolNames.some((name) => exists(path.posix.join(dir, name)))
  );
}

/** The value of a `reg query ... /v Path` line, or null. */
export function parseRegQueryPath(stdout: string): string | null {
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(stdout);
  return m ? m[1] : null;
}

/** Expand `%VAR%` references the way Windows does (case-insensitive names). */
export function expandWindowsEnv(value: string, env: NodeJS.ProcessEnv): string {
  const lookup = new Map(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]));
  return value.replace(/%([^%]+)%/g, (whole, name: string) => lookup.get(name.toLowerCase()) ?? whole);
}

function normalizeEntry(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim().replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
}

/** Candidates absent from `current` (order kept, duplicates and empties dropped). */
export function missingPathEntries(
  current: string,
  candidates: string[],
  platform: NodeJS.Platform
): string[] {
  const delimiter = platform === 'win32' ? ';' : ':';
  const seen = new Set(current.split(delimiter).filter(Boolean).map((e) => normalizeEntry(e, platform)));
  const missing: string[] = [];
  for (const c of candidates) {
    const key = normalizeEntry(c, platform);
    if (!key || seen.has(key)) { continue; }
    seen.add(key);
    missing.push(c.trim());
  }
  return missing;
}

const SHELL_PATH_MARK = '__AIDLC_STUDIO_PATH__';

/** The PATH printed between the resolver's markers, or null. */
export function parseShellPathOutput(stdout: string): string | null {
  const start = stdout.indexOf(SHELL_PATH_MARK);
  const end = stdout.lastIndexOf(SHELL_PATH_MARK);
  if (start < 0 || end <= start) { return null; }
  try {
    const value: unknown = JSON.parse(stdout.slice(start + SHELL_PATH_MARK.length, end));
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * macOS / Linux: the PATH of a fresh interactive login shell, i.e. with every
 * profile change the installers made. The shell runs the IDE's own Node
 * runtime (`ELECTRON_RUN_AS_NODE`) to print PATH, so the output is the same
 * for bash, zsh, fish, ... Null on failure or timeout. Never throws.
 */
export function resolveLoginShellPath(
  shell: string,
  timeoutMs = 10000,
  nodePath: string = process.execPath
): Promise<string | null> {
  const script = `${shellQuote(nodePath)} -p ${shellQuote(
    `"${SHELL_PATH_MARK}" + JSON.stringify(process.env.PATH ?? "") + "${SHELL_PATH_MARK}"`
  )}`;
  return new Promise((resolve) => {
    execFile(
      shell,
      ['-i', '-l', '-c', script],
      {
        timeout: timeoutMs,
        // Same switches VS Code sets when it resolves the shell environment.
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', VSCODE_RESOLVING_ENVIRONMENT: '1' },
        maxBuffer: 1024 * 1024,
      },
      (_err, stdout) => resolve(parseShellPathOutput(String(stdout ?? '')))
    );
  });
}

function regQuery(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', 'Path'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : parseRegQueryPath(stdout));
    });
  });
}

/**
 * Windows only: the persisted machine + user PATH entries, expanded. That is
 * where the installers record Git, Python, bun and aidlc. Never throws.
 */
async function windowsPersistedPathEntries(env: NodeJS.ProcessEnv): Promise<string[]> {
  const values = await Promise.all([
    regQuery('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
    regQuery('HKCU\\Environment'),
  ]);
  return values
    .filter((v): v is string => v !== null)
    .flatMap((v) => expandWindowsEnv(v, env).split(';'));
}

/** Folders added in this extension host, so later calls keep them in the terminal collection. */
const addedThisSession: string[] = [];

/**
 * Append the missing tool folders to this extension host's PATH and to new
 * integrated terminals. Call on activation and after an install. Returns the
 * folders added by this call. Never throws.
 */
export async function refreshToolPath(
  context?: vscode.ExtensionContext,
  log?: (line: string) => void,
  opts: { home?: string; shell?: string } = {}
): Promise<string[]> {
  const home = opts.home ?? os.homedir();
  const platform = process.platform;
  const delimiter = platform === 'win32' ? ';' : ':';
  try {
    const candidates: string[] = [];
    if (platform === 'win32') {
      candidates.push(...(await windowsPersistedPathEntries(process.env)));
    } else {
      const shell = opts.shell ?? process.env.SHELL ?? os.userInfo().shell ?? '/bin/sh';
      const shellPath = await resolveLoginShellPath(shell);
      if (shellPath === null) {
        log?.(`Could not read the PATH of the login shell (${shell}); using the known install folders only.`);
      } else {
        candidates.push(...toolFolders(shellPath.split(delimiter)));
      }
    }
    candidates.push(...knownToolBinDirs(platform, home, process.env).filter((d) => fs.existsSync(d)));
    const added = missingPathEntries(process.env.PATH ?? '', candidates, platform);
    if (added.length > 0) {
      const current = process.env.PATH ?? '';
      process.env.PATH = [current, ...added].filter(Boolean).join(delimiter);
      addedThisSession.push(...added);
      log?.(`Added to PATH for this window (no IDE restart needed): ${added.join(delimiter)}`);
    }
    if (context) {
      const collection = context.environmentVariableCollection;
      collection.clear();
      if (addedThisSession.length > 0) {
        collection.description = 'Adds the PATH entries (AI-DLC, bun and their prerequisites) installed since this IDE was started.';
        collection.append('PATH', delimiter + addedThisSession.join(delimiter));
      }
    }
    return added;
  } catch (e) {
    log?.(`Could not refresh PATH: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}
