import { test, expect } from 'vitest';
import { defineAdapter, runAgent } from '../src/index.js';
import { compareStates, countStates, distributionChanged, normalizeStateIgnore } from '../src/baseline-state.js';
import { stateFingerprint } from '../src/state-compare.js';

const A = 'a'.repeat(64),
  B = 'b'.repeat(64),
  C = 'c'.repeat(64);
const agent = defineAdapter({ name: 'writer', capabilities: { tools: 'complete', models: 'complete' }, execute: () => 'ok' });
const none = { ignore: {} };

test('a 4/5 to 5/5 shift is quiet, and a 0 to 60% shift warns', () => {
  expect(distributionChanged({ [A]: 4, [B]: 1 }, { [A]: 5 }, 5)).toBe(false);
  expect(distributionChanged({ [A]: 5 }, { [A]: 2, [B]: 3 }, 5)).toBe(true);
});

test('the 0.5 boundary warns and just below does not', () => {
  expect(distributionChanged({ [A]: 4 }, { [A]: 2, [B]: 2 }, 4)).toBe(true);
  expect(distributionChanged({ [A]: 4 }, { [A]: 3, [B]: 1 }, 4)).toBe(false);
});

test('the frequency check needs at least 3 executions whatever minSamples is', () => {
  // TVD 0.5 at 2 executions: the shared-state fallback applies, so no warning.
  expect(distributionChanged({ [A]: 2 }, { [A]: 1, [B]: 1 }, 2)).toBe(false);
  expect(distributionChanged({ [A]: 2 }, { [A]: 1, [B]: 1 }, 1)).toBe(false);
  expect(distributionChanged({ [A]: 3 }, { [A]: 1, [B]: 2 }, 1)).toBe(true);
  expect(distributionChanged({ [A]: 2 }, { [B]: 2 }, 2)).toBe(true);
});

test('unequal sample sizes compare shares', () => {
  expect(distributionChanged({ [A]: 4, [B]: 2 }, { [A]: 3, [B]: 3 }, 6)).toBe(false);
  expect(distributionChanged({ [A]: 10 }, { [A]: 2, [B]: 3 }, 5)).toBe(true);
});

test('a single-execution change warns', () => {
  expect(distributionChanged({ [A]: 1 }, { [B]: 1 }, 5)).toBe(true);
  expect(distributionChanged({ [A]: 1 }, { [B]: 1 }, 1)).toBe(true);
  expect(distributionChanged({ [A]: 1 }, { [A]: 1 }, undefined)).toBe(false);
});

test('below minSamples only disjoint distributions warn', () => {
  expect(distributionChanged({ [A]: 2, [B]: 1 }, { [B]: 3 }, 5)).toBe(false);
  expect(distributionChanged({ [A]: 3 }, { [B]: 3 }, 5)).toBe(true);
  expect(distributionChanged({ [A]: 10 }, { [A]: 1, [B]: 2 }, 5)).toBe(false);
  expect(distributionChanged({ [A]: 1, [B]: 2 }, { [A]: 10 }, 5)).toBe(false);
});

test('with no checks only disjoint distributions warn', () => {
  expect(distributionChanged({ [A]: 2, [B]: 1 }, { [B]: 2, [C]: 1 }, undefined)).toBe(false);
  expect(distributionChanged({ [A]: 3 }, { [B]: 1 }, undefined)).toBe(true);
});

test('no state on either side is not a change', () => {
  expect(distributionChanged({}, { [A]: 3 }, 5)).toBe(false);
  expect(distributionChanged({ [A]: 3 }, {}, undefined)).toBe(false);
});

test('compareStates reports ignore list changes and still compares the counts it is given', () => {
  const counts = (key: string) => ({ stateCounts: { [key]: 3 } });
  expect(compareStates(counts(A), counts(A), { ignore: { before: ['b', 'a', 'a'], after: ['a', 'b'] } }).stateIgnoreChanged).toBe(false);
  expect(compareStates(counts(A), counts(B), { ignore: { before: ['a'], after: ['a', 'b'] } })).toEqual({
    stateChanged: true,
    stateIgnoreChanged: true,
  });
  expect(compareStates(counts(A), counts(A), { ignore: { before: [], after: undefined } }).stateIgnoreChanged).toBe(false);
  expect(compareStates(counts(A), counts(B), { ignore: { before: undefined, after: ['x'] } })).toEqual({
    stateChanged: true,
    stateIgnoreChanged: false,
  });
});

test('a changed ignore list does not flag added or missing cases', () => {
  const row = { stateCounts: { [A]: 1 } };
  const options = { ignore: { before: ['a'], after: ['b'] } };
  const unchanged = { stateChanged: false, stateIgnoreChanged: false };
  expect(compareStates(undefined, row, options)).toEqual(unchanged);
  expect(compareStates(row, undefined, options)).toEqual(unchanged);
});

test('compareStates keeps the set rule for version 3 baselines', () => {
  const after = { stateCounts: { [A]: 2, [B]: 1 } };
  expect(compareStates({ states: [A] }, after, none).stateChanged).toBe(true);
  expect(compareStates({ states: [B, A] }, after, none).stateChanged).toBe(false);
  expect(compareStates({ states: [] }, after, none).stateChanged).toBe(false);
  expect(compareStates({ states: [A] }, after, { ...none, minSamples: 1 }).stateChanged).toBe(true);
});

test('version 1 and 2 rows and missing sides are not a change', () => {
  const after = { stateCounts: { [A]: 1 } };
  expect(compareStates({}, after, none).stateChanged).toBe(false);
  expect(compareStates(undefined, after, none).stateChanged).toBe(false);
  expect(compareStates(after, undefined, none).stateChanged).toBe(false);
});

test('normalizeStateIgnore sorts and deduplicates', () => {
  expect(normalizeStateIgnore(['b', 'a', 'b'])).toEqual(['a', 'b']);
  expect(normalizeStateIgnore(undefined)).toEqual([]);
});

test('countStates counts per execution', async () => {
  const withState = (state: Record<string, unknown>) => runAgent(agent, { input: 'go', state: () => state });
  const records = await Promise.all([
    withState({ x: 1 }),
    withState({ x: 1 }),
    withState({ x: 2 }),
    runAgent(agent, { input: 'go' }), // no state: not counted
    withState({}), // empty state: leaves no state, not counted
  ]);
  const counts = countStates(records);
  expect(Object.values(counts).sort()).toEqual([1, 2]);
  // Fully ignored state still counts as one (empty) fingerprint, the same as any other state left after ignoring.
  const ignored = await withState({ session: { t: 1 } });
  const empty = countStates([ignored], ['session']);
  expect(Object.values(empty)).toEqual([1]);
  expect(Object.keys(empty)).toEqual([stateFingerprint(await withState({ other: 1 }), ['other'])]);
});
