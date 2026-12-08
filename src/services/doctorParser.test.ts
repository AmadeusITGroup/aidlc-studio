import { describe, expect, it } from 'vitest';
import {
  doctorRejectedJsonFlag,
  extractDoctorEnvelope,
  formatDoctorChecks,
  parseDoctorOutput,
  parseDoctorText,
} from './doctorParser';
import { doctorReportsInteractiveOnlyPath } from './installCommands';

function envelope(checks: unknown[], ok = true): string {
  return JSON.stringify({
    schemaVersion: 1,
    ok,
    code: ok ? 0 : 1,
    status: ok ? 'ok' : 'failed',
    message: 'summary line',
    data: { checks },
  });
}

describe('parseDoctorOutput (JSON envelope)', () => {
  it('parses a passing run', () => {
    const r = parseDoctorOutput(envelope([
      { pass: true, label: 'Hooks enabled' },
      { pass: true, label: 'Transaction staging', fix: 'not shown for passing checks' },
    ]), '', 0);
    expect(r.structured).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.checks).toHaveLength(2);
    expect(r.checks.every((c) => c.passed && c.severity === 'ok' && !c.fix)).toBe(true);
    expect(r.failures).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.summary).toBe('summary line');
  });

  it('separates warnings from failures and keeps fixes', () => {
    const r = parseDoctorOutput(envelope([
      { pass: false, severity: 'warn', label: 'Update: cache absent', fix: 'run update --check' },
      { pass: false, label: 'settings.json present', fix: 'restore settings.json' },
      { pass: true, label: 'ok check' },
    ], false), '', 1);
    expect(r.passed).toBe(false);
    expect(r.warnings).toEqual(['Update: cache absent — fix: run update --check']);
    expect(r.failures).toEqual(['settings.json present — fix: restore settings.json']);
    expect(r.checks.map((c) => c.severity)).toEqual(['warn', 'fail', 'ok']);
  });

  it('keeps the section doctor names for a check, and ignores an unknown one', () => {
    const r = parseDoctorOutput(envelope([
      { pass: true, label: 'Installed runtime', section: 'machine' },
      { pass: true, label: 'Hooks enabled', section: 'project' },
      { pass: true, label: 'Stage graph', section: 'framework' },
      { pass: true, label: 'Other', section: 'elsewhere' },
      { pass: true, label: 'None' },
    ]), '', 0);
    expect(r.checks.map((c) => c.section)).toEqual(['machine', 'project', 'framework', undefined, undefined]);
  });

  it('uses the exit code for passed, not the envelope ok flag', () => {
    expect(parseDoctorOutput(envelope([], true), '', 2).passed).toBe(false);
  });

  it('tolerates log lines around the JSON', () => {
    const out = `note: something\n${envelope([{ pass: true, label: 'x' }])}\n`;
    expect(parseDoctorOutput(out, '', 0).structured).toBe(true);
  });

  it('preserves raw stdout and stderr for classifiers', () => {
    const out = envelope([
      { pass: false, severity: 'warn', label: 'aidlc resolves only through the interactive PATH at /x' },
    ]);
    const r = parseDoctorOutput(out, 'stderr text', 0);
    expect(r.raw).toContain('stderr text');
    expect(doctorReportsInteractiveOnlyPath(r.raw)).toBe(true);
  });

  it('ignores JSON that is not a doctor envelope', () => {
    expect(extractDoctorEnvelope('{"foo":1}')).toBeUndefined();
    expect(extractDoctorEnvelope('{not json')).toBeUndefined();
    expect(extractDoctorEnvelope(JSON.stringify({ schemaVersion: 1, data: { checks: [{ label: 1 }] } })))
      .toBeUndefined();
  });
});

describe('parseDoctorOutput (text fallback)', () => {
  it('parses ok/warn/fail rows with fix lines', () => {
    const out = [
      'AI-DLC doctor',
      '',
      'Machine',
      '  warn  Update: update cache is absent',
      '        fix: run update --check',
      '  ok    2 checks passed',
      'Project',
      '  fail  settings.json present',
      '        fix: restore settings.json',
    ].join('\n');
    const r = parseDoctorOutput(out, '', 1);
    expect(r.structured).toBe(false);
    expect(r.warnings).toEqual(['Update: update cache is absent — fix: run update --check']);
    expect(r.failures).toEqual(['settings.json present — fix: restore settings.json']);
    expect(r.checks.filter((c) => c.passed)).toHaveLength(1);
  });

  it('still understands the legacy glyph rows', () => {
    const checks = parseDoctorText('✓ bun found\n✗ hooks missing\n⚠ old version\nERROR broken\nWARNING meh');
    expect(checks.map((c) => c.severity)).toEqual(['ok', 'fail', 'warn', 'fail', 'warn']);
    expect(checks[1].message).toBe('hooks missing');
  });

  it('does not treat prose as checks', () => {
    expect(parseDoctorText('AI-DLC doctor\nokay then\nfailing words')).toEqual([]);
  });
});

describe('doctorRejectedJsonFlag', () => {
  it('detects an unknown --json flag error', () => {
    expect(doctorRejectedJsonFlag('', 'Error: unknown option --json', 2)).toBe(true);
    expect(doctorRejectedJsonFlag('', '--json is not supported', 1)).toBe(true);
  });

  it('is false for successful or structured runs', () => {
    expect(doctorRejectedJsonFlag('', 'unknown option --json', 0)).toBe(false);
    expect(doctorRejectedJsonFlag(envelope([], false), 'unknown option --json', 1)).toBe(false);
    expect(doctorRejectedJsonFlag('fail  something', '', 1)).toBe(false);
  });
});

describe('formatDoctorChecks', () => {
  it('renders rows with fix lines and the summary', () => {
    const r = parseDoctorOutput(envelope([
      { pass: true, label: 'good' },
      { pass: false, label: 'bad', fix: 'do it' },
    ], false), '', 1);
    expect(formatDoctorChecks(r)).toEqual([
      '  ok    good',
      '  fail  bad',
      '        fix: do it',
      'summary line',
    ]);
  });
});
