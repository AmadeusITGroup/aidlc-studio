import { beforeEach, describe, expect, it, vi } from 'vitest';

// The module imports `vscode` for its fs wrapper. The mock exposes a virtual
// tree (files + directory listings) seeded per test.
const fsState: {
  files: Map<string, string>;
  dirs: Map<string, Array<[string, number]>>;
} = { files: new Map(), dirs: new Map() };

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { path: string }, ...parts: string[]) => {
      const p = [base.path, ...parts].join('/');
      return { path: p, fsPath: p };
    },
  },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  workspace: {
    fs: {
      readFile: async (uri: { path: string }) => {
        const content = fsState.files.get(uri.path);
        if (content === undefined) { throw new Error('ENOENT: ' + uri.path); }
        return Buffer.from(content, 'utf-8');
      },
      readDirectory: async (uri: { path: string }) => {
        const entries = fsState.dirs.get(uri.path);
        if (entries === undefined) { throw new Error('ENOENT: ' + uri.path); }
        return entries;
      },
    },
  },
}));

import {
  buildPluginInventory,
  parsePluginSelection,
  readInstalledPlugins,
} from './pluginReader';

const json = (value: unknown) => JSON.stringify(value);

beforeEach(() => {
  fsState.files.clear();
  fsState.dirs.clear();
});

describe('buildPluginInventory', () => {
  it('returns an empty list when there is no evidence', () => {
    expect(buildPluginInventory({ evidenceFiles: {}, stageGraph: null, harness: null })).toEqual({ plugins: [], frameworkVersion: null });
  });

  it('merges every evidence source for a stamped plugin', () => {
    const { plugins: inventory } = buildPluginInventory({
      evidenceFiles: {
        'plugin-compose-example-plugin.json': json({ schemaVersion: 1, name: 'example-plugin', version: '1.2.3' }),
        'plugin-owned-example-plugin.json': json({ schemaVersion: 1, name: 'example-plugin', files: [] }),
        'plugin-contrib-example-plugin.json': json({ 'code-generation': { fragments: [] } }),
        'plugin-files-example-plugin.json': json({ schema_version: 1, plugin: 'example-plugin', knowledge: [] }),
      },
      stageGraph: json([
        { slug: 'requirements-analysis' },
        { slug: 'example-plugin-review', plugin: 'example-plugin' },
      ]),
      harness: null,
    });

    expect(inventory).toEqual([
      { name: 'example-plugin', version: '1.2.3', selected: null, bundled: false },
    ]);
  });

  it('lists unversioned plugins found only through contrib, files or the stage graph', () => {
    const { plugins: inventory } = buildPluginInventory({
      evidenceFiles: {
        'plugin-contrib-review-tools.json': json({ 'reverse-engineering': { fragments: [] } }),
        'plugin-files-docs-pack.json': json({ plugin: 'docs-pack', knowledge: ['guide.md'] }),
      },
      stageGraph: json([{ slug: 'graph-only-stage', plugin: 'graph-only' }]),
      harness: null,
    });

    expect(inventory.map((p) => [p.name, p.version])).toEqual([
      ['docs-pack', null],
      ['graph-only', null],
      ['review-tools', null],
    ]);
  });

  it('ignores malformed files, mismatched names and unrelated files', () => {
    const { plugins: inventory } = buildPluginInventory({
      evidenceFiles: {
        'plugin-compose-broken.json': 'not json',
        'plugin-compose-alpha.json': json({ name: 'someone-else', version: '9.9.9' }),
        'plugin-targets.json': json({ kiro: {} }),
        'plugin-compose-Bad_Name.json': json({ name: 'Bad_Name', version: '1.0.0' }),
      },
      stageGraph: json([{ slug: 'x', plugin: 'Not Valid' }, 'junk', null]),
      harness: null,
    });

    expect(inventory).toEqual([]);
  });

  it('marks selection from harness.json when one is recorded', () => {
    const { plugins: inventory } = buildPluginInventory({
      evidenceFiles: {
        'plugin-compose-alpha.json': json({ name: 'alpha', version: '0.1.0' }),
        'plugin-compose-beta.json': json({ name: 'beta', version: '0.2.0' }),
      },
      stageGraph: null,
      harness: json({ harnessDir: '.kiro', plugins: ['alpha'] }),
    });

    expect(inventory.map((p) => [p.name, p.selected])).toEqual([
      ['alpha', true],
      ['beta', false],
    ]);
  });
});

