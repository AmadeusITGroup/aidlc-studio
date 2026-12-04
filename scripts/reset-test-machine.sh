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
#   - with --project DIR: AI-DLC's files in that test project;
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

step_project() {
  [ -n "$PROJECT" ] || return 0
  local dir entry
  dir="$(cd "$PROJECT" && pwd)"
  if [ ! -d "$dir/aidlc" ] && [ ! -d "$dir/.kiro" ] && [ ! -d "$dir/.aidlc" ]; then
    warn "$dir has no AI-DLC install (aidlc/, .kiro/ or .aidlc/); leaving it alone"
    return 0
  fi
  for entry in aidlc .kiro .aidlc AGENTS.md .github/hooks/aidlc.json; do
    remove_path "$dir/$entry"
  done
  for entry in "$dir"/.github/skills/aidlc* "$dir"/.github/agents/aidlc-*; do
    [ -e "$entry" ] && remove_path "$entry"
  done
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
