import { execFileSync, spawn } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";

/**
 * The gate: a protected branch only receives code whose checks passed.
 *
 * `devctx.config.json` is committed, so every clone and worktree gets the same
 * rules and a change to them shows up in a diff. Results live in `.devctx/`,
 * which is local, because they are evidence about this machine's runs.
 *
 * Running checks is a CLI job (src/gate-cli.ts), never an MCP tool. devctx's
 * tools are usually on the agent's always-allow list, so a tool that ran
 * commands from a repo file would let an agent run anything without a prompt.
 */

export const CONFIG_FILE = "devctx.config.json";

/** Files devctx itself rewrites and commits. They never invalidate a result. */
const CONTEXT_FILES = new Set(["AGENTS.md", "CLAUDE.md"]);
const ZERO_SHA = /^0+$/;
const KEEP_RECORDS = 200;
const DEFAULT_TIMEOUT_SECONDS = 900;
/** Failed review rounds in a row before the person has to step in. */
export const MAX_FAILED_ROUNDS = 2;

export interface Check {
  name: string;
  run: string;
  /** Directory to run in, relative to the repo root. */
  dir?: string;
  timeoutSeconds?: number;
  /** Regex the output must match. Catches a test run that passes by running nothing. */
  mustMatch?: string;
}

export interface GateConfig {
  checks: Check[];
  protect: string[];
  requireReview: boolean;
  ignoreUntracked: string[];
  syncTodos: boolean;
}

export interface CheckResult {
  name: string;
  ok: boolean;
  seconds: number;
  reason?: string;
  log?: string;
}

export interface CheckRecord {
  commit: string;
  content: string;
  ok: boolean;
  at: string;
  results: CheckResult[];
}

export interface Finding {
  title: string;
  repro?: string;
  expected?: string;
  actual?: string;
  /** The coordinator re-ran the repro and saw it fail. */
  confirmed?: boolean;
  detail?: string;
}

export interface ReviewRecord {
  commit: string;
  content: string;
  branch: string;
  reviewers: number;
  blockers: Finding[];
  notes: Finding[];
  at: string;
  continued?: string;
}

// ── Git plumbing ─────────────────────────────────────────────

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}

function tryGit(cwd: string, args: string[]): string | null {
  try { return git(cwd, args); } catch { return null; }
}

/** The checkout we are in, which may be a linked worktree. */
export function worktreeRoot(cwd: string): string {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

/**
 * Where records live: the main checkout's .devctx, shared by linked worktrees.
 * Otherwise a result from a builder's worktree would vanish with it.
 */
export function stateDir(cwd: string): string {
  const common = resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]));
  const root = basename(common) === ".git" ? dirname(common) : worktreeRoot(cwd);
  return join(root, ".devctx");
}

/** Hash of everything in a commit except the files devctx rewrites itself. */
export function contentKey(cwd: string, commit: string): string {
  const entries = git(cwd, ["ls-tree", "-r", "-z", "--full-tree", commit])
    .split("\0")
    .filter((line) => line && !CONTEXT_FILES.has(line.slice(line.indexOf("\t") + 1)));
  return createHash("sha256").update(entries.join("\0")).digest("hex");
}

// ── Config ───────────────────────────────────────────────────

function stringList(value: unknown, field: string, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) {
    throw new Error(`${CONFIG_FILE}: "${field}" must be a list of strings`);
  }
  return value as string[];
}

