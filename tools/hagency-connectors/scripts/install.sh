#!/usr/bin/env bash
set -euo pipefail

SKIP_BUILD=0
MODIFY_PATH=1
for arg in "$@"; do
  case "$arg" in
    --skip-build)
      SKIP_BUILD=1
      ;;
    --no-modify-path)
      MODIFY_PATH=0
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./scripts/install.sh [--skip-build] [--no-modify-path]

Builds, packs, and globally installs the local fdg CLI via pnpm.
Supports Linux, macOS, and Windows Git Bash.
EOF
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $arg" >&2
      echo "Usage: ./scripts/install.sh [--skip-build] [--no-modify-path]" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

if [ ! -f "$REPO_ROOT/package.json" ]; then
  echo "Error: Could not locate package.json in $REPO_ROOT." >&2
  exit 1
fi

UNAME_S="$(uname -s 2>/dev/null || echo unknown)"
IS_WINDOWS_BASH=0
IS_DARWIN=0
case "$UNAME_S" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS_BASH=1 ;;
  Darwin*) IS_DARWIN=1 ;;
esac

if (( IS_WINDOWS_BASH == 1 )) && ! command -v cygpath >/dev/null 2>&1; then
  echo "Error: cygpath is required in Windows Git Bash / MSYS environments." >&2
  exit 1
fi

to_native_path() {
  if (( IS_WINDOWS_BASH == 1 )); then
    cygpath -w "$1"
  else
    printf '%s\n' "$1"
  fi
}

to_posix_path() {
  if (( IS_WINDOWS_BASH == 1 )); then
    cygpath -u "$1"
  else
    printf '%s\n' "$1"
  fi
}

strip_trailing_slash() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}

normalize_compare_path() {
  local p
  p="$(strip_trailing_slash "$1")"
  if (( IS_WINDOWS_BASH == 1 )); then
    printf '%s\n' "$p" | tr '[:upper:]' '[:lower:]'
  else
    printf '%s\n' "$p"
  fi
}

path_contains_dir() {
  local path_list="$1"
  local target
  target="$(normalize_compare_path "$2")"
  local IFS=':'
  local entry
  for entry in $path_list; do
    [ -z "$entry" ] && continue
    if [[ "$(normalize_compare_path "$entry")" == "$target" ]]; then
      return 0
    fi
  done
  return 1
}

last_nonempty_line() {
  printf '%s\n' "$1" | tr -d '\r' | awk 'NF { last = $0 } END { if (last != "") print last }'
}

CALLER_PATH="${PATH:-}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node was not found in PATH. Please install Node.js (>=24.12 <25 || >=26 <27) first." >&2
  exit 1
fi

node -e '
  const raw = process.versions.node || "";
  const pre = raw.includes("-");
  const [maj, min] = raw.split(".").map((n) => Number.parseInt(n, 10));
  const ok = !pre && ((maj === 24 && min >= 12) || maj === 26);
  if (!ok) {
    console.error("Error: Feedgarden requires Node.js >=24.12 <25 || >=26 <27 (found v" + raw + ").");
    process.exit(1);
  }
'

USED_DEFAULT_WIN_PNPM_HOME=0
if [ -n "${PNPM_HOME:-}" ]; then
  PNPM_HOME_POSIX="$(strip_trailing_slash "$(to_posix_path "$PNPM_HOME")")"
elif (( IS_WINDOWS_BASH == 1 )); then
  USED_DEFAULT_WIN_PNPM_HOME=1
  if [ -n "${LOCALAPPDATA:-}" ]; then
    LOCAL_APPDATA_POSIX="$(strip_trailing_slash "$(to_posix_path "$LOCALAPPDATA")")"
  else
    LOCAL_APPDATA_RAW="$(node -p "process.env.LOCALAPPDATA || require('node:path').join(require('node:os').homedir(), 'AppData', 'Local')" | tr -d '\r')"
    LOCAL_APPDATA_POSIX="$(strip_trailing_slash "$(to_posix_path "$LOCAL_APPDATA_RAW")")"
  fi
  PNPM_HOME_POSIX="$LOCAL_APPDATA_POSIX/pnpm"
