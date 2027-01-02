#!/usr/bin/env node
// Release helpers shared by the CI/CD and Publish workflows. Plain Node, no dependencies.
//
//   node scripts/ci/release-info.mjs version
//       Print the version in package.json.
//   node scripts/ci/release-info.mjs notes <version> [--out <file>]
//       Print (or write) the CHANGELOG.md section for <version>. Exits 1 if it is missing.
//   node scripts/ci/release-info.mjs check-pr --base <git-ref>
//       Check a pull request against the changelog and version rule in CONTRIBUTING.md.
//       Errors fail the job; warnings are shown but do not fail it.
//
// The rule: a PR that changes what users get bumps the version and adds a CHANGELOG
// section for it; an internal PR changes neither.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Parses "x.y.z" or "x.y.z-pre". Returns null when the string is not a version. */
export function parseVersion(v) {
  const m = VERSION_RE.exec(String(v ?? '').trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null } : null;
}

/** Compares two versions: -1, 0 or 1. A pre-release sorts before its release. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`Not a version: ${!x ? a : b}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Versions that have a `## [x.y.z]` heading in the changelog, in file order. */
export function changelogVersions(changelog) {
  const out = [];
  for (const m of changelog.matchAll(/^## \[([^\]]+)\]/gm)) {
    if (parseVersion(m[1])) out.push(m[1]);
  }
  return out;
}

/** Body of the `## [version]` section (without its heading), or null if there is none. */
export function changelogSection(changelog, version) {
  const text = changelog.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex((l) => new RegExp(`^## \\[${escaped}\\]`).test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## \[/.test(lines[i])) { end = i; break; }
  }
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body.length ? body : null;
}

/** Files whose change usually means users get something different. */
export function isUserFacingPath(file) {
  return /^src\//.test(file) && !/\.test\.ts$/.test(file)
    || /^resources\//.test(file)
    || file === 'README.md'
    || file === '.vscodeignore';
}

/**
 * Pure PR check. Inputs are the base and head package.json objects, both changelogs,
 * and the list of changed files.
 */
export function checkPullRequest({ basePkg, headPkg, baseChangelog, headChangelog, changedFiles }) {
  const errors = [];
  const warnings = [];
  const baseVersion = basePkg.version;
  const headVersion = headPkg.version;
  const bumped = baseVersion !== headVersion;

  const baseSections = new Set(changelogVersions(baseChangelog));
  const newSections = changelogVersions(headChangelog).filter((v) => !baseSections.has(v));

  if (bumped) {
    if (!parseVersion(headVersion)) {
      errors.push(`package.json version "${headVersion}" is not a valid x.y.z version.`);
    } else if (compareVersions(headVersion, baseVersion) <= 0) {
      errors.push(`package.json version ${headVersion} must be higher than ${baseVersion} on the base branch. If main moved on, rebase and take the next version.`);
    }
    if (!changelogSection(headChangelog, headVersion)) {
      errors.push(`The version changed to ${headVersion}, but CHANGELOG.md has no "## [${headVersion}] - YYYY-MM-DD" section with entries.`);
    }
    const others = newSections.filter((v) => v !== headVersion);
    if (others.length) {
      errors.push(`CHANGELOG.md adds sections for ${others.join(', ')}, which do not match the new version ${headVersion}.`);
    }
  } else if (newSections.length) {
    errors.push(`CHANGELOG.md adds a section for ${newSections.join(', ')}, but package.json still says ${headVersion}. Bump the version with "npm version <x.y.z> --no-git-tag-version", or remove the section if this change does not affect users.`);
  }

  const contributesChanged = JSON.stringify(basePkg.contributes ?? null) !== JSON.stringify(headPkg.contributes ?? null);
  const userFiles = changedFiles.filter(isUserFacingPath);
  if (!bumped && (userFiles.length || contributesChanged)) {
    const what = [...userFiles.slice(0, 8), ...(contributesChanged ? ['package.json "contributes"'] : [])];
    warnings.push(`This PR changes files that users usually notice (${what.join(', ')}${userFiles.length > 8 ? ', …' : ''}) but does not bump the version. If users are affected, bump the version and add a CHANGELOG section. If it is internal (for example a refactor or test-only change), this warning can be ignored.`);
  }

  return { bumped, baseVersion, headVersion, errors, warnings };
}

// ---------------------------------------------------------------- CLI

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function annotate(kind, message) {
  // GitHub Actions annotation, plus a plain line for local runs.
  process.stdout.write(`::${kind}::${message.replace(/\r?\n/g, ' ')}\n`);
}

function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };

  if (cmd === 'version') {
    const v = JSON.parse(readFileSync('package.json', 'utf8')).version;
    if (!parseVersion(v)) { annotate('error', `package.json version "${v}" is not valid.`); return 1; }
    process.stdout.write(v + '\n');
    return 0;
  }

  if (cmd === 'notes') {
    const version = rest[0];
    if (!version) { annotate('error', 'Usage: notes <version> [--out <file>]'); return 2; }
    const body = changelogSection(readFileSync('CHANGELOG.md', 'utf8'), version);
    if (!body) { annotate('error', `CHANGELOG.md has no section with entries for ${version}.`); return 1; }
    const out = flag('--out');
    if (out) writeFileSync(out, body + '\n'); else process.stdout.write(body + '\n');
    return 0;
  }

  if (cmd === 'check-pr') {
    const base = flag('--base');
    if (!base) { annotate('error', 'Usage: check-pr --base <git-ref>'); return 2; }
    const show = (file) => { try { return git('show', `${base}:${file}`); } catch { return null; } };
    const basePkgText = show('package.json');
    if (basePkgText === null) { annotate('error', `Cannot read package.json at ${base}. Was the base branch fetched?`); return 2; }
    const result = checkPullRequest({
      basePkg: JSON.parse(basePkgText),
      headPkg: JSON.parse(readFileSync('package.json', 'utf8')),
      baseChangelog: show('CHANGELOG.md') ?? '',
      headChangelog: readFileSync('CHANGELOG.md', 'utf8'),
      changedFiles: git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean),
    });
    result.errors.forEach((e) => annotate('error', e));
    result.warnings.forEach((w) => annotate('warning', w));
    const verdict = result.errors.length ? '❌ Fails' : result.warnings.length ? '⚠️ Passes with a warning' : '✅ Passes';
    summary([
      '## Changelog & version',
      '',
      `${verdict}. Version: ${result.baseVersion} → ${result.headVersion}${result.bumped ? '' : ' (unchanged: treated as an internal change)'}.`,
      '',
      ...result.errors.map((e) => `- ❌ ${e}`),
      ...result.warnings.map((w) => `- ⚠️ ${w}`),
      '',
      'Rule: see "Changelog and version" in CONTRIBUTING.md.',
    ].join('\n'));
    if (!result.errors.length) process.stdout.write(`Changelog & version: OK (${result.baseVersion} -> ${result.headVersion})\n`);
    return result.errors.length ? 1 : 0;
  }

  annotate('error', `Unknown command "${cmd ?? ''}". Use: version | notes <version> | check-pr --base <ref>`);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
