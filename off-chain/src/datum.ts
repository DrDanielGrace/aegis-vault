/**
 * Datum/redeemer encoding for the AegisVault custom validators — mirrors
 * `on-chain/lib/aegis/types.ak`.
 *
 * CBOR constructor layout:
 *   AegisPolicy        = Constr 0 [paused: Bool, escalation_threshold: Int,
 *                                  guardian: Credential, allowed_payees: [Credential]]
 *   AuditState         = Constr 0 [seq: Int, tip_hash: ByteArray,
 *                                  total_spent: Int, last_intent_hash: ByteArray]
 *   PolicySpendRedeemer= Propose{out_ix}=0 | Apply{out_ix}=1 | Close=2
 *                        | EmergencyPause{out_ix}=3
 *
 * (Indices 0–2 deliberately match settings/types.SpendRedeemer so
 * proposeParts/applyParts/closeParts work on aegis_policy_settings.)
 */

import { blake2b } from "@noble/hashes/blake2b.js";
import { type Credential, credentialToData } from "@contracts-library/meshjs";
import { type Data, mConStr, mConStr0, mConStr1 } from "@meshsdk/core";

import type { AegisPolicy, AuditState } from "./types.js";

// ---------------------------------------------------------------- encoders

/** Aiken `Bool` is Constr 1 [] (True) / Constr 0 [] (False). */
export function boolToData(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

export function aegisPolicyToData(p: AegisPolicy): Data {
  return mConStr0([
    boolToData(p.paused),
    p.escalationThreshold,
    credentialToData(p.guardian),
    p.allowedPayees.map(credentialToData),
  ]);
}

export function auditStateToData(s: AuditState): Data {
  return mConStr0([s.seq, s.tipHash, s.totalSpent, s.lastIntentHash]);
}

/** The `EmergencyPause` spend redeemer (constructor index 3). */
export function emergencyPauseRedeemer(outIx: number): Data {
  return mConStr(3, [outIx]);
}

// ---------------------------------------------------------------- decoders

function isConstr(d: Data): d is { alternative: number; fields: Data[] } {
  return typeof d === "object" && d !== null && "alternative" in d;
}

function expectConstr(d: Data, alternative: number, what: string): Data[] {
  if (!isConstr(d) || d.alternative !== alternative) {
    throw new Error(`${what}: expected Constr ${alternative}`);
  }
  return d.fields;
}

function expectInt(d: Data, what: string): bigint {
  if (typeof d !== "number" && typeof d !== "bigint") {
    throw new Error(`${what}: expected Int`);
  }
  return BigInt(d);
}

function expectBytes(d: Data, what: string): string {
  if (typeof d !== "string") throw new Error(`${what}: expected ByteArray`);
  return d;
}

function expectList(d: Data, what: string): Data[] {
  if (!Array.isArray(d)) throw new Error(`${what}: expected List`);
  return d;
}

export function credentialFromData(d: Data): Credential {
  const constr = isConstr(d) ? d : undefined;
  if (constr?.alternative === 0) {
    return { kind: "key", hash: expectBytes(constr.fields[0], "Credential") };
  }
  if (constr?.alternative === 1) {
    return { kind: "script", hash: expectBytes(constr.fields[0], "Credential") };
  }
  throw new Error("Credential: expected Constr 0 (key) or Constr 1 (script)");
}

export function boolFromData(d: Data): boolean {
  if (isConstr(d) && d.alternative === 0) return false;
  if (isConstr(d) && d.alternative === 1) return true;
  throw new Error("Bool: expected Constr 0 or Constr 1");
}

export function aegisPolicyFromData(d: Data): AegisPolicy {
  const f = expectConstr(d, 0, "AegisPolicy");
  return {
    paused: boolFromData(f[0]),
    escalationThreshold: expectInt(f[1], "AegisPolicy.escalation_threshold"),
    guardian: credentialFromData(f[2]),
    allowedPayees: expectList(f[3], "AegisPolicy.allowed_payees").map(
      credentialFromData,
    ),
  };
}

export function auditStateFromData(d: Data): AuditState {
  const f = expectConstr(d, 0, "AuditState");
  return {
    seq: Number(expectInt(f[0], "AuditState.seq")),
    tipHash: expectBytes(f[1], "AuditState.tip_hash"),
    totalSpent: expectInt(f[2], "AuditState.total_spent"),
    lastIntentHash: expectBytes(f[3], "AuditState.last_intent_hash"),
  };
}

// ------------------------------------------------------------ audit chain

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The rolling audit tip, byte-for-byte identical to on-chain
 * `aegis/types.compute_audit_tip`:
 *   blake2b_256(prev_tip ‖ intent_hash ‖ outflow_u64be)
 * `outflow` is the exact 8-byte big-endian unsigned encoding of the net
 * lovelace outflow (Aiken `bytearray.from_int_big_endian(outflow, 8)`).
 */
export function computeAuditTip(
  prevTip: Uint8Array,
  intentHash: Uint8Array,
  txOutflowLovelace: bigint,
): Uint8Array {
  const outflow = new Uint8Array(8);
  new DataView(outflow.buffer).setBigUint64(0, txOutflowLovelace, false);
  const msg = new Uint8Array(
    prevTip.length + intentHash.length + outflow.length,
  );
  msg.set(prevTip, 0);
  msg.set(intentHash, prevTip.length);
  msg.set(outflow, prevTip.length + intentHash.length);
  return blake2b(msg, { dkLen: 32 });
}

/** Hex convenience form of {@link computeAuditTip} (empty tip = "" hex). */
export function computeAuditTipHex(
  prevTipHex: string,
  intentHashHex: string,
  txOutflowLovelace: bigint,
): string {
  return bytesToHex(
    computeAuditTip(
      hexToBytes(prevTipHex),
      hexToBytes(intentHashHex),
      txOutflowLovelace,
    ),
  );
}

/**
 * The next on-chain `AuditState` after a spend of `outflow` lovelace carrying
 * `intentHashHex` — exactly what `aegis_audit_spender` requires the wallet
 * continuation's spenders entry to contain.
 */
export function nextAuditState(
  prev: AuditState,
  intentHashHex: string,
  outflowLovelace: bigint,
): AuditState {
  return {
    seq: prev.seq + 1,
    tipHash: computeAuditTipHex(prev.tipHash, intentHashHex, outflowLovelace),
    totalSpent: prev.totalSpent + outflowLovelace,
    lastIntentHash: intentHashHex,
  };
}