elif (( IS_DARWIN == 1 )); then
  PNPM_HOME_POSIX="$(strip_trailing_slash "$HOME")/Library/pnpm"
else
  XDG_DATA_BASE="${XDG_DATA_HOME:-$(strip_trailing_slash "$HOME")/.local/share}"
  PNPM_HOME_POSIX="$(strip_trailing_slash "$XDG_DATA_BASE")/pnpm"
fi

if ! command -v pnpm >/dev/null 2>&1; then
  for candidate_dir in "$PNPM_HOME_POSIX/bin" "$PNPM_HOME_POSIX"; do
    if [ -x "$candidate_dir/pnpm" ] || [ -f "$candidate_dir/pnpm.exe" ] || [ -f "$candidate_dir/pnpm.cmd" ]; then
      export PATH="$candidate_dir:${PATH:-}"
      break
    fi
  done
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "Error: pnpm was not found in PATH. Please install pnpm first (for example: npm install --global pnpm)." >&2
  exit 1
fi

# Node.js engine compatibility is verified above; allow modern pnpm 10/11/12+ without Corepack version-switching.
export PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false
export PNPM_CONFIG_PACKAGE_MANAGER_STRICT=false
export npm_config_manage_package_manager_versions=false
export npm_config_package_manager_strict=false

PNPM_VER_CHECK="$(pnpm --version 2>/dev/null | tr -d '\r' | awk 'NF { last = $0 } END { if (last != "") print last }')"
PNPM_VER_MAJOR="${PNPM_VER_CHECK%%.*}"
if [[ ! "$PNPM_VER_MAJOR" =~ ^[0-9]+$ ]] || (( PNPM_VER_MAJOR < 10 )); then
  echo "Error: Feedgarden requires pnpm 10 or newer (found ${PNPM_VER_CHECK:-unknown})." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fdg-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

PNPM_HOME_NATIVE="$(to_native_path "$PNPM_HOME_POSIX")"
export PNPM_HOME="$PNPM_HOME_NATIVE"

RAW_GLOBAL_BIN="$(cd "$TMP_DIR" && pnpm bin -g 2>/dev/null || true)"
RAW_GLOBAL_BIN="$(last_nonempty_line "$RAW_GLOBAL_BIN")"

if [ -n "$RAW_GLOBAL_BIN" ]; then
  GLOBAL_BIN_POSIX="$(strip_trailing_slash "$(to_posix_path "$RAW_GLOBAL_BIN")")"
else
  CUSTOM_GLOBAL_BIN="$(cd "$TMP_DIR" && pnpm config get global-bin-dir 2>/dev/null || true)"
  CUSTOM_GLOBAL_BIN="$(last_nonempty_line "$CUSTOM_GLOBAL_BIN")"
  if [ -n "$CUSTOM_GLOBAL_BIN" ] && [ "$CUSTOM_GLOBAL_BIN" != "undefined" ] && [ "$CUSTOM_GLOBAL_BIN" != "null" ]; then
    GLOBAL_BIN_POSIX="$(strip_trailing_slash "$(to_posix_path "$CUSTOM_GLOBAL_BIN")")"
  else
    PNPM_VERSION_RAW="$(cd "$TMP_DIR" && pnpm --version 2>/dev/null || true)"
    PNPM_VERSION_LINE="$(last_nonempty_line "$PNPM_VERSION_RAW")"
    PNPM_MAJOR="${PNPM_VERSION_LINE%%.*}"
    if [[ "$PNPM_MAJOR" =~ ^[0-9]+$ ]] && (( PNPM_MAJOR >= 11 )); then
      GLOBAL_BIN_POSIX="$PNPM_HOME_POSIX/bin"
    else
      GLOBAL_BIN_POSIX="$PNPM_HOME_POSIX"
    fi
  fi
fi

mkdir -p "$GLOBAL_BIN_POSIX"
if ! path_contains_dir "${PATH:-}" "$GLOBAL_BIN_POSIX"; then
  export PATH="$GLOBAL_BIN_POSIX:${PATH:-}"
fi

