import { z } from "zod";

/** Version of the artifact contract implemented here (see docs/artifact-contract.md). */
export const CONTRACT = "codeplant/0.1" as const;

const contract = z.literal(CONTRACT);
const text = z.string().trim().min(1);

export const AC_ID = /^AC-\d+$/;
const acId = z.string().regex(AC_ID, "must look like AC-<n>");

function uniqueIds(ids: string[], path: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: `duplicate id ${id}` });
    seen.add(id);
  }
}

/** Grill output: the next grilling round, posted as a ticket comment. */
export const RoundSchema = z
  .object({
    contract,
    round: z.number().int().positive(),
    self_answered: z.array(z.object({ q: text, a: text })).default([]),
    questions: z
      .array(
        z.object({
          id: z.string().regex(/^Q\d+$/, "must look like Q<n>"),
          title: text,
          body: text,
          recommended: text,
        }),
      )
      .min(1),
  })
  .superRefine((r, ctx) => uniqueIds(r.questions.map((q) => q.id), "questions", ctx));
export type Round = z.infer<typeof RoundSchema>;

export const VerificationMethod = z.enum(["automated-test", "e2e", "manual-check", "review-only"]);

export const AcceptanceCriterionSchema = z.object({
  id: acId,
  given: text,
  when: text,
  then: text,
  verification: VerificationMethod,
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

/** Grill output once the design tree is settled: the spec humans approve. */
export const SpecSchema = z
  .object({
    contract,
    ticket: text,
    work_type: z.enum(["feature", "bug"]),
    intent: text,
    in_scope: z.array(text).default([]),
    out_of_scope: z.array(text).default([]),
    decisions: z
      .array(
        z.object({
          id: z.string().regex(/^D\d+$/, "must look like D<n>"),
          question: text,
          answer: text,
          rationale: z.string().default(""),
        }),
      )
      .default([]),
    acceptance_criteria: z.array(AcceptanceCriterionSchema).min(1),
    repro: z
      .object({ steps: z.array(text).min(1), expected: text, actual: text })
      .optional(),
  })
  .superRefine((s, ctx) => {
    uniqueIds(s.acceptance_criteria.map((a) => a.id), "acceptance_criteria", ctx);
    uniqueIds(s.decisions.map((d) => d.id), "decisions", ctx);
    if (s.work_type === "bug" && !s.repro) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["repro"], message: "bug specs require a repro section" });
    }
  });
export type Spec = z.infer<typeof SpecSchema>;

/** Plan output. Paths prefixed with "+" are new files. */
export const PlanSchema = z
  .object({
    contract,
    approach: text,
    steps: z
      .array(
        z.object({
          id: z.string().regex(/^S\d+$/, "must look like S<n>"),
          description: text,
          files: z.array(text).min(1),
          covers: z.array(acId).default([]),
          tests: z.array(text).default([]),
        }),
      )
      .min(1),
    risks: z.array(text).default([]),
    assumptions: z.array(text).default([]),
    size: z.object({
      files: z.number().int().nonnegative(),
      est_lines: z.number().int().nonnegative(),
    }),
    split: z
      .array(z.object({ acs: z.array(acId).min(1), depends_on: z.array(z.number().int()).default([]) }))
      .default([]),
  })
  .superRefine((p, ctx) => uniqueIds(p.steps.map((s) => s.id), "steps", ctx));
export type Plan = z.infer<typeof PlanSchema>;

/** Implement output, written next to the code changes. */
export const ImplementReportSchema = z.object({
  contract,
  steps_done: z.array(z.string()),
  tests: z.array(z.object({ ac: acId, file: text, name: text })).default([]),
  notes: z.string().default(""),
});
export type ImplementReport = z.infer<typeof ImplementReportSchema>;

/** Produced by codeplant itself (never by an agent); consumed by repair runs. */
export interface VerifyCheck {
  id: string;
  result: "pass" | "fail" | "skipped" | "misconfigured";
  summary: string;
  command?: string;
  durationMs?: number;
  log_excerpt?: string;
  signature?: string;
}

export interface VerifyReport {
  contract: typeof CONTRACT;
  result: "pass" | "fail" | "misconfigured";
  checks: VerifyCheck[];
  signature?: string;
}
