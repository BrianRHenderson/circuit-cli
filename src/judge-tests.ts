// test.judge: checks a judge against saved outputs whose correct verdict a person confirmed.
// Each reviewed case becomes a Circuit test, so judge tests share retries, budgets, redaction and
// reports with every other test. Unreviewed cases show as skipped. The rules for one case live in
// judge-case-run.ts; this module registers.
import { resolve } from 'node:path';
import { checkConcurrency, DEFAULT_JUDGE_CONCURRENCY } from './concurrency.js';
import { withTask, type EvaluationFinding } from './evaluation.js';
import { blockedMessage, disagreementMessage, judgeAgreement, judgeCase, unusableMessage } from './judge-case-run.js';
import {
  caseRecordHash,
  caseRecord,
  caseRequirement,
  defaultCaseFile,
  readJudgeCases,
  type JudgeCase,
} from './judge-cases.js';
import { looksLikeJudge, type AnyJudge } from './judge-shape.js';
import { assertionScope, InconclusiveError, type Finding } from './matchers.js';
import { redactRecord, type Redaction } from './redaction.js';
import { fingerprint, snapshot } from './records.js';
import type { TrialEnvironment } from './trials.js';

export interface JudgeTestOptions {
  /** The case file. Default `judges/<name>/cases.jsonl` under the working directory. */
  cases?: string;
  /**
   * Times each case is judged, to catch verdicts that change between runs. Default 1. Judge tests
   * always run one trial, so `trials` and `minPassRate` don't apply; this is the knob.
   */
  repeats?: number;
  /**
   * Share of repeats that must give the expected verdict, from 0 to 1. Default 1. A critical case
   * fails on any false pass whatever this is.
   */
  minAgreement?: number;
  /** How many repeats of a case are judged at once. Default 4. */
  concurrency?: number;
  /** Omit the reviewed-case check. An entirely skipped run still exits with code 2. Default false. */
  allowUnreviewed?: boolean;
}

/** The parts of a Circuit test that judge tests need. index.ts supplies them. */
export interface JudgeTestHost {
  /** Registers one Circuit test that runs a single trial, whatever the config says. */
  test(
    name: string,
    options: { caseId: string; fixture: unknown; fixtureError?: Error },
    callback: (context: TrialEnvironment) => Promise<void>,
  ): void;
  /** Registers a test that shows as skipped. */
  skip(name: string): void;
  /** Groups the tests that `define` registers under one name. */
  group(name: string, define: () => void): void;
  /** False when the run or suite sets `evaluation: false`; then every case is skipped. */
  evaluationEnabled: boolean;
}

/** A failed check, not a broken one: the test fails instead of being an error. */
class JudgeTestFailure extends Error {
  override name = 'AssertionError';
}

function checkOptions(options: JudgeTestOptions) {
  const repeats = options.repeats ?? 1;
  const minAgreement = options.minAgreement ?? 1;
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw Error('repeats must be a positive whole number.');
  if (!(minAgreement >= 0 && minAgreement <= 1)) throw Error('minAgreement must be from 0 to 1.');
  const concurrency = checkConcurrency(options.concurrency ?? DEFAULT_JUDGE_CONCURRENCY);
  return { repeats, minAgreement, concurrency };
}

export function registerJudgeTests(host: JudgeTestHost, judge: AnyJudge, options: JudgeTestOptions = {}) {
  if (!looksLikeJudge(judge)) throw Error('test.judge needs a judge from defineJudge.');
  const { repeats, minAgreement, concurrency } = checkOptions(options);
  const caseFile = resolve(options.cases ?? defaultCaseFile(judge.name));
  const cases = readJudgeCases(caseFile);
  if (!cases.length)
    throw Error(
      `Judge ${judge.name} has no cases in ${caseFile}. Add one JSON object per line: https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#case-files`,
    );
  const group = `judge ${judge.name}`;
  host.group(group, () => {
    // Other passing tests could mask a judge that nobody has checked. The test
    // stays once a case is reviewed, so --rerun finds it again.
    const reviewed = cases.filter((item) => item.reviewed).length;
    if (host.evaluationEnabled && !options.allowUnreviewed)
      host.test('has a reviewed case', { caseId: `${group} has a reviewed case`, fixture: null }, async () => {
        if (reviewed) return;
        throw new JudgeTestFailure(
          `Judge ${judge.name}: 0 of ${cases.length} cases reviewed in ${caseFile}. Check each expected verdict and set "reviewed": true, or pass allowUnreviewed: true for now.`,
        );
      });
    for (const item of cases) {
      if (!item.reviewed || !host.evaluationEnabled) {
        host.skip(item.reviewed ? item.id : `${item.id} (unreviewed)`);
        continue;
      }
      let recordHash: string | undefined;
      try {
        recordHash = caseRecordHash(item, caseFile);
      } catch (error) {
        // Keep registration intact for skips, filters and unrelated tests in the same file.
        const fixtureError = error instanceof Error ? error : Error(String(error));
        host.test(item.id, { caseId: group + ' ' + item.id, fixture: null, fixtureError }, async () => {
          throw fixtureError;
        });
        continue;
      }
      host.test(
        item.id,
        { caseId: `${group} ${item.id}`, fixture: recordHash ? { item, recordHash } : item },
        async (env) => {
          const requirement = caseRequirement(judge, item);
          const record = await caseRecord(item, caseFile);
          if (recordHash && fingerprint(record) !== recordHash)
            throw Error('Judge case record changed after registration: ' + item.id);
          const scope = assertionScope.getStore();
          const run = await judgeCase(record, requirement, judge, repeats, {
            task: item.task,
            budget: scope?.runBudget,
            signal: scope?.signal,
            redaction: scope?.redaction,
            concurrency,
          });
          for (const finding of run.findings) publish(env, scope?.redaction, item, finding);
          for (const finding of [...run.blocked, ...run.unusable])
            publish(env, scope?.redaction, item, finding, 'inconclusive');
          if (run.errors.length) throw run.errors[0];
          if (run.unusable.length) throw Error(unusableMessage(judge.name, item.id, run));
          if (run.blocked.length) throw new InconclusiveError(blockedMessage(judge.name, item.id, run));
          const verdicts = run.findings.map((finding) => finding.verdict);
          const result = judgeAgreement(verdicts, item.expected, !!requirement.critical, minAgreement);
          if (result.pass) return;
          throw new JudgeTestFailure(
            disagreementMessage({
              judge: judge.name,
              caseId: item.id,
              expected: item.expected,
              findings: run.findings,
              minAgreement,
              result,
            }),
          );
        },
      );
    }
  });
}

/** Adds one verdict to the test's findings, the way a matcher would, so reports count its cost. */
function publish(
  env: TrialEnvironment,
  redaction: Redaction | undefined,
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
          evaluation: withTask(finding, item.task, redaction),
        },
        redaction,
      ) as Finding,
    ),
  );
}
