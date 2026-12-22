/**
 * Scoring for one eval run. A posted finding is a true positive when it is
 * in the expected file, within LINE_TOLERANCE lines of the seeded bug, and in
 * one of the accepted categories. Each expected bug can be matched once;
 * extra findings on the same bug count as false positives (they are noise
 * a developer has to read).
 */
import type { Finding } from "../src/schema.js";

export const LINE_TOLERANCE = 3;

export interface Expected {
  file: string;
  line: number;
  categories: string[];
  note: string;
}

export interface CaseScore {
  tp: number;
  fp: number;
  fn: number;
  matched: { expected: Expected; finding: Finding }[];
  missed: Expected[];
  falsePositives: Finding[];
}

export function scoreCase(expected: Expected[], posted: Finding[]): CaseScore {
  const remaining = [...expected];
  const matched: CaseScore["matched"] = [];
  const falsePositives: Finding[] = [];
  // Most confident findings claim matches first.
  for (const f of [...posted].sort((a, b) => b.confidence - a.confidence)) {
    const i = remaining.findIndex(
      (e) => e.file === f.file && Math.abs(e.line - f.line) <= LINE_TOLERANCE && e.categories.includes(f.category),
    );
    if (i >= 0) {
      matched.push({ expected: remaining[i]!, finding: f });
      remaining.splice(i, 1);
    } else falsePositives.push(f);
  }
  return { tp: matched.length, fp: falsePositives.length, fn: remaining.length, matched, missed: remaining, falsePositives };
}

export interface Aggregate {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  /** Share of clean cases with at least one posted finding. */
  cleanFalseAlarmRate: number;
}

export function aggregate(cases: { kind: "bug" | "clean"; score: CaseScore }[]): Aggregate {
  const tp = cases.reduce((a, c) => a + c.score.tp, 0);
  const fp = cases.reduce((a, c) => a + c.score.fp, 0);
  const fn = cases.reduce((a, c) => a + c.score.fn, 0);
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const clean = cases.filter((c) => c.kind === "clean");
  const cleanFalseAlarmRate = clean.length ? clean.filter((c) => c.score.fp > 0).length / clean.length : 0;
  return { tp, fp, fn, precision, recall, f1, cleanFalseAlarmRate };
}

export interface Thresholds {
  minPrecision: number;
  minRecall: number;
  maxCleanFalseAlarmRate: number;
  maxCostUsd: number;
  maxP95LatencyMs: number;
}

export function gate(agg: Aggregate, costUsd: number, p95LatencyMs: number, t: Thresholds): string[] {
  const failures: string[] = [];
  if (agg.precision < t.minPrecision) failures.push(`precision ${agg.precision.toFixed(3)} < ${t.minPrecision}`);
  if (agg.recall < t.minRecall) failures.push(`recall ${agg.recall.toFixed(3)} < ${t.minRecall}`);
  if (agg.cleanFalseAlarmRate > t.maxCleanFalseAlarmRate)
    failures.push(`clean-diff false-alarm rate ${agg.cleanFalseAlarmRate.toFixed(3)} > ${t.maxCleanFalseAlarmRate}`);
  if (costUsd > t.maxCostUsd) failures.push(`cost $${costUsd.toFixed(4)} > $${t.maxCostUsd}`);
  if (p95LatencyMs > t.maxP95LatencyMs) failures.push(`p95 latency ${Math.round(p95LatencyMs)}ms > ${t.maxP95LatencyMs}ms`);
  return failures;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1);
  return s[Math.max(0, idx)]!;
}
