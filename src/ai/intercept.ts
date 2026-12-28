// Live mode runs tool handlers registered with tools.intercept. This registers each AI SDK tool's
// own execute as that handler, so a live test can run the real tools on purpose, by name.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import type { ToolHandler } from '../controllers.js';

// The execution context routes through mocks and forbids before invoking the live handler.
export const toolOptions = new AsyncLocalStorage<ToolExecutionOptions>();

interface Interceptor {
  intercept(name: string, handler: ToolHandler): void;
}

/**
 * Registers the `execute` of each tool in `toolSet` with `tools.intercept`, except the names in
 * `except`. Tools without `execute` are skipped. Use it in live tests; `tools.forbid` still wins.
 */
export function interceptOwnTools(tools: Interceptor, toolSet: ToolSet, options: { except?: string[] } = {}) {
  for (const [name, definition] of Object.entries(toolSet)) {
    const execute = definition.execute;
    if (!execute || options.except?.includes(name)) continue;
    tools.intercept(name, (input, signal) => {
      const call = toolOptions.getStore();
      if (!call) throw Error('Missing AI SDK execution options for ' + name);
      const abortSignal = call.abortSignal ? AbortSignal.any([signal, call.abortSignal]) : signal;
      return execute(input, { ...call, abortSignal });
    });
  }
}
