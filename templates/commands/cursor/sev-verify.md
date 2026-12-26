---
description: Run sev verify (guards, risk, verify commands) and show the receipt
argument-hint: [base ref]
---

Run `sev verify` (if a base ref is given, use `sev verify --base $ARGUMENTS`).

Report the exit code, receipt status, risk level, guard results, and failing command output from `.workflow/last-receipt.json`. Do not edit tests or workflow files to make it pass. Exit codes: 0 passed, 1 command failed, 2 guard violation, 3 high risk needs human approval.
