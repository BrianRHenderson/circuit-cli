// Live mode runs tool handlers registered with tools.intercept. This registers each AI SDK tool's
// own execute as that handler, so a live test can run the real tools on purpose, by name.
import type { ToolSet } from 'ai';
import type { ToolHandler } from '../controllers.js';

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
    tools.intercept(name, (input, signal) =>
      execute(input, { toolCallId: 'circuit-' + name, messages: [], abortSignal: signal }),
    );
  }
}
