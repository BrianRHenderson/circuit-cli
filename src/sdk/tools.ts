// Tool functions for hand-written agent loops: same names and signatures, routed through Circuit.
import type { ExecutionContext } from '../core.js';

type ToolFunction = (input: any) => unknown;

/**
 * Returns functions with the same names and input types as `tools`, where each call goes through
 * `ctx.callTool`: mocked in mock mode, intercepted in live mode. The originals never run here; in
 * a live test, register them with `tools.intercept` to run them.
 */
export function controlledTools<T extends Record<string, ToolFunction>>(
  ctx: ExecutionContext,
  tools: T,
): { [K in keyof T]: (input: Parameters<T[K]>[0]) => Promise<Awaited<ReturnType<T[K]>>> } {
  return Object.fromEntries(
    Object.keys(tools).map((name) => [name, (input: unknown) => ctx.callTool(name, input, ctx.lastModelEventId)]),
  ) as never;
}
