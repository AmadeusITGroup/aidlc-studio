import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StateParser } from './stateParser';

// In-memory file system: path -> file content. Directories are implied by file paths.
const files = new Map<string, string>();

vi.mock('vscode', () => {
  const FileType = { File: 1, Directory: 2 };
  const notFound = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'FileNotFound' });
  const isDir = (path: string) => [...files.keys()].some((f) => f.startsWith(`${path}/`));
  return {
    FileType,
    Uri: {
      joinPath: (base: { path: string }, ...segments: string[]) => ({ path: [base.path, ...segments].join('/') }),
    },
    workspace: {
      asRelativePath: () => 'aidlc/spaces/default/intents/example/aidlc-state.md',
      fs: {
        readFile: async (uri: { path: string }) => {
          const content = files.get(uri.path);
          if (content === undefined) { throw notFound(uri.path); }
          return Buffer.from(content, 'utf-8');
        },
        stat: async (uri: { path: string }) => {
          if (files.has(uri.path)) { return { type: FileType.File }; }
          if (isDir(uri.path)) { return { type: FileType.Directory }; }
          throw notFound(uri.path);
        },
        readDirectory: async (uri: { path: string }) => {
          if (!isDir(uri.path)) { throw notFound(uri.path); }
          const children = new Map<string, number>();
          for (const f of files.keys()) {
            if (!f.startsWith(`${uri.path}/`)) { continue; }
            const rest = f.slice(uri.path.length + 1).split('/');
            children.set(rest[0], rest.length > 1 ? FileType.Directory : FileType.File);
          }
          return [...children.entries()];
        },
      },
    },
  };
});

describe('StateParser', () => {
  it('parses project details and stage progress', () => {
    const parser = new StateParser();
    const state = parser.parseMarkdown(`
## Project Information
- **Project**: Readiness test
- **Project Type**: Greenfield
- **Scope**: feature
- **Start Date**: 2026-09-29

## Phase Progress
- **Ideation**: Active

## Stage Progress
### IDEATION PHASE
- [x] intent-capture — EXECUTE
- [?] feasibility — EXECUTE

## Current Status
- **Lifecycle Phase**: Ideation
- **Current Stage**: feasibility
- **Status**: Running
`, {} as import('vscode').Uri);

    expect(state).not.toBeNull();
    expect(state?.intent.label).toBe('Readiness test');
    expect(state?.workspace.type).toBe('greenfield');
    expect(state?.currentPhase).toBe(1);
    expect(state?.currentStageId).toBe('1.3');
    expect(state?.stagesCompleted).toBe(1);
    expect(state?.stagesTotal).toBe(2);
    expect(state?.stages[1].status).toBe('awaiting-approval');
  });

  it('returns null when project information is missing', () => {
    const parser = new StateParser();

    expect(parser.parseMarkdown('## Current Status\n- **Status**: Running', {} as import('vscode').Uri)).toBeNull();
  });

  it('counts skipped stages as completed progress and records a skip reason', () => {
    const parser = new StateParser();
    const state = parser.parseMarkdown(`
## Project Information
- **Project**: Skip test
- **Project Type**: Brownfield

## Stage Progress
### IDEATION PHASE
- [x] intent-capture — EXECUTE
- [S] market-research — SKIP
- [ ] feasibility — EXECUTE
`, {} as import('vscode').Uri);

    expect(state).not.toBeNull();
    expect(state?.workspace.type).toBe('brownfield');
    // completed + skipped both count toward progress
    expect(state?.stagesCompleted).toBe(2);
    expect(state?.stagesTotal).toBe(3);

    const skipped = state?.stages.find((s) => s.status === 'skipped');
    expect(skipped?.skipReason).toBe('Scope excludes this stage');
  });

  it('maps checkbox marks to stage statuses including revised', () => {
    const parser = new StateParser();
    const state = parser.parseMarkdown(`
## Project Information
- **Project**: Status marks

## Stage Progress
### INCEPTION PHASE
- [R] requirements-analysis — EXECUTE
- [-] user-stories — EXECUTE
`, {} as import('vscode').Uri);

    const statuses = state?.stages.map((s) => s.status);
    expect(statuses).toContain('revised');
    expect(statuses).toContain('active');
    // phase header "INCEPTION" maps to phase id 2
    expect(state?.stages[0].phase).toBe(2);
  });

  it('resolves the current phase from the Current Status section', () => {
    const parser = new StateParser();
    const state = parser.parseMarkdown(`
## Project Information
- **Project**: Phase resolve

## Phase Progress
- **Ideation**: Active

## Current Status
- **Lifecycle Phase**: Construction
`, {} as import('vscode').Uri);

    // Current Status wins over Phase Progress
    expect(state?.currentPhase).toBe(3);
  });

  it('maps a known slug to its canonical stage id and name', () => {
    const parser = new StateParser();
    const state = parser.parseMarkdown(`
## Project Information
- **Project**: Slug map

## Stage Progress
### CONSTRUCTION PHASE
- [ ] code-generation — EXECUTE
`, {} as import('vscode').Uri);

    expect(state?.stages[0].id).toBe('3.5');
    expect(state?.stages[0].name).toBe('Code Generation');
  });
});

