import { describe, expect, it } from "vitest";
import { mConStr0, mConStr1 } from "@meshsdk/core";

import {
  bundledValidatorTitles,
  getValidatorCode,
  hasBundledBlueprint,
} from "./blueprint.js";
import {
  aegisPolicyFromData,
  aegisPolicyToData,
  auditStateFromData,
  auditStateToData,
  boolToData,
  computeAuditTipHex,
  emergencyPauseRedeemer,
  nextAuditState,
} from "./datum.js";
import {
  aegisGuardSpenderScript,
  aegisAuditSpenderScript,
  aegisPolicySettingsScript,
} from "./scripts.js";
import { replayAuditChain, verifyAuditChain } from "./parts.js";
import type { AegisPolicy, AuditState } from "./types.js";

const KEY = (h: string) => ({ kind: "key" as const, hash: h });
const GUARDIAN = KEY("11".repeat(28));
const VENDOR = KEY("22".repeat(28));
const VENDOR2 = KEY("33".repeat(28));

const POLICY: AegisPolicy = {
  paused: false,
  escalationThreshold: 10_000_000n,
  guardian: GUARDIAN,
  allowedPayees: [VENDOR, VENDOR2],
};

const GENESIS: AuditState = {
  seq: 0,
  tipHash: "",
  totalSpent: 0n,
  lastIntentHash: "",
};

describe("bool encoding", () => {
  it("encodes False as Constr 0 and True as Constr 1 (Aiken layout)", () => {
    expect(boolToData(false)).toEqual(mConStr0([]));
    expect(boolToData(true)).toEqual(mConStr1([]));
  });
});

describe("datum round-trips", () => {
  it("round-trips AegisPolicy", () => {
    expect(aegisPolicyFromData(aegisPolicyToData(POLICY))).toEqual(POLICY);
  });

  it("round-trips a paused AegisPolicy with script payee", () => {
    const p: AegisPolicy = {
      ...POLICY,
      paused: true,
      allowedPayees: [VENDOR, { kind: "script", hash: "44".repeat(28) }],
    };
    expect(aegisPolicyFromData(aegisPolicyToData(p))).toEqual(p);
  });

  it("round-trips AuditState", () => {
    const s: AuditState = {
      seq: 7,
      tipHash: "ab".repeat(32),
      totalSpent: 16_000_000n,
      lastIntentHash: "cd".repeat(32),
    };
    expect(auditStateFromData(auditStateToData(s))).toEqual(s);
  });

  it("decodes the genesis AuditState", () => {
    expect(auditStateFromData(auditStateToData(GENESIS))).toEqual(GENESIS);
  });

  it("rejects malformed AegisPolicy data", () => {
    expect(() => aegisPolicyFromData(mConStr0([0]))).toThrow();
    expect(() => aegisPolicyFromData(5)).toThrow();
  });
});

describe("redeemers", () => {
  it("emergencyPauseRedeemer is constructor index 3 (after Propose/Apply/Close)", () => {
    expect(emergencyPauseRedeemer(2)).toEqual({ alternative: 3, fields: [2] });
  });
});

// Reference vectors computed with hashlib.blake2b(digest_size=32) — the exact
// bytes Aiken's compute_audit_tip hashes: prev ‖ intent ‖ outflow_u64be.
describe("computeAuditTipHex (must match on-chain compute_audit_tip)", () => {
  it("first spend: tip = blake2b256('' ‖ intent ‖ 4ADA_u64be)", () => {
    expect(computeAuditTipHex("", "aa".repeat(32), 4_000_000n)).toBe(
      "25aea7c2ecb3b73939d3cf0b01dfb7c6b08e742ae90269855e9185e697633bc5",
    );
  });

  it("chains: second spend extends the previous tip", () => {
    const t1 = computeAuditTipHex("", "aa".repeat(32), 4_000_000n);
    expect(computeAuditTipHex(t1, "bb".repeat(32), 12_000_000n)).toBe(
      "7190f3ec073878cb0ae47ee28cc1940a0e82a760acdeb5f689d9034c85706744",
    );
  });

  it("is sensitive to outflow amount", () => {
    const t1 = computeAuditTipHex("", "aa".repeat(32), 4_000_000n);
    expect(computeAuditTipHex("", "aa".repeat(32), 4_000_001n)).not.toBe(t1);
  });
});

