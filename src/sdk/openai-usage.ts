// Token usage from an OpenAI reply. Its two APIs report the same counts under different names.
import type { Usage } from '../core.js';
import { partOf } from '../internal.js';
import { estimate, type Pricing } from './route.js';

type Count = number | null | undefined;

export function openAIUsage(
  {
    input,
    output,
    total,
    cached,
    reasoning,
  }: { input?: number; output?: number; total?: Count; cached?: Count; reasoning?: Count },
  model: string | undefined,
  pricing?: Pricing,
): Usage {
  const usage = estimate(input, output, pricing);
  const cachedTokens = partOf(cached, input);
  const reasoningTokens = partOf(reasoning, output);
  if (total != null) usage.tokens = total;
  if (cachedTokens !== undefined) usage.cachedTokens = cachedTokens;
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  if (model) usage.model = model;
  return usage;
}
