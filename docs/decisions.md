# Decisions

Design decisions for Circuit, newest first. Each entry gives the decision, why, and what was rejected. This file is excluded from the documentation site (`srcExclude` in `docs/.vitepress/config.ts`).

## 2026-12-21: `stateChanged` compares state frequencies (0.8.0)

Context: KNOWN_ISSUES had two `stateChanged` problems. Comparing the set of distinct state fingerprints flapped on agents whose state varies between trials, and editing `state.ignore` flagged every case. The maintainer approved the design.

### Decision: total variation distance with a fixed 0.5 threshold

Baselines count how many executions left each state fingerprint. With at least `minSamples` executions on both sides, `stateChanged` is true when the total variation distance between the two distributions is 0.5 or more.

A drop from every execution to half or less reaches the threshold. Sampling alone can cause this. For two equally likely states, independent executions and equal sample sizes per run, the chance of a warning per case is about 22% at 3 executions, 29% at 4, 11% at 5, 4% at 10 and 0.2% at 20. The old distinct-set rule warned about 41% of the time at 3, 23% at 4 and 0.4% at 10. Neither rule wins at every sample size.

The benefit is clearer for occasional states. With a 90/10 split, the frequency rule warns about 4.1% of the time at 3 executions and 0.13% at 10, compared with about 40% and 45% for the set rule. These rates assume both samples meet `minSamples`. They come from summing the probabilities of pairs of independent binomial counts that trigger each rule.

**Rejected:**
- **TVD only at `max(minSamples, 10)` executions.** The maintainer chose to keep the configured sample minimum and document small-sample warning rates in KNOWN_ISSUES.md.
- **Majority (typical) state.** Compares only the state left by more than half the executions. It goes silent when no state has a majority, misses a new state that rises to 49%, and still flaps when a state hovers near 50%.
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

Version 4 baselines store `state.ignore` (sorted, deduplicated). When it differs from the current list, Circuit sets `stateIgnoreChanged` and skips state comparison for cases present in both runs. With `baselineChecks` configured, the terminal suggests saving a new baseline. Otherwise the terminal prints the field in the comparison JSON.

**Why:** an ignore-list edit is a config change that only affects state, and callers need to tell it apart from a real state change and from the config hash.

**Rejected:** folding it into `configChanged`. That flag means the case's config hash changed and drives the "agent or configuration changed" warning; mixing in a project-wide state setting would make it ambiguous and could hide real config changes behind a routine ignore edit.

### Decision: executions without state are not counted

An execution without recorded state adds nothing to the counts. If either side has none, neither gaining nor losing state triggers a warning. An execution whose recorded entries are all ignored still contributes one observation of the empty state.

**Why:** a missing state is not a fingerprint, and the rule for a both-sides comparison needs state on both sides.

**Rejected:** a "no state" bucket. It needs a schema change to the baseline and conflicts with the both-sides rule.

### Decision: `minSamples` counts executions with state

For the state check, `minSamples` is compared with the number of executions that left state, retries included, not with completed trials as in the other rules.

**Why:** the counts are per execution, so the sample size for the distribution is the number of counted executions. Documented in `docs/guide/ci.md`.

### Decision: the state check is not gated on complete samples

Partial runs still compare state.

**Rejected:** skipping the state check when samples are incomplete. State is a warning only, and the counts carry their own sample size.

### Decision: version 3 baselines keep both 0.7.0 limits until re-saved

A version 3 baseline uses the set rule and stores no `state.ignore`, so the flapping and the ignore-edit false alarm both still apply to it until a new baseline is saved. Listed in KNOWN_ISSUES.

### Deferred (not in 0.8.0)

- **`withDeadline` helper.** The three deadline sites have different cancel semantics; unifying them is a refactor that deserves its own PR and tests, not a release fix.
- **`eventId` to `id` rename.** It changes a persisted record schema, which needs a version bump and a migration story of its own.
- **Usage-aggregation module.** A follow-up to 0.7.0's usage tracking; unrelated to the state fixes and kept out to keep this release small.
