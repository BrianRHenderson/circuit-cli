# Handoff: replace the majority `stateChanged` rule with the approved frequency rule (0.8.0)

Branch `release/0.8.0` (PR 29, head `3a72bdf`). Approved design: `/mnt/project-files/release-0.8.0/plan.md`. Decisions and their reasons: [`docs/decisions.md`](../decisions.md).

This file is for whoever applies the change. Follow the steps in order. Do not commit until every acceptance check passes, and only if asked to.

## What exists on the branch (keep / change / remove)

| Piece | Where | Action |
| --- | --- | --- |
| v4 baseline schema `{ version: 4, stateIgnore, cases[].stateCounts }` | `src/report.ts` (`rowV4`, `baselineV4`) | **Keep**, tighten `stateCounts` keys to hex fingerprints |
| `countStates(records, ignore)` | `src/baseline-state.ts` | **Keep** as is (it already counts per execution, retries included) |
| `stateIgnore: [...(ignoreState ?? [])]` on save | `src/report.ts` `baselineData` | **Change**: save sorted, deduplicated |
| `StateEvidence` interface | `src/baseline-state.ts` | **Keep** |
| `typicalState()` (majority rule) | `src/baseline-state.ts` | **Remove** |
| `stateDrift()` | `src/baseline-state.ts` | **Replace** with `compareStates()` |
| `stateIgnoreChanged` on `Comparison` | `src/report.ts` | **Keep**, update `stateChanged` doc comment |
| Terminal NOTE line | `src/report-terminal.ts` | **Change** text to the approved hint |
| Majority tests | `tests/state-compare.test.ts` (last two tests) | **Replace** |
| Docs and changelog describing the majority rule | `docs/guide/ci.md`, `CHANGELOG.md`, `KNOWN_ISSUES.md` | **Rewrite** for the new rule |
| 0.8.0 bump | `package.json`, `CHANGELOG.md`, `docs/guide/execution-records.md` | **Keep** |

## The rule (normative)

For one case, let `before` be the baseline row and `after` the current row. `nB` and `nA` are the sums of their `stateCounts` values (executions that left state; executions with no state are not counted). `minSamples` is `checks?.minSamples` from `baselineChecks`, or undefined when no checks are configured.

