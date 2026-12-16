// test.judge: checks a judge against saved outputs whose correct verdict a person confirmed.
// Each reviewed case becomes a Circuit test, so judge tests share retries, budgets, redaction and
// reports with every other test. Unreviewed cases show as skipped.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { afterAll, describe, test as vitest } from 'vitest';
import { calibrationReportFromRows, serializeCalibrationReport, type CalibrationResultRow } from './calibration.js';
import { evaluate, isBudgetBlockedFinding, type EvaluationFinding } from './evaluation.js';
import { caseRecord, caseRequirement, defaultCaseFile, readJudgeCases, type JudgeCase } from './judge-cases.js';
import { appealEffects, evaluatorForMode, requirementForMode, type AnyJudge, type AppealMode } from './judge-modes.js';
import { assertionScope, InconclusiveError, type Finding } from './matchers.js';
import { redactRecord, type Redaction } from './redaction.js';
import { fingerprint, snapshot } from './records.js';
import type { TrialEnvironment } from './trials.js';

export interface JudgeTestOptions {
  /** The case file. Default `judges/<name>/cases.jsonl` under the working directory. */
  cases?: string;
  /** Times each case is judged, to catch verdicts that change between runs. Default 1. */
  repeats?: number;
  /**
   * Share of repeats that must give the expected verdict, from 0 to 1. Default 1. A critical case
   * fails on any false pass whatever this is.
   */
  minAgreement?: number;
  /** Write a calibration report here after the cases run, for `compareCalibrationReports`. */
  calibrationReport?: string;
  /**
   * Which judge to test. `pipeline` (the default) runs the judge with appeals at its sample rates,
   * as tests run it. `off` tests the first judge alone. `only` tests the appeals judge alone.
   */
  appeal?: AppealMode;
  /** Names the judge version in the calibration report. Default: the judge's name and a hash of its prompt and models. */
  evaluatorVersion?: string;
}

/** The parts of a Circuit test that judge tests need. index.ts supplies them. */
export interface JudgeTestHost {
  /** Registers one Circuit test. */
  test(
    name: string,
    options: { caseId: string; fixture: unknown; timeout?: number },
    callback: (context: TrialEnvironment) => Promise<void>,
  ): void;
  /** False when the run or suite sets `evaluation: false`; then every case is skipped. */
  evaluationEnabled: boolean;
}

class JudgeDisagreement extends Error {
  override name = 'AssertionError';
}

/** Whether a case's verdicts meet its expectation. Pure, so the rule is easy to test. */
export function judgeAgreement(
  verdicts: readonly EvaluationFinding['verdict'][],
  expected: EvaluationFinding['verdict'],
  critical: boolean,
  minAgreement: number,
) {
  const agreement = verdicts.filter((verdict) => verdict === expected).length / verdicts.length;
  const criticalFalsePass = critical && expected === 'fail' && verdicts.includes('pass');
  return { agreement, criticalFalsePass, pass: agreement >= minAgreement && !criticalFalsePass };
}

function checkOptions(options: JudgeTestOptions) {
  const repeats = options.repeats ?? 1;
  const minAgreement = options.minAgreement ?? 1;
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw Error('repeats must be a positive whole number.');
  if (!(minAgreement >= 0 && minAgreement <= 1)) throw Error('minAgreement must be from 0 to 1.');
  return { repeats, minAgreement };
}

