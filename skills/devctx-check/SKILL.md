---
name: devctx-check
description: "Run the project's checks on the current commit so it can be pushed, or set up the push gate. Use before pushing to a protected branch or when a push was refused."
---

<!-- Generated from slash-commands/devctx-check.md by scripts/gen-skills.mjs. Do not edit. -->

Run this project's checks. First call `devctx_git` with no command and read its Gate section, which gives the exact gate command for this machine.

**If the gate is set up:** commit the work, then run the gate command with `check`. Give it a long timeout. If a check fails, fix the cause and run it again on the new commit. Never weaken a check, edit `.devctx/` or use `--no-verify` to get past it. If a failure was there before your change, tell me instead of working around it.

**If it is not set up:** run the gate command with `suggest`. Compare the result with the checks this repo's instructions already ask for, try each command once, and show me the `devctx.config.json` you propose. Write it only after I agree. Settings:

- `checks`: each has `name` and `run`, and optionally `dir`, `timeoutSeconds` and `mustMatch`. Give every test command a `mustMatch` that only a run with at least one passing test prints.
- `protect`: branches that only take code whose checks passed.
- `requireReview`: also require a passing `/devctx-review` for every commit pushed there.
- `ignoreUntracked`: untracked paths that don't matter to the checks.
- `syncTodos`: set to false to keep todos out of `AGENTS.md`. Recommend that for a public repo.

Finish with one line: what ran, on which commit, and whether it passed.
