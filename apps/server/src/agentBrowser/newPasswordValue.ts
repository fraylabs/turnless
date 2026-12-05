import * as NodeCrypto from "node:crypto";

/**
 * The most characters a generated new password may have. Sites cap passwords
 * (TikTok allows 8-20); 20 fits the strictest one seen so far.
 */
export const NEW_PASSWORD_MAX_LENGTH = 20;

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGIT = "23456789";
const SYMBOL = "!#%+=?@";

/**
 * A strong generated password for a site's new-password field: 16 random
 * base64url characters (12 random bytes, 96 bits) plus one character of each
 * class (upper, lower, digit, symbol) for sites that demand them: 20 in all.
 */
export function generateNewPassword(): string {
  const pick = (set: string) => set[NodeCrypto.randomInt(set.length)]!;
  return (
    NodeCrypto.randomBytes(12).toString("base64url") +
    pick(UPPER) +
    pick(LOWER) +
    pick(DIGIT) +
    pick(SYMBOL)
  );
}
