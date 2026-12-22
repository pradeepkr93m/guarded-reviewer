import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Budget, BudgetExceededError, costOf, Deadline, Ledger, priceFor, worstCaseCost } from "../src/budget.js";

const M = "claude-opus-5-6";

describe("pricing", () => {
  it("prices input, output and cache tokens separately", () => {
    // 1M of each at $4 / $20 / $0.20 / $5
    expect(
      costOf(M, { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 }),
    ).toBeCloseTo(29.2, 6);
  });

  it("refuses to run a model with no price", () => {
    expect(() => priceFor("claude-unknown")).toThrow(/No price configured/);
  });

  it("worst case assumes every input token is a cache write and full max_tokens", () => {
    expect(worstCaseCost(M, 10_000, 8_000)).toBeCloseTo((10_000 * 5 + 8_000 * 20) / 1e6, 9);
  });
});

describe("per-run cap", () => {
  it("rejects a call whose worst case does not fit", () => {
    const b = new Budget({ model: M, maxRunUsd: 0.1, maxMonthlyUsd: 100 });
    expect(() => b.reserve(10_000, 8_000)).toThrow(BudgetExceededError); // worst case $0.21
  });

  it("reservations count against the cap until settled", () => {
    const b = new Budget({ model: M, maxRunUsd: 0.5, maxMonthlyUsd: 100 });
    const r1 = b.reserve(10_000, 8_000); // $0.21
    b.reserve(10_000, 8_000); // $0.42 reserved
    expect(() => b.reserve(10_000, 8_000)).toThrow(/Per-run cap/);
    b.settle(r1, { input_tokens: 10_000, output_tokens: 500 }); // real cost $0.05
    expect(b.spentUsd).toBeCloseTo(0.05, 6);
    expect(() => b.reserve(10_000, 8_000)).not.toThrow();
  });

  it("settling a failed call with no usage releases the reservation and costs nothing", () => {
    const b = new Budget({ model: M, maxRunUsd: 0.25, maxMonthlyUsd: 100 });
    const r = b.reserve(10_000, 8_000);
    expect(b.settle(r, undefined)).toBe(0);
    expect(b.remainingRun()).toBeCloseTo(0.25, 9);
  });
});

describe("monthly cap", () => {
  it("persists spend across runs and blocks once the month is used up", () => {
    const path = join(mkdtempSync(join(tmpdir(), "gr-")), "ledger.json");
    const now = () => new Date("2026-12-22T10:00:00Z");
    const run1 = new Budget({ model: M, maxRunUsd: 10, maxMonthlyUsd: 0.3, ledger: new Ledger(path, now) });
    const r = run1.reserve(1_000, 1_000);
    run1.settle(r, { input_tokens: 50_000, output_tokens: 2_500 }); // $0.25
    expect(JSON.parse(readFileSync(path, "utf8")).months["2026-12"].spentUsd).toBeCloseTo(0.25, 6);

    const run2 = new Budget({ model: M, maxRunUsd: 10, maxMonthlyUsd: 0.3, ledger: new Ledger(path, now) });
    expect(() => run2.reserve(10_000, 8_000)).toThrow(/Monthly cap/);
  });

  it("starts fresh in a new month", () => {
    const path = join(mkdtempSync(join(tmpdir(), "gr-")), "ledger.json");
    new Ledger(path, () => new Date("2026-11-30T23:00:00Z")).add(100);
    const jan = new Budget({ model: M, maxRunUsd: 10, maxMonthlyUsd: 1, ledger: new Ledger(path, () => new Date("2026-12-01T00:00:00Z")) });
    expect(() => jan.reserve(10_000, 8_000)).not.toThrow();
  });
});

describe("Deadline", () => {
  it("never hands out a timeout past the run deadline", () => {
    let t = 0;
    const d = new Deadline(10_000, () => t);
    expect(d.timeoutFor(90_000)).toBe(10_000);
    t = 7_000;
    expect(d.timeoutFor(90_000)).toBe(3_000);
    t = 12_000;
    expect(d.expired()).toBe(true);
    expect(d.timeoutFor(90_000)).toBe(0);
  });
});
