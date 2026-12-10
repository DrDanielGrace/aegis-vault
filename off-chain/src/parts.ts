/**
 * Transaction-part builders that compose the AegisVault custom validators
 * with the ContractsLibrary parts. Each returns `PartEntry[]` to hand to a
 * Mesh v2 `TxBuilder` (`builder.build(parts, { payer })`).
 */

import {
  type Asset,
  certificate,
  guard,
  mConStr0,
  type PartEntry,
  type PlutusScript,
  output,
  referenceInput,
  resolveScriptHash,
  type SlotConfig,
  spend,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  authorizationParts,
  claimParts,
  invokeWithdrawalScript,
  requiredRemainder,
  type ScriptAuthorizer,
  type SettingsDatum,
  settingsDatumToData,
  spendingPeriodStateToData,
  type SpendingPeriodState,
  type VestingDatum,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
} from "@contracts-library/meshjs";

import {
  aegisPolicyToData,
  auditStateToData,
  computeAuditTipHex,
  emergencyPauseRedeemer,
  nextAuditState,
} from "./datum.js";
import type { AegisPolicy, AuditEntry, AuditState } from "./types.js";

/** Subtract `sub` from `assets` per unit (quantities may not go negative). */
function subtractAssets(base: Asset[], sub: Asset[]): Asset[] {
  return base.map((a) => {
    const s = sub.find((x) => x.unit === a.unit);
    if (!s) return a;
    return {
      unit: a.unit,
      quantity: (BigInt(a.quantity) - BigInt(s.quantity)).toString(),
    };
  });
}

