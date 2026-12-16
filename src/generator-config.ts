// Which model `circuit generate` uses. The generator is separate from every judge and has no
// default: the user sets it in circuit.config.ts or with --generator for one run.
import type { GeneratorConfig } from './config.js';
import { normalizeProvider } from './providers/names.js';

export const missingGeneratorMessage = `No generator model configured. Circuit has no default.
Set one in circuit.config.ts at your project root:
  generator: { provider: 'anthropic' | 'openai' | 'ollama', model: '<model id>' }
or pass --generator <provider>:<model> for this run.`;

/** Reads `--generator provider:model`. The provider ignores case; the model may contain colons. */
export function parseGeneratorFlag(value: string): GeneratorConfig {
  const split = value.indexOf(':');
  const provider = split < 0 ? '' : value.slice(0, split).trim();
  const model = split < 0 ? '' : value.slice(split + 1).trim();
  if (!provider || !model) throw Error(`--generator takes <provider>:<model>, such as claude:<model id>. Got "${value}".`);
  return { provider: normalizeProvider(provider), model };
}

/**
 * The flag wins over the config for this run. It replaces the provider and model, and with them the
 * config's `baseURL` and `apiKeyEnv`, which belong to that provider; `timeout` still applies. With
 * neither, the command stops before any model call.
 */
export function resolveGenerator(config: GeneratorConfig | undefined, flag: string | undefined): GeneratorConfig {
  if (flag !== undefined)
    return { ...parseGeneratorFlag(flag), ...(config?.timeout ? { timeout: config.timeout } : {}) };
  if (config) return config;
  throw Error(missingGeneratorMessage);
}
