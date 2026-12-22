import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { assertNonBlocking, GitHub } from "../src/github.js";
import type { CallRequest, CallResult, ModelClient } from "../src/llm.js";
import { neutralizeMentions, reviewDiff } from "../src/review.js";
import type { Finding, ReviewOutput } from "../src/schema.js";
import type { z } from "zod";

const DIFF = `diff --git a/src/charge.ts b/src/charge.ts
--- a/src/charge.ts
+++ b/src/charge.ts
@@ -1,2 +1,4 @@
 export async function charge(req) {
+  log.info("charging", { pan: "4242424242424242", email: "jane@acme.io" });
+  const amount = parseFloat(req.body.amount);
   return psp.charge(amount);
`;

class FakeClient implements ModelClient {
  readonly mode = "fixture" as const;
  readonly model = "claude-opus-5-6";
  readonly seen: string[] = [];
  constructor(private readonly reply: (user: string) => ReviewOutput, private readonly latencyMs = 100) {}
  async call<S extends z.ZodType>(req: CallRequest<S>): Promise<CallResult<z.infer<S>>> {
    this.seen.push(req.user);
    return {
      status: "ok",
      output: this.reply(req.user) as z.infer<S>,
      usage: { input_tokens: 3_000, output_tokens: 400, cache_read_input_tokens: 2_000 },
      servedBy: this.model,
      latencyMs: this.latencyMs,
    };
  }
}

const f = (over: Partial<Finding>): Finding => ({
  file: "src/charge.ts",
  line: 2,
  category: "sensitive_logging",
  severity: "critical",
  title: "PAN logged",
  explanation: "Card number reaches logs.",
  suggestion: "Log last4 only.",
  confidence: 0.95,
  ...over,
});

const cfg = loadConfig({});

describe("reviewDiff", () => {
  it("never sends raw PAN or email to the model", async () => {
    const c = new FakeClient(() => ({ summary: "s", findings: [] }));
    const res = await reviewDiff({ diff: DIFF, title: "Contact jane@acme.io" }, c, cfg);
    expect(c.seen.join("\n")).not.toMatch(/4242424242424242|jane@acme\.io/);
    expect(res.redaction.counts.PAN).toBe(1);
    expect(res.redaction.counts.EMAIL).toBe(2);
  });

  it("posts only confident findings on lines that exist in the diff", async () => {
    const c = new FakeClient(() => ({
      summary: "risky",
      findings: [
        f({}),
        f({ line: 3, category: "money_float", title: "float money", confidence: 0.9, severity: "high" }),
        f({ line: 3, category: "general_bug", title: "maybe", confidence: 0.4, severity: "low" }),
        f({ line: 99, category: "general_bug", title: "ghost line", confidence: 0.99 }),
        f({ title: "duplicate" }),
      ],
    }));
    const res = await reviewDiff({ diff: DIFF }, c, cfg);
    expect(res.event).toBe("COMMENT");
    expect(res.comments.map((x) => `${x.line}:${x.body.split("\n")[0]}`)).toEqual([
      "2:**CRITICAL · sensitive logging** — PAN logged",
      "3:**HIGH · money float** — float money",
    ]);
    expect(res.dropped.map((d) => d.reason).sort()).toEqual(["duplicate", "low_confidence", "not_in_diff"]);
  });

  it("respects the comment cap, keeping the most severe", async () => {
    const c = new FakeClient(() => ({
      summary: "",
      findings: [f({ line: 3, severity: "low", category: "general_bug" }), f({ severity: "critical" })],
    }));
    const res = await reviewDiff({ diff: DIFF }, c, { ...cfg, maxComments: 1 });
    expect(res.postedFindings.map((x) => x.severity)).toEqual(["critical"]);
    expect(res.dropped[0]!.reason).toBe("over_limit");
  });

  it("stops calling the model when the per-run cap is reached and says the review is partial", async () => {
    const files = Array.from({ length: 4 }, (_, i) => `diff --git a/f${i}.ts b/f${i}.ts
--- a/f${i}.ts
+++ b/f${i}.ts
@@ -1,1 +1,1 @@
-a
+${"x".repeat(3000)}
`).join("");
    const c = new FakeClient(() => ({ summary: "", findings: [] }));
    // ~1k-token chunks, one file each; cap fits one worst-case call.
    const res = await reviewDiff({ diff: files }, c, { ...cfg, maxChunkTokens: 1_200, maxRunUsd: 0.2 });
    expect(c.seen.length).toBeLessThan(4);
    expect(res.chunks.some((r) => r.status === "skipped_budget")).toBe(true);
    expect(res.complete).toBe(false);
    expect(res.body).toContain("Partial review");
    expect(res.costUsd).toBeLessThanOrEqual(0.2);
  });

  it("stops when the latency budget is spent", async () => {
    let t = 0;
    const c = new FakeClient(() => {
      t += 60_000;
      return { summary: "", findings: [] };
    });
    const files = Array.from({ length: 3 }, (_, i) => `diff --git a/f${i}.ts b/f${i}.ts
--- a/f${i}.ts
+++ b/f${i}.ts
@@ -1,1 +1,1 @@
-a
+${"y".repeat(3000)}
`).join("");
    const res = await reviewDiff({ diff: files }, c, { ...cfg, maxChunkTokens: 1_200, latencyBudgetMs: 100_000 }, { now: () => t });
    expect(c.seen).toHaveLength(2);
    expect(res.chunks[2]!.status).toBe("skipped_deadline");
  });
});

describe("never approves or merges", () => {
  it("rejects any review event other than COMMENT at runtime", () => {
    expect(() => assertNonBlocking("APPROVE")).toThrow(/only posts COMMENT/);
    expect(() => assertNonBlocking("REQUEST_CHANGES")).toThrow();
    expect(() => assertNonBlocking("COMMENT")).not.toThrow();
  });

  it("GitHub client posts event COMMENT and nothing else", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const gh = new GitHub("t", fakeFetch);
    await gh.postReview({ owner: "o", repo: "r", number: 1 }, { event: "COMMENT", body: "b", comments: [], commitId: "abc" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/\/pulls\/1\/reviews$/);
    expect(JSON.parse(String(calls[0]!.init.body)).event).toBe("COMMENT");
    // The class has no approve/merge surface at all.
    const methods = Object.getOwnPropertyNames(GitHub.prototype);
    expect(methods.filter((m) => /approve|merge/i.test(m))).toEqual([]);
  });
});

describe("neutralizeMentions", () => {
  it("stops model text from pinging users or teams", () => {
    expect(neutralizeMentions("cc @octocat and @org/team, mail a@b.co")).toBe("cc @\u200boctocat and @\u200borg/team, mail a@b.co");
  });
});
