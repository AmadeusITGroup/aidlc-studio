import * as vscode from 'vscode';
import { resolveEngineDir } from './harnessLayout';

/**
 * Reads the AIDLC framework version installed in THIS workspace.
 *
 * Sources, in order (all under the installed harness's engine dir, `.kiro/` for
 * Kiro, `.aidlc/` for copilot):
 *
 *  1. `tools/data/aidlc-stamp.json` → `frameworkVersion`. Written by the
 *     installer (`aidlc config`) on every install and refresh, so it is the
 *     version that is actually installed.
 *  2. `tools/data/aidlc-manifest.json` → `frameworkVersion`. Shipped with the
 *     same install; used when the stamp is missing.
 *  3. `tools/aidlc-version.ts` → the `AIDLC_VERSION` constant. The only record
 *     in older (2.5-line) installs, which have no stamp or manifest. A workspace
 *     upgraded from 2.5 can keep a stale copy of this file (for example
 *     "2.5.67" next to a 2.10.0 stamp), which is why it is the last resort.
 *
 * This is the version of the framework configured IN this repo, which is a
 * different question from which CLI the user has installed globally. The two
 * can legitimately differ.
 *
 * READ-ONLY: files are parsed as TEXT (never imported or executed) so the
 * extension never runs the framework's TS. The pure parsers below have no
 * `vscode` dependency and are unit-tested in isolation; the thin fs wrapper
 * wires them to the workspace filesystem and never throws.
 */

/** Engine-dir-relative path to the legacy version constant file. */
export const REPO_VERSION_FILE_RELPATH = 'tools/aidlc-version.ts';

/** Engine-dir-relative paths of the install metadata that records `frameworkVersion`, in priority order. */
export const FRAMEWORK_VERSION_JSON_RELPATHS = ['tools/data/aidlc-stamp.json', 'tools/data/aidlc-manifest.json'];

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
 * Parse `frameworkVersion` out of an install-metadata JSON file
 * (`aidlc-stamp.json` / `aidlc-manifest.json`). Returns null for invalid JSON,
 * a missing field, or a value without an `x.y.z` version. Pure — never throws.
 */
export function parseFrameworkVersionJson(fileText: string): string | null {
  if (!fileText) { return null; }
  try {
    const parsed: unknown = JSON.parse(fileText);
    if (!parsed || typeof parsed !== 'object') { return null; }
    const value = (parsed as { frameworkVersion?: unknown }).frameworkVersion;
    if (typeof value !== 'string') { return null; }
    const trimmed = value.trim();
    return /\d+\.\d+\.\d+/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

/** Where a workspace framework version was read from. */
export interface RepoFrameworkVersion {
  version: string;
  /** Engine-dir-relative path of the file it came from. */
  source: string;
}

/**
 * Read the workspace's installed framework version and where it came from, for
 * the installed harness (pass `engineDir` when the caller already detected it).
 * Returns null when no source has a readable version. Never throws.
 */
export async function readRepoFrameworkVersion(
  workspaceUri: vscode.Uri,
  engineDir?: string
): Promise<RepoFrameworkVersion | null> {
  try {
    engineDir ??= await resolveEngineDir(workspaceUri);
  } catch {
    return null;
  }
  const read = async (relPath: string): Promise<string | null> => {
    try {
      const uri = vscode.Uri.joinPath(workspaceUri, engineDir as string, ...relPath.split('/'));
      return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf-8');
    } catch {
      return null;
    }
  };
  for (const relPath of FRAMEWORK_VERSION_JSON_RELPATHS) {
    const version = parseFrameworkVersionJson((await read(relPath)) ?? '');
    if (version) { return { version, source: relPath }; }
  }
  const legacy = parseRepoAidlcVersion((await read(REPO_VERSION_FILE_RELPATH)) ?? '');
  return legacy ? { version: legacy, source: REPO_VERSION_FILE_RELPATH } : null;
}

/**
 * The workspace's installed framework version string (see
 * readRepoFrameworkVersion for the sources), or null when none is readable.
 * Never throws.
 */
export async function readRepoAidlcVersion(
  workspaceUri: vscode.Uri,
  engineDir?: string
): Promise<string | null> {
  return (await readRepoFrameworkVersion(workspaceUri, engineDir))?.version ?? null;
}
