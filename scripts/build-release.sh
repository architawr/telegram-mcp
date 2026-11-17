#!/usr/bin/env bash
set -euo pipefail
umask 077

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RELEASE_CHECK_DIR=""
BUILD_DIR=""
REPRO_DIR=""
PRE_SOURCE_MANIFEST=""
POST_SOURCE_MANIFEST=""
EXPECTED_COMPILE_MANIFEST=""
BUILD_COMPILE_MANIFEST=""
REPRO_COMPILE_MANIFEST=""

cleanup() {
  find "$PROJECT_DIR" -maxdepth 1 -type f -name '.*.bun-build' -delete
  if [ -n "$RELEASE_CHECK_DIR" ] && [ -d "$RELEASE_CHECK_DIR" ]; then
    rm -rf "$RELEASE_CHECK_DIR"
  fi
  if [ -n "$BUILD_DIR" ] && [ -d "$BUILD_DIR" ]; then
    rm -rf "$BUILD_DIR"
  fi
  if [ -n "$REPRO_DIR" ] && [ -d "$REPRO_DIR" ]; then
    rm -rf "$REPRO_DIR"
  fi
  if [ -n "$PRE_SOURCE_MANIFEST" ] && [ -f "$PRE_SOURCE_MANIFEST" ]; then
    rm -f "$PRE_SOURCE_MANIFEST"
  fi
  if [ -n "$POST_SOURCE_MANIFEST" ] && [ -f "$POST_SOURCE_MANIFEST" ]; then
    rm -f "$POST_SOURCE_MANIFEST"
  fi
  for manifest_path in "$EXPECTED_COMPILE_MANIFEST" "$BUILD_COMPILE_MANIFEST" "$REPRO_COMPILE_MANIFEST"; do
    if [ -n "$manifest_path" ] && [ -f "$manifest_path" ]; then
      rm -f "$manifest_path"
    fi
  done
}
trap cleanup EXIT
cleanup
cd "$PROJECT_DIR"

for required in package.json bun.lock source/main.ts README.md docs/authorization.md docs/prompt-example.ru.md docs/agents.md scripts/macos/launcher.sh config.example.json scripts/macos/open-workspace.command; do
  if [ ! -f "$required" ]; then
    printf 'Missing required build input: %s\n' "$required" >&2
    exit 1
  fi
done

if ! command -v bun >/dev/null 2>&1; then
  printf 'Bun is required. Install the exact pinned runtime first.\n' >&2
  exit 1
fi

