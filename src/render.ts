import { MARKER } from "./commands.js";
import type { AcceptanceCriterion, ImplementReport, Plan, Repro, ReviewFinding, Round, Spec, VerifyReport } from "./contract/schemas.js";

/** Ticket and change-request comment bodies. Every one carries MARKER. */

export function renderRound(round: Round): string {
  const lines = [`### codeplant · grilling round ${round.round}`, ""];
  if (round.self_answered.length) {
    lines.push("<details><summary>Facts I settled from the codebase</summary>", "");
    for (const f of round.self_answered) lines.push(`- **${f.q}**: ${f.a}`);
    lines.push("", "</details>", "");
  }
  for (const q of round.questions) {
    lines.push(`❓ **${q.id} · ${q.title}**`, "", q.body, "", `➡️ Recommended: ${q.recommended}`, "", "---", "");
  }
  lines.push(
    "Reply in one comment, for example `Q1 yes, Q2 <your answer>`. \"yes\" accepts the recommendation.",
    "",
    MARKER,
  );
  return lines.join("\n");
}

export function renderSpecForApproval(spec: Spec, hash: string, approvers: string[]): string {
  const lines = [`### codeplant · spec ready for approval`, "", `**Intent:** ${spec.intent}`, ""];
  if (spec.in_scope.length) lines.push("**In scope**", ...spec.in_scope.map((s) => `- ${s}`), "");
  if (spec.out_of_scope.length) lines.push("**Out of scope**", ...spec.out_of_scope.map((s) => `- ${s}`), "");
  if (spec.decisions.length) {
    lines.push("**Decisions**", ...spec.decisions.map((d) => `- ${d.id} ${d.question} → ${d.answer}`), "");
  }
  lines.push("**Acceptance criteria**", "", "| ID | Given | When | Then | Verified by |", "|---|---|---|---|---|");
  for (const ac of spec.acceptance_criteria) {
    const how = ac.verification === "regression-test" ? `regression-test (must keep working; not required to fail on base). Why at risk: ${ac.rationale}` : ac.verification;
    lines.push(`| ${ac.id} | ${cell(ac.given)} | ${cell(ac.when)} | ${cell(ac.then)} | ${cell(how)} |`);
  }
  if (spec.repro) {
    lines.push("", "**Repro**", ...spec.repro.steps.map((s, i) => `${i + 1}. ${s}`), `Expected: ${spec.repro.expected}`, `Actual: ${spec.repro.actual}`);
  }
  lines.push(
    "",
    `Spec hash: \`${hash.slice(0, 12)}\``,
    "",
    `Approvers (${approvers.map((a) => `@${a}`).join(", ")}): comment \`/approve-spec\` to start work, or \`/revise <what to change>\` for another round.`,
    "",
    MARKER,
  );
  return lines.join("\n");
}

