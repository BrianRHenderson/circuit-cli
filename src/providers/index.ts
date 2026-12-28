// Model judges chosen by provider name, for setups driven by config rather than code.
// To add a provider, add its name, any aliases and a registry entry; nothing else changes.
import type { Evaluator } from '../evaluation.js';
import { anthropicModel } from './anthropic.js';
import { modelEvaluator, type StructuredModel } from './model.js';
import { normalizeProvider, type Provider, type ProviderName } from './names.js';
import { ollamaModel, openAIModel } from './openai.js';
export { anthropicEvaluator, type AnthropicEvaluatorOptions } from './anthropic.js';
export { ollamaEvaluator, openAIEvaluator, type OpenAIEvaluatorOptions } from './openai.js';
export { normalizeProvider, providerNames, type Provider, type ProviderName } from './names.js';
export type { StructuredCallOptions, StructuredModel, StructuredPrompt, TransportReply } from './model.js';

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
  effort?: string;
  temperature?: number;
  maxTokens?: number;
  /** The highest cost of one call, which is what each call counts as in a `runBudget`. */
  maxModelCallCost?: number;
  fetch?: typeof fetch;
}
type ProviderSettings = Omit<CreateEvaluatorOptions, 'provider'>;

/** A provider supplies only its structured model; judges are built on top of it the same way for all. */
interface ProviderEntry {
  keyVariable?: string;
  model(settings: ProviderSettings): StructuredModel;
}
const registry: Record<ProviderName, ProviderEntry> = {
  anthropic: { keyVariable: 'ANTHROPIC_API_KEY', model: anthropicModel },
  openai: { keyVariable: 'OPENAI_API_KEY', model: openAIModel },
  ollama: { model: ({ apiKey: _key, ...settings }) => ollamaModel(settings) },
};

/** Picks the provider's entry and its API key. The environment key never goes to a custom baseURL. */
function resolve(options: CreateEvaluatorOptions): {
  name: ProviderName;
  entry: ProviderEntry;
  settings: ProviderSettings;
} {
  const { provider, apiKey, ...settings } = options;
  const name = normalizeProvider(provider);
  const entry = registry[name];
  if (name === 'anthropic' && settings.temperature !== undefined)
    throw Error('temperature is unsupported by the Anthropic judge.');
  if (name !== 'anthropic' && settings.maxTokens !== undefined)
    throw Error('maxTokens is only supported by the Anthropic judge.');
  const fromEnvironment = entry.keyVariable && !settings.baseURL ? process.env[entry.keyVariable] : undefined;
  const key = apiKey || fromEnvironment || undefined;
  if (entry.keyVariable && !key && !settings.baseURL)
    throw Error(`Set ${entry.keyVariable} or pass apiKey to use the ${name} provider.`);
  return { name, entry, settings: { ...settings, apiKey: key } };
}

/** Creates a judge for a provider named in config, such as `{ provider: 'claude', model }`. */
export function createEvaluator(options: CreateEvaluatorOptions): Evaluator {
  const { name, entry, settings } = resolve(options);
  return modelEvaluator(
    { provider: name, model: settings.model },
    entry.model(settings),
    settings.maxModelCallCost,
    settings,
  );
}

/**
 * Creates a client that sends one prompt and gets JSON back in a given shape. Keys are found the same way as for `createEvaluator`.
 */
export function createStructuredModel(options: CreateEvaluatorOptions): StructuredModel {
  const { entry, settings } = resolve(options);
  const model = entry.model(settings);
  return async (prompt, call) => {
    const reply = await model(prompt, call);
    if (reply.interruption) throw Error(reply.interruption);
    return reply;
  };
}