describe('StateParser.findActiveState', () => {
  const workspace = { path: '/ws' } as import('vscode').Uri;
  const intentsDir = '/ws/aidlc/spaces/default/intents';
  const statePath = (dir: string) => `${intentsDir}/${dir}/aidlc-state.md`;
  const writeIntents = (entries: Array<{ dirName: string; status: string }>) =>
    files.set(`${intentsDir}/intents.json`, JSON.stringify(entries.map((e) => ({ slug: e.dirName, ...e }))));

  beforeEach(() => {
    files.clear();
  });

  it('returns null when every intent is archived and there is no pointer', async () => {
    files.set(statePath('260101-alpha'), '# state');
    files.set(statePath('260201-beta'), '# state');
    writeIntents([
      { dirName: '260101-alpha', status: 'archived' },
      { dirName: '260201-beta', status: 'Archived' },
    ]);

    expect(await new StateParser().findActiveState(workspace)).toBeNull();
  });

  it('skips archived intents and returns the newest non-archived one', async () => {
    files.set(statePath('260101-alpha'), '# state');
    files.set(statePath('260201-beta'), '# state');
    writeIntents([
      { dirName: '260101-alpha', status: 'active' },
      { dirName: '260201-beta', status: 'archived' },
    ]);

    const result = await new StateParser().findActiveState(workspace);
    expect(result?.path).toBe(statePath('260101-alpha'));
  });

  it('uses the active-intent pointer when present', async () => {
    files.set(statePath('260101-alpha'), '# state');
    files.set(statePath('260201-beta'), '# state');
    files.set(`${intentsDir}/active-intent`, '260101-alpha\n');
    writeIntents([
      { dirName: '260101-alpha', status: 'active' },
      { dirName: '260201-beta', status: 'active' },
    ]);

    const result = await new StateParser().findActiveState(workspace);
    expect(result?.path).toBe(statePath('260101-alpha'));
  });

  it('keeps the newest-folder fallback when intents.json is missing', async () => {
    files.set(statePath('260101-alpha'), '# state');
    files.set(statePath('260201-beta'), '# state');

    const result = await new StateParser().findActiveState(workspace);
    expect(result?.path).toBe(statePath('260201-beta'));
  });

  it('keeps the newest-folder fallback when intents.json is invalid', async () => {
    files.set(statePath('260101-alpha'), '# state');
    files.set(statePath('260201-beta'), '# state');
    files.set(`${intentsDir}/intents.json`, '{ not json');

    const result = await new StateParser().findActiveState(workspace);
    expect(result?.path).toBe(statePath('260201-beta'));
  });
});
