---
name: devctx-build
description: "Build one coding task twice with separate agents, review both blind, and keep the better one. Use only when the user asks for it by name or asks for two builders."
---

<!-- Generated from slash-commands/devctx-build.md by scripts/gen-skills.mjs. Do not edit. -->

Coordinate one coding task. Four other agents do the work: two build it separately and two review it. You write no code. This costs several times a normal build, so it suits work where a wrong approach is expensive.

**Ground rules, for every agent.** Work only on local branches in separate `git worktree` checkouts. Never push. Ask me before opening a pull request, merging, deleting anything you did not create, or changing billing, auth, CI or dependencies. If you cannot start four separate agents, stop and tell me.

1. **Agree the task.** From what I wrote after the command, show me: the task, two to five results that can be checked by running something ("done when"), what is off limits, the starting commit and its check results (`/devctx-check`), and the model each agent will use. Wait for my yes.
2. **Build twice.** Start two builders from the starting commit with the same brief. Neither hears about the other. Each makes the smallest change that meets "done when", adds tests for what it changes, runs the checks, commits locally and reports what it is unsure about.
3. **Review blind.** Label the builds X and Y in random order. Follow steps 2 and 3 of `/devctx-review`, giving both reviewers both builds with names, models, branch names and commit messages removed. Each also says which build it prefers and why.
4. **Pick one. Never blend them,** because a blend is code nobody reviewed. Take the build with no confirmed blockers, then the one with fewer, then the one both reviewers prefer, then the smaller change.
5. **Record and fix once,** following steps 4 and 5 of `/devctx-review` for the chosen build, from its worktree.
6. **Report in under a page:** ready or stopped, the chosen branch and commit and why it won, blockers and fixes, notes, the check results, which model did what, and time and cost if you can see them. Keep both builds until I decide, and ask me before merging or opening a pull request.
