// circuit generate: writes new unreviewed cases for one judge. Never part of circuit test.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateCases, countGeneratorCalls, plannedCriteria } from '../case-generation.js';
import type { Config, GeneratorConfig } from '../config.js';
import { loadSeeds } from '../generation-seeds.js';
import { appendJudgeCases, defaultCaseFile, type JudgeCase } from '../judge-cases.js';
import { findJudge } from '../judge-discovery.js';
import { resolveGenerator } from '../generator-config.js';
import { createStructuredModel } from '../providers/index.js';

export interface GenerateCommand {
  judge: string;
  from?: string;
  variants?: number;
  criteria: string[];
  out?: string;
  /** `--generator provider:model`, which replaces the config for this run. */
  generator?: string;
  maxCalls?: number;
  project: Pick<Partial<Config>, 'judges' | 'generator' | 'redaction'>;
  root?: string;
  print?: (text: string) => void;
}

function whole(value: number | undefined, flag: string, minimum: number) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum))
    throw Error(`${flag} must be a whole number of at least ${minimum}.`);
  return value;
}

export async function generateCommand(command: GenerateCommand) {
  const print = command.print ?? console.log;
  const root = resolve(command.root ?? process.cwd());
  const variants = whole(command.variants, '--variants', 1) ?? 3;
  // --max-calls 0 prints the plan and stops, which is a dry run.
  const maxCalls = whole(command.maxCalls, '--max-calls', 0);
  // Fail on a missing generator before importing judges or reading seeds.
  const generator = resolveGenerator(command.project.generator, command.generator);
  const { judge } = await findJudge(command.judge, { root, pattern: command.project.judges });
  const criteria = plannedCriteria(judge, command.criteria);
  const caseFile = defaultCaseFile(judge.name, root);
  const out = resolve(root, command.out ?? caseFile);
  // Seeds default to the judge's own case file, wherever --out writes.
  const from = resolve(root, command.from ?? caseFile);
  if (!existsSync(from))
    throw Error(`No seeds: ${from} doesn't exist. Pass --from with saved recordings or a case file.`);
  const seeds = await loadSeeds(from, command.project.redaction);
  if (!seeds.length) throw Error(`No seeds in ${from}. Pass --from with saved recordings or a case file.`);
  const plan = { judge, seeds, criteria, variants };
  const calls = countGeneratorCalls(plan);
  print(
    `Generating for judge ${judge.name} with ${generator.provider}:${generator.model}: ${calls} model call${calls === 1 ? '' : 's'} ` +
      `(${seeds.length} seed${seeds.length === 1 ? '' : 's'} × ${criteria.length} criteri${criteria.length === 1 ? 'on' : 'a'}), ` +
      `${variants} variant${variants === 1 ? '' : 's'} each.`,
  );
  if (maxCalls === 0) {
    print('--max-calls 0: nothing was generated.');
    return [];
  }
  if (maxCalls !== undefined && calls > maxCalls)
    throw Error(`That is more than --max-calls ${maxCalls}. Use fewer seeds or criteria, or raise --max-calls.`);
  const model = createStructuredModel({
    provider: generator.provider,
    model: generator.model,
    baseURL: generator.baseURL,
    apiKey: generatorKey(generator),
    // One reply holds every variant, so give it longer than a judge's verdict.
    timeout: generator.timeout ?? 120000,
  });
  // Each call's cases are saved as they arrive, so an interrupted run keeps what it paid for.
  const added: JudgeCase[] = [];
  let skipped = 0;
  const report = () =>
    print(
      `Added ${added.length} unreviewed case${added.length === 1 ? '' : 's'} to ${out}` +
        (skipped ? ` (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped)` : '') +
        `. Review them with: circuit review --judge ${judge.name}`,
    );
  try {
    await generateCases(plan, model, generator, {
      async onBatch(batch, done, total) {
        const saved = await appendJudgeCases(out, batch);
        added.push(...saved);
        skipped += batch.length - saved.length;
        print(`  call ${done}/${total}: ${saved.length} new`);
      },
      onWarning: (message) => print(`  warning: ${message}`),
    });
  } finally {
    report();
  }
  return added;
}

/** The generator's key from the variable `apiKeyEnv` names. Unset falls back to the provider's own. */
function generatorKey(generator: GeneratorConfig) {
  if (!generator.apiKeyEnv) return undefined;
  const key = process.env[generator.apiKeyEnv];
  if (!key) throw Error(`generator.apiKeyEnv names ${generator.apiKeyEnv}, but it isn't set.`);
  return key;
}
