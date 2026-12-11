import * as vscode from 'vscode';
import { compareSemver } from './aidlcInstallReader';

/**
 * Install method differs by variant. Each variant installs via its OWN
 * official installer, with no deviation:
 * - 'native-installer': run the AWS remote release installer one-liner
 *   (`irm <url> | iex` on Windows, `curl -fsSL <url> | sh` on Unix — verified
 *   checksums, no git/bun needed), then `aidlc config --harness <harness>`.
 * - 'amadeus-cli': Amadeus 2.10+ CLI-driven model (see the official README,
 *   .kiro/steering/studio-amadeus-installer-readme.md). The OFFICIAL machine
 *   installer is launched in an interactive terminal (it installs Git, Bun,
 *   the `aidlc` CLI, Python and EVE), then `aidlc config --harness <harness>`
 *   configures the project. Replaces the old 'repo-installer' path, which
 *   assumed the retired 2.5 dist/<harness>/ repo layout. No clone/dist
 *   fallback exists for this method.
 * - 'repo-installer': LEGACY (2.5). Clone the repo and run the shipped
 *   one-click installer with -Target/-Harness, falling back to copying
 *   dist/<harness>/. Retained ONLY for completeness; no catalog variant uses
 *   it on 2.10+.
 * - 'git-clone-copy': git clone the repo and copy dist/<harness>/ into the
 *   workspace (legacy manual-copy fallback and custom forks).
 * The harness is chosen by the host IDE and clamped to the variant's
 * supported set via resolveHarness() (see below).
 */
export type InstallMethod =
  | 'native-installer'
  | 'amadeus-cli'
  | 'repo-installer'
  | 'git-clone-copy';

/**
 * Which doctor command verifies this variant's install, per each variant's
 * official README:
 * - 'native': `aidlc doctor` (AWS native binary install).
 * - 'bun-tool': `bun <engine dir>/tools/aidlc-utility.ts doctor` (Amadeus / custom
 *   clone layouts, which ship the Bun tool and have no `aidlc` binary).
 * Derived from the variant directly so it stays correct independent of
 * installMethod.
 */
export type DoctorMode = 'native' | 'bun-tool';

/**
 * AI-DLC harness ids, as a project stores them (the `distribution` in its
 * `aidlc-stamp.json` / `harness.json`). A harness is the IDE/agent
 * integration the framework is projected into. Studio supports:
 * - kiro-ide: Kiro IDE (and Kiro CLI v3);
 * - kiro: Kiro CLI V2;
 * - copilot: GitHub Copilot in VS Code.
 * The ids never change, but from core 2.11.4 the names typed after
 * `aidlc config --harness` do: `kiro` (id kiro-ide), `kiro-v2` (id kiro) and
 * `copilot`; `kiro-ide` is still accepted. Studio types the host IDE's
 * harness (kiro-ide or copilot, which every release accepts) to set it up;
 * a project with one harness is refreshed without `--harness`, so the CLI
 * keeps its own, and one with several harnesses is refreshed by name
 * (harnessCliName).
 * Core ships more harnesses (claude, codex, cursor, opencode) that Studio
 * does not set up; which ones a variant installs is its supportedHarnesses.
 */
export type AidlcHarness = 'kiro-ide' | 'kiro' | 'copilot';

/**
 * Names to show for a harness that is not installed yet (an installed one
 * shows the product name its `harness.json` records).
 */
export const HARNESS_LABELS: Record<AidlcHarness, string> = {
  'kiro-ide': 'Kiro IDE',
  kiro: 'Kiro CLI',
  copilot: 'GitHub Copilot',
};

/**
 * The name to type after `aidlc config --harness` for a recorded harness id,
 * for the CLI at `cliVersion`. Ids and names match, except Kiro CLI V2: from
 * core 2.11.4 id `kiro` is typed `kiro-v2`, and `kiro` means Kiro IDE.
 * `kiro-ide` is accepted by every release, so it is typed as is. Only the
 * leading `X.Y.Z` of the version counts. Null for id `kiro` when the version
 * is unknown: typing the wrong name would switch the project to Kiro IDE.
 */
