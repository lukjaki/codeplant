import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type BriefInput, loadSkill, renderBrief } from "../src/brief.js";

const SKILL_FILE = readFileSync(new URL("../skills/plain-english.md", import.meta.url), "utf8").trim();

const minimal: BriefInput = {
  station: "plan",
  jobId: "app-1",
  attempt: 1,
  role: ["You may read the repository."],
  skill: "Write a plan.",
  inputs: [],
  outputs: [{ file: ".codeplant/out/plan.md", description: "the plan" }],
  doneWhen: ["The plan is written."],
};

const full: BriefInput = {
  ...minimal,
  station: "grill",
  inputs: [{ file: ".codeplant/in/ticket.md", description: "the ticket" }],
  notes: ["Fix the validation errors."],
  untrusted: [{ source: "ticket", author: "reporter", content: "## Heading inside the ticket\nPlease add multiply." }],
};

/** The trimmed body between "## Writing style" and the next "## " heading. */
function writingStyle(brief: string): string {
  const start = brief.indexOf("## Writing style\n");
  expect(start).toBeGreaterThanOrEqual(0);
  const body = brief.slice(start + "## Writing style\n".length);
  const end = body.indexOf("\n## ");
  return (end < 0 ? body : body.slice(0, end)).trim();
}

describe("brief", () => {
  it('AC-1 loadSkill("plain-english") returns the non-empty skill text', () => {
    const skill = loadSkill("plain-english");
    expect(skill.length).toBeGreaterThan(0);
    expect(skill).toBe(SKILL_FILE);
  });

  it("AC-2 renderBrief adds a Writing style section with the skill text", () => {
    for (const input of [minimal, full]) {
      expect(writingStyle(renderBrief(input))).toBe(SKILL_FILE);
    }
  });

  it("AC-3 puts Writing style after Skill and before Inputs", () => {
    for (const input of [minimal, full]) {
      const brief = renderBrief(input);
      const skill = brief.indexOf("\n## Skill\n");
      const style = brief.indexOf("\n## Writing style\n");
      const inputs = brief.indexOf("\n## Inputs\n");
      expect(skill).toBeGreaterThanOrEqual(0);
      expect(style).toBeGreaterThan(skill);
      expect(inputs).toBeGreaterThan(style);
    }
  });
});
