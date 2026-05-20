import { randomBytes } from 'node:crypto';

const VIP_KEY_MOD = 10_000_000_000_000_000n;

export function generateVipKeyText() {
  const value = randomBytes(8).readBigUInt64BE() % VIP_KEY_MOD;
  return value.toString();
}