VERIFIED_RAW_BIN="$(cd "$TMP_DIR" && pnpm bin -g)"
VERIFIED_RAW_BIN="$(last_nonempty_line "$VERIFIED_RAW_BIN")"
if [ -n "$VERIFIED_RAW_BIN" ]; then
  VERIFIED_BIN_POSIX="$(strip_trailing_slash "$(to_posix_path "$VERIFIED_RAW_BIN")")"
  if [ "$VERIFIED_BIN_POSIX" != "$GLOBAL_BIN_POSIX" ]; then
    GLOBAL_BIN_POSIX="$VERIFIED_BIN_POSIX"
    mkdir -p "$GLOBAL_BIN_POSIX"
    if ! path_contains_dir "${PATH:-}" "$GLOBAL_BIN_POSIX"; then
      export PATH="$GLOBAL_BIN_POSIX:${PATH:-}"
    fi
  fi
fi

if (( SKIP_BUILD == 1 )); then
  if [ ! -f "$REPO_ROOT/dist/src/cli.js" ]; then
    echo "Error: dist/src/cli.js is missing. Run ./scripts/install.sh without --skip-build first." >&2
    exit 1
  fi
else
  echo "Installing workspace dependencies and building feedgarden..."
  (cd "$REPO_ROOT" && pnpm install --frozen-lockfile </dev/null && pnpm run build </dev/null)
fi

PACK_DIR="$TMP_DIR/pack"
mkdir -p "$PACK_DIR"
PACK_DIR_NATIVE="$(to_native_path "$PACK_DIR")"
echo "Packing local feedgarden tarball..."
(cd "$REPO_ROOT" && pnpm pack --pack-destination "$PACK_DIR_NATIVE" </dev/null >/dev/null)