export function renderPlan(plan: Plan, triggers: string[], waiting?: string): string {
  const lines = [`### codeplant · plan`, "", `**Approach:** ${plan.approach}`, ""];
  for (const s of plan.steps) lines.push(`- **${s.id}** ${s.description} _(covers ${s.covers.join(", ") || "—"})_`);
  lines.push("", `Size: ${plan.size.files} files, ~${plan.size.est_lines} lines.`);
  if (plan.split.length > 1) {
    lines.push("", `**Split into ${plan.split.length} change requests**${plan.flag ? `, each merged behind the feature flag \`${plan.flag}\` (off until \`/release\`)` : ""}:`);
    plan.split.forEach((g, i) => {
      const size = g.size ? ` · ${g.size.files} files, ~${g.size.est_lines} lines` : "";
      lines.push(`- group ${i}: ${g.acs.join(", ")}${g.depends_on.length ? ` (after group ${g.depends_on.join(", ")})` : ""}${size}`);
    });
  }
  if (plan.risks.length) lines.push("", "**Risks**", ...plan.risks.map((r) => `- ${r}`));
  if (plan.assumptions.length) lines.push("", "**Open assumptions**", ...plan.assumptions.map((a) => `- ${a}`));
  if (waiting) {
    lines.push("", ...(triggers.length ? ["**Plan triggers:**", ...triggers.map((t) => `- ${t}`), ""] : []), waiting);
  } else if (triggers.length) {
    lines.push(
      "",
      "**This plan needs a human check:**",
      ...triggers.map((t) => `- ${t}`),
      "",
      "Approvers: comment `/approve-plan` to continue, or `/replan <guidance>`.",
    );
  } else {
    lines.push("", "No review triggers fired; implementation is starting.");
  }
  lines.push("", MARKER);
  return lines.join("\n");
}

/** One part of a split, as the parent's summary gate shows it (`sub_issues` on). */
export interface SplitGatePart {
  id: string;
  subIssue: number | null;
  after: string[];
  size: { files: number; est_lines: number };
  files: string[];
  triggers: string[];
}

/** The parent's one gate comment for a split whose parts all have a valid plan. */
export function renderSplitGate(parts: SplitGatePart[], parentTriggers: string[]): string {
  const lines = [`### codeplant · split plans ready for approval`, "", `Every part has a valid plan. The parts, in order:`, ""];
  for (const p of parts) {
    lines.push(`- **\`${p.id}\`**${p.subIssue != null ? ` (#${p.subIssue})` : ""}${p.after.length ? `, after ${p.after.map((a) => `\`${a}\``).join(", ")}` : ""}`);
    lines.push(`  - Size: ${p.size.files} files, ~${p.size.est_lines} lines.`);
    lines.push(`  - Files: ${p.files.map((f) => `\`${f}\``).join(", ") || "—"}`);
    lines.push(`  - Plan triggers: ${p.triggers.join("; ") || "none"}`);
  }
  lines.push("", "**Plan triggers of the parent plan:**", ...(parentTriggers.length ? parentTriggers.map((t) => `- ${t}`) : ["- none"]));
  lines.push(
    "",
    "Approvers: comment `/approve-plan` here to approve every part. A part starts when the parts it depends on have merged.",
    "To change one part, comment `/replan <guidance>` on its sub-issue. codeplant then posts a new summary here.",
    "",
    MARKER,
  );
  return lines.join("\n");
}

export function renderEscalation(reason: string, details: string[]): string {
  return [
    `### codeplant · needs a human`,
    "",
    reason,
    ...(details.length ? ["", ...details.map((d) => `- ${d}`)] : []),
    "",
    "Approvers: `/retry <hint>` to try again with guidance, `/replan <guidance>` to go back to planning, `/revise <note>` to change the approved spec, or `/abandon`.",
    "",
    MARKER,
  ].join("\n");
}

/** Body of a split part's sub-issue: its criteria and a link back to the parent ticket. */
export function renderPartTicket(parentRef: string, partId: string, criteria: AcceptanceCriterion[]): string {
  return [
    `Part \`${partId}\` of ${parentRef}. codeplant builds these acceptance criteria in this part:`,
    "",
    ...criteria.map((a) => `- **${a.id}**: given ${a.given}, when ${a.when}, then ${a.then}`),
    "",
    `Parent ticket: ${parentRef}`,
    "",
    MARKER,
  ].join("\n");
}

export function renderNotice(text: string): string {
  return `${text}\n\n${MARKER}`;
}

/** The ticket comment when an operator takes a job off the production plan (flag `production_plan`). */
export function renderPlanRemoved(login: string, label: string): string {
  return renderNotice(`codeplant: taken off the production plan by ${login}. Add the ${label} label again to start a new job.`);
}

export function renderChangeRequestBody(args: {
  ticketNumber: number;
  spec: Spec;
  specHash: string;
  acIds: string[];
  plan: Plan;
  implement: ImplementReport;
  verify: VerifyReport;
  findings: ReviewFinding[];
  knowledge: string[];
  headSha: string;
  repairAttempts: number;
  costUsd: number;
  /** The feature flag this change ships behind, or removes. */
  featureFlag?: { name: string; removal: boolean };
}): string {
  const { spec, implement, verify } = args;
  const check = (id: string) => verify.checks.find((c) => c.id === id);
  const flags = verify.checks.filter((c) => c.result === "flag");
  const mark = (id: string) => {
    const c = check(id);
    return !c ? "—" : c.result === "pass" ? "✅" : c.result === "fail" ? "❌" : c.result;
  };
  const lines = [
    `Refs #${args.ticketNumber}`,
    "",
    `> ✅ **Verified evidence** for \`${args.headSha.slice(0, 12)}\`. Any push not made by codeplant invalidates it and triggers a new Verify.`,
    "",
    `**Intent:** ${spec.intent}`,
    ...(args.featureFlag
      ? [
          "",
          args.featureFlag.removal
            ? `🚩 **Removes the released feature flag \`${args.featureFlag.name}\`.** Once this merges, the feature is on for everyone.`
            : `🚩 **Behind the feature flag \`${args.featureFlag.name}\`, off by default.** Merging this changes nothing users see until the flag is turned on (see \`flag.default-off\`).`,
        ]
      : []),
    "",
    "### Acceptance criteria evidence",
    "",
    "| AC | Criterion | Verified by | Tests | Head | Base fails | Holdout |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const ac of spec.acceptance_criteria.filter((a) => args.acIds.includes(a.id))) {
    const tests = implement.tests.filter((t) => t.ac === ac.id);
    const testCell = tests.length ? tests.map((t) => `\`${t.file}\` › ${cell(t.name)}`).join("<br>") : "—";
    const automated = ac.verification === "automated-test" || ac.verification === "regression-test" || ac.verification === "e2e";
    const basefail = args.featureFlag?.removal ? "n/a (flag removal)" : ac.verification === "regression-test" ? "n/a (regression)" : automated ? mark(`basefail.${ac.id}`) : "—";
    lines.push(
      `| ${ac.id} | ${cell(`Given ${ac.given}, when ${ac.when}, then ${ac.then}`)} | ${ac.verification} | ${testCell} | ${automated ? mark(`trace.${ac.id}`) : "👀 human"} | ${basefail} | ${mark(`holdout.${ac.id}`)} |`,
    );
  }
  if (flags.length) lines.push("", "### ⚠️ Needs a human look", "", ...flags.map((f) => `- **${f.id}**: ${f.summary}`));
  lines.push("", "### Verify", "", "| Check | Result | Detail |", "|---|---|---|");
  for (const c of verify.checks) lines.push(`| ${c.id} | ${c.result} | ${cell(c.summary)} |`);
  if (args.findings.length) {
    lines.push("", "### Review findings (non-blocking)", "");
    for (const f of args.findings) {
      const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\` ` : "";
      lines.push(`- **${f.severity}** ${where}${f.ref ? `(${f.ref}) ` : ""}${f.summary}`);
    }
  }
  if (args.knowledge.length) {
    lines.push("", "### Knowledge proposals", "", "In a separate commit; review these on their own:", ...args.knowledge.map((k) => `- \`${k}\``));
  }
  lines.push(
    "",
    "### Plan",
    "",
    ...args.plan.steps.map((s) => `- **${s.id}** ${s.description}`),
    ...(implement.notes ? ["", "### Implementer notes", "", implement.notes] : []),
    "",
    "---",
    `Spec hash \`${args.specHash.slice(0, 12)}\` · repair cycles: ${args.repairAttempts} · agent cost: $${args.costUsd.toFixed(2)}`,
    "",
    "Reviewers: leave review comments, then comment `/fix` to send them back through the factory, or `/merge` to enqueue.",
    "",
    MARKER,
  );
  return lines.join("\n");
}

export function renderRepro(repro: Repro): string {
  if (repro.mode === "automated") {
    return renderNotice(
      `### codeplant · bug reproduced\n\nThe failing test \`${repro.test!.file}\` › ${repro.test!.name} fails on the current base as expected. Planning the fix now.`,
    );
  }
  return [
    "### codeplant · manual reproduction needs confirmation",
    "",
    "This bug could not be captured in an automated test. Steps:",
    ...repro.manual!.steps.map((s, i) => `${i + 1}. ${s}`),
    "",
    `**Hypothesis:** ${repro.manual!.hypothesis}`,
    "",
    "Approvers: `/confirm-repro` if these steps reproduce the bug, or `/revise <details>`.",
    "",
    MARKER,
  ].join("\n");
}

export function renderDecline(reasons: string[]): string {
  return renderNotice(
    ["### codeplant · not a fit for the factory", "", ...reasons.map((r) => `- ${r}`), "", "Address this, then remove and re-add the label to try again."].join("\n"),
  );
}

export function renderAttributionProposal(sha: string, crs: number[], causes: readonly string[]): string {
  const target = crs.length ? crs.map((n) => `#${n}`).join(", ") : "no change request (a direct commit)";
  return [
    "### codeplant · defect attribution",
    "",
    `Bisecting with the reproduction test points at commit \`${sha.slice(0, 12)}\` from ${target}.`,
    "",
    `Approvers: \`/attribute #<n> <cause>\` to confirm (causes: ${causes.join(", ")}), or \`/attribute none\` to reject.`,
    "",
    MARKER,
  ].join("\n");
}

export function renderAttributionUnknown(reason: string, causes: readonly string[]): string {
  return [
    "### codeplant · defect attribution",
    "",
    `Attribution is unknown: ${reason}.`,
    "",
    `Approvers: set it by hand with \`/attribute #<n> <cause>\` (causes: ${causes.join(", ")}).`,
    "",
    MARKER,
  ].join("\n");
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}
