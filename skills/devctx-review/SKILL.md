---
name: devctx-review
description: "Blind review of the current branch or commit by two separate agents, where only a reproduced bug blocks. Use when asked to review work before it is pushed or merged."
---

<!-- Generated from slash-commands/devctx-review.md by scripts/gen-skills.mjs. Do not edit. -->

Review the current work with agents that did not write it. Anything after the command says what to review; otherwise review every commit that is not on the remote default branch yet.

1. **Prepare.** Commit the work and run the checks as `/devctx-check` does. Note the starting commit, the commit under review and what the work is meant to do.
2. **Start two new review agents,** on different models if you can. If you cannot start separate agents, stop and tell me; do not review your own work. Give each the goal, the starting commit and its own `git worktree` at the commit under review. Do not say who or which model wrote it, and do not show either one the other's findings. Reviewers run the code, not only read it, and change nothing. Each returns two lists:
   - **Blocker:** a bug with the exact steps, the expected result and the actual result.
   - **Note:** everything else, including style and worries that could not be reproduced.
3. **Confirm.** Run every blocker's steps yourself. It is confirmed only if it fails here, and either passes on the starting commit or shows the goal is not met. Otherwise it is a note. A bug that was already there goes to me separately.
4. **Record.** Write the merged findings to a temporary JSON file and pass it to the gate command with `review <file>`:

```json
{"commit": "<sha>", "reviewers": 2, "findings": [
  {"title": "", "repro": "", "expected": "", "actual": "", "confirmed": true, "detail": ""}
]}
```

5. **Fix once.** If there are confirmed blockers, have the author fix only those, with a test for each, then run the checks and one more review round. After two failed rounds, stop and bring it to me.

Remove the worktrees you made. Report the outcome first, then each blocker and its fix, then notes, with any security or data-loss worry at the top.