export function harnessCliName(id: string, cliVersion: string | null): string | null {
  if (id !== 'kiro') { return id; }
  if (cliVersion === null || !/\d+\.\d+\.\d+/.test(cliVersion)) { return null; }
  return compareSemver(cliVersion, '2.11.4') >= 0 ? 'kiro-v2' : 'kiro';
}

export interface AidlcVariant {
  id: string;
  label: string;
  description: string;
  installMethod: InstallMethod;
  /** Which doctor command verifies this variant's install. */
  doctorMode: DoctorMode;
  /** For native-installer: the install script URLs */
  installScriptUrl?: { unix: string; windows: string };
  /** For git-clone-copy: repo URL, branch, and dist path base */
  repoUrl: string;
  branch: string;
  distPath: string;
  /**
   * Harnesses this variant actually ships, as stored harness ids. The first
   * entry is the default fallback when the host IDE's harness isn't supported
   * by the variant.
   */
  supportedHarnesses: AidlcHarness[];
}

export const AIDLC_VARIANTS: AidlcVariant[] = [
  {
    id: 'aws',
    label: 'AWS AI-DLC (open source)',
    description: 'Official open-source AI-DLC from awslabs — uses the native installer',
    installMethod: 'native-installer',
    doctorMode: 'native',
    installScriptUrl: {
      unix: 'https://github.com/awslabs/aidlc-workflows/releases/latest/download/install.sh',
      windows: 'https://github.com/awslabs/aidlc-workflows/releases/latest/download/install.ps1',
    },
    repoUrl: 'https://github.com/awslabs/aidlc-workflows',
    branch: 'v2',
    distPath: 'dist/kiro-ide',
    // AWS ships a VS Code (copilot) harness in addition to Kiro.
    supportedHarnesses: ['kiro-ide', 'copilot'],
  },
  {
    id: 'amadeus',
    label: 'Amadeus AIDLC',
    description: "Amadeus's internal fork — official CLI installer (requires access)",
    // Amadeus 2.10+ is CLI-driven (machine installer -> `aidlc config`), per
    // the official README. It ships the `aidlc` binary, so `aidlc doctor` is
    // the doctor command.
    installMethod: 'amadeus-cli',
    doctorMode: 'native',
    // OFFICIAL installer locations (README section 1). Single source of truth
    // for the terminal command and the network-access probe. (The on-disk
    // `release-base-url` read for variant detection uses the `/cli` base and
    // is unrelated to these.)
    installScriptUrl: {
      unix:
        'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.sh',
      windows:
        'https://repository.rnd.amadeus.net/artifactory/generic-prod-aidlc-nce/amadeus-aidlc/scripts/install-aidlc.ps1',
    },
    repoUrl: 'https://github.com/Amadeus-xDLC/amadeus-aidlc',
    branch: 'main',
    // DEAD under the CLI model: 2.10+ Amadeus ships no dist/ folder. Kept only
    // to satisfy the shared AidlcVariant shape; the 'amadeus-cli' path never
    // reads it. (It is still live for the custom 'git-clone-copy' fork path.)
    distPath: 'dist/kiro-ide',
    // Stored harness ids: kiro-ide (Kiro IDE / Kiro CLI v3), kiro (Kiro CLI
    // V2), copilot (GitHub Copilot in VS Code); a 2.11.4+ CLI types them
    // kiro, kiro-v2, copilot (see AidlcHarness). The first entry is the
    // fallback for an unknown host.
    supportedHarnesses: ['kiro-ide', 'kiro', 'copilot'],
  },
];

export const DEFAULT_VARIANT_ID = 'aws';

/**
 * The first release from which a CLI install (amadeus-cli) needs no bun; null
 * while every release still does. ON HOLD: from core 2.11.4 the `aidlc` CLI runs
 * its hooks, tools and sensors itself, but a plugin shipped with that variant
 * still runs a bun script in build-and-test (its SDL scan). Set this to the
 * first release without that script once the fix is merged upstream. Only the
 * leading `X.Y.Z` counts.
 */
export const BUN_NOT_NEEDED_FROM: string | null = null;

/**
 * Whether a variant needs bun on the machine, given the AI-DLC versions in use
 * (the installed CLI, the workspace framework; null when unknown).
 * - A native install (AWS) never calls bun.
 * - A copied AI-DLC (git-clone-copy, repo-installer) runs its hooks and tools
 *   on bun.
 * - A CLI install (amadeus-cli) needs it while BUN_NOT_NEEDED_FROM is null;
 *   then only when a known version is older than it. With no known version
 *   there is no CLI yet: its installer installs a current release.
 */
