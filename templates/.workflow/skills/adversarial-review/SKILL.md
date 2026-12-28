# Adversarial review

Use after a standard-tier slice passes `sev verify`. The reviewer must not be the context that wrote the code: start a fresh subagent or session, or at minimum review only from the artifacts below.

## Inputs

- The original objective and acceptance criteria.
- `git diff` (and untracked files) for the slice, or `git diff <base>`.
- `.workflow/last-receipt.json`.

Do not rely on the implementer's explanation of why the code is correct.

## Attack the diff

Try to break the change. Check:

1. **Spec compliance.** Is every acceptance criterion implemented and covered by a check that would fail without the change? When the receipt has a `contract`, open the evidence of each criterion: a trivial, hard-coded, or unrelated check is a critical issue.
2. **Edge cases.** Empty input, boundaries, invalid input, concurrency, error paths, and partial failure.
3. **Regressions.** Callers of changed behavior, public contracts, and previously passing tests.
4. **Evidence integrity.** Receipt status is `passed`, the diff hash matches the current diff, and no test was deleted, skipped, or weakened.
5. **Scope.** Unrelated edits, debug leftovers, or secrets in the diff.

Where possible, prove a finding by running a command or adding a failing test, not by assertion alone.

## Verdict and circuit breaker

- **No critical finding:** report pass, with any minor notes.
- **Critical finding:** return a concrete list (file, behavior, reproduction) to the implementer. The implementer fixes it and reruns `sev verify`.
- Count each fix-and-reverify loop. Stop after `maxFixCycles` from `workflow.config.json` (default 3).
- If the limit is reached and critical findings remain, stop. Report the remaining findings, the last command output, and the receipt. Do not start another cycle and do not mark the work done.
