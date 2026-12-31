import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { execFileSync, spawn, spawnSync } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { getCheckRecords, isBlocker, parseConfig, recordReview, runChecks, shouldSyncTodos, suggestConfig } from "./gate.js";
import { gateHookActive, installHooks } from "./hooks.js";
import { updateContextFiles } from "../shared/data.js";
import type { ProjectState, Todo } from "../shared/types.js";

/**
 * These push to a real bare remote through the real hook and the compiled CLI.
 * The gate's whole value is that git refuses the push, so that is what is tested.
 */

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let cliDir: string;
let cli: string;
let base: string;
let repo: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
const commit = (message = "work") => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
const config = (extra: object = {}) =>
  write("devctx.config.json", JSON.stringify({ checks: [{ name: "app", run: "grep -q good app.txt" }], protect: ["main"], ...extra }));
const commitFile = (text: string) => { write("extra.txt", text); return commit(text); };
function push(...args: string[]) {
  const r = spawnSync("git", ["push", "origin", ...(args.length > 0 ? args : ["main"])], { cwd: repo, encoding: "utf-8" });
  return { ok: r.status === 0, err: r.stderr };
}
const pass = (c?: string) => recordReview(repo, { commit: c, reviewers: 2, findings: [] });
const bug = { title: "crash", repro: "run it", expected: "works", actual: "crashes", confirmed: true };

