// Model judges chosen by provider name, for setups driven by config rather than code.
// To add a provider, add its name, any aliases and a registry entry; nothing else changes.
import type { Evaluator } from '../evaluation.js';
import { anthropicEvaluator } from './anthropic.js';
import { ollamaEvaluator, openAIEvaluator } from './openai.js';
export { anthropicEvaluator, type AnthropicEvaluatorOptions } from './anthropic.js';
export { ollamaEvaluator, openAIEvaluator, type OpenAIEvaluatorOptions } from './openai.js';

/** The providers Circuit can call by name. Findings and reports always use these names. */
export const providerNames = ['anthropic', 'openai', 'ollama'] as const;
export type ProviderName = (typeof providerNames)[number];
const aliases = new Map<string, ProviderName>([
  ['claude', 'anthropic'],
  ['chatgpt', 'openai'],
  ['chat-gpt', 'openai'],
]);
/** A provider name or one of its aliases: `claude` for `anthropic`, `chatgpt` or `chat-gpt` for `openai`. */
export type Provider = ProviderName | 'claude' | 'chatgpt' | 'chat-gpt';

function describeProviders() {
  return providerNames
    .map((name) => {
      const others = [...aliases].filter(([, target]) => target === name).map(([alias]) => alias);
      return others.length ? `${name} (or ${others.join(', ')})` : name;
    })
    .join(', ');
}

/** Returns the provider's canonical name. Ignores case and surrounding spaces. */
export function normalizeProvider(name: string): ProviderName {
  const key = String(name).trim().toLowerCase();
  const found = providerNames.find((provider) => provider === key) ?? aliases.get(key);
  if (!found) throw Error(`Unknown provider "${name}". Use one of: ${describeProviders()}.`);
  return found;
}

export interface CreateEvaluatorOptions {
  provider: Provider;
  model: string;
  /**
   * Defaults to the provider's environment variable, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, but only
   * without `baseURL`: a custom server never gets the provider's key unless you pass it here.
   */
  apiKey?: string;
  baseURL?: string;
  timeout?: number;
  maxModelCallCost?: number;
  fetch?: typeof fetch;
}
type ProviderSettings = Omit<CreateEvaluatorOptions, 'provider'>;

const registry: Record<
  ProviderName,
  { keyVariable?: string; create(settings: ProviderSettings): Evaluator }
> = {
  anthropic: { keyVariable: 'ANTHROPIC_API_KEY', create: (settings) => anthropicEvaluator(settings) },
  openai: { keyVariable: 'OPENAI_API_KEY', create: (settings) => openAIEvaluator(settings) },
  ollama: {
    create: ({ model, baseURL, timeout, fetch }) => ollamaEvaluator({ model, baseURL, timeout, fetch }),
  },
};

/** Creates a judge for a provider named in config, such as `{ provider: 'claude', model }`. */
export function createEvaluator(options: CreateEvaluatorOptions): Evaluator {
  const { provider, apiKey, ...settings } = options;
  const name = normalizeProvider(provider);
  const { keyVariable, create } = registry[name];
  // The provider's key only goes to the provider's own endpoint. A custom baseURL gets an explicit apiKey or none.
  const fromEnvironment = keyVariable && !settings.baseURL ? process.env[keyVariable] : undefined;
  const key = apiKey || fromEnvironment || undefined;
  if (keyVariable && !key && !settings.baseURL)
    throw Error(`Set ${keyVariable} or pass apiKey to use the ${name} provider.`);
  return create({ ...settings, apiKey: key });
}