function flag(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${CONFIG_FILE}: "${field}" must be true or false`);
  return value;
}

const KNOWN_KEYS = new Set(["checks", "protect", "requireReview", "ignoreUntracked", "syncTodos"]);

export function parseConfig(text: string): GateConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${CONFIG_FILE} must be a JSON object`);
  }
  // A misspelt "protect" would otherwise switch the gate off without a word.
  const unknown = Object.keys(raw).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`${CONFIG_FILE}: unknown setting ${unknown.join(", ")}`);

  const list = raw.checks ?? [];
  if (!Array.isArray(list)) throw new Error(`${CONFIG_FILE}: "checks" must be a list`);
  const checks = list.map((c: Check, i): Check => {
    if (!c || typeof c.name !== "string" || !c.name || typeof c.run !== "string" || !c.run) {
      throw new Error(`${CONFIG_FILE}: check ${i + 1} needs a "name" and a "run" command`);
    }
    if (c.dir !== undefined && typeof c.dir !== "string") throw new Error(`${CONFIG_FILE}: "dir" of ${c.name} must be a string`);
    if (c.timeoutSeconds !== undefined && !(typeof c.timeoutSeconds === "number" && c.timeoutSeconds > 0)) {
      throw new Error(`${CONFIG_FILE}: "timeoutSeconds" of ${c.name} must be a positive number`);
    }
    if (c.mustMatch !== undefined) {
      try { new RegExp(c.mustMatch); } catch { throw new Error(`${CONFIG_FILE}: "mustMatch" of ${c.name} is not a valid regex`); }
    }
    return c;
  });
  if (new Set(checks.map((c) => c.name)).size !== checks.length) {
    throw new Error(`${CONFIG_FILE}: check names must be unique`);
  }

  const config: GateConfig = {
    checks,
    protect: stringList(raw.protect, "protect", []),
    requireReview: flag(raw.requireReview, "requireReview", false),
    ignoreUntracked: stringList(raw.ignoreUntracked, "ignoreUntracked", [".claude"]),
    syncTodos: flag(raw.syncTodos, "syncTodos", true),
  };
  if (config.protect.length > 0 && checks.length === 0) {
    throw new Error(`${CONFIG_FILE}: "protect" needs at least one check`);
  }
  return config;
}

export function readConfig(root: string): GateConfig | null {
  const file = join(root, CONFIG_FILE);
  return existsSync(file) ? parseConfig(readFileSync(file, "utf-8")) : null;
}

function configAt(cwd: string, commit: string): GateConfig | null {
  if (ZERO_SHA.test(commit)) return null;
  const text = tryGit(cwd, ["show", `${commit}:${CONFIG_FILE}`]);
  return text === null ? null : parseConfig(text);
}

/** Whether active todos may be copied into AGENTS.md. A broken config means no. */
export function shouldSyncTodos(root: string): boolean {
  try { return readConfig(root)?.syncTodos ?? true; } catch { return false; }
}

// ── Records ──────────────────────────────────────────────────

function readRecords<T>(cwd: string, file: string): T[] {
  const path = join(stateDir(cwd), file);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(data) ? data : [];
  } catch {
    // Unreadable evidence is no evidence. The gate then asks for a fresh run.
    return [];
  }
}

function appendRecord<T>(cwd: string, file: string, record: T): void {
  const dir = stateDir(cwd);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify([...readRecords<T>(cwd, file), record].slice(-KEEP_RECORDS), null, 2));
  renameSync(tmp, path);
}

export const getCheckRecords = (cwd: string) => readRecords<CheckRecord>(cwd, "checks.json");
export const getReviewRecords = (cwd: string) => readRecords<ReviewRecord>(cwd, "reviews.json");

// ── Running checks ───────────────────────────────────────────

/** Changes that would make a result describe something other than the commit. */
export function uncommittedChanges(cwd: string, ignoreUntracked: string[]): string[] {
  return git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"])
    .split("\0")
    .filter(Boolean)
    .filter((entry) => {
      const path = entry.slice(3);
      if (!entry.startsWith("??")) return true;
      return !ignoreUntracked.some((p) => {
        const prefix = p.replace(/\/+$/, "");
        // A bare name such as ".claude" matches at any depth
        return path === prefix || path.startsWith(`${prefix}/`)
          || (!prefix.includes("/") && path.split("/").includes(prefix));
      });
    });
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

function runCheck(root: string, logDir: string, check: Check): Promise<CheckResult> {
  const started = Date.now();
  const timeout = check.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let timedOut = false;
    // Own process group, so a timeout also stops what the command started
    const child = spawn("sh", ["-c", check.run], {
      cwd: join(root, check.dir ?? "."), detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const stop = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout * 1000);
    // Ctrl-C does not reach that group by itself, so stop it and then end as usual
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const release = () => signals.forEach((s) => process.off(s, interrupted));
    const interrupted = (signal: NodeJS.Signals) => { stop(); release(); process.kill(process.pid, signal); };
    signals.forEach((s) => process.on(s, interrupted));
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));

    let settled = false;
    const finish = (reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      const output = Buffer.concat(chunks).toString("utf-8").replace(ANSI, "");
      let why = reason;
      if (!why && check.mustMatch && !new RegExp(check.mustMatch, "m").test(output)) {
        why = `exited 0, but its output never matched /${check.mustMatch}/, so it may have run nothing`;
      }
      const log = join(logDir, `${check.name.replace(/[^\w.-]+/g, "_")}.log`);
      writeFileSync(log, output);
      done({ name: check.name, ok: !why, seconds: Math.round((Date.now() - started) / 100) / 10, reason: why, log });
    };
    child.on("error", (e) => finish(e.message));
    child.on("close", (code, signal) =>
      finish(timedOut ? `timed out after ${timeout}s` : code === 0 ? undefined : `exited ${code ?? signal}`));
  });
}

