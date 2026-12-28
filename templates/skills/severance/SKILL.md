---
name: severance
description: Deliver a coding request end to end with mechanical proof. Use when the user asks to implement, fix, refactor, or build something in a repository. Triages the task, plans large work into slices, implements, runs sev verify, handles its exit codes, gets a fresh-context adversarial review, and reports evidence. Works in any repo without editing CLAUDE.md, AGENTS.md, or adding config.
---

# Severance (sev): orchestrator

The user states a request in natural language. You drive it to a verified delivery and pick the commands and flags yourself. The user should not need to remember any CLI syntax.

## Ground rules

- **Zero coupling.** Never create or edit the repository's `CLAUDE.md`, `AGENTS.md`, or `.cursor/rules` to use this workflow. Do not require `sev init`: without `workflow.config.json`, `sev verify` infers the verify commands from the stack (receipt `configSource: "inferred"`).
- If `sev` is not on PATH, use `npx github:yendisgomes/severance` or `node <path-to-severance>/dist/cli.js` (`severance` is the full alias of `sev`). `sev schema` prints the full contract.
- Work on a branch (for example `git switch -c agent/<slug>`) or a worktree, never directly on the default branch.
- Once on that branch or worktree and before any edit, run `sev start`. It records the starting commit so `sev verify` also checks what you commit. If it reports a base kept from an earlier, already delivered task, run `sev start --reset`; never reset in the middle of a task.
- Never delete, skip, or weaken tests, edit protected paths, or change workflow files to make verification pass.
- Decide and record assumptions instead of asking. Ask only for irreversible ambiguity or a high-risk escalation.

## 0. Preflight (optional)

- `sev doctor` checks Node, git, config, agent CLIs, `gh`, and this skill's global install before spending tokens.

## 1. Triage

- **Small or medium** (one behavior, a few files, clear acceptance): go straight to implementation.
- **Large, ambiguous, or multi-module** (several subsystems, new data model, unclear design): plan first.
  - With a configured architect adapter: `sev plan "<task>"` writes `.workflow/plan.json` with ordered slices.
  - Otherwise write the slices yourself: 2-6 ordered slices, each independently verifiable, with expected files and acceptance criteria.
  - Implement one slice at a time; verify each slice before starting the next.
  - Headless alternative: `sev run --plan "<task>"`; if a sliced run stopped midway, `sev run --resume`.
- Several independent tasks: `sev run-parallel --task "<a>" --task "<b>" --concurrency 2` runs each in its own worktree.

## 2. Implement

1. Agree on when the task is done. Write `.workflow/acceptance.json` with 2-5 observable criteria, then run `sev contract --lock` before any edit (`sev plan` already does both):
   `{ "task": "...", "risk": "low|medium|high", "criteria": [{ "id": "...", "statement": "...", "command": "..." }] }`
   - `command` exits 0 only when the criterion holds, so it must fail today, and `verify` also runs it with your tests on the old code, where it must still fail; add `"regression": true` for existing behavior that must keep working. Use `"manual": "<what to check>"` instead only when no command can prove it.
   - Exit 3: **stop**, show the user the criteria and the reasons, and wait. Run `sev contract --approve --yes` only after they explicitly approve. If the contract has to change later, ask again.
2. Where practical, write a failing test or reproduction first and record it: `sev record-red --cmd "<command>"`.
3. Implement the minimum that satisfies the criteria. Keep unrelated refactors out.
4. For isolated headless execution (background, batch, or another model), use `sev run "<task>"`, adding `--worktree` to keep the current checkout untouched.

## 3. Verify mechanically

Run `sev verify`. Flags, chosen as needed:

- `--base <ref>`: only to override the base recorded by `sev start`.
- `--preview-url <url>` and `--screenshot <path>` (repeatable): when the change has a UI or preview to evidence.
- `--json`: when you need the receipt as JSON.
- `--confirm <id>`: only after the user checked that manual criterion.
- `--ack-high-risk`: only after the user explicitly approved that specific change.

| Exit | Meaning | What you do |
| --- | --- | --- |
| 0 | Passed | Continue to review. |
| 1 | A verify command failed or a criterion is not met | Read the captured output, fix the cause, rerun `verify`. |
| 2 | Guard violation (protected path, test deleted/skipped/weakened, missing red proof) | Undo the violation, rerun `verify`. |
| 3 | High-risk change, contract waiting for approval, or manual criterion to confirm | **Stop.** Show the user a short brief (what changed, why it is high risk, receipt) and wait for explicit approval. Never self-approve. |
| 4 | Usage or environment error | Fix the invocation or environment (for example, not a git repository), rerun. |

Stop after 3 failed fix cycles, or as soon as the same failure comes back, and report the failing output and the receipt instead of looping.

## 4. Fresh-context adversarial review

Only after `verify` exits 0. The reviewer must not be the context that wrote the code.

- **Inside Claude Code or Cursor:** start a clean subagent. Give it only the goal and acceptance criteria, the diff (`git diff <base>` with the receipt's `base`, plus untracked files), and `.workflow/last-receipt.json`. Ask it to try to break the change: spec gaps, edge cases, regressions, weakened tests, scope creep.
- **Headless or isolated:** `sev run "<task>"` performs implementation, verification, and fresh-process review with a circuit breaker. If it warns that the reviewer uses the implementer's model, tell the user; `--review-adapter` or `--review-model` picks another one. Agents run without credential variables; if the task needs one, ask the user to add it to `runner.passEnv`.
- **Specialist focus** when the diff touches sensitive areas: `security` (auth, permissions, secrets, payments, input handling), `data` (schema, migrations, SQL, queries), `architecture` (many modules, public contracts, large refactors). Ask the reviewer to apply that lens, or rely on the specialist reviewers `run` adds automatically.
- Critical findings go back to implementation; fix, rerun `verify`, and review again within the cycle limit.

## 5. Deliver

Run `sev pr-summary` to render the evidence. If the user asked for a pull request, `sev open-pr` (or `run --open-pr`) pushes the branch and opens a draft PR with that body. `sev stats` summarizes past runs and their cost; `--prs` adds what was merged or reverted. Give the user a concise summary:

- what changed, and the branch or worktree;
- each acceptance criterion, with its result and evidence;
- receipt status and exit code, verify commands and their results;
- risk level, and whether a high-risk change was approved by the user;
- review outcome, including any specialist reviewers;
- assumptions made and anything left for the user.

Claim done only when `verify` exited 0 (or a high-risk change was explicitly approved) and the review found no critical issue. Quote the receipt; never claim success from intent.
