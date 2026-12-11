import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { watchInstallerTerminal } from './installerWatch';

type Listener<T> = (value: T) => void;

/** A minimal event: `fire` calls every listener still subscribed. */
function event<T>() {
  const listeners = new Set<Listener<T>>();
  const subscribe = (listener: Listener<T>) => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  return { subscribe, fire: (value: T) => listeners.forEach((l) => l(value)), count: () => listeners.size };
}

const terminal = (name: string) => ({ name }) as vscode.Terminal;
const INSTALLER = 'AIDLC Installer';

let terminals: vscode.Terminal[];
let opened: ReturnType<typeof event<vscode.Terminal>>;
let closed: ReturnType<typeof event<vscode.Terminal>>;
let ended: ReturnType<typeof event<{ terminal: vscode.Terminal }>>;
let binary: boolean;
let calls: number;

function watch(opts: { shellIntegration?: boolean } = {}) {
  const window = {
    get terminals() { return terminals; },
    onDidOpenTerminal: opened.subscribe,
    onDidCloseTerminal: closed.subscribe,
    ...(opts.shellIntegration === false ? {} : { onDidEndTerminalShellExecution: ended.subscribe }),
  } as unknown as Parameters<typeof watchInstallerTerminal>[0]['window'];
  return watchInstallerTerminal({
    window,
    terminalName: INSTALLER,
    binaryPresent: () => binary,
    onInstalled: () => { calls++; },
    intervalMs: 1000,
  });
}

/** Open a terminal: listed in window.terminals, then announced. */
function open(name: string): vscode.Terminal {
  const t = terminal(name);
  terminals.push(t);
  opened.fire(t);
  return t;
}

function close(t: vscode.Terminal): void {
  terminals = terminals.filter((x) => x !== t);
  closed.fire(t);
}

beforeEach(() => {
  vi.useFakeTimers();
  terminals = [];
  opened = event();
  closed = event();
  ended = event();
  binary = false;
  calls = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('watchInstallerTerminal', () => {
  it('reports the install as soon as the aidlc binary appears, with the terminal still open', () => {
    watch();
    open(INSTALLER);
    vi.advanceTimersByTime(3000);
    expect(calls).toBe(0);
    binary = true;
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
    // Once only: polling stops when the binary is there.
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(1);
  });

  it('reports each command that ends in the installer terminal (shell integration)', () => {
    watch();
    const t = open(INSTALLER);
    ended.fire({ terminal: t });
    ended.fire({ terminal: t });
    expect(calls).toBe(2);
  });

  it('reports when the installer terminal closes, and stops polling', () => {
    watch();
    const t = open(INSTALLER);
    close(t);
    expect(calls).toBe(1);
    binary = true;
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(1);
  });

  it('ignores other terminals', () => {
    watch();
    const other = open('bash');
    ended.fire({ terminal: other });
    close(other);
    binary = true;
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(0);
  });

  it('does not poll when the binary is already installed (a reinstall is seen when it ends)', () => {
    binary = true;
    watch();
    const t = open(INSTALLER);
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(0);
    ended.fire({ terminal: t });
    expect(calls).toBe(1);
  });

  it('watches an installer terminal that was open before activation', () => {
    terminals.push(terminal(INSTALLER));
    watch();
    binary = true;
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
  });

  it('works on hosts without shell integration events', () => {
    watch({ shellIntegration: false });
    open(INSTALLER);
    binary = true;
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
  });

  it('dispose stops everything', () => {
    const watcher = watch();
    open(INSTALLER);
    watcher.dispose();
    expect(opened.count() + closed.count() + ended.count()).toBe(0);
    binary = true;
    vi.advanceTimersByTime(10_000);
    expect(calls).toBe(0);
  });
});
