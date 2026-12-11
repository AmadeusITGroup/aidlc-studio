import { describe, expect, it, vi } from 'vitest';
import { join } from 'path';

vi.mock('vscode', () => {
  const uri = (p: string) => ({ path: p, fsPath: p });
  return {
    Uri: {
      file: uri,
      joinPath: (base: { fsPath: string }, ...parts: string[]) => uri(join(base.fsPath, ...parts)),
    },
    workspace: { workspaceFolders: [] },
  };
});

vi.mock('./harnessLayout', () => ({ resolveEngineDir: async () => '.kiro' }));
vi.mock('./cliPresence', () => ({ detectCliPresence: async () => ({ present: false }) }));

import { intentSwitchCommand } from './stateManager';

const ws = { path: '/ws', fsPath: '/ws' } as unknown as import('vscode').Uri;

describe('intentSwitchCommand', () => {
  it('with an installed CLI: runs `aidlc engine intent switch` by its install path, no bun', async () => {
    const command = await intentSwitchCommand(ws, 'auth-service', {
      cliPresent: async () => true,
      fileExists: (p) => p === '/home/u/.local/bin/aidlc',
      platform: 'linux',
      home: '/home/u',
    });
    expect(command).toBe('"/home/u/.local/bin/aidlc" engine intent switch "auth-service"');
    expect(command).not.toContain('bun');
  });

  it('with a CLI found only on PATH: runs bare `aidlc`', async () => {
    const command = await intentSwitchCommand(ws, 'auth-service', {
      cliPresent: async () => true,
      fileExists: () => false,
      platform: 'darwin',
      home: '/Users/u',
    });
    expect(command).toBe('aidlc engine intent switch "auth-service"');
  });

  it('without a CLI (a copied AI-DLC): runs the workspace bun tool', async () => {
    const command = await intentSwitchCommand(ws, 'auth-service', { cliPresent: async () => false });
    expect(command).toBe(`bun "${join('/ws', '.kiro', 'tools', 'aidlc-utility.ts')}" intent "auth-service"`);
  });

  it('quotes a slug so it cannot run another command', async () => {
    const command = await intentSwitchCommand(ws, 'x"; rm -rf ~; "', {
      cliPresent: async () => true,
      fileExists: () => false,
      platform: 'linux',
    });
    expect(command).toBe('aidlc engine intent switch "x\\"; rm -rf ~; \\""');
  });

  it('on Windows: keeps the backslashes of the install path and doubles a quote for cmd.exe', async () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    delete process.env.LOCALAPPDATA;
    try {
      const bin = 'C:\\Users\\u\\AppData\\Local\\aidlc\\bin\\aidlc.exe';
      const command = await intentSwitchCommand(ws, 'x" & calc & "', {
        cliPresent: async () => true,
        fileExists: (p) => p === bin,
        platform: 'win32',
        home: 'C:\\Users\\u',
      });
      expect(command).toBe(`"${bin}" engine intent switch "x"" & calc & """`);
    } finally {
      if (originalLocalAppData !== undefined) {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });
});
