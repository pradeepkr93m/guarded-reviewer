#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Ledger } from "./budget.js";
import { loadConfig } from "./config.js";
import { GitHub, parsePullRef } from "./github.js";
import { AnthropicClient, FixtureClient, type ModelClient } from "./llm.js";
import { reviewDiff } from "./review.js";
import { readBundle, triage } from "./triage.js";

const USAGE = `guarded-reviewer <command>

  review --pr <n> [--repo owner/name] [--dry-run]   review a GitHub pull request
  review --diff-file <path>                         review a local diff (prints, never posts)
  triage <log file or dir> [--out report.md]        summarise a log bundle

  --fixtures <dir>   replay recorded model responses instead of calling the API

Configuration comes from environment variables; see .env.example.`;

function client(fixtures: string | undefined, model: string, effort: ReturnType<typeof loadConfig>["effort"]): ModelClient {
  return fixtures ? new FixtureClient(model, fixtures) : new AnthropicClient(model, effort);
}

function prFromEvent(): number | undefined {
  const p = process.env.GITHUB_EVENT_PATH;
  if (!p) return undefined;
  try {
    const ev = JSON.parse(readFileSync(p, "utf8")) as { pull_request?: { number: number } };
    return ev.pull_request?.number;
  } catch {
    return undefined;
  }
}

function summary(md: string) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      pr: { type: "string" },
      repo: { type: "string" },
      "diff-file": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      fixtures: { type: "string" },
      out: { type: "string" },
      context: { type: "string" },
    },
  });
  const cfg = loadConfig();
  const ledger = new Ledger(cfg.ledgerPath);
  const llm = client(values.fixtures, cfg.model, cfg.effort);

  if (cmd === "review") {
    if (values["diff-file"]) {
      const diff = readFileSync(values["diff-file"], "utf8");
      const res = await reviewDiff({ diff }, llm, cfg, { ledger });
      console.log(res.body + "\n");
      for (const c of res.comments) console.log(`--- ${c.path}:${c.line}\n${c.body}\n`);
      return;
    }
    const number = values.pr ?? prFromEvent();
    const repository = values.repo ?? process.env.GITHUB_REPOSITORY;
    if (!number || !repository) throw new Error("review needs --pr and --repo (or run inside a pull_request workflow)");
    const ref = parsePullRef(repository, number);
    const gh = new GitHub(process.env.GITHUB_TOKEN ?? "");
    const pr = await gh.pull(ref);
    if (pr.draft) {
      console.log("Draft pull request: skipping review.");
      return;
    }
    const diff = await gh.diff(ref);
    const res = await reviewDiff({ diff, title: pr.title, description: pr.body }, llm, cfg, { ledger });
    summary(res.body);
    console.log(res.body);
    console.log(
      JSON.stringify({ posted: res.comments.length, dropped: res.dropped.length, costUsd: res.costUsd, latencyMs: res.latencyMs, complete: res.complete }),
    );
    if (values["dry-run"]) {
      for (const c of res.comments) console.log(`--- ${c.path}:${c.line}\n${c.body}\n`);
      return;
    }
    await gh.postReview(ref, { event: "COMMENT", body: res.body, comments: res.comments, commitId: pr.headSha });
    return;
  }

  if (cmd === "triage") {
    const path = positionals[0];
    if (!path) throw new Error("triage needs a log file or directory");
    const res = await triage(readBundle(path), llm, cfg, { ledger, context: values.context, fixtureKey: values.fixtures ? "triage-example" : undefined });
    if (values.out) writeFileSync(values.out, res.markdown + "\n");
    else console.log(res.markdown);
    summary(res.markdown);
    if (res.status !== "ok") process.exitCode = 1;
    return;
  }

  console.log(USAGE);
  process.exitCode = cmd ? 2 : 0;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
