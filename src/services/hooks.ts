import { execFileSync } from "child_process";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const START_MARKER = "# --- devctx hook start ---";
const END_MARKER = "# --- devctx hook end ---";
const GATE_LINE = "# Gate: refuse unchecked code on protected branches";

/** Compiled next to this file's parent: dist/gate-cli.js */
export const GATE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "gate-cli.js");

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// ── Hook script templates ────────────────────────────────────

function generatePostCommitHook(): string {
  return `
${START_MARKER}
# Log commits to .devctx/activity.log
(
  set +e
  [ "$DEVCTX_SKIP_HOOKS" = "1" ] && exit 0
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
  DEVCTX_DIR="$REPO_ROOT/.devctx"
  [ -d "$DEVCTX_DIR" ] || exit 0

  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || BRANCH="unknown"
  HASH="$(git rev-parse HEAD 2>/dev/null)" || HASH=""
  SHORT_HASH="$(git rev-parse --short HEAD 2>/dev/null)" || SHORT_HASH=""
  SUBJECT="$(git log -1 --format=%s 2>/dev/null)" || SUBJECT=""
  AUTHOR="$(git log -1 --format=%an 2>/dev/null)" || AUTHOR=""
  TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null)" || TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  # Escape double quotes in subject
  SUBJECT="$(printf '%s' "$SUBJECT" | sed 's/"/\\\\"/g')"
  AUTHOR="$(printf '%s' "$AUTHOR" | sed 's/"/\\\\"/g')"

  printf '{"timestamp":"%s","type":"commit","message":"%s","branch":"%s","metadata":{"hash":"%s","short_hash":"%s","author":"%s","source":"hook"}}\\n' \\
    "$TIMESTAMP" "$SUBJECT" "$BRANCH" "$HASH" "$SHORT_HASH" "$AUTHOR" \\
    >> "$DEVCTX_DIR/activity.log" 2>/dev/null
) || true
${END_MARKER}`;
}

function generatePostCheckoutHook(): string {
  return `
${START_MARKER}
# Log branch switches to .devctx/activity.log
(
  set +e
  [ "$DEVCTX_SKIP_HOOKS" = "1" ] && exit 0
  # Only fire on branch checkout (3rd arg = 1), not file checkout (0)
  [ "$3" = "1" ] || exit 0

  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
  DEVCTX_DIR="$REPO_ROOT/.devctx"
  [ -d "$DEVCTX_DIR" ] || exit 0

  NEW_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || NEW_BRANCH="unknown"
  # Resolve old branch from the previous HEAD ref
  OLD_BRANCH="$(git name-rev --name-only "$1" 2>/dev/null)" || OLD_BRANCH="unknown"
  TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null)" || TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  printf '{"timestamp":"%s","type":"branch_switch","message":"Switched from %s to %s","branch":"%s","metadata":{"from_branch":"%s","to_branch":"%s","source":"hook"}}\\n' \\
    "$TIMESTAMP" "$OLD_BRANCH" "$NEW_BRANCH" "$NEW_BRANCH" "$OLD_BRANCH" "$NEW_BRANCH" \\
    >> "$DEVCTX_DIR/activity.log" 2>/dev/null
) || true
${END_MARKER}`;
}

function generatePostMergeHook(): string {
  return `
${START_MARKER}
# Log merges to .devctx/activity.log
(
  set +e
  [ "$DEVCTX_SKIP_HOOKS" = "1" ] && exit 0
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
  DEVCTX_DIR="$REPO_ROOT/.devctx"
  [ -d "$DEVCTX_DIR" ] || exit 0

  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || BRANCH="unknown"
  SQUASH="false"
  [ "$1" = "1" ] && SQUASH="true"
  TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null)" || TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  printf '{"timestamp":"%s","type":"merge","message":"Merged into %s","branch":"%s","metadata":{"squash":"%s","source":"hook"}}\\n' \\
    "$TIMESTAMP" "$BRANCH" "$BRANCH" "$SQUASH" \\
    >> "$DEVCTX_DIR/activity.log" 2>/dev/null
) || true
${END_MARKER}`;
}

/**
 * The gate runs before the log entry, so a refused push is not logged as one.
 * It ignores DEVCTX_SKIP_HOOKS, which only exists to avoid double logging. Node
 * starts only when a commit involved carries a devctx.config.json, and if the
 * gate cannot run there, the push is refused rather than waved through.
 */
