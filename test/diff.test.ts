import { describe, expect, it } from "vitest";
import { chunkDiff, commentableLines, estimateTokens, parseUnifiedDiff, shouldSkip } from "../src/diff.js";
import { Redactor } from "../src/redact.js";

const SAMPLE = `diff --git a/src/pay.ts b/src/pay.ts
index 111..222 100644
--- a/src/pay.ts
+++ b/src/pay.ts
@@ -10,4 +10,5 @@ export async function charge(req) {
   const id = req.id;
-  const amount = req.amount;
+  const amount = parseFloat(req.body.amount);
+  log.info("card", req.body.pan);

   return psp.charge(amount);
@@ -40,2 +41,2 @@ function x() {
-  a();
+  b();
   c();
diff --git a/package-lock.json b/package-lock.json
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,1 +1,1 @@
-{"a":1}
+{"a":2}
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1,1 +1,1 @@
-export const v = 1;
+export const v = 2;
`;

describe("parseUnifiedDiff", () => {
  const files = parseUnifiedDiff(SAMPLE);

  it("finds every file with its status", () => {
    expect(files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["src/pay.ts", "modified", false],
      ["package-lock.json", "modified", false],
      ["logo.png", "modified", true],
      ["new.ts", "renamed", false],
    ]);
  });

  it("tracks right-side line numbers through adds, deletes and blank context", () => {
    const h = files[0]!.hunks[0]!;
    expect(h.lines.map((l) => [l.kind, l.newLine])).toEqual([
      ["ctx", 10],
      ["del", undefined],
      ["add", 11],
      ["add", 12],
      ["ctx", 13], // blank context line with stripped leading space
      ["ctx", 14],
    ]);
    const h2 = files[0]!.hunks[1]!;
    expect(h2.lines.filter((l) => l.kind !== "del").map((l) => l.newLine)).toEqual([41, 42]);
  });

  it("does not invent lines after a hunk ends", () => {
    const lines = commentableLines(files).get("src/pay.ts")!;
    expect([...lines].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14, 41, 42]);
  });
});

describe("shouldSkip", () => {
  it("skips lockfiles, minified and generated output", () => {
    expect(shouldSkip("package-lock.json")).toBe(true);
    expect(shouldSkip("web/app.min.js")).toBe(true);
    expect(shouldSkip("dist/index.js")).toBe(true);
    expect(shouldSkip("src/payments/refund.ts")).toBe(false);
  });
});

describe("chunkDiff", () => {
  it("annotates lines with R numbers and skips lockfiles and binaries", () => {
    const { chunks, skipped } = chunkDiff(parseUnifiedDiff(SAMPLE), 10_000);
    expect(skipped).toEqual(["package-lock.json", "logo.png"]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain("R   11 +   const amount = parseFloat(req.body.amount);");
    expect(chunks[0]!.text).toContain("### FILE: new.ts [renamed] (renamed from old.ts)");
  });

  it("redacts while rendering, without shifting line numbers", () => {
    const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,1 +1,2 @@
 const x = 1;
+const pan = "4242424242424242";
`;
    const r = new Redactor();
    const { chunks } = chunkDiff(parseUnifiedDiff(diff), 10_000, r);
    expect(chunks[0]!.text).toContain('R    2 + const pan = "[REDACTED_PAN_1]";');
    expect(chunks[0]!.text).not.toContain("4242424242424242");
    expect(r.report().counts.PAN).toBe(1);
  });

  it("splits a large diff so no chunk exceeds the budget, and every piece names its file", () => {
    const body = Array.from({ length: 600 }, (_, i) => `+const value${i} = computeSomething(${i}, "padding-text-here");`).join("\n");
    const diff = `diff --git a/big.ts b/big.ts
--- a/big.ts
+++ b/big.ts
@@ -0,0 +1,600 @@
${body}
diff --git a/small.ts b/small.ts
--- a/small.ts
+++ b/small.ts
@@ -1,1 +1,1 @@
-a
+b
`;
    const max = 2_000;
    const { chunks } = chunkDiff(parseUnifiedDiff(diff), max);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.estTokens).toBeLessThanOrEqual(max);
      expect(c.text.startsWith("### FILE: ")).toBe(true);
    }
    // Every added line appears exactly once across chunks.
    const all = chunks.map((c) => c.text).join("\n");
    for (const i of [0, 299, 599]) expect(all.split(`const value${i} =`).length - 1).toBe(1);
    expect(all).toContain("### FILE: small.ts");
  });

  it("packs several small files into one chunk", () => {
    const one = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts
--- a/f${n}.ts
+++ b/f${n}.ts
@@ -1,1 +1,1 @@
-a
+b
`;
    const { chunks } = chunkDiff(parseUnifiedDiff([1, 2, 3].map(one).join("")), 10_000);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.files).toEqual(["f1.ts", "f2.ts", "f3.ts"]);
  });

  it("estimates tokens conservatively", () => {
    expect(estimateTokens("x".repeat(320))).toBe(100);
  });
});
