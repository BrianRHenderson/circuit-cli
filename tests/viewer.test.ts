import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeFlags } from '../src/cli-flags.js';
import { reportCommand } from '../src/commands/report.js';
import { parseReport } from '../src/report-reader.js';
import { renderReport } from '../src/viewer.js';
import { escaping, run, savedCase } from './support/saved-report.js';
import { sourceCliArgs } from './support/source-cli.js';

const render = (report: unknown) => renderReport('run.json', parseReport(report));
const trialsShown = (page: string) => page.match(/<summary>Trial \d+/g) ?? [];

describe('renderReport', () => {
  it('shows text from a report as text, wherever it is', async () => {
    const { left, plain, times } = await escaping(async (text) => {
      const report = run([await savedCase(['bad'], text)], { errors: [text] });
      const [item] = report.cases;
      const { evaluation } = item.report.trials[0].attempts[0].findings[0];
      evaluation.appeal = { status: 'upheld', original: { ...evaluation } };
      Object.assign(item, { message: text });
      item.report.configurationErrors = [{ message: text, blockedTrials: 1 }];
      const [attempt] = item.report.trials[0].attempts;
      const evidenceError = { code: text, path: text, reason: text, hint: text };
      attempt.findings[0].matcher = attempt.findings[0].evaluation.judge.name = text;
      Object.assign(attempt, { error: text, evidenceError, cleanupErrors: [text], artifacts: [text] });
      const saved = parseReport(report);
      saved.cases[0]!.disagreements = [{ path: text, message: text }];
      // Times differ between two runs.
      return renderReport(text, saved).replace(/[\d.]+ ms/g, 'n ms');
    });
    // Nothing is left of the text, and the markup is that of a harmless one.
    expect(left).toBe(plain);
    expect(times).toBeGreaterThan(20);
  });

  it('has no script and loads nothing', async () => {
    const page = render(run([await savedCase(['bad'])]));
    expect(page).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"`,
    );
    expect(page).not.toMatch(/<(script|link|img|iframe|form|base)\b|\bsrc=|url\(|@import|https?:/);
  });

  it('says when a model call that got no reply ended an attempt', async () => {
    const report = run([await savedCase(['bad', 'bad'])]);
    const [silent] = report.cases[0].report.trials[1].attempts;
    silent.failure = { stage: 'model-call', kind: 'rejected', status: 404, replies: 0 };
    const text = 'No reply to a model call: rejected with HTTP 404. Replies in this execution: 0.';
    const [, first, second] = render(report).split(/<summary>Trial \d+/);
    expect(first).not.toContain('No reply');
    expect(second).toContain(`<p class="text">${text}</p>`);
  });

  it('describes only the trials that did not pass, and counts the others', async () => {
    const payloads = Array.from({ length: 5 }, (_, index) => `payload-${index}-` + 'x'.repeat(5000));
    const passing = render(run([await savedCase(payloads)], { exitCode: 0 }));
    expect(passing).toContain('5 of 5 passed');
    expect(passing).not.toContain('payload-');
    expect(trialsShown(passing)).toEqual([]);

    const answers = payloads.map((payload, index) => (index === 2 ? 'bad ' + payload : payload));
    const failing = render(run([await savedCase(answers)]));
    expect(failing).toContain('4 of 5 passed, 1 failed');
    expect(trialsShown(failing)).toEqual(['<summary>Trial 3']);
    expect(new Set(failing.match(/payload-\d/g))).toEqual(new Set(['payload-2']));
    // The input and the output of one run. A copy of the report would have more.
    expect(failing.match(/payload-/g)).toHaveLength(2);
  });

  it('gives the result, the time and the errors of the run, also without a test', () => {
    const startedAt = '2026-12-23T04:30:05.602Z';
    const page = render(run([], { exitCode: 2, errors: ['No access'], startedAt, durationMs: 1500 }));
    expect(page).toContain('error, exit code 2');
    expect(page).toContain('2026-12-23 04:30:05 UTC');
    expect(page).toContain('<li class="text">No access</li>');
    expect(page).not.toContain('<table');
    expect(page).toContain('Review before sharing.');
    expect(render(run([], { exitCode: 2, errors: ['No access'] }))).toContain('<dt>Started</dt><dd>unknown</dd>');
  });

  it('says when nothing on the page explains the exit code, and what can cause that', async () => {
    const cases = [await savedCase(['good'])];
    expect(render(run(cases, { exitCode: 0 }))).not.toContain('explain exit code');
    for (const exitCode of [1, 2]) {
      const page = render(run(cases, { exitCode }));
      expect(page).toContain(`explain exit code ${exitCode}. The run may have been stopped early`);
      expect(page).toContain('or a baseline check failed');
    }
  });

  it('tells zero, unknown, partly known and nothing to measure apart', async () => {
    const report = run([await savedCase(['good'])], { exitCode: 0 });
    const numbers = (metrics: object) => {
      Object.assign(report.cases[0].report, { metrics });
      return Array.from(render(report).matchAll(/<td class="number">(.*?)<\/td>/g), (match) => match[1]);
    };
    const known = { executions: 1, median: 12.34, p95: 12.36, modelCalls: 2, toolCalls: 0 };
    expect(numbers({ ...known, tokens: null, partialTokens: 5, cost: 0, evaluator: { calls: 1, cost: null } })).toEqual(
      ['12.3 ms', '12.4 ms', '2', '0', '5 (partial)', '0', '?'],
    );
    expect(numbers({ ...known, median: 0.04, p95: 0 }).slice(0, 2)).toEqual(['0.04 ms', '0 ms']);
    expect(numbers({ executions: 0, median: null, evaluator: { calls: 0, cost: null } })).toEqual(Array(7).fill('-'));
  });

  it('keeps blocked, missing and retried trials apart, and what went wrong outside them', async () => {
    const fixture = JSON.parse(readFileSync(new URL('fixtures/report-v2.json', import.meta.url), 'utf8'));
    const page = render(fixture);
    expect(page).toContain('0 of 2 passed, 2 errors (2 blocked)');
    expect(page).toContain('explicit live adapter');
    expect(page).toContain('Blocked: the setup was refused');
    expect(page).toContain('The agent did not run');

    // A hook broke after the trial passed, one trial never ran, and another passed only on its last attempt.
    const report = run([await savedCase(['good']), await savedCase(['good', 'bad']), await savedCase(['bad', 'bad'])]);
    const [hook, missing, retried] = report.cases;
    Object.assign(hook, { verdict: 'error', message: 'afterEach broke' });
    missing.report.trials.pop();
    const [first, second] = retried.report.trials;
    first.attempts.push(...second.attempts);
    retried.report.trials.pop();
    const changed = render(report);
    expect(changed).toContain('<p class="text">afterEach broke</p>');
    expect(changed).toContain('1 of 2 passed, 1 never ran');
    expect(changed).toContain('Attempt 1 of 2');
    expect(changed).toContain('Attempt 2 of 2');
    expect(changed).toContain('The report contradicts itself: The verdict is');
  });

  it('names the event that a finding cites', async () => {
    const page = render(run([await savedCase(['bad'])]));
    expect(page).toContain('Cites event 4: plain');
    expect(page).toContain('<li value="4">tool.succeeded');
    expect(page).toContain('Evidence: event 4');
  });
});

