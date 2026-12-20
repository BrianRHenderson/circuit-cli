import { expect, test } from 'vitest';

test('b uses its own config', () => expect(process.env.PACKAGE).toBe('b'));
