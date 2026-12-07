import * as vscode from 'vscode';
import { AidlcHarness, detectHostHarness } from './variants';

/**
 * Where the AI-DLC install lives in a project. Studio needs the engine dir it
 * reads (`.kiro` or `.aidlc`), a name to show, and the recorded harness id,
 * only to warn when the project is not set up for this editor's harness.
 * Reconfiguring is left to the CLI: `aidlc config` without `--harness` keeps
 * the project's own (see RuleLoader.configureProject).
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
  install: InstalledHarness | null;
}

/** Human label for an install: its recorded product name, else its engine dir. */
export function harnessDisplayName(install: InstalledHarness): string {
  return install.productName ?? install.engineDir;
}

/**
 * Whether the install is the host IDE's harness: by its recorded id, else
 * (no id recorded) by its engine dir.
 */
export function installMatchesHost(install: InstalledHarness, host: AidlcHarness = detectHostHarness()): boolean {
  return install.harness !== null ? install.harness === host : install.engineDir === HARNESS_ENGINE_DIRS[host];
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
 * The AI-DLC install in this workspace, or null: the first engine dir holding
 * install metadata, the host IDE's dir first. Never throws.
 */
export async function detectInstall(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<InstalledHarness | null> {
  const engineDirs = [...new Set([HARNESS_ENGINE_DIRS[host], ...Object.values(HARNESS_ENGINE_DIRS)])];
  for (const engineDir of engineDirs) {
    const stamp = await readData(workspaceUri, engineDir, 'aidlc-stamp.json');
    const descriptor = await readData(workspaceUri, engineDir, 'harness.json');
    if (stamp === undefined && descriptor === undefined) { continue; }
    return {
      engineDir,
      harness: stringField(stamp, 'distribution') ?? stringField(descriptor, 'distribution'),
      productName: stringField(descriptor, 'productName'),
    };
  }
  return null;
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
  const install = await detectInstall(workspaceUri, host);
  const configured = install !== null && (await exists(workspaceUri, WORKSPACE_MEMORY_DIR));
  return { configured, install };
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
