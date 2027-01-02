import { describe, expect, it } from 'vitest';
import {
  changelogSection, changelogVersions, checkPullRequest, compareVersions, isUserFacingPath, parseVersion,
} from './release-info.mjs';

const CHANGELOG = [
  '# Changelog',
  '## [Unreleased]',
  '',
  '## [1.0.3] - 2027-01-01',
  '### Security',
  '- Resolved the minimatch alerts.',
  '',
  '## [1.0.2] - 2026-12-16',
  '### Fixed',
  '- Archived intents are no longer shown as active.',
  '',
].join('\n');

const withSection = (version, body = '### Fixed\n- Something users notice.') =>
  CHANGELOG.replace('## [Unreleased]\n', `## [Unreleased]\n\n## [${version}] - 2027-01-10\n${body}\n`);

const pr = (over = {}) => checkPullRequest({
  basePkg: { version: '1.0.3', contributes: { commands: [] } },
  headPkg: { version: '1.0.3', contributes: { commands: [] } },
  baseChangelog: CHANGELOG,
  headChangelog: CHANGELOG,
  changedFiles: [],
  ...over,
});

describe('versions', () => {
  it('parses and rejects', () => {
    expect(parseVersion('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, pre: null });
    expect(parseVersion('1.2.3-rc.1')?.pre).toBe('rc.1');
    expect(parseVersion('v1.2.3')).toBeNull();
    expect(parseVersion('1.2')).toBeNull();
  });
  it('compares numerically, with pre-releases first', () => {
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
    expect(compareVersions('1.1.0', '1.0.99')).toBe(1);
    expect(compareVersions('2.0.0', '2.0.0')).toBe(0);
    expect(compareVersions('2.0.0-rc.1', '2.0.0')).toBe(-1);
    expect(() => compareVersions('x', '1.0.0')).toThrow();
  });
});

describe('changelog', () => {
  it('lists versioned sections and skips Unreleased', () => {
    expect(changelogVersions(CHANGELOG)).toEqual(['1.0.3', '1.0.2']);
  });
  it('extracts a section body, CRLF-safe', () => {
    expect(changelogSection(CHANGELOG.replace(/\n/g, '\r\n'), '1.0.3')).toBe('### Security\n- Resolved the minimatch alerts.');
    expect(changelogSection(CHANGELOG, '1.0.2')).toBe('### Fixed\n- Archived intents are no longer shown as active.');
    expect(changelogSection(CHANGELOG, '9.9.9')).toBeNull();
  });
  it('treats an empty section as missing', () => {
    expect(changelogSection(withSection('1.0.4', ''), '1.0.4')).toBeNull();
  });
});

describe('checkPullRequest', () => {
  it('passes an internal PR that changes neither', () => {
    const r = pr({ changedFiles: ['AGENTS.md', '.github/workflows/ci-cd.yml', 'src/services/x.test.ts'] });
    expect(r).toMatchObject({ bumped: false, errors: [], warnings: [] });
  });

  it('passes a user-facing PR with a higher version and its section', () => {
    const r = pr({ headPkg: { version: '1.0.4', contributes: { commands: [] } }, headChangelog: withSection('1.0.4'), changedFiles: ['src/views/x.ts'] });
    expect(r).toMatchObject({ bumped: true, errors: [], warnings: [] });
  });

  it('fails when the version goes down or stays below main', () => {
    const r = pr({ headPkg: { version: '1.0.2' }, headChangelog: withSection('1.0.2') });
    expect(r.errors.join(' ')).toMatch(/must be higher than 1\.0\.3/);
  });

  it('fails when the version changed but the changelog has no section for it', () => {
    const r = pr({ headPkg: { version: '1.1.0' } });
    expect(r.errors.join(' ')).toMatch(/no "## \[1\.1\.0\]/);
  });

  it('fails when a changelog section is added without a version bump', () => {
    const r = pr({ headChangelog: withSection('1.0.4') });
    expect(r.errors.join(' ')).toMatch(/still says 1\.0\.3/);
  });

  it('fails when the new section does not match the new version', () => {
    const r = pr({ headPkg: { version: '1.0.4' }, headChangelog: withSection('1.0.5') });
    expect(r.errors.length).toBe(2);
  });

  it('fails on an invalid version', () => {
    expect(pr({ headPkg: { version: 'banana' } }).errors[0]).toMatch(/not a valid/);
  });

  it('warns, without failing, when user-facing files change without a bump', () => {
    const r = pr({ changedFiles: ['src/views/agentOfficePanel.ts', 'resources/icon.png'] });
    expect(r.errors).toEqual([]);
    expect(r.warnings[0]).toMatch(/src\/views\/agentOfficePanel\.ts, resources\/icon\.png/);
  });

  it('warns when package.json contributes changes without a bump', () => {
    const r = pr({ headPkg: { version: '1.0.3', contributes: { commands: [{ command: 'x' }] } } });
    expect(r.warnings[0]).toMatch(/contributes/);
  });
});

describe('isUserFacingPath', () => {
  it('classifies paths', () => {
    expect(isUserFacingPath('src/extension.ts')).toBe(true);
    expect(isUserFacingPath('src/services/a.test.ts')).toBe(false);
    expect(isUserFacingPath('resources/logo.svg')).toBe(true);
    expect(isUserFacingPath('README.md')).toBe(true);
    expect(isUserFacingPath('CONTRIBUTING.md')).toBe(false);
    expect(isUserFacingPath('.github/workflows/ci-cd.yml')).toBe(false);
  });
});
