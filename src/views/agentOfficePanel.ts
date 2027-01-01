import * as vscode from 'vscode';
import { resolveEngineDir } from '../services/harnessLayout';
import { deriveSnapshot, parseAuditEvents, parseStateFile, StageDef } from '../services/agentActivity';
import { agentOfficeScript, agentOfficeStyles } from './agentOfficeWebview';

/**
 * Agent Office: live, read-only "virtual office" view of the AIDLC agents.
 * Reads the active intent's audit shards and state file plus the compiled stage graph.
 * Never writes framework state.
 */
export class AgentOfficePanel {
  public static currentPanel: AgentOfficePanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private refreshTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private ready = false;
  private refreshing = false;
  private pending = false;
  /** Pointer + mtimes of everything we read; a change means the view is stale. */
  private signature = '';

  private constructor(panel: vscode.WebviewPanel) {
    this.panel = panel;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg: { command?: string }) => {
      if (msg.command === 'ready') { this.ready = true; this.signature = ''; void this.refresh(); }
      else if (msg.command === 'refresh') { this.signature = ''; void this.refresh(); }
    }, null, this.disposables);
    this.panel.onDidChangeViewState((e) => { if (e.webviewPanel.visible) { void this.refresh(); } }, null, this.disposables);

    const wf = vscode.workspace.workspaceFolders?.[0];
    if (wf) {
      // Fast path: react to framework writes immediately.
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(wf, '{aidlc/active-space,aidlc/spaces/**}')
      );
      const schedule = (): void => this.scheduleRefresh();
      watcher.onDidChange(schedule, null, this.disposables);
      watcher.onDidCreate(schedule, null, this.disposables);
      watcher.onDidDelete(schedule, null, this.disposables);
      this.disposables.push(watcher);
      // Safety net: watchers can miss events (network drives, ignored folders, pointer rewrites).
      // refresh() is a no-op unless a pointer or file mtime actually changed.
      this.pollTimer = setInterval(() => { if (this.panel.visible) { void this.refresh(); } }, 2500);
    }
  }

  static show(context: vscode.ExtensionContext): void {
    const column = vscode.ViewColumn.One;
    if (AgentOfficePanel.currentPanel) {
      AgentOfficePanel.currentPanel.panel.reveal(column);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'amadeus-aidlc.agentOffice', 'Agent Office', column,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [context.extensionUri] }
    );
    AgentOfficePanel.currentPanel = new AgentOfficePanel(panel);
    panel.webview.html = AgentOfficePanel.buildHtml(panel.webview);
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
    this.refreshTimer = setTimeout(() => { void this.refresh(); }, 250);
  }

  async refresh(): Promise<void> {
    if (!this.ready) { return; }
    if (this.refreshing) { this.pending = true; return; }
    this.refreshing = true;
    try {
      await this.doRefresh();
    } finally {
      this.refreshing = false;
      if (this.pending) { this.pending = false; void this.refresh(); }
    }
  }

  private async doRefresh(): Promise<void> {
    const post = (msg: unknown): void => { void this.panel.webview.postMessage(msg); };
    const wf = vscode.workspace.workspaceFolders?.[0];
    if (!wf) { this.signature = 'none'; post({ type: 'empty', reason: 'No workspace open.' }); return; }
    try {
      const intentDir = await resolveActiveIntentDir(wf.uri);
      if (!intentDir) {
        if (this.signature !== 'no-intent') {
          this.signature = 'no-intent';
          post({ type: 'empty', reason: 'No AIDLC intent found. Start a workflow with /aidlc.' });
        }
        return;
      }
      const engineDir = await resolveEngineDir(wf.uri);
      const stateUri = vscode.Uri.joinPath(intentDir, 'aidlc-state.md');
      const graphUri = vscode.Uri.joinPath(wf.uri, engineDir, 'tools', 'data', 'stage-graph.json');
      const shards = await listAuditShards(intentDir);

      const sig = [intentDir.toString(), ...(await Promise.all([stateUri, graphUri, ...shards].map(mtimeKey)))].join('|');
      if (sig === this.signature) { return; }
      this.signature = sig;

      const [stateText, graphText, ...shardTexts] = await Promise.all([
        readOptional(stateUri), readOptional(graphUri), ...shards.map(readOptional),
      ]);
      const snapshot = deriveSnapshot(
        parseAuditEvents(shardTexts.join('\n---\n')),
        parseStageGraph(graphText),
        parseStateFile(stateText),
      );
      post({ type: 'snapshot', intent: intentDir.path.split('/').pop() ?? '', snapshot });
    } catch (e) {
      this.signature = '';
      post({ type: 'empty', reason: `Could not read AIDLC data: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  private static buildHtml(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Agent Office</title><style>${agentOfficeStyles}</style></head><body>
<div class="top"><b>Agent Office</b><span class="pill live" id="live">live</span>
<span class="pill" id="intent">no intent</span><span class="pill" id="phase"></span>
<div class="prog" id="prog"></div><span class="pill" id="last" title="Time since the framework last recorded activity"></span>
<span class="pill" id="clock" title="Time since the workflow started">--:--</span>
<button id="refresh" title="Re-read the AIDLC files">Refresh</button></div>
<div id="banner" class="banner" hidden></div>
<div class="main"><div class="stage"><svg id="svg" preserveAspectRatio="xMidYMid meet"></svg>
<div id="empty" class="empty" hidden></div></div>
<div class="feed"><h4>Activity</h4><div id="log"></div></div></div>
<script nonce="${nonce}">${agentOfficeScript}</script></body></html>`;
  }

  private dispose(): void {
    AgentOfficePanel.currentPanel = undefined;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
    if (this.pollTimer) { clearInterval(this.pollTimer); }
    this.panel.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

function parseStageGraph(text: string): StageDef[] {
  if (!text) { return []; }
  try {
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw)) { return []; }
    return raw
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && typeof (s as { slug?: unknown }).slug === 'string')
      .map((s) => ({
        slug: String(s.slug),
        number: String(s.number ?? ''),
        name: String(s.name ?? s.slug),
        phase: String(s.phase ?? ''),
        lead_agent: String(s.lead_agent ?? ''),
        support_agents: Array.isArray(s.support_agents) ? s.support_agents.map(String) : [],
      }));
  } catch {
    return [];
  }
}

async function readOptional(uri: vscode.Uri): Promise<string> {
  try {
    return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf-8');
  } catch {
    return '';
  }
}

async function mtimeKey(uri: vscode.Uri): Promise<string> {
  try {
    const s = await vscode.workspace.fs.stat(uri);
    return `${s.mtime}:${s.size}`;
  } catch {
    return '-';
  }
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try { await vscode.workspace.fs.stat(uri); return true; } catch { return false; }
}

/**
 * Mirrors the framework's own resolution (aidlc-lib `activeIntent`): the `aidlc/active-space`
 * cursor (default "default"), then that space's `active-intent` cursor when it names a record
 * with an `aidlc-state.md`, then the only record. As a last resort, the newest record.
 */
async function resolveActiveIntentDir(workspaceUri: vscode.Uri): Promise<vscode.Uri | null> {
  let space = (await readOptional(vscode.Uri.joinPath(workspaceUri, 'aidlc', 'active-space'))).trim();
  if (!space) { space = 'default'; }
  const intentsDir = vscode.Uri.joinPath(workspaceUri, 'aidlc', 'spaces', space, 'intents');
  const active = (await readOptional(vscode.Uri.joinPath(intentsDir, 'active-intent'))).trim();
  if (active) {
    const dir = vscode.Uri.joinPath(intentsDir, active);
    if (await exists(vscode.Uri.joinPath(dir, 'aidlc-state.md'))) { return dir; }
  }
  try {
    const entries = await vscode.workspace.fs.readDirectory(intentsDir);
    const records: string[] = [];
    for (const [name, type] of entries) {
      if (type === vscode.FileType.Directory && !name.startsWith('.') &&
          await exists(vscode.Uri.joinPath(intentsDir, name, 'aidlc-state.md'))) {
        records.push(name);
      }
    }
    records.sort().reverse();
    return records.length ? vscode.Uri.joinPath(intentsDir, records[0]) : null;
  } catch {
    return null;
  }
}

async function listAuditShards(intentDir: vscode.Uri): Promise<vscode.Uri[]> {
  const auditDir = vscode.Uri.joinPath(intentDir, 'audit');
  try {
    const files = await vscode.workspace.fs.readDirectory(auditDir);
    return files
      .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.md'))
      .map(([name]) => name).sort()
      .map((name) => vscode.Uri.joinPath(auditDir, name));
  } catch {
    return [];
  }
}
