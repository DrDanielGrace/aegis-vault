/**
 * x402 - a real HTTP 402 "Payment Required" intelligence endpoint.
 *
 * Flow: GET /api/x402/intelligence → 402 + X-PAYMENT-REQUIRED challenge with
 * the vault's vendor address, a price, and a 32-byte Blake2b-256 intent hash
 * (the same commitment an AegisVault agent writes on-chain). With ?txHash=,
 * the payment is verified on Cardano Preprod through the configured provider.
 */
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex } from "@noble/hashes/utils";
import type { ProviderConfig } from "./env.js";
import { loadDeployment } from "./vault.js";
import { ADDRS } from "./world.js";
import { getAerospaceFeedCached } from "./aerospace.js";

export const X402_PRICE = "4000000"; // 4 ADA
export const X402_INTENT_LABEL = "x402-agent-intel-feed";

/** The 32-byte intent commitment for this feed (Blake2b-256). */
export const X402_INTENT_HASH = bytesToHex(
  blake2b(new TextEncoder().encode(X402_INTENT_LABEL), { dkLen: 32 }),
);

const scan = (hash: string, net: string) =>
  `https://${net === "mainnet" ? "" : "preprod."}cardanoscan.io/transaction/${hash}`;

export function x402Payee(): string {
  const d = loadDeployment();
  // The deployed vault's approved vendor receives payment; fall back to the
  // vault address, and pre-deployment to the sim world's vendor so the 402
  // challenge still carries a real bech32 preprod address.
  if (d) {
    const actors = (d as { actors?: { vendorAddress?: string } }).actors;
    return actors?.vendorAddress || d.smartWallet.address || ADDRS.vendor;
  }
  return ADDRS.vendor;
}

export function x402Challenge(network: string): {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const challenge = {
    scheme: "cardano-aegis-x402",
    network,
    payeeAddress: x402Payee(),
    amountLovelace: X402_PRICE,
    intentLabel: X402_INTENT_LABEL,
    intentHashHex: X402_INTENT_HASH,
    verify: "GET /api/x402/intelligence?txHash=<64-hex> after paying",
  };
  return {
    status: 402,
    headers: { "X-PAYMENT-REQUIRED": JSON.stringify(challenge) },
    body: { error: "Payment Required", challenge },
  };
}

const INTELLIGENCE = {
  feed: "aegis-aerospace-and-defi-ops",
  asOf: new Date().toISOString(),
  signals: [
    { market: "ADA/DJED", risk: "low", note: "stable pair; normal slippage expected" },
    { market: "ADA/MIN", risk: "medium", note: "DEX depth thin beyond 25k ADA clips" },
    { market: "tADA faucet", risk: "info", note: "preprod faucet resets roughly every 24h" },
  ],
  auditor: "AegisVault x402 gateway - payment verified on Cardano Preprod",
};

export async function x402Verify(
  cfg: ProviderConfig,
  txHash: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!/^[0-9a-f]{64}$/i.test(txHash)) {
    return { status: 402, body: { error: "invalid tx hash", challenge: x402Challenge(cfg.network).body.challenge } };
  }
  if (!cfg.provider) {
    return { status: 402, body: { error: "no chain provider configured", challenge: x402Challenge(cfg.network).body.challenge } };
  }
  const payee = x402Payee();
  try {
    // Prefer the full tx/utxos view (includes spent outputs) when the
    // provider exposes a raw GET (Blockfrost-compatible APIs do).
    let outputs: { address: string; amount: { unit: string; quantity: string }[] }[] = [];
    try {
      const txu = await cfg.provider.get(`txs/${txHash}/utxos`);
      outputs = txu?.outputs ?? [];
    } catch {
      const utxos = await cfg.provider.fetchUTxOs(txHash);
      outputs = utxos.map((u) => u.output);
    }
    if (!outputs.length) {
      return { status: 402, body: { error: "transaction not found on Preprod", txHash } };
    }
    const paid = outputs
      .filter((o) => !payee || o.address === payee)
      .filter((o) =>
        o.amount.some(
          (a) => a.unit === "lovelace" && BigInt(a.quantity) >= BigInt(X402_PRICE),
        ),
      );
    const d = loadDeployment();
    const vaultTouched = d
      ? outputs.some((o) => o.address === d.smartWallet.address) ||
        undefined
      : undefined;
    if (!paid.length && payee) {
      return {
        status: 402,
        body: {
          error: `payment of ≥${X402_PRICE} lovelace to ${payee} not found in tx outputs`,
          txHash,
          cardanoscan: scan(txHash, cfg.network),
        },
      };
    }
    if (!paid.length && !payee) {
      return {
        status: 402,
        body: {
          error: "no AegisVault deployment to verify payment against - run `just deploy-preprod`",
        },
      };
    }
    return {
      status: 200,
      body: {
        verified: true,
        txHash,
        cardanoscan: scan(txHash, cfg.network),
        vaultAddressMatched: vaultTouched ?? null,
        intentHashHex: X402_INTENT_HASH,
        payload: { ...INTELLIGENCE, aerospaceOps: await getAerospaceFeedCached() },
      },
    };
  } catch (err) {
    return {
      status: 402,
      body: { error: `provider lookup failed: ${err instanceof Error ? err.message : String(err)}` },
    };
  }
}
