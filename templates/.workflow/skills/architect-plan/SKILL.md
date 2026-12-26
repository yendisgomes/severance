---
name: architect-plan
description: Plan a complex task and split it into small, independently verifiable slices. Loaded by sev plan.
---

# Architect plan

Do not edit files. Read the task and the repository layout, then design the smallest sound solution.

1. Restate the goal and constraints in one or two sentences.
2. Note architecture decisions: modules touched, contracts, data model, risks.
3. Split the work into ordered slices. Each slice:
   - delivers one coherent, testable increment and leaves verification passing;
   - lists expected files and concrete acceptance criteria;
   - depends only on earlier slices.
4. Prefer 2-6 slices. Use 1 slice when the task is small.

Return exactly one JSON object:

```json
{
  "summary": "...",
  "architectureNotes": ["..."],
  "slices": [
    { "id": "slice-1", "title": "...", "goal": "...", "expectedFiles": ["..."], "acceptanceCriteria": ["..."] }
  ]
}
```
