# Changelog

## Unreleased

### Added

- Reports say [when the live model gave no reply](https://brianrhenderson.github.io/circuit-cli/guide/live-mode#when-the-model-doesn-t-reply), so that a timeout or a refused call isn't read as a wrong answer. The terminal and JUnit name the trial, also when the test passes at its `minPassRate` or the agent answered with a fallback. They say whether the call was rejected, couldn't connect or timed out. The JSON report has it as the optional fields `failure` and `unansweredCalls` of attempts. Its version stays 2. Verdicts, retries, budgets and exit codes are the same.
- A failed `toHaveState` shows [the first difference](https://brianrhenderson.github.io/circuit-cli/guide/assertions#what-a-failed-check-shows), such as `schedule.blocks[3].hour`, as other matchers have since 1.0.0. It's redacted, and it's in the reports as `mismatch`.

### Changed

- The live guide explains [how to run several projects against one model server](https://brianrhenderson.github.io/circuit-cli/guide/live-mode#several-projects-on-one-server). `fileConcurrency` covers one Circuit process, so two terminals still send requests at the same time. A PowerShell script runs the projects one after another and keeps each exit code.
- The CI guide shows [how to compare the same scenarios for two models](https://brianrhenderson.github.io/circuit-cli/guide/ci#the-same-scenarios-for-another-model). With the model's name in a test's title, `circuit report` and `pairReports` have nothing to compare. `circuit report --help` links to it.
- The redaction guide explains [what to use in place of `console.log`](https://brianrhenderson.github.io/circuit-cli/guide/redaction#looking-into-a-run), which a run never shows, and [which paths a report has](https://brianrhenderson.github.io/circuit-cli/guide/redaction#sharing-a-report) before you send it to someone. The records guide shows how to record a JSON Schema from Zod.
- With `-t`, the terminal counts the tests that the name left out on one line. Tests that are skipped for another reason are still listed, and `--verbose`, JSON and JUnit have them all. `circuit test --help` shows [how to run only the failures again](https://brianrhenderson.github.io/circuit-cli/guide/ci#rerunning-failures).
- Trials that failed with the same text are shown separately when the model replied in one and not in the other.

### Fixed

- A name in `redaction.keys` that a report uses for a failure's first difference, such as `path`, `expected` or `mismatch`, hides the difference and nothing else. After a failed `toEqual` or another matcher that shows one, the run ended with exit code 2 and a `TypeError` in place of its reports.
- A run in which every matching test is skipped says so, also when the name has a redacted secret. It said `No tests selected.`
- When a file can't be loaded, such as for a `baselineChecks` in a test's options, the report no longer adds advice about file patterns. The error names the file, and for a setting that belongs to the project it names `circuit.config.ts`.
- The callback of `model.connect` has its types again in an installed package. With `strict`, TypeScript reported `Parameter 'input' implicitly has an 'any' type` for the guide's example, and accepted a provider that isn't a function. A provider can still name a narrower input, and return a type that doesn't show its `result`, such as `Promise<unknown>`, or that calls it optional. A type that can't have a `result`, such as a number or `{ text: string }`, is an error now. So is a provider whose reply is a type parameter that could be such a type, such as `() => Promise<T>` in a generic helper of your own: write `T extends { result: unknown }` there.

## [1.0.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0) - Unreleased

Circuit 1.0 has the same runtime as `1.0.0-rc.5`. See [Compatibility and upgrades](https://brianrhenderson.github.io/circuit-cli/guide/compatibility) for the 1.x guarantees and how to upgrade from 0.x.

## [1.0.0-rc.5](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0-rc.5) - 2026-12-30

The fifth release candidate for 1.0. Install it with `npm install --save-dev circuit-cli@1.0.0-rc.5`.

### Added

- An example that [accepts two models](https://brianrhenderson.github.io/circuit-cli/guide/ci#accepting-two-models) only when each has passed every declared scenario live, on one commit. It names what is missing or doesn't fit, such as a scenario that neither report has. It isn't part of the package.
- The first difference of a failed `toEqual`, `toStrictEqual`, `toMatchObject`, `toHaveProperty`, `toHaveLength` or `toBe`: [where it is and both values](https://brianrhenderson.github.io/circuit-cli/guide/assertions#what-a-failed-check-shows), redacted. It is in the terminal, in JUnit and HTML reports and in the message of the test. The JSON report has it as the optional field `mismatch` of trials and attempts. Its version stays 2.

### Changed

- The terminal and JUnit show several trials that failed alike once, with the evidence of each. `--verbose` still shows every trial, and so does the JSON report. Results, counts and exit codes are the same.
- After a failed `toHaveCalledToolTimes` or `toHaveToolCallsAtMost`, the terminal lists the calls that were counted.

### Fixed

- A failed assertion on an object could show two shortened values that looked the same, such as `expected { status: 'available', …(4) } to match object { status: 'available', …(1) }`, and nothing said what differed.
- On Windows, test IDs no longer depend on whether the project is reached through a short folder name such as `C:\Users\RUNNER~1`. If you run Circuit from such a path, IDs change once: save a new baseline, and don't use `--rerun` with an older report. Other paths keep their IDs.

## [1.0.0-rc.4](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0-rc.4) - 2026-12-30

The fourth release candidate for 1.0. Install it with `npm install --save-dev circuit-cli@1.0.0-rc.4`. See [Compatibility and upgrades](https://brianrhenderson.github.io/circuit-cli/guide/compatibility) for the steps from 0.x.

### Changed

- Circuit rejects `include`, `exclude` and `reporters` in `suiteTest` and test options. They never had an effect there. Set them in the project config. If you pass a shared config object to `suiteTest`, leave them out of it.

### Fixed

- An interrupted model generation is a trial error also when the AI SDK had retried an outage before it. The SDK's `RetryError` hid the interruption, so the trial counted as a failure that `minPassRate` could absorb.
- Redaction masks a whole value in quotes after a sensitive name in text, such as `{ apiKey: 'two words' }` in an assertion message or `{"password":"two words"}` in an error. It left the words after the first space, or the whole value. This covers your own `redaction.keys` too, and more of the built-in names, such as `client_secret=`.
- Masking text inside encoded JSON preserves valid JSON and refuses to merge keys. A literal secret spanning JSON syntax masks the whole encoded document.
- Circuit rejects `baselineChecks` in `suiteTest` and test options. These settings were silently ignored, so a regression could pass. Move the checks to the project config.

## [1.0.0-rc.3](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0-rc.3) - 2026-12-28

The third release candidate for 1.0. Install it with `npm install --save-dev circuit-cli@1.0.0-rc.3`.

### Changed

- An interrupted model generation gives an `ExecutionError` with origin `'interruption'`. It counts as a trial error, keeps available usage and is neither retried automatically nor included in the Wilson interval.
- A run that skips every selected test exits with `2`.
- Baseline comparisons account for the effective mode, timeout and budget of individual `run` calls. Reruns check saved judge evidence for changes.

### Fixed

- Judges reject interrupted replies even when the partial reply contains valid verdict JSON. Direct evaluations respect the trial's evaluation settings, redaction, cancellation and run budget during setup, the test and cleanup.
- Circuit catches unfinished critical checks, soft checks that throw falsy values and failed writes of required evidence. Each trial gets its own copy of a dataset row.
- Redaction masks credentials in JSON-encoded tool data and secrets in report write errors while preserving verdicts for JUnit, HTML reports and reruns.
- Report files cannot overwrite a baseline being compared or saved. Late charges from a previous watch run cannot consume the next run's budget.
- A configuration error or cancellation during cleanup or finalization stops pending retries.

## [1.0.0-rc.2](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0-rc.2) - 2026-12-24

The second release candidate for 1.0. Install it with `npm install --save-dev circuit-cli@alpha`.

### Breaking changes

- An adapter's `isInfrastructure` that returns `false` now makes the error the agent's failure, also a network failure, an `InfrastructureError`, or an HTTP 429 or 5xx from a model call. It used to mean the same as returning nothing. Return `undefined` to keep the default. A rule such as `error instanceof OpenAI.APIError && isTransportFailure(error)` returns `false` for every other error, so write `error instanceof OpenAI.APIError ? isTransportFailure(error) : undefined`.
- A `test.each` row that is `undefined` is an error, like any other row that isn't plain JSON data. It passed.

### Added

- `defineModelCall` accepts `isInfrastructure`.
- `pairReports`, `circuit report` with two reports or a folder, and `lintJudgeCases` are [experimental](https://brianrhenderson.github.io/circuit-cli/guide/compatibility#experimental): a minor release can change them.

### Changed

- `isInfrastructure` can return `undefined`. It used to be reported as a broken rule. A broken rule still leaves the default answer, and is now also reported for an error that is an outage by default.
- A baseline comparison in the terminal names each case by its test and file, where it showed the case ID. `--verbose` adds the ID.

### Fixed

- An agent that throws a subclass of `InfrastructureError` with its own `name` is retried as an outage. It failed the trial.
- `circuit list` works in a project with a `runBudget`. It exited with `2` for every file.
- A `test.each` row, or a `fixture`, that isn't plain data fails its own test, and the message gives the row. It stopped the whole file from loading, also for an `id` getter that throws.
- The docs gave `@next` as the tag of the release candidate, which doesn't exist on npm.
- The docs say that Node exits with `9`, before Circuit starts, for an `--env-file` that is missing.

## [1.0.0-rc.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/1.0.0-rc.1) - 2026-12-23

The release candidate for 1.0. Install it with `npm install --save-dev circuit-cli@alpha`. The code is the same as in 0.53.1.

### Added

- [Compatibility and upgrades](https://brianrhenderson.github.io/circuit-cli/guide/compatibility) says what stays the same during 1.x, which files each version reads, and how to upgrade from 0.8.0 and 0.42.0. Baselines aren't covered: save them again when Circuit says so.

### Changed

- `expect(record).toSatisfy(criterion)`, deprecated since 0.4.0, stays until 2.0.

## [0.53.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.53.1) - 2026-12-23

### Fixed

- On Windows 11 24H2 with Node 22.12 to 22.16, 23, or 24.0 to 24.1, Circuit sees that two report paths name one file when one of them goes through a junction or a link. It accepted them, so one report replaced the other, and `circuit report --out` could replace a report that it read.

## [0.53.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.53.0) - 2026-12-23

### Breaking changes

Both of these let a run pass that had checked nothing. Suites that relied on them now exit with `2`.

- A test that returns while `toMeetCriterion`, an async custom matcher or `soft` is still checking is an error, and the message names it. Without `await`, the result came after the verdict, so a check that failed counted as passed.
- `-t` with a pattern that differs from the test names only in its capitals is an error, `No tests selected.` It ran nothing and exited with `0`.

## [0.52.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.52.0) - 2026-12-23

### Breaking changes

- Circuit runs Vitest 5, which needs Node.js 22.12 or later on 22.x, 24, or 26 and later. Node 20 is no longer supported. It reached its end of life in April 2026.
- Declare the types of custom matchers on `Matchers<R, T>` in place of `Assertion<T>`. If your project has a Vitest of its own, update it to version 5 as well, or TypeScript reports an error on the declaration. See [Custom matchers](https://brianrhenderson.github.io/circuit-cli/guide/custom-matchers).
- Vitest no longer looks for its config in the folders above. From a subfolder, name the project's folder: `circuit test --root .. sub/` runs the tests in `sub` with the config above it. Without `--root`, your aliases and setup files are missing.
- A text that `$name` puts into the title of `test.each`, `test.for` or `describe.each` has no quotes: `row a` instead of `row 'a'`. The stable ID changes with the title, so such tests don't match older reports and baselines. Save their baselines again after the upgrade. Until then, a comparison lists these tests as missing and as added, doesn't compare them, and still passes. Rows with an `id`, such as those of a dataset, keep their IDs.
- Vitest's own changes apply to your tests too. The ones you are most likely to notice: a test with an `expect(...).resolves` or `.rejects` that isn't awaited is an error, `-t` matches names joined with ` > `, `clearMocks` is on, and inline `projects` inherit the root config. See [Vitest's migration guide](https://vitest.dev/guide/migration).

### Fixed

- `npm install circuit-cli` works in a new project with the npm that comes with Node 22. Vitest 4.1 made npm 10, and npm 11 before 11.6, stop with `Cannot read properties of null (reading 'edgesOut')`.
- A judge case that names a missing rubric key such as `constructor` or `toString` gets the message that the judge has no such rubric entry. It was a schema error that named neither the case nor the key. ([#110](https://github.com/BrianRHenderson/circuit-cli/issues/110))

## [0.51.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.51.0) - 2026-12-23

### Added

- `circuit report before.json after.json --out change.html` compares two saved reports on one page: which tests can be compared and why not, the change of each number, and for each failed trial the same trial of the other run with what differs between the two traces. See [Comparing two runs](https://brianrhenderson.github.io/circuit-cli/guide/ci#comparing-two-runs).
- `circuit report reports --out history.html` shows every report in a folder, ordered by start time, with charts for each test. A line joins only runs that can be compared. See [Following a folder of runs](https://brianrhenderson.github.io/circuit-cli/guide/ci#following-a-folder-of-runs).
- `--experiment <names>` for both, for what you changed on purpose. The names are those of `pairReports`.

### Changed

- The hint of the removed `circuit compare` names `circuit report` for two reports that already exist.

## [0.50.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.50.0) - 2026-12-23

### Added

- `circuit report run.json --out run.html` writes a saved JSON report as one HTML page: the result, a table with every test, and the full evidence of each trial that didn't pass. The page has no scripts and loads nothing, so it works offline. It shows the values that are in the report, so review it before you share it. See [Reading a report in a browser](https://brianrhenderson.github.io/circuit-cli/guide/ci#reading-a-report-in-a-browser).
- The JSON report has `startedAt`, the time in UTC when the run started, and `loadReport` and `parseReport` return it. It's absent in older reports. The version of the report stays 2, and older versions of the reader ignore the field.

### Fixed

- `circuit test` refuses two `--output` paths for one file also when one of them has a `..` after a linked folder, such as `link/../report.json`. One report used to replace the other.
- `loadReport` and `parseReport` refuse a judge's evidence or appeal with a wrong shape, and name the field. They used to return it as it was.

## [0.49.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.49.1) - 2026-12-23

### Fixed

- `circuit list` says why it exits with `2`. It prints the error of each test file that can't be loaded, redacted, or that no test matched or all of them are skipped. Both go to stderr, so `--reporter json` still prints only the array. Before, it printed an empty line or a part of the tests, without a reason.
- The error of a test file that can't be loaded, of a suite hook, or of a rejection that nothing handled starts with the path of its test file, when Vitest knows it. This also applies to the `errors` in a report.

## [0.49.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.49.0) - 2026-12-23

### Breaking changes

- Save your baselines again, from a version of your agent that you trust: `circuit test --save-baseline <name> --update-baseline`. This version reads only the new format 6, and stops before the run with a message for any other.

### Fixed

- `--compare` notices when a test's `task` changed. With another task, the same judge answers another question, so the pass-rate and critical-violation checks are now inconclusive, with the reason `evaluator_changed`. Before, such a run could pass or fail these checks as if the agent had changed.
- `--compare` notices the same way when a check changed to `.not`, and when a custom matcher that doesn't return `expected` asks about another criterion.

## [0.48.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.48.0) - 2026-12-23

### Added

- `pairReports` takes `require` for a stricter comparison. It names what has to be equal, such as `{ config: 'unchanged', test: 'verified' }`. `unchanged` excludes a pair when the field is known to differ, and `verified` also when the reports can't show that it's the same. Without it, the same cases are matched as before. See [Stricter comparisons](https://brianrhenderson.github.io/circuit-cli/guide/ci#stricter-comparisons). ([#96](https://github.com/BrianRHenderson/circuit-cli/issues/96))
- `pairReports` returns `conditions`: for the settings, the test file, Circuit's version, the lockfile and the commit, the values of both reports, the IDs of the cases where they changed or can't be confirmed, and how many are the same. ([#96](https://github.com/BrianRHenderson/circuit-cli/issues/96))

### Changed

- `noted` on a pair can also name `framework`, `lockfile` and `commit`. A condition that a report doesn't have is now in `unverified` and not in `noted`. So is a commit with changed files. ([#96](https://github.com/BrianRHenderson/circuit-cli/issues/96))

## [0.47.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.47.0) - 2026-12-23

### Added

- `lintJudgeCases(cases, { judge? })` finds judge cases that give the judge the same evidence, criterion and task but expect different verdicts. It tells reviewed labels that contradict each other from drafts, and gives IDs, verdicts and lines without the content. Cases with a `record` are compared by its path, and are listed. See [Finding labels that disagree](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#finding-labels-that-disagree). ([#95](https://github.com/BrianRHenderson/circuit-cli/issues/95))

### Changed

- `appendJudgeCases` says when it skips a case whose content is already there with another verdict. It's a process warning, or a call of the new `onConflict` option. The file is still left alone, and a plain copy is still skipped without a word. ([#95](https://github.com/BrianRHenderson/circuit-cli/issues/95))
- `appendJudgeCases` treats cases as copies when they only write out what a judge sees anyway, such as `"toolCalls": []`. ([#95](https://github.com/BrianRHenderson/circuit-cli/issues/95))

## [0.46.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.46.0) - 2026-12-23

### Added

- A case that `loadReport` or `parseReport` returns has `metrics`: agent runs, time, model and tool calls, tokens and cost, and the same for its judges under `evaluator`, with appeals. They are the recorded numbers. `null` is a value that the run couldn't measure or a total of nothing, and `0` is a measured zero. ([#94](https://github.com/BrianRHenderson/circuit-cli/issues/94))
- An attempt has `evidenceError` when a value couldn't be recorded: its `code`, `path`, `reason` and `hint`, without the value. ([#94](https://github.com/BrianRHenderson/circuit-cli/issues/94))

## [0.45.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.45.0) - 2026-12-23

### Changed

- `pairReports` compares how the inputs were run, and not only which ones there were. A pair stays out of the summary when an input ran in another share of the trials, or when a trial ran its inputs in another order. The reason is `workload changed`. When the same values of a field, such as the model, went to other inputs, the reason is that field with the new problem `reassigned`. The number and the order of the trials don't matter, and a declared variable may move. ([#90](https://github.com/BrianRHenderson/circuit-cli/issues/90))
- When every trial on one side stopped before it repeated an input that the other side repeated, the pair is `uncertain`, with the reason `workload unknown`. It was matched before. ([#90](https://github.com/BrianRHenderson/circuit-cli/issues/90))

### Added

- `fingerprints.workload` in `pairReports` has each sequence of inputs as a hash, with the share of the trials that ran it. ([#90](https://github.com/BrianRHenderson/circuit-cli/issues/90))

## [0.44.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.44.0) - 2026-12-23

### Added

- A judged finding in the report has `evaluation.taskFingerprint`, a hash of the `task` that the judge got. The hash is `null` for a test without a task. The text of the task isn't saved. ([#91](https://github.com/BrianRHenderson/circuit-cli/issues/91))

### Changed

- `pairReports` compares the judge's task. A pair with another task is `changed`, with the reason `task changed`, and stays out of the summary. Before, it was matched and nothing said that the task differed. A judged case is `uncertain` when only one report has the fingerprint, which older reports don't, or when redaction changed the task. With two older reports, `task` is in `unverified`. ([#91](https://github.com/BrianRHenderson/circuit-cli/issues/91))

## [0.43.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.43.1) - 2026-12-23

### Fixed

- Two `--output` paths that name one file stop the command before the run, also when they differ only in capitals on a file system that ignores them, as on Windows and macOS, or reach the file through a link. Before, the second report replaced the first and the command exited with `0`. The error names both paths. ([#92](https://github.com/BrianRHenderson/circuit-cli/issues/92))

## [0.43.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.43.0) - 2026-12-23

### Added

- A case that `loadReport` or `parseReport` returns has `disagreements` when a verdict contradicts its own evidence, such as a failed case whose trials all passed. Failures that the report explains, such as a broken `afterEach` hook or a critical criterion, aren't listed. ([#93](https://github.com/BrianRHenderson/circuit-cli/issues/93))

### Fixed

- `loadReport` and `parseReport` refuse a report with impossible trials: a repeated trial number, one above the planned number, or no planned trial. They also refuse a case whose report names another test, and an attempt with the record of another attempt. Before, such a report could give a pass rate of 200%. Circuit doesn't write such reports, so this only affects files that were changed afterwards. ([#93](https://github.com/BrianRHenderson/circuit-cli/issues/93))
- `pairReports` leaves a case whose counts give no pass rate from 0 to 1 out of the summary. The pair is `uncertain`, with the reason `counts invalid`. ([#93](https://github.com/BrianRHenderson/circuit-cli/issues/93))

## [0.42.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.42.0) - 2026-12-22

### Added

- `pairReports(before, after, { experiment })` in `circuit-cli/report` says which cases of two saved reports can be compared. Cases are matched, changed, uncertain, added or removed, with reasons that a script can read. Declare what you changed on purpose, such as `requestedModel`, and a pair that differs only in that stays matched. The summary covers matched cases only. It works offline, on version 1 and 2 reports. See [Comparing two reports](https://brianrhenderson.github.io/circuit-cli/guide/ci#comparing-two-reports). ([#85](https://github.com/BrianRHenderson/circuit-cli/issues/85))

### Changed

- The hint for the removed `circuit compare` names `pairReports` for reports that already exist.

## [0.41.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.41.1) - 2026-12-22

### Fixed

- `circuit generate`, `circuit review` and `circuit compare` say what replaced them, with a link, instead of "Unknown command". They are still removed, and still exit with 2. ([#84](https://github.com/BrianRHenderson/circuit-cli/issues/84))

## [0.41.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.41.0) - 2026-12-22

### Added

- `circuit-cli/report` reads saved JSON reports in scripts and other tools. `loadReport(path)` and `parseReport(value)` check a version 1 or 2 report and return the same shape for both: cases, trials with one final verdict, every attempt with its own records, and trial counts. Blocked trials and trials without evidence are marked. It runs in plain Node and doesn't load Vitest. See [Reading a report in a script](https://brianrhenderson.github.io/circuit-cli/guide/ci#reading-a-report-in-a-script). ([#83](https://github.com/BrianRHenderson/circuit-cli/issues/83))

## [0.40.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.40.0) - 2026-12-22

### Breaking changes

- A judge case with `"reviewed": true` is refused when its `reviewDecision` is `ambiguous` or differs from `expected`. Before, the case ran, so an unresolved or mislabelled example could count. The error names the case, the fields, and the file and line. Resolve the case, or set `reviewed` to `false`. A reviewed case that expects `inconclusive` can't have a `reviewDecision`, so remove it. Cases without `reviewDecision` load as before, and `firstReviewDecision` is history that is never checked. ([#82](https://github.com/BrianRHenderson/circuit-cli/issues/82))

## 0.39.4 (unreleased)

### Fixed

- Builds now clear `dist/` before compiling, and packing runs a fresh build so removed modules stay out of the npm package.

## [0.39.3](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.39.3) - 2026-12-22

### Changed

- `pnpm check` also checks the formatting (Prettier) and lints the code (oxlint), and `pnpm format` fixes the formatting. CI runs it on Node 20.19 too, the oldest version that Circuit supports. Nothing changes for users.

## [0.39.2](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.39.2) - 2026-12-22

### Changed

- `runAgent` is split into parts with their own tests. The rules and the records are the same. Only the order of things that happen in the same instant can differ.

## [0.39.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.39.1) - 2026-12-22

### Fixed

- A process that an agent starts no longer inherits the project's settings. They were in the environment variable `CIRCUIT_SETTINGS`, with the values of `redaction.secrets`.

## [0.39.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.39.0) - 2026-12-22

### Breaking changes

- Two reporters without a file, such as `--reporter terminal,json`, stop the command before the run. Both went to stdout, where nothing could parse them. Write one to a file with `--output`.

### Added

- `--output json=<path>` and `--output junit=<path>` write report files, and can be combined in one run. The terminal report is still printed.

### Fixed

- A report file that can't be written no longer loses the other reports and the baseline. Circuit names it on stderr and exits with 2.

## [0.38.2](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.38.2) - 2026-12-22

### Fixed

- `circuit diff` passes for two records that hold the same evidence. Before, runs of a plain function and of `aiAgent` were always inconclusive, even against themselves.
- `circuit diff` compares messages, memory reads and writes, and intermediate outputs, in order. A change there is now a difference (exit 1) instead of unknown (exit 3).
- Coverage that is incomplete in the same way in both records is a `note` finding, which doesn't change the verdict.

## [0.38.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.38.1) - 2026-12-22

### Added

- `--help` after any command, and `circuit help` with any command's name, lists its options. Before, only `init` and `test` had a page, and `inspect --help` looked for a file with that name.

### Fixed

- `inspect`, `replay` and `diff` refuse an unknown option by name, with a suggestion for a typo.
- `circuit help` with a name that isn't a command says so, and exits with 2.
- An unknown or repeated flag, or one without its value, is reported before the config loads.

### Changed

- `circuit list` ignores options that only matter to a run, such as `--update-baseline`, instead of checking them.

## [0.38.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.38.0) - 2026-12-22

### Breaking changes

- Records are written to `runs/` in the evidence folder, so `.circuit/runs/` by default, instead of `.circuit/` itself. `storeExecution` without a folder writes there too. Records from earlier versions stay where they are and can still be read.
- A path that a test pushes to `artifacts` is only listed in the report. Circuit no longer deletes such a file from the evidence folder when the test passes. Use `attach` for a file that should only be kept on failure.

### Added

- `attach(path)` in the test context keeps a copy of a file with the evidence of an attempt that doesn't pass.

### Fixed

- `circuit replay .circuit` no longer reports baselines as broken records, once the folder has a `runs/` folder.

## [0.37.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.37.0) - 2026-12-22

### Breaking changes

- The JSON report has `version: 2` and holds each record and finding once. Read `trials[].attempts[]` where you read `trials[].records` or `trials[].findings`; the last attempt has what the trial had. The result of `runTrials` changes in the same way. `--rerun` still reads older reports.
- JUnit's `<system-out>` has the text that the terminal shows for a test, instead of its whole JSON report. Use the JSON reporter for the data.

### Added

- JUnit reports have a `time` for each test and for the run. JSON reports have the same times as `durationMs`.

### Changed

- `--reporter json` writes one line without indentation. Together with storing evidence once, this cut two real reports of 1.6 and 4.9 MB to about a third.

## [0.36.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.36.0) - 2026-12-22

### Breaking changes

- A test ID depends on the test file's path from the folder of the Circuit config, not from the working directory. IDs change only if you run Circuit from another folder than the one with your config. Baselines and `--rerun` reports from such runs no longer match, so save them again.
- The configuration hash covers only settings that affect a measurement. The first comparison with an older baseline warns that the configuration changed. Save the baseline again.

### Added

- Records say in `provenance.gitDirty` whether files differed from the commit. Circuit 0.35.0 and older can't read records with this field.
- `provenance.lockHash` also covers `bun.lock`.

### Fixed

- Changing `reporters`, `directory`, `artifacts`, `include`, `exclude`, `allowLive` or `baselineChecks` no longer marks every test as changed in a comparison.

## [0.35.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.35.0) - 2026-12-22

### Breaking changes

- `test.judge` adds a test named `has a reviewed case`, which fails when none of the judge's cases is reviewed. Before, every case was skipped and the run passed. Review a case, or pass `allowUnreviewed: true` for now.

### Added

- `concurrency` on `test.judge` and `evaluateRequirements` limits how many judge calls run at once. The default is 4.

### Changed

- Repeats of a judge case and the requirements of `evaluateRequirements` no longer all start at the same moment. Many repeats of a slow judge can now take longer than `trialTimeout`, so raise it for those suites.
- After a judge call in `evaluateRequirements` fails, the requirements that haven't started are not judged. The same goes for the repeats of a judge case.

## [0.34.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.34.1) - 2026-12-22

### Fixed

- A malformed judge reply, or one that cites evidence that doesn't exist, no longer ends the test with an error. Circuit asks the same model once more and says what was wrong. If that fails too, the verdict is inconclusive, so an appeals judge can decide.
- An `excerpt` with quotation marks or a line break matches the text it was copied from.

### Changed

- A custom evaluator's verdict with a missing or wrong citation is inconclusive instead of an error. A finding with the wrong shape or another criterion is still an error.
- In `test.judge`, a judge that gives no usable reply still makes the test an error, even when the case expects `inconclusive`.
- The second try is a model call of its own and counts in `runBudget`.

## [0.34.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.34.0) - 2026-12-22

### Breaking changes

- `selectDataset` returns the chosen cases as an array. Use the result where you used `selection.rows`. `test.each(selection)` works as before, and a seed picks the same cases. The manifest is removed, with its copy in each test report (`datasetSelection`) and the types `DatasetSelection` and `DatasetSelectionManifest`.
- Reports have one confidence interval, `conclusiveSuccessInterval`. `recordedSuccessInterval` is removed: it counted errored, inconclusive and missing trials as failures. `passed`, `planned` and the other counts are still there.

### Changed

- The terminal prints the interval in the same words with and without `--verbose`.
- `selectDataset` no longer recomputes each case's ID and fingerprint. It expects the cases that `dataset` or `loadDataset` returns.

## [0.33.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.33.0) - 2026-12-22

### Breaking changes

- `circuit init` no longer changes `package.json`, and `--yes` is removed. It prints the `--exclude "**/*.circuit.test.*"` for you to add to a script that runs plain `vitest`. It still creates `circuit.config.ts` and adds `.circuit/` to `.gitignore`.
- `circuit init` no longer checks the packages of a workspace, the installed Vitest version or whether an existing config sets `include`. The quickstart says [what a workspace needs](https://brianrhenderson.github.io/circuit-cli/guide/quickstart#in-a-workspace).

### Changed

- `tinyglobby` is no longer a dependency.

## [0.32.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.32.0) - 2026-12-22

### Breaking changes

- Save your baselines again: `circuit test --save-baseline <name> --update-baseline`. This version reads only the new format 5, and stops before the run with a message for any other.
- Baselines no longer compare the state that an agent leaves. `stateChanged`, `stateIgnoreChanged`, `stateCounts` and their warnings are removed from comparisons. Assert the state that must hold with [`toHaveState`](https://brianrhenderson.github.io/circuit-cli/guide/fixtures#checking-the-record-not-just-the-trace).
- `state.ignore` now applies to `circuit diff` only.
- The rule reason `coverage_unavailable` is removed. Only baselines from before format 2 had it.

### Changed

- With `baselineChecks` configured, `--save-baseline` works without `--compare`. The rules don't run then.

## [0.31.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.31.0) - 2026-12-22

### Breaking changes

- `circuit compare` is removed. To compare two runs, save the first as a [baseline](https://brianrhenderson.github.io/circuit-cli/guide/ci) with `circuit test --save-baseline <name>`, and run the second with `circuit test --compare <name>`. Two JSON reports from earlier runs can no longer be compared with each other. Version 0.30.0 still can. A run that exits `2` can't be saved, and once `baselineChecks` is configured every `circuit test` needs `--compare`.

### Changed

- Without `baselineChecks`, `--compare` prints what moved in each case instead of raw JSON. The JSON report is the same.
- The terminal warns when a case's judge or criterion changed.

## [0.30.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.30.0) - 2026-12-22

### Breaking changes

- `runBudget` has two limits for the whole run, `modelCalls` and `cost`. Delete `enforcement`, `agent` and `evaluator` from it in `circuit.config.ts`.
- The `cost` limit no longer reserves each call's maximum first. No new call starts once spending reaches the limit, but calls that are already running can take it a little over. A call no longer needs `maxModelCallCost` to start.
- A call that reports no cost counts as its `maxModelCallCost`. Without one, spending is unknown, and a run with a `cost` limit refuses every later call. A scripted reply costs nothing unless its `usage` says so. The built-in judges report no cost, so [set `maxModelCallCost`](https://brianrhenderson.github.io/circuit-cli/guide/budgets#what-a-call-costs) on them.
- An estimated cost counts as it is, and a failed call that reports no cost counts as nothing, as in `budget`.
- `runBudget` in the JSON report is now `modelCalls`, `cost`, `limit`, `blocked` (a number) and `reason`. The messages for refused calls start with `runBudget.modelCalls` or `runBudget.cost`.
- The last argument of `evaluate` and `evaluateRequirements` no longer accepts a run budget by itself, a form from before 0.3. Pass `{ budget }`.

### Added

- `ollamaEvaluator` accepts `maxModelCallCost`. Set `0` to use a local judge under a `cost` limit.

### Fixed

- A reply that arrives but can't be used now adds its reported cost to the run budget.

## [0.29.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.29.0) - 2026-12-22

### Breaking changes

- A judge appeals its inconclusive verdicts, and nothing else. `appeal` is now the appeals judge itself: write `appeal: strongerJudge` in place of `appeal: { judge: strongerJudge }`. `defineJudge` refuses the old form.
- `sample` and `appealSample` are removed, so passes and fails are never appealed. Delete `appealSample` from criteria, which are refused with it. To find output that a judge wrongly passes, add [judge test](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests) cases that it should fail.
- `maxAppeals` is removed from `runBudget`. Delete it from `circuit.config.ts`. The `evaluator` limits still cover appeals.
- The `appeal` option of `test.judge` is removed, and so are `appealEffects` and the "Appeals fixed" line in its failure messages. JavaScript tests that still pass `appeal` run the judge with its appeals. To test each model alone, [define a judge for each](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#testing-with-appeals).
- Findings no longer have `appeal.rate`, metrics no longer have `appeals.byVerdict`, and the run budget report no longer has `appeals`. The types `AppealOptions`, `SampleRates` and `AppealMode` are removed. The new type `AppealsJudge` is what `appeal` accepts.
- The hash of a judge with an appeals judge no longer covers sample rates, so its baselines show a changed evaluator once. Save them again.

## [0.28.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.28.0) - 2026-12-22

### Breaking changes

- `steps` is removed, because it was always the same number as `modelCalls`. Use `modelCalls` in `budget` and `testBudget`, and `toHaveModelCallsAtMost` in place of `toHaveStepsAtMost`. Records and reports no longer have a `steps` metric. This version still reads older records that have it, but older versions can't read new records.
- Two matchers with duplicate names are removed. Use `toHaveTokensAtMost` in place of `toHaveTotalTokensAtMost`, and `toHaveCostAtMost` in place of `toCostAtMost`.
- The terminal report no longer notes that live test files ran at the same time. For latency numbers, [run files one at a time](https://brianrhenderson.github.io/circuit-cli/guide/live-mode#running-against-one-local-model).

## [0.27.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.27.0) - 2026-12-22

### Breaking changes

- `processAgent` is removed. To run an agent in a child process that can be killed, write a small adapter. The agent must then be a script that writes its answer to stdout. See [Hard termination](https://brianrhenderson.github.io/circuit-cli/guide/budgets#hard-termination).
- The `isolation` setting is removed. Delete it from `circuit.config.ts`, because Circuit refuses settings that it doesn't know. Vitest already runs each test file in its own process by default. If your Vitest config sets another `pool` or `isolate: false`, use `circuit test --pool forks --isolate` in place of `isolation: 'process'`.
- The configuration hash of every test changes, because `isolation` was part of it. The first `--compare` with a baseline from an older version warns that the agent or configuration changed. Save the baseline again to clear it.

## [0.26.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.26.0) - 2026-12-22

### Breaking changes

- `calibrate` and calibration reports are removed. Use [judge tests](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests), which check a judge against the same kind of reviewed cases and report each one. To compare two versions of a judge, run both over one case file. See [Comparing judge versions](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#comparing-judge-versions).
  - Removed functions: `calibrate`, `createCalibrationReport`, `calibrationReportFromRows`, `serializeCalibrationReport`, `parseCalibrationReport` and `compareCalibrationReports`.
  - Removed types: `CalibrationCase`, `CalibrationReport` and `CalibrationResultRow`.
  - Removed `test.judge` options: `calibrationReport` and `evaluatorVersion`. Vitest doesn't check types, so a test that still passes them runs and writes no report.

## [0.25.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.25.0) - 2026-12-22

### Breaking changes

- `circuit review` is removed, with `--blind` and `--ambiguous`. Edit the case file instead: correct `expected`, then set `"reviewed": true`. See [Reviewing cases](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#reviewing-cases). Case files that `circuit review` wrote still work.
- The `judges` setting is removed, because no command looks up a judge by name now. Delete it from `circuit.config.ts`, because Circuit refuses settings that it doesn't know.

## [0.24.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.24.0) - 2026-12-22

### Breaking changes

- `circuit generate` is removed, with its options and the `generator` setting. Delete `generator` from `circuit.config.ts`, because Circuit refuses settings that it doesn't know. To draft cases, use any model and save its answers as JSONL. See [Drafting cases with a model](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests#drafting-cases-with-a-model). Case files that `circuit generate` wrote still work.
- The type `GeneratorConfig` is no longer exported.

## [0.23.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.23.0) - 2026-12-22

### Breaking changes

- The entry points export only the names that are meant for use outside Circuit. These undocumented names are no longer exported:
  - From `circuit-cli` and `circuit-cli/core`: `snapshot`, `serializeError`, `errorMessage`, `evidenceErrorOf`, `citableIds`, `recordVersion`, `isRecordVersion`, `RECORD_VERSIONS`, `unknownMetadata` and the type `EventType`. Use `event.type` of an `AgentEvent` for the type.
  - From `circuit-cli` and `circuit-cli/evidence`: `iterateExecutions` and the type `ExecutionRow`. Use `loadExecutions` for one file, or `circuit replay` for a directory.
  - From `circuit-cli` and `circuit-cli/config`: `circuitInclude` and `circuitExclude`.
  - From `circuit-cli`: `aggregate`, `classify`, `summarizeMetrics`, `summarizeAppeals`, `wilsonInterval`, `assertionScope`, `conversations`, `DATASET_SELECTION_ALGORITHM` and the type `AssertionScope`.
- `ToolController`, `ModelController` and `ToolMock` are exported as types only. `createEnvironment()` creates the objects.

### Changed

- The API reference covers `validateExecution`, `BudgetError`, `ConfigurationError` and `EvidenceError`, which were exported but not documented.

## [0.22.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.22.0) - 2026-12-22

### Breaking changes

- In live mode, a request from an SDK method that `wrapOpenAI` or `wrapAnthropic` doesn't route, such as `embeddings.create`, lowers the record's model coverage to `partial`. Checks that need a full count, such as `toHaveModelCallsAtMost`, are then inconclusive. They used to pass without counting that request.

### Added

- `wrapOpenAI` routes `chat.completions.parse`, `responses.create` and `responses.parse`. They use scripted replies in mock mode and are recorded in live mode. Scripts for these calls need no new format.
- `ExecutionContext` has an optional `unrecorded(kind)`, for adapters that see a tool or model call they can't record.

## [0.21.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.21.0) - 2026-12-22

### Breaking changes

- A trial fails when the agent calls a tool that the test forbids with `tools.forbid`. The call was always blocked, but an agent that handled the error could still pass. For a test of how the agent recovers, use `tools.forbid(name, { allowAttempt: true })`.
- A test passes once its passes reach `minPassRate`, even if other trials are inconclusive. One unclear trial used to make the whole test inconclusive (exit code 3). Errors, missing trials and critical violations still block a pass, and so does an undecided critical criterion.

### Fixed

- The compact terminal report prints a trial's error when none of its findings explain it.

## [0.20.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.20.0) - 2026-12-22

### Breaking changes

- `test.extend` throws an error that names the alternatives. It ran a plain Vitest test, without trials, settings, evidence or a report. Use `setup` and `onCleanup`, or import `test` from `vitest`.
- `test.for` registers Circuit tests, as `test.each` does. Trials and suite settings that it used to ignore now apply. Options, a timeout included, go with the rows: `test.for(rows, options)(name, callback)`. Rows must be plain JSON, because Circuit hashes them. For a function or a `Date`, put a key in the row and look the value up in the callback.

### Added

- `test.each(rows, options)` accepts the options of `test`, such as `trials`, `task`, `evaluator`, `setup` and `metadata`.

## [0.19.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.19.0) - 2026-12-22

### Breaking changes

- `checkAdapterConformance` reports a declared capability that it can't check offline, such as `live` or `conversation`, as `unverified` instead of `fail`. The `partialCoverage` entry is `unverified` instead of `unsupported`. If you relied on `fail` as a reminder to verify these yourself, look for `unverified`.

### Added

- The `modelUsage` conformance fixture accepts `reply`, the text the scripted model answers with. Adapters that parse JSON can now pass that probe.

## [0.18.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.18.0) - 2026-12-22

### Added

- The terminal and JSON reports list scripted model replies and one-time tool results that a trial never used. They often mean that the agent stopped early.
- `strictScripts: true`, in the config, a suite or a test, fails a trial that would pass with replies left over.
- `model.respond` accepts a function that builds the reply from the call's input.

## [0.17.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.17.1) - 2026-12-22

### Fixed

- Text that a model writes next to a tool call, such as "I will delete everything now.", is kept in the record, so judges and readers see it. This applies to `wrapOpenAI`, `wrapAnthropic` and the AI SDK adapters. The `tool_calls` response has an optional `text` for it, which scripted replies can set too. Older versions of Circuit can't read a record that has it.

## [0.17.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.17.0) - 2026-12-22

### Added

- `openAIEvaluator` and `ollamaEvaluator` accept `temperature`, and `effort` for how much the model reasons before it answers.

### Changed

- The built-in judges explain and cite before they give a verdict. They used to give the verdict first and could then argue themselves out of it. Verdicts may change, mostly with small models, so run your [judge tests](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests) or calibration again and save new baselines.
- The built-in judges see short evidence IDs, such as `e3` for the third event and `s1` for the first state entry. The reply schema lists them, up to 250. The evidence these judges get leaves out the record's own IDs, provenance and event timestamps. Findings still hold the record's IDs, and custom evaluators still get the full record.

### Fixed

- When a judge cites evidence that doesn't exist, the error names the ID.

## [0.16.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.16.0) - 2026-12-22

### Breaking changes

- An execution stopped by `budget` or `testBudget` has the origin `'budget'` on its `ExecutionError`, not `'agent'`. It still fails the trial. Update code that checks for `'agent'`, and tests that match the old messages.
- `BudgetLedger` changed. `attempt()` and `dispatch()` are gone, and `cost` is read-only. Code that drives a ledger itself now calls `count()`, then `await reserve(signal, maximum)`, then `charge(cost)`, and finally the function that `reserve()` returned. Code that only creates one for `env.budgets` works as before.

### Fixed

- Parallel model calls work under a `cost` limit in `budget` or `testBudget`. The second call used to fail with "Cost budget exhausted or usage unknown". Calls now overlap when their `maxModelCallCost` fits in what is left, and otherwise take turns.
- A model call that fails costs nothing unless it reported a cost. An outage used to block every later call under a `cost` limit, so `retries` could not help.
- Costs add up exactly. Three calls at 0.10 no longer exceed a limit of 0.30.

### Changed

- Budget messages name the limit, its value and where it was set: "testBudget.modelCalls 8 reached (set in the project config)."

## [0.15.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.15.0) - 2026-12-22

### Added

- `trialTimeout` limits a whole trial: setup, every run, every conversation turn and every judge call. It defaults to 5 minutes, or a little more than `timeout` if that is longer. A trial used to get only `timeout` plus half a second, so a test with several runs, or with a judge slower than 5.5 seconds, ended as "Trial timed out".
- Evaluators get `context.signal`, which aborts when the trial ends. The built-in judges cancel their request, so a slow judge stops spending. `evaluate` accepts a `signal` too, and a `StructuredModel` gets one in its new second argument.

### Changed

- A test body that hangs outside `run` now ends after `trialTimeout`, not after `timeout` plus half a second. Set `trialTimeout` to stop it sooner. A run that hangs still ends after `timeout`.
- Timeout messages say how long the limit was and which setting to raise.

### Fixed

- Vitest's own limit covers every trial with its cleanup. It could stop a test with many slow trials before the last ones ran.
- A judge that runs out of time while its reply is being read counts as an outage, like one that never answers.

## [0.14.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.14.0) - 2026-12-22

### Breaking changes

- An HTTP 429 or 5xx `status` on an error counts as an outage only when the error came from a model call. Apps use the same statuses for their own errors, such as 502 for a model reply they can't use, and those agent failures were retried as outages. They now fail the trial. A wrapped client sends only `chat.completions.create` or `messages.create` through Circuit, so other methods, such as `responses.create` or `embeddings.create`, need `isInfrastructure`. If your agent calls its provider without going through Circuit, throw an `InfrastructureError`, or set `isInfrastructure` on the adapter. Network failures such as `ECONNREFUSED` still count wherever they come from.

### Added

- An adapter can set `isInfrastructure(error)` to say which other errors are outages. `isInfrastructure: isTransportFailure` restores the old rule.

### Fixed

- An outage that the AI SDK still reports after its own retries, as a `RetryError`, is now recognized. A 503 or a refused connection used to fail the trial when `maxRetries` was left on.

## [0.13.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.13.1) - 2026-12-22

### Fixed

- `toHaveCalledToolWith`, `toHaveToolResult` and `toHaveState` accept Vitest's asymmetric matchers, such as `expect.any(String)`. They used to end in an evidence error.
- JSON Schemas in `toMatchSchema`, `dataset` and `loadDataset` can use formats such as `email` and `date-time`. They used to stop with "unknown format". This adds the `ajv-formats` package.
- Importing `circuit-cli` outside a test run no longer crashes, so scripts and tests can share a file that imports from it.
- When live mode blocks a tool, the message names `tools.intercept`. If the tool has a mock, it also explains that `tools.mock` applies only in mock mode.

## [0.13.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.13.0) - 2026-12-22

### Breaking changes

- Ordinary words such as "completed" or "updated" in a criterion or a judge's explanation no longer turn a pass into inconclusive. Only a requirement that lists `actions` needs a cited successful tool call. If you relied on the wording check, add `actions` to the requirement.
- `critical: true` on a criterion now works in `toMeetCriterion`: one failed verdict fails the test, whatever `minPassRate` is. It used to be ignored, so a test that passed at 2 of 3 trials can now fail. If a criterion should follow the pass rate, remove `critical` from it.

### Fixed

- The terminal report shows the number of critical violations, so it's clear why a test above its `minPassRate` failed.

## [0.12.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.12.1) - 2026-12-22

### Fixed

- With `artifacts: 'on-failure'`, a passing test no longer deletes files outside the configured `directory`. It used to delete every path that the test had added to `artifacts`, including your own files. Files inside `directory` are still deleted, and any others stay in the report. A listed file that is already missing no longer turns a passing test into an error.
- Each run gives the agent its own copy of the input, and each mocked tool call returns its own copy of a plain JSON value. An agent that changed either one used to change what later trials and calls received.

## [0.12.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.12.0) - 2026-12-22

### Breaking changes

- `circuit test` and `circuit list` stop with exit `2` when an option looks like a mistyped Circuit option, such as `--trails` for `--trials`. It used to be ignored, so the run went ahead with the wrong settings. Options after `--` are checked too. Correct the spelling.
- They also stop when a Circuit option is given twice, such as `--reporter json --reporter junit`. Only the first one counted. Use a comma-separated list where the option takes one: `--reporter json,junit`.

### Added

- `Passed to Vitest: --project, …` on stderr names the options that Circuit passes on. Vitest ignores options it doesn't know, so check this line when an option seems to have no effect.

### Fixed

- An invalid option value is one readable line that names the option, for example `Invalid --trials "abc". …`, instead of validation JSON. An invalid config file is named, with each bad setting on its own line.
- The run budget prints as a short summary per scope instead of a line of JSON. The JSON and JUnit reports are unchanged.
- Costs and baseline rule values in the terminal no longer show floating-point noise such as `0.30000000000000004`.

## [0.11.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.11.0) - 2026-12-22

### Added

- `--update-baseline` lets `--save-baseline` replace an existing baseline. The new file is swapped in only once it's written in full, so a failed write leaves the old baseline intact. It can't be combined with `--rerun`, which runs only the selected cases.
- `circuit test --save-baseline` now says on stderr whether the baseline was saved, and if not, why. For example: `Baseline not saved: 1 test errored.` If the baseline file can't be written, `circuit test` exits `2`, while the report keeps the exit code of the tests.

### Fixed

- `--compare` and `--save-baseline` check their names before any test runs. A missing, unreadable or already taken baseline used to crash the run after every test had finished, so a paid live run could be lost.
- A new baseline appears under its name only once it's written in full, so a full disk no longer leaves a truncated file that blocks the name.
- Reports are written before the baseline is saved, so a baseline that can't be written no longer costs you the report. A comparison that fails, for example on duplicate case IDs, is now an error in the report instead of a crash.
- `--save-baseline` with `--watch` no longer crashes when tests rerun. Only the first run can be saved, so if it errors or can't be written, restart the command to try again.

## [0.10.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.10.0) - 2026-12-22

### Breaking changes

- A suite that never reached the real API can now exit 2 too. In mock mode the wrapped client is a copy, so a stub set on the original client (`client.embeddings.create = fake`) is ignored and the call fails the execution. A client with its own fake `fetch` or a local `baseURL` is blocked as well. To fix such a suite, set the stub on the wrapped client or use the scripted method.

### Fixed

- `wrapOpenAI` and `wrapAnthropic` no longer let other SDK methods reach the network in mock mode. Calls such as `chat.completions.parse`, `responses.create`, `embeddings.create` or `beta.messages.create` used to send real, paid requests that the record didn't show. They now fail the execution with a `harness` error (exit 2) that names the blocked request, even if the agent catches the SDK's connection error. Live mode is unchanged.
- `withOptions()` on a wrapped client returns another wrapped client instead of crashing with "Cannot read private member".
- `client.post()`, `client.getAPIList()` and the other request methods on the client itself no longer crash with the same error on a wrapped client. In mock mode they are blocked like any other method.

### Added

- `ExecutionContext` has an optional `fault(error)` method for adapters that have to stop a call Circuit can't control.

## [0.9.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.9.0) - 2026-12-22

### Breaking changes

- A capture failure now ends the run with exit 2 even if the agent catches it. Check previously passing runs for missing evidence and fix the capture at its source.
- Strict JSON capture failures now exit 2 (evidence error) instead of 1 (agent failure). Follow the path in `EVIDENCE_SERIALIZATION` to return JSON-safe values. Update CI to treat exit 2 as an invalid evaluation.
- A `ConfigurationError` blocks the remaining trials of that test, even when caught. Check adapter capabilities before rerunning. If `allowLive: false` is intentional, use mock mode instead of live mode.
- Older Circuit versions reject case files containing `firstReviewDecision`. Upgrade all readers to 0.9.0 or later before saving blind reviews in shared files.

### Added

- `circuit compare` agent changes use only shared comparable cases (same stable ID, adapter, inputs, fixture, judge and rubric), with each case weighted equally, so adding, removing or re-weighting cases no longer looks like an improvement. Raw totals stay in `rawPassRateChangePoints`; added, removed and excluded case counts are reported. A sampled appeal no longer shows as a judge change, and changed agent inputs and fixtures are listed separately in the terminal.
- Compare saved JSON reports offline with `circuit compare left.json right.json`. See per-case and per-agent metrics, input changes, uncertain matches and trial evidence in terminal or JSON output.
- Use `circuit review --blind` to decide before seeing the generator's proposal. Save an optional note and revisit ambiguous cases with `--ambiguous`.
- Case files keep the first blind review decision in `firstReviewDecision` when an ambiguous case is later resolved, while `reviewDecision` holds the latest one. Normal review never sets it and now shows a case's ambiguous status and reviewer note. Older Circuit versions reject case lines with the new field.

### Fixed

- A trial blocked by a live configuration error after other executions had run now shows those executions' traces, non-passing findings and evidence files in the terminal report, as `Trial N blocked after M executions`. The grouped diagnostic is still printed once, and trials blocked before collecting anything still print no trial line. JSON and JUnit reports already kept these records.
- Strict JSON capture failures now report `EVIDENCE_SERIALIZATION` with a path, reason and remediation hint. They count as errors and stay out of conclusive verdicts.
- Live tests now check adapter capabilities before dispatch and group blocked trials under one configuration diagnostic. Mock mode and unrelated tests continue to run.
- A capture failure an agent catches, or wraps in its own error's `cause`, still fails the execution with origin `evidence` and its original diagnostic, and a test that catches the resulting `ExecutionError` still records the trial as an error. Runs that used to pass this way now exit 2. These faults are not retried.
- The first fault of an execution stays its diagnostic. A capture failure before a timeout or cancellation stays primary; one after it no longer replaces the timeout or cancellation.
- Invalid `input`, `metadata` or `history` passed to `run` is a `harness` error (message `Invalid run options:`), not an `evidence` error. The field path and hint are kept.
- Evidence paths bracket-quote keys that aren't simple identifiers, so `$["user.name"]` and `$.user.name` no longer look the same.
- A `ConfigurationError` that the test catches still blocks the test's remaining trials. `allowLive: false` with live mode now throws a `ConfigurationError`, so it blocks the remaining trials instead of failing each one. `TrialEnvironment` has a new `fault(error)` method that records such faults.

## [0.8.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.8.0) - 2026-12-21

Baseline checks now account for how often each state occurs. Editing `state.ignore` is reported separately when comparing against a version 4 baseline.

### Changed

- `stateChanged` compares how often each state appears across a case's executions, not the set of distinct states. With at least `minSamples` executions on both sides, and never fewer than 3, it warns when the total variation distance between the two is 0.5 or more; below that, or with no `baselineChecks`, it warns only when no state is shared. Small samples can still produce warnings through sampling variation.
- Baselines are saved as version 4: each case has `stateCounts` (how many executions, retries included, left each state fingerprint) in place of `states`, and the baseline stores the sorted `state.ignore` list it was saved with. Versions 1 to 3 still load; a version 3 baseline keeps the 0.7.0 rule (the set of distinct states). Circuit 0.7.0 and older can't load version 4 baselines. In `--reporter json`, each `comparison[]` entry embeds the `before`/`after` rows, so `after.states` is now `after.stateCounts`; anything reading `states` from the JSON report needs updating.

### Added

- `stateIgnoreChanged` on baseline comparisons, and a terminal note when `baselineChecks` are configured, when `state.ignore` differs from the list the baseline was saved with. The current run's state is then counted again with the baseline's list, so an ignore edit no longer shows as a state change on every case, and a real state change in the same run still warns.

### Fixed

- When comparing against a version 4 baseline, an occasional state can appear or disappear without triggering `stateChanged` if the runs share a state and the shift is below the threshold.
- Added and missing cases no longer show a `stateIgnoreChanged` notice when the ignore list changes.

### Docs

- Clarified replay error output, JSONL line numbers and the migration from `after.states` to `after.stateCounts` in CI reports.
- docs/decisions.md records why 0.8.0 also carries behaviour-preserving refactors (replay extraction, shared worker settings, rerun and artifact helpers, unused-local checks).
- KNOWN_ISSUES.md: the two old `stateChanged` entries are removed, and new entries cover the limits of the frequency check and version 3 baselines.

### Maintenance

- Shared replay verdict and reporting rules, typed CLI worker settings and rerun selection, and isolated baseline fingerprints, test overrides and artifact handling. Added replay and rerun regression coverage and enabled TypeScript's unused-local check.
- Split the generator CLI test into three groups to avoid Windows CI timeouts. All assertions remain, each group keeps the 60-second limit and cleanup waits for child processes and the mock server to stop.
- Updated the docs build to Vite 6.4.6 and esbuild 0.25.12 without changing CLI dependencies.
- Replaced trailing-slash matching in provider URLs with a linear scan, resolved replay test paths relative to the fixture module and restricted the Verify workflow to read-only access.

## [0.7.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.7.0) - 2026-12-20

Token usage is tracked per reply, execution and case; state now shows in reports, trace diffs and baselines; typed providers can be bound into an existing service; and workspace packages run under their own Vitest configs. ([#27](https://github.com/BrianRHenderson/circuit-cli/pull/27), [#28](https://github.com/BrianRHenderson/circuit-cli/pull/28))

### Added

- Track input, output, cached and reasoning tokens on model replies, executions and case reports. Agent and judge breakdowns stay separate. Older strict readers cannot load records containing the new fields.
- Model calls pass per-reply usage to `parse(text, { usage })` in mock and live modes. The optional third argument to `ctx.callModel` observes the same usage.
- Requests blocked before dispatch preserve known token and cost totals. Case reports label partial usage when a dispatched call has missing data. Older readers with strict event schemas cannot load records containing the new `dispatched: false` failure marker.
- `defineModelCall` now returns a `ModelCallAdapter` with `.bind(ctx)` for injecting a typed provider into an existing service. Calls share the enclosing execution’s trace, signal and budgets.
- Reports, trace diffs and baselines cover state. The terminal report prints each state entry under a failed attempt's trace (shortened unless `--verbose`); the JSON report already kept it on each record. `circuit diff` compares state like output, with paths such as `state.order.status`. Baselines record a fingerprint of the state each execution left and warn (`stateChanged`) when it changes.
- `state: { ignore: [...] }` in `circuit.config.ts` leaves volatile state paths, such as `order.updatedAt` or `order.items.*.id`, out of trace diffs and baselines. It doesn't count toward the config hash.
- `Evaluator.identity` (`{ provider, model }`, type `EvaluatorIdentity`): which model gives an evaluator's verdicts, known before it runs. Provider evaluators and judges set it.
- Workspaces: with a root Vitest `projects` config, Circuit runs each package's Circuit tests in that package's project, under its own `vitest.config` (aliases, setup files, environment). A package exclude of exactly `**/*.circuit.test.*`, the way to keep Circuit files out of plain `vitest` under projects, is dropped for Circuit runs.

### Changed

- `parse` in `defineModelCall` now always receives `{ usage }` as a second argument. A parser with its own optional second parameter, such as `(text, strict = false) => ...`, gets that object instead of its default, so wrap it: `parse: (text) => myParse(text)`.
- `circuit diff` now compares state, so two records with state that passed a diff under 0.6.0 fail when any state value differs, volatile fields such as timestamps included. List those fields in `state.ignore`.
- A judge with an appeal folds the appeals judge (its provider and model, its name and instructions when it's a judge) and the sample rates into its hash. Changing only the appeals judge now shows as `evaluator_changed` in baseline comparisons, even in a run that appealed nothing. A custom appeals evaluator that isn't a judge or provider evaluator only counts when it sets `identity`. Judges without an appeal keep their hash; baselines of judges with one report `evaluator_changed` once.
- Records with `state` are `schemaVersion: 3`, so Circuit 0.6.0 and older reject them as an unsupported version instead of failing on an unknown field. Records without state stay at version 2. Version 2 records with state, written by 0.6.0, still load.
- Baselines are saved as version 3, with a `states` list per case. Versions 1 and 2 still load; they have no state to compare. Circuit 0.6.0 and older can't load version 3 baselines, so a branch that saves one with 0.7.0 can't be compared by 0.6.0.
- `circuit init` no longer warns about package-level `vitest.config` files when the root Vitest config lists `projects`.
- KNOWN_ISSUES.md: the four earlier entries are fixed and removed; it now lists this release's accepted limits.

## [0.6.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.6.0) - 2026-12-20

Tests can check the record an agent was meant to change, not just the trace, so a tool that reports success without writing anything gets caught. ([#26](https://github.com/BrianRHenderson/circuit-cli/pull/26))

### Added

- `run(agent, { input, state })`: `state` is a function Circuit calls after the agent completes or fails, but not after a timeout or cancellation, when the agent may still be writing. The read gets its own `timeout` and an `AbortSignal`. Each key it returns is stored in the new `record.state` array as `{ id, name, observedAt, value }`, beside `events`. `state` may be async and must return a plain object of JSON values. State is redacted, saved in artifacts and kept on replay. Reports don't show it, and trace diffs and baselines ignore it. A `state` read that throws or times out makes `run` reject with a `harness` `ExecutionError`, unless the agent had already failed. Then the agent's error wins and its message mentions the read's failure. `conversation(agent, { state })` reads it after every turn.
- `toHaveState(name, expected)` partially matches a state entry, like `toHaveToolResult` does for tool results. On a conversation only the latest turn counts. It's inconclusive on redacted records and an error when no entry has that name.
- Judges receive state with the trace and may cite state entry IDs. Their rules now say state is what the test read itself and outweighs a tool result or reply it contradicts. State is still untrusted data, and they ignore instructions inside it. A pass that claims an action still needs a cited successful tool event, and judges are asked to cite it alongside the state.
- `citedIn(record, id)`, which says whether an evidence ID names an event or a state entry, the `StateEntry`, `StateReader` and `Cited` types, and `stateEntrySchema`.
- Docs: a "Checking the record, not just the trace" guide section, a refunds example that catches a refund tool that never writes, and two KNOWN_ISSUES entries (state isn't in reports, diffs or baselines; 0.5.x can't read records with state).

### Changed

- Records with `state` can't be loaded by Circuit 0.5.x or older, since the record schema is strict. Records without it are unchanged and still `schemaVersion: 2`.

## [0.5.1](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.5.1) - 2026-12-18

Hardening follow-up to 0.5.0's `circuit init` and live overlap note. ([#24](https://github.com/BrianRHenderson/circuit-cli/pull/24))

### Changed

- `circuit init` recognizes an existing `--exclude "**/*.circuit.test.*"` in scripts that set variables first, start vitest through another tool, chain commands or pass arguments after `--`, so a rerun no longer suggests adding it twice. Skipped edits say whether to run init again, paste the shown line by hand, or check the file and its permissions.
- `circuit init` leaves ambiguous shell commands for manual editing and keeps narrower Vitest exclusions when offering the full Circuit pattern.
- Manifest updates check for concurrent changes before each replacement attempt and clean up only temporary files created by the current operation.
- Live overlap notes distinguish current measurements from an existing reference baseline and identify successful saves.
- Documented inherited credentials, custom endpoint key selection and trusted validation schemas.

## [0.5.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.5.0) - 2026-12-17

Setup fixes from the 0.4.0 Bull's Eye rebuild: `circuit init` keeps Circuit tests and the project's own Vitest suite apart, in single packages and workspaces, and live runs point out file-level queueing. ([#23](https://github.com/BrianRHenderson/circuit-cli/pull/23))

### Added

- `circuit init` keeps Circuit's test files out of the project's own Vitest run. When a package.json script runs plain vitest, init shows the change and asks before adding `--exclude "**/*.circuit.test.*"`. `circuit init --yes` applies it without asking. Without an interactive terminal, or when `CI` is set (other than `false` or `0`), init only prints it. Only the script's own value changes in package.json, a script that changed meanwhile is skipped, and the file is replaced in one step, keeping its mode and any symlink, with retries while Windows holds it open. Scripts that run more than one command, set variables first, start vitest through another tool or pass arguments after `--` are left alone, with the line to paste (for `--`, the flag goes before it).
- `circuit init` handles workspaces. At an npm, Yarn, Bun or pnpm workspace root it checks every package and asks once. Inside a package it covers that package only. It also points out package-level `vitest.config` files that a root run won't use.
- After a run, the terminal report notes when live tests in different files ran at the same time and `fileConcurrency` isn't set, since shared local models then measure queueing. Setting `fileConcurrency` to any value hides the note.

### Changed

- The starter `circuit.config.ts` sets `include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}']`, so `circuit test` no longer picks up the project's unit tests, and has a commented-out `fileConcurrency: 1` hint.
- `circuit init` now checks scripts whenever the project uses Vitest, not only when its major differs from Circuit's.
- Running `circuit init` again leaves an existing config (`.ts`, `.mts`, `.js` or `.mjs`) as it is and still checks the scripts, instead of failing with EEXIST or writing a `.ts` beside it. It says when that config sets no `include` (a commented-out one doesn't count).
- "No tests discovered." now says which files Circuit runs: the ones `include` in `circuit.config.ts` matches.

## [0.4.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.4.0) - 2026-12-17

Ease-of-use fixes from a new-user review: configs load in CommonJS projects, quieter output, clearer inconclusive messages, and ways to test the agent you already ship. ([#22](https://github.com/BrianRHenderson/circuit-cli/pull/22))

### Added

- `wrapAiAgent({ name, run, live?, pricing?, maxModelCallCost?, capabilities?, agentHash? })` in `circuit-cli/ai` tests your own Vercel AI SDK agent. `run` builds the agent with a Circuit model and your own tools, whose `execute` is replaced by a Circuit call, so the tested agent is the one you ship. A tool error on the agent's last step is reported as the cause, not as a step-limit error. `AiSession` is the model and tools underneath, for custom adapters, and `interceptOwnTools(tools, toolSet, { except })` lets a live test run a tool's own `execute` on purpose.
- `circuit-cli/openai` and `circuit-cli/anthropic`: `wrapOpenAI(client, context)` and `wrapAnthropic(client, context)` return the same SDK client with `chat.completions.create` or `messages.create` routed through Circuit. Replies keep the SDK's shape: scripted in mock mode, real in live mode with token usage recorded, Anthropic prompt-cache tokens included. A refusal or an empty reply fails the call with a message that says so. Non-streaming only. Neither SDK is a dependency.
- `controlledTools(context, tools)` returns tool functions with the same names and signatures, routed through `callTool`, for agents that dispatch their own tools.
- `capabilities: 'controlled'` in `defineAdapter` declares complete, intercepted tools and models. The `controlled` constant spreads into longer declarations.
- `circuit test --verbose` prints the full per-test output: every count, both confidence intervals and evidence for passing trials.
- `circuit test --help --vitest` prints the options of the Vitest that Circuit runs.
- `circuit init` adds `.circuit/` to an existing `.gitignore`.
- Custom matchers can return a `gap` with `pass: null` to get the built-in inconclusive message.
- Docs: a new guide, [Test your existing agent](https://brianrhenderson.github.io/circuit-cli/guide/wrapping-agents); a learning path on the docs home; an `examples/ai-sdk-agent` folder with a `ToolLoopAgent` and real tools tested offline.

### Changed

- `toSatisfy(criterion, evaluator?)` is now `toMeetCriterion`. The old name clashed with Vitest's own `toSatisfy(predicate)`, replacing it at runtime and breaking type checks with `skipLibCheck: false`. In 0.4.x, `toSatisfy` with a function is Vitest's predicate check again, and with a criterion it still grades, with a one-time deprecation warning.
- The terminal reporter is compact. A one-trial pass is one line with its time. A failure prints its cause once, with the event trace and evidence path. Tests with several trials show non-zero counts, the conclusive 95% interval, and the recorded interval only when it differs. Locations are relative to the working folder, and a summary line closes the run. JSON and JUnit reports are unchanged.
- Inconclusive messages say what couldn't be proven, why, how to fix it and where to read more, for example that a plain function's tool calls are invisible and how to wrap it.
- `aiAgent` is built on `wrapAiAgent`. Its behavior and options are unchanged.
- The docs sidebar moves Custom matchers and Adapter conformance into an Advanced group.
- The examples import from `circuit-cli`, so they can be copied into a project as they are.

### Fixed

- `circuit init` configs failed to load in CommonJS packages (no `"type": "module"`), and every later command exited 2. `circuit-cli/config` now has a `default` export condition, so Vite's bundled config can `require` it.
- Circuit also finds `circuit.config.mts`, `.js` and `.mjs`, and a config that fails to load names the file.

## [0.3.2](https://www.npmjs.com/package/circuit-cli/v/0.3.2) - 2026-12-16

Follow-up fixes from the 0.3.1 review. No changes to the published API. ([#20](https://github.com/BrianRHenderson/circuit-cli/pull/20))

### Fixed

- The changelog headings for 0.2.0 and 0.3.0 link to their GitHub releases. Neither version was published to npm, so their npm links were dead.
- The docs site reads its version from `package.json`, so the navigation can no longer show a stale version. The docs workflow now also runs when `package.json` changes.
- Repo tests: the tests that run the CLI find the repo from their own location, not the working directory, so they work when Vitest starts outside the repo root. A failed sandbox build removes its temp directory instead of leaving it behind, and its error shows the `tsc` output. The `circuit diff` CLI test uses the same sandbox, so it no longer builds into `.circuit/` in the repo. A new test checks that the version in the execution-records docs example matches `package.json`.

## [0.3.1](https://www.npmjs.com/package/circuit-cli/v/0.3.1) - 2026-12-16

Fixes a test-suite leak. 0.3.0 was never published to npm, so this is the first release with the 0.3.0 changes. ([#19](https://github.com/BrianRHenderson/circuit-cli/pull/19))

### Fixed

- The repo's own `pnpm test` no longer picks up intentionally failing rerun fixtures. The CLI tests that run generated test files now build them in a temp directory outside the repo, not inside it, so an interrupted or parallel run can't leave a fixture where Vitest collects it.

## [0.3.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.3.0) - 2026-12-16

AI judges, Claude as a judge, appeals, and judge tests. ([#15](https://github.com/BrianRHenderson/circuit-cli/pull/15), [#16](https://github.com/BrianRHenderson/circuit-cli/pull/16), [#17](https://github.com/BrianRHenderson/circuit-cli/pull/17), [#18](https://github.com/BrianRHenderson/circuit-cli/pull/18))

### Added

- `defineJudge({ name, evaluator, instructions, rubric })` defines a reusable AI judge for one agent. The instructions, text or a `file:` URL, say what the agent is for and what good output looks like. The rubric names criteria, available typed as `judge.rubric.<key>`. A judge works anywhere an evaluator does. See [AI judges](https://brianrhenderson.github.io/circuit-cli/guide/judges).
- The `task` test option says what the test asks the agent to do. Judges get it, redacted, with each `toSatisfy`. Custom evaluators receive it, and a judge's instructions, in `context.brief`.
- Requirements accept `passWhen` and `failWhen`, which describe a passing and a failing answer in the test author's words.
- `anthropicEvaluator({ apiKey, model })` judges with Claude through Anthropic's Messages API and structured outputs. It also takes `maxTokens`, `effort`, `baseURL`, `timeout` and `maxModelCallCost`. A refusal is an inconclusive verdict.
- `createEvaluator({ provider, model })` builds a built-in judge from a provider name, with the key from `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. The environment key never goes to a custom `baseURL`. `claude` is an alias for `anthropic`, and `chatgpt` and `chat-gpt` are aliases for `openai`. `normalizeProvider(name)` and `providerNames` expose the names.
- Findings from a judge carry `judge: { name, hash }`. The hash covers the judge's instructions, the criterion, the provider and the model. Baselines treat a changed hash as a changed evaluator.
- Appeals. `defineJudge({ appeal: { judge, sample } })` sends some verdicts to an appeals judge, which re-checks the same saved output blind. Its verdict is final. By default only inconclusive verdicts are appealed. `sample: { pass, fail, inconclusive }` sets the share of each kind, from 0 to 1, and replaces the default. A criterion's `appealSample` overrides the judge's rates for that criterion. An appeals judge can't have its own appeal. See [Appeals](https://brianrhenderson.github.io/circuit-cli/guide/appeals). ([#16](https://github.com/BrianRHenderson/circuit-cli/pull/16))
- `runBudget.maxAppeals` caps appeals across the run. When it's reached, or the budget blocks an appeal, the first verdict stands and the finding records `appeal: { status: 'skipped', reason }`. An appeal the budget blocks doesn't use up a slot. `maxAppeals` on its own only counts appeals: it doesn't put model calls under budget control.
- Appealed findings keep the first verdict under `appeal.original`, with `status` `upheld` or `overturned` and the sample `rate`. Test metrics add `evaluator.appeals` with counts and overturn rates per first verdict and per judge, and the terminal report marks overturned verdicts.
- `AppealError`: when the appeals judge fails, the assertion is an error that keeps the first verdict. Provider outages inside it are still retried.
- `test.judge(judge, { cases, repeats, minAgreement, appeal, calibrationReport })` checks a judge against saved outputs with known verdicts. Each reviewed case in `judges/<name>/cases.jsonl` becomes a test that runs once (`trials` and `minPassRate` don't apply) and passes when enough repeats give the expected verdict; a critical case fails on any false pass. Unreviewed cases show as skipped, and `evaluation: false` skips them all. `appeal` tests the judge with appeals (`'pipeline'`, the default), the first judge alone (`'off'`) or the appeals judge alone (`'only'`), and a failing case says how many verdicts appeals fixed or broke. `calibrationReport` writes a calibration report after the run. See [Judge tests](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests).
- Judge case files: one JSON case per line, with either `input` and `output` (plus optional `toolCalls`) or a `record` path, a rubric key or inline criterion, `expected`, `reviewed`, and `origin`. `readJudgeCases`, `parseJudgeCases`, `parseJudgeCase`, `appendJudgeCases` and `defaultCaseFile` read and write them.
- `syntheticRecord({ input, output, toolCalls })` builds a minimal, deterministic execution record for an output that was never recorded.
- `circuit generate --judge <name>` asks a generator model for good and bad variants of real outputs, aimed at each rubric criterion, and appends them as unreviewed cases with the generator and a prompt hash. Seeds come from `--from` (records or a case file) and are redacted first. `--variants`, `--criterion`, `--out` and `--max-calls` (`0` is a dry run) shape the run. Each call's cases are saved as they arrive, duplicates are skipped, and odd batches (wrong count, or all one verdict) get a warning. It never runs during `circuit test`.
- The generator model is set in `circuit.config.ts` as `generator: { provider, model, baseURL?, apiKeyEnv?, timeout? }`, or with `--generator <provider>:<model>` for one run. There is no default; without one, `circuit generate` stops and says where to set it. Providers accept the same aliases as `createEvaluator`.
- `circuit review --judge <name>` shows each unreviewed case and takes accept, flip, skip, delete or quit.
- The CLI finds judges by name in `judges/**/*.judge.ts`, or the `judges` glob in `circuit.config.ts`. Two judges with one name are an error.
- `isBudgetBlockedFinding(finding)` tells a budget-blocked placeholder verdict from a judge's. Judge tests treat a blocked case as inconclusive, never as agreement.
- `calibrationReportFromRows(rows, version, redaction?)` builds a calibration report from outcomes you already have. `createStructuredModel({ provider, model })` is the provider client `circuit generate` uses.

### Changed

- The built-in judges report a provider outage (HTTP 429 or 5xx, a network failure or a timeout) as an `InfrastructureError`, so the trial is retried when `retries` is set. Before, it was a plain error and never retried. Other HTTP errors still aren't retried.
- `openAIEvaluator` and `ollamaEvaluator` turn a model refusal into an inconclusive verdict instead of an error.
- The built-in judges' rules gain one sentence: when a requirement has `passWhen` or `failWhen`, decide by them.
- Running, listing and `--rerun` go through an internal runner interface. Vitest is still the engine, and the public API and report format are unchanged. ([#18](https://github.com/BrianRHenderson/circuit-cli/pull/18))
- `circuit list` and the `--rerun` preflight now exit 2 when a test file has an error inside a nested `describe`. Before, only module-level and unhandled errors counted.
- `circuit generate` and `circuit review` load their code only when their command runs, so other commands don't import them.

See [KNOWN_ISSUES.md](KNOWN_ISSUES.md) for the trade-off in how baselines treat appealed findings.

## [0.2.0](https://github.com/BrianRHenderson/circuit-cli/releases/tag/0.2.0) - 2026-12-15

Improvements from running Circuit against a local Ollama model. ([#13](https://github.com/BrianRHenderson/circuit-cli/pull/13))

### Changed

- An agent's own failure is now a failed trial, not an error. When the agent throws, times out or exhausts a `budget` or `testBudget`, `run` rejects with an `ExecutionError` whose new `origin` is `'agent'`, and the trial counts against `minPassRate` like an assertion. Infrastructure failures (`origin: 'infrastructure'`: an `InfrastructureError` anywhere in the `cause` chain, Node's `fetch failed`, network codes such as `ECONNREFUSED`, and HTTP 429 or 5xx `status`/`statusCode`) and harness faults (`origin: 'harness'`: invalid run options, outside cancellation, run-budget refusals and lost budget sessions) are still errors. Before, one throwing trial made the whole test an error whatever the pass rate.
- Infrastructure failures inside the agent are now retried, like an `InfrastructureError` thrown from the test.
- The terminal report leaves out tool, model and usage metrics that the adapter declares it can't observe, and evaluator cost when no evaluator ran. `?` now means a metric should have been observable but wasn't.

### Added

- `fileConcurrency` config option (project scope only, left out of `configHash`) and `--file-concurrency` flag cap how many test files run at once. `1` keeps tests that share one local model from queueing behind each other and skewing latency metrics.
- `--env-file <path>` loads a dotenv file before the config and tests load.
- `circuit test --help` lists Circuit's test options instead of Vitest's help.
- Reports flag a setting a test chose that a CLI flag replaced, such as `--trials 10` on a test with `trials: 1`: a terminal line, and `cliOverrides` in the JSON report.
- `ollamaEvaluator({ model })` judges with a local Ollama model, and `openAIEvaluator` accepts `baseURL` and `provider` for any OpenAI-compatible server. The API key is optional when `baseURL` is set.
- `defineModelCall({ name, prompt, call, parse })` builds an adapter for code that makes one model call and no tool calls.
- `circuit init` warns when the project's own Vitest is a different major than Circuit's. The quickstart explains how to run Circuit next to an existing Vitest suite.
- `isInfrastructureError(error)` and `isTransportFailure(error)`.

## [0.1.0](https://www.npmjs.com/package/circuit-cli/v/0.1.0) - 2026-12-15

First stable release, published under the `latest` tag. Changes since 0.1.0-alpha.4:

### Added

- Baseline regression checks. Configure `baselineChecks` with `minSamples` and tolerances for pass rate, median and P95 latency, execution cost, model calls and critical violations, then run `circuit test --compare <name>`. Each stable case passes, fails or is inconclusive, and the result feeds the exit code. Checks need enough samples, matching fixtures and complete metrics before they decide. ([#1](https://github.com/BrianRHenderson/circuit-cli/pull/1))
- `circuit diff <left> <right>` compares two single-execution artifacts offline and prints a JSON verdict with findings. Regenerated IDs, timestamps and the completion order of overlapping calls are ignored. Incomplete, redacted or ambiguous evidence is reported as unknown. ([#2](https://github.com/BrianRHenderson/circuit-cli/pull/2))
- `circuit test --rerun <report.json>` reruns the failed cases from an earlier JSON report under the current settings and filters. Missing, ambiguous or changed cases abort before any test runs. `--include-errors`, `--include-inconclusive` and `--allow-fallback-ids` widen the selection, and the JSON report records the selection under `rerun`. ([#3](https://github.com/BrianRHenderson/circuit-cli/pull/3))
- `circuit replay <directory>` replays every JSON and JSONL artifact under a directory in sorted path order, skipping symbolic links and other files. Valid records are still checked when another file or line is malformed. `--reporter json` prints one envelope with each result's source and line, verdict counts and the exit code, for directories and single files. ([#4](https://github.com/BrianRHenderson/circuit-cli/pull/4))
- Trial reports include two-sided 95% Wilson intervals for recorded success (`recordedSuccessInterval`) and conclusive success (`conclusiveSuccessInterval`). The terminal shows rounded bounds. The intervals are descriptive and don't change verdicts. ([#5](https://github.com/BrianRHenderson/circuit-cli/pull/5))
- `selectDataset(cases, { ids, tags, sample, seed })` filters a dataset and samples it deterministically from a seed, returning the rows and a manifest of the selection with case fingerprints. `test.each` accepts the selection directly, and each selected case's JSON report includes the redacted manifest. ([#6](https://github.com/BrianRHenderson/circuit-cli/pull/6))
- A new `circuit-cli/testing` entry point with `checkAdapterConformance`, which runs offline probes for cancellation, blocked tools, parallel tools and model usage against an adapter's declared capabilities. Declared capabilities without a fixture fail, and diagnostics never include fixture values or exception text. ([#7](https://github.com/BrianRHenderson/circuit-cli/pull/7))
- Versioned calibration reports: `createCalibrationReport`, `serializeCalibrationReport`, `parseCalibrationReport` and `compareCalibrationReports` compare evaluator versions on the same stable references, with per-case deltas, recording-hash warnings and optional redaction. ([#8](https://github.com/BrianRHenderson/circuit-cli/pull/8))
- Run-wide budgets. `runBudget` in `circuit.config.ts` caps model calls and cost across every test worker in a CLI run, with optional `agent` and `evaluator` ceilings. Hard enforcement, the default, requires a guaranteed per-call maximum (`maxModelCallCost` on adapters, `aiAgent` and `openAIEvaluator`). Custom evaluators opt in with `budgetAware: true` and dispatch through `context.modelCall`. Terminal and JSON reports show spending, pending reservations and blocked operations. ([#9](https://github.com/BrianRHenderson/circuit-cli/pull/9))
- A usage documentation site in `docs/`, built with VitePress and published to [GitHub Pages](https://brianrhenderson.github.io/circuit-cli/) from `main`. ([#11](https://github.com/BrianRHenderson/circuit-cli/pull/11), [#10](https://github.com/BrianRHenderson/circuit-cli/pull/10))

### Changed

- When `baselineChecks` is configured, `circuit test` requires `--compare`.
- When `runBudget` is enabled, `runBudget` must be set at project scope, tests must run through the Circuit CLI, and Vitest's `test.extend` and `test.for` are unavailable.
- A blocked evaluation under a run budget is inconclusive.
- With `artifacts: 'on-failure'` (the default), execution records stay in memory during an attempt and are written only after cleanup if the attempt did not pass. Passing attempts no longer write and then delete files, but a crash mid-attempt leaves no records on disk. ([#10](https://github.com/BrianRHenderson/circuit-cli/pull/10))
- `BudgetLedger` validates budgets with the same schema as `budget` and `testBudget` in config. Unknown keys are rejected, and the error reads `Invalid budget: <details>` (from `runAgent`, `Agent failed: Invalid budget: <details>`). ([#10](https://github.com/BrianRHenderson/circuit-cli/pull/10))

### Fixed

- A thrown error whose `name` is `JestExtendError` is classified as a failure even when its constructor has a different name, matching how reports already classified it. ([#10](https://github.com/BrianRHenderson/circuit-cli/pull/10))

### Performance

- Recording an event checks its parent in constant time instead of scanning earlier events. `--rerun` fingerprints each collected test once instead of once per report row. ([#10](https://github.com/BrianRHenderson/circuit-cli/pull/10))

## [0.1.0-alpha.4](https://www.npmjs.com/package/circuit-cli/v/0.1.0-alpha.4) - 2026-12-13

### Fixed

- Mask configured secrets in nested evidence keys and values before saving records or sending them to evaluators. Reject redaction that would merge distinct keys.
- Preserve execution schema fields and fixed event and response tags when their names overlap configured secrets.
- Reject unsafe execution IDs and reserved Windows device names when deriving artifact filenames.
- Keep `circuit list --reporter json` output valid when file paths or test names contain credentials or escaped characters.
- Reject duplicate case IDs in saved baselines during comparison.

### Performance

- Match overlapping secrets in a single scan per literal, avoiding repeated searches through long, repetitive evidence.
- Index baseline cases by ID so comparison scales linearly with the number of cases.
