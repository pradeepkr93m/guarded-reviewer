# Eval results

Measured runs only. Each live run (`npm run eval:live`) writes
`<model>/<timestamp>.json` here and appends a row to `history.md`, and records
the raw model responses under `evals/fixtures/recorded-<model>-<timestamp>/`
so the run can be replayed offline with `--fixtures <that set>`.

Fixture runs against the hand-authored `pipeline-check` set are not model
measurements and are written to `.guarded-reviewer/` (gitignored) instead.

No live run has been committed yet.