EXPECTED_BUN_VERSION="$(sed -nE 's/.*"packageManager"[[:space:]]*:[[:space:]]*"bun@([^"]+)".*/\1/p' package.json)"
ACTUAL_BUN_VERSION="$(bun --version)"
if [ -z "$EXPECTED_BUN_VERSION" ] || [ "$ACTUAL_BUN_VERSION" != "$EXPECTED_BUN_VERSION" ]; then
  printf 'Bun version mismatch: package.json requires %s, found %s.\n' "$EXPECTED_BUN_VERSION" "$ACTUAL_BUN_VERSION" >&2
  exit 1
fi

hash_source_inputs() {
  (
    cd "$PROJECT_DIR"
    shasum -a 256 package.json bun.lock tsconfig.json .gitignore README.md README.ru.md config.example.json install.sh install.ps1
    find source tests scripts docs -type f -print0 | sort -z | xargs -0 shasum -a 256
  )
}

hash_compile_inputs() {
  local directory="$1"
  (
    cd "$directory"
    shasum -a 256 package.json bun.lock tsconfig.json
    find source tests -type f -print0 | sort -z | xargs -0 shasum -a 256
  )
}

PRE_SOURCE_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/telegram-mcp-source-before.XXXXXX")"
POST_SOURCE_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/telegram-mcp-source-after.XXXXXX")"
hash_source_inputs > "$PRE_SOURCE_MANIFEST"
EXPECTED_COMPILE_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/telegram-mcp-compile-expected.XXXXXX")"
BUILD_COMPILE_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/telegram-mcp-compile-build.XXXXXX")"
REPRO_COMPILE_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/telegram-mcp-compile-repro.XXXXXX")"
hash_compile_inputs "$PROJECT_DIR" > "$EXPECTED_COMPILE_MANIFEST"

BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/telegram-mcp-clean-build.XXXXXX")"
REPRO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/telegram-mcp-repro-build.XXXXXX")"
for directory in "$BUILD_DIR" "$REPRO_DIR"; do
  install -m 600 package.json bun.lock tsconfig.json "$directory/"
  # The suite drives the shell side too: launcher.sh for "the installation is
  # described by config.json alone", install.sh and scripts/ for the
  # registration targets. None of them is a compile input, so they stay out of
  # the manifests compared below.
  install -m 700 install.sh "$directory/"
  cp -R scripts "$directory/scripts"
  cp -R source "$directory/source"
  cp -R tests "$directory/tests"
done
hash_compile_inputs "$BUILD_DIR" > "$BUILD_COMPILE_MANIFEST"
hash_compile_inputs "$REPRO_DIR" > "$REPRO_COMPILE_MANIFEST"
if ! cmp -s "$EXPECTED_COMPILE_MANIFEST" "$BUILD_COMPILE_MANIFEST" \
  || ! cmp -s "$EXPECTED_COMPILE_MANIFEST" "$REPRO_COMPILE_MANIFEST"; then
  printf 'Isolated build inputs do not match the pre-build source snapshot.\n' >&2
  exit 1
fi

# All verification and compilation run against fresh dependency trees created
# only from the pinned lockfile. The workspace node_modules is never trusted.
(
  cd "$BUILD_DIR"
  bun install --frozen-lockfile --ignore-scripts
  bun audit --audit-level high
  bun run typecheck
  bun test
  bun run self-test
  bun run build
  codesign --force --sign - dist/telegram-mcp
  codesign --verify --strict --verbose=2 dist/telegram-mcp
  ./dist/telegram-mcp --self-test
)

# A second clean build in a different absolute path must be byte-identical,
# proving that a local path or pre-existing dependency tree did not leak in.
(
  cd "$REPRO_DIR"
  bun install --frozen-lockfile --ignore-scripts
  bun run build
  codesign --force --sign - dist/telegram-mcp
)
if ! cmp -s "$BUILD_DIR/dist/telegram-mcp" "$REPRO_DIR/dist/telegram-mcp"; then
  printf 'Two isolated builds from the same lockfile were not byte-identical.\n' >&2
  exit 1
fi
if strings "$BUILD_DIR/dist/telegram-mcp" | grep -F "$BUILD_DIR" >/dev/null \
  || strings "$BUILD_DIR/dist/telegram-mcp" | grep -F "$REPRO_DIR" >/dev/null; then
  printf 'Compiled binary contains an isolated build path.\n' >&2
  exit 1
fi

mkdir -p "$PROJECT_DIR/dist"
install -m 700 "$BUILD_DIR/dist/telegram-mcp" "$PROJECT_DIR/dist/telegram-mcp"
codesign --verify --strict --verbose=2 "$PROJECT_DIR/dist/telegram-mcp"
"$PROJECT_DIR/dist/telegram-mcp" --self-test

hash_source_inputs > "$POST_SOURCE_MANIFEST"
if ! cmp -s "$PRE_SOURCE_MANIFEST" "$POST_SOURCE_MANIFEST"; then
  printf 'Source inputs changed while the release was being built; refusing a mixed-snapshot manifest.\n' >&2
  diff -u "$PRE_SOURCE_MANIFEST" "$POST_SOURCE_MANIFEST" >&2 || true
  exit 1
fi

if strings "$PROJECT_DIR/dist/telegram-mcp" | grep -Eq '/Users/[A-Za-z0-9._-]+/'; then
  printf 'Compiled binary contains a developer-specific absolute path.\n' >&2
  exit 1
fi
INSTALLED_API_HASH="${TELEGRAM_MCP_API_HASH_FILE:-$HOME/Library/Application Support/TelegramMCP/secrets/api_hash}"
if [ -f "$INSTALLED_API_HASH" ] && grep -a -F -q -f "$INSTALLED_API_HASH" "$PROJECT_DIR/dist/telegram-mcp"; then
  printf 'Compiled binary unexpectedly contains the API hash.\n' >&2
  exit 1
fi

{
  shasum -a 256 "$PROJECT_DIR/dist/telegram-mcp" | awk '{print $1 "  telegram-mcp"}'
  shasum -a 256 "$PROJECT_DIR/README.md" | awk '{print $1 "  README.md"}'
  shasum -a 256 "$PROJECT_DIR/docs/authorization.md" | awk '{print $1 "  AUTHORIZATION.md"}'
  shasum -a 256 "$PROJECT_DIR/docs/prompt-example.ru.md" | awk '{print $1 "  PROMPT.md"}'
  shasum -a 256 "$PROJECT_DIR/docs/agents.md" | awk '{print $1 "  AGENTS.md"}'
  shasum -a 256 "$PROJECT_DIR/scripts/macos/launcher.sh" | awk '{print $1 "  launcher.sh"}'
  shasum -a 256 "$PROJECT_DIR/scripts/macos/open-workspace.command" | awk '{print $1 "  Open-Telegram-Campaign-Workspace.command"}'
} > "$PROJECT_DIR/dist/SHA256SUMS"

{
  sed -n 'p' "$POST_SOURCE_MANIFEST"
  (cd "$PROJECT_DIR" && shasum -a 256 dist/telegram-mcp)
} > "$PROJECT_DIR/dist/SOURCE-SHA256SUMS"

RELEASE_CHECK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/telegram-mcp-release-check.XXXXXX")"
install -m 700 dist/telegram-mcp "$RELEASE_CHECK_DIR/telegram-mcp"
install -m 600 README.md "$RELEASE_CHECK_DIR/"
install -m 600 docs/authorization.md "$RELEASE_CHECK_DIR/AUTHORIZATION.md"
install -m 600 docs/prompt-example.ru.md "$RELEASE_CHECK_DIR/PROMPT.md"
install -m 600 docs/agents.md "$RELEASE_CHECK_DIR/AGENTS.md"
install -m 700 scripts/macos/launcher.sh "$RELEASE_CHECK_DIR/launcher.sh"
install -m 700 scripts/macos/open-workspace.command "$RELEASE_CHECK_DIR/Open-Telegram-Campaign-Workspace.command"
install -m 600 dist/SHA256SUMS "$RELEASE_CHECK_DIR/SHA256SUMS"
(cd "$RELEASE_CHECK_DIR" && shasum -a 256 -c SHA256SUMS)
(cd "$PROJECT_DIR" && shasum -a 256 -c dist/SOURCE-SHA256SUMS)

printf 'Release built and verified with Bun %s: %s\n' "$ACTUAL_BUN_VERSION" "$PROJECT_DIR/dist/telegram-mcp"
