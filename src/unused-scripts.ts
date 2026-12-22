// Scripted replies a trial never used. They often mean the agent stopped early or took another path,
// which nothing else in a passing test would show.
import type { Environment, ModelController } from './controllers.js';

export interface UnusedScripts {
  /** Model replies that no call used. */
  modelReplies: number;
  /** One-time tool results that no call used. */
  toolReplies: { name: string; count: number }[];
}

/**
 * Environments that a live run was started with, even one that was refused or cut off. They are kept
 * by their model controller, because each run gets its own copy of the environment object.
 */
const live = new WeakSet<ModelController>();
/** Live runs never use scripts, so a test written for both modes always has some left there. */
export function markLive({ model }: Environment) {
  live.add(model);
}

/** What is left of the scripts, or undefined when every one-time reply was used or a live run was started. */
export function unusedScripts({ model, tools }: Environment): UnusedScripts | undefined {
  if (live.has(model)) return undefined;
  const unused = { modelReplies: model.unused(), toolReplies: tools.unused() };
  return unused.modelReplies || unused.toolReplies.length ? unused : undefined;
}

/** Such as "2 model replies, 1 for tool getOrder". */
export function describeUnused({ modelReplies, toolReplies }: UnusedScripts) {
  return [
    ...(modelReplies ? [modelReplies + (modelReplies === 1 ? ' model reply' : ' model replies')] : []),
    ...toolReplies.map(({ name, count }) => count + ' for tool ' + name),
  ].join(', ');
}

/** Fails a trial under `strictScripts`. The name makes it count as a failure, not as an error. */
export class UnusedScriptsError extends Error {
  constructor(unused: UnusedScripts) {
    super(`Scripted replies were not used: ${describeUnused(unused)}. The agent made fewer calls than the test expects. Remove the extra replies, or turn off strictScripts.`);
    this.name = 'CircuitFailure';
  }
}
