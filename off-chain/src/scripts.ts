/**
 * Parameterized script constructors for the AegisVault custom validators, plus
 * the ContractsLibrary builders the vault composes.
 *
 * The composed ContractsLibrary scripts come pre-compiled inside
 * `@contracts-library/meshjs` (pinned blueprint, Aiken v1.1.24 / Plutus V3).
 * The three custom `aegis_*` validators are compiled by this project's
 * on-chain component and read from the bundled blueprint.
 */

import {
  applyParamsToScript,
  type Data,
  type PlutusScript,
  serializePlutusScript,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  outputRefToData,
  type SettingsParams,
  paramsToData as settingsParamsToData,
} from "@contracts-library/meshjs";

import { getValidatorCode } from "./blueprint.js";

// Re-export the ContractsLibrary builders AegisVault composes so consumers get
// a single import surface.
export {
  // settings (wallet config + timelocked updates)
  settingsScript,
  settingsScriptAddress,
  launchParts,
  proposeParts,
  applyParts,
  closeParts,
  proposalTiming,
  settingsDatumToData,
  SETTINGS_TOKEN_NAME,
  // smart wallet
  smartWalletScript,
  smartWalletScriptAddress,
  walletMintParts,
  walletDepositParts,
  walletSpendParts,
  walletUpdatePermissionsParts,
  walletCloseParts,
  walletDatumToData,
  walletConfigToData,
  spendingPeriodStateToData,
  // delegated withdrawal scripts
  lovelaceSpendingPeriodLimitScript,
  feeCapScript,
  registerWithdrawalScript,
  deregisterWithdrawalScript,
  invokeWithdrawalScript,
  withdrawalScriptAddress,
  // linear vesting
  vestingScript,
  vestingScriptAddress,
  lockParts,
  claimParts,
  cancelParts,
  vestingDatumToData,
  vestedQuantity,
  requiredRemainder,
  // shared helpers
  authorizationParts,
  slotStart,
  nftNameOf,
  option,
  addressToData,
  credentialToData,
  ADA,
} from "@contracts-library/meshjs";

const PLUTUS_VERSION = "V3" as const;

/** `aegis_policy_settings` — the settings multivalidator carrying `AegisPolicy`. */
export function aegisPolicySettingsScript(params: SettingsParams): PlutusScript {
  return {
    code: applyParamsToScript(
      getValidatorCode("aegis_policy_settings.aegis_policy_settings.spend"),
      settingsParamsToData(params),
      "Mesh",
    ),
    version: PLUTUS_VERSION,
  };
}

/** Bech32 address of a script for the given network id (0 = testnet/devnet). */
export function aegisPolicySettingsAddress(
  script: PlutusScript,
  networkId = 0,
): string {
  return serializePlutusScript(script, undefined, networkId).address;
}

/** Parameters of `aegis_guard_spender` (guardrail withdraw-0 script). */
export interface AegisGuardSpenderParams {
  /** Wallet payment credential (script hash of the smart_wallet instance). */
  wallet: Credential;
  /** Asset name of the wallet's identifying NFT (hex). */
  walletTokenName: string;
  /** Policy id of the `aegis_policy_settings` instance to read the policy from. */
  policySettingsPolicy: string;
  /** Asset name of that settings UTxO's NFT (hex). */
  policySettingsTokenName: string;
}

export function aegisGuardSpenderScript(
  p: AegisGuardSpenderParams,
): PlutusScript {
  const params: Data[] = [
    credentialToData(p.wallet),
    p.walletTokenName,
    p.policySettingsPolicy,
    p.policySettingsTokenName,
  ];
  return {
    code: applyParamsToScript(
      getValidatorCode("aegis_guard_spender.aegis_guard_spender.publish"),
      params,
      "Mesh",
    ),
    version: PLUTUS_VERSION,
  };
}

/** Parameters of `aegis_audit_spender` (hash-chained audit withdraw-0). */
export interface AegisAuditSpenderParams {
  wallet: Credential;
  walletTokenName: string;
  /** Hard cumulative lovelace bound: `total_spent` may never exceed it. */
  lifetimeCap: bigint;
}

export function aegisAuditSpenderScript(
  p: AegisAuditSpenderParams,
): PlutusScript {
  const params: Data[] = [
    credentialToData(p.wallet),
    p.walletTokenName,
    p.lifetimeCap,
  ];
  return {
    code: applyParamsToScript(
      getValidatorCode("aegis_audit_spender.aegis_audit_spender.publish"),
      params,
      "Mesh",
    ),
    version: PLUTUS_VERSION,
  };
}

export { outputRefToData };
