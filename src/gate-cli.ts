#!/usr/bin/env node
import { existsSync, readFileSync } from "fs";
import {
  CONFIG_FILE, assumedPush, getReviewRecords, latestCheck, parsePushRefs, pushProblems,
  readConfig, recordReview, runChecks, suggestConfig, worktreeRoot,
} from "./services/gate.js";

/**
 * devctx-gate: run the project's checks, record reviews, and answer the
 * pre-push hook. A CLI rather than MCP tools so that running a repo's commands
 * goes through the agent's normal shell permissions.
 */

const USAGE = `Usage: devctx-gate <command>

  check                     Run the checks in ${CONFIG_FILE} on the current commit
  status                    Show what the current commit still needs
  review <file|->           Record a review round from JSON
         [--continue "why"] Allow another round after two failed ones, once the person agrees
  suggest                   Print a starting ${CONFIG_FILE} (writes nothing)
  verify <remote>           Used by the pre-push hook, with git's ref list on stdin
`;

const cli = `node "${process.argv[1]}"`;

function tail(file: string, lines: number): string {
  return readFileSync(file, "utf-8").trimEnd().split("\n").slice(-lines).map((l) => `    ${l}`).join("\n");
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  const cwd = process.cwd();

  switch (command) {
    case "check": {
      const record = await runChecks(cwd, (r) => {
        console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.seconds}s)${r.reason ? `  ${r.reason}` : ""}`);
        if (!r.ok && r.log) console.log(`${tail(r.log, 30)}\n    Full output: ${r.log}`);
      });
      console.log(`\n${record.ok ? "All checks passed" : "Checks failed"} on ${record.commit.slice(0, 8)}.`);
      return record.ok ? 0 : 1;
    }

    case "status": {
      const root = worktreeRoot(cwd);
      const config = readConfig(root);
      if (!config) {
        console.log(`No ${CONFIG_FILE}, so nothing is gated. Try: ${cli} suggest`);
        return 0;
      }
      const check = latestCheck(root, "HEAD");
      console.log(`Checks:    ${config.checks.map((c) => c.name).join(", ") || "none"}`);
      console.log(`Protects:  ${config.protect.join(", ") || "no branches"}${config.requireReview ? " (review required)" : ""}`);
      console.log(`This code: ${check ? `${check.ok ? "passed" : "failed"} ${check.at}` : "not checked"}`);
      const review = getReviewRecords(root).pop();
      if (review) console.log(`Last review: ${review.commit.slice(0, 8)} on ${review.branch}, ${review.blockers.length} blocker(s), ${review.notes.length} note(s)`);
      return 0;
    }

    case "review": {
      const flagAt = args.indexOf("--continue");
      const why = flagAt === -1 ? undefined : args.splice(flagAt, 2)[1];
      if (flagAt !== -1 && !why?.trim()) throw new Error("--continue needs the person's reason.");
      if (args.length !== 1) throw new Error("Give one JSON file, or - for stdin.");
      const record = recordReview(cwd, JSON.parse(readFileSync(args[0] === "-" ? 0 : args[0], "utf-8")), why);
      for (const b of record.blockers) console.log(`BLOCKER  ${b.title}\n         ${b.repro}`);
      for (const n of record.notes) console.log(`note     ${n.title}`);
      console.log(`\n${record.blockers.length === 0 ? "Review passed" : "Review blocked"} for ${record.commit.slice(0, 8)}.`);
      return record.blockers.length === 0 ? 0 : 1;
    }

    case "suggest": {
      const root = worktreeRoot(cwd);
      if (existsSync(`${root}/${CONFIG_FILE}`)) throw new Error(`${CONFIG_FILE} already exists.`);
      console.log(JSON.stringify(suggestConfig(root), null, 2));
      return 0;
    }

    case "verify": {
      const refs = parsePushRefs(readFileSync(0, "utf-8"));
      const problems = pushProblems(cwd, refs.length > 0 ? refs : assumedPush(cwd, args[0] ?? "origin"));
      if (problems.length === 0) return 0;
      console.error("devctx: push refused.");
      for (const p of problems) console.error(`  - ${p}`);
      console.error(`Run the checks with: ${cli} check`);
      console.error("Agents: do not bypass this. The person can push anyway with --no-verify.");
      return 1;
    }

    default:
      console.log(USAGE);
      return command === undefined || command === "help" || command === "--help" ? 0 : 1;
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => { console.error(`devctx: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; },
);
