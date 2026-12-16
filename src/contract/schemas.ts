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

/**
 * How a criterion is proven. `automated-test` tests must fail without the change and pass with it.
 * `regression-test` is for behaviour that already works and must keep working: its tests must run
 * and pass, but they pass on the base commit too, so the base-fails check does not apply.
 */
export const VerificationMethod = z.enum(["automated-test", "regression-test", "e2e", "manual-check", "review-only"]);

export const AcceptanceCriterionSchema = z
  .object({
    id: acId,
    given: text,
    when: text,
    then: text,
    verification: VerificationMethod,
    /** Required for regression-test: why this change could break the behaviour. */
    rationale: z.string().trim().optional(),
  })
  .superRefine((a, ctx) => {
    if (a.verification === "regression-test" && !a.rationale) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rationale"], message: "regression-test criteria need a rationale: why this change could break the behaviour" });
    }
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
    if (s.acceptance_criteria.every((a) => a.verification === "regression-test")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["acceptance_criteria"],
        message: "at least one criterion must prove the change itself; regression-test criteria only guard existing behaviour",
      });
    }
    if (s.work_type === "bug" && !s.repro) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["repro"], message: "bug specs require a repro section" });
    }
  });
export type Spec = z.infer<typeof SpecSchema>;

export const FLAG_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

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
      .array(
        z.object({
          acs: z.array(acId).min(1),
          depends_on: z.array(z.number().int()).default([]),
          /** This group's own size: the size budget applies per change request, not to the whole plan. */
          size: z.object({ files: z.number().int().nonnegative(), est_lines: z.number().int().nonnegative() }).optional(),
        }),
      )
      .default([]),
    /** Feature flag the split change requests ship behind (features that split; see the recipe's feature_flags). */
    flag: z.string().regex(FLAG_NAME, "must be letters, digits, '_' or '-', starting with a letter").optional(),
  })
  .superRefine((p, ctx) => {
    uniqueIds(p.steps.map((s) => s.id), "steps", ctx);
    if (p.split.length > 1) {
      p.split.forEach((g, i) => {
        if (!g.size) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["split", i, "size"], message: "each split group needs its own size" });
      });
    }
  });
export type Plan = z.infer<typeof PlanSchema>;

/** Implement output, written next to the code changes. */
export const ImplementReportSchema = z.object({
  contract,
  steps_done: z.array(z.string()),
  tests: z.array(z.object({ ac: acId, file: text, name: text })).default([]),
  notes: z.string().default(""),
});
export type ImplementReport = z.infer<typeof ImplementReportSchema>;

/** Implement output when it resolves a rebase conflict: did the agent merge both sides? */
export const ResolveSchema = z.object({
  contract,
  resolved: z.boolean(),
  notes: z.string(),
});
export type Resolve = z.infer<typeof ResolveSchema>;

/** Produced by codeplant itself (never by an agent); consumed by repair runs. */
export interface VerifyCheck {
  id: string;
  result: "pass" | "fail" | "skipped" | "misconfigured" | "flag";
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

/** Grill may decline a ticket that does not fit the factory (triage). */
export const DeclineSchema = z.object({
  contract,
  reasons: z.array(text).min(1),
});
export type Decline = z.infer<typeof DeclineSchema>;

/** Reproduce output (bugs). */
export const ReproSchema = z
  .object({
    contract,
    mode: z.enum(["automated", "manual"]),
    ac: acId,
    test: z.object({ file: text, name: text, expected_failure: text }).optional(),
    manual: z.object({ steps: z.array(text).min(1), hypothesis: text }).optional(),
  })
  .superRefine((r, ctx) => {
    if (r.mode === "automated" && !r.test) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["test"], message: "automated repro needs test" });
    if (r.mode === "manual" && !r.manual) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["manual"], message: "manual repro needs manual" });
    if (r.test && !r.test.name.includes(r.ac)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["test", "name"], message: `test name must contain ${r.ac}` });
    }
  });
export type Repro = z.infer<typeof ReproSchema>;

/** Holdout tests, written from the approved spec and plan only; Implement never sees them. */
export const HoldoutSchema = z.object({
  contract,
  tests: z
    .array(z.object({ ac: acId, file: text, name: text }))
    .min(1)
    .superRefine((tests, ctx) => {
      for (const [i, t] of tests.entries()) {
        if (!t.name.includes(t.ac)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "name"], message: `must contain ${t.ac}` });
      }
    }),
});
export type Holdout = z.infer<typeof HoldoutSchema>;

export const ReviewFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(["blocking", "should-fix", "nit"]),
  file: z.string().default(""),
  line: z.number().int().nonnegative().default(0),
  ref: z.string().default(""),
  summary: text,
  suggestion: z.string().default(""),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const ReviewFindingsSchema = z.object({
  contract,
  lens: z.enum(["spec", "standards", "security"]),
  findings: z.array(ReviewFindingSchema).default([]),
});
export type ReviewFindings = z.infer<typeof ReviewFindingsSchema>;

/** `codeplant init` output: recipe and knowledge drafts for a human to review. */
export const InitReportSchema = z.object({
  contract,
  summary: text,
  imported: z.array(z.string()).default([]),
});
