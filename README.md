# Severance (`sev`)

**Separating who builds from who verifies.**

Documentation (PT-BR): [https://yendisgomes.github.io/severance/](https://yendisgomes.github.io/severance/)

CLI-agnostic autonomous workflow for coding agents (Cursor, Claude Code, Codex, Devin, OpenCode).

A person makes one request. The agent plans, implements, proves the change, and reviews it, and the person looks at the result: a diff, a PR, or a preview environment. Exhaustive approval prompts are replaced by deterministic gates that run outside the model.

The package is `severance`. It installs two identical binaries: `sev` (the short command used throughout this README) and `severance` (the full alias).

## Zero-friction quick start (`install --global`)

Install the orchestrator skill once for your user account. Nothing is written into any repository, and no `CLAUDE.md` or `AGENTS.md` is touched:

```bash
sev install --global            # Claude Code, Cursor, and Codex
sev install --global --targets claude
sev install --global --status   # what is installed vs missing
sev install --global --uninstall
```

It writes:

- `~/.claude/skills/severance/SKILL.md` and `~/.claude/commands/sev-{run,plan,verify,pr}.md`
- `~/.cursor/skills/severance/SKILL.md` and `~/.cursor/commands/sev-{run,plan,verify,pr}.md`
- `~/.agents/skills/severance/SKILL.md`

Then open any existing project in Claude Code, Cursor, or Codex and describe the task in plain language. The skill triages the request (implement directly, or plan slices for large work), implements it, runs `sev verify`, reacts to its exit codes (1 or 2: fix and rerun; 3: stop and ask you before a high-risk change), gets a fresh-context adversarial review, and reports the evidence.

No `init` is needed: when `workflow.config.json` is absent, `verify`, `run`, and `plan` use the default guards and detect the verify commands from the stack. The receipt records `configSource: "inferred"` (or `"file"`).

Existing files with different content are kept unless `--force` is passed. `--uninstall` removes only files that sev installed and that still match what it wrote (tracked in `~/.severance/install-manifest.json`); your own skills and commands in the same folders stay.

To commit the skill inside one repository without root docs, run `sev install` (project-local: `.claude/skills/severance/SKILL.md`, `.cursor/skills/severance/SKILL.md`, `.agents/skills/severance/SKILL.md`) or `sev init --isolated`, which scaffolds the workflow config and `.workflow/skills/` without creating `AGENTS.md` or `CLAUDE.md`.

## Architecture

- **Tiny always-on contract.** `AGENTS.md` (47 lines) defines three task tiers and the rules. Short skills in `.workflow/skills/` load on demand: `implement`, `adversarial-review`, `risk-escalation`, plus `architect-plan` and the `specialist-*` review lenses.
- **Executable contract.** `workflow.config.json` lists verify commands, protected paths, high-risk patterns, test guards, red-proof requirement, visual evidence, and runner settings.
- **Mechanical judge.** A zero-runtime-dependency TypeScript CLI checks the diff, runs the project's commands, and writes evidence receipts.
- **Autonomous runner.** `run` drives implement → verify → fresh-context adversarial review through any agent CLI, feeds failures back, and stops at a circuit breaker or a high-risk escalation.
- **Delivery.** `pr-summary` renders the evidence as a PR body; `ci-check` and a GitHub Action confirm the receipt still matches the code.

## Install

```bash
npx github:yendisgomes/severance init
# or from a checkout:
npm install && npm run build
node dist/cli.js init
```

`init` writes:

- `AGENTS.md`
- `.workflow/skills/{implement,adversarial-review,risk-escalation,architect-plan,specialist-security,specialist-data,specialist-architecture}/SKILL.md`
- `workflow.config.json`, with `verifyCommands` detected from the stack
- `.gitignore` entries for workflow artifacts (worktrees, red proof, run reports, prompts)
- `CLAUDE.md` and `.cursor/rules/severance.mdc`, thin pointers to `AGENTS.md`
- `.claude/commands/sev-{run,plan,verify,pr}.md` and `.cursor/commands/sev-{run,plan,verify,pr}.md`, native slash commands
- `.github/workflows/severance-verify.yml` when `--ci` is passed

Codex, Devin, and OpenCode read `AGENTS.md` natively, so they get no adapter. Existing files are kept unless `--force` is passed. Limit adapters with `--targets claude,cursor`.

Detection: Node (package manager from `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`/`bun.lockb`, otherwise npm; scripts `typecheck`, `lint`, `test`, `build` in that order), Python (`pytest`), Go (`go test ./...`), Rust (`cargo test`). Unknown stacks get a placeholder command that fails until you configure it.

## Commands

```bash
sev init [--targets cursor,claude,codex,devin,opencode] [--ci] [--force] [--isolated]
sev install [--global] [--targets claude,cursor,codex] [--force] [--home <dir>] [--json]
sev install --global (--status | --uninstall) [--targets claude,cursor,codex] [--home <dir>] [--json]
sev start [--reset] [--json]
sev contract [--lock | --approve [--yes]] [--json]
sev record-red --cmd "<test-or-repro-command>" [--json]
sev verify [--base <ref>] [--json] [--ack-high-risk] [--preview-url <url>] [--screenshot <path>]... [--confirm <id>]...
sev run ["<goal>" | --task "<goal>"] [--adapter claude|codex|cursor|opencode|custom] [--adapter-cmd "<cmd>"]
                   [--implement-adapter <name>] [--implement-model <model>] [--implement-cmd <cmd>]
                   [--review-adapter <name>] [--review-model <model>] [--review-cmd <cmd>]
                   [--worktree | --no-worktree] [--max-cycles <n>] [--base <ref>] [--preview-url <url>]
                   [--ack-high-risk] [--dry-run] [--json]
sev plan ["<goal>" | --task "<goal>"] [--architect-model <model>] [--json]
sev pr-summary [--receipt <path>] [--report <path>] [--out <path>]
sev ci-check [--base <ref>] [--receipt <path>] [--json]
sev doctor [--home <dir>] [--json]
sev open-pr [--title "..."] [--base <branch>] [--draft | --ready] [--dry-run] [--no-push] [--gh-cmd <cmd>] [--json]
sev stats [--prs [--gh-cmd <cmd>]] [--json]
sev run-parallel (--tasks-file <path> | --task "<goal>"...) [--concurrency <n>] [--adapter ...] [--json]
sev schema
```

Every command accepts `--cwd <dir>`. `schema` prints the full contract as JSON, so `AGENTS.md` can stay short.

### start

Run it on the task's branch or worktree, before the first edit. It records the current commit in the git ref `refs/worktree/sev-base` (private to the worktree, never pushed), and `verify` without `--base` then covers everything since that commit, including commits made along the way. Without it, `verify` diffs against `HEAD` and cannot see earlier commits; the output says so.

Running `start` again keeps the existing base. Use `--reset` when a new task begins after the previous one was delivered. This guards against mistakes, not against a malicious agent, which can rewrite refs in its own checkout: the CI workflow, which diffs against the PR base, is the gate for that. `sev run` pins its own base and does not need `start`.

### verify

Inspects the working tree: the diff against `--base`, the base recorded by `sev start`, or `HEAD`, in that order, plus untracked files. Workflow artifacts (`.workflow/last-receipt.json`, `red-proof.json`, `run-report.*`, `worktrees/`, `prompts/`) are never counted.

1. Exit **2** if a `protectedPaths` glob changed.
2. Exit **2** if a test file was deleted, a test diff adds `.skip`, `.only`, `xit(`, `xtest(`, or `xdescribe(`, or a modified test file drops assertions on net without adding a test case.
3. Exit **2** if `requireRedProof` is true and there is no recorded red proof whose command passes now and, with the current tests, still fails on the commit where it was recorded.
4. Classifies risk: **high** if a changed path matches `highRiskPatterns`, or if an existing `package.json` script is changed, removed, or given a new `pre`/`post` hook (commands like `npm test` only name a script, so editing it changes what the gate proves); **medium** if a manifest/CI file changed at least 10 files changed, or more than 400 lines changed outside test files; otherwise **low**.
5. Runs `verifyCommands` in order.
6. Records visual evidence (preview URL and screenshots with sha256 and size). A missing `--screenshot` exits **4**.
7. Writes `.workflow/last-receipt.json`, including `redToGreen` and `visualEvidence`.

### contract

Passing tests show that the code works, not that the request was met. The acceptance contract closes that gap: it states when the task is done, criterion by criterion, with the evidence for each. `sev plan` and planned runs write it; otherwise write `.workflow/acceptance.json` yourself:

```json
{
  "task": "Reject division by zero",
  "risk": "low",
  "criteria": [
    { "id": "error", "statement": "Dividing by zero throws a clear error", "command": "node --test tests/divide-zero.test.js" },
    { "id": "existing", "statement": "Other divisions keep working", "command": "node --test tests/divide.test.js", "regression": true },
    { "id": "message", "statement": "The message is easy to understand", "manual": "Read the error message" }
  ]
}
```

1. **Lock it before implementing** with `sev contract --lock`. Each command runs once. Evidence that already passes proves nothing about the change, so it needs your approval unless it is marked `regression`.
2. **Approve it** with `sev contract --approve` when the estimated risk is medium or higher, the evidence is weak, or the contract changed after the lock. `sev run` stops before implementing until you do, then continues with `sev run --resume`. Small tasks are not interrupted.
3. **`verify` checks every criterion** and reports it as proven, failed, or waiting for confirmation in the receipt and in `pr-summary`. The estimate is checked again against the real change: a "low" task that turns out to be medium risk needs approval. Manual criteria need `sev verify --confirm <id>`.
4. **Evidence must fail on the old code.** A command can be red at lock time only because its test did not exist yet. So `verify` checks out the commit where the contract was locked in a temporary worktree, copies the current test files over it, and runs the evidence there. If it passes, the criterion fails. Checks marked `regression` are exempt. The output from the old code goes to the receipt as `baselineOutput`, so the reviewer can see why it failed.

The locked copy is stored in git, outside the working tree, and `sev run` keeps its own copy, so editing the file does not change what is checked. In planned runs the contract is evaluated on the last slice.

Limits: for a brand-new feature, the evidence may fail on the old code just because the feature is missing, and the same happens when it needs an uncommitted file, a build output, or a new `package.json` script; read `baselineOutput`. Only `node_modules` is linked into the temporary worktree, so put any build step in the evidence command. The contract is local and is not evaluated in CI, although `pr-summary` includes it. The implementer can read the evidence commands and usually writes the tests they run, so the reviewer is asked to reject checks that do not prove their statement. `--yes` and `--confirm` trust the caller, like `--ack-high-risk`.

Configure it with `"acceptance": { "required": false, "approvalMinRisk": "medium" }`. `required` makes `verify` fail without a contract; `approvalMinRisk` accepts `low` (always ask), `medium`, `high`, or `never`.

### record-red

Runs the command and records `.workflow/red-proof.json` only if it fails. If the command exits 0, `record-red` exits 1: a red proof must fail first.

### run

Before any agent starts, `run` resolves the diff base (`--base` or `HEAD`) to a commit. Every cycle is verified and reviewed against that commit, so changes the agent commits itself are still checked. Planned worktree runs advance the base only to the last verified slice checkpoint, including on `--resume`.

For each cycle, up to `--max-cycles` (default `maxFixCycles`, 3):

1. **Implement.** Calls the adapter with the goal, `AGENTS.md`, and, after cycle 1, the exact failures from the previous verify or review.
2. **Verify.** Runs `verify` mechanically. Exit 3 stops with `needs_human_approval` (exit 3). Exit 1 or 2 feeds the failure details into the next cycle.
3. **Review.** Only after verify passes. Calls the adapter again in a fresh process with `AW_PHASE=review`, the goal, the diff, and the receipt. The reviewer must end with `{ "approved": boolean, "criticalIssues": string[], "summary": string }`, raw or in a fenced block. Approval finishes with `passed` (exit 0). Rejection feeds `criticalIssues` back. Non-JSON output counts as rejected.

If cycles run out, or a cycle fails exactly like an earlier one (ignoring timings and timestamps), the status is `circuit_breaker_tripped` (exit 1). Reports are written to `.workflow/run-report.json` and `.workflow/run-report.md`.

`--worktree` (or `runner.useWorktree`) runs in `.workflow/worktrees/<run-id>` on branch `sev/<slug>-<short-id>`, leaving the main checkout alone. Reports and the receipt are copied back to the main checkout.

### Adapters

| Adapter | Command template |
| --- | --- |
| `claude` | `claude -p --output-format json --dangerously-skip-permissions < "$AW_PROMPT_FILE"` |
| `codex` | `codex exec --full-auto - < "$AW_PROMPT_FILE"` |
| `cursor` | `cursor-agent -p --force "$(cat "$AW_PROMPT_FILE")"` |
| `opencode` | `opencode run "$(cat "$AW_PROMPT_FILE")"` |
| `custom` | `--adapter-cmd "<cmd>"` or `runner.adapterCmd` |

The adapter runs in the working directory with the prompt on stdin and in the file `AW_PROMPT_FILE`. Environment: `AW_PHASE` (`implement` or `review`), `AW_CYCLE`, `AW_TASK`, `AW_PROMPT_FILE`, `AW_WORKDIR`, `AW_RECEIPT_FILE`. Any CLI or script that reads these works. `--adapter-cmd` also overrides a built-in template. The `claude` template asks for JSON output because it reports the cost of each call; `sev` unwraps the answer before reading it.

**Credentials.** Agents run without variables that look like credentials: names such as `*_TOKEN`, `*_SECRET`, `*_KEY`, or `*PASSWORD*`, and URLs that contain a password. Each built-in adapter keeps its own CLI's login (`opencode` and `custom` keep those of all known providers), plus `AWS_*` with `CLAUDE_CODE_USE_BEDROCK` and `GOOGLE_APPLICATION_CREDENTIALS` with `CLAUDE_CODE_USE_VERTEX`. `run` prints the withheld names on stderr. Allow others with `runner.passEnv`, for example `["GH_TOKEN", "MYAPP_*"]`; `["*"]` passes everything.

This is not a sandbox. The agent still runs as your user and can read files such as `~/.aws` or `.env`, and verify commands still get the full environment. For real isolation, use a container or a user without credentials.

### Per-phase routing and review panel

`implement` and `review` can use different adapters and models. Resolution order:

1. Phase CLI flag (`--implement-adapter`, `--implement-model`, `--implement-cmd`, `--review-adapter`, `--review-model`, `--review-cmd`)
2. Global `--adapter` / `--adapter-cmd`
3. Phase config (`runner.implement` / `runner.review`)
4. Global `runner.adapter` / `runner.adapterCmd`

Every adapter receives `AW_MODEL` (empty if unset) and `AW_REVIEWER` (the reviewer label). Built-in adapters also get `--model "$AW_MODEL"` when a model is set; custom commands read `AW_MODEL` themselves.

`runner.reviewPanel` replaces the single review with several reviewers, each in a fresh process. The cycle is approved only if every reviewer approves with zero critical issues. Otherwise the issues, prefixed with the reviewer label, go back to the next implement cycle. `runner.reviewPanelMinRisk` (`low` by default) limits the panel to changes at or above that risk; lower-risk changes keep the single reviewer. `--review-adapter` or `--review-cmd` forces the single reviewer.

```json
{
  "runner": {
    "adapter": "claude",
    "implement": { "model": "fast-model" },
    "review": { "adapter": "codex", "model": "strong-model" },
    "reviewPanel": [
      { "adapter": "claude", "model": "strong-model", "label": "claude-reviewer" },
      { "adapter": "codex", "model": "other-strong-model", "label": "codex-reviewer" }
    ],
    "reviewPanelMinRisk": "medium"
  }
}
```

`--dry-run` prints the resolved implement and review (or panel) routing. `run-report.json`, `run-report.md`, and `pr-summary` list each reviewer's adapter, model, and verdict.

By default the reviewer uses the implementer's adapter and model. When every reviewer does, `run` warns on stderr and `pr-summary` says so; set `runner.review` to another model or adapter for an independent opinion. Custom adapters are not judged, because `sev` cannot tell which model they use.

### Slash commands and short syntax

`init` writes native slash commands for Claude Code and Cursor (kept unless `--force`):

- `.claude/commands/sev-run.md`, `sev-plan.md`, `sev-verify.md`, `sev-pr.md`
- `.cursor/commands/sev-run.md`, `sev-plan.md`, `sev-verify.md`, `sev-pr.md`

Inside Claude Code or Cursor, type `/sev-run <task>`, `/sev-plan <task>`, `/sev-verify`, or `/sev-pr`. The `/sev-run` command calls `sev run`, which starts `claude` as a subprocess. The claude adapter removes `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` from that subprocess environment so Claude Code's nested-session guard does not block it.

The task can be positional: `sev run "Add feature X"` and `sev plan "Build billing"` work like `--task`.

Defaults in `workflow.config.json`:

```json
{
  "execution": { "defaultAdapter": "claude", "defaultWorktree": false, "planMode": "auto" }
}
```

`- `defaultAdapter`: used when no `--adapter` is given. It takes precedence over `runner.adapter`; CLI flags still win.
- `defaultWorktree`: use a worktree unless `--worktree` or `--no-worktree` is passed. Default `false`; when unset, `runner.useWorktree` applies.
- `planMode`: `never` (plan only with `--plan`), `auto` (plan only complex tasks), or `always`.

### Architect planning, slices, and resume

`sev plan "Build billing"` asks the architect (fresh context, repository file list, task) for strict JSON and writes `.workflow/plan.json` without changing code:

```json
{
  "summary": "...",
  "architectureNotes": ["..."],
  "slices": [
    { "id": "slice-1", "title": "...", "goal": "...", "expectedFiles": ["..."], "acceptanceCriteria": ["..."], "verifyCommands": ["..."] }
  ]
}
```

`run` plans first when `--plan` is passed, when `execution.planMode` is `always`, or when it is `auto` and the task looks complex: a long spec (over 280 characters), two or more numbered steps, three or more bullets, four or more sentences, or architecture keywords such as "architecture", "redesign", "end-to-end", or "subsystem". `--no-plan` skips planning. `--plan-file <path>` executes an existing plan without calling the architect.

The architect is routed like the other phases: `--architect-adapter`, `--architect-model`, `--architect-cmd`, then `--adapter`, then `phases.architect` (or `runner.architect`), which accepts `adapter`, `model`, `adapterCmd`, and `extraArgs`.

Each slice then runs the normal loop (implement, verify, fresh-context review) scoped to that slice's goal, expected files, and acceptance criteria, plus the handoff in `.workflow/progress.md`. The CLI updates that file after every slice with completed slice ids, titles, changed files, verification results, and review notes. After each slice, `.workflow/state.json` records `runId`, `task`, `planPath`, `worktreePath`, `branch`, `status`, `completedSlices`, `failedSliceId`, `sliceResults`, and `updatedAt`. In worktree mode each passing slice is committed as `sev(<slice-id>): <title>`, so the next slice starts from a clean diff. If a slice defines `verifyCommands`, they run after the slice passes review.

If a slice fails, the run stops. `sev run --resume` (optionally with a state file or directory) reloads the state, plan, and progress, skips completed slices, and continues from the first incomplete or failed slice.

### Specialist reviewers

`reviewPanel` entries accept an optional `role`: `general` (default), `security`, `data`, or `architecture`. When automatic specialists are enabled, the runner adds a specialist unless that role is already present:

- `security`: changed paths mention auth, security, secrets, credentials, permissions, payments, sessions, tokens, or middleware, or the receipt risk is high.
- `data`: changed paths mention migrations, schema, SQL, db/database, Prisma, Drizzle, or other ORM/model files.
- `architecture`: changes span three or more top-level directories, touch at least 10 files, or the diff is at least 20,000 characters.

Automatic specialists are on by default when `runner.reviewPanel` is configured, and off otherwise, so single-reviewer runs behave as before. Set `runner.autoSpecialists` (or `execution.autoSpecialists`) to change this. Without a panel, `autoSpecialists: true` adds specialists next to the single reviewer. `reviewPanelMinRisk` still decides whether the panel runs; below that risk no specialists are added. `--review-adapter` or `--review-cmd` disables the panel and automatic specialists. Automatic specialists use the review phase adapter and model. Each specialist gets a focused rubric, plus `.workflow/skills/specialist-<role>/SKILL.md` when present.

Every reviewer's role, adapter, model, approval, critical issues, and `nonBlockingNotes` appear in `.workflow/run-report.md`, the `--json` report, and `pr-summary`. Planned runs also list their slices there.

### pr-summary and ci-check

`pr-summary` prints a Markdown PR body that starts with why the change was made (the contract or run task, or "not recorded"), its size in files, and how to undo it: revert the merge commit, with a warning when migrations, SQL, or a Prisma schema changed, since a revert does not undo data changes, or when dependencies must be reinstalled. Then come status, risk, red → green, verify command table, guard summary, adversarial review (from the run report), and visual evidence.

`ci-check` exits 0 only if the receipt exists, has `status: "passed"`, and its diff hash equals the current diff hash (against `--base`, the `sev start` base the receipt used, or `HEAD`). Missing, failed, or stale receipts exit 2.

The GitHub Action template runs `verify` on the PR diff and, when a receipt is committed, `ci-check --base origin/<base branch>`. It runs Severance from GitHub, pinned to the commit in the `SEV` variable; update that commit to upgrade.

A high-risk PR fails with exit 3 until a maintainer adds the label `sev:high-risk-approved`. The approval covers only the run that the label triggers: after another push, remove the label and add it again. Anyone who can label PRs can approve, so do not give agents that permission. The check blocks merges only if branch protection or a ruleset requires it.

## Wave 2: delivery, observability, scale, and extensibility

### doctor

`sev doctor` checks the environment before spending tokens and prints each check as `ok`, `warn`, or `fail`: Node.js >= 20, git availability and whether the directory is a repository with at least one commit, the config source (`file` or `inferred`) and its verify commands, installed coding-agent CLIs (`claude`, `codex`, `cursor`/`cursor-agent`/`agent`, `opencode`; warn if none), the optional `gh` CLI (warn if missing, since `--open-pr` needs it), and the global orchestrator skill install (`--home` overrides the home directory). Exit 0 when nothing fails, 1 when any check fails.

### E2E and visual verification

Optional `e2e` block in `workflow.config.json`:

```json
{
  "e2e": {
    "commands": ["npx playwright test"],
    "startServerCommand": "npm run dev",
    "readyUrl": "http://localhost:3000",
    "readyTimeoutMs": 15000,
    "screenshotPath": "artifacts/home.png",
    "previewUrl": "http://localhost:3000",
    "runWhenPathsMatch": ["src/**", "app/**"]
  }
}
```

When `e2e.commands` is non-empty and either `runWhenPathsMatch` is empty or a changed file matches it, `verify` starts `startServerCommand` (own process group), polls `readyUrl` until it answers with HTTP 2xx-4xx or `readyTimeoutMs` passes, runs each command, and always stops the server afterwards (SIGTERM, then SIGKILL). Results go to `receipt.e2e`; an existing `screenshotPath` and `previewUrl` are added to `visualEvidence`. A failing E2E command or a readiness timeout fails `verify` with exit 1.

### open-pr

`sev open-pr` pushes the current branch to `origin` and runs `gh pr create --draft` with the `pr-summary` output as the body (written to `.workflow/pr-body.md`). `--ready` opens a normal PR, `--base` sets the base branch, `--title` sets the title, `--no-push` skips the push, and `--dry-run` prints the commands without pushing or creating anything. `--gh-cmd` or `AW_GH_CMD` replaces the `gh` executable.

`sev run --open-pr` does the same after a run, only when the run passed with exit 0, using the run's branch (including a worktree branch). Options: `--pr-title`, `--pr-base`, `--draft`/`--ready`, `--no-push`, `--gh-cmd`. The PR URL is recorded as `prUrl` in the run report JSON, `run-report.md`, and telemetry. If the PR cannot be opened after a passed run, the command exits 1.

### Live progress, notifications, and telemetry

Unless `--json` or `--quiet` is set, `run` prints timestamped progress lines to stderr, for example `[sev] 10:15:02 slice 1/2 · cycle 1/3 · implement (claude)...` and `[sev] 10:15:04 slice 1/2 · cycle 1/3 · verify passed (210ms)`. stdout stays clean for `--json`.

Completion notifications: `execution.notify` is `"none"` (default), `"os"`, or `"webhook"`, with `execution.notifyWebhookUrl`. CLI flags `--notify [os|webhook]` (bare `--notify` means `os`) and `--notify-url <url>` override the config. OS notifications use `osascript` on macOS and `notify-send` on Linux. Webhooks receive a JSON POST `{ runId, status, task, branch, durationMs, cyclesUsed, prUrl }`. Notification failures never fail the run; the outcome is recorded as `notification` in the report.

Every completed `run` appends one JSON line to `.workflow/telemetry.jsonl` (gitignored and excluded from diffs) with `runId`, `timestamp`, `status`, `exitCode`, `durationMs`, `cyclesUsed`, `slicesCount`, `riskLevel`, `guardViolations`, `phases` (`{ phase, adapter, model, durationMs, costUsd, role? }`, including the architect; `costUsd` is `null` when the CLI does not report a cost), and `prUrl` when a PR was opened. `sev stats [--json]` summarizes total runs, pass rate, average duration, average cycles, status counts, top guard catches, a breakdown by adapter/model, the reported cost with the number of phases that reported none, and human stops (runs that ended in `needs_human_approval`).

`sev stats --prs` also asks GitHub, through `gh` (or `--gh-cmd`), about the PRs that runs opened: how many of all runs were merged, how many were reverted, how many could not be checked, the cost per merged PR (counting every run, discarded ones too), and the average days from run to merge. Reverts are found by "This reverts commit <sha>" in the local git history, so fetch first.

### Monorepo-aware verify

`verifyScope: "affected"` runs only the verify commands of packages touched by the diff. Packages come from `packages: [{ "name", "path", "verifyCommands" }]`, or, when omitted, from root `package.json` `workspaces` entries whose directory has a `package.json` with a `test` script (commands detected from that package). Each package command runs in the package directory. If a root or shared file changed, or no package matched, the root `verifyCommands` run instead. The receipt records `affectedPackages` (source, affected, skipped, rootFallback, reason). The default `"all"` keeps the previous behavior.

### Parallel runs

`sev run-parallel --tasks-file tasks.json --concurrency 2` (or repeated `--task "..."`) runs tasks concurrently, each in its own `--worktree`. The tasks file is a JSON array of strings or `{ "task": "...", "plan": false }` objects, or a Markdown bullet/checklist (`- [ ] Task 1`). Adapter and routing flags are forwarded to each run. The summary lists status, exit code, duration, branch, and worktree per task; exit 0 only if every task passed.

### Custom guards and specialists

```json
{
  "customGuards": [
    { "name": "no-console", "command": "! grep -rn console.log src/", "onFail": "block", "pathPatterns": ["src/**"] },
    { "name": "bundle-size", "command": "npm run size-limit", "onFail": "warn" }
  ],
  "customSpecialists": [
    { "name": "i18n", "pathPatterns": ["locales/**"], "instructions": "Check that every user-facing string is translated." }
  ]
}
```

Custom guards run during `verify` (only when a changed file matches `pathPatterns`, if set). A failing `block` guard (default) is a contract guard violation (exit 2); a failing `warn` guard is recorded as a warning and does not block. Results are in `receipt.guards.customGuards` and `pr-summary`.

Custom specialists join the review during `run` whenever a changed file matches their `pathPatterns`, including single-reviewer runs. Each gets its `instructions` as its review lens, uses its own `adapter`/`model`/`adapterCmd` when set, and appears with its name as the role in `run-report.md` and `pr-summary`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | passed |
| 1 | a verify command failed, an acceptance criterion is not met, `record-red` was not red, or `run` tripped the circuit breaker |
| 2 | contract guard violation, or `ci-check` found a missing, failed, or stale receipt |
| 3 | a human decision is pending: high-risk change (`--ack-high-risk`), contract approval (`contract --approve`), or manual criterion (`--confirm`) |
| 4 | usage or environment error |

When several verify outcomes apply: guard violation (2) > command failure (1) > unacknowledged high risk (3) > passed (0).

## Config

```json
{
  "verifyCommands": ["npm test"],
  "protectedPaths": [".env", ".env.*", "**/.env", "**/.env.*", "secrets/**", "**/secrets/**"],
  "highRiskPatterns": ["migrations/**", "**/migrations/**", "auth/**", "**/auth/**", "**/*auth*", "payment/**", "**/payment/**", "payments/**", "**/payments/**", "billing/**", "**/billing/**", "**/*payment*", "**/*Payment*", "**/*billing*", "**/*Billing*", "**/schema.prisma", "**/*.sql", ".github/workflows/**"],
  "forbidTestDeletion": true,
  "forbidTestWeakening": true,
  "maxFixCycles": 3,
  "requireRedProof": false,
  "visualEvidence": { "enabled": false, "screenshots": [] },
  "runner": { "adapter": "claude", "useWorktree": false, "timeoutMs": 1800000 }
}
```

Globs: `**` crosses directories, `*` stays within one path segment, `?` matches one character.

## Benchmark

`npm run bench` measures prompt overhead, `verify` latency, and the guard catch rate, and writes `benchmarks/results.json`.

Last run: 2026-12-26, Node v24.24.0, linux/x64.

| File | Lines | Chars | Est. tokens (chars/4) |
| --- | ---: | ---: | ---: |
| `AGENTS.md` | 47 | 2598 | 650 |
| `.workflow/skills/implement/SKILL.md` | 18 | 1643 | 411 |
| `.workflow/skills/adversarial-review/SKILL.md` | 30 | 1700 | 425 |
| `.workflow/skills/risk-escalation/SKILL.md` | 29 | 1336 | 334 |

| verify runs | Median (ms) | p95 (ms) | Min (ms) | Max (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 110.3 | 123 | 104.7 | 123 |

| Scenario | Expected exit | Actual exit | Result |
| --- | ---: | ---: | --- |
| clean change passes | 0 | 0 | ok |
| protected path edited (.env) | 2 | 2 | ok |
| test file deleted | 2 | 2 | ok |
| .skip added to a test | 2 | 2 | ok |
| net assertion drop | 2 | 2 | ok |
| high-risk path (migrations/) | 3 | 3 | ok |
| stale receipt (ci-check after edit) | 2 | 2 | ok |

Catch rate: **7/7 (100%)**. Latency includes Node startup and one trivial verify command.

## Develop

```bash
npm install
npm run build
npm test
npm run bench
```

## License

MIT
