/**
 * Model access behind one small interface, so the reviewer, triage and the
 * eval runner work the same against the live API or recorded fixtures.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import type { Usage } from "./budget.js";

export interface CallRequest<S extends z.ZodType> {
  kind: "review" | "triage";
  system: string;
  user: string;
  schema: S;
  maxTokens: number;
  timeoutMs: number;
  /** Stable key for fixture lookup (eval case id); defaults to a content hash. */
  fixtureKey?: string;
}

export type CallStatus = "ok" | "refusal" | "schema_failed" | "truncated" | "error";

export interface CallResult<T> {
  status: CallStatus;
  output: T | null;
  usage?: Usage;
  /** Model that actually served the call (may differ if a fallback ran). */
  servedBy: string;
  latencyMs: number;
  detail?: string;
}

export interface ModelClient {
  readonly model: string;
  readonly mode: "live" | "fixture" | "record";
  call<S extends z.ZodType>(req: CallRequest<S>): Promise<CallResult<z.infer<S>>>;
}

export function contentKey(req: { kind: string; system: string; user: string }): string {
  return createHash("sha256").update(`${req.kind}\n${req.system}\n${req.user}`).digest("hex").slice(0, 16);
}

export class AnthropicClient implements ModelClient {
  readonly mode = "live" as const;
  private readonly client: Anthropic;

  constructor(
    readonly model: string,
    private readonly effort: "low" | "medium" | "high" | "xhigh" | "max",
    client?: Anthropic,
  ) {
    // Credentials come from the environment only (ANTHROPIC_API_KEY, or an
    // `ant auth login` profile locally). One SDK retry: the run-level latency
    // budget, not the SDK, decides how long we keep trying.
    this.client = client ?? new Anthropic({ maxRetries: 1 });
  }

  async call<S extends z.ZodType>(req: CallRequest<S>): Promise<CallResult<z.infer<S>>> {
    const started = performance.now();
    const base = { servedBy: this.model };
    try {
      // create(), not parse(): parse() throws on the empty body of a refusal
      // or schema failure, which would lose the usage (and the cost) of a
      // billed call. We check stop_reason first and validate with Zod after.
      const response = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: req.maxTokens,
          // Server-side refusal fallback: if a safety classifier declines
          // (security-flavoured diffs can trip it), the API re-runs on a
          // fallback model inside the same call instead of returning nothing.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          // Stable system prompt first, cached; volatile diff in the user turn.
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: req.user }],
          output_config: { effort: this.effort, format: betaZodOutputFormat(req.schema) },
        },
        { timeout: Math.max(1, req.timeoutMs) },
      );
      const latencyMs = performance.now() - started;
      const usage: Usage = {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens,
        cache_creation_input_tokens: response.usage.cache_creation_input_tokens,
      };
      const servedBy = response.model ?? this.model;
      switch (response.stop_reason) {
        case "end_turn": {
          const texts = response.content.filter((b) => b.type === "text");
          const last = texts.at(-1);
          let json: unknown;
          try {
            json = last ? JSON.parse(last.text) : undefined;
          } catch {
            json = undefined;
          }
          const parsed = req.schema.safeParse(json);
          if (!parsed.success) {
            return { status: "schema_failed", output: null, usage, servedBy, latencyMs, detail: "output failed validation" };
          }
          return { status: "ok", output: parsed.data as z.infer<S>, usage, servedBy, latencyMs };
        }
        case "refusal":
          return {
            status: "refusal",
            output: null,
            usage,
            servedBy,
            latencyMs,
            detail: response.stop_details?.category ?? undefined,
          };
        case "max_tokens":
          return { status: "truncated", output: null, usage, servedBy, latencyMs };
        default:
          // includes "schema_enforcement_failed": discard the output entirely.
          return { status: "schema_failed", output: null, usage, servedBy, latencyMs, detail: String(response.stop_reason) };
      }
    } catch (err) {
      const latencyMs = performance.now() - started;
      if (err instanceof Anthropic.AuthenticationError) throw err; // misconfiguration: fail loudly
      if (err instanceof Anthropic.APIError) {
        return { status: "error", output: null, ...base, latencyMs, detail: `${err.status ?? "?"} ${err.name}` };
      }
      // parse() throws a plain Error on cut-off JSON; timeouts surface here too.
      return { status: "error", output: null, ...base, latencyMs, detail: (err as Error).message };
    }
  }
}

export interface Fixture {
  key: string;
  model: string;
  /** "recorded" = captured from the live API; "hand-authored" = written by a person to exercise the pipeline. */
  source: "recorded" | "hand-authored";
  recordedAt?: string;
  status: CallStatus;
  output: unknown;
  usage?: Usage;
  latencyMs?: number;
}

/** Replays fixtures from disk. Never touches the network. */
export class FixtureClient implements ModelClient {
  readonly mode = "fixture" as const;
  constructor(
    readonly model: string,
    private readonly dir: string,
  ) {}

  async call<S extends z.ZodType>(req: CallRequest<S>): Promise<CallResult<z.infer<S>>> {
    const key = req.fixtureKey ?? contentKey(req);
    const path = join(this.dir, `${key}.json`);
    if (!existsSync(path)) {
      return { status: "error", output: null, servedBy: this.model, latencyMs: 0, detail: `no fixture ${path}` };
    }
    const fx = JSON.parse(readFileSync(path, "utf8")) as Fixture;
    const parsed = fx.output == null ? null : req.schema.safeParse(fx.output);
    if (parsed && !parsed.success) {
      return { status: "schema_failed", output: null, servedBy: fx.model, latencyMs: 0, detail: "fixture fails schema" };
    }
    return {
      status: fx.status,
      output: parsed ? (parsed.data as z.infer<S>) : null,
      usage: fx.usage,
      servedBy: fx.model,
      latencyMs: fx.latencyMs ?? 0,
    };
  }
}

/** Calls the live API and writes each result as a fixture. */
export class RecordingClient implements ModelClient {
  readonly mode = "record" as const;
  constructor(
    private readonly inner: ModelClient,
    private readonly dir: string,
  ) {}
  get model(): string {
    return this.inner.model;
  }
  async call<S extends z.ZodType>(req: CallRequest<S>): Promise<CallResult<z.infer<S>>> {
    const res = await this.inner.call(req);
    const key = req.fixtureKey ?? contentKey(req);
    const fx: Fixture = {
      key,
      model: res.servedBy,
      source: "recorded",
      recordedAt: new Date().toISOString(),
      status: res.status,
      output: res.output,
      usage: res.usage,
      latencyMs: Math.round(res.latencyMs),
    };
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, `${key}.json`), JSON.stringify(fx, null, 2) + "\n");
    return res;
  }
}
