import * as vscode from 'vscode';
import { AidlcHarness, detectHostHarness } from './variants';

/**
 * How Studio finds the AI-DLC install in a project. It mirrors core's
 * `harnessIdentity` / `discoverProjectHarnesses`
 * (awslabs/aidlc-workflows `core/tools/aidlc-runtime-paths.ts`, identical from
 * 2.10.0 to today), which `aidlc doctor` and `aidlc` itself use:
 *  - each engine dir (`.kiro`, `.aidlc`, ...) holds `tools/data/aidlc-stamp.json`
 *    (written once at install, authoritative) and/or `tools/data/harness.json`
 *    (mutable plugin-selection data);
 *  - the stamp wins when present; the harness is its `distribution`, and its
 *    `harnessDir` must equal the folder name;
 *  - only this metadata tells harnesses sharing a folder apart: kiro-ide vs
 *    kiro in `.kiro`, copilot vs opencode in `.aidlc`.
 * Studio supports kiro-ide, kiro and copilot; other distributions are ignored.
 */

/**
 * What Studio still needs per harness. `engineDir` is only a default for a
 * project with nothing installed yet (a detected install reports its own);
 * `skillPath` is a last-resort signal for projects that predate the metadata.
 */
export const HARNESS_LAYOUTS: Record<AidlcHarness, { engineDir: string; skillPath: string }> = {
  'kiro-ide': { engineDir: '.kiro', skillPath: '.kiro/skills/aidlc/SKILL.md' },
  kiro: { engineDir: '.kiro', skillPath: '.kiro/skills/aidlc/SKILL.md' },
  copilot: { engineDir: '.aidlc', skillPath: '.github/skills/aidlc/SKILL.md' },
};

/** Core's precedence when a project carries several engine dirs. */
const HARNESS_PRECEDENCE = ['.claude', '.kiro', '.codex', '.cursor', '.aidlc'];

/** Core's release version id pattern for the stamp's `frameworkVersion`. */
const FRAMEWORK_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-preview\.\d{8}\.[1-9]\d*)?$/;

/** Workspace-relative memory dir every install writes into the workspace shell. */
export const WORKSPACE_MEMORY_DIR = 'aidlc/spaces/default/memory';

export interface InstalledHarness {
  harness: AidlcHarness;
  /** Workspace-relative engine dir holding `tools/`, `hooks/` and `agents/`. */
  engineDir: string;
  /** Display name from `harness.json` (e.g. "GitHub Copilot"), when recorded. */
  productName: string | null;
  /** The stamp's `frameworkVersion`, when the project has a stamp. */
  frameworkVersion: string | null;
}

export interface WorkspaceInstall {
  /** The `aidlc/` workspace shell is present too. */
  configured: boolean;
  install: InstalledHarness | null;
}

/** Narrow an untrusted value to a harness Studio supports, else null. */
export function parseHarnessName(value: unknown): AidlcHarness | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(HARNESS_LAYOUTS, value)
    ? (value as AidlcHarness)
    : null;
}

