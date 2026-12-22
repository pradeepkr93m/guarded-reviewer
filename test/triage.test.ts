import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/diff.js";
import { Redactor } from "../src/redact.js";
import { packLogs } from "../src/triage.js";

describe("packLogs", () => {
  it("keeps small bundles whole and redacts them", () => {
    const r = new Redactor();
    const p = packLogs([{ name: "api.log", content: "10:00 charge pan=4111111111111111 user=jane@acme.io" }], 10_000, r);
    expect(p.omittedLines).toBe(0);
    expect(p.text).toContain("[REDACTED_PAN_1]");
    expect(p.text).not.toContain("4111111111111111");
  });

  it("keeps head and tail of an oversized file and says how much was omitted", () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `2026-12-01T10:${String(i % 60).padStart(2, "0")}:00Z line ${i} payment_intent processed`);
    const p = packLogs([{ name: "big.log", content: lines.join("\n") }], 2_000, new Redactor());
    expect(p.text).toContain("line 0 ");
    expect(p.text).toContain("line 4999 ");
    expect(p.text).toMatch(/### TRUNCATED: \d+ line\(s\) omitted/);
    expect(p.omittedLines).toBeGreaterThan(4_000);
    expect(estimateTokens(p.text)).toBeLessThanOrEqual(2_100);
  });
});
