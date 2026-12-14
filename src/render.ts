import { MARKER } from "./commands.js";
import type { ImplementReport, Plan, Round, Spec, VerifyReport } from "./contract/schemas.js";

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
    lines.push(`| ${ac.id} | ${cell(ac.given)} | ${cell(ac.when)} | ${cell(ac.then)} | ${ac.verification} |`);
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

export function renderPlan(plan: Plan, triggers: string[]): string {
  const lines = [`### codeplant · plan`, "", `**Approach:** ${plan.approach}`, ""];
  for (const s of plan.steps) lines.push(`- **${s.id}** ${s.description} _(covers ${s.covers.join(", ") || "—"})_`);
  lines.push("", `Size: ${plan.size.files} files, ~${plan.size.est_lines} lines.`);
  if (plan.risks.length) lines.push("", "**Risks**", ...plan.risks.map((r) => `- ${r}`));
  if (plan.assumptions.length) lines.push("", "**Open assumptions**", ...plan.assumptions.map((a) => `- ${a}`));
  if (triggers.length) {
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

export function renderEscalation(reason: string, details: string[]): string {
  return [
    `### codeplant · needs a human`,
    "",
    reason,
    ...(details.length ? ["", ...details.map((d) => `- ${d}`)] : []),
    "",
    "Approvers: `/retry <hint>` to try again with guidance, `/replan <guidance>` to go back to planning, or `/abandon`.",
    "",
    MARKER,
  ].join("\n");
}

export function renderNotice(text: string): string {
  return `${text}\n\n${MARKER}`;
}

export function renderChangeRequestBody(args: {
  ticketNumber: number;
  spec: Spec;
  specHash: string;
  plan: Plan;
  implement: ImplementReport;
  verify: VerifyReport;
  repairAttempts: number;
  costUsd: number;
}): string {
  const { spec, implement, verify } = args;
  const lines = [
    `Refs #${args.ticketNumber}`,
    "",
    `**Intent:** ${spec.intent}`,
    "",
    "### Acceptance criteria evidence",
    "",
    "| AC | Criterion | Verified by | Tests | Status |",
    "|---|---|---|---|---|",
  ];
  for (const ac of spec.acceptance_criteria) {
    const tests = implement.tests.filter((t) => t.ac === ac.id);
    const testCell = tests.length ? tests.map((t) => `\`${t.file}\` › ${cell(t.name)}`).join("<br>") : "—";
    const status =
      ac.verification === "automated-test" || ac.verification === "e2e"
        ? tests.length
          ? "✅ in passing suite"
          : "⚠️ no tagged test"
        : "👀 human check";
    lines.push(`| ${ac.id} | ${cell(`Given ${ac.given}, when ${ac.when}, then ${ac.then}`)} | ${ac.verification} | ${testCell} | ${status} |`);
  }
  lines.push("", "### Verify", "", "| Check | Result | Detail |", "|---|---|---|");
  for (const c of verify.checks) lines.push(`| ${c.id} | ${c.result} | ${cell(c.summary)} |`);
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
    "_Opened by codeplant (M0). Verify here covers the recipe's basic checks; per-AC traceability gates arrive in M1._",
    "",
    MARKER,
  );
  return lines.join("\n");
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}
