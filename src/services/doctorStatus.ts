import { DoctorCheck, DoctorResult } from './doctorParser';

/**
 * Last doctor result of this window, shared so views (e.g. the System view's
 * Health row) reflect whichever command ran doctor most recently.
 */
type Listener = (result: DoctorResult) => void;

let last: DoctorResult | undefined;
const listeners = new Set<Listener>();

export function publishDoctorResult(result: DoctorResult): void {
  last = result;
  for (const listener of listeners) {
    listener(result);
  }
}

export function lastDoctorResult(): DoctorResult | undefined {
  return last;
}

export function onDoctorResult(listener: Listener): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
}

export interface DoctorHealthSummary {
  state: 'pass' | 'warn' | 'fail';
  description: string;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** One-line Health summary for a doctor result. */
export function summarizeDoctorHealth(result: DoctorResult): DoctorHealthSummary {
  const failed = result.checks.filter((c) => c.severity === 'fail').length;
  const warned = result.checks.filter((c) => c.severity === 'warn').length;
  const passed = result.checks.filter((c) => c.passed).length;

  if (!result.passed || failed > 0) {
    const parts = [failed > 0 ? `${failed} failed` : 'doctor failed'];
    if (warned > 0) {
      parts.push(plural(warned, 'warning'));
    }
    return { state: 'fail', description: parts.join(', ') };
  }
  if (warned > 0) {
    return { state: 'warn', description: `Passing, ${plural(warned, 'warning')}` };
  }
  return { state: 'pass', description: `Passing (${plural(passed, 'check')})` };
}

function withChecks(result: DoctorResult, checks: DoctorCheck[], passed: boolean): DoctorResult {
  return {
    ...result,
    passed,
    checks,
    failures: checks.filter((c) => c.severity === 'fail').map((c) => c.message),
    warnings: checks.filter((c) => c.severity === 'warn').map((c) => c.message),
  };
}

/**
 * Split a doctor result between the machine and the workspace, by the section
 * doctor names for each check. A check without a section is a workspace check;
 * machine is null when doctor names no machine check.
 */
export function splitDoctorResult(result: DoctorResult): { machine: DoctorResult | null; workspace: DoctorResult } {
  const machineChecks = result.checks.filter((c) => c.section === 'machine');
  if (machineChecks.length === 0) {
    return { machine: null, workspace: result };
  }
  const workspaceChecks = result.checks.filter((c) => c.section !== 'machine');
  const failed = (checks: DoctorCheck[]) => checks.some((c) => c.severity === 'fail');
  return {
    machine: withChecks(result, machineChecks, !failed(machineChecks)),
    // A failed run is the workspace's unless a machine check explains it.
    workspace: withChecks(
      result,
      workspaceChecks,
      !failed(workspaceChecks) && (result.passed || failed(machineChecks))
    ),
  };
}
