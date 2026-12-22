// Costs as whole billionths, so adding them up never picks up floating-point noise.

/** Convert the decimal representation, including exponents, without floating-point scaling. */
export function costUnits(value: number, rounding: 'down' | 'up' | 'nearest'): bigint {
  if (!Number.isFinite(value) || value < 0) throw Error('Invalid cost');
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw Error('Invalid cost');
  const digits = BigInt(match[1]! + (match[2] ?? ''));
  const shift = 9 + Number(match[3] ?? 0) - (match[2]?.length ?? 0);
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  const rest = digits % divisor;
  const carry = rounding === 'up' ? rest !== 0n : rounding === 'nearest' && rest * 2n >= divisor;
  return digits / divisor + (carry ? 1n : 0n);
}

/** The inverse of `costUnits`, for people to read. */
export function unitsToCost(units: bigint): number {
  return Number(units) / 1e9;
}
