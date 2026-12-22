/**
 * Unified-diff parsing and token-budgeted chunking.
 *
 * The model never sees raw `@@` arithmetic: every line it sees carries the
 * right-side (new file) line number it would comment on, e.g.
 *     R  42 + const amount = parseFloat(req.body.amount);
 * That removes the most common failure of LLM reviewers: off-by-N comments
 * that GitHub rejects or that land on the wrong line.
 */
import { Redactor } from "./redact.js";

export type LineKind = "add" | "del" | "ctx";

export interface DiffLine {
  kind: LineKind;
  /** Line number in the new file (undefined for deletions). */
  newLine?: number;
  oldLine?: number;
  text: string;
}

export interface Hunk {
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  hunks: Hunk[];
}

export interface Chunk {
  index: number;
  files: string[];
  /** Annotated text that is sent to the model (already redacted). */
  text: string;
  estTokens: number;
}

const SKIP_PATTERNS: RegExp[] = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|go\.sum|composer\.lock)$/,
  /\.(min\.js|min\.css|map|snap|svg|png|jpe?g|gif|ico|pdf|woff2?)$/,
  /(^|\/)(dist|build|vendor|node_modules)\//,
];

export function shouldSkip(path: string): boolean {
  return SKIP_PATTERNS.some((re) => re.test(path));
}

export function parseUnifiedDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | undefined;
  let hunk: Hunk | undefined;
  let oldNo = 0;
  let newNo = 0;
  // Lines still expected in the current hunk, from its @@ header. Lets us
  // accept blank context lines (editors strip the leading space) without
  // inventing phantom lines after the hunk ends.
  let oldLeft = 0;
  let newLeft = 0;

  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      file = { path: m?.[2] ?? "unknown", oldPath: m?.[1], status: "modified", binary: false, hunks: [] };
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename to ")) {
        file.status = "renamed";
        file.path = line.slice("rename to ".length);
      } else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) file.binary = true;
      else if (line.startsWith("+++ ")) {
        const p = line.slice(4).replace(/^b\//, "");
        if (p !== "/dev/null") file.path = p;
      }
    }
    const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (h) {
      oldNo = Number(h[1]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newNo = Number(h[3]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || (oldLeft <= 0 && newLeft <= 0)) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", newLine: newNo++, text: line.slice(1) });
      newLeft--;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "del", oldLine: oldNo++, text: line.slice(1) });
      oldLeft--;
    } else if (line.startsWith(" ") || line === "") {
      hunk.lines.push({ kind: "ctx", newLine: newNo++, oldLine: oldNo++, text: line.slice(1) });
      oldLeft--;
      newLeft--;
    }
  }
  return files;
}

/**
 * Right-side lines a review comment may target. GitHub accepts comments on
 * added and context lines that appear in the diff, nothing else.
 */
export function commentableLines(files: FileDiff[]): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const f of files) {
    const set = new Set<number>();
    for (const h of f.hunks) for (const l of h.lines) if (l.newLine !== undefined) set.add(l.newLine);
    out.set(f.path, set);
  }
  return out;
}

/** Conservative token estimate (~3.2 chars/token for code). Over-estimating
 * is the safe direction for a budget. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.2);
}

function renderLine(l: DiffLine, redactor: Redactor): string {
  const mark = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
  const no = l.newLine !== undefined ? `R${String(l.newLine).padStart(5)}` : "      ";
  return `${no} ${mark} ${redactor.redactLine(l.text)}`;
}

function fileHeader(f: FileDiff): string {
  const from = f.status === "renamed" && f.oldPath ? ` (renamed from ${f.oldPath})` : "";
  return `### FILE: ${f.path} [${f.status}]${from}`;
}

/**
 * Split files into chunks of at most `maxTokens`. Files are kept whole when
 * they fit; an oversized file is split at hunk boundaries, and an oversized
 * hunk at line boundaries, each piece repeating the file header so the model
 * always knows which file it is reading.
 */
export function chunkDiff(
  files: FileDiff[],
  maxTokens: number,
  redactor: Redactor = new Redactor(),
): { chunks: Chunk[]; skipped: string[] } {
  const skipped: string[] = [];
  const pieces: { file: string; text: string }[] = [];

  for (const f of files) {
    if (f.binary || f.status === "deleted" || shouldSkip(f.path) || f.hunks.length === 0) {
      skipped.push(f.path);
      continue;
    }
    const header = fileHeader(f);
    const headerTokens = estimateTokens(header) + 1;
    let current: string[] = [];
    let currentTokens = headerTokens;
    const flush = () => {
      if (current.length) pieces.push({ file: f.path, text: [header, ...current].join("\n") });
      current = [];
      currentTokens = headerTokens;
    };
    for (const h of f.hunks) {
      const rendered = [h.header, ...h.lines.map((l) => renderLine(l, redactor))];
      const hunkTokens = estimateTokens(rendered.join("\n"));
      if (currentTokens + hunkTokens <= maxTokens) {
        current.push(...rendered);
        currentTokens += hunkTokens;
        continue;
      }
      flush();
      if (headerTokens + hunkTokens <= maxTokens) {
        current.push(...rendered);
        currentTokens += hunkTokens;
        continue;
      }
      // Hunk alone is too big: split by lines, re-stating the hunk header.
      let part: string[] = [`${h.header} (continued)`];
      let partTokens = headerTokens + estimateTokens(part[0]!);
      for (const r of rendered.slice(1)) {
        const t = estimateTokens(r) + 1;
        if (partTokens + t > maxTokens && part.length > 1) {
          pieces.push({ file: f.path, text: [header, ...part].join("\n") });
          part = [`${h.header} (continued)`];
          partTokens = headerTokens + estimateTokens(part[0]!);
        }
        part.push(r);
        partTokens += t;
      }
      if (part.length > 1) pieces.push({ file: f.path, text: [header, ...part].join("\n") });
    }
    flush();
  }

  // Pack pieces (first-fit, in order) into chunks.
  const chunks: Chunk[] = [];
  let cur: { files: Set<string>; parts: string[]; tokens: number } | undefined;
  for (const p of pieces) {
    const t = estimateTokens(p.text) + 2;
    if (!cur || cur.tokens + t > maxTokens) {
      if (cur) chunks.push(finish(cur, chunks.length));
      cur = { files: new Set(), parts: [], tokens: 0 };
    }
    cur.files.add(p.file);
    cur.parts.push(p.text);
    cur.tokens += t;
  }
  if (cur) chunks.push(finish(cur, chunks.length));
  return { chunks, skipped };
}

function finish(c: { files: Set<string>; parts: string[]; tokens: number }, index: number): Chunk {
  const text = c.parts.join("\n\n");
  return { index, files: [...c.files], text, estTokens: estimateTokens(text) };
}
