# Severance

Autonomous by default. Human approval is replaced by machine-checked gates, not by trust in prose.
Run `sev schema` for exact CLI syntax, config fields, and exit codes.

## Tiers

Classify the task before editing. When unsure, pick the higher tier.

- **Trivial** — docs, comments, formatting, or a one-file fix with an obvious blast radius.
  Implement directly, then run `sev verify`.
- **Standard** — features, bug fixes, refactors.
  Follow `.workflow/skills/implement/SKILL.md`: isolate the work, split it into vertical slices,
  write a failing test or reproduction first and record it with
  `sev record-red --cmd "<command>"`, implement the minimum, then run
  `sev verify`. Then follow `.workflow/skills/adversarial-review/SKILL.md`
  in a fresh context and fix what it finds, up to `maxFixCycles`.
- **High-risk** — anything `verify` flags as high blast radius (exit code 3), or that
  touches auth, migrations, secrets, public contracts, or data deletion.
  Follow `.workflow/skills/risk-escalation/SKILL.md`: pause once with a short decision brief.

## Verify exit codes

| Code | Meaning | What to do |
| --- | --- | --- |
| 0 | Passed | Continue, or report done with the receipt status. |
| 1 | A verify command failed | Read the captured output, fix the cause, rerun. |
| 2 | Contract guard violation | Undo the protected-path edit or the test deletion/weakening; record a red proof if required. |
| 3 | Human decision pending | Escalate once; never self-approve (`--ack-high-risk`, `contract --approve`, `--confirm`). |

Run `sev start` before the first edit so `sev verify` also covers commits. Never `--reset` it mid-task.

## Rules

1. Work on a branch or worktree. Do not commit to the default branch.
2. A slice is done only when `sev verify` exits 0 and writes `.workflow/last-receipt.json`.
   Quote the receipt status in the final report. Never claim success from memory or intent.
3. Do not edit, delete, skip, or weaken tests to make verification pass. Do not remove assertions.
4. Do not modify protected paths listed in `workflow.config.json`.
5. Do not acknowledge, approve, or confirm on a human's behalf without their explicit approval.
6. Ask a human only for irreversible ambiguity or a high-risk escalation.
   Otherwise decide, record the assumption, and continue.
7. If verification still fails after `maxFixCycles`, stop and report the failing command
   output and the receipt. Do not loop forever.
8. Keep this file short. Load skills only when the tier needs them.
9. Do not edit the workflow files themselves to relax a gate.
10. For delivery, summarize with `sev pr-summary`. CI re-checks the receipt with `sev ci-check`.
