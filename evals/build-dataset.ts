/**
 * Builds evals/dataset/*.json from evals/cases.ts.
 *   npx tsx evals/build-dataset.ts
 * Diffs come from `git diff --no-index`, so they are byte-for-byte what a
 * real PR diff looks like.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commentableLines, parseUnifiedDiff } from "../src/diff.js";
import { CASES } from "./cases.js";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "dataset");

export interface DatasetCase {
  id: string;
  kind: "bug" | "clean";
  title: string;
  diff: string;
  expected: { file: string; line: number; categories: string[]; note: string }[];
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const c of CASES) {
  const tmp = mkdtempSync(join(tmpdir(), "gr-case-"));
  const diffs: string[] = [];
  for (const f of c.files) {
    for (const side of ["a", "b"] as const) {
      const p = join(tmp, side, f.path);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, side === "a" ? f.before : f.after);
    }
    const r = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-prefix", join("a", f.path), join("b", f.path)], {
      cwd: tmp,
      encoding: "utf8",
    });
    if (r.status !== 1) throw new Error(`git diff failed for ${c.id}/${f.path}: ${r.stderr}`);
    // Paths were passed as a/<path> and b/<path> with --no-prefix, which is
    // exactly the a/ b/ form GitHub serves.
    diffs.push(r.stdout);
  }
  rmSync(tmp, { recursive: true, force: true });
  const diff = diffs.join("");

  const files = parseUnifiedDiff(diff);
  const allowed = commentableLines(files);
  const expected = c.expected.map((e) => {
    const after = c.files.find((f) => f.path === e.file)?.after.split("\n") ?? [];
    const hits = after.map((l, i) => (l.includes(e.match) ? i + 1 : -1)).filter((i) => i > 0);
    if (hits.length !== 1) throw new Error(`${c.id}: match "${e.match}" found ${hits.length} times`);
    const line = hits[0]!;
    if (!allowed.get(e.file)?.has(line)) throw new Error(`${c.id}: expected line ${line} is not in the diff`);
    return { file: e.file, line, categories: e.categories, note: e.note };
  });

  const out: DatasetCase = { id: c.id, kind: c.kind, title: c.title, diff, expected };
  writeFileSync(join(outDir, `${c.id}.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(`${c.id}: ${expected.length} expected finding(s)`);
}
