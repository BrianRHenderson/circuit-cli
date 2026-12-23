import { expect, test } from 'vitest';
// @ts-expect-error Only the alias in this package's Vitest config resolves it.
import { owner } from '#owner';

test('b uses its own config', () =>
  expect({ env: process.env.PACKAGE, setup: process.env.SETUP, alias: owner }).toEqual({
    env: 'b',
    setup: 'b',
    alias: 'b',
  }));
