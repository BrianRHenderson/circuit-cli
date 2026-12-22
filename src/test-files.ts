/**
 * The files the starter config runs. The extensions are listed so snapshots such as
 * `x.circuit.test.ts.snap` don't match.
 */
export const circuitInclude = '**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}';
/** The glob that keeps Circuit's files out of plain Vitest runs, as `circuit init` prints it. */
export const circuitExclude = '**/*.circuit.test.*';
