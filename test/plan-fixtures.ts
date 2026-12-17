/** A valid stored plan.md with `n` steps. */
export function planMd(n: number): string {
  const steps = Array.from({ length: n }, (_, i) => `  - id: S${i + 1}\n    description: step ${i + 1}\n    files: [src/a.ts]\n`).join("");
  return `---\ncontract: codeplant/0.1\napproach: do it\nsteps:\n${steps}size:\n  files: 1\n  est_lines: 10\n---\n\n# Plan\n`;
}