describe("nextAuditState / audit chain", () => {
  it("advances seq, total_spent, tip and last_intent_hash", () => {
    const next = nextAuditState(GENESIS, "aa".repeat(32), 4_000_000n);
    expect(next).toEqual({
      seq: 1,
      tipHash: computeAuditTipHex("", "aa".repeat(32), 4_000_000n),
      totalSpent: 4_000_000n,
      lastIntentHash: "aa".repeat(32),
    });
  });
});

describe("verifyAuditChain", () => {
  const entries = [
    { intentHashHex: "aa".repeat(32), outflowLovelace: 4_000_000n },
    { intentHashHex: "bb".repeat(32), outflowLovelace: 12_000_000n },
  ];
  const expected = replayAuditChain(GENESIS, entries);

  it("verifies a faithful replay", () => {
    expect(expected.seq).toBe(2);
    expect(expected.totalSpent).toBe(16_000_000n);
    expect(expected.tipHash).toBe(
      "7190f3ec073878cb0ae47ee28cc1940a0e82a760acdeb5f689d9034c85706744",
    );
    expect(verifyAuditChain(GENESIS, entries, expected)).toBe(true);
  });

  it("rejects a tampered intent hash", () => {
    const forged = { ...expected, tipHash: expected.tipHash };
    const tampered = [
      entries[0],
      { intentHashHex: "ff".repeat(32), outflowLovelace: 12_000_000n },
    ];
    expect(verifyAuditChain(GENESIS, tampered, forged)).toBe(false);
  });

  it("rejects a tampered outflow", () => {
    const tampered = [
      entries[0],
      { intentHashHex: "bb".repeat(32), outflowLovelace: 13_000_000n },
    ];
    expect(verifyAuditChain(GENESIS, tampered, expected)).toBe(false);
  });

  it("rejects a dropped entry", () => {
    expect(verifyAuditChain(GENESIS, [entries[0]], expected)).toBe(false);
  });
});

describe("blueprint (graceful degradation)", () => {
  it("hasBundledBlueprint reflects whether plutus.json was bundled", () => {
    expect(typeof hasBundledBlueprint()).toBe("boolean");
  });

  it("getValidatorCode throws for an unknown title", () => {
    if (!hasBundledBlueprint()) return;
    expect(() => getValidatorCode("nope.nope.nope")).toThrow(/not in blueprint/);
  });

  it("when bundled, carries the three aegis validators", () => {
    if (!hasBundledBlueprint()) return;
    const titles = bundledValidatorTitles();
    for (const prefix of [
      "aegis_policy_settings.aegis_policy_settings",
      "aegis_guard_spender.aegis_guard_spender",
      "aegis_audit_spender.aegis_audit_spender",
    ]) {
      expect(titles.some((t) => t.startsWith(prefix))).toBe(true);
    }
  });
});

describe("script constructors", () => {
  const itIfBlueprint = hasBundledBlueprint() ? it : it.skip;

  itIfBlueprint("aegisPolicySettingsScript applies 5 params (V3)", () => {
    const s = aegisPolicySettingsScript({
      seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
      proposeAuth: GUARDIAN,
      applyAuth: VENDOR,
      applyDelay: 0,
      settingsTokenName: "73657474696e6773",
    });
    expect(s.version).toBe("V3");
    expect(s.code.length).toBeGreaterThan(0);
  });

  itIfBlueprint("aegisGuardSpenderScript applies 4 params (V3)", () => {
    const s = aegisGuardSpenderScript({
      wallet: { kind: "script", hash: "55".repeat(28) },
      walletTokenName: "77616c6c6574",
      policySettingsPolicy: "66".repeat(28),
      policySettingsTokenName: "73657474696e6773",
    });
    expect(s.version).toBe("V3");
    expect(s.code.length).toBeGreaterThan(0);
  });

  itIfBlueprint("aegisAuditSpenderScript applies 3 params (V3)", () => {
    const s = aegisAuditSpenderScript({
      wallet: { kind: "script", hash: "55".repeat(28) },
      walletTokenName: "77616c6c6574",
      lifetimeCap: 50_000_000n,
    });
    expect(s.version).toBe("V3");
    expect(s.code.length).toBeGreaterThan(0);
  });
});
