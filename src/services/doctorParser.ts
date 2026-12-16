/**
 * Parsing for the framework's doctor output.
 *
 * Studio runs `doctor --json`, which emits a versioned envelope:
 *   { schemaVersion, ok, code, status, message, data: { checks: [...] } }
 * where each check is `{ pass, severity?: 'warn', label, fix? }`.
 *
 * Older framework builds may not support `--json`; for those we fall back to
 * the human-readable rows (`ok` / `warn` / `fail` with indented `fix:` lines,
 * or the legacy ✓ / ✗ / ⚠ glyphs).
 */

export interface DoctorResult {
  passed: boolean;
  checks: DoctorCheck[];
  failures: string[];
  warnings: string[];
  /** One-line summary reported by doctor (JSON mode only). */
  summary?: string;
  /** True when the result came from the structured `--json` envelope. */
  structured: boolean;
  /** Raw doctor stdout + stderr, for classifiers (e.g. interactive-only PATH). */
  raw?: string;
}

export interface DoctorCheck {
  name: string;
  passed: boolean;
  message: string;
  severity: 'ok' | 'warn' | 'fail';
  fix?: string;
  /** Doctor section of the check, when the JSON names one. */
  section?: DoctorSection;
}

export type DoctorSection = 'machine' | 'project' | 'framework';

const DOCTOR_SECTIONS: readonly string[] = ['machine', 'project', 'framework'];

interface JsonDoctorCheck {
  pass: boolean;
  severity?: string;
  label: string;
  fix?: string;
  section?: string;
}

interface JsonDoctorEnvelope {
  schemaVersion: number;
  ok?: boolean;
  message?: string;
  data: { checks: JsonDoctorCheck[] };
}

function isEnvelope(value: unknown): value is JsonDoctorEnvelope {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  const data = v.data as Record<string, unknown> | undefined;
  return typeof v.schemaVersion === 'number'
    && !!data && Array.isArray(data.checks)
    && data.checks.every((c) => !!c && typeof c === 'object'
      && typeof (c as JsonDoctorCheck).pass === 'boolean'
      && typeof (c as JsonDoctorCheck).label === 'string');
}

/** Find the doctor JSON envelope in stdout, tolerating surrounding noise. */
export function extractDoctorEnvelope(stdout: string): JsonDoctorEnvelope | undefined {
  const candidates = [stdout.trim(), ...stdout.split('\n').map((l) => l.trim())];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isEnvelope(parsed)) {
        return parsed;
      }
    } catch {
      // not JSON; keep looking
    }
  }
  return undefined;
}

function withFix(message: string, fix?: string): string {
  return fix ? `${message} — fix: ${fix}` : message;
}

function buildResult(
  checks: DoctorCheck[],
  exitCode: number,
  raw: string,
  structured: boolean,
  summary?: string
): DoctorResult {
  return {
    passed: exitCode === 0,
    checks,
    failures: checks.filter((c) => c.severity === 'fail').map((c) => withFix(c.message, c.fix)),
    warnings: checks.filter((c) => c.severity === 'warn').map((c) => withFix(c.message, c.fix)),
    summary,
    structured,
    raw,
  };
}

function parseEnvelope(envelope: JsonDoctorEnvelope): DoctorCheck[] {
  return envelope.data.checks.map((c) => {
    const severity: DoctorCheck['severity'] = c.pass
      ? 'ok'
      : c.severity === 'warn' ? 'warn' : 'fail';
    return {
      name: c.label,
      passed: c.pass,
      message: c.label,
      severity,
      // A passing check may still carry its remediation hint; only surface
      // fixes for checks that need attention.
      fix: c.pass ? undefined : c.fix,
      section: c.section && DOCTOR_SECTIONS.includes(c.section) ? c.section as DoctorSection : undefined,
    };
  });
}

const TEXT_ROW = /^(ok|warn|fail)\s+(.+)$/;
const GLYPH_ROW = /^(✓|✗|⚠|ERROR|WARNING)\s*(.*)$/;
const FIX_ROW = /^fix:\s*(.+)$/;

/** Parse the human-readable doctor output (fallback for builds without --json). */
export function parseDoctorText(stdout: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const fix = FIX_ROW.exec(trimmed);
    if (fix) {
      const last = checks[checks.length - 1];
      if (last && !last.passed && !last.fix) {
        last.fix = fix[1];
      }
      continue;
    }
    const row = TEXT_ROW.exec(trimmed) ?? GLYPH_ROW.exec(trimmed);
    if (!row) {
      continue;
    }
    const token = row[1];
    const message = row[2].trim();
    const severity: DoctorCheck['severity'] =
      token === 'ok' || token === '✓' ? 'ok'
        : token === 'warn' || token === '⚠' || token === 'WARNING' ? 'warn'
          : 'fail';
    checks.push({ name: message, passed: severity === 'ok', message, severity });
  }
  return checks;
}

/** Parse doctor output, preferring the JSON envelope and falling back to text. */
export function parseDoctorOutput(stdout: string, stderr: string, exitCode: number): DoctorResult {
  const raw = `${stdout}\n${stderr}`;
  const envelope = extractDoctorEnvelope(stdout);
  if (envelope) {
    return buildResult(parseEnvelope(envelope), exitCode, raw, true, envelope.message);
  }
  return buildResult(parseDoctorText(stdout), exitCode, raw, false);
}

/** True when doctor rejected `--json` (an older build without structured output). */
export function doctorRejectedJsonFlag(stdout: string, stderr: string, exitCode: number): boolean {
  if (exitCode === 0 || extractDoctorEnvelope(stdout)) {
    return false;
  }
  return /(unknown|unrecognized|unsupported|invalid)\s+(flag|option|argument)[^\n]*--json|--json[^\n]*(unknown|unrecognized|unsupported|not supported)/i
    .test(`${stdout}\n${stderr}`);
}

/** Render parsed checks as the framework's human-readable rows. */
export function formatDoctorChecks(result: DoctorResult): string[] {
  const lines: string[] = [];
  for (const check of result.checks) {
    lines.push(`  ${check.severity.padEnd(5)} ${check.message}`);
    if (check.fix) {
      lines.push(`        fix: ${check.fix}`);
    }
  }
  if (result.summary) {
    lines.push(result.summary);
  }
  return lines;
}