shopt -s nullglob
PACKED_FILES=("$PACK_DIR"/*.tgz)
shopt -u nullglob
if (( ${#PACKED_FILES[@]} != 1 )); then
  echo "Error: Expected exactly 1 packed tarball in $PACK_DIR, found ${#PACKED_FILES[@]}." >&2
  exit 1
fi

# pnpm records a file: reference to the installed tarball in its global package.json;
# keeping the latest archive under $PNPM_HOME/feedgarden ensures subsequent 'pnpm add -g' commands remain valid.
PERSIST_PKG_DIR="$PNPM_HOME_POSIX/feedgarden"
mkdir -p "$PERSIST_PKG_DIR"
rm -f "$PERSIST_PKG_DIR"/feedgarden-*.tgz
PERSIST_TARBALL_POSIX="$PERSIST_PKG_DIR/$(basename "${PACKED_FILES[0]}")"
cp -f "${PACKED_FILES[0]}" "$PERSIST_TARBALL_POSIX"
PERSIST_TARBALL_NATIVE="$(to_native_path "$PERSIST_TARBALL_POSIX")"

echo "Installing fdg globally via pnpm..."
(cd "$TMP_DIR" && pnpm add --global --force "$PERSIST_TARBALL_NATIVE" </dev/null)

UPDATED_PROFILE=""
if (( MODIFY_PATH == 1 )) && ! path_contains_dir "$CALLER_PATH" "$GLOBAL_BIN_POSIX"; then
  UPDATED_PROFILE="$(
    HGCN_IS_WINDOWS_BASH="$IS_WINDOWS_BASH" \
    HGCN_IS_DARWIN="$IS_DARWIN" \
    HGCN_USED_DEFAULT_WIN_PNPM_HOME="$USED_DEFAULT_WIN_PNPM_HOME" \
    HGCN_HOME="$(to_native_path "$HOME")" \
    HGCN_SHELL="${SHELL:-sh}" \
    HGCN_PNPM_HOME_POSIX="$PNPM_HOME_POSIX" \
    HGCN_GLOBAL_BIN_POSIX="$GLOBAL_BIN_POSIX" \
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");

      const isWinBash = process.env.HGCN_IS_WINDOWS_BASH === "1";
      const isDarwin = process.env.HGCN_IS_DARWIN === "1";
      const usedDefaultWinHome = process.env.HGCN_USED_DEFAULT_WIN_PNPM_HOME === "1";
      const home = process.env.HGCN_HOME;
      const shellName = path.basename(process.env.HGCN_SHELL || "sh");
      const pnpmHomePosix = process.env.HGCN_PNPM_HOME_POSIX;
      const globalBinPosix = process.env.HGCN_GLOBAL_BIN_POSIX;

      const sq = (value) => "\x27" + String(value).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
      const startMarker = "# >>> feedgarden pnpm >>>";
      const endMarker = "# <<< feedgarden pnpm <<<";

      function upsertBlock(filePath, blockLines) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const block = [startMarker, ...blockLines, endMarker].join("\n");
        let existing = "";
        if (fs.existsSync(filePath)) {
          existing = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
        }
        const pattern = new RegExp(
          "^" +
            startMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "[\\s\\S]*?^" +
            endMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "\\n?",
          "m",
        );
        let next;
        if (pattern.test(existing)) {
          next = existing.replace(pattern, block + "\n");
        } else if (existing.length === 0) {
          next = block + "\n";
        } else {
          next = (existing.endsWith("\n") ? existing : existing + "\n") + "\n" + block + "\n";
        }
        if (next !== existing) {
          fs.writeFileSync(filePath, next, "utf8");
        }
      }

      function ensureBashProfileSourcesBashrc(profilePath) {
        let content = "";
        if (fs.existsSync(profilePath)) {
          content = fs.readFileSync(profilePath, "utf8").replace(/\r\n/g, "\n");
        }
        const uncommented = content
          .split("\n")
          .map((line) => line.replace(/^\s*#.*$/, ""))
          .join("\n");
        if (/(?:^|[;&|]\s*)(?:\.|source)\s+[^\n]*\.bashrc\b/m.test(uncommented)) return;
        const snippet = "[ -f \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\"\n";
        const next =
          content.length === 0
            ? snippet
            : (content.endsWith("\n") ? content : content + "\n") + "\n" + snippet;
        fs.writeFileSync(profilePath, next, "utf8");
      }

      let targetFile;
      if (isWinBash) {
        targetFile = path.join(home, ".bashrc");
        const pnpmExpr = usedDefaultWinHome
          ? "\"$(cygpath -w \"${PNPM_HOME:-$LOCALAPPDATA/pnpm}\")\""
          : "\"$(cygpath -w \"${PNPM_HOME:-" + pnpmHomePosix.replace(/(["\\$`])/g, "\\$1") + "}\")\"";
        const customBin =
          globalBinPosix !== pnpmHomePosix && globalBinPosix !== pnpmHomePosix + "/bin";
        const lines = customBin
          ? [
              "export PNPM_HOME=" + pnpmExpr,
              "_hgcn_pnpm_bin=" + sq(globalBinPosix),
              "case \":$PATH:\" in",
              "  *\":$_hgcn_pnpm_bin:\"*) ;;",
              "  *) export PATH=\"$_hgcn_pnpm_bin:$PATH\" ;;",
              "esac",
              "unset _hgcn_pnpm_bin",
            ]
          : [
              "export PNPM_HOME=" + pnpmExpr,
              "_hgcn_pnpm_bin=\"$(cygpath -u \"$PNPM_HOME\")/bin\"",
              "[ -d \"$_hgcn_pnpm_bin\" ] || _hgcn_pnpm_bin=\"$(cygpath -u \"$PNPM_HOME\")\"",
              "case \":$PATH:\" in",
              "  *\":$_hgcn_pnpm_bin:\"*) ;;",
              "  *) export PATH=\"$_hgcn_pnpm_bin:$PATH\" ;;",
              "esac",
              "unset _hgcn_pnpm_bin",
            ];
        upsertBlock(targetFile, lines);
        ensureBashProfileSourcesBashrc(path.join(home, ".bash_profile"));
      } else if (shellName === "fish") {
        targetFile = path.join(home, ".config", "fish", "conf.d", "feedgarden-pnpm.fish");
        upsertBlock(targetFile, [
          "set -gx PNPM_HOME " + sq(pnpmHomePosix),
          "fish_add_path -g " + sq(globalBinPosix),
        ]);
      } else {
        const rcName =
          shellName === "zsh" ? ".zshrc" : shellName === "bash" ? ".bashrc" : ".profile";
        targetFile = path.join(home, rcName);
        upsertBlock(targetFile, [
          "export PNPM_HOME=" + sq(pnpmHomePosix),
          "case \":$PATH:\" in",
          "  *:" + sq(globalBinPosix) + ":*) ;;",
          "  *) export PATH=" + sq(globalBinPosix) + ":\"$PATH\" ;;",
          "esac",
        ]);
        if (rcName === ".bashrc") {
          if (isDarwin) {
            ensureBashProfileSourcesBashrc(path.join(home, ".bash_profile"));
          } else {
            const loginProfile = [".bash_profile", ".bash_login", ".profile"]
              .map((name) => path.join(home, name))
              .find((candidate) => fs.existsSync(candidate)) || path.join(home, ".profile");
            ensureBashProfileSourcesBashrc(loginProfile);
          }
        }
      }
      process.stdout.write(targetFile);
    '
  )"
  if [ -n "$UPDATED_PROFILE" ]; then
    UPDATED_PROFILE="$(to_posix_path "$UPDATED_PROFILE")"
  fi
fi

hash -r 2>/dev/null || true
if [ ! -e "$GLOBAL_BIN_POSIX/fdg" ] && [ ! -e "$GLOBAL_BIN_POSIX/fdg.cmd" ]; then
  echo "Error: fdg executable was not created in $GLOBAL_BIN_POSIX after installation." >&2
  exit 1
fi

CALLER_EXISTING_FDG="$(PATH="$CALLER_PATH" command -v fdg 2>/dev/null || true)"
HGCN_PATH="$(command -v fdg || true)"
if [ -z "$HGCN_PATH" ]; then
  echo "Error: fdg executable was not found on PATH after installation (expected in $GLOBAL_BIN_POSIX)." >&2
  exit 1
fi
HGCN_RESOLVED_DIR="$(normalize_compare_path "$(dirname "$HGCN_PATH")")"
if [[ "$HGCN_RESOLVED_DIR" != "$(normalize_compare_path "$GLOBAL_BIN_POSIX")" ]]; then
  echo "Error: PATH resolves fdg to $HGCN_PATH instead of $GLOBAL_BIN_POSIX/fdg (PATH shadowing conflict)." >&2
  exit 1
fi

VERSION_OUT="$(fdg version)"
INSTALLED_VERSION="$(
  HGCN_VERSION_OUT="$VERSION_OUT" node -e '
    const lines = (process.env.HGCN_VERSION_OUT || "").split(/\r?\n/).filter((l) => l.startsWith("{"));
    const envelope = JSON.parse(lines[lines.length - 1] || "{}");
    if (envelope.state !== "completed" || envelope.result?.package !== "feedgarden") {
      console.error("Unexpected fdg version output:", process.env.HGCN_VERSION_OUT);
      process.exit(1);
    }
    process.stdout.write(String(envelope.result.packageVersion || envelope.packageVersion || ""));
  '
)"

echo "Installed fdg ${INSTALLED_VERSION} (${HGCN_PATH})"
if [ -n "$CALLER_EXISTING_FDG" ] && [[ "$(normalize_compare_path "$(dirname "$CALLER_EXISTING_FDG")")" != "$(normalize_compare_path "$GLOBAL_BIN_POSIX")" ]]; then
  echo "Warning: Another fdg binary exists at ${CALLER_EXISTING_FDG}. Ensure ${GLOBAL_BIN_POSIX} precedes $(dirname "$CALLER_EXISTING_FDG") in PATH." >&2
fi
if [ -n "$UPDATED_PROFILE" ]; then
  echo "Configured PATH in ${UPDATED_PROFILE}. Reload your shell profile (or reopen your terminal) to use fdg in the current shell."
elif (( MODIFY_PATH == 0 )) && ! path_contains_dir "$CALLER_PATH" "$GLOBAL_BIN_POSIX"; then
  echo "Add ${GLOBAL_BIN_POSIX} to your PATH to invoke fdg directly (--no-modify-path skipped profile edits)."
fi
echo "Next: run 'hgcn setup' once for a new instance, or 'fdg doctor' for an existing instance."
