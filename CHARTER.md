# Charter

What Circuit is for, and what it isn't. Check a new feature against this page before you build it.

## Users

TypeScript developers who test their own agents, locally and in CI.

## Core jobs

1. Run an agent with mocked or live tools and models.
2. Assert on what it did, from its trace.
3. Give an honest verdict over repeated trials.
4. Judge output, and test the judge.
5. Gate CI against a baseline.

## Circuit doesn't

- store or host runs (`circuit report` on a folder only shows the report files that you keep)
- label or generate datasets
- sandbox agents
- analyze reports beyond what one comparison or one folder page shows

## Features

| Tag | Features |
| --- | --- |
| Core | The test API, adapters and SDK wrappers, mocks, matchers, trials, records, redaction, terminal, JSON and JUnit reports, baselines, judges with appeals, judge tests, `loadReport` and `parseReport`, `circuit report` for one run |
| Experimental | `pairReports`, `circuit report` for two reports or a folder, `lintJudgeCases` |
| Deprecated | `expect(record).toSatisfy(criterion)`, removed in 2.0 |

[Compatibility and upgrades](docs/guide/compatibility.md) says what each tag promises to users.
