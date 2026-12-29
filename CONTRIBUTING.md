# Contributing

The commands are in the README under [Development](README.md#development). Run `pnpm check` before you open a pull request.

[CHARTER.md](CHARTER.md) says what Circuit is for and which features are experimental.

## Design decisions and reviews

Search [the decision log](docs/decisions.md) before proposing a behaviour change or reporting a regression. Check the current tests and the change that introduced the rule. A reproduction shows what happens. The history helps establish whether that outcome was intended.

Add an entry when a future maintainer could reasonably undo a deliberate trade-off, restore a removed feature, or mistake an accepted limitation for a bug. Skip routine fixes and implementation details. Put the newest decision first, describe the consequence and the alternative rejected, and link the relevant PR or earlier decision. When a rule changes, say which part it replaces and why. Keep the old entry so the change of intent stays visible.

## Tests for a fix

Every bug fix and review finding needs a test that fails without the fix. That doesn't always mean a new test. First look for an existing test of the same behavior, and extend it if you can. Add a new test when there is none, or when the extended one would check unrelated things.

### Check an extended test before you rely on it

An extended test can pass for the wrong reason, or stop catching what it caught before. Compare it with separate tests first. Say the existing test catches fault A, and you extend it to catch fault B as well:

1. Keep the old test, unchanged, next to the extended one.
2. Add a temporary test that looks only for B.
3. Break the code on purpose, and run all three tests in each of these states:

   | Code            | Old test (A) | Temporary test (B) | Extended test (A and B) |
   | --------------- | ------------ | ------------------ | ----------------------- |
   | Neither fault   | passes       | passes             | passes                  |
   | Only A          | fails        | passes             | fails                   |
   | Only B          | passes       | fails              | fails                   |
   | Both A and B    | fails        | fails              | fails                   |

4. Read the failure messages of the extended test in the two "Only" states. Each must name the fault that you put in, not a side effect.
5. If any result differs, fix the extended test, or keep the two tests separate.
6. Remove the faults, the old test and the temporary test. Only the extended test stays.

Put the table with your results in the pull request description.

The same applies when you merge existing tests into one: the tests you merge take the place of the old and the temporary test.
