// Finds the project's judges for the CLI: imports each `*.judge.ts` file and indexes the judges it
// exports by name. Judges can't live in circuit.config.ts, because the config reaches test workers
// as JSON and a judge holds a model client.
import { relative, resolve } from 'node:path';
import { glob } from 'tinyglobby';
import { createServer } from 'vite';
import type { AnyJudge } from './judge-modes.js';

/** Where judges live when circuit.config.ts doesn't say. */
export const defaultJudgePattern = 'judges/**/*.judge.ts';

export interface FoundJudge {
  judge: AnyJudge;
  /** The file that exports it, relative to the project root. */
  file: string;
}

/**
 * A judge from defineJudge. Checked by shape rather than identity, because a judge file may load a
 * different copy of Circuit than the CLI does.
 */
export function isJudge(value: unknown): value is AnyJudge {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AnyJudge>;
  return (
    typeof candidate.name === 'string' &&
    typeof candidate.evaluate === 'function' &&
    !!candidate.rubric &&
    typeof candidate.rubric === 'object'
  );
}

export type ModuleLoader = (file: string) => Promise<Record<string, unknown>>;

/**
 * Loads TypeScript modules through one Vite server, so a judge two files share is one object and
 * isn't reported as a duplicate.
 */
async function withViteLoader<T>(root: string, work: (load: ModuleLoader) => Promise<T>): Promise<T> {
  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    return await work((file) => server.ssrLoadModule(file));
  } finally {
    await server.close();
  }
}

/** Imports every judge file under `root` and indexes the judges by name. Two with one name is an error. */
export async function discoverJudges(
  options: { root?: string; pattern?: string | readonly string[]; load?: ModuleLoader } = {},
): Promise<Map<string, FoundJudge>> {
  const root = resolve(options.root ?? process.cwd());
  const patterns = [options.pattern ?? defaultJudgePattern].flat();
  // tinyglobby returns forward slashes; resolve() gives the platform's own form.
  const files = (await glob(patterns, { cwd: root, absolute: true, ignore: ['**/node_modules/**'] }))
    .map((file) => resolve(file))
    .sort();
  if (options.load) return indexJudges(root, files, options.load);
  return withViteLoader(root, (load) => indexJudges(root, files, load));
}

async function indexJudges(root: string, files: readonly string[], load: ModuleLoader) {
  const found = new Map<string, FoundJudge>();
  for (const path of files) {
    const file = relative(root, path).replaceAll('\\', '/');
    let exports: Record<string, unknown>;
    try {
      exports = await load(path);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw Error(`Could not load judges from ${file}: ${reason}`, { cause: error });
    }
    for (const judge of new Set(Object.values(exports).filter(isJudge))) {
      const other = found.get(judge.name);
      if (other && other.judge !== judge)
        throw Error(`Two judges are named ${judge.name}: in ${other.file} and ${file}. Judge names must be unique.`);
      found.set(judge.name, { judge, file });
    }
  }
  return found;
}

/** Finds one judge by name, with an error that lists the judges there are. */
export async function findJudge(
  name: string,
  options: Parameters<typeof discoverJudges>[0] = {},
): Promise<FoundJudge> {
  const judges = await discoverJudges(options);
  const match = judges.get(name);
  if (match) return match;
  const pattern = [options.pattern ?? defaultJudgePattern].flat().join(', ');
  const known = [...judges.keys()].sort();
  throw Error(
    `No judge named ${name} in ${pattern}.` +
      (known.length ? ` Found: ${known.join(', ')}.` : ' No judges found; set judges in circuit.config.ts to look elsewhere.'),
  );
}