export async function runChecks(cwd: string, onResult: (r: CheckResult) => void = () => {}): Promise<CheckRecord> {
  const root = worktreeRoot(cwd);
  const config = readConfig(root);
  if (!config || config.checks.length === 0) throw new Error(`No checks are defined in ${CONFIG_FILE}.`);

  const dirty = uncommittedChanges(root, config.ignoreUntracked);
  if (dirty.length > 0) {
    throw new Error(`Commit or stash these first, so the result describes the commit:\n${dirty.slice(0, 20).map((d) => `  ${d}`).join("\n")}`);
  }

  const commit = git(root, ["rev-parse", "HEAD"]);
  const logDir = join(stateDir(root), "check-logs");
  mkdirSync(logDir, { recursive: true });
  const results: CheckResult[] = [];
  for (const check of config.checks) {
    const result = await runCheck(root, logDir, check);
    results.push(result);
    onResult(result);
  }

  if (git(root, ["rev-parse", "HEAD"]) !== commit) {
    throw new Error("HEAD moved while the checks ran, so nothing was recorded. Run them again.");
  }
  const changed = uncommittedChanges(root, config.ignoreUntracked);
  if (changed.length > 0) {
    throw new Error(`The checks changed the checkout, so nothing was recorded:\n${changed.slice(0, 20).map((d) => `  ${d}`).join("\n")}`);
  }

  const record: CheckRecord = {
    commit, content: contentKey(root, commit), ok: results.every((r) => r.ok), at: new Date().toISOString(), results,
  };
  appendRecord(root, "checks.json", record);
  return record;
}

/** The newest result for this exact content, whichever commit it ran on. */
export function latestCheck(cwd: string, commit: string): CheckRecord | undefined {
  const key = contentKey(cwd, commit);
  return getCheckRecords(cwd).filter((r) => r.content === key).pop();
}

// ── Reviews ──────────────────────────────────────────────────

const filled = (s: unknown): boolean => typeof s === "string" && s.trim().length > 0;

/** Only a bug with a reproduction that was re-run and failed can block. */
export function isBlocker(f: Finding): boolean {
  return f.confirmed === true && filled(f.repro) && filled(f.expected) && filled(f.actual);
}

export function recordReview(
  cwd: string,
  input: { commit?: string; reviewers?: number; findings?: Finding[] },
  continued?: string,
): ReviewRecord {
  const commit = git(cwd, ["rev-parse", "--verify", `${input.commit ?? "HEAD"}^{commit}`]);
  const findings = input.findings;
  // An empty list has to be said out loud, or a malformed file reads as a pass
  if (!Array.isArray(findings)) throw new Error('The review needs a "findings" list. Use [] when there are none.');
  if (findings.some((f) => !f || !filled(f.title))) throw new Error('Every finding needs a "title".');
  const reviewers = input.reviewers ?? 0;
  if (!Number.isInteger(reviewers) || reviewers < 1) throw new Error('"reviewers" must say how many agents reviewed (1 or more).');

  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const recent = getReviewRecords(cwd).filter((r) => r.branch === branch).slice(-MAX_FAILED_ROUNDS);
  const stuck = recent.length === MAX_FAILED_ROUNDS && recent.every((r) => r.blockers.length > 0);
  if (stuck && !continued) {
    throw new Error(`The last ${MAX_FAILED_ROUNDS} review rounds on ${branch} both found blockers. Stop and bring it to the person. If they want another round, record it with --continue "<what they said>".`);
  }

  const record: ReviewRecord = {
    commit, content: contentKey(cwd, commit), branch, reviewers,
    blockers: findings.filter(isBlocker),
    notes: findings.filter((f) => !isBlocker(f)),
    at: new Date().toISOString(),
    ...(continued ? { continued } : {}),
  };
  appendRecord(cwd, "reviews.json", record);
  return record;
}

