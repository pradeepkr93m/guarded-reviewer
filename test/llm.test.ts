import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AnthropicClient } from "../src/llm.js";
import { REVIEW_SYSTEM } from "../src/prompts.js";
import { ReviewOutputSchema } from "../src/schema.js";

/** Captures what the SDK would send, and answers like the API would. */
function fakeApi(reply: { stop_reason: string; text: string }) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return new Response(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content: [{ type: "text", text: reply.text }],
        stop_reason: reply.stop_reason,
        stop_sequence: null,
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 2100, cache_creation_input_tokens: 0 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const sdk = new Anthropic({ apiKey: "test-key", fetch: fetchImpl, maxRetries: 0 });
  return { sdk, requests };
}

const req = {
  kind: "review" as const,
  system: REVIEW_SYSTEM,
  user: "<diff>\n...\n</diff>",
  schema: ReviewOutputSchema,
  maxTokens: 8000,
  timeoutMs: 30_000,
};

describe("AnthropicClient request shape", () => {
  it("caches the stable system prompt, sets effort, structured output and refusal fallbacks", async () => {
    const { sdk, requests } = fakeApi({ stop_reason: "end_turn", text: JSON.stringify({ summary: "ok", findings: [] }) });
    const res = await new AnthropicClient("claude-opus-5-6", "medium", sdk).call(req);
    expect(res.status).toBe("ok");
    expect(res.usage?.cache_read_input_tokens).toBe(2100);

    const body = requests[0]!.body as any;
    expect(requests[0]!.url).toContain("/v1/messages");
    expect(body.model).toBe("claude-opus-5-6");
    expect(body.max_tokens).toBe(8000);
    expect(body.system).toEqual([{ type: "text", text: REVIEW_SYSTEM, cache_control: { type: "ephemeral" } }]);
    expect(body.output_config.effort).toBe("medium");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.fallbacks).toBe("default");
    expect(body.thinking).toBeUndefined(); // Opus 5.6: thinking is always on; effort controls depth
    expect(requests[0]!.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    // Nothing volatile in the cached prefix.
    expect(JSON.stringify(body.system)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("discards output on schema_enforcement_failed", async () => {
    const { sdk } = fakeApi({ stop_reason: "schema_enforcement_failed", text: "" });
    const res = await new AnthropicClient("claude-opus-5-6", "medium", sdk).call(req);
    expect(res.status).toBe("schema_failed");
    expect(res.output).toBeNull();
    expect(res.usage?.output_tokens).toBe(300); // still billed, still counted
  });

  it("reports refusals without findings", async () => {
    const { sdk } = fakeApi({ stop_reason: "refusal", text: "" });
    const res = await new AnthropicClient("claude-opus-5-6", "medium", sdk).call(req);
    expect(res.status).toBe("refusal");
    expect(res.output).toBeNull();
  });
});
