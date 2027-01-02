import { describe, expect, it, vi } from 'vitest';

// The module under test imports `vscode` for its thin fs wrapper; the pure
// parsers need none of it. Stub `vscode` with an in-memory file map so both the
// parsers and the reader can be exercised under vitest (which has no `vscode`).
const files = vi.hoisted(() => new Map<string, string>());
vi.mock('vscode', () => ({
  Uri: { joinPath: (base: { path: string }, ...parts: string[]) => ({ path: [base.path, ...parts].join('/') }) },
  workspace: {
    fs: {
      readFile: async (uri: { path: string }) => {
        const text = files.get(uri.path);
        if (text === undefined) { throw new Error('ENOENT'); }
        return Buffer.from(text, 'utf-8');
      },
    },
  },
}));
vi.mock('./harnessLayout', () => ({ resolveEngineDir: async () => '.kiro' }));

import {
  parseFrameworkVersionJson, parseRepoAidlcVersion, readRepoAidlcVersion, readRepoFrameworkVersion,
} from './repoVersionReader';

const ws = { path: '/ws' } as never;
const stamp = (v: string) => JSON.stringify({ schemaVersion: 1, frameworkVersion: v, distribution: 'kiro-ide' });

describe('parseRepoAidlcVersion', () => {
  it('parses a well-formed double-quoted constant', () => {
    const text = [
      '// Hand-edited single source of truth for the AIDLC framework version.',
      'export const AIDLC_VERSION = "2.5.67";',
      '',
    ].join('\n');
    expect(parseRepoAidlcVersion(text)).toBe('2.5.67');
  });

  it('parses a single-quoted value', () => {
    expect(parseRepoAidlcVersion("export const AIDLC_VERSION = '3.1.0';")).toBe('3.1.0');
  });

  it('tolerates extra whitespace around the assignment', () => {
    expect(parseRepoAidlcVersion('export const AIDLC_VERSION   =   "1.0.0" ;')).toBe('1.0.0');
  });

  it('parses a pre-release / suffixed value', () => {
    expect(parseRepoAidlcVersion('export const AIDLC_VERSION = "2.10.0-1a.1.1.0";')).toBe('2.10.0-1a.1.1.0');
  });

  it('returns null when there is no AIDLC_VERSION export', () => {
    expect(parseRepoAidlcVersion('export const SOMETHING_ELSE = "1.2.3";')).toBeNull();
    expect(parseRepoAidlcVersion('// just a comment, no version here')).toBeNull();
  });

  it('returns null for a malformed constant (no quoted value)', () => {
    expect(parseRepoAidlcVersion('export const AIDLC_VERSION = ;')).toBeNull();
    expect(parseRepoAidlcVersion('export const AIDLC_VERSION = someIdentifier;')).toBeNull();
  });

  it('returns null for empty input', () => {
    expect(parseRepoAidlcVersion('')).toBeNull();
  });
});

describe('parseFrameworkVersionJson', () => {
  it('reads frameworkVersion from an install stamp or manifest', () => {
    expect(parseFrameworkVersionJson(stamp('2.10.0'))).toBe('2.10.0');
    expect(parseFrameworkVersionJson(stamp(' 2.11.4-1a.1.1.0 '))).toBe('2.11.4-1a.1.1.0');
  });

  it('returns null for invalid JSON, a missing field or a non-version value', () => {
    expect(parseFrameworkVersionJson('{ not json')).toBeNull();
    expect(parseFrameworkVersionJson('{}')).toBeNull();
    expect(parseFrameworkVersionJson(JSON.stringify({ frameworkVersion: 'latest' }))).toBeNull();
    expect(parseFrameworkVersionJson(JSON.stringify({ frameworkVersion: 2 }))).toBeNull();
    expect(parseFrameworkVersionJson('null')).toBeNull();
    expect(parseFrameworkVersionJson('')).toBeNull();
  });
});

describe('readRepoFrameworkVersion', () => {
  const legacy = 'export const AIDLC_VERSION = "2.5.67";';

  it('prefers the install stamp over a stale aidlc-version.ts (a workspace upgraded from 2.5)', async () => {
    files.clear();
    files.set('/ws/.kiro/tools/data/aidlc-stamp.json', stamp('2.10.0'));
    files.set('/ws/.kiro/tools/data/aidlc-manifest.json', stamp('2.9.0'));
    files.set('/ws/.kiro/tools/aidlc-version.ts', legacy);
    expect(await readRepoFrameworkVersion(ws)).toEqual({ version: '2.10.0', source: 'tools/data/aidlc-stamp.json' });
    expect(await readRepoAidlcVersion(ws)).toBe('2.10.0');
  });

  it('falls back to the manifest, then to aidlc-version.ts', async () => {
    files.clear();
    files.set('/ws/.kiro/tools/data/aidlc-stamp.json', '{ broken');
    files.set('/ws/.kiro/tools/data/aidlc-manifest.json', stamp('2.10.0'));
    files.set('/ws/.kiro/tools/aidlc-version.ts', legacy);
    expect(await readRepoFrameworkVersion(ws)).toEqual({ version: '2.10.0', source: 'tools/data/aidlc-manifest.json' });
    files.delete('/ws/.kiro/tools/data/aidlc-manifest.json');
    expect(await readRepoFrameworkVersion(ws)).toEqual({ version: '2.5.67', source: 'tools/aidlc-version.ts' });
  });

  it('uses the given engine dir and returns null when nothing is readable', async () => {
    files.clear();
    files.set('/ws/.aidlc/tools/data/aidlc-stamp.json', stamp('2.11.4'));
    expect(await readRepoAidlcVersion(ws, '.aidlc')).toBe('2.11.4');
    expect(await readRepoAidlcVersion(ws, '.kiro')).toBeNull();
  });
});
