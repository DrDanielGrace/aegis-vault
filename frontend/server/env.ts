/**
 * Provider configuration: env-driven with per-request overrides. Demeter
 * (Blockfrost-compatible) is preferred, then Blockfrost, then Koios; a live
 * local devnet (INDEXER_URL seam) wins over everything.
 */
import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  KoiosProvider,
  YaciProvider,
} from "@meshsdk/core";

// Root .env is the shared connection seam; frontend-local files take
// precedence over the off-chain secrets file as a convenience fallback.
for (const path of ["../.env", ".env.local", ".env", "../off-chain/.env.local"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

export type ProviderKind = "demeter" | "blockfrost" | "koios" | "yaci" | "none";
export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export interface ProviderConfig {
  kind: ProviderKind;
  provider: ChainProvider | null;
  network: "preview" | "preprod" | "mainnet";
  /** For display only — never the key itself. */
  detail: string;
}

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: string, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

export interface ProviderOverride {
  kind?: string;
  key?: string;
  url?: string;
}

/**
 * Resolve the active provider. Request headers (`X-Provider-*`) win over the
 * server environment so judges can switch providers live in the UI.
 */
export function resolveProvider(override: ProviderOverride = {}): ProviderConfig {
  const network = ((process.env.CARDANO_NETWORK ?? "preprod").trim() ||
    "preprod") as ProviderConfig["network"];

  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  if (indexerUrl && !override.kind) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    return {
      kind: "yaci",
      provider: adminUrl
        ? new YaciProvider(indexerUrl, adminUrl)
        : new YaciProvider(indexerUrl),
      network,
      detail: indexerUrl,
    };
  }

  const kind = (override.kind ?? "").trim();
  const key = (override.key ?? "").trim();
  const url = (override.url ?? "").trim();

  const demeterKey = kind === "demeter" ? key : (process.env.DEMETER_API_KEY ?? "").trim();
  const demeterOverride =
    kind === "demeter" ? url : (process.env.DEMETER_BLOCKFROST_URL ?? "").trim();
  if (kind === "demeter" || (!kind && (demeterKey || demeterOverride))) {
    const base =
      demeterOverride || (demeterKey ? demeterUrl(network, demeterKey) : "");
    if (base) {
      return {
        kind: "demeter",
        provider: new BlockfrostProvider(base),
        network,
        detail: "Demeter Blockfrost-compatible endpoint",
      };
    }
  }

  const blockfrostKey = kind === "blockfrost" ? key : (process.env.BLOCKFROST_API_KEY ?? "").trim();
  if (kind === "blockfrost" || (!kind && blockfrostKey)) {
    if (blockfrostKey) {
      return {
        kind: "blockfrost",
        provider: new BlockfrostProvider(blockfrostKey),
        network,
        detail: "Blockfrost hosted API",
      };
    }
  }

  const koiosKey = kind === "koios" ? key : (process.env.KOIOS_API_KEY ?? "").trim();
  if (kind === "koios" || (!kind && koiosKey)) {
    if (koiosKey) {
      return {
        kind: "koios",
        provider: new KoiosProvider(
          network === "mainnet" ? "api" : network,
          koiosKey,
        ),
        network,
        detail: "Koios public API",
      };
    }
  }

  return { kind: "none", provider: null, network, detail: "no provider key configured" };
}

/** Headers the UI sends to switch providers without a server restart. */
export function overrideFromHeaders(h: Record<string, string | string[] | undefined>): ProviderOverride {
  const one = (k: string) => {
    const v = h[k];
    return Array.isArray(v) ? v[0] : v;
  };
  return {
    kind: one("x-provider-kind"),
    key: one("x-provider-key"),
    url: one("x-provider-url"),
  };
}
