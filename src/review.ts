/**
 * Review pipeline: redact -> chunk -> budgeted model calls -> filter -> comments.
 * Pure with respect to GitHub: it returns a plan, the caller decides whether
 * to post it. It can only ever produce a non-blocking "COMMENT" review.
 */
import { Budget, BudgetExceededError, Deadline, Ledger, priceFor } from "./budget.js";
import type { Config } from "./config.js";
import { chunkDiff, commentableLines, estimateTokens, parseUnifiedDiff } from "./diff.js";
import type { CallStatus, ModelClient } from "./llm.js";
import { REVIEW_SYSTEM } from "./prompts.js";
import { Redactor, type RedactionReport } from "./redact.js";
import { ReviewOutputSchema, type Finding } from "./schema.js";

export interface ReviewInput {
  diff: string;
  title?: string;
  description?: string;
  /** Fixture key prefix for eval runs; chunk index is appended. */
  fixtureKey?: string;
}

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface ChunkRun {
  index: number;
  files: string[];
  estTokens: number;
  status: CallStatus | "skipped_budget" | "skipped_deadline";
  latencyMs: number;
  costUsd: number;
  servedBy?: string;
  detail?: string;
}

export interface ReviewResult {
  event: "COMMENT";
  body: string;
  comments: InlineComment[];
  /** Everything the model returned, before filtering (for evals and logs). */
  allFindings: Finding[];
  postedFindings: Finding[];
  dropped: { finding: Finding; reason: "low_confidence" | "not_in_diff" | "duplicate" | "over_limit" }[];
  chunks: ChunkRun[];
  skippedFiles: string[];
  redaction: RedactionReport;
  costUsd: number;
  latencyMs: number;
  complete: boolean;
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Stop the model's text from pinging people or teams when posted. */
export function neutralizeMentions(s: string): string {
  return s.replace(/(^|[^\w`])@([A-Za-z0-9][\w-]*(?:\/[\w-]+)?)/g, "$1@\u200b$2");
}

function commentBody(f: Finding): string {
  const parts = [
    `**${f.severity.toUpperCase()} · ${f.category.replace(/_/g, " ")}** — ${f.title}`,
    "",
    f.explanation,
  ];
  if (f.suggestion.trim()) parts.push("", `**Suggestion:** ${f.suggestion}`);
  parts.push("", `<sub>guarded-reviewer · confidence ${f.confidence.toFixed(2)} · AI-generated, non-blocking</sub>`);
  return neutralizeMentions(parts.join("\n"));
}

export async function reviewDiff(
  input: ReviewInput,
  client: ModelClient,
  cfg: Config,
  opts: { ledger?: Ledger; now?: () => number } = {},
): Promise<ReviewResult> {
  priceFor(client.model); // fail before doing any work if the model has no price
  const started = (opts.now ?? Date.now)();
  const redactor = new Redactor();
  const files = parseUnifiedDiff(input.diff);
  const { chunks, skipped } = chunkDiff(files, cfg.maxChunkTokens, redactor);
  const title = redactor.redact(input.title ?? "");
  const description = redactor.redact((input.description ?? "").slice(0, 4000));

  const budget = new Budget({
    model: client.model,
    maxRunUsd: cfg.maxRunUsd,
    maxMonthlyUsd: cfg.maxMonthlyUsd,
    ledger: opts.ledger,
  });
  opts.ledger?.countRun();
  const deadline = new Deadline(cfg.latencyBudgetMs, opts.now);
  const systemTokens = estimateTokens(REVIEW_SYSTEM);

  const allFindings: Finding[] = [];
  const runs: ChunkRun[] = [];
  const summaries: string[] = [];
  let stopReason: string | undefined;

  for (const chunk of chunks) {
    const run: ChunkRun = { index: chunk.index, files: chunk.files, estTokens: chunk.estTokens, status: "ok", latencyMs: 0, costUsd: 0 };
    runs.push(run);
    if (stopReason) {
      run.status = stopReason.startsWith("deadline") ? "skipped_deadline" : "skipped_budget";
      continue;
    }
    if (deadline.expired()) {
      stopReason = "deadline";
      run.status = "skipped_deadline";
      continue;
    }
    const user = [
      `<pr_title>${title}</pr_title>`,
      description ? `<pr_description>${description}</pr_description>` : "",
      `Chunk ${chunk.index + 1} of ${chunks.length}. Files: ${chunk.files.join(", ")}`,
      `<diff>\n${chunk.text}\n</diff>`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let reservation: number;
    try {
      reservation = budget.reserve(systemTokens + estimateTokens(user), cfg.maxOutputTokens);
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) throw e;
      stopReason = e.message;
      run.status = "skipped_budget";
      run.detail = e.message;
      continue;
    }
    const res = await client.call({
      kind: "review",
      system: REVIEW_SYSTEM,
      user,
      schema: ReviewOutputSchema,
      maxTokens: cfg.maxOutputTokens,
      timeoutMs: deadline.timeoutFor(cfg.requestTimeoutMs),
      fixtureKey: input.fixtureKey ? `${input.fixtureKey}${chunks.length > 1 ? `.${chunk.index}` : ""}` : undefined,
    });
    run.costUsd = budget.settle(reservation, res.usage);
    run.latencyMs = Math.round(res.latencyMs);
    run.status = res.status;
    run.servedBy = res.servedBy;
    run.detail = res.detail;
    if (res.status === "ok" && res.output) {
      summaries.push(res.output.summary);
      allFindings.push(...res.output.findings);
    }
  }

  // Filter: confidence threshold, must target a commentable line, dedupe, cap.
  const allowed = commentableLines(files);
  const dropped: ReviewResult["dropped"] = [];
  const kept: Finding[] = [];
  const seen = new Set<string>();
  for (const f of allFindings) {
    const conf = Math.min(1, Math.max(0, f.confidence));
    const g = { ...f, confidence: conf };
    if (conf < cfg.minConfidence) dropped.push({ finding: g, reason: "low_confidence" });
    else if (!allowed.get(f.file)?.has(f.line)) dropped.push({ finding: g, reason: "not_in_diff" });
    else if (seen.has(`${f.file}:${f.line}:${f.category}`)) dropped.push({ finding: g, reason: "duplicate" });
    else {
      seen.add(`${f.file}:${f.line}:${f.category}`);
      kept.push(g);
    }
  }
  kept.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.confidence - a.confidence);
  const posted = kept.slice(0, cfg.maxComments);
  for (const f of kept.slice(cfg.maxComments)) dropped.push({ finding: f, reason: "over_limit" });

  const failed = runs.filter((r) => r.status !== "ok");
  const complete = failed.length === 0;
  const redaction = redactor.report();
  const body = renderBody({ summaries, posted, dropped, runs, failed, skipped, redaction, budget, model: client.model });

  return {
    event: "COMMENT",
    body,
    comments: posted.map((f) => ({ path: f.file, line: f.line, side: "RIGHT", body: commentBody(f) })),
    allFindings,
    postedFindings: posted,
    dropped,
    chunks: runs,
    skippedFiles: skipped,
    redaction,
    costUsd: budget.spentUsd,
    latencyMs: (opts.now ?? Date.now)() - started,
    complete,
  };
}

function renderBody(x: {
  summaries: string[];
  posted: Finding[];
  dropped: ReviewResult["dropped"];
  runs: ChunkRun[];
  failed: ChunkRun[];
  skipped: string[];
  redaction: RedactionReport;
  budget: Budget;
  model: string;
}): string {
  const lines: string[] = ["### guarded-reviewer", ""];
  if (x.summaries.length) lines.push(...x.summaries.map((s) => `- ${neutralizeMentions(s)}`), "");
  lines.push(
    x.posted.length
      ? `Posted **${x.posted.length}** inline comment(s).`
      : "No findings above the confidence threshold.",
  );
  if (x.failed.length) {
    lines.push(
      "",
      `> **Partial review:** ${x.failed.length} of ${x.runs.length} chunk(s) were not reviewed ` +
        `(${[...new Set(x.failed.map((f) => f.status))].join(", ")}). Absence of comments there means nothing.`,
    );
  }
  const t = x.budget.totals();
  const lowConf = x.dropped.filter((d) => d.reason === "low_confidence").length;
  lines.push(
    "",
    "<details><summary>Run details</summary>",
    "",
    `- Model: \`${x.model}\` · chunks: ${x.runs.length} · cost: $${x.budget.spentUsd.toFixed(4)}`,
    `- Tokens: ${t.input_tokens} in, ${t.cache_read_input_tokens} cache read, ${t.cache_creation_input_tokens} cache write, ${t.output_tokens} out`,
    `- Redacted before sending: ${x.redaction.total} value(s)` +
      (x.redaction.total
        ? ` (${Object.entries(x.redaction.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ")})`
        : ""),
    `- Not posted: ${lowConf} below confidence threshold, ${x.dropped.length - lowConf} other`,
    x.skipped.length ? `- Skipped files (lockfiles, binaries, generated, deleted): ${x.skipped.length}` : "",
    "",
    "This review is advisory. It never approves, requests changes or merges.",
    "</details>",
  );
  return lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}
