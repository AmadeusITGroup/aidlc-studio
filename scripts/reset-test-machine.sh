#!/usr/bin/env bash
# Reset a macOS / Linux TEST machine to "AI-DLC was never installed", so the
# first-time setup of AIDLC Studio can be tested again from scratch.
#
# Removes what the AI-DLC installers and AIDLC Studio put on
# the machine for the current user:
#   - the aidlc CLI (`aidlc uninstall --purge --yes`, then any leftovers in
#     ~/.local/share/aidlc, ~/.aidlc and ~/.local/bin/aidlc);
#   - bun (~/.bun);
#   - the PATH lines the installers, bun and Studio added to the shell profiles
#     (each changed file is backed up next to itself first);
#   - AIDLC Studio in VS Code, VS Code Insiders and Kiro, and its global state;
#   - Studio's temporary clone folder;
#   - with --project DIR: AI-DLC's files in that test project: aidlc/, the
#     .aidlc/ engine folder, the files `aidlc config` recorded in its manifest
#     (in .kiro/, .github/, ...) and the manifest's .kiro/tools/data/ folder,
#     its blocks in AGENTS.md, .gitignore and .github/copilot-instructions.md,
#     .vscode/settings.json when it holds only AI-DLC's settings, and the
#     folders this leaves empty. The project's own files in .kiro/ (steering,
#     specs, hooks, settings) and in AGENTS.md are kept; a .kiro/ with no
#     manifest is left alone. DIR cannot be the home folder, whose .kiro/ is
#     the IDE's user configuration;
#   - with --prerequisites (macOS only): the Homebrew git and python@3.12 an
#     installer may have added. Linux system packages are never removed.
# Nothing outside the home folder is touched, and sudo is never used.
#
# Usage: scripts/reset-test-machine.sh [--dry-run] [--yes] [--project DIR]
#          [--prerequisites] [--keep-bun] [--keep-extension]
set -euo pipefail

EXTENSION_ID="AmadeusITGroup.ai-dlc-studio"
EXTENSION_STORAGE="amadeusitgroup.ai-dlc-studio"
STAMP="$(date +%Y%m%d-%H%M%S)"

DRY_RUN=0 ASSUME_YES=0 PREREQUISITES=0 KEEP_BUN=0 KEEP_EXTENSION=0
PROJECT=""

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; }

while (($# > 0)); do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --yes | -y) ASSUME_YES=1 ;;
    --project) PROJECT="${2:?--project needs a folder}"; shift ;;
    --prerequisites) PREREQUISITES=1 ;;
    --keep-bun) KEEP_BUN=1 ;;
    --keep-extension) KEEP_EXTENSION=1 ;;
    -h | --help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this as the normal user who installed AI-DLC, not as root." >&2
  exit 1
fi
: "${HOME:?HOME is not set}"

PROJECT_DIR=""
if [ -n "$PROJECT" ]; then
  PROJECT_DIR="$(cd "$PROJECT" 2>/dev/null && pwd -P)" || {
    printf '%s is not a folder.\n' "$PROJECT" >&2
    exit 2
  }
  home_dir="$(cd "$HOME" 2>/dev/null && pwd -P)" || home_dir="$HOME"
  case "$PROJECT_DIR" in
    / | "$home_dir")
      printf "Refusing --project %s: it is not a project folder (the home folder's .kiro/ is the IDE's user configuration).\n" \
        "$PROJECT" >&2
      exit 2
      ;;
  esac
fi

PLANNING=1
warn() { printf 'WARNING: %s\n' "$*" >&2; }

# Show the action while planning; run it otherwise.
act() {
  local description="$1"
  shift
  if ((PLANNING)); then
    printf '  - %s\n' "$description"
  else
    printf '> %s\n' "$description"
    "$@" || warn "failed: $description"
  fi
}

remove_path() {
  local target="$1"
  case "$target" in "" | "/" | "$HOME" | "$HOME/") warn "refusing to remove '$target'"; return 0 ;; esac
  [ -e "$target" ] || [ -L "$target" ] || return 0
  act "remove $target" rm -rf -- "$target"
}

