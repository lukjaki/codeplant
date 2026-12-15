/** Slash commands humans type in ticket comments (design §5.1). */
export const COMMANDS = [
  "codeplant",
  "approve-spec",
  "revise",
  "confirm-repro",
  "approve-plan",
  "replan",
  "release",
  "retry",
  "abandon",
  "fix",
  "merge",
  "attribute",
] as const;
export type CommandName = (typeof COMMANDS)[number];

export interface Command {
  name: CommandName;
  arg: string;
}

/** Commands are recognised only at the start of a line, outside code fences. */
export function parseCommands(body: string): Command[] {
  const out: Command[] = [];
  let inFence = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^\/([a-z-]+)(?:\s+(.*))?$/.exec(line);
    if (m && (COMMANDS as readonly string[]).includes(m[1]!)) {
      out.push({ name: m[1] as CommandName, arg: (m[2] ?? "").trim() });
    }
  }
  return out;
}

/** Marker in every comment codeplant posts, so it never treats its own comments as replies. */
export const MARKER = "<!-- codeplant -->";

export function isCodeplantComment(body: string): boolean {
  return body.includes(MARKER);
}