/** Commits in the push that no passing review covers. */
function unreviewedCommits(cwd: string, commit: string, remoteCommit: string): string[] {
  // The newest review of some content is the one that counts, whichever commit
  // carried it. By commit, a blocker found after a reword would lose to the old pass.
  const latest = new Map<string, ReviewRecord>();
  for (const r of getReviewRecords(cwd)) latest.set(r.content, r);
  const passed = [...latest.values()].filter((r) => r.blockers.length === 0);

  // Same content under another commit, such as a squash or a reworded message
  const key = contentKey(cwd, commit);
  const own = latest.get(key);
  if (own) {
    return own.blockers.length === 0 ? [] : [commit];
  }

  // Only what this branch already accepted counts. For a new branch that is nothing,
  // since other remote branches may be unprotected; one review of its tip covers it.
  const known = ZERO_SHA.test(remoteCommit) ? [] : [remoteCommit];
  // Only reviews of work this commit builds on. A review of a later fix says nothing about it.
  const reviewed = passed.map((r) => r.commit).filter((c) => tryGit(cwd, ["merge-base", "--is-ancestor", c, commit]) !== null);
  const lines = git(cwd, ["rev-list", "--parents", commit, "--not", ...known, ...reviewed]).split("\n").filter(Boolean);
  return lines.map((l) => l.split(" ")).filter(([c, ...parents]) => {
    // The checks cover a merge's combined result and reviews cover the work in it,
    // so a merge needs no review of its own. If it got one, a blocker still counts.
    if (parents.length > 1) return (latest.get(contentKey(cwd, c))?.blockers.length ?? 0) > 0;
    const files = git(cwd, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", c]).split("\0").filter(Boolean);
    return files.some((f) => !CONTEXT_FILES.has(f));
  }).map(([c]) => c);
}

/** Checks the remote relies on that the pushed config drops or alters. */
function weakenedChecks(current: GateConfig, next: GateConfig): string[] {
  const kept = (old: Check) => next.checks.some((c) =>
    c.run === old.run && (c.dir ?? ".") === (old.dir ?? ".")
    && (old.mustMatch === undefined || c.mustMatch === old.mustMatch));
  return current.checks.filter((c) => !kept(c)).map((c) => c.name);
}

// ── The push gate ────────────────────────────────────────────

export interface PushRef {
  localCommit: string;
  remoteRef: string;
  remoteCommit: string;
}

/** Git's pre-push stdin: `<local ref> <local sha> <remote ref> <remote sha>` per line. */
export function parsePushRefs(stdin: string): PushRef[] {
  return stdin.split("\n").map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 4)
    .map(([, localCommit, remoteRef, remoteCommit]) => ({ localCommit, remoteRef, remoteCommit }));
}