function generatePrePushHook(gateCli: string): string {
  return `
${START_MARKER}
${GATE_LINE}
DEVCTX_REFS="$(cat)"
DEVCTX_GATED=0
for DEVCTX_WORD in \${DEVCTX_REFS:-HEAD}; do
  if git cat-file -e "$DEVCTX_WORD:devctx.config.json" 2>/dev/null; then DEVCTX_GATED=1; fi
done
if [ "$DEVCTX_GATED" = "1" ]; then
  DEVCTX_GATE_CLI=${shellQuote(gateCli)}
  DEVCTX_NODE="$(command -v node 2>/dev/null)" || DEVCTX_NODE=${shellQuote(process.execPath)}
  if [ ! -f "$DEVCTX_GATE_CLI" ] || [ ! -x "$DEVCTX_NODE" ]; then
    echo "devctx: push refused, because the gate could not run ($DEVCTX_NODE $DEVCTX_GATE_CLI)." >&2
    echo "Rebuild devctx and run devctx_start here, or push with --no-verify." >&2
    exit 1
  fi
  printf '%s\\n' "$DEVCTX_REFS" | "$DEVCTX_NODE" "$DEVCTX_GATE_CLI" verify "$1" || exit 1
fi
# Log pushes to .devctx/activity.log
(
  set +e
  [ "$DEVCTX_SKIP_HOOKS" = "1" ] && exit 0
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
  DEVCTX_DIR="$REPO_ROOT/.devctx"
  [ -d "$DEVCTX_DIR" ] || exit 0

  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || BRANCH="unknown"
  REMOTE="$1"
  TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null)" || TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  printf '{"timestamp":"%s","type":"push","message":"Pushing %s to %s","branch":"%s","metadata":{"remote":"%s","source":"hook"}}\\n' \\
    "$TIMESTAMP" "$BRANCH" "$REMOTE" "$BRANCH" "$REMOTE" \\
    >> "$DEVCTX_DIR/activity.log" 2>/dev/null
) || true
${END_MARKER}`;
}

// ── Hook installer ───────────────────────────────────────────

const HOOK_GENERATORS: Record<string, (gateCli: string) => string> = {
  "post-commit": generatePostCommitHook,
  "post-checkout": generatePostCheckoutHook,
  "post-merge": generatePostMergeHook,
  "pre-push": generatePrePushHook,
};

export function installHooks(repoRoot: string, gateCli: string = GATE_CLI): { installed: string[]; skipped: string[] } {
  const hooksDir = join(repoRoot, ".git", "hooks");
  const installed: string[] = [];
  const skipped: string[] = [];

  if (!existsSync(hooksDir)) {
    return { installed, skipped: Object.keys(HOOK_GENERATORS) };
  }

  for (const [hookName, generator] of Object.entries(HOOK_GENERATORS)) {
    const hookPath = join(hooksDir, hookName);
    const hookContent = generator(gateCli);

    try {
      if (existsSync(hookPath)) {
        const existing = readFileSync(hookPath, "utf-8");

        if (existing.includes(START_MARKER) && existing.includes(END_MARKER)) {
          // Replace existing devctx section
          // trimEnd: the template opens with a newline, and keeping the old one
          // too added a blank line on every reinstall
          const before = existing.substring(0, existing.indexOf(START_MARKER)).trimEnd() + "\n";
          const after = existing.substring(existing.indexOf(END_MARKER) + END_MARKER.length);
          writeFileSync(hookPath, before + hookContent + after);
        } else {
          // Append to existing hook
          writeFileSync(hookPath, existing.trimEnd() + "\n" + hookContent + "\n");
        }
      } else {
        // Create new hook file
        writeFileSync(hookPath, "#!/bin/sh\n" + hookContent + "\n");
      }

      chmodSync(hookPath, 0o755);
      installed.push(hookName);
    } catch {
      skipped.push(hookName);
    }
  }

  return { installed, skipped };
}

/** Whether the pre-push hook git will actually use carries the gate. */
export function gateHookActive(repoRoot: string): boolean {
  try {
    const path = execFileSync("git", ["rev-parse", "--git-path", "hooks/pre-push"], { cwd: repoRoot, encoding: "utf-8" }).trim();
    return readFileSync(resolve(repoRoot, path), "utf-8").includes(GATE_LINE);
  } catch {
    return false;
  }
}
