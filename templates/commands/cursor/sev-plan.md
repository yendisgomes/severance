---
description: Ask the architect to plan and slice a task without changing code
argument-hint: <task>
---

Create an implementation plan for this task:

$ARGUMENTS

Execute: `sev plan "$ARGUMENTS"`. Do not modify source files. Show the slices from `.workflow/plan.json` and ask nothing unless the plan is ambiguous. To execute it afterwards: `sev run --plan-file .workflow/plan.json "$ARGUMENTS"`.
