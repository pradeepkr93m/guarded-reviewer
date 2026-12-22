/**
 * Incident triage: log bundle -> redacted, token-budgeted prompt -> timeline,
 * likely cause and runbook. Same redaction, cost and latency guardrails as
 * the reviewer. Truncation is never silent: the prompt and the report both
 * say how many lines were left out.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Budget, BudgetExceededError, Deadline, type Ledger } from "./budget.js";
import type { Config } from "./config.js";
import { estimateTokens } from "./diff.js";
import type { ModelClient } from "./llm.js";
import { TRIAGE_SYSTEM } from "./prompts.js";
import { Redactor, type RedactionReport } from "./redact.js";
import { TriageOutputSchema, type TriageOutput } from "./schema.js";

export interface LogFile {
  name: string;
  content: string;
}

export function readBundle(path: string): LogFile[] {
  const st = statSync(path);
  if (st.isFile()) return [{ name: path.split("/").pop() ?? path, content: readFileSync(path, "utf8") }];
  const out: LogFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const p = join(dir, entry);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (/\.(log|txt|json|jsonl|ndjson)$/i.test(entry)) out.push({ name: relative(path, p), content: readFileSync(p, "utf8") });
    }
  };
  walk(path);
  return out;
}

export interface Packed {
  text: string;
  omittedLines: number;
  totalLines: number;
}

/**
 * Fit files into `maxTokens`. Each file gets a fair share; a file over its
 * share keeps its head and tail (where incidents usually start and end) and
 * an explicit marker for the omitted middle.
 */
export function packLogs(files: LogFile[], maxTokens: number, redactor: Redactor): Packed {
  const redacted = files.map((f) => ({ name: f.name, lines: redactor.redact(f.content).split("\n") }));
  const totalLines = redacted.reduce((a, f) => a + f.lines.length, 0);
  const share = Math.floor(maxTokens / Math.max(1, files.length));
  let omitted = 0;
  const parts: string[] = [];
  for (const f of redacted) {
    const full = f.lines.join("\n");
    if (estimateTokens(full) <= share) {
      parts.push(`### FILE: ${f.name}\n${full}`);
      continue;
    }
    const head: string[] = [];
    const tail: string[] = [];
    let used = estimateTokens(f.name) + 40;
    let i = 0;
    let j = f.lines.length - 1;
    // Alternate head/tail, 60/40, until the share is used.
    while (i <= j) {
      const takeHead = head.length <= tail.length * 1.5;
      const line = takeHead ? f.lines[i]! : f.lines[j]!;
      const t = estimateTokens(line) + 1;
      if (used + t > share) break;
      used += t;
      if (takeHead) head.push(f.lines[i++]!);
      else tail.unshift(f.lines[j--]!);
    }
    const gap = j - i + 1;
    omitted += gap;
    parts.push(
      `### FILE: ${f.name}\n${head.join("\n")}\n### TRUNCATED: ${gap} line(s) omitted here to fit the token budget\n${tail.join("\n")}`,
    );
  }
  return { text: parts.join("\n\n"), omittedLines: omitted, totalLines };
}

export interface TriageResult {
  status: string;
  output: TriageOutput | null;
  markdown: string;
  redaction: RedactionReport;
  omittedLines: number;
  totalLines: number;
  costUsd: number;
  latencyMs: number;
}

export async function triage(
  files: LogFile[],
  client: ModelClient,
  cfg: Config,
  opts: { ledger?: Ledger; fixtureKey?: string; context?: string } = {},
): Promise<TriageResult> {
  const redactor = new Redactor();
  const packed = packLogs(files, cfg.triageMaxInputTokens, redactor);
  const context = opts.context ? redactor.redact(opts.context) : "";
  const user = [context ? `<context>${context}</context>` : "", `<logs>\n${packed.text}\n</logs>`].filter(Boolean).join("\n\n");
  const budget = new Budget({ model: client.model, maxRunUsd: cfg.maxRunUsd, maxMonthlyUsd: cfg.maxMonthlyUsd, ledger: opts.ledger });
  const deadline = new Deadline(cfg.latencyBudgetMs);
  const redaction = redactor.report();
  const base = { redaction, omittedLines: packed.omittedLines, totalLines: packed.totalLines };

  let reservation: number;
  try {
    reservation = budget.reserve(estimateTokens(TRIAGE_SYSTEM) + estimateTokens(user), cfg.maxOutputTokens);
  } catch (e) {
    if (!(e instanceof BudgetExceededError)) throw e;
    return { ...base, status: "skipped_budget", output: null, markdown: `Triage not run: ${e.message}`, costUsd: 0, latencyMs: 0 };
  }
  opts.ledger?.countRun();
  const res = await client.call({
    kind: "triage",
    system: TRIAGE_SYSTEM,
    user,
    schema: TriageOutputSchema,
    maxTokens: cfg.maxOutputTokens,
    timeoutMs: deadline.timeoutFor(cfg.requestTimeoutMs),
    fixtureKey: opts.fixtureKey,
  });
  const costUsd = budget.settle(reservation, res.usage);
  const markdown = res.output
    ? renderTriage(res.output, { ...base, costUsd, model: client.mode === "fixture" ? `${res.servedBy} (replayed fixture, not a live call)` : res.servedBy })
    : `Triage failed: ${res.status}${res.detail ? ` (${res.detail})` : ""}`;
  return { ...base, status: res.status, output: res.output, markdown, costUsd, latencyMs: Math.round(res.latencyMs) };
}

export function renderTriage(
  o: TriageOutput,
  meta: { redaction: RedactionReport; omittedLines: number; totalLines: number; costUsd: number; model: string },
): string {
  const l: string[] = [
    "# Incident triage (AI draft — verify before acting)",
    "",
    o.summary,
    "",
    "## Timeline",
    "",
    "| Time | Source | Event |",
    "|---|---|---|",
    ...o.timeline.map((t) => `| ${t.time} | ${t.source} | ${t.event.replace(/\|/g, "\\|")} |`),
    "",
    `## Likely cause (confidence ${Math.min(1, Math.max(0, o.confidence)).toFixed(2)})`,
    "",
    o.likely_cause,
    "",
    "**Evidence**",
    "",
    ...o.evidence.map((e) => `- ${e}`),
    "",
    "## Runbook",
    "",
    ...o.runbook.map((s, i) => `${i + 1}. ${s}`),
    "",
    "## Open questions",
    "",
    ...o.open_questions.map((q) => `- ${q}`),
    "",
    "---",
    `Model \`${meta.model}\` · cost $${meta.costUsd.toFixed(4)} · ${meta.redaction.total} value(s) redacted before sending` +
      (meta.omittedLines ? ` · **${meta.omittedLines} of ${meta.totalLines} log lines omitted to fit the budget**` : ""),
  ];
  return l.join("\n");
}
