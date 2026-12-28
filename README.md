# Severance

[![sev verify](https://github.com/yendisgomes/severance/actions/workflows/severance-verify.yml/badge.svg)](https://github.com/yendisgomes/severance/actions/workflows/severance-verify.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Your coding agent says "done". Severance makes it prove it.**

Severance (`sev`) puts a mechanical judge between a coding agent and your main branch. The agent writes the code; a CLI outside the model checks the diff, runs your tests, and leaves a receipt. Works with Claude Code, Codex, Cursor, and OpenCode.

[Documentation (PT-BR)](https://yendisgomes.github.io/severance/) · [Reference](docs/reference.md)

## What it catches

Here an agent claimed a fix, but only added a test that always passes:

```console
$ sev verify
sev verify: command_failed (exit 1)
risk: low
acceptance contract: 0/1 criteria met
  - qty: FAILED — two mugs cost 10 (`node --test tests/qty.test.js`)
    This evidence also passes on the code before the change, so it does not prove the criterion.
```

<sub>Output shortened.</sub>

It also stops deleted, skipped, or weakened tests, edits to protected files such as `.env`, and changes to auth, payments, or migrations that no person approved.

## Quick start

You need Git and Node.js 20 or later. Install the skill once for your user; nothing is written to your repositories:

```bash
npx github:yendisgomes/severance install --global
```

Then open a project in Claude Code, Cursor, or Codex and ask for what you want, for example `/sev-run add pagination to the orders list` in Claude Code or Cursor. The agent implements it, runs the checks, gets a review from a fresh context, and reports the evidence.

To use the `sev` command yourself, install it from a clone:

```bash
git clone https://github.com/yendisgomes/severance.git
cd severance
npm install && npm run build && npm link
```

Then, in your project:

```bash
sev start                       # before the first edit
sev verify                      # check everything changed since then
sev run "Add pagination"        # or let an agent do the whole loop
```

## How it works

```mermaid
flowchart LR
  A[Request] --> B[Implement<br/>agent]
  B --> C[Verify<br/>plain code]
  C -- not proven --> B
  C -- high risk --> H[You decide]
  C -- passed --> D[Review<br/>fresh context]
  D -- found a problem --> B
  D -- approved --> E[Pull request<br/>with evidence]
```

- **Proof, not claims.** An [acceptance contract](docs/reference.md#contract) states when the task is done. Each check must fail on the old code and pass on the new.
- **People only where it matters.** Low-risk work flows through; high-risk changes stop and wait for you.
- **A loop with a brake.** It stops after three cycles, or as soon as a failure repeats.
- **No configuration needed.** Checks are detected for Node, Python, Go, and Rust. Add a [`workflow.config.json`](docs/reference.md#config) to change the rules.

Severance is not a sandbox: agents run as your user. See [what they can still read](docs/reference.md#adapters).

## Commands

| Command | What it does |
| --- | --- |
| `sev verify` | Check the change and write the receipt |
| `sev run` | Implement, verify, and review in a loop |
| `sev plan` | Split a large task into slices |
| `sev contract` | Lock and approve the acceptance criteria |
| `sev open-pr` | Open a pull request with the evidence |
| `sev init --ci` | Add the config and the GitHub Actions check to a project |
| `sev stats` | Show pass rate, cost, and merges |
| `sev doctor` | Check your environment |

All commands and options are in the [reference](docs/reference.md#commands).

## Contributing

Issues and pull requests are welcome. After cloning, run `npm install` and `npm test`.

Changes go through Severance's own CI check. High-risk ones need a maintainer's approval.

## License

[MIT](LICENSE)
