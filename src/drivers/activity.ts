import type { AgentActivity } from "./types.js";

/** The action of an output line that a driver cannot describe. */
export const RUNNING = "running";

type Obj = Record<string, unknown>;

function parseObject(line: string): Obj | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(trimmed);
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Keep actions to one short line. */
function short(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

/**
 * Describe one Claude Code stream-json line. The last tool_use item of an assistant message gives
 * the action; every other line is "running".
 */
export function describeClaudeLine(line: string): string {
  const msg = parseObject(line);
  if (!msg || msg.type !== "assistant" || !isObject(msg.message)) return RUNNING;
  const content = msg.message.content;
  if (!Array.isArray(content)) return RUNNING;
  const tools = content.filter((c): c is Obj => isObject(c) && c.type === "tool_use");
  const tool = tools[tools.length - 1];
  if (!tool) return RUNNING;
  const name = str(tool.name) ?? "a tool";
  const input = isObject(tool.input) ? tool.input : {};
  const path = str(input.file_path) ?? str(input.notebook_path);
  switch (name) {
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return path ? short(`editing ${path}`) : `using ${name}`;
    case "Bash": {
      const command = str(input.command);
      return command ? short(`running ${command}`) : `using ${name}`;
    }
    case "Read":
      return path ? short(`reading ${path}`) : `using ${name}`;
    default:
      return short(`using ${name}`);
  }
}

/**
 * Describe one `codex exec --json` event line. A command_execution item gives "running <command>",
 * a file_change item gives "editing <path>", other events give "codex <type>".
 */
export function describeCodexLine(line: string): string {
  const ev = parseObject(line);
  if (!ev) return RUNNING;
  const item = isObject(ev.item) ? ev.item : undefined;
  if (item) {
    const itemType = str(item.type) ?? str(item.item_type);
    if (itemType === "command_execution") {
      const command = str(item.command);
      if (command) return short(`running ${command}`);
    }
    if (itemType === "file_change" && Array.isArray(item.changes)) {
      const first = item.changes.find(isObject);
      const path = first ? str(first.path) : undefined;
      if (path) return short(`editing ${path}`);
    }
  }
  const type = str(ev.type);
  return type ? short(`codex ${type}`) : RUNNING;
}

/**
 * Describe one ACP message line. A session/update with a tool_call or tool_call_update gives its
 * title, or its kind when it has no title. Every other line is "running".
 */
export function describeAcpUpdate(line: string): string {
  const msg = parseObject(line);
  if (!msg || msg.method !== "session/update" || !isObject(msg.params)) return RUNNING;
  const update = msg.params.update;
  if (!isObject(update)) return RUNNING;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return RUNNING;
  const text = str(update.title) ?? str(update.kind);
  return text ? short(text) : RUNNING;
}

/**
 * Build a per-line callback that reports each output line through `onActivity`, with the clock
 * time of the line and the action from `describe`.
 */
export function activityOnLine(
  onActivity: (update: AgentActivity) => void,
  describe: (line: string) => string,
  now: () => Date = () => new Date(),
): (line: string) => void {
  return (line) => {
    let action: string;
    try {
      action = describe(line);
    } catch {
      action = RUNNING;
    }
    onActivity({ at: now().toISOString(), action });
  };
}
