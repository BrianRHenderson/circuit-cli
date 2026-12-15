# Getting started

[← Docs home](README.md)

## Requirements

- Node.js **20.19+** on the 20.x line, or **22.12+**
- A TypeScript or JavaScript project. Circuit brings its own Vitest, so you don't need to install it separately.

## Install

From npm:

```sh
npm install --save-dev circuit-cli
```

> The current pre-release is published under the `alpha` dist-tag. If `npm install circuit-cli` gives you an unexpected version, install `circuit-cli@alpha`.

From a local checkout, build a tarball and install that:

```sh
# in the circuit-cli repository
pnpm install
pnpm build
npm pack            # prints the tarball name

# in your project
npm install --save-dev /path/to/circuit-cli-<version>.tgz
```

## Write a first test

Create `tests/hello.circuit.test.ts`:

```ts
import { test, expect } from 'circuit-cli';

test('greets the user', async ({ run }) => {
  const result = await run((name: string) => 'Hello ' + name, { input: 'Alice' });

  expect(result.output).toBe('Hello Alice');
  expect(result).toCompleteWithin(1000);
});
```

`run` executes the agent and returns a frozen **execution record**: input, output, status, timing and every event the agent reported.

## Run it

```sh
npx circuit test
```

Circuit uses Vitest discovery and TypeScript support, so your existing Vitest projects, setup files and file patterns all apply. To narrow discovery to Circuit tests, set `include` in a [config file](configuration.md):

```sh
npx circuit init   # creates circuit.config.ts if it doesn't exist
```

## Next steps

- Make your agent observable with an adapter and mock its tools: [Testing agents](testing-agents.md)
- See every matcher: [Assertions](assertions.md)
- Run a case 20 times and require a 95% pass rate: [Reliability](reliability.md)
