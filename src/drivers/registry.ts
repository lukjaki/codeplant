import { AcpDriver } from "./acp.js";
import { ClaudeCodeDriver } from "./claude-code.js";
import { CodexDriver } from "./codex.js";
import type { AgentDriver } from "./types.js";

export interface DriverSpec {
  driver: "claude-code" | "codex" | "acp";
  /** Binary to run; required for "acp", defaults to the agent's usual name otherwise. */
  command?: string;
  /** Extra arguments for the "acp" agent binary. */
  args?: string[];
  model?: string;
  /** Claude Code only: tools Implement may use. */
  implement_allowed_tools?: string[];
}

export function createDriver(spec: DriverSpec): AgentDriver {
  switch (spec.driver) {
    case "claude-code":
      return new ClaudeCodeDriver({
        command: spec.command,
        model: spec.model,
        implementAllowedTools: spec.implement_allowed_tools,
      });
    case "codex":
      return new CodexDriver({ command: spec.command, model: spec.model });
    case "acp":
      if (!spec.command) throw new Error('driver "acp" needs a command (the ACP agent binary)');
      return new AcpDriver({ command: spec.command, args: spec.args ?? [] });
    default: {
      const unknown: never = spec.driver;
      throw new Error(`unknown driver: ${String(unknown)}`);
    }
  }
}
