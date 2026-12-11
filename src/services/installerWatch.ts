import type * as vscode from 'vscode';

/**
 * The installer runs in its own terminal, which users often leave open once
 * it is done. Studio must not wait for that terminal to close to see what it
 * installed (new PATH entries, the `aidlc` binary), so `onInstalled` is
 * called, while an installer terminal is open:
 *  - each time a command in it ends (shell integration, when the host has it);
 *  - once, as soon as the `aidlc` binary appears (checked every `intervalMs`);
 *  - when it closes.
 */
export interface InstallerWatchDeps {
  window: Pick<typeof vscode.window, 'terminals' | 'onDidOpenTerminal' | 'onDidCloseTerminal'> & {
    /** VS Code 1.93+; absent on older hosts. */
    onDidEndTerminalShellExecution?: typeof vscode.window.onDidEndTerminalShellExecution;
  };
  terminalName: string;
  /** True when the `aidlc` binary is installed on this machine. */
  binaryPresent: () => boolean;
  onInstalled: () => void;
  intervalMs?: number;
}

export function watchInstallerTerminal(deps: InstallerWatchDeps): vscode.Disposable {
  const { window, terminalName, binaryPresent, onInstalled } = deps;
  const isInstaller = (terminal: vscode.Terminal) => terminal.name === terminalName;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopPolling = () => {
    if (timer !== undefined) { clearInterval(timer); timer = undefined; }
  };
  const startPolling = () => {
    // A reinstall over an existing binary is seen when its command ends or its terminal closes.
    if (timer !== undefined || binaryPresent()) { return; }
    timer = setInterval(() => {
      if (binaryPresent()) { stopPolling(); onInstalled(); }
    }, deps.intervalMs ?? 3000);
  };

  const subscriptions: vscode.Disposable[] = [
    window.onDidOpenTerminal((terminal) => { if (isInstaller(terminal)) { startPolling(); } }),
    window.onDidCloseTerminal((terminal) => {
      if (!isInstaller(terminal)) { return; }
      if (!window.terminals.some(isInstaller)) { stopPolling(); }
      onInstalled();
    }),
  ];
  if (typeof window.onDidEndTerminalShellExecution === 'function') {
    subscriptions.push(window.onDidEndTerminalShellExecution((event) => {
      if (isInstaller(event.terminal)) { onInstalled(); }
    }));
  }
  // An installer terminal restored with the window, or opened before activation.
  if (window.terminals.some(isInstaller)) { startPolling(); }

  return {
    dispose: () => {
      stopPolling();
      for (const subscription of subscriptions) { subscription.dispose(); }
    },
  };
}
