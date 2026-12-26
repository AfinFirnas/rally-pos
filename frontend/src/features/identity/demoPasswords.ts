/** Demo Mode passwords: the seeded accounts accept any, registered ones their own. */
export function demoPasswordMatches(passwordHash: string, password: string): boolean {
  if (password.length < 1) return false;
  return passwordHash.startsWith('DEMO_HASH_') || passwordHash === `DEMO_PW_${password}`;
}

/** False for accounts that only sign in with KYUUCON or Google. */
export const demoAccountHasPassword = (passwordHash: string): boolean => /^DEMO_(HASH|PW)_/.test(passwordHash);
