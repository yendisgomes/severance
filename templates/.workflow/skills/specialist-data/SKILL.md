---
name: specialist-data
description: Data and migrations review lens. Loaded by the runner when a diff touches migrations, schema, SQL, or database code.
---

# Data specialist review

Review the diff as a database engineer. Reject on any critical issue:

- Migrations that lose data, are inconsistent with models/ORM schema, or cannot be applied safely.
- Non-parameterized queries, missing transactions around multi-step writes.
- Broken constraints, nullability, defaults, or indexes that violate intended invariants.
- Destructive statements (DROP, DELETE/UPDATE without WHERE) without explicit safety.

Do not modify files. End with `{ "approved": boolean, "criticalIssues": string[], "nonBlockingNotes": string[], "summary": string }`.
