---
description: What stays the same during Circuit 1.x, which files each version reads, and how to upgrade from 0.x.
---

# Compatibility and upgrades

Circuit follows [semantic versioning](https://semver.org). From 1.0, only a major release (1.x to 2.0) can break what this page covers. The [changelog](https://github.com/BrianRHenderson/circuit-cli/blob/main/CHANGELOG.md) lists every change.

A release candidate, such as `1.0.0-rc.1`, is for trying the next version. This page can still change until the final release.

## What 1.x keeps

| Covered | Details |
| --- | --- |
| Node.js | 22.12 or later on 22.x, 24, and 26 or later |
| Vitest | Circuit brings its own Vitest 5. A new major version of Vitest comes with a major release of Circuit |
| Names you import | Everything that `circuit-cli` and its entry points (`/config`, `/core`, `/evidence`, `/report`, `/testing`, `/ai`, `/openai` and `/anthropic`) export, except what is [experimental](#experimental). Files inside `dist` aren't an entry point |
| Command line | The [commands](/reference/cli#commands) and [Circuit's options](/reference/cli#options), except what is [experimental](#experimental). Options that Circuit passes on follow Vitest |
| Exit codes | `0`, `1`, `2` and `3`, and [which one wins](/reference/errors#exit-codes) |
| Configuration | The keys of [`circuit.config.ts`](/reference/config) and their meaning |
| JSON report | The format that `--reporter json` writes. New fields can be added, so ignore the ones you don't know |
| Saved files | A later 1.x reads the JSON reports and execution records of an earlier one |

Not covered, so don't parse or compare these in a script:

- **Baselines.** See [below](#files-from-another-version).
- The wording of messages, the terminal output and the HTML pages of `circuit report`. Use the JSON report.
- A run that passed by mistake. When Circuit misses a failure, the fix comes in a minor release and can turn such a run red. The changelog says which runs.

## Experimental

These are new, and haven't had enough use to be promised. Any minor release can change or remove them, and the changelog says when one does. If a script depends on one, pin Circuit's minor version, such as `~1.0.0`.

| Experimental | What it includes |
| --- | --- |
| [`pairReports`](/guide/ci#comparing-two-reports) | Its options and result, and `experimentVariables` and `runConditions`, from `circuit-cli/report` |
| [`circuit report` with two reports or a folder](/guide/ci#comparing-two-runs) | The comparison and history pages, and `--experiment`. The page for one run is covered |
| [`lintJudgeCases`](/guide/judge-tests#finding-labels-that-disagree) | Its result, including the types `JudgeCaseLint` and `JudgeCaseConflict` |

## Files from another version

The three kinds of files have separate formats. Reading one says nothing about the others.

| File | This version writes | This version reads | After an upgrade |
| --- | --- | --- | --- |
| JSON report | version 2 | versions 1 and 2 | Nothing to do |
| Execution record, in `.circuit/runs` | version 2, or 3 with `state` | versions 2 and 3 | Nothing to do |
| Baseline, in `.circuit/baselines` | its own format | its own format only | Save it again when Circuit says so |

**Baselines can change format in any minor release.** They hold what this version of Circuit needs for a comparison, and reading an old one could compare the wrong things. `--compare` then stops before the run, with exit code `2`. Save the baseline again from a version of your agent that you trust, not from the change under review:

```sh
git switch main
npx circuit test --save-baseline main --update-baseline
```

Circuit never converts or replaces a baseline by itself. To keep the history of your runs, keep their JSON reports.

**An older Circuit may not read newer files.** Execution records are checked strictly, so a record with a field that an older version doesn't know is refused there. JSON reports are more forgiving: `loadReport` of 0.42.0 reads the reports of this version. Upgrade the place that reads the files first.

A record only shows what the adapter could observe. An upgrade doesn't add evidence to an old record, and a [redacted](/guide/redaction) value stays hidden. A check that needs what is missing is [inconclusive](/guide/concepts), in every version.

## Deprecated

These work in 1.x and will be removed in 2.0:

| Deprecated | Use |
| --- | --- |
| `expect(record).toSatisfy(criterion)` | `expect(record).toMeetCriterion(criterion)`. `toSatisfy` with a function is Vitest's own check, and stays |

The commands `circuit compare`, `circuit generate` and `circuit review` were [removed before 1.0](/reference/cli#removed-commands). They stop with exit code `2` and say what to use.

## Upgrading

1. Read "Breaking changes" in the changelog for each version since yours. The tables below sum them up for 0.8.0 and 0.42.0, the versions that most people installed from npm before 1.0. They have the changes that you are most likely to notice.
2. Check your Node version, then install: `npm install --save-dev circuit-cli@alpha` for the release candidate.
3. Run `npx circuit test`. A setting that no longer exists stops it, with its name. A matcher that no longer exists makes its test an error, with `Invalid Chai property`.
4. Save your baselines again, as shown above.

Your old JSON reports and records stay as they are. `circuit inspect`, `circuit report` and `circuit test --rerun` read them.

Every release is tested with an upgrade from both versions below, on Windows and Linux.

### From 0.42.0

| You have | What to do |
| --- | --- |
| Node 20 | Move to 22.12 or later. |
| An `isInfrastructure` that returns `false` for errors it doesn't know | Return `undefined` for them. `false` now makes the error the agent's failure, also a network failure, an `InfrastructureError`, or an HTTP 429 or 5xx from a model call. See [When the provider is down](/guide/live-mode#when-the-provider-is-down). |
| Baselines | Save them again. |
| Types of a custom matcher on `Assertion<T>` | Declare them on [`Matchers<R, T>`](/guide/custom-matchers). |
| A Vitest of your own that is older than 5, and custom matchers with types | Update it to version 5. Without such types it can stay. |
| `circuit test` in a subfolder, with a Vitest config above it | Name the folder: `circuit test --root .. sub/`. |
| Titles with `$name` in `test.each` | The value has no quotes now, so the test has a new ID. Update a `-t` that has the quotes. |
| `toMeetCriterion`, an async custom matcher, `soft`, or `expect(...).resolves` without `await` | Add the `await`. The test is an error without it. |
| `-t` with other capitals than the test's name | Correct them. |
| `-t` with the name of a `describe` and a test | Put ` > ` between them: `-t "refunds > pays once"`. |

For changes to Vitest's own settings, see its [migration guide](https://vitest.dev/guide/migration).

### From 0.8.0

All of the above, and:

| You have | What to do |
| --- | --- |
| `isolation`, `judges` or `generator` in the config | Delete them. Vitest already runs each test file in a process of its own. |
| `runBudget` with `enforcement`, `agent`, `evaluator` or `maxAppeals` | Delete them. [`runBudget`](/guide/budgets#run-budgets) has `modelCalls` and `cost`, for the whole run. |
| `steps` in a budget, `toHaveStepsAtMost` | `modelCalls`, `toHaveModelCallsAtMost` |
| `toHaveTotalTokensAtMost`, `toCostAtMost` | `toHaveTokensAtMost`, `toHaveCostAtMost` |
| `circuit compare` | Save a [baseline](/guide/ci#baselines), or put [two reports on one page](/guide/ci#comparing-two-runs). |
| `circuit generate`, `circuit review` | [Edit the case file](/guide/judge-tests#reviewing-cases). Files that these commands wrote still work. |
| `calibrate` and calibration reports | [Judge tests](/guide/judge-tests) |
| `appeal: { judge }`, `sample` or `appealSample` | Pass the judge itself: [`appeal: strongerJudge`](/guide/appeals). It gets the inconclusive verdicts only. |
| `processAgent` | A small adapter. See [Hard termination](/guide/budgets#hard-termination). |
| `test.extend` | `setup` and [`onCleanup`](/guide/fixtures), or Vitest's own `test`. |
| `test.for` with a timeout after the callback | Put it with the rows: `test.for(rows, { timeout })(name, callback)`. |
| `selection.rows` of `selectDataset` | The [selection](/guide/datasets) is the array now. |
| Code that reads `trials[].records` or `trials[].findings` from the JSON report | Read `trials[].attempts[]`, or use [`loadReport`](/guide/ci#reading-a-report-in-a-script). |
| Code that reads `.circuit/*.json` | Records are in `.circuit/runs/`. |

Some runs that passed in 0.8.0 don't pass now, without a change to your files:

- A trial fails when the agent calls a [forbidden tool](/guide/mocking-tools#forbidden-tools), even if it handled the error. Use `tools.forbid(name, { allowAttempt: true })` to test how it recovers.
- `critical: true` on a criterion fails the test after one failed verdict, whatever `minPassRate` is.
- Evidence that can't be saved as JSON is an error, even if the agent catches it.
- A judge test in which no case is reviewed fails.
- A `test.each` row that is `undefined` is an error, like any other row that isn't plain JSON data.
- A mistyped option, such as `--trails`, and an option that is given twice stop the command.

The other way round, a test now passes once enough trials pass for its `minPassRate`, even if others are inconclusive. In 0.8.0 it was inconclusive, with exit code `3`.
