# Decisions

Design decisions for Circuit, newest first. Each entry gives the decision, why, and what was rejected. This file is excluded from the documentation site (`srcExclude` in `docs/.vitepress/config.ts`).

## 2026-12-21: `stateChanged` compares state frequencies (0.8.0)

Context: KNOWN_ISSUES had two `stateChanged` problems. Comparing the set of distinct state fingerprints flapped on agents whose state varies between trials, and editing `state.ignore` flagged every case. Plan: `/mnt/project-files/release-0.8.0/plan.md`, approved by Brian. Handoff: `docs/plans/state-changed-frequency.md`.

### Decision: total variation distance with a fixed 0.5 threshold

Baselines count how many executions left each state fingerprint. With at least `minSamples` executions on both sides, `stateChanged` is true when the total variation distance between the two distributions is 0.5 or more.

**Why:** TVD uses every state's share, not just which states appear, so an occasional state doesn't flap the warning. At 0.5 a warning needs a large shift (for example a state going from every execution to under half), which is rare from sampling noise at the trial counts people run. It is one number, bounded 0 to 1, and simple to explain.

**Rejected:**
- **Majority (typical) state, from the branch's first pass.** Compares only the state left by more than half the executions. It goes silent when no state has a majority, misses a new state that rises to 49%, and still flaps when a state hovers near 50%.
- **Common-set hysteresis.** Compare the set of states seen in at least some share of trials, with separate enter and exit thresholds. Two thresholds to explain and tune, and it still reasons about membership rather than frequency.
- **Fisher's exact test (or another significance test).** Correct in principle, but at typical trial counts (3 to 10) it has little power, its p-value is hard to explain in a CI warning, and it multiplies across many cases without a correction.
- **Most-common state only.** Like the majority rule, it ignores everything but one state, and ties make it unstable.

### Decision: the threshold is fixed, not configurable

`STATE_CHANGE_TVD = 0.5` is a constant.

**Why:** `stateChanged` is a warning, not a gated rule, so a tuning knob adds config surface without changing exit codes. One fixed meaning keeps reports comparable across projects. It can become a `baselineChecks` option later without breaking anything.

**Rejected:** a `baselineChecks.maxStateDistance` (or similar) option. Deferred until someone needs it.

### Decision: below `minSamples`, or with no `baselineChecks`, warn only when no state is shared

**Why:** with few executions, shares are too noisy for a distance threshold. "Shares no fingerprint" (TVD = 1) matches 0.7.0 for single-trial runs, so the common case behaves as before. Without `baselineChecks` there is no `minSamples`, so the same rule applies.

### Decision: count per execution

Every execution that left state counts, retries included; executions without state don't.

**Why:** state is a property of an execution, and `baselineData` already flattens trials to attempts to records. Counting one per trial would need a rule for picking an attempt.

### Decision: version 3 baselines keep the legacy set rule

**Why:** a version 3 baseline stores only the distinct set of states, not counts, so a frequency can't be recovered. Keeping 0.7.0's behaviour for it is honest and needs no guessing. Saving a new baseline gives the frequency check. Versions 1 and 2 have no state and never warn.

### Decision: a separate `stateIgnoreChanged` field

Version 4 baselines store `state.ignore` (sorted, deduplicated). When it differs from the current list, the comparison sets `stateIgnoreChanged`, skips the state check, and the terminal says to save a new baseline.

**Why:** an ignore-list edit is a config change that only affects state, and callers need to tell it apart from a real state change and from the config hash.

**Rejected:** folding it into `configChanged`. That flag means the case's config hash changed and drives the "agent or configuration changed" warning; mixing in a project-wide state setting would make it ambiguous and could hide real config changes behind a routine ignore edit.

### Deferred (not in 0.8.0)

- **`withDeadline` helper.** The three deadline sites have different cancel semantics; unifying them is a refactor that deserves its own PR and tests, not a release fix.
- **`eventId` to `id` rename.** It changes a persisted record schema, which needs a version bump and a migration story of its own.
- **Usage-aggregation module.** A follow-up to 0.7.0's usage tracking; unrelated to the state fixes and kept out to keep this release small.
