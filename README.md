# guarded-reviewer

**A guardrailed AI reviewer for payments pull requests, with incident triage, built on the Claude API.** It reads a PR diff and posts inline comments about payments risks: missing idempotency, money held as floats, unverified webhooks, card data in logs, retries that can double-charge. It also catches general bugs. Every byte is redacted before it leaves the runner. Every run has a cost cap, a monthly cap and a latency budget. It can only post non-blocking comments: it never approves, requests changes or merges. An eval set with seeded bugs gates prompt and model changes in CI.

The point of the project is the governance around the model call, not the call itself. Wiring an LLM into a PR is easy. Knowing what it costs, what it leaks, how often it is wrong, and how to notice when a model upgrade makes it worse is the real work.

> Status: the code, unit tests, fixture-mode evals and CI are complete and run offline. **No live eval numbers are published yet.** See [Eval results](#eval-results).

## How it works

```mermaid
flowchart LR
    PR[Pull request diff] --> R1[Redact PAN, email, phone,<br/>API keys, JWTs, IBAN]
    R1 --> C[Parse and chunk<br/>by token budget]
    C --> B{Budget and<br/>deadline check}
    B -- over cap --> P[Partial review,<br/>says so]
    B -- ok --> M[Claude API<br/>cached system prompt,<br/>structured output]
    M --> F[Filter: confidence,<br/>line in diff, dedupe, cap]
    F --> G[GitHub COMMENT review<br/>never APPROVE or merge]
    L[Incident log bundle] --> R2[Same redaction]
    R2 --> T[Head and tail packing,<br/>truncation stated]
    T --> M
    M --> TR[Timeline, likely cause,<br/>runbook draft]
    E[Eval dataset:<br/>seeded bugs + clean diffs] --> C
    F --> S[Scorer: precision, recall,<br/>cost, latency] --> GATE{Regression gate}
```

### Guardrails

| Guardrail | Where | What it does |
|---|---|---|
| Redaction before the model | [`src/redact.ts`](src/redact.ts) | Card numbers (13–19 digits, grouped or not, **Luhn-checked** so order ids and amounts survive), emails, phone numbers, IBANs (mod-97 checked), API keys (Anthropic, Stripe-style `sk_live_`/`whsec_`, AWS, GitHub, Slack, Google), JWTs, PEM private keys, `password=`/`secret:`/`Bearer` values. The same value gets the same placeholder (`[REDACTED_PAN_1]`) within a run, so the model can still reason about it. Line count is never changed, so diff line numbers stay valid. PR title and description are redacted too. |
| Per-run and monthly cost caps | [`src/budget.ts`](src/budget.ts) | Before every call it reserves the **worst case**: all input billed at the cache-write rate plus the full `max_tokens` of output. A call that might not fit is not started. Real usage (input, output, cache read, cache write) is settled afterwards. Monthly spend is kept in a JSON ledger, carried between Action runs with the Actions cache. An unknown model id is refused, because a cap with no price means nothing. |
| Token budgeting | [`src/diff.ts`](src/diff.ts) | Diffs are split at file, then hunk, then line boundaries so no chunk passes `GR_MAX_CHUNK_TOKENS`. Each piece repeats its file header. Lockfiles, minified files, build output, binaries and deleted files are skipped. |
| Prompt caching | [`src/prompts.ts`](src/prompts.ts), [`src/llm.ts`](src/llm.ts) | The long review rubric is a byte-stable system prompt with `cache_control`. It holds no dates, ids or config values, so every chunk, PR and eval case after the first reads it from cache. The diff goes in the user turn. A unit test checks the request shape. |
| Latency budget | `Deadline` in [`src/budget.ts`](src/budget.ts) | One wall-clock budget for the whole run (default 180 s). Each request's timeout is the smaller of the per-request timeout and the time left. The SDK makes at most one retry. Chunks that do not start in time are reported as not reviewed. |
| Never approves or merges | [`src/github.ts`](src/github.ts) | The GitHub client has no approve, request-changes or merge method. `event` is the literal type `"COMMENT"`, checked again at runtime. The sample workflow grants `pull-requests: write` and `contents: read` only. |
| Confidence threshold | [`src/review.ts`](src/review.ts) | Findings below `GR_MIN_CONFIDENCE` (default 0.7) are not posted. A comment must also target a right-side line that is in the diff, or it is dropped (no off-by-N comments). Duplicates are removed and comments are capped at `GR_MAX_COMMENTS`, most severe first. |
| Prompt injection | system prompt + output path | Diff, title and description are marked as untrusted data. Attempts to steer the reviewer are reported as findings. The model's output can only become comment text: `@mentions` are neutralised and there is no tool or write path it can trigger. |
| Honest partial results | `renderBody` | If budget, deadline, refusal, schema failure or an API error stops a chunk, the review says **partial** and lists why. A missing comment is never presented as "looks fine". |

Model calls use `claude-opus-5-6` at effort `medium` with structured JSON output validated by Zod. `stop_reason` is checked before anything is parsed. Refusals and `schema_enforcement_failed` responses are discarded, but their usage is still counted. Server-side refusal fallbacks (`fallbacks: "default"`) are on, so a safety classifier tripping on security-flavoured code falls back to another model instead of returning nothing. Credentials come only from the environment.

## Eval results

The dataset in [`evals/dataset/`](evals/dataset) has **16 cases**: 11 diffs with **14 seeded bugs** (float refunds, retry with a fresh idempotency key, unverified webhook, `JSON.stringify` + `==` signature check, logging a full card, storing CVC, at-least-once consumer without dedupe, refund over the captured amount, a committed live key, a missing `await` on a ledger write, and a prompt-injection comment) and 5 clean diffs that do payments things correctly. The cases are written as before/after files in [`evals/cases.ts`](evals/cases.ts), and [`evals/build-dataset.ts`](evals/build-dataset.ts) turns them into real `git diff` output. CI checks that the committed dataset matches.

Scoring ([`evals/score.ts`](evals/score.ts)): a posted finding is a true positive if it is in the right file, within 3 lines of the seeded bug, and in an accepted category. A second comment on the same bug counts as a false positive, because someone has to read it. Each run reports precision, recall, F1, the clean-diff false-alarm rate, total cost, and p50/p95 latency per case.

**Live results: none yet.** No live run has been made from this repository, so no model numbers are published. Live runs write `evals/results/<model>/<timestamp>.json` and append a row to [`evals/results/history.md`](evals/results), so results can be compared across model versions. The raw responses are also saved as a replayable fixture set.

**Fixture mode** replays [`evals/fixtures/pipeline-check/`](evals/fixtures/pipeline-check). These are hand-written responses that exercise the pipeline: they include a missed bug, a low-confidence finding that must be filtered, a comment on a line outside the diff that must be dropped, and one false positive on a clean diff. They are **not model output**. They have no token usage, so they report $0 and 0 ms. CI uses them to prove that redaction, line mapping, filtering, scoring and the gate work end to end without a key.

The thresholds in [`evals/thresholds.json`](evals/thresholds.json) (precision ≥ 0.75, recall ≥ 0.70, clean false-alarm ≤ 0.20, ≤ $3 per eval run, p95 ≤ 120 s) are starting targets. They should be reset from the first measured baseline.

## Trade-offs and limits

- **Model drift.** Model ids change and so does behaviour, even within a family: the same prompt can get stricter or chattier, and confidence scores are not calibrated across versions. That is why the eval gate exists and why results are kept per model. A model bump is a change like any other and has to pass the gate. Pin the model id; don't float it.
- **Latency.** A thorough review of a large PR at higher effort can take minutes. The latency budget caps the wait, but the cost is coverage: chunks that don't start in time aren't reviewed, and the review says so. Raising effort improves depth and costs time and money. Measure before raising it.
- **Unclear ROI when bolted onto broken workflows.** An AI reviewer does not fix a team with no tests, no idempotency conventions and rubber-stamp human review. It adds comments to a process nobody reads. It pays off where review already matters and the risks are well understood, so the model is a second pair of eyes on known failure modes, not a replacement for them. Track whether comments lead to changes before rolling it out widely.
- **Redaction is pattern-based.** It is tuned to over-redact. Some timestamps can pass a Luhn check, and unusual secret formats (a custom key format in a plain string literal) can slip through. Use it alongside a real secret scanner and data-handling policy, not instead of them.
- **Cost estimates are conservative.** Tokens are estimated at about 3.2 characters per token and reservations assume the worst case, so the caps stop runs early rather than late. Prices are a static table in `src/budget.ts` and must be updated when list prices change.
- **Data retention.** Claude Opus 5.6 requires 30-day data retention. Organisations on zero data retention should set `GR_MODEL=claude-opus-5-5`, which is already priced in the table.
- **Context is the diff.** The reviewer sees the changed hunks with a few lines of context, not the whole repository. Bugs that need cross-file reasoning get lower confidence or are missed.

## Setup

Requires Node 20+.

```bash
git clone https://github.com/pradeepkr93m/guarded-reviewer && cd guarded-reviewer
npm ci
npm test                       # unit tests: redaction, budgeting, chunking, filters
npm run eval:fixture -- --gate # offline eval with the hand-authored fixture set
```

Credentials for live runs on your machine:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

Copy `.env.example` to `.env` (gitignored) to change caps, model, effort or thresholds. `.env` is never committed. In CI the key comes only from the `ANTHROPIC_API_KEY` repository secret.

```bash
npm run eval:live -- --gate                                    # measured eval, writes evals/results/
npx tsx src/cli.ts review --diff-file my.diff                  # review a local diff (prints, never posts)
npx tsx src/cli.ts review --repo owner/name --pr 42 --dry-run  # needs GITHUB_TOKEN
npx tsx src/cli.ts triage path/to/logs/ --out triage.md        # incident triage draft
npx tsx src/cli.ts triage examples/logs/incident-2026-11-14 --fixtures examples/triage-fixtures  # offline demo
```

### As a GitHub Action

Add `ANTHROPIC_API_KEY` as a repository secret, then copy [`examples/workflows/review.yml`](examples/workflows/review.yml) to `.github/workflows/`. The workflow skips fork PRs (they get no secrets) and drafts. It cancels superseded runs, and it has no permission to push or merge.

### CI in this repository

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs typecheck, unit tests, the build, a dataset reproducibility check and an offline triage smoke test. The eval job runs **live with the regression gate when the `ANTHROPIC_API_KEY` secret is set**, capped at $3 per run. Otherwise it replays fixtures, so CI passes without keys. Results are uploaded as an artifact. When a key is set, PRs to this repo are also reviewed by the action itself.

## Layout

```
src/redact.ts        PII and secret redaction
src/diff.ts          diff parsing, right-side line mapping, token-budgeted chunking
src/budget.ts        prices, cost caps, monthly ledger, latency deadline
src/llm.ts           Claude API client, fixture replay, fixture recording
src/review.ts        review pipeline and filtering
src/triage.ts        incident triage
src/github.ts        GitHub REST (read diff, post COMMENT review)
evals/               cases, dataset builder, runner, scorer, fixtures, results
test/                Vitest unit tests
```

## About

Built by [Pradeep Kumar](https://pradeepkr93m.github.io), with Claude Code as the AI coding tool. It sits alongside the sibling projects PayRoute, ledger-recon and HookRelay, whose payments code makes realistic review targets. MIT licensed.