step_cli() {
  local aidlc_bin
  aidlc_bin="$(command -v aidlc 2>/dev/null || true)"
  [ -n "$aidlc_bin" ] || { [ -x "$HOME/.local/bin/aidlc" ] && aidlc_bin="$HOME/.local/bin/aidlc"; } || true
  if [ -n "$aidlc_bin" ]; then
    act "run '$aidlc_bin uninstall --purge --yes'" "$aidlc_bin" uninstall --purge --yes
  fi
  remove_path "${XDG_DATA_HOME:-$HOME/.local/share}/aidlc"
  remove_path "$HOME/.aidlc"
  remove_path "$HOME/.local/bin/aidlc"
}

step_bun() {
  ((KEEP_BUN)) || remove_path "$HOME/.bun"
}

# Lines the installers, bun's own installer and Studio append to shell profiles.
profile_patterns() {
  cat <<EOF
export BUN_INSTALL="\$HOME/.bun"
export PATH="\$BUN_INSTALL/bin:\$PATH"
# bun completions
[ -s "\$HOME/.bun/_bun" ] && source "\$HOME/.bun/_bun"
# bun
set --export BUN_INSTALL "\$HOME/.bun"
set --export PATH \$BUN_INSTALL/bin \$PATH
export PATH="\$HOME/.local/bin:\$PATH"
export PATH="\$HOME/.bun/bin:\$PATH"
export PATH="$HOME/.local/bin:\$PATH"
export PATH="$HOME/.aidlc/bin:\$PATH"
export PATH="$HOME/.bun/bin:\$PATH"
# AIDLC Studio — bun on PATH for non-interactive shells
# AIDLC Studio — aidlc on PATH
EOF
}

step_profiles() {
  local patterns file kept
  patterns="$(mktemp)"
  kept="$(mktemp)"
  profile_patterns >"$patterns"
  for file in "$HOME/.zshenv" "$HOME/.zshrc" "$HOME/.zprofile" "$HOME/.bashrc" \
    "$HOME/.bash_profile" "$HOME/.profile" "$HOME/.config/fish/config.fish"; do
    [ -f "$file" ] || continue
    if ! grep -q -x -F -f "$patterns" "$file"; then
      continue
    fi
    if ((PLANNING)); then
      printf '  - remove from %s (backup kept):\n' "$file"
      { grep -x -F -f "$patterns" "$file" || true; } | sed 's/^/        /'
    else
      { grep -v -x -F -f "$patterns" "$file" || true; } >"$kept"
      act "back up $file to $file.aidlc-reset-$STAMP.bak" cp -p "$file" "$file.aidlc-reset-$STAMP.bak"
      # Rewrite in place so permissions and symlinked dotfiles are kept.
      act "remove AI-DLC / bun PATH lines from $file" sh -c 'cat "$1" >"$2"' _ "$kept" "$file"
    fi
  done
  rm -f "$patterns" "$kept"
}

step_ide() {
  local app base cli
  for app in "Code" "Code - Insiders" "Code - OSS" "Kiro"; do
    if [ "$(uname -s)" = "Darwin" ]; then
      base="$HOME/Library/Application Support/$app"
    else
      base="${XDG_CONFIG_HOME:-$HOME/.config}/$app"
    fi
    remove_path "$base/User/globalStorage/$EXTENSION_STORAGE"
  done
  ((KEEP_EXTENSION)) && return 0
  for cli in code code-insiders kiro; do
    command -v "$cli" >/dev/null 2>&1 || continue
    if "$cli" --list-extensions 2>/dev/null | grep -qi "^$EXTENSION_ID\$"; then
      act "uninstall AIDLC Studio from '$cli'" "$cli" --uninstall-extension "$EXTENSION_ID"
    fi
  done
}

step_temp() {
  remove_path "${TMPDIR:-/tmp}/amadeus-aidlc-setup"
}

# The files `aidlc config` recorded in an engine folder's manifest
# (`"<path>": "sha256:..."` lines in its "files" map).
manifest_files() {
  sed -n 's/^ *"\([^"]*\/[^"]*\)": "sha256:[0-9a-f]*",\{0,1\}$/\1/p' "$1"
}

