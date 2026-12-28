---
description: Run the sev autonomous loop (implement, verify, adversarial review) for a task
argument-hint: <task>
---

Run the sev autonomous loop for this task:

$ARGUMENTS

Steps:
1. Execute: `sev run "$ARGUMENTS"` (positional task; add `--worktree` to isolate on a branch, `--plan` to force architect planning, `--no-plan` to skip it). If `sev` is not on PATH, use `npx github:yendisgomes/severance` or `node <path>/dist/cli.js`.
2. Do not implement the task yourself; the CLI drives implementation, mechanical verification, and fresh-context adversarial review.
3. Report the final status, branch/worktree path, and the summary from `.workflow/run-report.md`. If the run stopped on a slice, suggest `sev run --resume`.
