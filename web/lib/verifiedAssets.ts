/**
 * Verified display symbols for well-known Solana mints (checked 2026-12-15).
 *
 * Display only: a symbol is shown next to (never instead of) the full mint, and only for an exact
 * mint match. Unknown mints keep their abbreviated address. Token symbols from third-party APIs are
 * not used here because anyone can create a token with any symbol.
 */
export interface VerifiedAsset {
  symbol: string;
  name: string;
  decimals: number;
  verification: string;
}

export const VERIFIED_ASSETS: Readonly<Record<string, VerifiedAsset>> = {
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: { symbol: "BONK", name: "Bonk", decimals: 5, verification: "Jupiter tokens v2: isVerified, decimals 5" },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", name: "USD Coin", decimals: 6, verification: "Circle USDC on Solana; Jupiter verified (same entry as the radar's excluded-mint list)" },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", name: "Tether USD", decimals: 6, verification: "Tether USDT on Solana; Jupiter verified (radar's excluded-mint list)" },
  So11111111111111111111111111111111111111112: { symbol: "SOL", name: "Wrapped SOL", decimals: 9, verification: "Native mint (SPL Token program constant)" },
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: { symbol: "cbBTC", name: "Coinbase Wrapped BTC", decimals: 8, verification: "Jupiter tokens v2 isVerified; CoinGecko coinbase-wrapped-btc (radar's excluded-mint list)" },
};

/** Verified symbol for an exact mint, or null. With `decimals`, a mismatch also returns null. */
export function verifiedSymbol(mint: string, decimals?: number | null): string | null {
  const a = Object.hasOwn(VERIFIED_ASSETS, mint) ? VERIFIED_ASSETS[mint] : undefined;
  if (!a) return null;
  if (typeof decimals === "number" && decimals !== a.decimals) return null;
  return a.symbol;
}