# The settings `aidlc config` added to .vscode/settings.json (the "entries" of
# that file in the manifest's "rootContributions").
manifest_settings_keys() {
  sed -n '/"\.vscode\/settings\.json": {/,/^ *}/s/^ *"\([^"]*\)": "sha256:[0-9a-f]*",\{0,1\}$/\1/p' "$1" |
    { grep -v -x hash || true; }
}

# The file without AI-DLC's managed blocks (`BEGIN AI-DLC:<marker>` ...
# `END AI-DLC:<marker>`) and without the `aidlc/` entry Studio adds to .gitignore.
strip_ai_dlc_lines() {
  awk '
    /BEGIN AI-DLC:/ { skip = 1; next }
    skip { if (/END AI-DLC:/) { skip = 0 }; next }
    $0 == "# Amadeus AIDLC working directory" { studio = 1; next }
    studio && $0 == "aidlc/" { studio = 0; next }
    { studio = 0; print }
  ' "$1"
}

write_file() { printf '%s\n' "$2" >"$1"; }

# Remove AI-DLC's lines from a file the project shares with it, and the file
# when nothing else is left.
clean_shared_file() {
  local file="$1" kept
  [ -f "$file" ] || return 0
  kept="$(strip_ai_dlc_lines "$file")"
  if [ "$kept" = "$(cat "$file")" ]; then
    return 0
  fi
  if [ -z "$(printf '%s' "$kept" | tr -d '[:space:]')" ]; then
    remove_path "$file"
  else
    act "remove the AI-DLC lines from $file" write_file "$file" "$kept"
  fi
}

# Remove .vscode/settings.json when it holds only the settings AI-DLC added.
clean_settings() {
  local file="$1" keys="$2" patterns others
  [ -f "$file" ] && [ -s "$keys" ] || return 0
  patterns="$(sed 's/.*/"&":/' "$keys")"
  if ! grep -q -F -e "$patterns" "$file"; then
    return 0
  fi
  others="$(grep -v -E '^[[:space:]]*[{}]?[[:space:]]*$' "$file" | { grep -v -F -e "$patterns" || true; })"
  if [ -z "$others" ]; then
    remove_path "$file"
  elif ((PLANNING)); then
    printf '  - (not done) %s has other settings: remove %s from it by hand if needed\n' \
      "$file" "$(tr '\n' ' ' <"$keys" | sed 's/ $//')"
  fi
}

remove_listed() {
  local dir="$1" rel
  while IFS= read -r rel; do
    rm -f -- "${dir:?}/$rel"
  done <"$2"
}

# Remove the folders of the listed files that are now empty, deepest first,
# up to their top folder (e.g. .kiro/). Folders still holding a file are kept.
remove_emptied_dirs() {
  local dir="$1" rel
  awk -F/ '{ p = $1; print p; for (i = 2; i < NF; i++) { p = p "/" $i; print p } }' "$2" |
    LC_ALL=C sort -u -r |
    while IFS= read -r rel; do
      rmdir -- "${dir:?}/$rel" 2>/dev/null || true
    done
}

# Remove the folders left empty under the given ones (they included).
prune_empty_dirs() {
  find "$@" -depth -type d -empty -delete
}

