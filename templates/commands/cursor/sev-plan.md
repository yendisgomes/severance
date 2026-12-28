---
description: Ask the architect to plan and slice a task without changing code
argument-hint: <task>
---

Create an implementation plan for this task:

$ARGUMENTS

Execute: `sev plan "$ARGUMENTS"`. Do not modify source files. Show the slices and the acceptance contract. If the contract is waiting for approval, ask the user and run `sev contract --approve --yes` only after they approve. To execute it afterwards: `sev run --plan-file .workflow/plan.json "$ARGUMENTS"`.
