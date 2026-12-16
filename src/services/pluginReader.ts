import * as vscode from 'vscode';
import { resolveEngineDir } from './harnessLayout';

/**
 * Reads which AI-DLC plugins are composed into the workspace, from the
 * framework's compiled data directory `<engineDir>/tools/data/` of the
 * installed harness (`.kiro/` for Kiro, `.aidlc/` for GitHub Copilot; see
 * harnessLayout).
 *
 * The framework leaves per-plugin evidence files there when it composes a
 * plugin into the install:
 *
 *   plugin-compose-<name>.json   composition stamp: { name, version }
 *   plugin-owned-<name>.json     ownership ledger: { name, files: [...] }
 *   plugin-contrib-<name>.json   fragments the plugin adds to existing stages,
 *                                keyed by stage slug
 *   plugin-files-<name>.json     knowledge files the plugin ships
 *   stage-graph.json             stage nodes carry `plugin: <name>` when a
 *                                plugin owns the stage
 *   harness.json                 optional `plugins: [...]` selection
 *   aidlc-manifest.json          the framework's list of files it shipped,
 *                                plus its `frameworkVersion`
 *
 * A plugin is listed when ANY of these mention it. Only the composition stamp
 * carries a version; the other files only prove the plugin is present. A plugin is BUNDLED when the framework's own manifest
 * lists one of its evidence files, meaning the framework release shipped it;
 * otherwise it was installed into the workspace separately.
 *
 * READ-ONLY: files are read and JSON-parsed, never executed or written. The
 * pure `buildPluginInventory` below has no I/O and is unit-tested in isolation;
 * the thin fs wrapper `readInstalledPlugins` never throws.
 */

/** Engine-dir-relative path to the framework's compiled data directory. */
export const PLUGIN_DATA_DIR_RELPATH = 'tools/data';

/** Framework plugin keys: lower-case, start with a letter, letters/digits/hyphens. */
const PLUGIN_KEY = /^[a-z][a-z0-9-]*$/;

/** Evidence file name → (kind, plugin key). */
const EVIDENCE_FILE = /^plugin-(compose|owned|contrib|files)-([a-z][a-z0-9-]*)\.json$/;

export interface PluginInfo {
  /** Plugin key as the framework records it. */
  name: string;
  /** Version from the composition stamp, or null when no stamp records one. */
  version: string | null;
  /**
   * Whether harness.json's `plugins` selection includes this plugin. null when
   * the install records no explicit selection.
   */
  selected: boolean | null;
  /** True when the framework release shipped this plugin (listed in aidlc-manifest.json). */
  bundled: boolean;
}

export interface PluginInventory {
  /** All plugins, bundled and installed, sorted by name. */
  plugins: PluginInfo[];
  /** `frameworkVersion` from aidlc-manifest.json, or null when absent. */
  frameworkVersion: string | null;
}

export interface FrameworkManifest {
  frameworkVersion: string | null;
  /** Workspace-relative paths of the files the framework shipped. */
  shippedFiles: Set<string>;
}

export interface PluginInventoryInput {
  /** Evidence file name (e.g. `plugin-compose-x.json`) → raw file text. */
  evidenceFiles: Record<string, string>;
  /** Raw text of stage-graph.json, or null when absent. */
  stageGraph: string | null;
  /** Raw text of harness.json, or null when absent. */
  harness: string | null;
  /** Raw text of aidlc-manifest.json, or null/omitted when absent. */
  manifest?: string | null;
  /**
   * Workspace-relative engine dir the files were read from (e.g. `.kiro`).
   * The manifest lists shipped files by workspace-relative path, so this is
   * needed to match them; without it no plugin is marked bundled.
   */
  engineDir?: string;
}

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || !raw.trim()) { return null; }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether an evidence file belongs to the key it is filed under. Compose and
 * owned files name it in `name`, files in `plugin`; contrib files are keyed
 * by stage slug and carry no name. A file that names another key is ignored.
 */
function claimsKey(kind: string, parsed: Record<string, unknown>, key: string): boolean {
  const field = kind === 'files' ? 'plugin' : kind === 'contrib' ? null : 'name';
  return field === null || !(field in parsed) || parsed[field] === key;
}

/**
 * Parse harness.json's explicit `plugins` selection. Returns null when the key
 * is absent or not an array (the framework treats that as "no selection
 * recorded").
 */
export function parsePluginSelection(raw: string | null): Set<string> | null {
  const parsed = parseJson(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) { return null; }
  return new Set(parsed.plugins.filter((v): v is string => typeof v === 'string'));
}