step_project() {
  [ -n "$PROJECT_DIR" ] || return 0
  local dir="$PROJECT_DIR" entry engine manifest rel listed kiro_listed keys kiro_manifest=0 prune=()
  if [ ! -d "$dir/aidlc" ] && [ ! -d "$dir/.kiro" ] && [ ! -d "$dir/.aidlc" ]; then
    warn "$dir has no AI-DLC install (aidlc/, .kiro/ or .aidlc/); leaving it alone"
    return 0
  fi

  # What `aidlc config` recorded installing outside the folders removed whole
  # below: in .kiro/, which also holds the project's own steering, specs and
  # hooks, and elsewhere (e.g. the GitHub Copilot skills, agents and hooks
  # under .github/).
  listed="$(mktemp)"
  kiro_listed="$(mktemp)"
  keys="$(mktemp)"
  for engine in .kiro .aidlc; do
    manifest="$dir/$engine/tools/data/aidlc-manifest.json"
    [ -f "$manifest" ] || continue
    if [ "$engine" = .kiro ]; then
      kiro_manifest=1
    fi
    manifest_settings_keys "$manifest" >>"$keys"
    while IFS= read -r rel; do
      case "$rel" in /* | *..* | aidlc/* | .aidlc/*) continue ;; esac
      if [ ! -f "$dir/$rel" ]; then
        continue
      fi
      case "$rel" in
        .kiro/*) printf '%s\n' "$rel" >>"$kiro_listed" ;;
        *) printf '%s\n' "$rel" >>"$listed" ;;
      esac
    done < <(manifest_files "$manifest")
  done
  if [ -s "$listed" ]; then
    act "remove the $(sort -u "$listed" | wc -l | tr -d ' ') files AI-DLC recorded in $(cut -d/ -f1 "$listed" | sort -u | tr '\n' ' ' | sed 's/ $//')" \
      remove_listed "$dir" "$listed"
  fi
  if ((kiro_manifest)); then
    if [ -s "$kiro_listed" ]; then
      act "remove the $(sort -u "$kiro_listed" | wc -l | tr -d ' ') files AI-DLC recorded in .kiro" \
        remove_listed "$dir" "$kiro_listed"
    fi
    # The manifest's own folder: the data `aidlc config` generates, not listed in it.
    remove_path "$dir/.kiro/tools/data"
    printf '%s\n' .kiro/tools/data/aidlc-manifest.json >>"$kiro_listed"
    act "remove the folders left empty in .kiro (the project's own files stay)" \
      remove_emptied_dirs "$dir" "$kiro_listed"
  elif [ -d "$dir/.kiro" ] && ((PLANNING)); then
    printf '  - (not done) %s has no AI-DLC manifest: its files are left as they are\n' "$dir/.kiro"
  fi
  clean_settings "$dir/.vscode/settings.json" "$keys"
  clean_shared_file "$dir/.gitignore"
  clean_shared_file "$dir/.github/copilot-instructions.md"
  clean_shared_file "$dir/AGENTS.md"

  for entry in aidlc .aidlc; do
    remove_path "$dir/$entry"
  done
  # An install without a manifest: its usual GitHub Copilot files.
  if [ ! -s "$listed" ]; then
    for entry in "$dir"/.github/hooks/aidlc.json "$dir"/.github/skills/aidlc* "$dir"/.github/agents/aidlc-*; do
      if [ -e "$entry" ]; then
        remove_path "$entry"
      fi
    done
  fi

  for entry in .github .vscode; do
    if [ -d "$dir/$entry" ]; then
      prune+=("$dir/$entry")
    fi
  done
  if ((${#prune[@]} > 0)); then
    act "remove the folders left empty in .github/ and .vscode/" prune_empty_dirs "${prune[@]}"
  fi
  rm -f "$listed" "$keys"
  return 0
}

step_prerequisites() {
  ((PREREQUISITES)) || return 0
  local formula
  case "$(uname -s)" in
    Darwin)
      command -v brew >/dev/null 2>&1 || return 0
      for formula in python@3.12 git; do
        if brew list --formula "$formula" >/dev/null 2>&1; then
          act "run 'brew uninstall $formula'" brew uninstall "$formula"
        fi
      done
      ;;
    *)
      ((PLANNING)) && printf '  - (not done) Linux: git and python3 are system packages; remove them by hand if needed\n'
      ;;
  esac
  return 0
}

run_steps() {
  step_cli
  step_bun
  step_profiles
  step_ide
  step_temp
  step_project
  step_prerequisites
}

echo "This resets AI-DLC on this machine for user $(id -un):"
run_steps
if ((DRY_RUN)); then
  echo "Dry run: nothing was changed."
  exit 0
fi
if ((!ASSUME_YES)); then
  printf 'Type RESET to continue: '
  read -r answer
  [ "$answer" = "RESET" ] || { echo "Cancelled; nothing was changed."; exit 1; }
fi

PLANNING=0
run_steps
cat <<'EOF'

Done. Quit the IDE completely and open a NEW terminal before testing, so
nothing still carries the old PATH.
EOF
