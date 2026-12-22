export interface Config {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  maxRunUsd: number;
  maxMonthlyUsd: number;
  ledgerPath: string;
  maxChunkTokens: number;
  maxOutputTokens: number;
  latencyBudgetMs: number;
  requestTimeoutMs: number;
  minConfidence: number;
  maxComments: number;
  triageMaxInputTokens: number;
}

function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw.split("#")[0]!.trim());
  if (!Number.isFinite(v) || v < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
  return v;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const effort = (env.GR_EFFORT?.trim() || "medium") as Config["effort"];
  if (!EFFORTS.includes(effort)) throw new Error(`GR_EFFORT must be one of ${EFFORTS.join(", ")}`);
  const minConfidence = num(env, "GR_MIN_CONFIDENCE", 0.7);
  if (minConfidence > 1) throw new Error("GR_MIN_CONFIDENCE must be between 0 and 1");
  return {
    model: env.GR_MODEL?.trim() || "claude-opus-5-6",
    effort,
    maxRunUsd: num(env, "GR_MAX_RUN_USD", 1),
    maxMonthlyUsd: num(env, "GR_MAX_MONTHLY_USD", 25),
    ledgerPath: env.GR_LEDGER_PATH?.trim() || ".guarded-reviewer/ledger.json",
    maxChunkTokens: num(env, "GR_MAX_CHUNK_TOKENS", 12_000),
    maxOutputTokens: num(env, "GR_MAX_OUTPUT_TOKENS", 8_000),
    latencyBudgetMs: num(env, "GR_LATENCY_BUDGET_MS", 180_000),
    requestTimeoutMs: num(env, "GR_REQUEST_TIMEOUT_MS", 90_000),
    minConfidence,
    maxComments: num(env, "GR_MAX_COMMENTS", 15),
    triageMaxInputTokens: num(env, "GR_TRIAGE_MAX_INPUT_TOKENS", 60_000),
  };
}
