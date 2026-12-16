import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnCalls: { command: string; options: { shell?: unknown } }[] = [];

vi.mock('vscode', () => ({}));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (command: string, options: { shell?: unknown }) => {
      spawnCalls.push({ command, options });
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  };
});

import { Shell } from './shell';

const out = { appendLine: () => undefined } as unknown as import('vscode').OutputChannel;
const command = `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://x/install.ps1'))) -Yes"`;

describe('Shell.runStreaming', () => {
  afterEach(() => { spawnCalls.length = 0; vi.restoreAllMocks(); });

  it('on Windows: hands the command line to cmd.exe as is, quotes included', async () => {
    vi.spyOn(Shell, 'isWindows', 'get').mockReturnValue(true);
    await Shell.runStreaming(command, out);
    expect(spawnCalls).toEqual([{ command, options: expect.objectContaining({ shell: true }) }]);
  });

  it('on Unix: runs the command line with /bin/sh', async () => {
    vi.spyOn(Shell, 'isWindows', 'get').mockReturnValue(false);
    await Shell.runStreaming('curl -fsSL https://x/install.sh | sh', out);
    expect(spawnCalls).toEqual([{ command: 'curl -fsSL https://x/install.sh | sh', options: expect.objectContaining({ shell: '/bin/sh' }) }]);
  });
});
