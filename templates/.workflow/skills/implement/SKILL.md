# Implement

Use for standard-tier work. Goal: deliver a vertical slice that is proven by a failing check before the change and a passing `sev verify` after it.

## Steps

1. **Restate the goal.** Write the objective and 2–5 acceptance criteria in `.workflow/acceptance.json`, each with a `command` that fails today and passes only when the criterion holds, then run `sev contract --lock` before editing (format: `sev schema`). On exit 3, stop and ask the user to approve the contract. Note assumptions instead of asking, unless the ambiguity is irreversible.
2. **Isolate.** Create a branch (`git switch -c agent/<slug>`) or a worktree. Then run `sev start` before any edit: it records the base so `sev verify` also covers your commits. Use `sev start --reset` only when a new task begins, never mid-task.
3. **Slice vertically.** Split the work into small slices that each cross the stack end to end and leave the repo working. Finish one slice before starting the next.
4. **Fail first.** For the slice, add a test or a reproduction script that fails for the intended reason. Run it and keep the failing output. If it passes already, the check does not prove the slice; fix the check.
5. **Implement the minimum** that makes that check pass. Do not refactor unrelated code, delete tests, or add `.skip`, `.only`, `xit(`, or `xtest(`.
6. **Verify.** Run `sev verify`; it diffs against the base recorded by `sev start`.
   - Exit 0: continue to adversarial review.
   - Exit 1: a verify command failed. Read the captured output, fix, rerun.
   - Exit 2: contract guard violation (protected path, deleted or weakened test). Revert that part of the change. Do not work around the guard.
   - Exit 3: high risk. Stop and follow `risk-escalation`.
7. **Review.** Hand the diff and the receipt to a fresh context using `adversarial-review`.
8. **Report.** Summarize slices, assumptions, and the receipt status from `.workflow/last-receipt.json`.
