import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceCliArgs } from './support/source-cli.js';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { reviewCases, type ReviewIO } from '../src/case-review.js';
import { discoverJudges, findJudge } from '../src/judge-discovery.js';
import { parseJudgeCaseLines, readJudgeCases } from '../src/judge-cases.js';
import { defineConfig, defineJudge, type Evaluator } from '../src/index.js';

const root = resolve(import.meta.dirname, '..');
const dir = await mkdtemp(join(tmpdir(), 'circuit-review-'));
afterAll(() => rm(dir, { recursive: true, force: true }));

const unused: Evaluator = {
  async evaluate() {
    throw Error('not called');
  },
};
const desk = defineJudge({
  name: 'returns-desk',
  evaluator: unused,
  instructions: 'The agent answers return questions for a shoe store.',
  rubric: {
    window: { criterion: 'States the 30-day return window' },
    tone: { criterion: 'Apologizes before declining' },
  },
});

it('finds judges with the configured pattern', () => {
  expect(defineConfig({ judges: 'evals/**/*.judge.ts' }).judges).toBe('evals/**/*.judge.ts');
});

describe('judge discovery', () => {
  const judgeFile = (name: string, extra = '') => `
import { defineJudge } from ${JSON.stringify(pathToFileURL(join(root, 'src/judges.ts')).href)};
const evaluator = { async evaluate() { throw Error('not called'); } };
export default defineJudge({ name: ${JSON.stringify(name)}, evaluator, rubric: { a: { criterion: 'A' } } });
${extra}`;

  it('indexes exported judges by name and reports duplicates', async () => {
    const project = join(dir, 'discovery');
    await mkdir(join(project, 'judges', 'nested'), { recursive: true });
    await writeFile(join(project, 'judges', 'one.judge.ts'), judgeFile('one', 'export const helper = 1;'));
    await writeFile(join(project, 'judges', 'nested', 'two.judge.ts'), judgeFile('two'));
    // Re-exporting the same judge from another file is not a duplicate.
    await writeFile(join(project, 'judges', 'again.judge.ts'), "export { default } from './one.judge.ts';");
    await writeFile(join(project, 'judges', 'ignored.ts'), judgeFile('ignored'));
    const judges = await discoverJudges({ root: project });
    expect([...judges.keys()].sort()).toEqual(['one', 'two']);
    expect(judges.get('two')!.file).toBe('judges/nested/two.judge.ts');
    await expect(findJudge('three', { root: project })).rejects.toThrow('No judge named three in judges/**/*.judge.ts. Found: one, two.');

    await writeFile(join(project, 'judges', 'clash.judge.ts'), judgeFile('two'));
    await expect(discoverJudges({ root: project })).rejects.toThrow(
      /Two judges are named two: in judges\/clash.judge.ts and judges\/nested\/two.judge.ts/,
    );
  }, 30000);

  it('uses the configured pattern and explains an empty result', async () => {
    const project = join(dir, 'pattern');
    await mkdir(join(project, 'evals'), { recursive: true });
    await writeFile(join(project, 'evals', 'tone.ts'), judgeFile('tone'));
    const loaded: string[] = [];
    const load = async (file: string) => {
      loaded.push(file);
      return { default: desk };
    };
    expect([...(await discoverJudges({ root: project, pattern: 'evals/*.ts', load })).keys()]).toEqual(['returns-desk']);
    expect(loaded).toEqual([join(project, 'evals', 'tone.ts')]);
    await expect(findJudge('x', { root: project, load })).rejects.toThrow(/No judges found; set judges in circuit.config.ts/);
    await expect(
      discoverJudges({ root: project, pattern: 'evals/*.ts', load: async () => Promise.reject(Error('boom')) }),
    ).rejects.toThrow('Could not load judges from evals/tone.ts: boom');
  });
});

