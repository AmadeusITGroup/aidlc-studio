import { describe, expect, it } from 'vitest';
import { parseDoctorOutput } from './doctorParser';
import {
  lastDoctorResult,
  onDoctorResult,
  publishDoctorResult,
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