beforeAll(() => {
  cliDir = mkdtempSync(join(tmpdir(), "devctx-cli-"));
  execFileSync(process.execPath, [join(projectRoot, "node_modules/typescript/bin/tsc"), "-p", projectRoot, "--outDir", cliDir]);
  writeFileSync(join(cliDir, "package.json"), '{"type":"module"}');
  cli = join(cliDir, "gate-cli.js");
}, 60000);
afterAll(() => rmSync(cliDir, { recursive: true, force: true }));

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "devctx-gate-")));
  repo = join(base, "repo");
  mkdirSync(repo);
  git("init", "-qb", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("init", "-q", "--bare", join(base, "remote.git"));
  git("remote", "add", "origin", join(base, "remote.git"));
  write(".gitignore", ".devctx/\n");
  write("app.txt", "good\n");
  installHooks(repo, cli);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("push gate", () => {
  it("leaves repos without a config alone", () => {
    commit();
    expect(push().ok).toBe(true);
  });

  it("refuses unchecked code, then accepts it once its checks pass", async () => {
    config();
    commit();
    const refused = push();
    expect(refused.ok).toBe(false);
    expect(refused.err).toContain("no check result");

    expect((await runChecks(repo)).ok).toBe(true);
    expect(push().ok).toBe(true);
  });

  it("refuses code whose checks failed", async () => {
    config();
    write("app.txt", "bad\n");
    commit();
    expect((await runChecks(repo)).ok).toBe(false);
    expect(push().err).toContain("failed its checks: app");
  });

  it("does not carry a result over to later code", async () => {
    config();
    commit();
    await runChecks(repo);
    write("app.txt", "good, edited\n");
    commit();
    expect(push().ok).toBe(false);
  });

  it("keeps a result through a reworded message and a devctx context commit", async () => {
    config();
    write("AGENTS.md", "one\n");
    commit();
    await runChecks(repo);
    git("commit", "-q", "--amend", "-m", "reworded");
    write("AGENTS.md", "two\n");
    commit("devctx: session goodbye");
    expect(push().ok).toBe(true);
  });

  it("allows unchecked code on branches that are not protected", () => {
    config();
    commit();
    expect(push("main:feature").ok).toBe(true);
  });

  it("does not let a push remove or skip its own gate", async () => {
    config();
    commit();
    await runChecks(repo);
    expect(push().ok).toBe(true);
    git("rm", "-q", "devctx.config.json");
    commit();
    expect(push().err).toContain("removes the gate");

    const skipped = spawnSync("git", ["push", "origin", "main"], { cwd: repo, encoding: "utf-8", env: { ...process.env, DEVCTX_SKIP_HOOKS: "1" } });
    expect(skipped.status).not.toBe(0);
  });

  it("does not let a push weaken the checks it is judged by", async () => {
    config();
    commit();
    await runChecks(repo);
    expect(push().ok).toBe(true);

    config({ checks: [{ name: "app", run: "true" }] });
    write("app.txt", "bad\n");
    commit();
    expect((await runChecks(repo)).ok).toBe(true);
    expect(push().err).toContain("changes or removes checks");

    // Renaming a check, tightening it or adding another is not weakening
    config({ checks: [{ name: "renamed", run: "grep good app.txt", mustMatch: "good" }, { name: "app", run: "grep -q good app.txt" }] });
    write("app.txt", "good\n");
    commit();
    await runChecks(repo);
    expect(push().ok).toBe(true);
  });

  it("refuses when the gate cannot run or its config is broken", () => {
    config();
    commit();
    installHooks(repo, join(base, "missing.js"));
    expect(push().err).toContain("the gate could not run");

    installHooks(repo, cli);
    write("devctx.config.json", '{"protects": ["main"]}');
    commit();
    expect(push().err).toContain("unknown setting protects");
  });

  it("sees the real destination when an existing hook reads git's ref list, and still feeds that hook", async () => {
    config();
    commit();
    const hook = join(repo, ".git/hooks/pre-push");
    writeFileSync(hook, `#!/bin/sh\ncat > "${join(base, "seen")}"\nexit 0\n`);
    installHooks(repo, cli);
    git("checkout", "-qb", "feature");
    expect(push("feature:main").err).toContain("no check result");

    await runChecks(repo);
    expect(push("feature:main").ok).toBe(true);
    expect(readFileSync(join(base, "seen"), "utf-8")).toContain("refs/heads/main");
    // Nothing to push: the other hook must see no refs, not a blank line
    expect(push("feature:main").ok).toBe(true);
    expect(readFileSync(join(base, "seen"), "utf-8")).toBe("");
  });

  it("moves the gate back above code added before it", () => {
    config();
    commit();
    const hook = join(repo, ".git/hooks/pre-push");
    writeFileSync(hook, readFileSync(hook, "utf-8").replace("#!/bin/sh", "#!/bin/sh\ncat >/dev/null"));
    installHooks(repo, cli);
    git("checkout", "-qb", "feature");
    expect(push("feature:main").ok).toBe(false);
  });

  it("finds a gate on the remote that this checkout has not fetched", async () => {
    commit();
    expect(push().ok).toBe(true);
    const first = repo;
    repo = join(base, "second");
    execFileSync("git", ["clone", "-q", "-b", "main", join(base, "remote.git"), repo]);
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    config();
    commit("add the gate");
    expect(push().ok).toBe(true); // no hook in this clone
    repo = first;
    write("app.txt", "bad\n");
    commit();
    const tracking = git("rev-parse", "origin/main");
    expect(push("--force", "main").err).toContain("removes the gate");
    expect(git("rev-parse", "origin/main")).toBe(tracking); // --force-with-lease still works
    expect(push("--force", "main:feature").ok).toBe(true);
  });

  it("reads the remote's rules from where the push goes, not where fetches come from", async () => {
    commit();
    const pushTo = join(base, "push.git");
    git("init", "-q", "--bare", pushTo);
    git("remote", "set-url", "--push", "origin", pushTo);
    expect(push().ok).toBe(true);
    const first = repo;
    repo = join(base, "second");
    execFileSync("git", ["clone", "-q", "-b", "main", pushTo, repo]);
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    commitFile("elsewhere");
    expect(push().ok).toBe(true);
    repo = first;
    commitFile("here");
    expect(push("--force", "main").ok).toBe(true);
  });

  it("does not grow the hook file on reinstall", () => {
    const hook = join(repo, ".git/hooks/pre-push");
    installHooks(repo, cli);
    const once = readFileSync(hook, "utf-8");
    installHooks(repo, cli);
    expect(readFileSync(hook, "utf-8")).toBe(once);
    expect(gateHookActive(repo)).toBe(true);
  });
});

describe("running checks", () => {
  it("refuses a dirty checkout, including forgotten new files, but not ignored ones", async () => {
    config();
    commit();
    write("forgotten.txt", "x");
    await expect(runChecks(repo)).rejects.toThrow("forgotten.txt");
    rmSync(join(repo, "forgotten.txt"));
    mkdirSync(join(repo, "sub/.claude"), { recursive: true });
    write("sub/.claude/settings.json", "{}");
    expect((await runChecks(repo)).ok).toBe(true);
  });

  it("fails a check that exits 0 without doing any work", async () => {
    config({ checks: [{ name: "tests", run: "echo '0 passed'", mustMatch: "[1-9]\\d* passed" }] });
    commit();
    const record = await runChecks(repo);
    expect(record.ok).toBe(false);
    expect(record.results[0].reason).toContain("may have run nothing");
  });

  it("times out, and records nothing when a check edits the checkout", async () => {
    config({ checks: [{ name: "slow", run: "sleep 30", timeoutSeconds: 0.2 }] });
    commit();
    expect((await runChecks(repo)).results[0].reason).toContain("timed out");

    config({ checks: [{ name: "edits", run: "echo x >> app.txt" }] });
    commit();
    const before = getCheckRecords(repo).length;
    await expect(runChecks(repo)).rejects.toThrow("changed the checkout");
    expect(getCheckRecords(repo).length).toBe(before);
  });

  it("stops the running check when it is interrupted", async () => {
    config({ checks: [{ name: "slow", run: "touch ../started; sleep 1; touch ../finished" }] });
    commit();
    const child = spawn(process.execPath, [cli, "check"], { cwd: repo, stdio: "ignore" });
    const ended = new Promise((done) => child.on("exit", (_code, signal) => done(signal)));
    while (!existsSync(join(base, "started"))) await new Promise((r) => setTimeout(r, 20));
    child.kill("SIGINT");
    expect(await ended).toBe("SIGINT");
    await new Promise((r) => setTimeout(r, 1300));
    expect(existsSync(join(base, "finished"))).toBe(false);
    expect(getCheckRecords(repo)).toEqual([]);
  });

  it("shares results between linked worktrees", async () => {
    config();
    commit();
    const tree = join(base, "tree");
    git("worktree", "add", "-q", "--detach", tree);
    await runChecks(tree);
    expect(push().ok).toBe(true);
  });
});

describe("reviews", () => {
  it("only a confirmed bug with full steps blocks", () => {
    expect(isBlocker(bug)).toBe(true);
    expect(isBlocker({ ...bug, confirmed: false })).toBe(false);
    expect(isBlocker({ ...bug, repro: " " })).toBe(false);
  });

  it("requires a review of every commit when asked to", async () => {
    config({ requireReview: true });
    const first = commit("first");
    await runChecks(repo);
    expect(push().err).toContain("no passing review");
    pass();
    expect(push().ok).toBe(true);

    write("app.txt", "good two\n");
    commit("second");
    await runChecks(repo);
    expect(push().err).toContain("1 commit(s)");
    recordReview(repo, { reviewers: 2, findings: [bug] });
    expect(push().ok).toBe(false);
    pass(first);
    expect(push().ok).toBe(false);
    pass();
    expect(push().ok).toBe(true);
  });

  it("does not let a reviewed push drop the review rule or ignore more files", async () => {
    config({ requireReview: true });
    commit();
    await runChecks(repo);
    pass();
    expect(push().ok).toBe(true);

    config({ ignoreUntracked: [".claude", "scratch"] });
    commit("loosen");
    await runChecks(repo);
    pass();
    const { ok, err } = push();
    expect(ok).toBe(false);
    expect(err).toContain("review requirement");
    expect(err).toContain("scratch");

    // Turning a rule on is not loosening
    config({ requireReview: true, ignoreUntracked: [] });
    commit("tighten");
    await runChecks(repo);
    pass();
    expect(push().ok).toBe(true);
  });

  it("does not count an unprotected remote branch as a review", async () => {
    config({ requireReview: true });
    commit();
    await runChecks(repo);
    expect(push("main:feature").ok).toBe(true);
    expect(push().err).toContain("no passing review");
    pass();
    expect(push().ok).toBe(true);
  });

  it("lets a newer blocker override an older pass of the same content", async () => {
    config({ requireReview: true });
    commit();
    await runChecks(repo);
    pass();
    git("commit", "-q", "--amend", "-m", "reworded");
    recordReview(repo, { reviewers: 2, findings: [bug] });
    expect(push().err).toContain("no passing review");
  });

  it("does not let a review of later work cover a blocked commit before it", async () => {
    config({ requireReview: true });
    const blocked = commit("blocked");
    recordReview(repo, { reviewers: 2, findings: [bug] });
    write("app.txt", "good, fixed\n");
    const fixed = commit("fixed");
    pass();
    git("reset", "-q", "--hard", blocked);
    await runChecks(repo);
    expect(push().err).toContain("no passing review");
    git("reset", "-q", "--hard", fixed);
    await runChecks(repo);
    expect(push().ok).toBe(true);
  });

  it("refuses a merge whose own review found a blocker", async () => {
    config({ requireReview: true });
    commit("base");
    git("checkout", "-qb", "feature");
    write("feature.txt", "x");
    commit("feature");
    pass();
    git("checkout", "-q", "main");
    write("main.txt", "y");
    commit("main work");
    pass();
    git("merge", "-q", "--no-ff", "-m", "merge", "feature");
    recordReview(repo, { reviewers: 2, findings: [bug] });
    await runChecks(repo);
    expect(push().err).toContain("no passing review");

    // Nor can it be buried under another merge
    git("checkout", "-qb", "other", "main~1");
    write("other.txt", "z");
    commit("other");
    pass();
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "second merge", "other");
    await runChecks(repo);
    expect(push().err).toContain("no passing review");

    // A reviewed fix on top clears it
    write("feature.txt", "fixed");
    commit("fix");
    pass();
    await runChecks(repo);
    expect(push().ok).toBe(true);
  });

  it("accepts a merge of reviewed work once the merge itself is checked", async () => {
    config({ requireReview: true });
    commit("base");
    await runChecks(repo);
    pass();
    push();
    git("checkout", "-qb", "feature");
    write("feature.txt", "x");
    commit("feature");
    pass();
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "feature");
    git("commit", "-q", "--allow-empty", "-m", "empty");
    await runChecks(repo);
    expect(push().ok).toBe(true);
  });

  it("stops after two failed rounds until the person agrees to more", () => {
    config();
    commit();
    recordReview(repo, { reviewers: 2, findings: [bug] });
    recordReview(repo, { reviewers: 2, findings: [bug] });
    expect(() => pass()).toThrow("bring it to the person");
    expect(recordReview(repo, { reviewers: 2, findings: [] }, "one more").continued).toBe("one more");
    expect(() => recordReview(repo, { reviewers: 2, findings: [bug] })).not.toThrow();
  });

  it("rejects a malformed review instead of reading it as a pass", () => {
    commit();
    expect(() => recordReview(repo, { reviewers: 2 })).toThrow("findings");
    expect(() => recordReview(repo, { findings: [] })).toThrow("reviewers");
  });
});

