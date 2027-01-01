import * as vscode from 'vscode';
import { resolveEngineDir } from './harnessLayout';
import { exec } from 'child_process';
import * as fs from 'fs';
import { detectCliPresence } from './cliPresence';
import { aidlcBinaryCandidates } from './installCommands';
import { promisify } from 'util';
import { WorkflowState, Intent } from '../types';
import { StateParser } from './stateParser';

const execAsync = promisify(exec);

/**
 * Quotes one shell argument (intent slugs are plain names, but never trust that).
 * cmd.exe has no backslash escape, so a Windows path keeps its backslashes and
 * a quote is doubled.
 */
const quoteArg = (value: string, platform: NodeJS.Platform = process.platform) =>
  platform === 'win32'
    ? `"${value.replace(/"/g, '""')}"`
    : `"${value.replace(/(["\\$`])/g, '\\$1')}"`;

/**
 * The command that switches to intent `slug`. An installed `aidlc` CLI runs it
 * itself (`aidlc engine intent switch`, core 2.10 and later), so no bun is
 * needed; the CLI is called by its install path when one exists, so a PATH
 * that lacks it still works. Without a CLI (a copied AI-DLC), the workspace's
 * bun tool runs it.
 */
export async function intentSwitchCommand(
  workspaceUri: vscode.Uri,
  slug: string,
  deps: {
    cliPresent?: () => Promise<boolean>;
    fileExists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
    home?: string;
  } = {}
): Promise<string> {
  const cliPresent = deps.cliPresent ?? (async () => (await detectCliPresence()).present);
  const platform = deps.platform ?? process.platform;
  const quote = (value: string) => quoteArg(value, platform);
  if (await cliPresent()) {
    const fileExists = deps.fileExists ?? fs.existsSync;
    const home = deps.home ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
    const bin = aidlcBinaryCandidates(platform, home).find((candidate) => fileExists(candidate));
    return `${bin ? quote(bin) : 'aidlc'} engine intent switch ${quote(slug)}`;
  }
  const engineDir = await resolveEngineDir(workspaceUri);
  const toolPath = vscode.Uri.joinPath(workspaceUri, engineDir, 'tools', 'aidlc-utility.ts').fsPath;
  return `bun ${quote(toolPath)} intent ${quote(slug)}`;
}

export interface ValidationResult {
  valid: boolean;
  missingArtifacts: string[];
}

/**
 * StateManager is STATELESS — every call reads fresh from the framework's
 * files on disk. No caching, no local state, no writes. The framework
 * files are always the single source of truth.
 */
export class StateManager {
  private parser: StateParser;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.parser = new StateParser();
  }

  /**
   * Always reads fresh from disk. No cache.
   */
  async getCurrentState(): Promise<WorkflowState | null> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return null;
    }

    const stateUri = await this.parser.findActiveState(workspaceFolder.uri);
    if (!stateUri) {
      return null;
    }

    return this.parser.parseStateFile(stateUri);
  }

  /**
   * List intents from the real intents.json file. Always fresh.
   */
  async listIntents(): Promise<Intent[]> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return [];
    }

    return this.parser.parseIntentsJson(workspaceFolder.uri);
  }

  /**
   * Switch to a different intent using the framework's own command:
   *  - with an installed `aidlc` CLI: `aidlc engine intent switch <slug>`
   *    (core 2.10 and later), which needs no bun;
   *  - without one (a copied AI-DLC): `bun <engineDir>/tools/aidlc-utility.ts intent <slug>`.
   */
  async switchToIntent(intent: Intent): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      throw new Error('No workspace folder');
    }

    const slug = intent.label;
    const command = await intentSwitchCommand(workspaceFolder.uri, slug);

    try {
      await execAsync(command, {
        cwd: workspaceFolder.uri.fsPath,
        timeout: 15000,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Framework intent switch failed: ${msg}`, { cause: error });
    }

    // No local state to update — next getCurrentState() reads fresh from disk
  }

  async validateCompletedArtifacts(_state: WorkflowState): Promise<ValidationResult> {
    return { valid: true, missingArtifacts: [] };
  }

  // These are kept for interface compatibility but are no-ops now
  setCurrentState(_state: WorkflowState): void { /* no-op — always reads from disk */ }
  invalidateCache(): void { /* no-op — there is no cache */ }
}
