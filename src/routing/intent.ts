/**
 * Builds an ExperimentInput (sell `mint` for USDC) from a CoinGecko token report:
 * the reference price and decimals sized the orders; both keep their provenance.
 * One CoinGecko request. Missing price or decimals ⇒ error, never a guessed size.
 */
import { USDC_DECIMALS, USDC_MINT } from "../quotes/ladder.ts";
import type { CoinGeckoClient } from "../sources/coingecko.ts";
import { isBase58Address } from "../solana/address.ts";
import type { ExperimentInput } from "./report.ts";

export class InputError extends Error {}

export async function sellToUsdcInput(mint: string, cg: Pick<CoinGeckoClient, "token">): Promise<ExperimentInput> {
  if (!isBase58Address(mint)) throw new InputError("mint must be a base58 Solana address");
  if (mint === USDC_MINT) throw new InputError("input mint must differ from USDC");
  const t = await cg.token(mint);
  const price = t.value.priceUsd;
  const dec = t.value.decimals;
  if (!(typeof price === "number" && price > 0)) throw new InputError("no CoinGecko USD reference price for this mint; cannot size orders");
  if (!(Number.isInteger(dec) && (dec as number) >= 0 && (dec as number) <= 18)) throw new InputError("token decimals unavailable; cannot size orders");
  return {
    inputMint: mint,
    outputMint: USDC_MINT,
    inputDecimals: dec as number,
    outputDecimals: USDC_DECIMALS,
    reference: { priceUsd: price, observedAt: t.provenance[0]?.fetchedAt ?? new Date().toISOString(), provenance: t.provenance },
  };
}