/**
 * Parse aidlc-manifest.json: the framework version and the set of files it
 * shipped (the keys of `files`). Never throws; absent data yields an empty set.
 */
export function parseFrameworkManifest(raw: string | null | undefined): FrameworkManifest {
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) { return { frameworkVersion: null, shippedFiles: new Set() }; }
  const version = typeof parsed.frameworkVersion === 'string' && parsed.frameworkVersion.trim()
    ? parsed.frameworkVersion.trim()
    : null;
  const shippedFiles = new Set(isRecord(parsed.files) ? Object.keys(parsed.files) : []);
  return { frameworkVersion: version, shippedFiles };
}

/**
 * Build the plugin inventory from raw evidence text. Pure: no I/O, never
 * throws. Malformed files are ignored rather than failing the whole inventory.
 * Plugins are sorted by name.
 */
export function buildPluginInventory(input: PluginInventoryInput): PluginInventory {
  const manifest = parseFrameworkManifest(input.manifest);
  const plugins = new Map<string, PluginInfo>();

  const entry = (name: string): PluginInfo => {
    let info = plugins.get(name);
    if (!info) {
      info = { name, version: null, selected: null, bundled: false };
      plugins.set(name, info);
    }
    return info;
  };

  for (const [fileName, text] of Object.entries(input.evidenceFiles)) {
    const match = fileName.match(EVIDENCE_FILE);
    if (!match) { continue; }
    const [, kind, key] = match;
    const parsed = parseJson(text);
    if (!isRecord(parsed) || !claimsKey(kind, parsed, key)) { continue; }

    const info = entry(key);
    if (kind === 'compose' && typeof parsed.version === 'string' && parsed.version.trim()) {
      info.version = parsed.version.trim();
    }
    if (input.engineDir && manifest.shippedFiles.has(`${input.engineDir}/${PLUGIN_DATA_DIR_RELPATH}/${fileName}`)) {
      info.bundled = true;
    }
  }

  // A plugin that owns a stage is listed even without an evidence file.
  const graph = parseJson(input.stageGraph);
  if (Array.isArray(graph)) {
    for (const node of graph) {
      if (isRecord(node) && typeof node.plugin === 'string' && PLUGIN_KEY.test(node.plugin)) {
        entry(node.plugin);
      }
    }
  }

  const selection = parsePluginSelection(input.harness);
  for (const info of plugins.values()) {
    info.selected = selection ? selection.has(info.name) : null;
  }
  return {
    plugins: [...plugins.values()].sort((a, b) => a.name.localeCompare(b.name)),
    frameworkVersion: manifest.frameworkVersion,
  };
}

async function readText(uri: vscode.Uri): Promise<string | null> {
  try {
    return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf-8');
  } catch {
    return null;
  }
}

/**
 * Read the plugin inventory for a workspace, from the installed harness's
 * engine dir (pass `engineDir` when the caller already detected it). Returns
 * null when the framework's data directory is absent (AI-DLC not set up
 * here), or an empty plugin list when it exists but no plugin is composed.
 * Never throws.
 */
export async function readInstalledPlugins(
  workspaceUri: vscode.Uri,
  engineDir?: string
): Promise<PluginInventory | null> {
  let dir: string;
  try {
    dir = engineDir ?? await resolveEngineDir(workspaceUri);
  } catch {
    return null;
  }
  const dataDir = vscode.Uri.joinPath(workspaceUri, dir, ...PLUGIN_DATA_DIR_RELPATH.split('/'));

  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(dataDir);
  } catch {
    return null;
  }

  const evidenceNames = entries
    .filter(([name, type]) => (type & vscode.FileType.File) !== 0 && EVIDENCE_FILE.test(name))
    .map(([name]) => name);

  const evidenceFiles: Record<string, string> = {};
  await Promise.all(
    evidenceNames.map(async (name) => {
      const text = await readText(vscode.Uri.joinPath(dataDir, name));
      if (text !== null) { evidenceFiles[name] = text; }
    })
  );

  const [stageGraph, harness, manifest] = await Promise.all([
    readText(vscode.Uri.joinPath(dataDir, 'stage-graph.json')),
    readText(vscode.Uri.joinPath(dataDir, 'harness.json')),
    readText(vscode.Uri.joinPath(dataDir, 'aidlc-manifest.json')),
  ]);

  return buildPluginInventory({ evidenceFiles, stageGraph, harness, manifest, engineDir: dir });
}