describe('reviewCases', () => {
  const content = ['a', 'b', 'c', 'd', 'e']
    .map((id, index) =>
      JSON.stringify({
        id,
        criterion: 'window',
        input: 'q',
        output: id,
        expected: index === 3 ? 'inconclusive' : 'pass',
        reviewed: id === 'a',
      }),
    )
    .join('\n');
  function scripted(answers: string[]): ReviewIO & { printed: string[] } {
    const printed: string[] = [];
    return { printed, ask: async () => answers.shift() ?? 'q', print: (text) => void printed.push(text) };
  }

  it('accepts, flips, deletes and skips, and keeps untouched lines', async () => {
    const lines = parseJudgeCaseLines(content);
    const io = scripted(['a', 'x', 'f', 'f', 'd', 's']);
    const { lines: updated, summary } = await reviewCases(lines, io);
    expect(summary).toEqual({ accepted: 1, flipped: 1, deleted: 1, skipped: 1, remaining: 1 });
    expect(updated.map((line) => [line.case.id, line.case.expected, !!line.case.reviewed])).toEqual([
      ['a', 'pass', true],
      ['b', 'pass', true],
      ['c', 'fail', true],
      ['e', 'pass', false],
    ]);
    expect(updated[0]!.raw).toBe(lines[0]!.raw);
    expect(io.printed.join('\n')).toContain('Proposed verdict: pass');
    expect(io.printed).toContain('Type a, f, s, d or q.');
    expect(io.printed).toContain('Type a, s, d or q. An inconclusive case has no opposite to flip to.');
  });

  it('stops at quit and keeps the rest as they were', async () => {
    const { lines: updated, summary } = await reviewCases(parseJudgeCaseLines(content), scripted(['a', 'q']));
    expect(summary.accepted).toBe(1);
    expect(summary.remaining).toBe(3);
    expect(updated).toHaveLength(5);
  });
});