export function variantNeedsBun(
  variant: Pick<AidlcVariant, 'installMethod'>,
  ...versions: (string | null | undefined)[]
): boolean {
  if (variant.installMethod === 'native-installer') { return false; }
  if (variant.installMethod !== 'amadeus-cli') { return true; }
  const from = BUN_NOT_NEEDED_FROM;
  if (from === null) { return true; }
  return versions.some((v) => !!v && /\d+\.\d+\.\d+/.test(v) && compareSemver(v, from) < 0);
}

/**
 * Get a variant by id, applying a custom rulesSource URL override if set.
 * A custom URL forces the git-clone-copy method.
 */
export function getVariant(variantId: string): AidlcVariant {
  const variant = AIDLC_VARIANTS.find((v) => v.id === variantId) ?? AIDLC_VARIANTS[0];
  const customSource = vscode.workspace
    .getConfiguration('amadeus-aidlc')
    .get<string>('rulesSource', '')
    .trim();

  if (customSource && customSource.startsWith('http')) {
    return {
      ...variant,
      id: 'custom',
      label: 'Custom',
      installMethod: 'git-clone-copy',
      doctorMode: 'bun-tool',
      repoUrl: customSource,
      // A custom fork is assumed to follow the Amadeus-style Kiro layout.
      supportedHarnesses: ['kiro-ide', 'kiro'],
    };
  }
  return variant;
}

/**
 * Collapse a variant's id into one of the two display states the UI and
 * version checks share:
 *  - `aws`     → AWS (or default) variant.
 *  - `amadeus` → Amadeus (or custom) variant.
 *
 * Pure: a single source of truth for the display id, used by both
 * UpdateChecker (VersionInfo.variantDisplayId) and SystemProvider.
 */
export function describeVariant(
  variant: Pick<AidlcVariant, 'id'>
): 'aws' | 'amadeus' {
  if (variant.id === 'aws' || variant.id === DEFAULT_VARIANT_ID) {
    return 'aws';
  }
  return 'amadeus';
}

export function getDefaultVariant(): AidlcVariant {
  return getVariant(DEFAULT_VARIANT_ID);
}

/**
 * The harness id that matches the host IDE this extension is running in:
 * Kiro IDE -> "kiro-ide", VS Code (stable, Insiders, OSS builds) and any
 * other host -> "copilot".
 *
 * NOTE: this is the one place the extension intentionally inspects the host
 * IDE. It is a functional requirement (the correct harness runtime differs by
 * IDE), not cosmetic branding — no user-facing text names the IDE.
 */
export function detectHostHarness(
  appName: string = vscode.env.appName,
  uriScheme: string = vscode.env.uriScheme
): AidlcHarness {
  // Kiro: appName "Kiro", uriScheme "kiro". VS Code: appName "Visual Studio
  // Code" / "Visual Studio Code - Insiders", uriScheme "vscode" /
  // "vscode-insiders". Either signal naming Kiro is enough.
  return /kiro/i.test(appName ?? '') || /kiro/i.test(uriScheme ?? '') ? 'kiro-ide' : 'copilot';
}

/**
 * Resolve the harness to actually install for a given variant and host.
 * Uses the host's harness when the variant supports it; otherwise falls back
 * to the variant's default (first supported) harness. This keeps us honest:
 * e.g. the custom fork is Kiro-only, so selecting it in VS Code installs
 * kiro-ide rather than attempting a non-existent copilot harness.
 *
 * Returns the resolved harness plus whether a fallback occurred, so callers
 * can inform the user.
 */
export function resolveHarness(
  variant: AidlcVariant,
  appName: string = vscode.env.appName,
  uriScheme: string = vscode.env.uriScheme
): { harness: AidlcHarness; fellBack: boolean } {
  const host = detectHostHarness(appName, uriScheme);
  if (variant.supportedHarnesses.includes(host)) {
    return { harness: host, fellBack: false };
  }
  return { harness: variant.supportedHarnesses[0], fellBack: true };
}
