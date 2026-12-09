import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AIDLC_VARIANTS,
  DEFAULT_VARIANT_ID,
  detectHostHarness,
  getDefaultVariant,
  getVariant,
  resolveHarness,
  variantNeedsBun,
} from './variants';

// Mutable store for the mocked rulesSource setting.
let rulesSource = '';

vi.mock('vscode', () => ({
  env: { appName: 'Visual Studio Code', uriScheme: 'vscode' },
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: string) => (rulesSource === '' ? fallback : rulesSource),
    }),
  },
}));

afterEach(() => {
  rulesSource = '';
});

describe('variants catalog', () => {
  it('declares aws as the default variant', () => {
    expect(DEFAULT_VARIANT_ID).toBe('aws');
    expect(AIDLC_VARIANTS.some((v) => v.id === 'aws')).toBe(true);
  });

  it('aws uses the native installer with both script URLs', () => {
    const aws = AIDLC_VARIANTS.find((v) => v.id === 'aws');
    expect(aws?.installMethod).toBe('native-installer');
    expect(aws?.doctorMode).toBe('native');
    expect(aws?.installScriptUrl?.unix).toMatch(/install\.sh$/);
    expect(aws?.installScriptUrl?.windows).toMatch(/install\.ps1$/);
  });

  it('amadeus uses the CLI-driven installer (2.10+) with the native doctor', () => {
    const amadeus = AIDLC_VARIANTS.find((v) => v.id === 'amadeus');
    // 2.10+ Amadeus is CLI-driven (machine installer -> `aidlc config`), not
    // the retired clone-and-copy-dist flow.
    expect(amadeus?.installMethod).toBe('amadeus-cli');
    expect(amadeus?.doctorMode).toBe('native');
    // The machine-installer location is configured (the single SSO-gated value).
    // Official README section 1 locations (`/scripts/`, not `/cli/`).
    expect(amadeus?.installScriptUrl?.windows).toBe(
      'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.ps1'
    );
    expect(amadeus?.installScriptUrl?.unix).toBe(
      'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.sh'
    );
    expect(amadeus?.supportedHarnesses).toEqual(['kiro-ide', 'kiro', 'copilot']);
    // The version CHECK is now CLI-first (`aidlc update --check`) for both
    // variants, so there is no longer an Artifactory feed field on the variant.
    expect((amadeus as unknown as { artifactory?: unknown }).artifactory).toBeUndefined();
    expect(amadeus?.repoUrl).toMatch(/^https?:\/\//);
  });
});

describe('variantNeedsBun', () => {
  it('a native install (AWS) never needs bun, whatever its version', () => {
    expect(variantNeedsBun(getVariant('aws'))).toBe(false);
    expect(variantNeedsBun(getVariant('aws'), '2.10.0')).toBe(false);
  });

  it('a CLI install needs bun only for a known version older than 2.11.4', () => {
    const amadeus = getVariant('amadeus');
    expect(variantNeedsBun(amadeus, '2.10.0-1a.1.10.0')).toBe(true);
    expect(variantNeedsBun(amadeus, '2.11.3')).toBe(true);
    expect(variantNeedsBun(amadeus, '2.11.4-1a.1.1.0')).toBe(false);
    expect(variantNeedsBun(amadeus, '2.11.4')).toBe(false);
    expect(variantNeedsBun(amadeus, '2.12.0')).toBe(false);
  });

  it('a CLI install with no known version needs no bun (its installer sets up a current release)', () => {
    const amadeus = getVariant('amadeus');
    expect(variantNeedsBun(amadeus)).toBe(false);
    expect(variantNeedsBun(amadeus, null, undefined, 'unknown')).toBe(false);
  });

  it('an older workspace framework needs bun even with a current CLI', () => {
    expect(variantNeedsBun(getVariant('amadeus'), '2.11.4-1a.1.1.0', '2.10.0')).toBe(true);
    expect(variantNeedsBun(getVariant('amadeus'), '2.11.4-1a.1.1.0', '2.11.4')).toBe(false);
  });

  it('a copied AI-DLC (custom fork) always needs bun', () => {
    rulesSource = 'https://example.com/my/aidlc-fork';
    expect(variantNeedsBun(getVariant('aws'))).toBe(true);
    expect(variantNeedsBun(getVariant('aws'), '2.12.0')).toBe(true);
  });
});

describe('getVariant', () => {
  it('returns the requested variant when no override is set', () => {
    expect(getVariant('amadeus').id).toBe('amadeus');
    expect(getVariant('aws').id).toBe('aws');
  });

  it('falls back to the first variant for an unknown id', () => {
    expect(getVariant('does-not-exist').id).toBe(AIDLC_VARIANTS[0].id);
  });

  it('getDefaultVariant resolves to the aws variant', () => {
    expect(getDefaultVariant().id).toBe('aws');
  });

  it('applies a custom rulesSource URL as a git-clone-copy override', () => {
    rulesSource = 'https://example.com/my/aidlc-fork';
    const variant = getVariant('aws');

    expect(variant.id).toBe('custom');
    expect(variant.label).toBe('Custom');
    expect(variant.installMethod).toBe('git-clone-copy');
    expect(variant.doctorMode).toBe('bun-tool');
    expect(variant.repoUrl).toBe('https://example.com/my/aidlc-fork');
  });

  it('ignores a non-http rulesSource value', () => {
    rulesSource = 'not-a-url';
    const variant = getVariant('aws');

    expect(variant.id).toBe('aws');
    expect(variant.installMethod).toBe('native-installer');
  });
});

describe('detectHostHarness', () => {
  it('selects kiro-ide when the host IDE is Kiro', () => {
    expect(detectHostHarness('Kiro')).toBe('kiro-ide');
  });

  it('selects copilot for VS Code', () => {
    expect(detectHostHarness('Visual Studio Code')).toBe('copilot');
    expect(detectHostHarness('Visual Studio Code - Insiders')).toBe('copilot');
  });

  it('is case-insensitive on the Kiro match', () => {
    expect(detectHostHarness('kiro')).toBe('kiro-ide');
    expect(detectHostHarness('KIRO IDE')).toBe('kiro-ide');
  });

  it('selects copilot for VS Code Insiders and OSS builds (appName + uriScheme)', () => {
    expect(detectHostHarness('Visual Studio Code - Insiders', 'vscode-insiders')).toBe('copilot');
    expect(detectHostHarness('Code - OSS', 'code-oss')).toBe('copilot');
    expect(detectHostHarness('VSCodium', 'vscodium')).toBe('copilot');
  });

  it("selects kiro-ide when only Kiro's uriScheme names it", () => {
    expect(detectHostHarness('Some Kiro Build', 'kiro')).toBe('kiro-ide');
    expect(detectHostHarness('Unknown', 'kiro')).toBe('kiro-ide');
  });

  it('defaults to copilot for any other host', () => {
    expect(detectHostHarness('Some Other Editor')).toBe('copilot');
    expect(detectHostHarness('')).toBe('copilot');
  });
});

describe('resolveHarness', () => {
  const aws = AIDLC_VARIANTS.find((v) => v.id === 'aws')!;
  const amadeus = AIDLC_VARIANTS.find((v) => v.id === 'amadeus')!;

  it('AWS in Kiro installs kiro-ide (supported, no fallback)', () => {
    expect(resolveHarness(aws, 'Kiro')).toEqual({ harness: 'kiro-ide', fellBack: false });
  });

  it('AWS in VS Code installs copilot (supported, no fallback)', () => {
    expect(resolveHarness(aws, 'Visual Studio Code')).toEqual({ harness: 'copilot', fellBack: false });
  });

  it('AWS and Amadeus in VS Code Insiders install copilot (no fallback)', () => {
    for (const v of [aws, amadeus]) {
      expect(resolveHarness(v, 'Visual Studio Code - Insiders', 'vscode-insiders'))
        .toEqual({ harness: 'copilot', fellBack: false });
    }
  });

  it('Amadeus in Kiro installs kiro-ide (supported, no fallback)', () => {
    expect(resolveHarness(amadeus, 'Kiro')).toEqual({ harness: 'kiro-ide', fellBack: false });
  });

  it('Amadeus in VS Code installs copilot (supported per the README, no fallback)', () => {
    expect(resolveHarness(amadeus, 'Visual Studio Code')).toEqual({ harness: 'copilot', fellBack: false });
  });

  it('a Kiro-only variant (custom fork) falls back to kiro-ide in VS Code', () => {
    rulesSource = 'https://example.com/my/aidlc-fork';
    const custom = getVariant('amadeus');
    expect(resolveHarness(custom, 'Visual Studio Code')).toEqual({ harness: 'kiro-ide', fellBack: true });
    expect(resolveHarness(custom, 'Some Other Editor')).toEqual({ harness: 'kiro-ide', fellBack: true });
  });
});
