import * as vscode from 'vscode';
import { AidlcHarness, detectHostHarness } from './variants';

/**
 * Where each harness puts AI-DLC's files in a project, per the core harness
 * manifests (awslabs/aidlc-workflows `harness/<name>/manifest.ts`, unchanged
 * since 2.10.0):
 *  - kiro-ide / kiro: engine and skills under `.kiro/`.
 *  - copilot: engine under `.aidlc/` (tools/, hooks/, agents/), while the
 *    skills Copilot discovers live under `.github/skills/`.
 * The workspace shell (`aidlc/`) is the same for every harness.
 */
export interface HarnessLayout {
  /** Workspace-relative engine dir holding `tools/`, `hooks/` and `agents/`. */
  engineDir: string;
  /** Workspace-relative path of the `/aidlc` orchestrator skill. */
  skillPath: string;
}

export const HARNESS_LAYOUTS: Record<AidlcHarness, HarnessLayout> = {
  'kiro-ide': { engineDir: '.kiro', skillPath: '.kiro/skills/aidlc/SKILL.md' },
  kiro: { engineDir: '.kiro', skillPath: '.kiro/skills/aidlc/SKILL.md' },
  copilot: { engineDir: '.aidlc', skillPath: '.github/skills/aidlc/SKILL.md' },
};

/** Workspace-relative memory dir every install writes into the workspace shell. */
export const WORKSPACE_MEMORY_DIR = 'aidlc/spaces/default/memory';

/**
 * Harnesses to probe for an existing install, the host IDE's own harness
 * first so a project carrying several installs resolves to the one this IDE
 * runs. Harnesses sharing a layout (kiro / kiro-ide) are probed once.
 */
export function harnessProbeOrder(host: AidlcHarness): AidlcHarness[] {
  const ordered: AidlcHarness[] = [
    host,
    ...(Object.keys(HARNESS_LAYOUTS) as AidlcHarness[]).filter((h) => h !== host),
  ];
  const seen = new Set<string>();
  return ordered.filter((h) => {
    const skill = HARNESS_LAYOUTS[h].skillPath;
    if (seen.has(skill)) { return false; }
    seen.add(skill);
    return true;
  });
}

async function exists(workspaceUri: vscode.Uri, relPath: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(workspaceUri, ...relPath.split('/')));
    return true;
  } catch {
    return false;
  }
}

/**
 * The harness AI-DLC is installed with in this workspace, detected from the
 * `/aidlc` skill on disk, or null when none is installed. Never throws.
 */
export async function detectInstalledHarness(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<AidlcHarness | null> {
  for (const harness of harnessProbeOrder(host)) {
    if (await exists(workspaceUri, HARNESS_LAYOUTS[harness].skillPath)) {
      return harness;
    }
  }
  return null;
}

/**
 * True when AI-DLC is installed in this workspace with any supported harness:
 * the harness's `/aidlc` skill plus the workspace shell memory dir. Never
 * throws.
 */
export async function isAidlcInstalledInWorkspace(workspaceUri: vscode.Uri): Promise<boolean> {
  if ((await detectInstalledHarness(workspaceUri)) === null) { return false; }
  return exists(workspaceUri, WORKSPACE_MEMORY_DIR);
}

/**
 * The workspace-relative engine dir (`.kiro` or `.aidlc`) of the installed
 * harness; the host IDE's harness layout when nothing is installed yet.
 */
export async function resolveEngineDir(
  workspaceUri: vscode.Uri,
  host: AidlcHarness = detectHostHarness()
): Promise<string> {
  const installed = await detectInstalledHarness(workspaceUri, host);
  return HARNESS_LAYOUTS[installed ?? host].engineDir;
}
