import { describe, expect, it } from 'vitest';
import { parseDoctorOutput } from './doctorParser';
import {
  lastDoctorResult,
  onDoctorResult,
  publishDoctorResult,
  splitDoctorResult,
  summarizeDoctorHealth,
} from './doctorStatus';

function result(checks: unknown[], exitCode: number) {
  return parseDoctorOutput(
    JSON.stringify({ schemaVersion: 1, ok: exitCode === 0, message: 'm', data: { checks } }),
    '',
    exitCode
  );
}

describe('summarizeDoctorHealth', () => {
  it('reports passing checks', () => {
    expect(summarizeDoctorHealth(result([{ pass: true, label: 'a' }, { pass: true, label: 'b' }], 0)))
      .toEqual({ state: 'pass', description: 'Passing (2 checks)' });
  });

  it('reports warnings on a passing run', () => {
    expect(summarizeDoctorHealth(result([
      { pass: true, label: 'a' },
      { pass: false, severity: 'warn', label: 'w' },
    ], 0))).toEqual({ state: 'warn', description: 'Passing, 1 warning' });
  });

  it('reports failures and warnings', () => {
    expect(summarizeDoctorHealth(result([
      { pass: false, label: 'f1' },
      { pass: false, label: 'f2' },
      { pass: false, severity: 'warn', label: 'w' },
    ], 1))).toEqual({ state: 'fail', description: '2 failed, 1 warning' });
  });

  it('treats a nonzero exit without parsed failures as failing', () => {
    expect(summarizeDoctorHealth(parseDoctorOutput('garbage', '', 1)))
      .toEqual({ state: 'fail', description: 'doctor failed' });
  });
});

describe('doctor result store', () => {
  it('keeps the last result and notifies listeners until disposed', () => {
    const seen: number[] = [];
    const sub = onDoctorResult((r) => seen.push(r.checks.length));
    const first = result([{ pass: true, label: 'a' }], 0);
    publishDoctorResult(first);
    sub.dispose();
    publishDoctorResult(result([], 0));
    expect(seen).toEqual([1]);
    expect(lastDoctorResult()?.checks).toHaveLength(0);
  });
});

describe('splitDoctorResult', () => {
  it('keeps every check in the workspace when doctor names no section', () => {
    const r = result([{ pass: false, label: 'f' }, { pass: true, label: 'a' }], 1);
    const split = splitDoctorResult(r);
    expect(split.machine).toBeNull();
    expect(split.workspace).toBe(r);
  });

  it('puts machine checks apart, and a machine failure does not fail the workspace', () => {
    const split = splitDoctorResult(result([
      { pass: false, label: 'Runtime hook PATH', section: 'machine' },
      { pass: true, label: 'Installed runtime', section: 'machine' },
      { pass: true, label: 'Hooks enabled', section: 'project' },
      { pass: false, severity: 'warn', label: 'Stage graph', section: 'framework' },
    ], 1));
    expect(split.machine?.checks.map((c) => c.message)).toEqual(['Runtime hook PATH', 'Installed runtime']);
    expect(summarizeDoctorHealth(split.machine!)).toEqual({ state: 'fail', description: '1 failed' });
    expect(split.workspace.checks.map((c) => c.message)).toEqual(['Hooks enabled', 'Stage graph']);
    expect(summarizeDoctorHealth(split.workspace)).toEqual({ state: 'warn', description: 'Passing, 1 warning' });
  });

  it('a failed run with no failing machine check fails the workspace', () => {
    const split = splitDoctorResult(result([
      { pass: true, label: 'Installed runtime', section: 'machine' },
      { pass: true, label: 'Hooks enabled', section: 'project' },
    ], 1));
    expect(split.machine?.passed).toBe(true);
    expect(split.workspace.passed).toBe(false);
  });
});
