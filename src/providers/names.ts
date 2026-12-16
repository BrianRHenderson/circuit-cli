// Provider names and their aliases. Plain data with no network code, so config can import it.
import { z } from 'zod';

/** The providers Circuit can call by name. Findings, reports and case files always use these names. */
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

/** A provider name in config. Aliases are accepted and read as the canonical name. */
export const providerSchema = z
  .enum([...providerNames, ...aliases.keys()] as [Provider, ...Provider[]])
  .transform((name) => normalizeProvider(name));
