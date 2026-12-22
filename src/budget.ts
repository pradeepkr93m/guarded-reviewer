/**
 * Cost guardrails: price table, per-run cap, monthly cap, and a pre-flight
 * worst-case check before every model call.
 *
 * The rule is "never start a call you could not afford to finish": before
 * each request we charge the worst case (all input uncached + max_tokens of
 * output) against the remaining budget, then settle with the real usage.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Price {
  /** USD per million tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// First-party Claude API list prices, USD / MTok (checked 2026-12).
// Cache writes are priced at 1.25x input for the default 5-minute TTL.
export const PRICES: Record<string, Price> = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
};

export function priceFor(model: string): Price {
  const p = PRICES[model];
  if (!p) {
    throw new Error(
      `No price configured for model "${model}". Add it to PRICES in src/budget.ts; ` +
        "running without a price would make the cost caps meaningless.",
    );
  }
  return p;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costOf(model: string, u: Usage): number {
  const p = priceFor(model);
  return (
    (u.input_tokens * p.input +
      u.output_tokens * p.output +
      (u.cache_read_input_tokens ?? 0) * p.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * p.cacheWrite) /
    1_000_000
  );
}

/** Worst case for one call: every input token written to cache at the
 * cache-write price (the most expensive input rate), plus full max_tokens. */
export function worstCaseCost(model: string, inputTokens: number, maxOutputTokens: number): number {
  const p = priceFor(model);
  return (inputTokens * Math.max(p.input, p.cacheWrite) + maxOutputTokens * p.output) / 1_000_000;
}

export class BudgetExceededError extends Error {
  constructor(
    message: string,
    readonly scope: "run" | "month",
  ) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

interface LedgerFile {
  months: Record<string, { spentUsd: number; runs: number }>;
}

/** Monthly spend, persisted as JSON. In GitHub Actions the file is carried
 * between runs with actions/cache (see action.yml). */
export class Ledger {
  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  monthKey(): string {
    return this.now().toISOString().slice(0, 7);
  }

  private read(): LedgerFile {
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as LedgerFile;
    } catch {
      return { months: {} };
    }
  }

  spentThisMonth(): number {
    return this.read().months[this.monthKey()]?.spentUsd ?? 0;
  }

  add(usd: number): void {
    const data = this.read();
    const k = this.monthKey();
    const m = data.months[k] ?? { spentUsd: 0, runs: 0 };
    m.spentUsd = Math.round((m.spentUsd + usd) * 1e6) / 1e6;
    data.months[k] = m;
    this.write(data);
  }

  countRun(): void {
    const data = this.read();
    const k = this.monthKey();
    const m = data.months[k] ?? { spentUsd: 0, runs: 0 };
    m.runs++;
    data.months[k] = m;
    this.write(data);
  }

  private write(data: LedgerFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.path);
  }
}

export interface BudgetOptions {
  model: string;
  maxRunUsd: number;
  maxMonthlyUsd: number;
  ledger?: Ledger;
}

export class Budget {
  private spent = 0;
  private reserved = 0;
  readonly calls: { costUsd: number; usage: Usage }[] = [];

  constructor(private readonly opts: BudgetOptions) {}

  get spentUsd(): number {
    return this.spent;
  }

  remainingRun(): number {
    return this.opts.maxRunUsd - this.spent - this.reserved;
  }

  remainingMonth(): number {
    const monthSpent = this.opts.ledger?.spentThisMonth() ?? this.spent;
    // Ledger already includes this run's settled calls.
    return this.opts.maxMonthlyUsd - monthSpent - this.reserved;
  }

  /** Reserve the worst-case cost of a call. Throws if it does not fit. */
  reserve(inputTokens: number, maxOutputTokens: number): number {
    const worst = worstCaseCost(this.opts.model, inputTokens, maxOutputTokens);
    if (worst > this.remainingRun()) {
      throw new BudgetExceededError(
        `Per-run cap: next call could cost up to $${worst.toFixed(4)}, ` +
          `$${Math.max(0, this.remainingRun()).toFixed(4)} left of $${this.opts.maxRunUsd.toFixed(2)}.`,
        "run",
      );
    }
    if (worst > this.remainingMonth()) {
      throw new BudgetExceededError(
        `Monthly cap: next call could cost up to $${worst.toFixed(4)}, ` +
          `$${Math.max(0, this.remainingMonth()).toFixed(4)} left of $${this.opts.maxMonthlyUsd.toFixed(2)} this month.`,
        "month",
      );
    }
    this.reserved += worst;
    return worst;
  }

  /** Release a reservation and record what the call really cost. */
  settle(reservation: number, usage: Usage | undefined): number {
    this.reserved = Math.max(0, this.reserved - reservation);
    if (!usage) return 0;
    const c = costOf(this.opts.model, usage);
    this.spent += c;
    this.calls.push({ costUsd: c, usage });
    this.opts.ledger?.add(c);
    return c;
  }

  totals(): Required<Usage> {
    const t = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    for (const { usage } of this.calls) {
      t.input_tokens += usage.input_tokens;
      t.output_tokens += usage.output_tokens;
      t.cache_read_input_tokens += usage.cache_read_input_tokens ?? 0;
      t.cache_creation_input_tokens += usage.cache_creation_input_tokens ?? 0;
    }
    return t;
  }
}

/** Wall-clock latency budget shared by every call in a run. */
export class Deadline {
  private readonly end: number;
  constructor(
    budgetMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.end = now() + budgetMs;
  }
  remainingMs(): number {
    return Math.max(0, this.end - this.now());
  }
  expired(): boolean {
    return this.remainingMs() <= 0;
  }
  /** Timeout for the next request: never past the run deadline. */
  timeoutFor(perRequestMs: number): number {
    return Math.min(perRequestMs, this.remainingMs());
  }
}
