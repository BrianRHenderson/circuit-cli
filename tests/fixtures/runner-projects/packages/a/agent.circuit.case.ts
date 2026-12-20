import { expect, test } from 'vitest';

test('a uses its own config', () => expect(process.env.PACKAGE).toBe('a'));