function lovelaceOf(assets: Asset[]): bigint {
  const a = assets.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

// ----------------------------------------------------- emergency pause

export interface EmergencyPauseParams {
  /** The parameterized `aegis_policy_settings` script. */
  script: PlutusScript;
  /** The live policy settings UTxO. */
  settingsUtxo: UTxO;
  /** Its decoded settings datum (current/next/nextApply are preserved). */
  currentDatum: SettingsDatum;
  /** The decoded live policy. */
  currentPolicy: AegisPolicy;
  /** The guardian credential — must equal `currentPolicy.guardian`. */
  guardianAuthorizer?: ScriptAuthorizer;
}

/**
 * The 0-delay asymmetric circuit breaker: the guardian flips `paused`
 * `False -> True` immediately — no propose/apply timelock. Everything else in
 * the policy and any pending proposal must pass through unchanged, so this
 * can never un-pause, widen payees, swap the guardian, or clear a pending
 * proposal.
 */
export function emergencyPauseParts(p: EmergencyPauseParams): PartEntry[] {
  const newPolicy: AegisPolicy = { ...p.currentPolicy, paused: true };
  const newDatum: SettingsDatum = {
    ...p.currentDatum,
    current: aegisPolicyToData(newPolicy),
  };
  return [
    authorizationParts(p.currentPolicy.guardian, p.guardianAuthorizer),
    spend.plutus({
      utxo: p.settingsUtxo,
      script: p.script,
      redeemer: {
        data: (tx) => emergencyPauseRedeemer(tx.output(POLICY_OUTPUT)),
      },
    }),
    output({
      label: POLICY_OUTPUT,
      address: p.settingsUtxo.output.address,
      value: p.settingsUtxo.output.amount,
      datum: { type: "inline", data: settingsDatumToData(newDatum) },
    }),
  ];
}

const POLICY_OUTPUT = "settings";

// --------------------------------------------------------- aegis spend

export interface AegisSpendParams {
  /** Parameterized `smart_wallet` script. */
  script: PlutusScript;
  /** Live wallet UTxO being spent. */
  walletUtxo: UTxO;
  /** WalletConfig `settings` UTxO (the base M-of-N floor; reference input). */
  settingsUtxo: UTxO;
  /** `aegis_policy_settings` UTxO (the live policy; reference input). */
  policySettingsUtxo: UTxO;
  /** The decoded live policy. */
  policy: AegisPolicy;
  /** The wallet UTxO's CURRENT datum (its spenders map carries the state). */
  datum: WalletDatum;
  /** The four delegated spenders registered on the wallet. */
  scripts: {
    guard: PlutusScript;
    audit: PlutusScript;
    periodLimit: PlutusScript;
    feeCap: PlutusScript;
  };
  /**
   * Script-reference UTxOs holding each spender (deploy them once, then every
   * spend references them instead of attaching ~14 KB of script CBOR).
   * Optional: omitted spenders attach inline.
   */
  scriptStore?: Partial<
    Record<"guard" | "audit" | "periodLimit" | "feeCap", UTxO>
  >;
  /** Current on-chain SpendingPeriodState of the period-limit spender. */
  periodState: SpendingPeriodState;
  /** The period-limit spender's fixed interval (POSIX ms). */
  periodIntervalMs: number;
  /** Current on-chain AuditState of the audit spender. */
  auditState: AuditState;
  /** 32-byte intent hash (hex) the agent commits to for this spend. */
  intentHashHex: string;
  /** Destination and value of the payout. */
  payoutAddress: string;
  payoutAmount: Asset[];
  /** Key hashes covering the wallet's base M-of-N floor (e.g. the agent key). */
  signers: string[];
  /**
   * Guardian key hash — automatically added to required signers when
   * `outflow >= policy.escalationThreshold`. Must actually co-sign the tx.
   */
  guardianKeyHash?: string;
  /** POSIX ms bounds (slot-start aligned) for the validity range. */
  validFrom: number;
  validUntil: number;
  /** Slot config of the network, for predicting the charged period. */
  slotConfig: SlotConfig;
}

/**
 * A policy-checked agent spend: `walletSpendParts` plus the policy settings
 * reference input, with the spenders' mutable data advanced to exactly the
 * values the on-chain scripts require (next `SpendingPeriodState`, next
 * `AuditState` with the intent hash and chained tip). The guardian co-signer
 * is added automatically when the outflow reaches `escalationThreshold`.
 */
export function aegisSpendParts(p: AegisSpendParams): PartEntry[] {
  const changeAmount = subtractAssets(p.walletUtxo.output.amount, p.payoutAmount);
  const outflow =
    lovelaceOf(p.walletUtxo.output.amount) - lovelaceOf(changeAmount);

  const auditHash = resolveScriptHash(p.scripts.audit.code, p.scripts.audit.version);
  const periodHash = resolveScriptHash(
    p.scripts.periodLimit.code,
    p.scripts.periodLimit.version,
  );

  // The period the validator charges: `period_end(lower)` where `lower` is the
  // tx's validity lower bound in POSIX ms (a slot start on this network).
  const lowerMs = p.validFrom;
  const nextPeriod = (Math.floor(lowerMs / p.periodIntervalMs) + 1) * p.periodIntervalMs;
  const nextPeriodState: SpendingPeriodState = {
    period: nextPeriod,
    accSpend:
      (p.periodState.period === nextPeriod ? p.periodState.accSpend : 0) +
      Number(outflow),
  };

  const nextAudit = nextAuditState(p.auditState, p.intentHashHex, outflow);

  // Advance only the two stateful spenders; every other entry passes through.
  const nextSpenders = p.datum.spenders.map((s) => {
    if (s.scriptHash === auditHash) {
      return { scriptHash: s.scriptHash, data: auditStateToData(nextAudit) };
    }
    if (s.scriptHash === periodHash) {
      return {
        scriptHash: s.scriptHash,
        data: spendingPeriodStateToData(nextPeriodState),
      };
    }
    return s;
  });
  const nextDatum: WalletDatum = {
    spenders: nextSpenders,
    depositors: p.datum.depositors,
  };

  const escalated = outflow >= p.policy.escalationThreshold;
  const signers =
    escalated && p.guardianKeyHash && !p.signers.includes(p.guardianKeyHash)
      ? [...p.signers, p.guardianKeyHash]
      : p.signers;

  // Invoke each spender as withdraw-0 — via a reference-script UTxO when one
  // was deployed (keeps the spend under the 16 KB tx-size limit), else
  // attached inline.
  const keys = ["guard", "audit", "periodLimit", "feeCap"] as const;
  const withdrawals = keys.map((k) => {
    const ref = p.scriptStore?.[k];
    const hash = resolveScriptHash(p.scripts[k].code, p.scripts[k].version);
    return withdrawal.plutus({
      script: ref
        ? { reference: ref, scriptHash: hash, version: p.scripts[k].version }
        : p.scripts[k],
      redeemer: { data: mConStr0([]) },
      amount: 0n,
    });
  });

  return [
    signers.map((keyHash) => guard.pubKey({ keyHash })),
    withdrawals,
    validity({ from: p.validFrom, until: p.validUntil }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: p.script,
      redeemer: { data: mConStr0([]) },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    output({ address: p.payoutAddress, value: p.payoutAmount }),
    output({
      label: "wallet",
      address: p.walletUtxo.output.address,
      value: changeAmount,
      datum: { type: "inline", data: walletDatumToData(nextDatum) },
    }),
    // The guard spender reads the live AegisPolicy from this reference input.
    referenceInput({ utxo: p.policySettingsUtxo }),
  ];
}

/**
 * Register a spender's stake credential via a script-reference UTxO — same as
 * `registerWithdrawalScript` but the script is read from `store` instead of
 * being attached (needed to stay under the 16 KB tx-size limit).
 */
export function registerSpenderRef(
  script: PlutusScript,
  store: UTxO,
): PartEntry {
  const hash = resolveScriptHash(script.code, script.version);
  return certificate.stakeRegistration({
    stake: { type: "SCRIPT", value: hash },
    witness: {
      plutus: { reference: store, scriptHash: hash, version: script.version },
      redeemer: { data: mConStr0([]) },
    },
  }) as unknown as PartEntry;
}

/** Deregister a spender's stake credential via a script-reference UTxO. */
export function deregisterSpenderRef(
  script: PlutusScript,
  store: UTxO,
): PartEntry {
  const hash = resolveScriptHash(script.code, script.version);
  return certificate.stakeDeregistration({
    stake: { type: "SCRIPT", value: hash },
    witness: {
      plutus: { reference: store, scriptHash: hash, version: script.version },
      redeemer: { data: mConStr0([]) },
    },
  }) as unknown as PartEntry;
}

// --------------------------------------------- vesting → vault (atomic)

export interface ClaimVestingIntoVaultParams {
  /** The vesting UTxO being claimed. */
  vestingUtxo: UTxO;
  /** Its decoded datum. */
  vestingDatum: VestingDatum;
  /** Parameterized `smart_wallet` script. */
  walletScript: PlutusScript;
  /** Live wallet UTxO the claimed funds are deposited into. */
  walletUtxo: UTxO;
  /** The wallet continuation datum (spenders identical, depositors same keys). */
  walletDatum: WalletDatum;
  /** Depositor scripts invoked on the deposit (every `depositors` entry). */
  depositorScripts?: PlutusScript[];
  /** POSIX ms the tx is valid from — the vesting "now". */
  validFrom: number;
  /** Required when `vestingDatum.beneficiary` is a script credential. */
  authorizer?: ScriptAuthorizer;
  /** Min-ada floor for the vesting continuation output (if any remainder). */
  minUtxoLovelace?: bigint;
}

/**
 * Atomic vesting-claim-into-vault: `claimParts` releases the vested portion of
 * the vesting UTxO, and `walletDepositParts` lands it in the smart wallet in
 * the SAME transaction — vested treasury ADA streams straight into AegisVault,
 * never touching a loose address.
 */
export function claimVestingIntoVaultParts(
  p: ClaimVestingIntoVaultParams,
): PartEntry[] {
  const minLovelace = p.minUtxoLovelace ?? 1_500_000n;
  const remainder = requiredRemainder(p.vestingDatum, p.validFrom);

  // Mirror of the library's internal remainderToAssets: the continuing
  // vesting output holds the remainder with ada floored to the min-utxo.
  const remAssets: Asset[] = [];
  let hasAda = false;
  for (const a of remainder) {
    const unit = a.policyId === "" ? "lovelace" : a.policyId + a.assetName;
    if (unit === "lovelace") {
      hasAda = true;
      const q = a.total < minLovelace ? minLovelace : a.total;
      if (q > 0n) remAssets.push({ unit, quantity: q.toString() });
    } else if (a.total > 0n) {
      remAssets.push({ unit, quantity: a.total.toString() });
    }
  }
  if (remainder.length > 0 && !hasAda && minLovelace > 0n) {
    remAssets.unshift({ unit: "lovelace", quantity: minLovelace.toString() });
  }

  // What actually leaves the vesting script this tx (goes into the wallet).
  const claimed = subtractAssets(p.vestingUtxo.output.amount, remAssets);

  return [
    claimParts({
      vestingUtxo: p.vestingUtxo,
      datum: p.vestingDatum,
      validFrom: p.validFrom,
      authorizer: p.authorizer,
      minUtxoLovelace: p.minUtxoLovelace,
    }),
    walletDepositParts({
      script: p.walletScript,
      walletUtxo: p.walletUtxo,
      datum: p.walletDatum,
      deposit: claimed,
      depositorScripts: p.depositorScripts,
    }),
  ];
}

// ---------------------------------------------------------- audit chain

/**
 * Replay an audit chain off-chain: fold `entries` over `initial` and return
 * the expected final `AuditState`. Matches on-chain `compute_audit_tip`
 * byte-for-byte; a tampered entry yields a different tip.
 */
export function replayAuditChain(
  initial: AuditState,
  entries: AuditEntry[],
): AuditState {
  let state = initial;
  for (const e of entries) {
    state = nextAuditState(state, e.intentHashHex, e.outflowLovelace);
  }
  return state;
}

/**
 * Whether `entries` replayed from `initial` reproduce `expected` — verifies
 * the on-chain tip hash, seq and totalSpent against the claimed intents.
 */
export function verifyAuditChain(
  initial: AuditState,
  entries: AuditEntry[],
  expected: AuditState,
): boolean {
  const replayed = replayAuditChain(initial, entries);
  return (
    replayed.seq === expected.seq &&
    replayed.tipHash === expected.tipHash &&
    replayed.totalSpent === expected.totalSpent &&
    replayed.lastIntentHash === expected.lastIntentHash
  );
}

export { computeAuditTipHex, invokeWithdrawalScript };
