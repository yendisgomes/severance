# Risk escalation

Use only when `sev verify` exits 3 (high blast-radius change), or when the task clearly touches auth, migrations, secrets, public API contracts, or irreversible data changes.

The goal is one surgical pause, not a running approval dialogue.

## Before pausing

1. Finish the safe part of the work.
2. Run `sev verify` and read `.workflow/last-receipt.json`.
3. Confirm the high-risk classification comes from the changed files, not from an unrelated edit you can drop.

## Decision brief (send once)

Keep it short:

- **Change:** one or two sentences.
- **Why high risk:** the matched files or patterns from the receipt.
- **Evidence:** verify status, commands run, and whether guards passed.
- **Blast radius:** what breaks if this is wrong, and whether it is reversible.
- **Decision needed:** approve, reject, or choose between named options.
- **Default if rejected:** what you will do instead.

Then stop and wait. Do not continue the high-risk part, and do not pass `--ack-high-risk` on your own.

## After the human answers

- **Approved:** rerun `sev verify --ack-high-risk`. Exit 0 is required before reporting done. The acknowledgement applies only to this change.
- **Rejected or redirected:** apply the decision, rerun verify, and continue without another pause unless a new high-risk condition appears.
