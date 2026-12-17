/**
 * codeplant's own feature flags (ADR-0021). A large feature merges in several change requests
 * behind one flag, switched off, until it is released and the flag is removed.
 *
 * - Declare a flag: add it to FLAGS with one line on what it gates.
 * - Check it: `isOn("name")`. Every flag is off unless turned on.
 * - Turn it on: list it under `flags:` in ~/.codeplant/config.yml (read once at startup).
 * - In a test: `setFlag("name", true)`. test/setup.ts turns every flag off again after each test.
 * - Remove it: delete its FLAGS entry and every `isOn("name")` check, keeping the "on" code path.
 */
export const FLAGS: Readonly<Record<string, string>> = {
  // example_flag: "what this flag gates",
  factory_activity: "factory heartbeats, queued reasons and the job activity in status and the dashboard",
  overlap_hold: "hold a job's first Implement run while a started job of the same project plans to change the same files",
  sub_issues: "one forge sub-issue per split part, up-front planning and a single parent gate (ticket #38)",
  production_plan: "the production plan: ticket order, pins and a daily production window per project (ticket #49)",
  ticket_priority: "ticket priority from codeplant:p0..p3 labels, priority scheduling and aging (ticket #46)",
};

export interface FlagSet {
  isOn(name: string): boolean;
  /**
   * Turn on the flags a config lists. Undeclared names are returned, not thrown: after a flag
   * is removed, a config that still lists it must keep working.
   */
  apply(names: readonly string[]): string[];
  /** For tests: force a flag on or off. */
  set(name: string, on: boolean): void;
  /** Back to "everything off". */
  reset(): void;
}

export function createFlags(declared: Readonly<Record<string, string>>): FlagSet {
  const enabled = new Set<string>();
  const overrides = new Map<string, boolean>();
  const known = (name: string) => {
    if (!Object.hasOwn(declared, name)) throw new Error(`unknown feature flag "${name}": declare it in src/flags.ts`);
    return name;
  };
  return {
    isOn: (name) => overrides.get(known(name)) ?? enabled.has(name),
    apply(names) {
      enabled.clear();
      const unknown = names.filter((n) => !Object.hasOwn(declared, n));
      for (const n of names) if (Object.hasOwn(declared, n)) enabled.add(n);
      return unknown;
    },
    set: (name, on) => void overrides.set(known(name), on),
    reset() {
      overrides.clear();
      enabled.clear();
    },
  };
}

const flags = createFlags(FLAGS);
export const isOn = flags.isOn;
export const applyFlags = flags.apply;
export const setFlag = flags.set;
export const resetFlags = flags.reset;
