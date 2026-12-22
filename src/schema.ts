import { z } from "zod";

export const CATEGORIES = [
  "idempotency",
  "retry_double_charge",
  "money_float",
  "webhook_signature",
  "sensitive_logging",
  "secret_exposure",
  "security",
  "general_bug",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const FindingSchema = z.object({
  file: z.string(),
  line: z.number().int(),
  category: z.enum(CATEGORIES),
  severity: z.enum(["critical", "high", "medium", "low"]),
  title: z.string(),
  explanation: z.string(),
  suggestion: z.string(),
  confidence: z.number(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ReviewOutputSchema = z.object({
  summary: z.string(),
  findings: z.array(FindingSchema),
});
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

export const TriageOutputSchema = z.object({
  summary: z.string(),
  timeline: z.array(z.object({ time: z.string(), source: z.string(), event: z.string() })),
  likely_cause: z.string(),
  confidence: z.number(),
  evidence: z.array(z.string()),
  runbook: z.array(z.string()),
  open_questions: z.array(z.string()),
});
export type TriageOutput = z.infer<typeof TriageOutputSchema>;
