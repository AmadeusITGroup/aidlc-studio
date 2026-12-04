import { DoctorResult } from './doctorParser';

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
