import * as vscode from 'vscode';
import { AidlcHarness, detectHostHarness } from './variants';

/**
 * Where the AI-DLC installs live in a project (it can hold several harnesses,
 * one per engine dir). Studio needs the engine dir it reads (`.kiro` or
 * `.aidlc`, the host IDE's first), a name to show, and the recorded harness
 * id, to tell whether this editor's harness is installed and to refresh each
 * harness by name (see RuleLoader.configureProject).
 *
 * An engine dir is installed when `aidlc config` wrote its metadata there:
 * `tools/data/aidlc-stamp.json` and/or `tools/data/harness.json`.
 */

/**
 * Each supported harness's engine dir: the folders to probe, and the default
 * for a project with nothing installed yet.
 */
export const HARNESS_ENGINE_DIRS: Record<AidlcHarness, string> = {
  'kiro-ide': '.kiro',
  kiro: '.kiro',
  copilot: '.aidlc',
};

/** Workspace-relative memory dir every install writes into the workspace shell. */
export const WORKSPACE_MEMORY_DIR = 'aidlc/spaces/default/memory';

export interface InstalledHarness {
  /** Workspace-relative engine dir holding `tools/`, `hooks/` and `agents/`. */
  engineDir: string;
  /**
   * Recorded harness id (`distribution`: "copilot", "kiro-ide", "kiro", ...)
   * from `aidlc-stamp.json`, else `harness.json`; null when neither records one.
   */
  harness: string | null;
  /** Display name from `harness.json` (e.g. "GitHub Copilot"), when recorded. */
  productName: string | null;
}

export interface WorkspaceInstall {
  /** The `aidlc/` workspace shell is present too. */
  configured: boolean;
  /** The install Studio reads: the first of `installs`. */
  install: InstalledHarness | null;
  /** Every install in the project (a project can hold several harnesses), the host IDE's dir first. */
  installs: InstalledHarness[];
}

/** Human label for an install: its recorded product name, else its engine dir. */
export function harnessDisplayName(install: InstalledHarness): string {
  return install.productName ?? install.engineDir;
}

/** Human label for every install of a project, e.g. "GitHub Copilot and Kiro IDE". */
export function installsDisplayName(installs: readonly InstalledHarness[]): string {
  return installs.map(harnessDisplayName).join(' and ');
}

/**
 * Whether the install is the host IDE's harness: by its recorded id, else
 * (no id recorded) by its engine dir.
 */
export function installMatchesHost(install: InstalledHarness, host: AidlcHarness = detectHostHarness()): boolean {
  return install.harness !== null ? install.harness === host : install.engineDir === HARNESS_ENGINE_DIRS[host];
}

/**
 * The harnesses that could be set up beside `installs`, one per engine dir
 * none of them holds: `preferred` for its own dir, else the first of
 * `supported` using that dir. A harness is never offered for a taken dir,
 * where `aidlc config` would switch the installed harness in place instead
 * of adding one (e.g. Kiro IDE over Kiro CLI V2, both in `.kiro`).
 */
export function harnessesForFreeEngineDirs(
  supported: readonly AidlcHarness[],
  installs: readonly Pick<InstalledHarness, 'engineDir'>[],
  preferred?: AidlcHarness
): AidlcHarness[] {
  const taken = new Set(installs.map((install) => install.engineDir));
  const picked = new Map<string, AidlcHarness>();
  const ordered = preferred && supported.includes(preferred) ? [preferred, ...supported] : supported;
  for (const harness of ordered) {
    const dir = HARNESS_ENGINE_DIRS[harness];
    if (!taken.has(dir) && !picked.has(dir)) { picked.set(dir, harness); }
  }
  return [...picked.values()];
}

/** Whether `harness`'s engine dir is free in this project (see harnessesForFreeEngineDirs). */
export function engineDirIsFree(harness: AidlcHarness, installs: readonly Pick<InstalledHarness, 'engineDir'>[]): boolean {
  return !installs.some((install) => install.engineDir === HARNESS_ENGINE_DIRS[harness]);
}

function uriOf(workspaceUri: vscode.Uri, relPath: string): vscode.Uri {
  return vscode.Uri.joinPath(workspaceUri, ...relPath.split('/'));
}

async function exists(workspaceUri: vscode.Uri, relPath: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uriOf(workspaceUri, relPath));
    return true;
  } catch {
    return false;
  }
}

/** An engine dir's `tools/data/<file>`: undefined when absent, null when not a JSON object. */
async function readData(
  workspaceUri: vscode.Uri,
  engineDir: string,
  file: string
): Promise<Record<string, unknown> | null | undefined> {
  let text: string;
  try {
    text = Buffer.from(await vscode.workspace.fs.readFile(uriOf(workspaceUri, `${engineDir}/tools/data/${file}`)))
      .toString('utf-8');
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringField(data: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = data?.[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Every AI-DLC install in this workspace (a project can hold several
 * harnesses, one per engine dir): each engine dir holding install metadata,
 * the host IDE's dir first. Never throws.
 */
export async function detectInstalls(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<InstalledHarness[]> {
  const engineDirs = [...new Set([HARNESS_ENGINE_DIRS[host], ...Object.values(HARNESS_ENGINE_DIRS)])];
  const installs: InstalledHarness[] = [];
  for (const engineDir of engineDirs) {
    const stamp = await readData(workspaceUri, engineDir, 'aidlc-stamp.json');
    const descriptor = await readData(workspaceUri, engineDir, 'harness.json');
    if (stamp === undefined && descriptor === undefined) { continue; }
    installs.push({
      engineDir,
      harness: stringField(stamp, 'distribution') ?? stringField(descriptor, 'distribution'),
      productName: stringField(descriptor, 'productName'),
    });
  }
  return installs;
}

/** The install Studio reads, or null: the first of detectInstalls. Never throws. */
export async function detectInstall(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<InstalledHarness | null> {
  return (await detectInstalls(workspaceUri, host))[0] ?? null;
}

/**
 * One detection for callers that need both "is this project set up?" and
 * "where is it installed?": configured = an install plus the workspace shell
 * memory dir. Never throws.
 */
export async function detectWorkspaceInstall(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<WorkspaceInstall> {
  const installs = await detectInstalls(workspaceUri, host);
  const install = installs[0] ?? null;
  const configured = install !== null && (await exists(workspaceUri, WORKSPACE_MEMORY_DIR));
  return { configured, install, installs };
}

/**
 * The install's engine dir (`.kiro` or `.aidlc`); the host IDE's harness
 * default when nothing is installed yet.
 */
export async function resolveEngineDir(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<string> {
  return (await detectInstall(workspaceUri, host))?.engineDir ?? HARNESS_ENGINE_DIRS[host];
}