describe("config", () => {
  it("rejects a gate with nothing to check, and bad settings", () => {
    expect(() => parseConfig('{"protect":["main"]}')).toThrow("at least one check");
    expect(() => parseConfig('{"checks":[{"name":"x"}]}')).toThrow("run");
    expect(() => parseConfig('{"checks":[{"name":"x","run":"y","mustMatch":"("}]}')).toThrow("regex");
  });

  it("suggests checks from what the repo has", () => {
    write("package.json", JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } }));
    mkdirSync(join(repo, "api"));
    write("api/pytest.ini", "[pytest]\n");
    const names = suggestConfig(repo).checks.map((c) => `${c.name}: ${c.run}`);
    expect(names).toEqual(["lint: npm run lint", "test: npm test -- --run", "api pytest: pytest -q"]);
  });

  it("keeps todos out of AGENTS.md when told to, or when the config is unreadable", () => {
    const state = { description: "", currentFocus: "f", lastUpdated: new Date().toISOString() } as ProjectState;
    const todos = [{ text: "fix the thing", status: "todo", priority: "high" } as Todo];
    const sync = () => { updateContextFiles(repo, "main", state, todos); return readFileSync(join(repo, "AGENTS.md"), "utf-8"); };
    write("AGENTS.md", "# x\n");
    expect(sync()).toContain("fix the thing");
    write("devctx.config.json", '{"syncTodos": false}');
    expect(sync()).not.toContain("fix the thing");
    write("devctx.config.json", "{oops");
    expect(shouldSyncTodos(repo)).toBe(false);
  });
});
