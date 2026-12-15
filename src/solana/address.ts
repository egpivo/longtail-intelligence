const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Syntactic check only: base58 alphabet, 32 to 44 chars. Existence is checked via RPC. */
export function isBase58Address(s: string): boolean {
  return BASE58.test(s);
}