describe('circuit report', () => {
  let dir: string;
  const path = (name: string) => join(dir, name);
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'circuit-report-'));
    writeFileSync(path('run.json'), JSON.stringify(run([await savedCase(['bad'])])));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const report = (...words: string[]) => {
    const { taken, rest } = takeFlags(words, reportCommand.flags);
    return reportCommand.run({ args: rest, flags: taken as never, project: {}, redaction: {} });
  };

  it('writes the page of a failed run and exits with 0, and with 2 for a bad report', { timeout: 30_000 }, () => {
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, sourceCliArgs('report', ...args), { cwd: dir, encoding: 'utf8' });
    const written = cli('run.json', '--out', 'pages/run.html');
    expect(written.stderr).toBe('');
    expect(written.status).toBe(0);
    expect(readFileSync(path('pages/run.html'), 'utf8')).toContain('<title>Circuit report: run.json</title>');
    writeFileSync(path('bad.json'), '{"version":9}');
    expect(cli('bad.json', '--out', 'bad.html')).toMatchObject({
      status: 2,
      stderr: expect.stringContaining('bad.json: Unsupported report version 9.'),
    });
  });

  it('replaces an older page, but only once the new one is ready', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    writeFileSync(path('page.html'), 'older');
    writeFileSync(path('bad.json'), 'not JSON');
    await expect(report(path('bad.json'), '--out', path('page.html'))).rejects.toThrow('bad.json: ');
    expect(readFileSync(path('page.html'), 'utf8')).toBe('older');
    await report(path('run.json'), '--out', path('page.html'));
    expect(readFileSync(path('page.html'), 'utf8')).toMatch(/^<!doctype html>/);
  });

  it('never writes over a report, also under another name', async () => {
    const before = readFileSync(path('run.json'), 'utf8');
    writeFileSync(path('other.json'), before);
    linkSync(path('run.json'), path('link.html'));
    mkdirSync(path('real'));
    mkdirSync(path('deep'));
    symlinkSync(path('real'), path('deep/link'), 'junction');
    const names = ['run.json', 'link.html', 'missing/../run.json'];
    // This goes up from `real`, except on Windows, which goes up before it follows links.
    if (process.platform !== 'win32') names.push('deep/link/../run.json');
    // One report, either of two, and one of the reports in a folder.
    for (const words of [['run.json'], ['run.json', 'other.json'], ['other.json', 'run.json'], ['']])
      for (const out of names) {
        const outcome = report(...words.map(path), '--out', dir + '/' + out).then(
          () => 'written',
          (error: Error) => error.message,
        );
        const refused = expect.stringMatching(/^--out would replace/);
        expect({ words, out, outcome: await outcome }).toEqual({ words, out, outcome: refused });
        expect(readFileSync(path('run.json'), 'utf8')).toBe(before);
      }
  });

  const page = async (...words: string[]) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await report(...words, '--out', path('page.html'));
    return readFileSync(path('page.html'), 'utf8');
  };

  it('compares two files in the order given, and takes a folder as a history', async () => {
    mkdirSync(path('runs'));
    for (const [file, day] of [
      ['b.json', 1],
      ['a.json', 2],
    ] as const)
      writeFileSync(path('runs/' + file), JSON.stringify(run([], { startedAt: `2026-12-0${day}T00:00:00Z` })));
    writeFileSync(path('runs/notes.txt'), 'not a report');
    const [a, b] = [path('runs/a.json'), path('runs/b.json')];
    expect(await page(a, b)).toContain(`<th scope="col">Before: ${a}</th><th scope="col">After: ${b}</th>`);
    expect(await page(a, b, '--experiment', 'seed,mode')).toContain('Changed on purpose: seed, mode.');
    await expect(page(a, b, '--experiment', 'sed')).rejects.toThrow('Unknown experiment variable "sed"');
    const history = await page(path('runs'), '--experiment', 'seed');
    expect(history).toContain('<title>Circuit history: runs</title>');
    expect(history).toContain('Changed on purpose: seed.');
    expect(history.match(/[ab]\.json(?=<)/g)).toEqual(['b.json', 'a.json']);
  });

  it('leaves out the folders in a folder, but not a link to a report', async () => {
    mkdirSync(path('runs/old.json'), { recursive: true });
    writeFileSync(path('runs/a.json'), JSON.stringify(run([])));
    // Only an administrator can make this link on Windows.
    const linked = process.platform !== 'win32';
    if (linked) symlinkSync(path('run.json'), path('runs/link.json'));
    const history = await page(path('runs'));
    expect(history).toContain('a.json');
    expect(history).not.toContain('old.json');
    expect(history.includes('link.json')).toBe(linked);
  });

  // Windows has no such pipes, and goes up before it follows a link.
  describe.skipIf(process.platform === 'win32')('except on Windows', () => {
    it('refuses a folder with a pipe, which could wait forever', async () => {
      mkdirSync(path('runs'));
      execFileSync('mkfifo', [path('pipe')]);
      symlinkSync(path('pipe'), path('runs/a.json'));
      await expect(page(path('runs'))).rejects.toThrow("runs/a.json isn't a regular file.");
    });

    it('reads the reports of the folder that a path with a link leads to', async () => {
      mkdirSync(path('real'));
      mkdirSync(path('deep'));
      symlinkSync(path('real'), path('deep/link'));
      // The folder is `dir`, and not `deep`, which has a report with the same name.
      writeFileSync(path('deep/run.json'), JSON.stringify(run([], { exitCode: 0 })));
      expect(await page(dir + '/deep/link/..')).toBe(await page(dir));
    });
  });

  it('refuses a folder as a whole when one report is wrong, and one without reports', async () => {
    mkdirSync(path('runs'));
    await expect(report(path('runs'), '--out', path('page.html'))).rejects.toThrow('No JSON reports in ');
    writeFileSync(path('runs/a.json'), JSON.stringify(run([])));
    writeFileSync(path('runs/b.json'), '{"version":9}');
    await expect(report(path('runs'), '--out', path('page.html'))).rejects.toThrow(
      'b.json: Unsupported report version',
    );
    await expect(report(path('runs'), '--out', path('runs/b.json'))).rejects.toThrow('--out would replace the report');
    expect(existsSync(path('page.html'))).toBe(false);
  });

  it.each([
    [['--out', 'x.html'], 'Specify one JSON report'],
    [['a.json', 'b.json', 'c.json', '--out', 'x.html'], 'Specify one JSON report, two to compare, or a folder'],
    [['a.json', 'b.json', 'c.json', '--out', 'x.html'], 'For more than two, name their folder.'],
    [['a.json'], 'Add --out <path>'],
    [['a.json', '--experiment', 'seed', '--out', 'x.html'], '--experiment needs two reports, or a folder'],
    [['a.json', './a.json', '--out', 'x.html'], 'Both reports are the same file: a.json.'],
    [['src', 'a.json', '--out', 'x.html'], 'src is a folder. Name two report files, or only the folder.'],
    [['a.json', 'src', '--out', 'x.html'], 'src is a folder.'],
    [['src', 'src', '--out', 'x.html'], 'src is a folder.'],
    // The folder that this runs in has a package.json, which isn't a report. These are refused before it is read.
    [['.', '--experiment', 'sed', '--out', 'x.html'], 'Unknown experiment variable "sed"'],
    [['.', '--out', 'new.json'], "--out can't end in .json for a folder."],
  ])('refuses %j', async (words, message) => {
    await expect(report(...words)).rejects.toThrow(message);
  });
});