/** Human label for a harness: its recorded product name, else its id. */
export function harnessDisplayName(install: Pick<InstalledHarness, 'harness' | 'productName'>): string {
  return install.productName ?? install.harness;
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

/** undefined = file absent; null = present but not a JSON object. */
async function readRecord(workspaceUri: vscode.Uri, relPath: string): Promise<Record<string, unknown> | null | undefined> {
  let text: string;
  try {
    text = Buffer.from(await vscode.workspace.fs.readFile(uriOf(workspaceUri, relPath))).toString('utf-8');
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

interface Identity { distribution: string; legacy: boolean; frameworkVersion: string | null }

/** Core's harnessIdentity (non-strict) for one engine dir. Never throws. */
async function harnessIdentity(workspaceUri: vscode.Uri, engineDir: string): Promise<Identity | null> {
  const stamp = await readRecord(workspaceUri, `${engineDir}/tools/data/aidlc-stamp.json`);
  const marker = stamp !== undefined ? stamp : await readRecord(workspaceUri, `${engineDir}/tools/data/harness.json`);
  if (!marker || marker.harnessDir !== engineDir) { return null; }
  // Releases before projection stamps shipped only harnessDir + rulesSubdir.
  const legacy = stamp === undefined && marker.schemaVersion === undefined;
  const distribution = legacy ? engineDir.slice(1) : marker.distribution;
  if ((!legacy && marker.schemaVersion !== 1)
    || typeof distribution !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(distribution)) {
    return null;
  }
  const frameworkVersion = marker.frameworkVersion;
  if (stamp !== undefined && (typeof frameworkVersion !== 'string' || !FRAMEWORK_VERSION.test(frameworkVersion))) {
    return null;
  }
  return { distribution, legacy, frameworkVersion: typeof frameworkVersion === 'string' ? frameworkVersion : null };
}

/** The harness owning `engineDir` when only the layout is known: the host's if it uses that dir. */
function layoutHarness(engineDir: string, host: AidlcHarness): AidlcHarness {
  if (HARNESS_LAYOUTS[host].engineDir === engineDir) { return host; }
  return (Object.keys(HARNESS_LAYOUTS) as AidlcHarness[]).find((h) => HARNESS_LAYOUTS[h].engineDir === engineDir)!;
}

/**
 * The AI-DLC install in this workspace, or null. Engine dirs are probed in
 * core's precedence; among supported installs the host IDE's harness wins,
 * then the first found (core's choice). A legacy marker (no schemaVersion)
 * only proves the layout, so its harness is resolved from the folder. With no
 * metadata at all, the `/aidlc` skill of a known layout is the last resort.
 * Never throws.
 */
export async function detectInstall(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<InstalledHarness | null> {
  const engineDirs = [...new Set(Object.values(HARNESS_LAYOUTS).map((l) => l.engineDir))]
    .sort((a, b) => HARNESS_PRECEDENCE.indexOf(a) - HARNESS_PRECEDENCE.indexOf(b));

  const found: InstalledHarness[] = [];
  for (const engineDir of engineDirs) {
    const id = await harnessIdentity(workspaceUri, engineDir);
    if (!id) { continue; }
    const harness = id.legacy ? layoutHarness(engineDir, host) : parseHarnessName(id.distribution);
    if (!harness || HARNESS_LAYOUTS[harness].engineDir !== engineDir) { continue; }
    const descriptor = await readRecord(workspaceUri, `${engineDir}/tools/data/harness.json`);
    const productName = typeof descriptor?.productName === 'string' ? descriptor.productName : null;
    found.push({ harness, engineDir, productName, frameworkVersion: id.frameworkVersion });
  }
  if (found.length > 0) {
    return found.find((f) => f.harness === host) ?? found[0];
  }

  const ordered = [host, ...(Object.keys(HARNESS_LAYOUTS) as AidlcHarness[])];
  for (const harness of ordered) {
    if (await exists(workspaceUri, HARNESS_LAYOUTS[harness].skillPath)) {
      return { harness: layoutHarness(HARNESS_LAYOUTS[harness].engineDir, host), engineDir: HARNESS_LAYOUTS[harness].engineDir, productName: null, frameworkVersion: null };
    }
  }
  return null;
}

/**
 * One detection for callers that need both "is this project set up?" and
 * "with which harness?": configured = an install plus the workspace shell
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

/** The harness id of the install in this workspace, or null. */
export async function detectInstalledHarness(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<AidlcHarness | null> {
  return (await detectInstall(workspaceUri, host))?.harness ?? null;
}

/** True when AI-DLC is installed and the workspace shell is present. */
export async function isAidlcInstalledInWorkspace(workspaceUri: vscode.Uri): Promise<boolean> {
  return (await detectWorkspaceInstall(workspaceUri)).configured;
}

/**
 * The install's engine dir (`.kiro` or `.aidlc`); the host IDE's harness
 * default when nothing is installed yet.
 */
export async function resolveEngineDir(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<string> {
  return (await detectInstall(workspaceUri, host))?.engineDir ?? HARNESS_LAYOUTS[host].engineDir;
}
