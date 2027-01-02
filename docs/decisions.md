# Decisions

Design decisions for Circuit, newest first. Each entry gives the decision, why, and what was rejected. This file is excluded from the documentation site (`srcExclude` in `docs/.vitepress/config.ts`).

## Rejected features

Quick reference to earlier decisions. Read the linked entries before reopening a request. Later decisions can narrow or replace an earlier rejection.

- **Statistical baseline warnings for state and support for multiple baseline formats.** Small samples produced unreliable warnings. Assert state per execution and save a fresh baseline when the format changes. [0.32.0](#2026-12-22-baselines-drop-state-and-old-formats-0320) supersedes the earlier state frequency rules.
- **A separate `circuit compare` command.** It duplicated comparison rules. Use baseline checks for CI. Experimental pairing and report pages support limited analysis of saved runs. [0.31.0](#2026-12-22-circuit-compare-is-removed-0310), [0.42.0](#2026-12-22-pairing-the-cases-of-two-reports-0420), [0.51.0](#2026-12-23-pages-that-compare-runs-0510)
- **Guaranteed run-wide spending ceiling through reservations.** The shared counter permits in-flight cost overshoot. [0.30.0](#2026-12-22-the-run-budget-is-a-shared-counter-0300) removed reservations. [1.0.0-rc.3](#2026-12-28-what-a-missing-result-means-100-rc3) restored independent watch budgets by rejecting stale charges.
- **Random appeals of decided verdicts.** Sampling made identical suites behave differently. Appeals apply to inconclusive verdicts. [0.29.0](#2026-12-22-appeals-run-on-inconclusive-verdicts-only-0290)
- **Built-in `processAgent` and `isolation`.** The process adapter lost tool and model visibility. Vitest already supplies isolation settings. [0.27.0](#2026-12-22-processagent-and-isolation-are-removed-0270)
- **Separate calibration reports.** Judge tests use the normal reporting and execution safeguards. [0.26.0](#2026-12-22-calibration-reports-are-removed-0260)
- **Interactive case labeling and dataset generation.** [`circuit review`, 0.25.0](#2026-12-22-circuit-review-is-removed-0250) and [`circuit generate`, 0.24.0](#2026-12-22-circuit-generate-is-removed-0240) remain retired. [0.40.0](#2026-12-22-review-decisions-must-agree-with-the-case-0400) reversed the rule that `reviewDecision` was ignored. When present on a reviewed case it must agree with `expected`.

## 2027-01-01: A report says when the model gave no reply (1.0.1)

Twelve trials of the Pantry app ended in the app's own 20-second limit and were read as twelve wrong decisions. [#119](https://github.com/BrianRHenderson/circuit-cli/issues/119) and [#120](https://github.com/BrianRHenderson/circuit-cli/issues/120) make the missing reply visible.

- **The score stays as it is.** The maintainer [declined](https://github.com/BrianRHenderson/circuit-cli/issues/121) an error for such a trial, so a timeout is still the [agent's failure](#2026-12-22-decided-results-stand-and-forbidden-tools-stay-forbidden-0210), and 19 of 20 still pass at 0.95. A passing run that names a silent trial isn't a bug. The diagnosis is read by nothing that decides: not by verdicts, retries, budgets or baselines.
- **Only what Circuit saw is said.** A status, a type and a network code are facts. A message isn't read ([rc.3](#2026-12-28-what-a-missing-result-means-100-rc3)), not even `fetch failed`, which the older outage rule accepts. A timeout has no known cause, and the text says so. What a call was doing is noted before the timeout aborts it, because every call fails after that.
- **Nothing that the provider wrote is kept.** The error's own message is in the attempt already, redacted. **Rejected:** the names and messages of its causes, as an early draft had them. They are more text that can hide a secret, and the status or code is what people look for.
- **Calls are counted for each execution.** A test can run several agents, and a later answer must not hide that an earlier one got none. The counts are beside the records and not in them, because [older readers refuse](../KNOWN_ISSUES.md) a record with a new field.
- **The observer runs no getter.** It sees an error before the outage rule and the adapter's `isInfrastructure` do, and a getter can answer only once or change its answer. A 503 read for the report was then no outage for the retry. So it looks at the values that an error holds, and says `unknown` for a status behind a getter. **Rejected:** reading it after the decision, because a provider can throw the same error object again in the next attempt.
- **An attempt owns its observers.** They were found by the model controller, so a controller that several attempts use kept all of them, and passed the counts of a failed attempt on to its retry. Now the attempt's environment carries them, also when a test replaces its controllers. Only for an execution without that environment does the async context say which attempt it's in, because a queue can run one trial's work inside another.
- **The ownership ends with the attempt.** A test can keep a copy of the environment, and a later trial that used it gave its calls to the attempt that had already reported. So an ended attempt takes nothing more and keeps nothing. A new execution with such a copy belongs to the trial that it runs in, if there is one. One that had started before belongs to nobody, because the trial didn't wait for it. **Rejected:** asking the async context first, which would give a queue's work to the wrong trial again.
- **The note is for executions without any reply.** Where some calls got one, the agent may have retried and recovered, which is what it should do. Those are in the JSON and in `--verbose`. **Rejected:** a note for each of them, which a flaky server would put on most passing tests.
- **A missing field proves no reply, and a reply proves only its own run.** `unansweredCalls` is also missing when no call was sent, when redaction masks it and in older reports. So the CI guide's check for [a reply in every trial](guide/ci.md#requiring-a-reply-in-every-trial) looks for `model.responded` in the records, which needs a reply. The record has to have the IDs of the case and of the attempt, because a test [can add another test's record](#2026-12-23-saved-reports-have-to-agree-with-themselves-0430) for reference, also to several trials. `unansweredCalls` and `failure` still count against a trial, because a run outside of `run` is in no record. **Rejected:** a new field for the answered calls, because the records have it, also those of 1.0.0; and refusing such records in `loadReport`, where they are allowed on purpose.
- **Trials with different model calls aren't shown as one.** A fallback that is wrong and a model that is wrong gave the same text and were [grouped](#2026-12-30-a-failed-check-says-what-differs-100-rc5).
- **The types aren't exported,** as for `mismatch`. New names belong in a minor release ([#123](https://github.com/BrianRHenderson/circuit-cli/issues/123)).

## 2027-01-01: What `model.connect` accepts (1.0.1)

`connect` took its type from a private field. A declaration file leaves out the type of a private field, so the installed package had `any` there ([#124](https://github.com/BrianRHenderson/circuit-cli/issues/124)). Strict projects got an error for the guide's own example, and `connect('text')` compiled.

- **A provider may name the input that its agent sends.** Code written against `any` does that, and it works. So the type is that of a method, whose parameters can be narrower. **Rejected:** the type that scripted replies use, which refuses such a provider.
- **The reply is open in the type and checked when it arrives,** as for `model.respond`. A provider that is a function of its own returns `type: string`, which isn't the literal `'text'`. **Rejected:** `ModelReply`, which would stop working code from compiling in a patch release. A minor release can look at it again.
- **A type that leaves room for a `result` is accepted.** It has one, also an optional one, whatever else it requires, or it says so little that a reply fits, as `unknown`, `object` and `ModelReply | undefined` do. All of these compiled with 1.0.0 and work. One more overload takes parameters of another kind, such as the `AbortSignal` of the `abort-controller` package. **Rejected:** requiring a `result` in the type, as a first version did, which broke them for the sake of a check that happens at run time anyway; and asking whether an example of a reply fits the type, as a second version did. An example has no `requestId`, so a type that requires one next to an optional `result` was refused.
- **A generic helper with an open reply type is refused.** `<T>(call: () => Promise<T>) => model.connect(call)` compiled with 1.0.0. TypeScript can't know that such a `T` isn't a number, and a number has to be refused. The maintainer accepted this one break in a patch, because the form is rare and `T extends { result: unknown }` fixes it in the helper. The maintainer accepted the same for `T extends ModelReply | undefined`, as that `T` could be only `undefined`, which has to be refused alone. A provider that isn't generic and returns `ModelReply | undefined` is accepted, because a reply is always possible there. A bound that always leaves room for a `result` works. **Rejected:** a provider type that accepts any reply, which breaks nothing and finds a reply that can't work only when a live run calls it.
- **The check runs on the package.** The source has the right type without the fix, so only `scripts/packed-consumer.mjs` can see this fault. It compiles the block from the guide itself.

## 2027-01-01: Tests that `-t` left out are counted, not listed (1.0.1)

A run of two tests among 41 printed 39 `SKIP` lines ([#126](https://github.com/BrianRHenderson/circuit-cli/issues/126)).

- **Only what is certainly left out by name is counted.** Vitest gives a test that `-t` left out the same state and mode as one with `skip`. So Circuit notes at registration whether anything in the file skips the test, and compares the name itself, before redaction. Skipped tests, unreviewed judge cases and plain Vitest tests keep their lines, because hiding one that nobody meant to skip is worse than a long list.
- **The reports don't change.** `--verbose`, JSON and JUnit have every test, and exit codes, baselines and reruns read the same cases as before. **Rejected:** a field for it in the JSON report, which nothing needs yet.

## 2027-01-01: `toHaveState` says where the state differs (1.0.1)

One changed hour in a week of seven blocks was buried in two long JSON values ([#127](https://github.com/BrianRHenderson/circuit-cli/issues/127)). This adds one matcher to [A failed check says what differs](#2026-12-30-a-failed-check-says-what-differs-100-rc5), whose rules hold: the matcher decides what a difference is, redaction comes first, and no difference is better than a wrong one.

- **It uses the same search and the same `mismatch` field,** with the matcher's own rule for a partial match. The place starts with the name of the state, so a rule for that name masks it. **Rejected:** a second search for Circuit's matchers, which could disagree with the matcher.
- **Only `toHaveState`.** `toHaveToolResult` and `toHaveCalledToolWith` look for one call that fits among several, so no single value differs.
- **A difference that is cut doesn't keep trials apart here.** The finding next to it has both values in full, and that is what the comparison of trials reads.

## 2026-12-30: Fewer checks on a pull request (1.0.0-rc.5)

- **The Node versions other than 22 share a job, one after the other.** Each job is a line on the pull request, and nine lines hid which ones matter. Windows takes as long as these versions together, so nobody waits longer. A failed version doesn't stop the next one, and the job names it. **Rejected:** testing fewer versions, and a job that only sums up the others, which adds a line.
- **Node 24 is tested too.** `engines` allows it, so it has to be. This replaces the list of versions in [0.52.0](#2026-12-23-vitest-5-0520).
- **Formatting and lint run once, on Linux.** They don't depend on the system or on Node. Types, tests and the package do.
- **Verify builds the docs, and the Docs workflow only publishes them.** Its deployment showed as skipped on every pull request.

## 2026-12-30: The config folder has the name that Vite gives it (1.0.0-rc.5)

- **`projectRoot` uses `realpathSync.native`, also without a config file.** This narrows [Test IDs start at the config folder](#2026-12-22-what-identifies-a-test-and-its-settings-0360). Test files get their paths from Vite's root, where a short Windows name such as `RUNNER~1` is replaced. `realpathSync` keeps it, so the path between the two went up to `C:\Users` and down again, and the ID changed with the place of the project. The two calls look alike, and only Windows shows the difference.
- **A network path from the native call isn't used.** For a mapped drive it gives `\\server\share`, while Vite keeps the letter. Taking it would change IDs that are right today.
- **The cost:** IDs from a short path change once. After 1.0 that would be harder to justify. **Rejected:** a long temp folder in CI, which would hide this from us and leave it to users.

## 2026-12-30: Evidence as it was, and retries that can't be (1.0.0-rc.5)

A last review before 1.0 found four gaps in the entries below. Their decisions stand. The changes are in rc.5 because it added all of this code: until then, the example can accept a run that it shouldn't, and a report can show a value that no assertion saw.

The [acceptance example](#2026-12-30-one-trial-needs-evidence-of-its-own-100-rc5):

- **An answer that the agent rejected isn't an outage.** An earlier attempt that ended right after a complete reply was accepted when its verdict said `error`. The rule for [the last attempt](#2026-12-30-what-proves-that-a-model-failed-100-rc5) already reads this as the model's answer, and now holds for the ones before it. In Roomie, nothing happens between a reply and reading it that could be an outage, so the events are enough. A real outage ends with a model call that failed, or has no record. **Rejected:** telling them apart by the error's text, and a rule in `loadReport`, because another agent may well lose its connection right after a reply.
- **An earlier attempt has to ask the declared model, if it says which.** `pairReports` allows another model, as that is the experiment, and only the last attempt was checked. A record that names the other model contradicts the report. An outage without a record, or without a name in it, contradicts nothing and is still accepted.
- **Copies within one report always count.** Attempts that don't name their model were left out of the search, so that a bad report can't clear the other model's failure. But one attempt could then stand in three trials. Now they are compared within their own report only, and the protection is the same.

A [failed check](#2026-12-30-a-failed-check-says-what-differs-100-rc5):

- **The difference is found while the matcher fails.** It was found at the end of the trial, from the objects themselves. A `finally` that resets a fixture turned "Suite 4" into the value after it, or made both sides equal and the difference disappear. Now the error carries the finished, redacted result, and no raw value waits for the end of the trial. **Rejected:** copying both values and comparing later. A copy loses classes, getters and what equality testers look at, and keeps secrets longer.
- **The cost:** a failure that the test catches is looked at too, so matchers and equality testers of the project can run more often in a trial. The limit on comparisons holds for each failure. Outside a trial nothing is looked for, and a check that passes costs nothing more.
- **Frozen and sealed values are compared like others.** Fixtures are often frozen. A copy of one kept its fixed properties, so changing one threw and the difference was dropped. The new property is now part of the copy from the start. The matcher still decides, and neither value is changed.

## 2026-12-30: A failed check says what differs (1.0.0-rc.5)

An evaluation of the Roomie app gave `expected { status: 'available', …(4) } to match object { status: 'available', …(1) }`. The room that was wrong was in neither half. Vitest's error has both values, and `runTrials` kept its message only.

- **The matcher notes what it compared, and the trial keeps the first difference.** The message can't be taken apart again, because the values aren't in it. The error's `expected` and `actual` aren't enough either: it doesn't name its matcher, and in a partial match an extra property is no difference. So `assertion-mismatch.ts` wraps six matchers with chai's own `overwriteMethod`. **Rejected:** `expect.extend` with the same names, which changes the class and the text of every error; and telling the matcher from the message, which any Vitest release can reword ([no matching on message text](#2026-12-28-what-a-missing-result-means-100-rc3)).
- **The matcher decides what a difference is.** A property differs when the matcher refuses it alone, and when it still refuses the whole with only that property changed. That keeps partial matches, asymmetric matchers and equality testers right without a second set of rules. **Rejected:** our own comparison of two objects, which would point at properties that the test allows.
- **The first one is in the order of the expected value.** The test's author chose that order. In arrays of different length, an entry that would make the rest fit if it weren't there is the one too many. Without that rule, one extra lookup at the start looks like a wrong value in every place.
- **No difference is better than a wrong one.** Other matchers, negated ones and two objects in `toBe` keep their message, and so does a pair that would read the same on both sides, such as two maps. An error while looking for it is dropped, because the failure must stay what it is.
- **Redaction comes first, and gets the whole path.** `token` at the end of a path says nothing to a rule for keys, so the value is redacted inside the objects that led to it. Under a masked property the path ends, as in the record. Terminal, reports and grouping only ever see the result.
- **`mismatch` is a new optional field, and the format stays 2.** Old readers ignore it, and `loadReport` drops one that it can't read, because it explains a result and decides nothing. The type isn't exported. **Rejected:** new text in `error`, which scripts may compare.
- **Trials that failed alike are one block of text, not one result.** The report has each trial, and the text names each one's evidence. Alike means the same check, place, values, message, counted calls and requested model. Two masked or cut values may differ, so those trials stay apart ([as for pairs](#2026-12-22-pairing-the-cases-of-two-reports-0420)), and so do trials with only a message, trials that a judge failed and trials with a retry. **Rejected:** a list of groups in the JSON, which nothing needs yet.
- **A count lists its calls and blames none.** `toHaveCalledToolTimes('calendar', 1)` with two calls doesn't know which one was too many.
- **It is in 1.0 and not in 1.0.1,** because the message misled, and a report without the field can't be repaired later. It was an idea for 1.1. The diagnostic for a missing model reply in 1.0.1 is about other failures, and nothing of it is here.

## 2026-12-30: One trial needs evidence of its own (1.0.0-rc.5)

A second review of [the acceptance example](#2026-12-30-accepting-two-models-is-an-example-100-rc5) found evidence that counted twice, or that couldn't exist. The rules in [the entry below](#2026-12-30-what-proves-that-a-model-failed-100-rc5) stand, and the library is unchanged.

- **A trial's number says where it stands, and its IDs say what it is.** The reader refuses a number that repeats. But trial 2 could be copied to trial 3 with the number changed, and 59 runs were accepted as 60. Circuit makes a random ID for each attempt and each execution, so one ID in two places is a copy. Neither trial counts, as nothing says which one is the original, and neither proves a failure. Other trials of the case keep theirs. **Rejected:** comparing answers, because a good model gives the same one three times; and a check in `loadReport`, because a test can add one record to several trials for reference. Only records of the case's own test are compared.
- **The IDs aren't a signature.** Someone who changes them too isn't noticed. The check finds mistakes in how evidence was put together, not a forgery.
- **A process that never started has no report.** Neither an exit code nor a signal is how Node says so. The record is well-formed, and that was taken as enough, so a wrong answer in an old report became this run's failure. **A signal is different:** the process ran, and its report is written after the last trial and has to be from this launch, so a proven failure in it stands. The run is refused either way.
- **The most attempts that a trial can have are in the declaration.** Read from the report, the limit would allow whatever is there.
- **An error isn't an outage.** The report doesn't keep why Circuit tried again. So the example refuses the attempts that show something else, and accepts the rest. It uses fields only, never the text of a message ([rc.3](#2026-12-28-what-a-missing-result-means-100-rc3)). That an interrupted or a completed run can't come before a retry is true for its suite, where one test runs the agent once and catches nothing. **Rejected:** a public field with the reason for a retry, for one example.

## 2026-12-30: What proves that a model failed (1.0.0-rc.5)

A review of [the acceptance example](#2026-12-30-accepting-two-models-is-an-example-100-rc5) found runs that it accepted or blamed on a model without the evidence. The decisions there stand. These add to them, and the library is unchanged.

- **The example's agent calls the model through `wrapOpenAI`.** Its first version had a provider for `model.connect` that never read `finish_reason`, so a cut-off reply that was still valid JSON passed. The wrapper has the [rules for interruptions](#2026-12-28-what-a-missing-result-means-100-rc3) and works with a client of one function. **Rejected:** checking the reason in that provider. Only Circuit's own integrations can report an interruption, so any error thrown there counts as the agent's failure, which `minPassRate` can absorb. Also rejected: exporting that error, which is a new promise for 1.x that one example doesn't justify.
- **A reply without a `finish_reason`, or with an unknown one, is an interruption,** as it is for every agent behind `wrapOpenAI`. OpenAI's API requires the field and Ollama fills it for each finished reply, so this costs no supported server anything. It differs from the name of the model, which many servers leave out and which is still optional.
- **A failure needs the same evidence as a pass.** The first version took exit code 1 as proof, but a refused request and a failed offline test give it too. Now a trial has to show a complete live answer of the declared model, on the declared commit, in a case that agrees with itself. An agent that threw right after a reply counts, because then the answer was what it couldn't use. After a failed tool it doesn't. The exit codes in the evidence get their kind from the trials.
- **A proven failure decides over missing evidence.** No further evidence can turn it into an acceptance, and `incomplete` would suggest that another try might. All other reasons stay in the list. **Rejected:** `incomplete` whenever anything is missing, where a server that is down for the second model would hide the failure of the first.
- **The example compares a case's summary with its trials, and the reader doesn't.** `loadReport` [reads one shape from every version](#2026-12-22-a-reader-for-saved-reports-0410) and counts the trials itself, so its result is right whatever the summary says. Acceptance asks whether the file can be trusted. It parses the file once and gives that to `parseReport`, so both views are of the same text. **Rejected:** a new entry in `disagreements`, which would change what the reader reports for every project. The confidence interval and the metrics aren't compared, because no rule here uses them.
- **All of `runs.json` is checked, not only the two processes it needs.** A third process means that the folder holds more than this run. Times that overlap mean that the runs were put together afterwards. `accept.ts` reads the end of one and the start of the next right after each other, so a coarse clock can make them equal but not overlap.
- **An attempt before a retry has to be an error.** Circuit retries only outages. A failure there, followed by a pass, didn't come from Circuit.

## 2026-12-30: Accepting two models is an example (1.0.0-rc.5)

- **The rules are in `examples/model-acceptance`, not in a command or the library.** What a release needs differs for each project: how many trials, which commit, what counts as evidence. The example uses the public reader and `pairReports`, and changes nothing for other suites. **Rejected:** a `circuit accept` command, for the reason that `circuit compare` [stays removed](#2026-12-22-pairing-the-cases-of-two-reports-0420).
- **The declaration has the case IDs and fixture hashes as text, and the suite doesn't read it.** They look like a copy that a loop could replace. But a scenario that was deleted from a shared list would be missing from both reports without a word, and a changed fixture would match itself.
- **One trial that didn't pass is enough to refuse.** `minPassRate` keeps its meaning in the suite. Acceptance asks another question: whether all of the evidence is there. Every matched case still has [the same weight](#2026-12-22-pairing-the-cases-of-two-reports-0420), because nothing is averaged.
- **The commit is an argument.** A file can't contain the hash of the commit that it's in. The default evidence folder is inside `.circuit`, because Circuit doesn't count its own folder as a change. Elsewhere, the first model's report would make the second run's commit a changed one.
- **`pairReports` is told to verify what neither report may have.** A missing tool definition on both sides would only be in `unverified`. Declaring `requestedModel` lets it change and proves nothing about it, so each side's model is checked on its own.
- **A provider that doesn't name its model is accepted, and the result says so.** Many don't, and refusing them would ask for evidence that can't exist. A name that contradicts the request is refused.
- **An agent whose last model call got no reply answered without the model,** even if an earlier call got one. That is the case that a passing assertion hides.
- **A skipped test or one with Vitest's own ID stops the check, also an offline one.** It can't be told from a declared scenario that lost its ID.
- **No gate runs it with real models.** The tests use a local stand-in, and the package test leaves it out. A real run needs two models that CI doesn't have.

## 2026-12-30: Overlapping secrets in encoded JSON and quotes in diagnostics (1.0.0-rc.4)

[PR #116](https://github.com/BrianRHenderson/circuit-cli/pull/116) keeps the [original overlap guarantee](https://github.com/BrianRHenderson/circuit-cli/commit/2320b2d) when a document needs rewriting.

- **A literal that spans JSON syntax in the original text costs the whole encoded document.** This extends the [earlier rule for a remaining literal](#2026-12-30-redacting-encoded-values-and-enforcing-baseline-rules-100-rc4). Masking a number can erase a longer match that also covered the next value, leaving that value visible. Checking only the rewritten text misses it. We still check for key collisions and never splice serialized JSON. A comma inside a string alone doesn't justify losing other fields.
- **A quoted assignment inside a multiline value can belong to that value.** Check the inner value with its own quotes and escaping. If it starts at the apparent closing quote or continues past it, treat the first line as cut off and mask the next assignment separately. Treating every assignment on a later line as a new diagnostic exposed the rest of complete credentials.
- **A leading `$` can introduce a built-in credential variable.** Before rc.4, `$password = 'value'` was masked. Keep that coverage without matching inside longer identifiers or relaxing the [whole-name rule for custom keys](#2026-12-29-what-text-can-hide-100-rc4).

## 2026-12-30: Redacting encoded values and enforcing baseline rules (1.0.0-rc.4)

- **Never edit serialized JSON in place.** This replaces the final text pass in [What text can hide](#2026-12-29-what-text-can-hide-100-rc4). Even a match that stays between quotes can merge two keys, and a literal account number could leave an unquoted mask. Mask keys before checking for collisions and replace matching non-string values in encoded JSON with a string. A remaining literal across JSON syntax costs the whole encoded document. Keeping part of it could expose the secret or silently drop a field.
- **Baseline checks belong to the project.** The CLI opens the baseline before collecting individual tests and applies one set of rules to the run. Suite and test options used to accept checks the comparison never saw. Reject them, as for `runBudget`, so an unenforced rule cannot give a green build. Supporting per-test rules would also need a policy for missing cases. See [the 1.x rule for missed failures](#2026-12-23-what-1x-keeps-100-rc1).
- **`include`, `exclude` and `reporters` are refused below the project too.** The CLI chooses files and reports before it knows any test. Since 0.1.0 the reference said to set these in the config file, but also that tests accept them, and a test that set one got nothing. Reviews had already refused `fileConcurrency` ([PR #13](https://github.com/BrianRHenderson/circuit-cli/pull/13)) and `state` ([PR #28](https://github.com/BrianRHenderson/circuit-cli/pull/28)) for that reason. Ignoring these three never hid a failure, so the 1.x rule for missed failures wouldn't allow the change after 1.0. The cost: a config object shared with `suiteTest` must leave them out. `directory` stays, because it says where a test's own evidence goes. **Rejected:** a warning, which leaves a setting that does nothing.

## 2026-12-29: What text can hide (1.0.0-rc.4)

- **Redaction finds a property inside text by its name and its quotes.** Vitest writes `{ apiKey: 'a b' }` into the message of a failed assertion, and an app may put JSON into an error. The rules saw neither, or masked only up to the first space. The project's own `keys` need the quotes, around the value or the name. **Rejected:** masking what follows such a name in prose, because a key like `order` would then take words from the answers that judges read; and remembering each value under a sensitive key to mask it everywhere, because a short value such as `1` would then blank the whole report. A bare value in text stays a job for `secrets`.
- **Encoded JSON is masked value by value.** The rules for text ran over the whole string too, and could cut off its end. Now only rules that can't cross a quote do.
- **An interruption is found through the AI SDK's `RetryError`.** It extends the `Error.cause` rule of [rc.3](#2026-12-28-what-a-missing-result-means-100-rc3) with the `lastError` that outages already follow. Only errors with the SDK's own mark count, as for outages.
- **The package test refuses CRLF line endings.** rc.3 was packed from a checkout whose `LICENSE` had some. Git doesn't show that, and the published archive wasn't the one that CI had tested, though its code is the same.

## 2026-12-28: What a missing result means (1.0.0-rc.3)

[PR #115](https://github.com/BrianRHenderson/circuit-cli/pull/115) preserves these boundaries during the evaluation and trial fixes.

- **An interruption stays a trial error through `Error.cause`.** Adding context to a provider error must not turn it into a behavioural failure that `minPassRate` can absorb. Keep the outer diagnostic, exclude the interruption from the Wilson interval and do not retry it. Follow the cause chain as for [wrapped provider outages](https://github.com/BrianRHenderson/circuit-cli/pull/49). Matching on message text could misclassify an agent's own error.
- **Setup and the test body share pending matchers for one attempt.** Apply the [missing-await rule](https://github.com/BrianRHenderson/circuit-cli/pull/112) on normal return from the body. A matcher started during setup can still be awaited by the body. Checking at the end of setup would reject that use, and sharing the tracker across trials would let one trial fail another.
- **An unfinished `critical` check is an error on normal return.** The [0.13.0 limit](https://github.com/BrianRHenderson/circuit-cli/pull/47#discussion_r5012317446) still applies when another check rejects first. A late verdict cannot change an ended trial. Waiting would hide a missing `await` ([#112](https://github.com/BrianRHenderson/circuit-cli/pull/112)), and replacing the first error could suppress a legitimate outage retry.
- **Record agent usage before inspecting tool activity or parsing content.** A provider can report valid usage and a stop reason even when its content is malformed. Checking tools first lost the charge on such replies. Check any available tool activity before rejecting an interrupted result, since server tools may already have run.
- **A malformed judge reply with token counts still consumes the run budget.** The counts show a generation took place even if validation fails. Apply the declared maximum or unknown-cost rule from [#66](https://github.com/BrianRHenderson/circuit-cli/pull/66). Keep the [#51](https://github.com/BrianRHenderson/circuit-cli/pull/51) protection for outages. Charging every exception could exhaust the budget before a retry. An HTTP success status alone does not establish usage.
- **Watch runs must have independent budgets.** Rotating the existing token rejects stale charges. This restores one safeguard removed with the coordinator in [#66](https://github.com/BrianRHenderson/circuit-cli/pull/66). The shared counter and soft cost limit remain. Reservations and persistent worker sessions were needed for a stronger spending guarantee that Circuit no longer makes.
- **Unsupported provider tools lower coverage.** An agent can catch an adapter error after a tool ran. A negative assertion then lacks evidence, just as for OpenAI built-ins in [#58](https://github.com/BrianRHenderson/circuit-cli/pull/58). Inventing a tool record would imply Circuit saw its arguments and result.
- **A broken case file stops collection. A broken record belongs to its case.** Circuit needs the file to discover cases. It can still run unrelated tests when one record is missing, as intended by the isolation rule in [#72](https://github.com/BrianRHenderson/circuit-cli/pull/72). A rerun selecting that record must stop before dispatch because its identity cannot be verified.
- **`allowUnreviewed` omits the judge's review check.** It no longer makes a wholly skipped run successful. Exit code 2 extends [#112](https://github.com/BrianRHenderson/circuit-cli/pull/112) to runs where tests were selected but none ran. A mixed suite can still pass while a new judge collects cases.

## 2026-12-24: New features start experimental, and `false` is an answer (1.0.0-rc.2)

- **`pairReports`, the pages that compare runs and `lintJudgeCases` are outside the 1.x promise.** They arrived in two days, just before 1.0, so there has been little time to learn from their use. After 1.0 a feature can't be moved out of the promise. **Rejected:** removing them, because nothing shows that they are wrong.
- **`isInfrastructure` has three answers.** An app whose model call throws 502 for a reply it can't use had no way to say that it's a failure. `false` now overrules every default, also a network failure and an `InfrastructureError`, because only the adapter knows what its agent throws. This replaces the 0.14.0 rules that network failures count anywhere and that a rule can only add outages. `false` meant "not one more outage", so changing it after 1.0 would break rules. **Rejected:** a second hook, which would be two places that answer one question.
- **A broken rule leaves the default answer, and is always reported.** It decided nothing. This replaces the 0.14.0 wording that the failure stays the agent's, which was only true for errors that aren't outages by default. `undefined` is an answer now, not a broken rule.

## 2026-12-23: What 1.x keeps (1.0.0-rc.1)

- **A release candidate first.** The compatibility page is a promise, so people can try it and object before it holds. The code is the same as in 0.53.1.
- **Baselines aren't covered.** Circuit reads one baseline format, its own, and any minor release can change it. **Rejected:** reading older formats or converting them, because a comparison with half of the evidence is worse than none.
- **A fix for a run that passed by mistake can come in a minor release.** Otherwise a missed failure would have to stay until 2.0.
- **`toSatisfy(criterion)` stays until 2.0.** **Rejected:** removing it before 1.0. It costs a few lines, and suites from 0.8.0 use it.
- **The package test follows the documentation.** It takes the first project's files from the quickstart page, and upgrades projects of 0.8.0 and 0.42.0 as the compatibility page says. Both versions are fixed, because npm's tags will move on. It packs once, so every check uses the same file, and prints its hash.

## 2026-12-23: Runs that checked nothing (0.53.0)

- **A matcher that is still checking when the test function returns is an error.** Its result would come after the verdict. Vitest 5 does the same for `resolves` and `rejects`, but not for async custom matchers, which `toMeetCriterion` is too. **Rejected:** waiting for the result, which hides the missing `await`: the test goes on before the check is done, and `soft` and `try` don't see its failure.
- **A matcher that finished without `await` isn't reported.** It passed, or its failure is an unhandled error, which already fails the run. `soft` catches that error, so a `soft` that is still running when the test function returns is an error too.
- **`-t` is checked with the same capitals as in Vitest.** A pattern that Vitest doesn't match selects nothing, and that is exit code 2. **Rejected:** ignoring capitals in Circuit's check only, which let a run without tests pass.

## 2026-12-23: Vitest 5 (0.52.0)

- **Vitest 5 comes before 1.0.** `npm install circuit-cli` failed in a new project with npm 10, which comes with Node 20 and 22, and with npm 11 before 11.6. Vitest 4.1 sets that off, and Vitest 5 doesn't. Its new types and Node versions would also have been a breaking change soon after 1.0. **Rejected:** Vitest 4.0, which installs but gets no more fixes, and asking users for `--legacy-peer-deps`.
- **Node 20 goes with it.** Vitest 5 doesn't support it, and it reached its end of life in April 2026. CI tests 22.12.0, the current 22, and 26.
- **The package test runs with the npm of each Node version.** It used npm 11 to get around the crash, which hid that users couldn't.
- **`circuit list` and `--rerun` still run the test files to find the tests.** Vitest 5 reads the code instead by default, and then sees neither the registration that stable IDs need nor an error in the file.
- **Vitest's config isn't looked up in the folders above, as in Vitest itself.** From a subfolder, `--root ..` is the way. **Rejected:** our own search, which would find a config that a plain `vitest` in the same folder ignores, and recommending `--config ../vitest.config.ts`, because relative setup files are then looked up in the subfolder.
- **Stable IDs follow Vitest's new titles.** A text from `$name` has lost its quotes, so the ID of such a test changes once. **Rejected:** putting the quotes back for the ID, which would then never match the title.
- **The matchers are declared on `Assertion<R, T>`, and custom ones on `Matchers<R, T>`.** Vitest recommends `Matchers`, but its own `toSatisfy` would then hide the older form that Circuit still accepts.

## 2026-12-23: Pages that compare runs (0.51.0)

- **Two files are compared in the order given, and a folder is ordered by start time.** The number of files never changes what an order means. **Rejected:** a pattern such as `reports/*.json`. Most shells expand it before Circuit sees it, so two matches would look like an explicit before and after, in alphabetical order. More than two files are refused, with a hint to name the folder.
- **`pairReports` decides, and nothing else.** The page shows its status and reasons, and has a change only for a matched pair. A trace or a name never makes a pair comparable. **Rejected:** a change for other pairs with a warning, because the number is what gets quoted.
- **`--experiment` instead of guessing.** A changed prompt or model is usually the point of a comparison, but Circuit can't know that. The page names the field that would make more tests comparable. `require` stays in the script, because a page isn't a gate.
- **A sum has no change after another number of trials.** Twice the trials cost twice as much. Medians and pass rates don't depend on it as much, so they keep theirs.
- **Traces are compared only between two trials with one agent run each.** With several runs, nothing says which belong together. The trials are paired by their number, never by their place in the list, and the trace says when their inputs differ.
- **Gaps in a chart are never bridged.** Nothing joins two points over a run that couldn't be compared, that lacks the test or the number, or whose place in time isn't known. Two runs with one start time have no order, so neither is joined to anything. There is no chart for the whole suite, because its tests change.
- **A history names what else changed, and still joins the runs.** Settings, test file, version, lockfile and commit are noted as for two files. **Rejected:** a gap for them, because the commit changes between most runs, and few lines would be left.
- **The heading of a test comes from its last run with a start time,** like the latest number of its charts. A run without a time comes last in the table, but is usually the oldest.
- **The names in `--experiment` are checked before anything is read.** A folder may have no two runs to compare, and a typo would then be on the page as something that changed on purpose.
- **For a folder, `--out` can't end in `.json`.** The next history would read the page as a report, and fail. **Rejected:** skipping files that aren't reports, because a broken report would then be missing without a word.
- **A history has no evidence.** It would grow with every failure of every run. It names the file, and the page of that report has the evidence.
- **The reports of a folder are read twice.** Only the start times say which two follow each other, and two full reports in memory are enough. A report whose start time is another one the second time stops the page, because the order would be wrong. **Rejected:** an index or a cache, which could be out of date.

## 2026-12-23: Reports can be read as a page (0.50.0)

- **One file without scripts.** Links, `details` elements and a table do what the page needs, and it works in a viewer that blocks scripts. A content security policy in the page refuses scripts and requests too, in case a later change lets markup from a report through. It also refuses forms and another base address, which `default-src` doesn't cover. **Rejected:** a local server or a bundled app, which would need care long after 1.0 and can't be sent as a file.
- **Every value is escaped by the template that places it.** Only the template function makes markup, so a new field can't be forgotten. **Rejected:** a call to an escape function at each place.
- **Only trials that didn't pass have details.** With 100 cases of 100 trials, a report is about 30 MB, and nearly all of it is trials that passed. They are counted, and nothing of them is hidden in the page. The JSON file has them.
- **The page shows the report's values and doesn't redact again.** The report was redacted with the settings of its run, which this command doesn't have. A second pass with other settings would look like a promise. So the page asks to be reviewed before it's shared.
- **`--out` replaces a file, except the report.** The page is made again after each run, so the same command has to work twice, like `--output` of `circuit test`. It's written directly, like the reports: a write that fails can leave a broken page, and the command then exits with 2. The page can always be made again from the JSON. **Rejected:** refusing any file that exists, and a temporary file with a rename, which replaces links and can't write to a device.
- **Two paths are compared as the system follows them.** In `link/../run.json`, the system goes up from the folder that the link leads to, except on Windows. `resolve` from Node goes up first, so it missed that this can be the report. The check in `circuit test` for two `--output` paths is the same one and had the same gap.
- **The page says when it can't explain the exit code.** A run that was stopped early, such as by `--bail`, and a failed baseline check both leave no error in the report. The page names both and doesn't pick one. **Rejected:** an error in the report for a stopped run, which would change every format and not help with older reports.
- **Exit code 0 means that the page was written.** The exit code of `circuit test` already says how the run went.
- **`startedAt` is optional and the format stays 2.** Readers ignore fields that they don't know. A time that isn't valid is refused, because it would put a run in the wrong place. **Rejected:** the time of the file, which changes when it's copied, and an ID for each run, which nothing needs yet.

## 2026-12-23: A file that can't be loaded is named (0.49.1)

- **The runner adds the path, not `circuit list`.** `circuit test` and the reports show the same errors and had the same gap. An import that throws its own error often doesn't say which file it was. The path is absolute, like `file` in `circuit list` and `location` in a report. A rejection that nothing handled gets the path that Vitest recorded, and has none when Vitest doesn't know the file.
- **`circuit list` prints errors to stderr and keeps the array.** A script that reads `--reporter json` gets the tests that were found, and the exit code says that some are missing. **Rejected:** an object with `cases` and `errors`, because it breaks these scripts.
- **`src/report.ts` is the `circuit-cli/report` entry point.** Every entry point's source file is now named after its import path, so the same import works in this repository and in the package. What was in that file, which writes reports and compares baselines, is in `src/run-report.ts`.

## 2026-12-23: A baseline knows the judge's task (0.49.0)

- **The task is part of what identifies an evaluator.** It's hashed together with the judge and the requirement, so a task that moves to another judge is a change too. The requirement is what `pairReports` compares as the rubric: the expected value, the criterion that the judge got, and whether the check was negated. **Rejected:** a field of its own with its own reason, because the effect is the same as for another judge or criterion.
- **A task that the report doesn't have, or that was redacted, is compared as it is.** Two runs without a recorded task are equal, and so are two redacted ones with the same hash. `pairReports` treats the first the same way, and calls the second uncertain. **Rejected:** making both inconclusive, because a test with such a task could then never pass a check, however often its baseline is saved. Masked rubrics are compared like this already.
- **A committed baseline can confirm a guess at a task.** The hash has no salt, and its other parts are often known. It's made after redaction, so only what redaction missed is at risk, as in a report (0.44.0). **Rejected:** a salt or a key. A salt in the file doesn't stop guessing, and a secret key would have to be the same on every machine that compares.
- **Format 6, although the shape is the same.** With format 5, a judged test would look like one whose judge changed, and nothing would say that the baseline is old.
- **What a check that ended in an error cost stays out of the evaluator totals.** A model call that throws has no reply, so its cost never reaches Circuit. Only the first verdict before a failed appeal has a known cost. The guide says that both are left out. A report can get a field for it later, because its reader ignores the ones it doesn't know.

## 2026-12-23: Stricter comparisons are opt-in (0.48.0)

- **The caller names each field and how strict it is.** `unchanged` and `verified` differ only in what a gap does, which depends on the gate. **Rejected:** one `strict: true`, because a commit usually changes on purpose between two reports, so nearly every pair would be excluded.
- **Settings, test file, version, lockfile and commit stay notes by default.** They show that something else changed, not that the scores can't be compared.
- **A commit with changed files is never confirmed as equal.** Two runs on one commit can have different edits. The same commit with and without changes is a known difference.
- **A run that wasn't reached doesn't change a condition.** A test can run several agents, each with its own commit. If no later trial gets to the second one, its commit is unknown and not gone.
- **`conditions` covers every case that both reports have,** also the ones that aren't matched, so that a requirement doesn't change the account of what happened.
- **A field can't be both required and declared.** An unknown name or level is an error too, because a typo would open the gate without a word.

## 2026-12-23: Judge cases that contradict each other are reported (0.47.0)

- **A function that reports, not a rule for the file.** Two people can label the same content on purpose, and only the caller knows that. **Rejected:** refusing such a file when it loads, like a case that contradicts itself (0.40.0), because there no reading makes both fields right.
- **Conflicts between reviewed labels are apart from drafts.** The first mean that a judge can't pass both tests. A draft is only a proposal that differs.
- **`appendJudgeCases` still skips the second label.** Adding it would put a contradiction in the scored set, and replacing the first would lose a decision. It warns by default, because the returned list can't tell the two kinds of skip apart. **Rejected:** another return type, which breaks scripts that use the list.
- **Records are compared by path.** Reading the files would make this async and could fail for a reason that has nothing to do with labels. The result lists these cases, so the gap is visible.

## 2026-12-23: The report reader has metrics and capture errors (0.46.0)

- **Metrics are the recorded ones.** Sums over the records can't tell a judge that was never called from one that reported nothing, and planned trials say even less. **Rejected:** adding up the findings in the reader, which would be a second place that decides what an unknown cost means.
- **Absent, `null` and `0` stay apart.** Absent is a report without the field, `null` is a value that couldn't be measured, and `0` was measured. The run also records `null` for a total of nothing, and the count next to it is 0 then. So every field is optional, and a report from an older version is still read.
- **`evidenceError` has four known fields.** The reader drops anything else there, because the point of the diagnostic is to describe a value without showing it.
- **A masked judge is left out of `byJudge`.** Judge names are property names there, so redaction replaces the counts of a judge named `credentials`. The totals still have its appeals. **Rejected:** refusing the report, which would lose every case for one name.

## 2026-12-23: Pairs need the same workload (0.45.0)

- **The unit is a trial's sequence of agent runs, and sides are compared by shares.** The order inside a trial can matter, and the order of independent trials can't. Shares let 10 trials be compared with 100. **Rejected:** comparing how often each input ran in total, which misses the order.
- **A trial that didn't pass may have stopped early.** It counts as a longer sequence only when a trial on its own side shows that sequence. If only the other side does, the pair is `uncertain`, because the report can't tell a trial that stopped from a test that was shortened. Trials can fit more than one sequence, so the counterparts are found with a maximum flow. **Rejected:** taking the first that fits, which can miss the only way that works.
- **Inputs are compared first, then each field with them, then all fields together.** So the reason names the field that moved. A value that a record doesn't have fits any, because a crashed run often has no model version, and the pair would lose the drop that it should show.
- **Only the last attempt of a trial counts.** A retry runs the same work again because of an outage. The other attempts are still in `before` and `after`.
- **Runs that overlap have no order among themselves.** Records are listed as they finish, which can differ each time. The runs before and after them still have one. **Rejected:** ignoring the order of the whole trial, which hides a swap of two runs that never overlapped.

## 2026-12-23: Reports have a fingerprint of the judge's task (0.44.0)

- **A hash of what the evaluator got, after redaction, and never the text.** Redaction can miss something in free text, so a report shouldn't carry more of it than it needs. A hash of the task before redaction could confirm a guess at a secret. So the fingerprint says when redaction changed the task, and equal hashes then prove nothing.
- **`null` is a test without a task, and no fingerprint is a report that doesn't say.** Old reports are treated like every other gap: uncertain when one side has it, and `unverified` when neither does.
- **The matcher adds it, not the evaluator.** Circuit knows what it passed on, and a custom evaluator can't forget it or get it wrong.
- **The task can't be declared as an experiment.** With another task the verdict answers another question, like another rubric.

## 2026-12-23: The file system says whether two report paths are one file (0.43.1)

- **Existing paths are compared by file ID, and new ones by trying both names** in a temporary folder next to them, which is removed right away. That happens only when the names differ in no more than capitals, accents or dots at the end. A link to a missing file is followed first, because writing to it creates its target. **Rejected:** lowercasing on Windows and macOS, because a Windows folder and a macOS volume can be case-sensitive, and a Linux mount can be the opposite.
- **A folder that can't be written to counts as no conflict.** Neither report can be created there, and the run already says so.

## 2026-12-23: Saved reports have to agree with themselves (0.43.0)

- **What would give a wrong score is an error.** Trial numbers are unique and at most `planned`, a stable case has the ID of its own report, and a record that names the test names its attempt. **Rejected:** clamping the pass rate, because it hides that the file is wrong.
- **A verdict that isn't explained is a diagnostic, not an error.** Hooks, critical criteria and undecided ones can all override the trials, and older versions had other rules. So `disagreements` lists only what no rule of any version allows, and a message explains a case that is worse than its report. **Rejected:** computing the verdict again and comparing, which would flag reports from before 0.21.0. Two kinds of unedited report are still listed, because nothing in them tells them from an edit: a hook that throws an error without a message, and a test under Vitest's `fails`.
- **Records of other tests aren't checked against the attempt.** `records` is open to the test, which can add one that it made with `runAgent`. Only `run` promises that the IDs match.
- **`pairReports` checks the rate itself.** A caller can build or change a `SavedReport`, so it can't rely on `parseReport`.

## 2026-12-22: A test goes only when breaking the code shows that others cover it (no release)

- **A fix extends an existing test where it can.** The extended test is first compared with the old one and a temporary test for the new fault. The steps are in `CONTRIBUTING.md`. **Rejected:** a new test for every finding, because the suite more than doubled in a week.
- **38 tests were removed.** For each kind of check, the code was broken on purpose to see whether another test fails. **Rejected:** the first list of 61. It came from small automatic changes to the code, which missed 23 tests that only a specific mistake would show were needed.

## 2026-12-22: Pairing the cases of two reports (0.42.0)

- **A library function, not a command.** `circuit compare` stays removed (0.31.0): baselines are the way to check a run. Reports that already exist need another answer, and what to do with the pairs differs for each tool.
- **Everything that is known to differ excludes a pair, unless the caller declares it.** The caller knows what the experiment is, and a guess would hide the second thing that changed. The input, the rubric and the judge can't be declared, because without them the pass rates measure different things.
- **The input is compared as recorded, apart from the fixture.** A fixture that holds the model has another hash for each model. Declaring `fixture` allows that, and the input is still checked. **Rejected:** allowing it whenever `requestedModel` is declared, because a hash can't show that only the model in it changed.
- **What only one report has is uncertain. What neither has is listed in `unverified`.** Most adapters record no `agentHash`, so treating every gap as uncertain would leave nothing to compare. An input that neither has is always uncertain. A judge that no trial reached, or that has no hash, is in `unverified` too.
- **Values that are equal after redaction are uncertain.** That includes the provenance, such as a tool parameter named `token`, and the rubric of a judge, whose hash is made from the redacted text. A declared variable is in `unverified` instead.
- **A value that only one side has is a change only if the other side ran to the end.** A trial that crashes never reaches its judge, and that isn't a changed judge.
- **Settings and the test file don't exclude a pair.** The settings' hash includes the number of trials, and the file's hash changes with any edit, so both would exclude nearly every pair. They are in `noted`.
- **Every matched case has the same weight.** More trials make a case's own rate more certain, but don't make the case more important. **Rejected:** adding up all trials, where running one easy case more often moves the result.

## 2026-12-22: Retired commands name their replacement (0.41.1)

- **The hints are apart from the command table.** Help and the check for flags come from that table, so a retired command there would look like one that works. The lookup of a command's name is the only place that asks for a hint, and it comes before flags and the config are read. **Rejected:** aliases that run the replacement, because none of the three has one that does the same.
- **The message is fixed text.** It never repeats the arguments, which can hold paths or keys.

## 2026-12-22: A reader for saved reports (0.41.0)

- **One shape for every report version.** The reader keeps records and findings only under attempts, as version 2 does, so code that sums records can't count a retry's last attempt twice. **Rejected:** converting version 1 files to version 2, because a consumer would still have to know which fields repeat each other.
- **An entry point of its own, `circuit-cli/report`.** The main entry registers matchers on Vitest, and a reporting tool shouldn't have to load a test runner. It isn't re-exported from the main entry, so there is one place to import it from.
- **Records are checked as strictly as `loadExecution` checks them.** A report with a damaged record is refused, because leaving the record out would change the totals without a word. Fields that the view doesn't have, such as metrics, are ignored.
- **`evidence` says `recorded`, `blocked` or `missing`.** An empty list of records has two causes, and neither is an agent that ran and returned nothing.

## 2026-12-22: Review decisions must agree with the case (0.40.0)

- **A reviewed case can't be ambiguous, or decided against its own `expected`.** `reviewed` is what puts a case in the scored set, so a decision that contradicts it means one of the two is wrong, and only a person knows which. This changes the 0.25.0 rule that `reviewDecision` does nothing. **Rejected:** skipping such a case, because a smaller scored set is easy to miss.
- **Only the current decision is checked, and only on reviewed cases.** `firstReviewDecision` is the history of a disagreement, and an unreviewed case is not scored.
- **A reviewed case that expects `inconclusive` has no `reviewDecision`.** The field has no such value, and `circuit review` removed it when it accepted one, so its files still load. The error says to remove the field.

## 2026-12-22: Formatting and lint checks (0.39.3)

- **oxlint for linting.** It is one package without plugins to keep in step, and it checks import order and import cycles, which the 0.9.0 review found by hand. Only cycles at run time are refused: a type-only import is gone after the build, so it can't cause a load-order bug. **Rejected:** ESLint with typescript-eslint, which needs several packages for the same rules.
- **Prettier for code only, 120 columns.** A width of 100 rewraps three times as many lines, and 140 is hard to review side by side. The docs stay out, because Prettier would realign every table.
- **CI tests Node 20.19.0.** `engines` allows it, so it has to be tested. Dropping it would be a breaking change. **Rejected:** Node 20 on Windows as well, because it would double the slowest job for little.

## 2026-12-22: `runAgent` in parts (0.39.2)

- **`src/execution/` has one file for each job:** the first fault, the events, tool calls, model calls with their budgets, the reason for a failure, and the record. `runAgent` only puts them in order. The rules for which fault wins are in `faults.ts` and `failure.ts`, and can be tested without an agent.
- **Rejected:** one class for the whole execution, because it would share the same thirty variables under another name.

## 2026-12-22: Vitest hands over the worker settings (0.39.1)

- **Settings travel with `provide` and `inject`.** Only the test worker can read them. **Rejected:** deleting the environment variable once a worker has read it, because workers are reused and a rerun changes the settings.
- **The runner has `setWorkerSettings`.** How a worker gets its settings depends on the engine, so it belongs behind the runner interface.

## 2026-12-22: Report files name their format (0.39.0)

- **`--output format=path`, repeated for each file.** One run can then feed both a CI dashboard and a script. **Rejected:** guessing the format from the file's extension, because a typo would silently write the wrong one.
- **`--outputFile` stays.** It is Vitest's name for the same thing, and existing scripts use it.
- **Stdout holds one report.** Mixed output can't be parsed, so the command stops before it spends anything on a run.

## 2026-12-22: `diff` passes on equal evidence (0.38.2)

- **The same gap on both sides is a note.** `diff` compares what was recorded, and a plain function never records its tools, so a rule that needs full coverage could never pass it. The note keeps the limit visible. **Rejected:** a pass without a note, because it would read as proof that the tool calls were the same.
- **Messages are compared by position.** They are recorded in order, and a changed order is a change in the conversation. **Rejected:** pairing them by content, because it hides that.

## 2026-12-22: One table of commands (0.38.1)

- **A command is one object: name, usage, flags and handler.** Help, values and checks for unknown flags come from it, so a new flag can't miss one of them. **Rejected:** a CLI library, because Circuit has to pass unknown flags on to Vitest and still catch typos of its own, which the libraries' parsers don't offer together.
- **`list` accepts the flags of `test`.** Swapping the command's name then shows what a run would do. Its help shows only the flags that change the list.

## 2026-12-22: Evidence has its own folder, and `attach` (0.38.0)

- **Records, attachments and baselines each have a folder.** Replay can tell records from other files by where they are, and a project can commit baselines without the rest. **Rejected:** skipping files by their shape, because a damaged record would then be skipped as well.
- **`attach` copies at once.** Records wait in memory for the verdict, but a test often removes its files in a cleanup, before the verdict is known. **Rejected:** keeping the content in memory, because a video or a trace can be large.
- **Circuit deletes only what it made.** A list of paths can't say whether a file is temporary. This replaces the rule from 0.10.0, which deleted listed files inside the evidence folder.
- **Attached files aren't redacted.** Circuit can't redact an image or an unknown format, and a half-redacted file looks safe. The docs say so in both places.

## 2026-12-22: Smaller reports (0.37.0)

- **Records and findings are only in `attempts`.** A trial keeps its outcome (`verdict`, `error`, `artifacts`), which is small and what most readers want first. **Rejected:** dropping the attempts and keeping the trial's copy, because a retried trial would lose the evidence of the outage.
- **No indentation, and no option for it.** Programs read this file, and `jq .` indents it. Indentation was 40% of its size.
- **JUnit has the terminal's text.** CI systems show that text to people, and one function writes it for both. **Rejected:** a separate JUnit summary, which would drift from the terminal's.

## 2026-12-22: What identifies a test and its settings (0.36.0)

- **Test IDs start at the config folder.** It is the one folder that every run of a project shares. **Rejected:** the Git root, because a project may have none, and looking for a config in parent folders, which would change which settings a run uses.
- **The config hash lists the settings it covers.** A setting that is added later stays out until someone decides that it affects a measurement. **Rejected:** listing the ones to leave out, because that is how `reporters` came to mark every test as changed.
- **`gitDirty` is a flag, not a hash of the changes.** The flag says that the commit doesn't identify the code, which is what a reader needs. **Rejected:** hashing the diff, because it misses untracked files and reads every changed file on each run.
- **An unknown `gitDirty` is absent, not `null`.** Synthetic records stay the same, so judge cases keep their recording hash.

## 2026-12-22: A limit on judge calls, and a judge needs a reviewed case (0.35.0)

- **Four judge calls at once by default.** Fifty repeats at the same moment meet a provider's rate limit, or a local model that answers one at a time. **Rejected:** the test's `concurrency` setting, because it counts trials, and a project setting, because each judge has its own model behind it.
- **No reviewed case is a failure, in a test of its own.** The test stays and passes once a case is reviewed, so `--rerun` finds it. The other judges in the file still run, and the failure has a name in every report. **Rejected:** throwing when the file loads, as for an empty case file, because that hides those other judges.
- **No extra summary line for unreviewed cases.** Each one already shows as skipped, with `(unreviewed)` in its name.

## 2026-12-22: A judge gets one try to repair its reply (0.34.1)

- **One more try, then inconclusive.** The requirement is still undecided when a judge can't produce a usable reply, and deciding such a requirement is what an appeal is for. **Rejected:** an error, because `retries` covers only outages, so one malformed reply ended a paid run without an appeal.
- **The second try gets the same evidence and the problem, not its own bad reply.** The reply is model output that may repeat instructions from the evidence, and the problem is enough to fix it. **Rejected:** a setting for the number of tries, until someone needs it.
- **A judge test still treats it as an error.** An unusable reply isn't a judgement, so it must not agree with a case that expects `inconclusive`.
- **A custom evaluator isn't asked again.** Circuit can't tell it what was wrong through its interface, and a second identical call may give the same answer. Its bad citations become inconclusive, and mistakes in its code stay errors.

## 2026-12-22: One interval, and selections are plain arrays (0.34.0)

- **One interval, over the trials that passed or failed.** An interval estimates the agent's pass rate, and an outage or an undecided judge says nothing about it. The counts next to it show what was left out. **Rejected:** keeping the interval over planned trials, because it treats a provider outage as an agent failure, and two intervals made readers choose.
- **The field keeps its name, `conclusiveSuccessInterval`.** The name says which trials it covers. **Rejected:** a shorter name, which would break readers of the report for nothing.
- **`selectDataset` returns cases, not a wrapper with a manifest.** The options in the test file and the seed already reproduce a selection, and each report has the case's fixture hash. The hash input stays the same, so existing seeds keep their picks.

## 2026-12-22: `circuit init` prints the exclude (0.33.0)

- **`init` creates files and gives advice. It doesn't edit scripts.** The edit was one flag, once per project. Doing it safely took six files: a shell-syntax check, workspace discovery for four package managers, a Vitest version check, a prompt and an atomic write. **Rejected:** editing only the simplest scripts, because the checks that tell them apart are most of that code.
- **The advice is always printed.** Reading `package.json` to decide when to print it would bring back part of the script check, and two extra lines cost nothing.

## 2026-12-22: Baselines drop state and old formats (0.32.0)

- **State is asserted, not compared statistically.** `stateChanged` guessed whether a mix of end states had changed. At three trials it warned by chance in about one case in five, and it missed shifts smaller than half. `toHaveState` decides each execution. This replaces the decisions on `stateChanged` for 0.7.0 and 0.8.0. **Rejected:** comparing only the most common state, which still warns by chance when two states are about as common.
- **One baseline format at a time.** An older baseline gets a clear error and one command to fix it. Reading four formats meant optional fields and rules that applied to some files only. **Rejected:** reading format 4 without its state fields, because a baseline is cheap to save again and most releases before 1.0 change the settings it was measured with.

## 2026-12-22: `circuit compare` is removed (0.31.0)

- **Baselines are the one way to compare runs.** `compare` answered the same question from two JSON reports, with its own schema, its own rules for which cases count and two kinds of pass-rate change. Baselines also have checks that can fail a build. **Rejected:** letting `compare` read two baselines, which keeps a second command and a second output for them.
- **`--compare` prints a line for each case.** Without checks it printed raw JSON, which was no substitute for the table of the removed command.
- **What is lost:** comparing two old reports, the summary for each adapter, and the warning when a case has the same ID but another input. A baseline sees that only through `fixture`. A report is plain JSON, so a script can do the first two.

## 2026-12-22: The run budget is a shared counter (0.30.0)

- **The CLI counts; workers send two messages.** `start` counts a call or refuses it, and `charge` adds its cost. It uses `BudgetLedger`, so `budget`, `testBudget` and `runBudget` follow the same rules. The code before this kept reservations, sessions and run generations to promise that spending never passes the limit. **Rejected:** keeping that promise, because it held only when each call declared a true maximum, and an overshoot of the calls in flight is small for a test run.
- **An unknown cost counts as the declared maximum, or stops the run.** The built-in judges can't know their price, so without this a `cost` limit would silently leave them out. **Rejected:** counting unknown costs as zero with a note in the report, which spends past the limit without stopping.
- **One limit for the run.** Separate `agent` and `evaluator` ceilings are removed. `testBudget` limits agents, and judge calls follow from the number of criteria.
- **A lost connection fails the call.** The worker can't know the count, so it doesn't spend.

## 2026-12-22: Appeals run on inconclusive verdicts only (0.29.0)

- **An appeal answers one question: what if the first judge can't decide?** `appeal: judge` is the whole setting. Sample rates had three levels (criterion, judge, default), and random picks made two runs of the same suite differ. **Rejected:** keeping `sample` with a fixed rate of 0 or 1, because appealing every pass and fail is the same as using the stronger judge first.
- **No cap on appeals.** `maxAppeals` needed its own counter, with slots to give back when a call never started. The evaluator limits already cover the calls.
- **A judge test runs the judge as tests do.** To check one model alone, define a judge with only that model. **Rejected:** keeping the `off` and `only` modes, which gave a second way to name the same judges.
- **An unused `appealSample` is refused, not ignored.** Someone who set it on a critical criterion expects a second opinion on each pass, and should know that it's gone.

## 2026-12-22: One name for each limit (0.28.0)

- **`modelCalls` is the count of model requests.** `steps` was computed from the same events and was never different. **Rejected:** keeping `steps` for agent loops that take several turns, because Circuit sees requests, not turns.
- **Matchers are named after their metric.** That is why `toHaveTokensAtMost` and `toHaveCostAtMost` stay. **Rejected:** keeping the other names as aliases, which puts two names for one check in every editor list.
- **Older records still load.** `steps` is optional in the schema and must equal `modelCalls`. The record version stays the same, because the metric was a copy.
- **Overlapping live files get a line in the docs, not a note in the report.** The note needed its own detection and a rule for each way to set Vitest's file limit.

## 2026-12-22: `processAgent` and `isolation` are removed (0.27.0)

- **Hard termination is a documented adapter, not an export.** `processAgent` could not record tool or model calls, so a test through it could check only the output. The adapter is ten lines, and an author can choose the arguments and environment. A test runs the documented code. **Rejected:** making `processAgent` record calls over IPC, which is a second adapter protocol for a rare need.
- **`isolation` was a second name for a Vitest option.** `'process'` set `pool: 'forks'` and `isolate: true`, which are Vitest's defaults since version 2. Circuit passes `--pool` on.

## 2026-12-22: Calibration reports are removed (0.26.0)

- **Judge tests are the one way to check a judge.** They answer the same question, whether the judge gives the expected verdict on reviewed cases, and their results are in the normal report. Calibration had a second format with its own versions, counts and comparison. **Rejected:** keeping `calibrate` alone, because it would still be a second way with no retries, budgets or redaction.
- **There is no replacement for the stored comparison.** Running both judges over one case file costs more calls than reading an old report, but compares them on the same outputs at the same time.

## 2026-12-22: `circuit review` is removed (0.25.0)

- **People review judge cases in an editor.** `test.judge` needs only `expected` and `reviewed`, and a case file is plain JSONL. Blind labels, ambiguous cases and a history of decisions belong in a labelling tool. **Rejected:** keeping only the simple accept and flip loop, which saves little over an editor.
- **The `judges` setting and the code that finds judges by name go with it.** Tests import their judges.
- **The fields that it wrote are still accepted.** `proposal`, `reviewDecision`, `firstReviewDecision` and `reviewNote` do nothing, but case files are read strictly, so without them older files would stop loading.

## 2026-12-22: `circuit generate` is removed (0.24.0)

- **Circuit doesn't write judge cases.** Any model can draft them, and a case file is plain JSONL. The command had its own prompt, reply format, call limit and model setting beside those of the judges, and none of it ran in `circuit test`. **Rejected:** keeping it as a hidden command, which costs the same to maintain.
- **The `origin`, `generator` and `note` fields stay.** Case files are read strictly, so without them the files that the command wrote would stop loading.
- **`createStructuredModel` stays.** It is documented, it is a thin layer over the judges' own clients, and a script that drafts cases can use it.

## 2026-12-22: Entry points list their exports (0.23.0)

- **Each entry point names what it exports.** `export *` from source files made nearly every helper public, so any refactor could break a user. `tests/fixtures/exports.txt` holds the full list, and a test fails when it changes. The main entry point still uses `export *` for `core`, `evidence` and `config`, because those are lists themselves. **Rejected:** repeating those lists in the main entry point, which would let them drift apart.
- **A name stays public when the documentation covers it, or when a public signature needs it.** That includes error classes that user code can receive or pass to `fault`. The others were removed at once. **Rejected:** a release with deprecation warnings first, because Circuit is before 1.0, and a module can't warn when one of its exports is imported.
- **`evidence.ts` only lists exports.** The functions that save, load and replay records are in `artifacts.ts`. `evaluation.ts` needed one of them, and importing it from the list made a cycle, so import order could break it.

## 2026-12-22: Both OpenAI APIs are routed (0.22.0)

- **The SDK's own `parse` runs around the routed call.** It runs on a copy of the client whose `fetch` is Circuit's `create` call. Its input checks come before anything is paid for. Scripted and live replies take the same path, and a reply that the schema refuses is still in the record. **Rejected:** our own parsing, which would have to follow the SDK's rules for schemas, refusals and strict tools.
- **An unrouted live request lowers coverage.** It isn't an error, because the agent works in production. The record is just not complete. **Rejected:** a warning only, because a limit on model calls would still pass.
- **A `GET` doesn't count.** It lists or reads, and runs no model. Every other request might.
- **OpenAI's built-in tools lower tool coverage.** Circuit sees that they ran, not what they were asked or returned in a form it can record.
- **Live requests are watched on a copy of the client only when the copy has the same settings and stubs.** Otherwise the client is left alone, because a live call with the wrong key or address is worse than a missed check.
- **Streaming and `runTools` stay unsupported.** They need a scripted stream, which no finding asked for.

## 2026-12-22: Decided results stand, and forbidden tools stay forbidden (0.21.0)

- **A met pass rate is a pass.** With 4 of 5 passed at `minPassRate: 0.6`, the fifth trial can't change the result. **Rejected:** inconclusive on any unclear trial, which made long live runs fail over one unsure judge.
- **An undecided critical criterion still blocks a pass.** It could be a violation, and one violation fails the test at any pass rate, so the result isn't decided yet. It is inconclusive and not a failure, as since 0.13.0.
- **Calling a forbidden tool fails the trial.** The author said it must not happen. An agent that catches the error has still tried. `allowAttempt` opts out for one tool. **Rejected:** a warning first, because a test that passes while the agent tries to delete data is the problem itself.
- **It is a failure, not a critical violation.** It counts against the pass rate like any other. Use `critical` for zero tolerance.
- **Unmocked tools don't fail the trial.** Nobody said the agent must not call them.
- **An outage after the attempt isn't retried.** A retry would replace the attempt that broke the rule.

## 2026-12-22: Every form of `test` runs through Circuit (0.20.0)

- **`test.for` is `test.each`.** A test written with it ran once per row whatever `trials` said, and it was missing from the report. **Rejected:** removing it, because people who know Vitest reach for it.
- **`test.extend` is an error.** Its fixtures belong to one Vitest test, not to a trial, so they can't be fresh for each one. **Rejected:** a warning, which is easy to miss in CI, and our own fixture system, which `setup` and `onCleanup` already cover.
- **Options go with the rows.** They apply to every row. **Rejected:** Vitest's place for them, between the name and the callback, as a second way to do the same thing. That form throws and says where they go, as does a timeout after the callback.

## 2026-12-22: Conformance has an unverified status (0.19.0)

- **A declaration the helper can't check is `unverified`.** It used to be `fail`, so a correct adapter could never pass, and people learned to ignore failures. **Rejected:** `unsupported`, because that means the adapter doesn't declare the capability.
- **A missing fixture is still a `fail`.** The helper can check that capability, and the author can supply what it needs.
- **The model probe's reply is text only.** The probe is about recording one model call and its usage. **Rejected:** scripted tool calls, which the tool probes already cover.

## 2026-12-22: Unused scripted replies are reported (0.18.0)

- **Reported by default, a failure only with `strictScripts`.** Existing suites may script spare replies on purpose. **Rejected:** failing by default, which would break those suites over a test's setup instead of the agent.
- **Only one-time replies count.** A fallback such as `tools.mock(name, value)` says what happens if the tool is called, not that it must be.
- **An attempt with a live run is left out.** Live runs never use scripts, so a test written for both modes would always have some left.
- **A function given to `model.respond` answers one call.** It is one step in the script, like every other reply, so it can be left unused as well. **Rejected:** a function that answers every call, as `tools.mock` has, because it would hide an agent that loops.

## 2026-12-22: Text next to tool calls stays in the record (0.17.1)

- **`tool_calls` responses get an optional `text`.** One model reply stays one event. **Rejected:** a separate output event for the text, because it would break the link between the text and the calls it explains.
- **The record version stays the same.** Earlier optional fields were added in the same way, and only records that have the text are unreadable to older versions.
- **Blank text is dropped.** Some models send an empty string or a line break with every tool call.

## 2026-12-22: Judges explain first and cite short IDs (0.17.0)

- **The reply is explanation, IDs, verdict.** Models write a structured reply in the order of its schema. With the verdict first, a small model committed to `fail` and then reasoned its way to a pass. **Rejected:** a second call to check the verdict, which doubles the cost.
- **Judges get short IDs, listed in the schema.** A small model can't copy a UUID reliably, and it cited the record's own ID. The IDs are mapped back, so records and findings don't change. Above 250 IDs the schema doesn't list them, because providers limit its size. An invented ID is then caught when the reply is read. It is an error, not an inconclusive verdict, as before. **Rejected:** putting short IDs in the records, which would change the file format for one reader.
- **Accepted cost.** Each combination of event and state counts needs its own schema, and a provider that compiles schemas does so once for each. The IDs always count from `e1` and `s1`, so records with the same counts share one.
- **Judges don't see provenance.** Commit and file hashes, tool definitions and framework versions say nothing about what the agent did. Coverage stays, because it tells a judge when evidence is missing.
- **`effort` is plain text for OpenAI and Ollama.** The accepted values depend on the model. **Rejected:** a fixed list, which would refuse values that a new model accepts.

## 2026-12-22: Cost limits don't fail valid runs (0.16.0)

- **A call waits instead of failing.** Under a `cost` limit, calls overlap while their declared maximums fit, and otherwise take turns. **Rejected:** refusing a call whose maximum doesn't fit, as hard run budgets do, because `budget` and `testBudget` have always allowed a call that may turn out cheap.
- **A failed call costs what it reported, or nothing.** Most outages aren't billed, and a retry must be able to run. If that cost passes the limit, the call's own error is reported when it ends the run. If the agent catches it, the run fails with origin `'budget'`. **Rejected:** charging the declared maximum, which would let one outage use up a small budget.
- **A call cut off by a timeout or cancellation stops holding its place.** A provider that ignores the signal must not block the test's next execution. If it replies later, the cost it reports still counts, so spending can pass the limit and a later execution can be the one that stops. **Rejected:** holding the place until the provider answers, because it may never answer.
- **Accepted limit.** A model call made inside another call's provider function can wait for itself under a `cost` limit, until the timeout. Declared maximums that fit together avoid it.
- **A successful call without a cost still stops the run.** Circuit can't enforce a limit on spending it can't see.
- **A budget stop has its own origin and still fails the trial.** The origin tells a limit from a crash. This replaces the 0.9.0 rule that a local budget refusal keeps the agent origin. The verdict stays `fail`, because a budget is an expectation about the agent. **Rejected:** an error, which would hide a runaway agent from the pass rate.
- **The run budget keeps its own ledger.** It works across processes, and a later release replaces it with a simpler counter. The two share the exact cost arithmetic. For `budget` and `testBudget`, reported costs are rounded to the nearest billionth, so floating-point noise can't pass a limit. The run budget rounds them up.

## 2026-12-22: A trial has its own limit (0.15.0)

- **`trialTimeout` is separate from `timeout`.** `timeout` covers one execution. A trial also holds setup, more runs and judge calls, so it needs its own limit. **Rejected:** stopping the trial's clock during runs and judge calls, because the limit would no longer be a time anyone can predict, and Vitest needs one.
- **The default is 5 minutes.** It leaves room for several runs and two calls to a built-in judge, whose own limit is up to 2 minutes. A run that hangs still ends after `timeout`, so only a hang in the test's own code waits that long. **Rejected:** a multiple of `timeout`, since a judge's speed has nothing to do with the agent's limit.
- **A judge's limit is the evaluator's own `timeout`.** The built-in judges already have one, and the trial limit no longer cuts it short. A custom evaluator gets `context.signal` and has to pass it on. Circuit can't stop one that ignores it, but refuses its later model calls. **Rejected:** a `judgeTimeout` setting, which would be a second limit on the same request.

## 2026-12-22: An HTTP status is an outage only from a model call (0.14.0)

- **Where the error came from decides.** Circuit notes each error that a model call throws, live or scripted, and trusts an HTTP 429 or 5xx only on those, also when the agent rethrows one as a `cause`. **Rejected:** trusting the status anywhere, which retried an app's own 502 as an outage; and wrapping provider errors in an `InfrastructureError`, which would break agents that check the SDK's error class. The AI SDK's `RetryError` is followed through `lastError`, because it has no `cause`. Methods that a wrapped client doesn't replace, such as `responses.create`, aren't model calls to Circuit, so their status needs `isInfrastructure`.
- **Network failures count anywhere.** `ECONNREFUSED` or `fetch failed` means that a request got no answer, whoever sent it.
- **Adapters can add their own rule.** `isInfrastructure` covers agents that call a provider directly. Circuit asks it only about errors the agent threw, so a timeout, an exhausted budget or a capture failure keeps its origin. If it throws or doesn't return true or false, the failure stays the agent's, and the message says so. **Rejected:** a project-wide setting, since only the adapter knows what its agent throws.
- **A live tool's HTTP error is the agent's failure.** Circuit can't tell a tool that is down from one that rejected a bad call. The handler can throw an `InfrastructureError`.

## 2026-12-22: Matchers accept Vitest's asymmetric matchers and schema formats (0.13.1)

- **Findings hold the matcher's text.** `expect.any(String)` is stored as `Any<String>`, because evidence is plain JSON. **Rejected:** leaving it out of the finding, which hides what the check asked for. Values inside a matcher are redacted before the text is made, because key rules can't see into text. **Rejected:** redacting only the finished text, which leaves `password` in `objectContaining` readable.
- **Formats are checked with `ajv-formats`.** It is maintained with Ajv, and an unknown format is still an error. **Rejected:** `validateFormats: false`, which would pass an invalid email without a word.
- **Native fixtures are created on first use.** Vitest can extend `test` only during a test run. **Rejected:** a separate entry point for scripts, since a file shared with tests would still import the main one.

## 2026-12-22: Judge verdicts follow the requirement, not its wording (0.13.0)

- **Only `actions` asks for a cited tool call.** The test author names the tools, and Circuit checks each one. **Rejected:** matching words such as "completed" or "created", which cancelled correct passes on agents with no tools; and keeping the word list as a warning, which would appear on correct passes just as often.
- **A failed critical criterion marks the trial critical, even if the test catches the error.** The finding carries the mark, and the trial reads its findings, so the matcher needs no access to the trial. **Rejected:** renaming the field, since authors already expect it to work.
- **Only a failed verdict is a violation.** An inconclusive verdict or a judge error leaves the trial inconclusive or errored, and an outage can still be retried. The exception is a trial that already had a critical failure the test caught. A later outage makes it an error, but the violation still counts and the trial is not retried, as with `critical(fn)`. **Rejected:** counting every error, as `critical(fn)` does, because a judge that can't decide hasn't shown that anything went wrong.
- **Accepted limit.** Only verdicts that arrive before the trial ends count. If another check in `Promise.all` rejects first, a later critical failure is missed. `critical(fn)` has the same limit.

## 2026-12-22: Trials don't share data, and cleanup stays in the evidence folder (0.12.1)

- **Only files inside `directory` are deleted.** The real path of the file's folder decides, so a link inside the evidence folder can't lead cleanup outside it. If the location can't be resolved, the file is kept. A listed file that is already gone is not an error, since there is nothing left to clean up. **Rejected:** deleting nothing, which would leave a passing test's evidence behind under `on-failure`; and comparing path text, which links and `..` can defeat.
- **Copy the input per run and static mock values per call.** The copy can be changed, so agents that edit their input still work. **Rejected:** passing the frozen recorded copy, which would make those agents throw; and copying once per trial, which still lets one call change the next. Circuit builds the copy itself. **Rejected:** `structuredClone`, because under Vitest's VM pools it returns objects from another realm, which the evidence check refuses.
- **Dynamic mocks are not copied.** Their function decides what to return, and may share state on purpose. A value that isn't plain JSON is returned as it is, so the evidence error can name its path.

## 2026-12-22: Mistyped options stop the run (0.12.0)

- **Only near matches stop.** An option one or two edits away from a Circuit option is an error with a suggestion. Names under six letters allow one edit, and swapping two adjacent letters counts as one. Any other unknown option goes to Vitest and is listed on stderr. **Rejected:** refusing everything Vitest doesn't document, because its parser accepts any option, its list changes between releases, and `--no-` forms and nested names such as `--coverage.provider` would each need rules.
- **A real Vitest option must never be refused.** A test compares every option in Vitest's own help with the near-match rule, so a new Vitest release that adds a similar name fails that test rather than a user's run.
- **Values passed to Vitest are not printed.** The "Passed to Vitest" line has names only, since a value can hold a secret. An invalid value for a Circuit option is shown in its error, after redaction, because the user needs to see what was rejected.
- **Options after `--` are checked too.** Circuit reads its own options on both sides of `--`, and Vitest ignores everything after it, so a typo there would be lost. **Rejected:** no longer reading Circuit options after `--`, which would break commands that work today.

## 2026-12-22: Baseline names are checked before the run (0.11.0)

- **Check first, save last.** `openBaselines` checks both names and loads the comparison baseline before any test runs. Reports go out before the baseline file is written. **Rejected:** checking only in the run's end handler, which can't give back a finished live run.
- **Replacing a baseline needs `--update-baseline`, which can't be combined with `--rerun`.** A rerun covers only the selected cases, so it would replace a full baseline with a partial one. File and `-t` filters are allowed, since the user chose that scope. **Rejected:** replacing by default, since a mistyped name would silently destroy a reference; and a prompt, which CI can't answer.
- **A baseline that can't be written exits 2, but the report keeps the tests' own exit code.** The report is already out by then, and it describes the tests, not the disk. **Rejected:** writing the baseline first, which is what lost reports before.
- **A baseline appears under its name only once it's complete.** New and replaced baselines are both written to a temporary file first. **Rejected:** writing straight to the final path, since a full disk leaves a truncated file that can't be compared with and blocks its name.
- **In watch mode, only the first run can be saved.** A rerun reports only the files that ran again, so if the first run errors or can't be written, nothing is saved until the command is restarted. Reruns keep comparing with the baseline loaded at launch. **Rejected:** saving the first run that succeeds, or saving again on each rerun, since either could store a partial baseline.

## 2026-12-22: Mock mode blocks unrouted SDK calls (0.10.0)

- **Block at `fetch`.** In mock mode, `wrapOpenAI` and `wrapAnthropic` wrap a copy of the client, made with `withOptions`, whose `fetch` refuses every request. The SDKs' other methods keep their own reference to the client, so replacing methods one by one can't stop them. **Rejected:** a list of blocked methods, which goes stale with each SDK release; patching the global `fetch`, which affects unrelated code and misses clients with their own; and changing the user's client, which would leak into live runs and other tests.
- **A blocked call is a `harness` fault (exit 2).** The SDKs turn a throwing `fetch` into a connection error that agents often catch, so the fault is recorded on the execution. The test setup can't answer the call, so counting it as an agent failure would distort pass rates. **Rejected:** only throwing, which a caught error hides.
- **`ExecutionContext.fault(error)` is public and optional.** Any adapter may have to stop a call Circuit can't control. It is optional so hand-written contexts still type-check. `runAgent` always provides it. **Rejected:** an internal hook, which custom adapters couldn't use.
- **Clients without `withOptions` are not blocked.** This covers hand-written fakes and older SDK versions. **Rejected:** throwing when wrapping, which would break the fakes the wrappers support.
- **Accepted limits.** Stubs set on the original client don't reach the wrapped copy, so set them on the wrapped client. WebSocket classes and Anthropic token exchanges that use the parent client's `fetch` are not blocked. An OpenAI client with X.509 workload identity can't be wrapped in mock mode.
- **Deferred.** Routing `parse` and `responses.create`, and reporting unrouted live calls, is a later PR.

## 2026-12-21: Evidence, comparison and review (0.9.0)

- **Evidence failures.** Missing mandatory evidence prevents a conclusive verdict. Capture failures have origin `evidence` and exit 2, since counting them as agent failures (exit 1) would distort pass rates.
- **First fault.** Keep the first fault per execution even if the agent catches it. Later errors could obscure the original cause. A local budget refusal retains agent origin, and a capture failure after cancellation or timeout cannot replace that outcome.
- **Configuration errors.** Block the affected test's remaining trials because repeating the same invalid configuration cannot produce a verdict. Keep partial evidence and continue unrelated tests.
- **Comparisons.** Weight shared cases equally so changes in trial counts or case selection cannot move the comparable rate by themselves. Require stable IDs, the same single adapter, matching known inputs and fixture, unchanged judges and rubrics, and complete counts. Exclude configuration-blocked cases. Keep raw totals separately.
- **Blind review.** Hide the proposal until the reviewer decides. Preserve `firstReviewDecision` separately from the latest `reviewDecision` so resolving ambiguity does not erase the original judgment.

## 2026-12-21: `stateChanged` compares state frequencies (0.8.0)

Context: KNOWN_ISSUES had two `stateChanged` problems. Comparing the set of distinct state fingerprints flapped on agents whose state varies between trials, and editing `state.ignore` flagged every case. The maintainer approved the design.

### Decision: total variation distance with a fixed 0.5 threshold

Baselines count how many executions left each state fingerprint. With at least `minSamples` executions on both sides, and at least 3, `stateChanged` is true when the total variation distance between the two distributions is 0.5 or more.

A drop from every execution to half or less reaches the threshold. Sampling alone can cause this. For two equally likely states, independent executions and equal sample sizes per run, the chance of a warning per case is about 22% at 3 executions, 29% at 4, 11% at 5, 4% at 10 and 0.2% at 20. The old distinct-set rule warned about 41% of the time at 3, 23% at 4 and 0.4% at 10. Neither rule wins at every sample size.

The benefit is clearer for occasional states. With a 90/10 split, the frequency rule warns about 4.1% of the time at 3 executions and 0.13% at 10, compared with about 40% and 45% for the set rule. These rates assume both samples meet `minSamples`. They come from summing the probabilities of pairs of independent binomial counts that trigger each rule.

**Rejected:**
- **TVD only at `max(minSamples, 10)` executions.** The maintainer chose to keep the configured sample minimum and document small-sample warning rates in KNOWN_ISSUES.md. A floor of 3 was adopted instead (next decision).
- **Majority (typical) state.** Compares only the state left by more than half the executions. It goes silent when no state has a majority, misses a new state that rises to 49%, and still flaps when a state hovers near 50%.
- **Common-set hysteresis.** Compare the set of states seen in at least some share of trials, with separate enter and exit thresholds. Two thresholds to explain and tune, and it still reasons about membership rather than frequency.
- **Fisher's exact test (or another significance test).** Correct in principle, but at typical trial counts (3 to 10) it has little power, its p-value is hard to explain in a CI warning, and it multiplies across many cases without a correction.
- **Most-common state only.** Like the majority rule, it ignores everything but one state, and ties make it unstable.

### Decision: TVD needs at least 3 executions on both sides

`STATE_FREQUENCY_MIN_SAMPLES = 3`. Below `max(minSamples, 3)` executions with state on either side, the shared-state fallback applies.

**Why:** at 1 or 2 executions TVD gives the same answers as the old set rule (for two equally likely states, 50% and 62.5% false warnings), and at 2 it is noisier than the fallback (12.5%). From 3 up it costs nothing.

**Rejected:** rejecting `minSamples < 3` in config, because `minSamples` also gates the other rules.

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

Version 4 baselines store `state.ignore` (sorted, deduplicated). When it differs from the current list, Circuit sets `stateIgnoreChanged` for cases present in both runs and counts the current run's state again with the baseline's list, so both sides are compared under the same paths. With `baselineChecks` configured, the terminal notes this and suggests saving a new baseline. Otherwise the terminal prints the field in the comparison JSON.

**Why:** an ignore-list edit is a config change that only affects state, and callers need to tell it apart from a real state change and from the config hash.

**Rejected:**
- Skipping the state check when the list differs (the first 0.8.0 design). A regression in the same run went unreported, and the recommended re-save then made it the reference.
- Comparing under both lists and warning only if both warn. More to explain for a rare case.
- Folding it into `configChanged`. That flag means the case's config hash changed and drives the "agent or configuration changed" warning; mixing in a project-wide state setting would make it ambiguous and could hide real config changes behind a routine ignore edit.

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

### Decision: 0.8.0 includes behaviour-preserving refactors

The replay command moved to `src/commands/replay.ts`, CLI worker settings got a shared type, rerun selection and per-test artifacts became named helpers, and `noUnusedLocals` is on.

**Why:** they are code moves with no change to cancel, error or output behaviour, they were reviewed with the release and the full suite passes, and splitting them out would cost a rebase and a second review for no behaviour gain. `withDeadline` stays deferred because unifying its three sites changes cancel semantics.

**Rejected:** splitting them into a separate PR.

### Deferred (not in 0.8.0)

- **`withDeadline` helper.** The three deadline sites have different cancel semantics; unifying them is a refactor that deserves its own PR and tests, not a release fix.
- **`eventId` to `id` rename.** It changes a persisted record schema, which needs a version bump and a migration story of its own.
- **Showing which state rule ran** (frequency, shared-state fallback, version 3 set rule). An additive report field, useful because the fallback below `minSamples` is otherwise silent.
- **Replay follow-ups.** Report physical line numbers in `loadExecutions` errors and read single files once. Pre-existing behaviour, moved unchanged.
- **Usage-aggregation module.** A follow-up to 0.7.0's usage tracking; unrelated to the state fixes and kept out to keep this release small.
