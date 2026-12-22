import { describe, expect, it } from "vitest";
import { aggregate, gate, percentile, scoreCase } from "../evals/score.js";
import type { Finding } from "../src/schema.js";

const exp = (line: number, categories: string[] = ["money_float"]) => ({ file: "a.ts", line, categories, note: "" });
const fnd = (line: number, category: Finding["category"] = "money_float", confidence = 0.9): Finding => ({
  file: "a.ts", line, category, severity: "high", title: "", explanation: "", suggestion: "", confidence,
});

describe("scoreCase", () => {
  it("matches within the line tolerance and accepted categories", () => {
    const s = scoreCase([exp(10)], [fnd(12)]);
    expect([s.tp, s.fp, s.fn]).toEqual([1, 0, 0]);
  });

  it("a right line with the wrong category is a miss plus a false positive", () => {
    const s = scoreCase([exp(10)], [fnd(10, "general_bug")]);
    expect([s.tp, s.fp, s.fn]).toEqual([0, 1, 1]);
  });

  it("counts a second finding on the same bug as a false positive", () => {
    const s = scoreCase([exp(10)], [fnd(10), fnd(11)]);
    expect([s.tp, s.fp, s.fn]).toEqual([1, 1, 0]);
  });

  it("too far away is not a match", () => {
    expect(scoreCase([exp(10)], [fnd(14)]).tp).toBe(0);
  });
});

describe("aggregate and gate", () => {
  it("computes precision, recall and clean false-alarm rate", () => {
    const a = aggregate([
      { kind: "bug", score: scoreCase([exp(1), exp(20)], [fnd(1)]) },
      { kind: "clean", score: scoreCase([], [fnd(5)]) },
      { kind: "clean", score: scoreCase([], []) },
    ]);
    expect(a.precision).toBeCloseTo(0.5);
    expect(a.recall).toBeCloseTo(0.5);
    expect(a.cleanFalseAlarmRate).toBeCloseTo(0.5);
    const failures = gate(a, 0.1, 1000, { minPrecision: 0.75, minRecall: 0.7, maxCleanFalseAlarmRate: 0.2, maxCostUsd: 3, maxP95LatencyMs: 60000 });
    expect(failures).toHaveLength(3);
  });

  it("percentile", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
  });
});
