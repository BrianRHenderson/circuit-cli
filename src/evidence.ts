import { readFile, writeFile } from 'node:fs/promises';
import type { Execution } from './core.js';

/** Redact sensitive keys before evidence leaves the process. */
export function redact(value: unknown): unknown {
  const seen = new WeakSet<object>();
  function visit(item: unknown): unknown {
    if (typeof item === 'string') return item.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]');
    if (!item || typeof item !== 'object') return item;
    if (seen.has(item)) return '[Circular]';
    seen.add(item);
    const result = Array.isArray(item) ? item.map(visit) : Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, /^(authorization|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|credential|cookie)$/i.test(key) ? '[REDACTED]' : visit(entry)]));
    seen.delete(item);
    return result;
  }
  return visit(value);
}
export async function saveExecution(execution: Execution, path: string): Promise<void> {
  await writeFile(path, JSON.stringify(redact(execution), null, 2), { encoding: 'utf8', flag: 'wx' });
}
export async function loadExecution(path: string): Promise<Execution> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || raw.schemaVersion !== 1) throw new Error('Unsupported or invalid execution artifact version.');
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || !Array.isArray(item.events) || !item.coverage || typeof item.coverage !== 'object' || !item.metrics || typeof item.metrics !== 'object' || !['completed', 'failed', 'timed_out'].includes(String(item.status))) throw new Error('Invalid execution artifact.');
  const coverage = item.coverage as Record<string, unknown>;
  if (!['output', 'tools', 'models', 'memory', 'usage'].every(key => ['complete', 'partial', 'unavailable'].includes(String(coverage[key])))) throw new Error('Invalid execution coverage.');
  if (typeof item.testId !== 'string' || !Number.isInteger(item.trial) || !['mock', 'live'].includes(String(item.mode)) || typeof item.startedAt !== 'string' || typeof item.finishedAt !== 'string' || !item.provenance || typeof item.provenance !== 'object') throw new Error('Invalid execution metadata.');
  for (const [index, event] of item.events.entries()) {
    if (!event || typeof event !== 'object' || typeof event.id !== 'string' || event.runId !== item.id || event.sequence !== index + 1 || typeof event.type !== 'string') throw new Error('Invalid execution event.');
  }
  function freeze(value: unknown): void { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } }
  freeze(raw); return raw as Execution;
}
export interface Criterion { criterion: string; reference?: string; required?: string[]; prohibited?: string[] }
export interface EvaluationFinding {
  verdict: 'pass' | 'fail' | 'inconclusive'; criterion: string; explanation: string;
  evidence: Array<{ eventId: string; excerpt?: string }>;
  evaluator: { provider: string; model: string; version?: string };
}
export interface Evaluator { evaluate(evidence: Execution, criterion: Criterion): Promise<EvaluationFinding> }
export async function evaluate(execution: Execution, criterion: string | Criterion, evaluator: Evaluator): Promise<EvaluationFinding> {
  const requirement = typeof criterion === 'string' ? { criterion } : criterion;
  if (!requirement.criterion || typeof evaluator?.evaluate !== 'function') throw new Error('An explicit criterion and evaluator are required.');
  const packet = redact(execution) as Execution;
  function freeze(value: unknown): void { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } }
  freeze(packet);
  const result = await evaluator.evaluate(packet, redact(requirement) as Criterion);
  if (!result || !['pass', 'fail', 'inconclusive'].includes(result.verdict) || result.criterion !== requirement.criterion || typeof result.explanation !== 'string' || !Array.isArray(result.evidence) || typeof result.evaluator?.provider !== 'string' || typeof result.evaluator?.model !== 'string') throw new Error('Evaluator returned an invalid structured finding.');
  const ids = new Set(execution.events.map(event => event.id));
  if (result.evidence.some(ref => !ref || typeof ref.eventId !== 'string' || !ids.has(ref.eventId))) throw new Error('Evaluator cited nonexistent evidence.');
  if (result.verdict !== 'inconclusive' && result.evidence.length === 0) throw new Error('Evaluator must cite evidence for a pass or fail.');
  return result;
}
