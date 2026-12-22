// The `circuit-cli/evidence` entry point. Only a list of exports: source files import the modules directly.
// Every name here is public API, so removing one is a breaking change. tests/exports.test.ts holds the list.
export {
  loadExecution,
  loadExecutions,
  replay,
  replayExecution,
  safeEvidence,
  saveExecution,
  storeExecution,
} from './artifacts.js';
export { redact, type Redaction } from './redaction.js';
export {
  calibrate,
  evaluate,
  evaluateRequirements,
  isBudgetBlockedFinding,
  type CalibrationCase,
  type Criterion,
  type EvaluationContext,
  type EvaluationFinding,
  type EvaluationScope,
  type Evaluator,
  type EvaluatorIdentity,
  type JudgeBrief,
} from './evaluation.js';
export {
  defineJudge,
  type AppealingJudge,
  type AppealOptions,
  type Judge,
  type JudgeOptions,
  type Rubric,
} from './judges.js';
export { AppealError, type Appeal, type SampleRates } from './appeals.js';
export {
  anthropicEvaluator,
  createEvaluator,
  createStructuredModel,
  normalizeProvider,
  ollamaEvaluator,
  openAIEvaluator,
  providerNames,
  type AnthropicEvaluatorOptions,
  type CreateEvaluatorOptions,
  type OpenAIEvaluatorOptions,
  type Provider,
  type ProviderName,
  type StructuredCallOptions,
  type StructuredModel,
  type StructuredPrompt,
  type TransportReply,
} from './providers/index.js';
export { syntheticRecord, type SyntheticRecordOptions, type SyntheticToolCall } from './synthetic.js';
export {
  calibrationReportFromRows,
  compareCalibrationReports,
  createCalibrationReport,
  parseCalibrationReport,
  serializeCalibrationReport,
  type CalibrationReport,
  type CalibrationResultRow,
} from './calibration.js';
