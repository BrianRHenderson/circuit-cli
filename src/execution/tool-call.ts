import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { serializeError } from '../records.js';
import type { CallScope } from './calls.js';

/** Runs one tool call and records every step of it. */
export async function callTool(
  scope: CallScope,
  toolName: string,
  input: unknown,
  parentId?: string,
): Promise<unknown> {
  const { env, signal, recorder, faults, mode } = scope;
  const name = z.string().trim().min(1).parse(toolName);
  const operationId = randomUUID();
  const request = recorder.record({ type: 'tool.requested', operationId, name, input }, parentId);
  const blocked = env.tools.refuse(name, mode);
  if (blocked) {
    recorder.record({ type: 'tool.blocked', operationId, name, error: serializeError(blocked) }, request);
    throw blocked;
  }
  const started = recorder.record({ type: 'tool.started', operationId, name }, request);
  const failed = (type: 'tool.cancelled' | 'tool.failed', error: unknown) =>
    recorder.record({ type, operationId, name, error: serializeError(error) }, started);
  recorder.begin(operationId, (error) => failed('tool.cancelled', error));
  try {
    const result = await env.tools.invoke(name, input, signal, mode).catch((error) => {
      faults.captureFailed(error);
      throw error;
    });
    signal.throwIfAborted();
    recorder.record({ type: 'tool.succeeded', operationId, name, result }, started);
    return result;
  } catch (error) {
    if (!recorder.ended) failed(signal.aborted ? 'tool.cancelled' : 'tool.failed', error);
    throw error;
  } finally {
    recorder.finish(operationId);
  }
}