/** Reasons to refuse a push. Empty means it may go ahead. */
export function pushProblems(cwd: string, refs: PushRef[]): string[] {
  const problems: string[] = [];
  for (const { localCommit, remoteRef, remoteCommit } of refs) {
    if (!remoteRef.startsWith("refs/heads/") || ZERO_SHA.test(localCommit)) continue;
    const branch = remoteRef.slice("refs/heads/".length);
    const short = localCommit.slice(0, 8);

    // Without it, the rules already on the remote are unknown
    if (!ZERO_SHA.test(remoteCommit) && tryGit(cwd, ["cat-file", "-e", remoteCommit]) === null) {
      problems.push(`The remote's ${branch} is at ${remoteCommit.slice(0, 8)}, which this checkout does not have. Run git fetch first.`);
      continue;
    }

    let next: GateConfig | null;
    let current: GateConfig | null;
    try {
      next = configAt(cwd, localCommit);
      current = configAt(cwd, remoteCommit);
    } catch (error) {
      problems.push((error as Error).message);
      continue;
    }
    // Honour the rules already on the remote too, so a push cannot loosen its own gate
    const rules = [next, current].filter((c): c is GateConfig => !!c && c.protect.includes(branch));
    if (rules.length === 0) continue;
    if (!next?.protect.includes(branch)) {
      problems.push(`${short} removes the gate on ${branch}. That is the person's decision.`);
      continue;
    }

    // A result only proves the pushed config's own checks passed
    const weakened = current?.protect.includes(branch) ? weakenedChecks(current, next) : [];
    if (weakened.length > 0) {
      problems.push(`${short} changes or removes checks that ${branch} relies on: ${weakened.join(", ")}. That is the person's decision.`);
    }

    if (current?.protect.includes(branch)) {
      if (current.requireReview && !next.requireReview) {
        problems.push(`${short} removes the review requirement on ${branch}. That is the person's decision.`);
      }
      const ignored = next.ignoreUntracked.filter((p) => !current.ignoreUntracked.includes(p));
      if (ignored.length > 0) {
        problems.push(`${short} lets checks on ${branch} ignore more untracked files: ${ignored.join(", ")}. That is the person's decision.`);
      }
    }

    const check = latestCheck(cwd, localCommit);
    if (!check) {
      problems.push(`${short} has no check result, and ${branch} only takes code whose checks passed.`);
    } else if (!check.ok) {
      problems.push(`${short} failed its checks: ${check.results.filter((r) => !r.ok).map((r) => r.name).join(", ")}.`);
    }

    if (rules.some((r) => r.requireReview)) {
      const missing = unreviewedCommits(cwd, localCommit, remoteCommit);
      if (missing.length > 0) {
        problems.push(`${missing.length} commit(s) going to ${branch} have no passing review: ${missing.slice(0, 5).map((c) => c.slice(0, 8)).join(", ")}.`);
      }
    }
  }
  return problems;
}

// ── Suggesting a config ──────────────────────────────────────

/** A starting config from what the repo already has. Printed, never written. */
export function suggestConfig(root: string): { checks: Check[]; protect: string[] } {
  const checks: Check[] = [];
  const dirs = [".", ...readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name)];
  for (const dir of dirs) {
    const at = (f: string) => join(root, dir, f);
    const label = dir === "." ? "" : `${dir} `;
    const where = dir === "." ? {} : { dir };
    if (existsSync(at("package.json"))) {
      let scripts: Record<string, string> = {};
      try { scripts = JSON.parse(readFileSync(at("package.json"), "utf-8")).scripts ?? {}; } catch { /* skip it */ }
      for (const s of ["typecheck", "check", "lint", "test"]) {
        if (!scripts[s]) continue;
        if (s === "test") {
          const once = scripts[s].trim() === "vitest" ? "npm test -- --run" : "npm test";
          const mustMatch = scripts[s].includes("vitest") ? "Tests\\s+.*\\b[1-9]\\d* passed"
            : scripts[s].includes("node --test") ? "pass [1-9]" : undefined;
          checks.push({ name: `${label}test`, run: once, ...where, ...(mustMatch ? { mustMatch } : {}) });
        } else {
          checks.push({ name: `${label}${s}`, run: `npm run ${s}`, ...where });
        }
      }
    }
    const pyproject = existsSync(at("pyproject.toml")) ? readFileSync(at("pyproject.toml"), "utf-8") : "";
    const uv = existsSync(at("uv.lock")) ? "uv run " : "";
    if (existsSync(at("pytest.ini")) || pyproject.includes("pytest")) {
      checks.push({ name: `${label}pytest`, run: `${uv}pytest -q`, ...where, mustMatch: "\\b[1-9]\\d* passed" });
    }
    if (existsSync(at("ruff.toml")) || pyproject.includes("ruff")) {
      checks.push({ name: `${label}ruff`, run: `${uv}ruff check .`, ...where });
    }
  }
  return { checks, protect: [["main", "master"].find((b) => tryGit(root, ["rev-parse", "--verify", b]) !== null) ?? "main"] };
}
