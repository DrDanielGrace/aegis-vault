/**
 * AegisVault shared types — mirrors `on-chain/lib/aegis/types.ak` and the
 * pieces of the ContractsLibrary types the vault composes.
 */

import type { Credential, SettingsDatum, WalletDatum } from "@contracts-library/meshjs";
import type { PlutusScript, UTxO } from "@meshsdk/core";

export type { Credential, SettingsDatum, WalletDatum };

/** The CIP-57 blueprint produced by the on-chain `build` (blueprint/plutus.json). */
export interface Blueprint {
  preamble: {
    title?: string;
    description?: string;
    version?: string;
    plutusVersion?: string;
    compiler?: { name?: string; version?: string };
    license?: string;
    [key: string]: unknown;
  };
  validators: {
    title: string;
    datum?: unknown;
    redeemer?: unknown;
    parameters?: unknown[];
    compiledCode: string;
    hash: string;
  }[];
  definitions?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * The guardrail policy stored in `SettingsDatum.current` of the
 * `aegis_policy_settings` UTxO. Mirrors `aegis/types.AegisPolicy`:
 *   Constr 0 [paused: Bool, escalation_threshold: Int, guardian: Credential,
 *             allowed_payees: [Credential]]
 */
export interface AegisPolicy {
  /** Circuit breaker: while true the guard spender rejects every spend. */
  paused: boolean;
  /** Net lovelace outflow at or above which the guardian must co-authorize. */
  escalationThreshold: bigint;
  /** Who can pause instantly and co-sign escalated spends. */
  guardian: Credential;
  /** Payment credentials the wallet may pay without violating no-net-gain. */
  allowedPayees: Credential[];
}

/**
 * The append-only audit state `aegis_audit_spender` keeps in the wallet
 * datum's `spenders` map. Mirrors `aegis/types.AuditState`:
 *   Constr 0 [seq: Int, tip_hash: ByteArray, total_spent: Int,
 *             last_intent_hash: ByteArray]
 */
export interface AuditState {
  /** Spend counter; starts at 0, +1 per spend. */
  seq: number;
  /** Rolling hash chain tip (hex, 32 bytes; "" before the first spend). */
  tipHash: string;
  /** Cumulative lovelace spent over the wallet's lifetime. */
  totalSpent: bigint;
  /** 32-byte hash of the agent's stated intent for the last spend (hex). */
  lastIntentHash: string;
}

/**
 * A fully deployed AegisVault: the parameterized scripts, their hashes, and
 * the chain artifacts (settings/wallet/policy UTxOs) they were launched with.
 */
export interface AegisVaultDeployment {
  /** Parameterized `aegis_policy_settings` multivalidator (spend+mint). */
  policySettingsScript: PlutusScript;
  /** Policy id (script hash) of `policySettingsScript`. */
  policySettingsPolicy: string;
  /** NFT asset name of the policy settings UTxO (hex). */
  policySettingsTokenName: string;
  /** The live `aegis_policy_settings` UTxO. */
  policySettingsUtxo: UTxO;

  /** Parameterized `settings` multivalidator carrying the WalletConfig. */
  walletConfigScript: PlutusScript;
  /** The live WalletConfig `settings` UTxO (read as a reference input). */
  walletConfigUtxo: UTxO;

  /** Parameterized `smart_wallet` multivalidator. */
  walletScript: PlutusScript;
  /** Script hash of `walletScript` — the wallet's payment credential. */
  walletHash: string;
  /** NFT asset name identifying the wallet UTxO (hex). */
  walletTokenName: string;
  /** The live wallet UTxO. */
  walletUtxo: UTxO;

  /** The four delegated withdraw-0 spenders registered on the wallet. */
  spenders: {
    guard: PlutusScript;
    audit: PlutusScript;
    periodLimit: PlutusScript;
    feeCap: PlutusScript;
  };

  /** The live policy (decoded from `policySettingsUtxo`'s datum). */
  policy: AegisPolicy;
  /** The live wallet datum. */
  walletDatum: WalletDatum;
}

/** One entry of the audit trail: what the agent intended and what it spent. */
export interface AuditEntry {
  /** 32-byte intent hash (hex) committed into the spend's audit state. */
  intentHashHex: string;
  /** Net lovelace outflow of that spend. */
  outflowLovelace: bigint;
}
