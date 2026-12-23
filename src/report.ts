// The `circuit-cli/report` entry point. Only a list of exports, for tools that run after the tests, so
// nothing here may load Vitest. tests/exports.test.ts holds the list.
export type { Finding, Verdict } from './matchers.js';
export type { Execution } from './records.js';
export {
  experimentVariables,
  pairReports,
  runConditions,
  type CasePair,
  type ComparedField,
  type ConditionSummary,
  type ExperimentVariable,
  type Fingerprints,
  type PairingReason,
  type PairOptions,
  type PairStatus,
  type PairSummary,
  type ReportPairing,
  type RequirableField,
  type Requirements,
  type RunCondition,
  type SideTotals,
} from './report-pairing.js';
export type { Disagreement } from './report-consistency.js';
export {
  loadReport,
  parseReport,
  type Evidence,
  type SavedAttempt,
  type SavedCase,
  type SavedEvidenceError,
  type SavedReport,
  type SavedTrial,
  type TrialCounts,
} from './report-reader.js';
export type {
  CaseMetrics,
  EvaluatorMetrics,
  SavedAppeals,
  SavedJudgeAppeals,
  SavedTokenCounts,
} from './saved-metrics.js';
export { REPORT_VERSIONS } from './report-version.js';
