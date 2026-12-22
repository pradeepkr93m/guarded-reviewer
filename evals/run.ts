/**
 * Eval runner.
 *
 *   --mode live      call the Claude API (needs credentials); records fixtures
 *                    and writes a measured result to evals/results/<model>/
 *   --mode fixture   replay evals/fixtures/<set>/ (no network, no key)
 *   --mode auto      live if ANTHROPIC_API_KEY is set, else fixture (CI default)
 *
 *   --fixtures <set> fixture set to replay (default: pipeline-check)
 *   --gate           exit 1 if the run is below evals/thresholds.json
 *   --only <id,...>  run a subset of cases
 *
 * Only live runs write to evals/results/<model>/ and history.md: fixture
 * runs check the pipeline and scorer, they are not model measurements.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { Ledger } from "../src/budget.js";
import { loadConfig } from "../src/config.js";
import { AnthropicClient, FixtureClient, RecordingClient, type ModelClient } from "../src/llm.js";
import { reviewDiff } from "../src/review.js";
import { aggregate, gate, percentile, scoreCase, type CaseScore, type Thresholds } from "./score.js";
import type { DatasetCase } from "./build-dataset.js";

const here = dirname(fileURLToPath(import.meta.url));

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "auto" },
    fixtures: { type: "string", default: "pipeline-check" },
    gate: { type: "boolean", default: false },
    only: { type: "string" },
  },
});

const cfg = loadConfig();
let mode = values.mode as "live" | "fixture" | "auto";
if (mode === "auto") mode = process.env.ANTHROPIC_API_KEY ? "live" : "fixture";
if (mode !== "live" && mode !== "fixture") throw new Error(`unknown --mode ${values.mode}`);

// Whole eval run has its own cap; each case still gets the per-run cap.
const evalCapUsd = Number(process.env.GR_EVAL_MAX_USD ?? 3);
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, "-");

let llm: ModelClient;
let fixtureSet = values.fixtures!;
if (mode === "live") {
  fixtureSet = `recorded-${cfg.model}-${stamp}`;
  llm = new RecordingClient(new AnthropicClient(cfg.model, cfg.effort), join(here, "fixtures", fixtureSet));
} else {
  const dir = join(here, "fixtures", fixtureSet);
  if (!existsSync(dir)) throw new Error(`fixture set not found: ${dir}`);
  const meta = JSON.parse(readFileSync(join(dir, "_meta.json"), "utf8")) as { model: string; source: string };
  llm = new FixtureClient(meta.model, dir);
}

const only = values.only?.split(",");
const cases = readdirSync(join(here, "dataset"))
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(here, "dataset", f), "utf8")) as DatasetCase)
  .filter((c) => !only || only.includes(c.id));

const ledger = mode === "live" ? new Ledger(cfg.ledgerPath) : undefined;

interface CaseRow {
  id: string;
  kind: "bug" | "clean";
  score: CaseScore;
  costUsd: number;
  latencyMs: number;
  status: string;
  redacted: number;
  dropped: number;
}
const rows: CaseRow[] = [];
let total = 0;

for (const c of cases) {
  if (total >= evalCapUsd) {
    console.error(`Eval cost cap $${evalCapUsd} reached; stopping before ${c.id}.`);
    break;
  }
  const res = await reviewDiff(
    { diff: c.diff, title: c.title, fixtureKey: c.id },
    llm,
    { ...cfg, maxRunUsd: Math.min(cfg.maxRunUsd, evalCapUsd - total) },
    { ledger },
  );
  total += res.costUsd;
  const score = scoreCase(c.expected, res.postedFindings);
  const status = [...new Set(res.chunks.map((r) => r.status))].join("+") || "no_chunks";
  rows.push({
    id: c.id,
    kind: c.kind,
    score,
    costUsd: res.costUsd,
    latencyMs: res.chunks.reduce((a, r) => a + r.latencyMs, 0),
    status,
    redacted: res.redaction.total,
    dropped: res.dropped.length,
  });
  const mark = score.fn === 0 && score.fp === 0 ? "ok  " : "MISS";
  console.log(
    `${mark} ${c.id.padEnd(28)} tp=${score.tp} fp=${score.fp} fn=${score.fn} ` +
      `$${res.costUsd.toFixed(4)} ${rows.at(-1)!.latencyMs}ms ${status}`,
  );
}

const agg = aggregate(rows);
const latencies = rows.map((r) => r.latencyMs);
const p50 = percentile(latencies, 50);
const p95 = percentile(latencies, 95);
const thresholds = JSON.parse(readFileSync(join(here, "thresholds.json"), "utf8")) as Thresholds;
const incomplete = rows.length < cases.length || rows.some((r) => r.status !== "ok");
const failures = gate(agg, total, p95, thresholds);
if (incomplete) failures.push("run incomplete (budget, deadline, refusal or API errors) — results not comparable");

const result = {
  mode,
  source: mode === "live" ? "measured" : (JSON.parse(readFileSync(join(here, "fixtures", fixtureSet, "_meta.json"), "utf8")) as { source: string }).source,
  model: llm.model,
  effort: cfg.effort,
  minConfidence: cfg.minConfidence,
  startedAt: startedAt.toISOString(),
  fixtureSet,
  cases: rows.length,
  ...agg,
  costUsd: Math.round(total * 1e6) / 1e6,
  latencyP50Ms: p50,
  latencyP95Ms: p95,
  gate: { thresholds, passed: failures.length === 0, failures },
  perCase: rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    tp: r.score.tp,
    fp: r.score.fp,
    fn: r.score.fn,
    costUsd: Math.round(r.costUsd * 1e6) / 1e6,
    latencyMs: r.latencyMs,
    status: r.status,
    redacted: r.redacted,
    missed: r.score.missed.map((m) => `${m.file}:${m.line} ${m.categories.join("|")}`),
    falsePositives: r.score.falsePositives.map((f) => `${f.file}:${f.line} ${f.category} (${f.confidence.toFixed(2)})`),
  })),
};

console.log(
  `\n${mode} · ${llm.model} · precision ${agg.precision.toFixed(3)} · recall ${agg.recall.toFixed(3)} · ` +
    `F1 ${agg.f1.toFixed(3)} · clean false-alarm ${agg.cleanFalseAlarmRate.toFixed(2)} · ` +
    `cost $${total.toFixed(4)} · p50 ${p50}ms · p95 ${p95}ms`,
);

if (mode === "live") {
  const dir = join(here, "results", llm.model);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${stamp}.json`), JSON.stringify(result, null, 2) + "\n");
  const history = join(here, "results", "history.md");
  if (!existsSync(history)) {
    writeFileSync(
      history,
      "# Live eval history\n\nMeasured runs only (`npm run eval:live`). One row per run, appended by `evals/run.ts`.\n\n" +
        "| Date (UTC) | Model | Effort | Cases | Precision | Recall | F1 | Clean false-alarm | Cost (USD) | p50 ms | p95 ms | Gate |\n" +
        "|---|---|---|---|---|---|---|---|---|---|---|---|\n",
    );
  }
  appendFileSync(
    history,
    `| ${result.startedAt.slice(0, 16).replace("T", " ")} | \`${result.model}\` | ${result.effort} | ${result.cases} | ` +
      `${agg.precision.toFixed(3)} | ${agg.recall.toFixed(3)} | ${agg.f1.toFixed(3)} | ${agg.cleanFalseAlarmRate.toFixed(2)} | ` +
      `${total.toFixed(4)} | ${p50} | ${p95} | ${failures.length ? "fail" : "pass"} |\n`,
  );
  console.log(`Wrote evals/results/${llm.model}/${stamp}.json and appended history.md`);
} else {
  // Not a measurement, so it does not go in evals/results/.
  mkdirSync(join(here, "..", ".guarded-reviewer"), { recursive: true });
  writeFileSync(join(here, "..", ".guarded-reviewer", "eval-fixture-latest.json"), JSON.stringify(result, null, 2) + "\n");
}

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Eval (${mode}, ${result.source})\n\n| Precision | Recall | F1 | Clean false-alarm | Cost | p95 |\n|---|---|---|---|---|---|\n` +
      `| ${agg.precision.toFixed(3)} | ${agg.recall.toFixed(3)} | ${agg.f1.toFixed(3)} | ${agg.cleanFalseAlarmRate.toFixed(2)} | $${total.toFixed(4)} | ${p95}ms |\n\n` +
      (failures.length ? `Gate failed: ${failures.join("; ")}\n` : "Gate passed.\n"),
  );
}

if (values.gate && failures.length) {
  console.error(`\nRegression gate FAILED:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
if (values.gate) console.log("Regression gate passed.");