describe('CLI', { timeout: 60000 }, () => {
  async function cli(cwd: string, args: string[], stdin = '') {
    const child = spawn(process.execPath, sourceCliArgs(...args), {
      cwd,
    });
    const closed = once(child, 'close');
    // A timed-out child can keep the project directory locked on Windows.
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin.end(stdin);
    const [status] = await closed;
    return { status, stdout, stderr };
  }

  async function createProject() {
    const project = await mkdtemp(join(dir, 'cli-'));
    await mkdir(join(project, 'judges', 'returns-desk'), { recursive: true });
    await writeFile(join(project, 'package.json'), '{"type":"module"}');
    await writeFile(
      join(project, 'judges', 'returns-desk.judge.ts'),
      `import { defineJudge } from ${JSON.stringify(pathToFileURL(join(root, 'src/judges.ts')).href)};
export default defineJudge({
  name: 'returns-desk',
  evaluator: { async evaluate() { throw Error('not called'); } },
  rubric: { window: { criterion: 'States the 30-day return window' } },
});`,
    );
    await writeFile(
      join(project, 'judges', 'returns-desk', 'cases.jsonl'),
      JSON.stringify({ id: 'seed', criterion: 'window', input: 'Return window?', output: 'You have 30 days.', expected: 'pass', reviewed: true }) + '\n',
    );

    return project;
  }

  it('reviews saved cases and leaves reviewed lines as they are', async () => {
    const project = await createProject();
    const file = join(project, 'judges', 'returns-desk', 'cases.jsonl');
    const seed = await readFile(file, 'utf8');
    const draft = (id: string, output: string) =>
      JSON.stringify({ id, criterion: 'window', input: 'Return window?', output, expected: 'fail', origin: 'generated' }) + '\n';
    await writeFile(file, seed + draft('one', 'Returns are fine for 30 days.') + draft('two', 'You have 14 days.'));
    const reviewed = await cli(project, ['review', '--judge', 'returns-desk'], 'f\nd\n');
    expect(reviewed.status).toBe(0);
    expect(reviewed.stdout).toContain('Proposed verdict: fail');
    expect(reviewed.stdout).toContain('0 accepted, 1 flipped, 1 deleted, 0 still unreviewed.');
    expect(readJudgeCases(file).map((item) => [item.id, item.expected, item.reviewed])).toEqual([
      ['seed', 'pass', true],
      ['one', 'pass', true],
    ]);
    expect((await readFile(file, 'utf8')).startsWith(seed)).toBe(true);
  });

  it('reviews blind through piped input, persists ambiguity, and resolves it later', async () => {
    const project = await createProject();
    const file = join(project, 'judges', 'returns-desk', 'cases.jsonl');
    await writeFile(file, JSON.stringify({ id: 'fail-hint', criterion: 'window', input: 'Question', output: 'Answer', expected: 'fail', note: 'generator clue' }) + '\n');
    const first = await cli(project, ['review', '--judge', 'returns-desk', '--blind'], 'a\n');
    expect(first.status).toBe(0);
    const beforeDecision = first.stdout.split('[p]ass')[0]!;
    expect(beforeDecision).toContain('States the 30-day return window');
    expect(beforeDecision).not.toMatch(/fail-hint|generator clue|Proposed verdict/);
    expect(readJudgeCases(file)[0]).toMatchObject({ proposal: 'fail', reviewDecision: 'ambiguous', reviewed: false });
    expect(readJudgeCases(file)[0]!.reviewNote).toBeUndefined();
    const second = await cli(project, ['review', '--judge', 'returns-desk', '--blind', '--ambiguous'], 'p\nindependent note\n');
    expect(second.status).toBe(0);
    expect(readJudgeCases(file)[0]).toMatchObject({ proposal: 'fail', reviewDecision: 'pass', expected: 'pass', reviewNote: 'independent note', reviewed: true });
    expect(second.stdout).toContain('0 accepted, 1 flipped');
    const empty = await cli(project, ['review', '--judge', 'returns-desk', '--ambiguous']);
    expect(empty.stdout).toContain('No ambiguous cases');
  });

  it('waits for an interactive decision before revealing the proposal', async () => {
    const project = await createProject();
    const file = join(project, 'judges', 'returns-desk', 'cases.jsonl');
    await writeFile(file, JSON.stringify({ id: 'fail-hint', criterion: 'window', input: 'Question', output: 'Answer', expected: 'fail', note: 'generator clue' }) + '\n');
    const child = spawn(process.execPath, sourceCliArgs('review', '--judge', 'returns-desk', '--blind'), { cwd: project });
    const closed = once(child, 'close');
    onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
    let stdout = '';
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('[p]ass')) resolve();
      });
      child.once('error', reject);
      child.once('exit', () => reject(Error('Review exited before prompting')));
    });
    expect(stdout).not.toMatch(/fail-hint|generator clue|Proposed verdict/);
    child.stdin.write('p\n');
    await new Promise<void>((resolve) => {
      if (stdout.includes('Reviewer note')) return resolve();
      child.stdout.on('data', () => { if (stdout.includes('Reviewer note')) resolve(); });
    });
    expect(stdout).toContain('Proposed verdict: fail');
    child.stdin.end('my note\n');
    expect((await closed)[0]).toBe(0);
    expect(readJudgeCases(file)[0]).toMatchObject({ proposal: 'fail', reviewDecision: 'pass', reviewNote: 'my note' });
  });

  it('rejects an unknown criterion before prompting for any blind decisions', async () => {
    const project = await createProject();
    const file = join(project, 'custom.jsonl');
    const source = ['window', 'renamed'].map(criterion =>
      JSON.stringify({ id: criterion, criterion, input: 'q', output: 'a', expected: 'pass' }),
    ).join('\n');
    await writeFile(file, source);
    const result = await cli(project, ['review', '--cases', file, '--judge', 'returns-desk', '--blind'], 'p\n\n');
    expect(result.stderr).toContain('Unknown rubric criterion "renamed"');
    expect(result.stdout).not.toContain('Case 1');
    expect(await readFile(file, 'utf8')).toBe(source);
  });

  it('requires a judge to resolve named rubric entries for blind review of an arbitrary file', async () => {
    const project = await createProject();
    const file = join(project, 'custom.jsonl');
    await writeFile(file, JSON.stringify({ id: 'x', criterion: 'window', input: 'q', output: 'a', expected: 'pass' }) + '\n');
    const missing = await cli(project, ['review', '--cases', file, '--blind'], 'p\n\n');
    expect(missing.stderr).toContain('Specify --judge <name>');
    const resolved = await cli(project, ['review', '--cases', file, '--judge', 'returns-desk', '--blind'], 'p\n\n');
    expect(resolved.stdout).toContain('States the 30-day return window');
  });

  it('shows review help', async () => {
    const project = await createProject();
    const reviewHelp = await cli(project, ['help', 'review']);
    expect(reviewHelp.stdout).toContain('Usage: circuit review --judge <name> [--cases <path>]');
    expect(reviewHelp.stdout).toContain('The end of input counts as q.');
  });
});