1. **Ignore list.** If the baseline is version 4 and `normalize(prior.stateIgnore)` differs from `normalize(config.state.ignore)`, then `stateIgnoreChanged = true` and `stateChanged = false`. Stop. `normalize` = dedupe, then sort with the default (code unit) sort. Order and duplicates never count as a change. Baselines v1 to v3 never set `stateIgnoreChanged` (they didn't store the list).
2. **Nothing to compare.** If either row is missing (case added or missing), or `nB === 0` or `nA === 0`: `stateChanged = false`.
3. **Version 3 baseline (legacy set rule, same as 0.7.0).** `beforeSet = [...before.states].sort()`, `afterSet = Object.keys(after.stateCounts).sort()`. `stateChanged = beforeSet.length > 0 && afterSet.length > 0 && !isDeepStrictEqual(beforeSet, afterSet)`. `minSamples` is not used.
4. **Version 1 or 2 baseline:** no `states` or `stateCounts` on the row, so `stateChanged = false`.
5. **Version 4, enough samples** (`minSamples !== undefined && nB >= minSamples && nA >= minSamples`): `stateChanged = TVD >= 0.5`, where `TVD = ½ · Σ_k |before[k]/nB − after[k]/nA|` over the union of fingerprints (missing = 0).
6. **Version 4, otherwise** (no checks configured, or either side below `minSamples`): `stateChanged = true` only when the two rows share no fingerprint (TVD = 1). This keeps the 0.7.0 result for single-trial runs.

The threshold is a fixed constant `STATE_CHANGE_TVD = 0.5`, not configurable. Compute it in integers so the 0.5 boundary is exact (see step 2's code).

Worked examples (with `minSamples: 5` unless stated):

| before | after | TVD | stateChanged |
| --- | --- | --- | --- |
| `{A:4, B:1}` | `{A:5}` | 0.2 | false |
| `{A:5}` | `{A:2, B:3}` | 0.6 | true |
| `{A:4, B:2}` (n=6) | `{A:3, B:3}` (n=6) | 1/6 | false |
| `{A:2}` | `{A:1, B:1}`, minSamples 2 | 0.5 (boundary) | true |
| `{A:1}` | `{B:1}`, minSamples 5 | 1 | true (disjoint, below minSamples) |
| `{A:2, B:1}` | `{B:3}`, minSamples 5 | 2/3 | false (below minSamples, share B) |
| `{A:1}` | `{B:1}`, no checks | 1 | true (disjoint) |
| `{A:2, B:1}` | `{B:2, C:1}`, no checks | 2/3 | false (share B) |
| `{}` | `{A:3}` | n/a | false (n=0) |

## Step 1: `src/baseline-state.ts`

Replace the whole file with the following. Keep `countStates` and `StateEvidence` unchanged; drop `typicalState`, `stateDrift` and the `isDeepStrictEqual`-on-sorted-copies code.

```ts
import { isDeepStrictEqual } from 'node:util';
import type { Execution } from './records.js';
import { stateFingerprint, type StateIgnore } from './state-compare.js';

/** How many executions left each state fingerprint, without ignored paths. */
export type StateCounts = Record<string, number>;

/**
 * Total variation distance at or above which a case's state distribution counts as changed.
 * Fixed on purpose: see docs/decisions.md (2026-12-21).
 */
export const STATE_CHANGE_TVD = 0.5;

/** Counts every execution, retries included, that left state. Executions without state aren't counted. */
export function countStates(records: readonly Execution[], ignore?: StateIgnore): StateCounts {
  // (unchanged body from the branch)
}

/** `state.ignore` as baselines store and compare it: deduplicated and sorted, so order and repeats don't matter. */
export function normalizeStateIgnore(ignore: StateIgnore | undefined): string[] {
  return [...new Set(ignore ?? [])].sort();
}

/** What a baseline row knows about state: counts (version 4) or only the distinct set (version 3). */
export interface StateEvidence {
  stateCounts?: StateCounts;
  states?: readonly string[];
}

export interface StateComparison {
  /** The state distribution changed. False when either side has no state, or the ignore list changed. */
  stateChanged: boolean;
  /** The baseline was saved with a different `state.ignore`, so state fingerprints weren't compared. */
  stateIgnoreChanged: boolean;
}

const count = (counts: StateCounts, key: string) => (Object.hasOwn(counts, key) ? counts[key]! : 0);
const total = (counts: StateCounts) => Object.values(counts).reduce((sum, n) => sum + n, 0);

/**
 * Whether two version 4 state distributions differ. With at least `minSamples` executions on both
 * sides, that is total variation distance >= STATE_CHANGE_TVD. Otherwise (or with no `minSamples`)
 * only distributions that share no fingerprint differ.
 */
export function distributionChanged(before: StateCounts, after: StateCounts, minSamples?: number): boolean {
  const nBefore = total(before),
    nAfter = total(after);
  if (nBefore === 0 || nAfter === 0) return false;
  const enough = minSamples !== undefined && nBefore >= minSamples && nAfter >= minSamples;
  if (!enough) return !Object.keys(before).some((key) => Object.hasOwn(after, key));
  // TVD = ½ Σ |b/nBefore − a/nAfter| >= T  ⇔  Σ |b·nAfter − a·nBefore| >= 2T·nBefore·nAfter.
  // Integers on the left, so the 0.5 boundary is exact.
  let sum = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
    sum += Math.abs(count(before, key) * nAfter - count(after, key) * nBefore);
  return sum >= 2 * STATE_CHANGE_TVD * nBefore * nAfter;
}

/**
 * Compares the state a case's executions left in the baseline and now.
 * `ignore.before` is the baseline's stored list (version 4 only; undefined for older baselines).
 */
export function compareStates(
  before: StateEvidence | undefined,
  after: StateEvidence | undefined,
  options: { minSamples?: number; ignore: { before?: StateIgnore; after?: StateIgnore } },
): StateComparison {
  const stateIgnoreChanged =
    options.ignore.before !== undefined &&
    !isDeepStrictEqual(normalizeStateIgnore(options.ignore.before), normalizeStateIgnore(options.ignore.after));
  if (stateIgnoreChanged || !before || !after?.stateCounts) return { stateChanged: false, stateIgnoreChanged };
  if (before.stateCounts)
    return { stateChanged: distributionChanged(before.stateCounts, after.stateCounts, options.minSamples), stateIgnoreChanged };
  // Version 3 only stored which states appeared: keep 0.7.0's set rule.
  const was = [...(before.states ?? [])].sort(),
    now = Object.keys(after.stateCounts).sort();
  return { stateChanged: was.length > 0 && now.length > 0 && !isDeepStrictEqual(was, now), stateIgnoreChanged };
}
```

Notes:
- Field names on `StateComparison` match `Comparison` so `report.ts` can destructure. (The plan wrote `{ changed, ignoreChanged }`; these names are the same thing.)
- Version 1/2 rows have neither `stateCounts` nor `states`, so the v3 branch returns `was.length === 0` → false. No extra branch needed.
- Use `Object.hasOwn`, never `in` or plain indexing, for count lookups.

## Step 2: `src/report.ts`

1. Imports: `import { compareStates, countStates, normalizeStateIgnore } from './baseline-state.js';` (replace the `stateDrift` import).
2. Schema. Add above `rowV4`:
   ```ts
   /** A state fingerprint: a sha256 hex digest from `fingerprint()`. Rejects `__proto__` and other non-fingerprint keys. */
   const stateKey = z.string().regex(/^[0-9a-f]{64}$/);
   ```
   and change `rowV4` to `rowV2.extend({ stateCounts: z.record(stateKey, z.int().positive()) })`. Update its doc comment to: "Version 4 counts how many executions left each state, so `stateChanged` can compare how often each state appears, and stores `state.ignore` (sorted, deduplicated) so editing it is reported, not flagged." Leave `rowV3.states` as `z.array(z.string())` (old files must still load). Leave `stateIgnore: z.array(z.string())` lenient on read; it is normalized before comparing.
3. `Comparison.stateChanged` doc comment, replace with:
   ```ts
   /**
    * How often each state appears changed: total variation distance >= 0.5 when both sides have at
    * least `minSamples` executions with state; otherwise only when they share no state. A version 3
    * baseline uses the set of distinct states. False when either side has no state or
    * `stateIgnoreChanged` is true.
    */
   ```
4. `baselineData`: last line becomes
   `return baselineV4.parse({ version: 4, stateIgnore: normalizeStateIgnore(ignoreState), cases: rows });`
5. `compareBaseline`: replace the `stateDrift(...)` call with
   ```ts
   const { stateChanged, stateIgnoreChanged } = compareStates(before, after, {
     minSamples: checks?.minSamples,
     ignore: { before: prior.version === 4 ? prior.stateIgnore : undefined, after: current.stateIgnore },
   });
   ```
   Pass `before`/`after` rows as they are (`BaselineRow` is assignable to `StateEvidence`). Do not gate on fixture state; added/missing rows give false through `!before`/`!after`.
6. Nothing else in `report.ts` changes. `BaselineRow` keeps both `states` and `stateCounts`.

## Step 3: `src/report-terminal.ts`

Replace the NOTE line with the approved hint:
```ts
if (c.stateIgnoreChanged) lines.push('    NOTE state.ignore changed; state not compared. Save a new baseline.');
```
Keep the `WARNING the state the agent left changed` line unchanged. Note that `baselineLines` only prints these lines when at least one comparison has `rules`; without checks it prints the JSON (which includes `stateIgnoreChanged`). That is existing behaviour; leave it.

## Step 4: tests

### New file `tests/baseline-state.test.ts` (pure functions, no I/O)

Use fake 64-char hex keys: `const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);`

1. **4/5 vs 5/5 quiet:** `distributionChanged({[A]:4,[B]:1}, {[A]:5}, 5)` → false.
2. **0 → 60% warns:** `distributionChanged({[A]:5}, {[A]:2,[B]:3}, 5)` → true.
3. **Exact boundary warns:** `distributionChanged({[A]:2}, {[A]:1,[B]:1}, 2)` → true; and just below: `({[A]:4}, {[A]:3,[B]:1}, 4)` (TVD 0.25) → false.
4. **Unequal sample sizes:** `({[A]:4,[B]:2}, {[A]:3,[B]:3}, 6)` → false; `({[A]:10}, {[A]:2,[B]:3}, 5)` → true.
5. **n = 1 change warns:** `({[A]:1}, {[B]:1}, 5)` → true (disjoint below minSamples); `({[A]:1}, {[B]:1}, 1)` → true (TVD 1); `({[A]:1}, {[A]:1}, undefined)` → false.
6. **Below minSamples, disjoint only:** `({[A]:2,[B]:1}, {[B]:3}, 5)` → false; `({[A]:3}, {[B]:3}, 5)` → true.
7. **No checks:** `({[A]:2,[B]:1}, {[B]:2,[C]:1}, undefined)` → false; `({[A]:3}, {[B]:1}, undefined)` → true.
8. **n = 0 either side:** `({}, {[A]:3}, 5)` and `({[A]:3}, {}, undefined)` → false.
9. **`compareStates` ignore lists:** `before: ['b','a','a']`, `after: ['a','b']` → `{ stateIgnoreChanged: false }`; `before: ['a']`, `after: ['a','b']` → `{ stateChanged: false, stateIgnoreChanged: true }` even when the counts are disjoint; `before: []`, `after: undefined` → not changed; `before: undefined` (v1–v3), `after: ['x']` → not changed.
10. **`compareStates` v3 set rule:** `before: { states: [A] }`, `after: { stateCounts: {[A]:2,[B]:1} }` → true (sets differ, even though TVD would be 1/3); `before: { states: [B, A] }`, same `after` → false; `before: { states: [] }` → false; `minSamples` has no effect on this branch.
11. **`compareStates` v1/v2 row:** `before: {}` (no state fields), `after: { stateCounts: {[A]:1} }` → false.
12. **Missing side:** `compareStates(undefined, {stateCounts:{[A]:1}}, …)` and `compareStates({stateCounts:{[A]:1}}, undefined, …)` → `stateChanged: false`.
13. **`normalizeStateIgnore`:** `['b','a','b']` → `['a','b']`; `undefined` → `[]`.
14. **`countStates` counts per execution:** build records with `runAgent(agent, { input: 'go', state: () => … })` (reuse the `defineAdapter` agent pattern from `tests/state-compare.test.ts`): two with state `{ x: 1 }`, one with `{ x: 2 }`, one with no `state` option. `countStates` returns two keys with counts `2` and `1` (sum 3; the stateless record isn't counted). A record with `state: () => ({})` is not counted either (`readState` in `src/state.ts` turns an empty object into no state). A record with state `{ session: { t: 1 } }` counted with ignore `['session']` *is* counted, under the fingerprint of `{}` (state whose every entry is ignored still counts).

### `tests/state-compare.test.ts`

- Keep the first six tests unchanged. They must still pass: single-trial disjoint runs warn with no checks; `bare` (empty `stateCounts`) vs stateful → false; `__proto__` state keys still fingerprint as data and warn (disjoint).
- In 'baselines flag a change…', the second assertion (compare with no ignore list against a baseline saved with `['order.updatedAt']`) stays `{ stateChanged: false, stateIgnoreChanged: true }`. Add `expect(terminal(...)).toContain('NOTE state.ignore changed; state not compared. Save a new baseline.')` for a report whose comparison has that flag and `rules: []` set (the terminal prints lines only when `rules` exist).
- **Delete** 'stateChanged follows the state most trials leave, not which states show up'. **Add** 'stateChanged compares how often each state appears' using `runOf(...)` and `compareBaseline(dir, name, run, checks, ignore)` with `checks = { minSamples: 3 }` (the `BaselineChecks` type only requires `minSamples`; the at-least-one-rule check lives in config parsing, not in `compareBaseline`):
  - baseline `runOf(paid, paid, paid, paid, pending)` (n=5).
  - `runOf(paid, paid, paid, paid, paid)` → false (TVD 0.2).
  - `runOf(paid, paid, refunded, refunded, refunded)` → true (TVD 0.6).
  - same baseline, `runOf(paid, paid, refunded)` with `checks` undefined → false (shares paid).
  - `runOf(refunded)` with `checks` undefined → true (disjoint).
- **Rewrite** 'baselines store state.ignore, and a version 3 baseline compares only a single shared state' as 'baselines store state.ignore sorted and deduplicated; version 3 baselines keep the set rule':
  - Save with `['order.updatedAt', 'order.items.*.id', 'order.updatedAt']`; saved JSON has `stateIgnore: ['order.items.*.id', 'order.updatedAt']`.
  - Compare with `['order.items.*.id', 'order.updatedAt']` → `stateIgnoreChanged: false`.
  - v3 file derived from the saved v4 (`states: [fp]`, drop `stateCounts`, drop top-level `stateIgnore`) vs `runOf(refunded)` → `{ stateChanged: true, stateIgnoreChanged: false }`; compare with a *different* ignore list too → still `stateIgnoreChanged: false` (v3 didn't store it).
  - v3 `states: [fp]` vs `runOf(paid, paid, refunded)` → **true** under the set rule (the first pass expected the opposite for a related case; the set rule is approved for v3). v3 `states: [fp]` vs `runOf(paid, paid)` → false.
  - Move `writeFile` into the top-level `node:fs/promises` import instead of the dynamic `import()`.

### `tests/report.test.ts`

In 'marks unknown, missing and incomplete evidence incomparable, including v1 baselines' (or a new test after it), add:
- **v4 round-trip:** `JSON.parse(await readFile(path))` from `saveBaseline` has `version: 4`, `stateIgnore: []`, and every `cases[i].stateCounts` is an object; `compareBaseline` on the same run → every row `stateChanged: false, stateIgnoreChanged: false`.
- **v2 and v1:** derive a v2 file (`version: 2`, drop `stateCounts`) and the existing v1 file; both compare with `stateChanged: false, stateIgnoreChanged: false`.
- **Bad keys rejected:** write v4 files by hand (string JSON, so `__proto__` is a real own key) and expect `compareBaseline` to reject (`rejects.toThrow()`):
  - `"stateCounts": {"__proto__": 1}`
  - `"stateCounts": {"abc": 1}`
  - a valid 64-hex key with count `0`, and with `1.5`
  - a v4 file missing `stateIgnore`

## Step 5: docs

### `docs/guide/ci.md`, "Changes between runs", state bullet

Replace the whole bullet with:

> - A change in the **state** the agent left (from `run`'s [`state` option](/guide/fixtures#checking-the-record-not-just-the-trace)) produces a warning too, `stateChanged` in the JSON report. Circuit counts how many executions of a case (retries included) left each state, and compares how often each state appears rather than which states appear. When both runs have at least `minSamples` executions with state, it warns when the share of executions has moved by half or more in total (total variation distance of at least 0.5): for example, a state left by every execution in the baseline and by 40% of them now. Below `minSamples`, or with no `baselineChecks` configured, it warns only when the two runs share no state at all, as a single trial does when its state changes. So a state that shows up in only some trials (for example, a write that sometimes doesn't happen) no longer warns from run to run with nothing changed, and a small shift in how often it shows up doesn't warn either. Volatile fields listed in `state.ignore` don't count. The baseline stores the `state.ignore` list it was saved with (order and repeats don't matter); when the list has changed, Circuit skips the state check and reports `stateIgnoreChanged` instead, so save a new baseline after editing it. A baseline saved before version 3 of the baseline format has no state to compare. A version 3 baseline only knows which states appeared, so it warns when the set of distinct states differs, as 0.7.0 did; save a new baseline to get the frequency check.

Also check the "A rule is comparable…" list above it is unaffected (it is about rules, not state; leave it).

### `KNOWN_ISSUES.md`

Keep the branch's edit (both old `stateChanged` entries removed; the "0.7.0 and older" entry updated for v4). Add one entry above it for the residual limit:

> ## `stateChanged` sees only large or complete shifts in state
>
> **What:** with at least `minSamples` executions, `stateChanged` warns only when state frequencies move by a total variation distance of 0.5 or more; below `minSamples`, or without `baselineChecks`, only when no state is shared. A new state in, say, 30% of trials doesn't warn. With small `minSamples` (2 or 3), sampling alone can still cross the threshold now and then.
> **Why:** a fixed, conservative threshold keeps the warning from flapping on agents whose state varies between trials.
> **Workaround:** raise `trials` and `minSamples` for cases whose state matters, and use assertions on state for outcomes that must always hold.
> **Fix:** none planned; a configurable threshold or a statistical test would be revisited if users need finer detection (see `docs/decisions.md`).

### `CHANGELOG.md`, 0.8.0 section

Replace the first bullet under **Changed** and the second bullet's v3 sentence. Resulting **Changed** list:

> - `stateChanged` compares how often each state appears across a case's executions, not the set of distinct states. With at least `minSamples` executions on both sides it warns when the total variation distance between the two is 0.5 or more; below that, or with no `baselineChecks`, it warns only when no state is shared. A state seen in only some trials no longer warns from one run to the next with nothing changed.
> - Baselines are saved as version 4: each case has `stateCounts` (how many executions, retries included, left each state fingerprint) in place of `states`, and the baseline stores the sorted `state.ignore` list it was saved with. Versions 1 to 3 still load; a version 3 baseline keeps the 0.7.0 rule (the set of distinct states). Circuit 0.7.0 and older can't load version 4 baselines.

Keep **Added** (`stateIgnoreChanged` and the terminal note) and **Fixed** as they are, but add to **Fixed**: "`KNOWN_ISSUES.md` has a new entry on the limits of the frequency check." Optionally add a short **Not in this release** line: "`withDeadline`, the `eventId` to `id` rename and usage aggregation are deferred (see `docs/decisions.md`)." Only add it if the changelog has used such a line before; otherwise skip.

### Other docs

- `docs/guide/fixtures.md` line ~119 links to `/guide/ci#changes-between-runs` and says baselines "warn when the state the agent left changed". Still true; leave it.
- `docs/reference/config.md` `state` row: leave it. Optionally add "Baselines store the list and report `stateIgnoreChanged` when it changes."
- `docs/guide/execution-records.md`: keep the branch's `0.8.0` example bump.

## Step 6: commands

From `/home/user/circuit-cli` (there is no `node_modules` yet):

```sh
pnpm install
pnpm vitest run tests/baseline-state.test.ts tests/state-compare.test.ts tests/report.test.ts
pnpm check            # = pnpm typecheck && pnpm test && pnpm build
cd docs && pnpm install && pnpm build   # VitePress: confirms no dead links and that plans/ and decisions.md are excluded
```

After the docs build, `ls docs/.vitepress/dist` must not contain `decisions.html` or a `plans/` directory.

Then `grep -rn "typicalState\|stateDrift\|more than half\|majority\|typical state" src tests docs CHANGELOG.md KNOWN_ISSUES.md` must find nothing except in `docs/decisions.md` and this file.

## Edge cases checklist

| Case | Expected |
| --- | --- |
| n = 0 on either side (no state, or all executions without state) | `stateChanged: false` |
| Empty state (`state: () => ({})`) | No state: `readState` returns undefined, so the execution isn't counted |
| State whose every entry is in `state.ignore` | Counted, under the fingerprint of `{}` |
| Mixed: some executions with state, some without | n counts only those with state |
| Retries | Every attempt's records count (`baselineData` flattens `trials → attempts → records`); n may exceed trials and is compared with `minSamples` as is |
| Case added / missing | `stateChanged: false`, `stateIgnoreChanged` still reflects the baseline-wide list |
| `stateCounts` key `__proto__` or not 64 lowercase hex | Baseline rejected on load (zod) |
| Count 0, negative, non-integer | Baseline rejected on load |
| State *values* with `__proto__` keys | Fingerprinted as data (existing `comparableState`), unaffected |
| `state.ignore` reordered or duplicated | Not a change; saved sorted and deduplicated |
| `state.ignore` unset vs `[]` | Same (`normalizeStateIgnore(undefined)` is `[]`) |
| v4 baseline, ignore changed | `stateIgnoreChanged: true`, `stateChanged: false`, NOTE line in terminal |
| v3 baseline | Set rule; `stateIgnoreChanged` always false; `minSamples` unused |
| v1/v2 baseline | `stateChanged: false`, `stateIgnoreChanged: false` |
| TVD exactly 0.5 | Warns (`>=`), computed in integers |
| Large counts | Products stay far below 2^53 for any realistic trial count |

## Acceptance criteria

1. `src/baseline-state.ts` exports `STATE_CHANGE_TVD = 0.5`, `countStates`, `normalizeStateIgnore`, `distributionChanged`, `compareStates`, `StateCounts`, `StateEvidence`, `StateComparison`; no `typicalState` or `stateDrift`.
2. Saved baselines are version 4 with sorted, deduplicated `stateIgnore` and hex-keyed positive-integer `stateCounts`; v1 to v3 still load.
3. `compareBaseline` passes `checks?.minSamples` and the stored ignore list; results match the worked-examples table and the edge-case table.
4. Terminal prints `NOTE state.ignore changed; state not compared. Save a new baseline.` when `stateIgnoreChanged`.
5. All tests listed in Step 4 exist and pass; `pnpm check` passes; docs build passes and doesn't publish `plans/` or `decisions.md`.
6. `docs/guide/ci.md`, `KNOWN_ISSUES.md` and the CHANGELOG 0.8.0 section describe the frequency rule and nothing describes the majority rule.
7. No changes to `withDeadline` sites, `eventId`, or usage aggregation.
