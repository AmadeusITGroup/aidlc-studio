import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- Controllable test doubles the mocks read from ---
let bunInstalled: boolean;
// Modes AidlcCli.doctor was called with.
const doctorModes: string[] = [];
// Times BunInstaller.check ran.
const bunChecks = { count: 0 };
// Messages passed to vscode.window.showErrorMessage / showWarningMessage / showInformationMessage.
const errors: string[] = [];
const warnings: string[] = [];
const infos: string[] = [];
let doctorResult: { passed: boolean; checks: Array<{ passed: boolean }>; failures: string[]; warnings: string[] };

vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  workspace: {
    workspaceFolders: [{ uri: { path: '/ws', fsPath: '/ws' } }],
  },
  window: {
    showErrorMessage: async (msg: string) => { errors.push(msg); return undefined; },
    showWarningMessage: async (msg: string) => { warnings.push(msg); return undefined; },
    showInformationMessage: async (msg: string) => { infos.push(msg); return undefined; },
    withProgress: async (_opts: unknown, task: () => Promise<unknown>) => task(),
  },
}));

vi.mock('../services/aidlcCli', () => ({
  AidlcCli: class {
    async doctor(mode: string) {
      doctorModes.push(mode);
      return doctorResult;
    }
  },
}));

vi.mock('../services/bunInstaller', () => ({
  BunInstaller: class {
    async check() { bunChecks.count++; return { installed: bunInstalled, version: bunInstalled ? '1.0.0' : null }; }
    async install() { return true; }
  },
}));

import type * as vscodeTypes from 'vscode';
import { DoctorCommand } from './doctor';
import type { RuleLoader } from '../services/ruleLoader';
import type { DoctorMode } from '../services/variants';

const output = { show: () => undefined, appendLine: () => undefined } as unknown as vscodeTypes.OutputChannel;
const loaderWith = (doctorMode: DoctorMode) => ({ variant: { doctorMode } }) as unknown as RuleLoader;

beforeEach(() => {
  bunInstalled = false;
  doctorModes.length = 0;
  bunChecks.count = 0;
  errors.length = 0;
  warnings.length = 0;
  infos.length = 0;
  doctorResult = { passed: true, checks: [], failures: [], warnings: [] };
});

describe('DoctorCommand', () => {
  it("runs `aidlc doctor` in 'native' mode without requiring bun", async () => {
    await new DoctorCommand(loaderWith('native'), output).execute();
    expect(doctorModes).toEqual(['native']);
    expect(bunChecks.count).toBe(0);
    expect(errors).toEqual([]);
  });

  it("requires bun in 'bun-tool' mode", async () => {
    await new DoctorCommand(loaderWith('bun-tool'), output).execute();
    expect(bunChecks.count).toBe(1);
    expect(doctorModes).toEqual([]);
    expect(errors).toEqual(['bun is required to run /aidlc --doctor. Install it first.']);
  });

  it("runs the Bun tool in 'bun-tool' mode when bun is present", async () => {
    bunInstalled = true;
    await new DoctorCommand(loaderWith('bun-tool'), output).execute();
    expect(doctorModes).toEqual(['bun-tool']);
    expect(errors).toEqual([]);
  });

  it('surfaces warnings in a warning toast when doctor passes with warnings', async () => {
    doctorResult = {
      passed: true,
      checks: [{ passed: true }, { passed: true }],
      failures: [],
      warnings: ['Stage graph is stale'],
    };
    await new DoctorCommand(loaderWith('native'), output).execute();
    expect(warnings).toEqual([
      'AIDLC doctor: 2 check(s) passed with 1 warning(s). See output for details.',
    ]);
    expect(infos).toEqual([]);
  });
});
