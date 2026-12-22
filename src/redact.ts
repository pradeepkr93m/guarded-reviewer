/**
 * Redaction runs on every byte that leaves this process for the model:
 * diffs, PR titles, log bundles. It is deliberately conservative: a false
 * positive costs the reviewer a little context, a false negative leaks data.
 *
 * Invariants (tested):
 *  - Never changes the number of lines, so diff line numbers stay valid.
 *  - Same secret -> same placeholder within one run, so the model can still
 *    reason about "the same key is used in two places".
 *  - Placeholders never contain the original value or a hash of it.
 */

export type RedactionKind =
  | "PAN"
  | "EMAIL"
  | "PHONE"
  | "JWT"
  | "API_KEY"
  | "PRIVATE_KEY"
  | "SECRET_ASSIGNMENT"
  | "IBAN";

export interface RedactionReport {
  counts: Record<RedactionKind, number>;
  total: number;
}

/** Luhn checksum for card numbers (digits only). */
export function luhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Card networks' IIN ranges are broad; we accept any 13-19 digit Luhn-valid
 * number that is not all one digit. Test PANs (4242...) are redacted too:
 * code that logs a test PAN will log a real one in production. */
function looksLikePan(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  return luhnValid(digits);
}

interface Rule {
  kind: RedactionKind;
  re: RegExp;
  /** Return false to keep the match (e.g. failed Luhn). */
  accept?: (match: string, groups: string[]) => boolean;
  /** Which part of the match to replace; default whole match. */
  replaceGroup?: number;
}

// Order matters: more specific shapes first so a JWT is not half-eaten by the
// generic secret rule, and a PAN is not read as a phone number.
const RULES: Rule[] = [
  {
    kind: "PRIVATE_KEY",
    // Single-line form only; multi-line keys are handled line by line below.
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[^\n]*/g,
  },
  {
    kind: "JWT",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    kind: "API_KEY",
    re: new RegExp(
      [
        String.raw`\bsk-ant-[A-Za-z0-9_-]{16,}`, // Anthropic
        String.raw`\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}`, // Stripe-style
        String.raw`\bwhsec_[A-Za-z0-9]{16,}`, // webhook signing secrets
        String.raw`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`, // AWS access key id
        String.raw`\bgh[pousr]_[A-Za-z0-9]{30,}`, // GitHub tokens
        String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}`,
        String.raw`\bxox[abprs]-[A-Za-z0-9-]{10,}`, // Slack
        String.raw`\bAIza[0-9A-Za-z_-]{35}\b`, // Google API key
        String.raw`\bsk-[A-Za-z0-9]{32,}\b`, // generic "sk-" keys
      ].join("|"),
      "g",
    ),
  },
  {
    kind: "SECRET_ASSIGNMENT",
    // password = "...", api_key: '...', SECRET=..., Authorization: Bearer ...
    re: /\b((?:[A-Za-z0-9_]*?(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)[A-Za-z0-9_]*)\s*[:=]\s*["']?)([^\s"'`,;]{6,})/gi,
    replaceGroup: 2,
    accept: (_m, g) => {
      const v = g[2] ?? "";
      // Leave references to env vars / config lookups alone: they are not secrets.
      return !/^(process\.env|os\.environ|env\.|\$\{|\$[A-Z_]|config\.|settings\.|getenv|<|\[REDACTED)/i.test(v);
    },
  },
  {
    kind: "SECRET_ASSIGNMENT",
    re: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g,
    replaceGroup: 2,
    accept: (_m, g) => !(g[2] ?? "").startsWith("[REDACTED"),
  },
  {
    kind: "EMAIL",
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    // Keep obviously synthetic addresses used in code and docs.
    accept: (m) => !/@(example\.(com|org|net)|users\.noreply\.github\.com)$/i.test(m),
  },
  {
    kind: "PAN",
    // 13-19 digits, optionally grouped by single spaces or dashes.
    re: /(?<![\d.])(?:\d[ -]?){12,18}\d(?![\d.])/g,
    accept: (m) => looksLikePan(m.replace(/[ -]/g, "")),
  },
  {
    kind: "IBAN",
    re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g,
    accept: (m) => ibanValid(m.replace(/ /g, "")),
  },
  {
    kind: "PHONE",
    // E.164 (+447911123456, +1 415 555 0100) or common national formats with
    // separators. Bare digit runs are NOT phones: they are ids, amounts, ports.
    re: /(?<![\w.])(?:\+\d{1,3}[ .-]?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}(?:[ .-]?\d{2,4}){1,4}|\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}|\b0\d{2,4}[ .-]\d{3,4}[ .-]\d{3,4})(?![\w.])/g,
    accept: (m) => {
      const n = m.replace(/\D/g, "").length;
      return n >= 9 && n <= 15;
    },
  },
];

export function ibanValid(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

export class Redactor {
  private readonly seen = new Map<string, string>();
  private readonly counters = new Map<RedactionKind, number>();
  private readonly counts: Record<RedactionKind, number> = {
    PAN: 0,
    EMAIL: 0,
    PHONE: 0,
    JWT: 0,
    API_KEY: 0,
    PRIVATE_KEY: 0,
    SECRET_ASSIGNMENT: 0,
    IBAN: 0,
  };
  private inPrivateKeyBlock = false;

  private placeholder(kind: RedactionKind, value: string): string {
    const key = `${kind}:${value}`;
    const existing = this.seen.get(key);
    if (existing) return existing;
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const ph = `[REDACTED_${kind}_${n}]`;
    this.seen.set(key, ph);
    return ph;
  }

  /** Redact one line (no newlines). */
  redactLine(line: string): string {
    // Multi-line PEM private keys: blank out every line between the markers.
    if (this.inPrivateKeyBlock) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) this.inPrivateKeyBlock = false;
      const prefix = line.match(/^[+\- ]?/)?.[0] ?? "";
      return `${prefix}[REDACTED_PRIVATE_KEY_BODY]`;
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line) && !/-----END/.test(line)) {
      this.inPrivateKeyBlock = true;
      this.counts.PRIVATE_KEY++;
      return line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/, "[REDACTED_PRIVATE_KEY]");
    }

    let out = line;
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      out = out.replace(rule.re, (...args: unknown[]) => {
        const match = args[0] as string;
        // replace() passes groups, then offset, then the full string (and
        // named groups when present); keep only the capture groups.
        const firstNonGroup = args.findIndex((a, i) => i > 0 && typeof a === "number");
        const groups = args.slice(0, firstNonGroup).map((g) => (g as string | undefined) ?? "");
        if (match.includes("[REDACTED_")) return match;
        if (rule.accept && !rule.accept(match, groups)) return match;
        this.counts[rule.kind]++;
        if (rule.replaceGroup !== undefined) {
          const secret = groups[rule.replaceGroup] ?? "";
          const head = groups.slice(1, rule.replaceGroup).join("");
          return head + this.placeholder(rule.kind, secret) + match.slice(head.length + secret.length);
        }
        return this.placeholder(rule.kind, match);
      });
    }
    return out;
  }

  redact(text: string): string {
    return text
      .split("\n")
      .map((l) => this.redactLine(l))
      .join("\n");
  }

  report(): RedactionReport {
    const total = Object.values(this.counts).reduce((a, b) => a + b, 0);
    return { counts: { ...this.counts }, total };
  }
}

/** Convenience for one-shot use (tests, triage). */
export function redact(text: string): { text: string; report: RedactionReport } {
  const r = new Redactor();
  const out = r.redact(text);
  return { text: out, report: r.report() };
}