export function registerJudgeTests(host: JudgeTestHost, judge: AnyJudge, options: JudgeTestOptions = {}) {
  if (typeof judge?.evaluate !== 'function' || typeof judge.name !== 'string' || !judge.rubric)
    throw Error('test.judge needs a judge from defineJudge.');
  const { repeats, minAgreement } = checkOptions(options);
  const mode = options.appeal ?? 'pipeline';
  const evaluator = evaluatorForMode(judge, mode);
  const caseFile = resolve(options.cases ?? defaultCaseFile(judge.name));
  const cases = readJudgeCases(caseFile);
  if (!cases.length)
    throw Error(
      `Judge ${judge.name} has no cases in ${caseFile}. Add some, or run circuit generate --judge ${judge.name}.`,
    );
  const rows = new Map<string, CalibrationResultRow>();
  // afterAll runs outside the test's assertion scope, so the policy is kept from the cases.
  let reportRedaction: Redaction | undefined;
  const group = mode === 'pipeline' ? `judge ${judge.name}` : `judge ${judge.name} (appeal: ${mode})`;
  describe(group, () => {
    for (const item of cases) {
      if (!item.reviewed || !host.evaluationEnabled) {
        vitest.skip(item.reviewed ? item.id : `${item.id} (unreviewed)`, () => {});
        continue;
      }
      host.test(item.id, { caseId: `${group} ${item.id}`, fixture: item }, async (env) => {
        const requirement = requirementForMode(caseRequirement(judge, item), mode);
        const record = await caseRecord(item, caseFile);
        const scope = assertionScope.getStore();
        reportRedaction = scope?.redaction;
        const outcomes = await Promise.all(
          Array.from({ length: repeats }, () =>
            evaluate(record, requirement, evaluator, scope?.redaction, {
              task: item.task,
              budget: scope?.runBudget,
              appeals: scope?.appeals,
            }).then(
              (finding) => ({ finding }),
              (error: unknown) => ({ error }),
            ),
          ),
        );
        // A budget-blocked repeat never reached the judge, so its placeholder verdict isn't counted.
        const blocked = outcomes.flatMap((outcome) =>
          'finding' in outcome && isBudgetBlockedFinding(outcome.finding) ? [outcome.finding] : [],
        );
        const findings = outcomes.flatMap((outcome) =>
          'finding' in outcome && !isBudgetBlockedFinding(outcome.finding) ? [outcome.finding] : [],
        );
        rows.set(item.id, {
          caseId: item.id,
          criterion: requirement.criterion,
          requirementHash: fingerprint(requirement),
          recordingHash: fingerprint(record),
          expected: item.expected,
          critical: !!requirement.critical,
          results: outcomes.map((outcome) =>
            'finding' in outcome && !isBudgetBlockedFinding(outcome.finding) ? outcome.finding.verdict : 'error',
          ),
          evaluatorMetadata: findings.map((finding) => finding.evaluator),
        });
        for (const finding of findings) publish(env, scope?.redaction, item, finding);
        for (const finding of blocked) publish(env, scope?.redaction, item, finding, 'inconclusive');
        const failure = outcomes.find((outcome) => 'error' in outcome);
        if (failure && 'error' in failure) throw failure.error;
        if (blocked.length)
          throw new InconclusiveError(
            `Judge ${judge.name} wasn't called for ${blocked.length} of ${repeats} repeats of case ${item.id}: ${blocked[0]!.explanation}`,
          );
        const verdicts = findings.map((finding) => finding.verdict);
        const result = judgeAgreement(verdicts, item.expected, !!requirement.critical, minAgreement);
        if (result.pass) return;
        const effects = appealEffects(findings, item.expected);
        throw new JudgeDisagreement(
          `Judge ${judge.name}${mode === 'pipeline' ? '' : ` (appeal: ${mode})`} gave ${verdicts.join(', ')} for case ${item.id}; expected ${item.expected}.` +
            (result.criticalFalsePass
              ? ' This critical case got a false pass.'
              : ` Agreement ${round(result.agreement)}, needs ${minAgreement}.`) +
            (effects.fixed || effects.broke
              ? ` Appeals fixed ${effects.fixed} and broke ${effects.broke} of these verdicts.`
              : ''),
        );
      });
    }
    if (options.calibrationReport) {
      const target = resolve(options.calibrationReport);
      afterAll(async () => {
        if (!rows.size) return;
        const ordered = cases.flatMap((item) => (rows.has(item.id) ? [rows.get(item.id)!] : []));
        const version = options.evaluatorVersion ?? defaultVersion(judge, ordered, mode);
        const report = calibrationReportFromRows(ordered, version, reportRedaction);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, serializeCalibrationReport(report), 'utf8');
      });
    }
  });
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function defaultVersion(judge: AnyJudge, rows: readonly CalibrationResultRow[], mode: AppealMode) {
  const models = [...new Set(rows.flatMap((row) => row.evaluatorMetadata.map((m) => `${m.provider}/${m.model}`)))];
  const hash = fingerprint({ instructions: judge.instructions ?? null, rubric: judge.rubric, models });
  const label = mode === 'pipeline' ? judge.name : `${judge.name} appeal:${mode}`;
  return `${label} ${models.join(', ') || 'unknown'} ${hash.slice(0, 12)}`;
}

/** Adds one verdict to the test's findings, the way a matcher would, so reports count its cost. */
function publish(
  env: TrialEnvironment,
  redaction: Parameters<typeof redactRecord>[1],
  item: JudgeCase,
  finding: EvaluationFinding,
  verdict: Finding['verdict'] = finding.verdict === item.expected ? 'pass' : 'fail',
) {
  env.findings.push(
    snapshot(
      redactRecord(
        {
          matcher: 'judge',
          negated: false,
          verdict,
          expected: item.expected,
          actual: finding.verdict,
          explanation: finding.explanation,
          evidenceIds: finding.evidence.map((ref) => ref.eventId),
          durationMs: 0,
          evaluation: finding,
        },
        redaction,
      ) as Finding,
    ),
  );
}