describe('bundled plugins', () => {
  const manifest = json({
    frameworkVersion: '3.4.5',
    files: {
      '.kiro/tools/data/plugin-files-shipped.json': 'sha256:x',
      '.kiro/tools/data/plugin-compose-shipped-stamped.json': 'sha256:y',
      '.kiro/agents/some-agent.md': 'sha256:z',
    },
  });

  it('marks plugins whose files the framework manifest lists as bundled', () => {
    const { plugins, frameworkVersion } = buildPluginInventory({
      evidenceFiles: {
        'plugin-files-shipped.json': json({ plugin: 'shipped', knowledge: [] }),
        'plugin-compose-shipped-stamped.json': json({ name: 'shipped-stamped', version: '0.1.0' }),
        'plugin-compose-added.json': json({ name: 'added', version: '2.0.0' }),
      },
      stageGraph: null,
      harness: null,
      manifest,
      engineDir: '.kiro',
    });

    expect(frameworkVersion).toBe('3.4.5');
    expect(plugins.map((p) => [p.name, p.bundled])).toEqual([
      ['added', false],
      ['shipped', true],
      ['shipped-stamped', true],
    ]);
  });

  it('matches shipped files under the given engine dir only', () => {
    const { plugins } = buildPluginInventory({
      evidenceFiles: { 'plugin-files-shipped.json': json({ plugin: 'shipped', knowledge: [] }) },
      stageGraph: null,
      harness: null,
      manifest,
      engineDir: '.aidlc',
    });
    expect(plugins.map((p) => p.bundled)).toEqual([false]);
  });

  it('treats every plugin as installed when there is no manifest', () => {
    const { plugins, frameworkVersion } = buildPluginInventory({
      evidenceFiles: { 'plugin-files-shipped.json': json({ plugin: 'shipped', knowledge: [] }) },
      stageGraph: null,
      harness: null,
      manifest: 'not json',
    });

    expect(frameworkVersion).toBeNull();
    expect(plugins.map((p) => p.bundled)).toEqual([false]);
  });
});

describe('parsePluginSelection', () => {
  it('returns null when no selection is recorded', () => {
    expect(parsePluginSelection(null)).toBeNull();
    expect(parsePluginSelection(json({ harnessDir: '.kiro' }))).toBeNull();
    expect(parsePluginSelection(json({ plugins: 'alpha' }))).toBeNull();
    expect(parsePluginSelection('not json')).toBeNull();
  });

  it('keeps only string entries', () => {
    expect([...(parsePluginSelection(json({ plugins: ['a', 1, 'b'] })) ?? [])]).toEqual(['a', 'b']);
  });
});

describe('readInstalledPlugins', () => {
  const ws = { path: '/ws', fsPath: '/ws' } as never;
  const dataDir = '/ws/.kiro/tools/data';

  it('returns null when the data directory is absent', async () => {
    expect(await readInstalledPlugins(ws, '.kiro')).toBeNull();
  });

  it('reads only plugin evidence files from the data directory', async () => {
    fsState.dirs.set(dataDir, [
      ['plugin-compose-alpha.json', 1],
      ['plugin-targets.json', 1],
      ['stage-graph.json', 1],
      ['templates', 2],
    ]);
    fsState.files.set(`${dataDir}/plugin-compose-alpha.json`, json({ name: 'alpha', version: '0.1.0' }));
    fsState.files.set(`${dataDir}/stage-graph.json`, json([{ slug: 'alpha-stage', plugin: 'alpha' }]));

    const inventory = await readInstalledPlugins(ws, '.kiro');

    expect(inventory?.plugins.map((p) => [p.name, p.version])).toEqual([['alpha', '0.1.0']]);
  });

  it('returns an empty list when the data directory has no plugins', async () => {
    fsState.dirs.set(dataDir, [['stage-graph.json', 1]]);
    fsState.files.set(`${dataDir}/stage-graph.json`, json([{ slug: 'core' }]));
    expect(await readInstalledPlugins(ws, '.kiro')).toEqual({ plugins: [], frameworkVersion: null });
  });

  it('reads a GitHub Copilot layout from .aidlc', async () => {
    const copilotDir = '/ws/.aidlc/tools/data';
    fsState.dirs.set(copilotDir, [['plugin-compose-alpha.json', 1], ['aidlc-manifest.json', 1]]);
    fsState.files.set(`${copilotDir}/plugin-compose-alpha.json`, json({ name: 'alpha', version: '0.1.0' }));
    fsState.files.set(`${copilotDir}/aidlc-manifest.json`, json({
      frameworkVersion: '3.4.5',
      files: { '.aidlc/tools/data/plugin-compose-alpha.json': 'sha256:x' },
    }));

    const inventory = await readInstalledPlugins(ws, '.aidlc');

    expect(inventory).toMatchObject({ frameworkVersion: '3.4.5' });
    expect(inventory?.plugins.map((p) => [p.name, p.bundled])).toEqual([['alpha', true]]);
  });
});
