import * as vscode from 'vscode';
import { resolveEngineDir } from './harnessLayout';

/**
 * Reads the per-repo AIDLC framework-rules version from the workspace's
 * `<engineDir>/tools/aidlc-version.ts` (`.kiro/` for Kiro, `.aidlc/` for
 * copilot), whose single source of truth is the hand-edited constant:
 *
 *   export const AIDLC_VERSION = "2.5.67";
 *
 * This is the version of the framework rules configured IN this repo, which is
 * a different question from which CLI the user has installed globally. The two
 * can legitimately differ.
 *
 * READ-ONLY: the file is parsed as TEXT (never imported or executed) so the
 * extension never runs the framework's TS. The pure parser below has no
 * `vscode` dependency and is unit-tested in isolation; the thin fs wrapper
 * wires it to the workspace filesystem and never throws.
 */

/** Engine-dir-relative path to the repo's version constant file. */
export const REPO_VERSION_FILE_RELPATH = 'tools/aidlc-version.ts';

/**
 * Parse the `AIDLC_VERSION` constant out of the given file text. Tolerant of
 * single or double quotes and extra whitespace around the `=`. Returns the
 * version string, or null when the export is absent or malformed. Pure — never
 * throws, no I/O.
 */
export function parseRepoAidlcVersion(fileText: string): string | null {
  if (!fileText) { return null; }
  const match = fileText.match(/AIDLC_VERSION\s*=\s*["']([^"']+)["']/);
  return match ? match[1] : null;
}

/**
 * Read and parse the repo's `<engineDir>/tools/aidlc-version.ts` for the
 * installed harness (pass `engineDir` when the caller already detected it).
 * Returns the version string, or null when the file is absent or
 * unparseable. Never throws.
 */
export async function readRepoAidlcVersion(
  workspaceUri: vscode.Uri,
  engineDir?: string
): Promise<string | null> {
  try {
    engineDir ??= await resolveEngineDir(workspaceUri);
    const fileUri = vscode.Uri.joinPath(
      workspaceUri, engineDir, ...REPO_VERSION_FILE_RELPATH.split('/')
    );
    const content = await vscode.workspace.fs.readFile(fileUri);
    return parseRepoAidlcVersion(Buffer.from(content).toString('utf-8'));
  } catch {
    return null;
  }
}
