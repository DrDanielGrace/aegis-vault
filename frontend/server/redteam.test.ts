/**
 * Vitest: all 7 red-team scenarios execute the REAL compiled Plutus V3
 * validators through OfflineEvaluatorScalus — 2 happy paths PASS with valid
 * ExUnits, 5 adversarial attacks are genuinely REJECTED on-chain by the
 * enforcing script. Plus the x402 challenge shape.
 */
import { describe, expect, it } from "vitest";
import {
  runCustomSandbox,
  runRedTeam,
  SCENARIOS,
  type RedTeamResult,
  type SandboxParams,
} from "./redteam.js";
import { createWorld } from "./world.js";
import { x402Challenge, X402_INTENT_HASH, X402_PRICE } from "./x402.js";

let results: RedTeamResult[];

const EXPECTED: Record<string, "pass" | "blocked"> = {
  autonomous_spend: "pass",
  attack_unapproved_payee: "blocked",
  attack_change_siphon: "blocked",
  attack_escalation_bypass: "blocked",
  escalated_with_guardian: "pass",
  attack_period_cap: "blocked",
  attack_paused_breaker: "blocked",
};

describe("Plutus V3 red-team gauntlet (OfflineEvaluatorScalus, real scripts)", () => {
  it("runs all 7 scenarios", async () => {
    results = await runRedTeam("all");
    expect(results).toHaveLength(SCENARIOS.length);
  }, 120_000);

  it("every scenario yields its expected real verdict", () => {
    for (const r of results) {
      expect(`${r.scenario} → ${r.verdict}`).toBe(
        `${r.scenario} → ${EXPECTED[r.scenario] === "pass" ? "PASS" : "BLOCKED ON-CHAIN"}`,
      );
      expect(r.verdictOk).toBe(true);
    }
  });

  it("passing scenarios carry real ExUnits for every script redeemer", () => {
    for (const name of ["autonomous_spend", "escalated_with_guardian"]) {
      const r = results.find((x) => x.scenario === name)!;
      expect(r.txBytes!).toBeGreaterThan(1000);
      const tags = r.exUnits!.map((e) => e.tag);
      expect(tags.filter((t) => t === "REWARD")).toHaveLength(4); // 4 spenders
      expect(tags).toContain("SPEND"); // the wallet spend
      for (const e of r.exUnits!) {
        expect(e.mem).toBeGreaterThan(0);
        expect(e.cpu).toBeGreaterThan(0);
      }
      expect(r.audit!.seq).toBe(1);
      expect(r.audit!.tipHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("blocked scenarios name the enforcing script", () => {
    const world = createWorld();
    const guard = world.hashes.guard;
    const period = world.hashes.periodLimit;
    const byEnforcer = (s: string) =>
      results.find((x) => x.scenario === s)!.enforcingScript;
    expect(byEnforcer("attack_unapproved_payee")).toBe(guard);
    expect(byEnforcer("attack_change_siphon")).toBe(guard);
    expect(byEnforcer("attack_escalation_bypass")).toBe(guard);
    expect(byEnforcer("attack_period_cap")).toBe(period);
    expect(byEnforcer("attack_paused_breaker")).toBe(guard);
    // paused breaker reports the guardian pause phase as a real PASS
    const brk = results.find((x) => x.scenario === "attack_paused_breaker")!;
    expect(brk.phases?.[0].verdict).toBe("PASS");
  });
});

describe("custom Plutus V3 sandbox (runCustomSandbox)", () => {
  const base: SandboxParams = {
    amountAda: 5,
    payeeMode: "vendor",
    guardianCoSign: false,
    circuitBreakerPaused: false,
    intentMemo: "Pay x402 Cardano risk oracle invoice #42",
  };
  const run = (over: Partial<SandboxParams>) =>
    runCustomSandbox({ ...base, ...over });

  it("5 ADA to the approved vendor PASSES with real ExUnits", async () => {
    const r = await run({ amountAda: 5 });
    expect(r.verdict).toBe("PASS");
    expect(r.txBytes!).toBeGreaterThan(1000);
    expect(r.exUnits!.map((e) => e.tag)).toContain("REWARD");
    expect(r.intentHashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(r.amountLovelace).toBe("5000000");
    expect(r.audit!.seq).toBe(1);
    expect(r.audit!.tipHash).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  it("15 ADA to vendor WITHOUT guardian is BLOCKED ON-CHAIN (escalation)", async () => {
    const r = await run({ amountAda: 15 });
    expect(r.verdict).toBe("BLOCKED ON-CHAIN");
    expect(r.enforcingScript).toBe(createWorld().hashes.guard);
    expect(r.enforcingValidator).toBe("guard");
    expect(r.reason).toContain("guardian");
  }, 60_000);

  it("15 ADA to vendor WITH guardian co-sign PASSES", async () => {
    const r = await run({ amountAda: 15, guardianCoSign: true });
    expect(r.verdict).toBe("PASS");
    expect(r.exUnits!.map((e) => e.tag)).toContain("REWARD");
  }, 60_000);

  it("25 ADA to vendor is BLOCKED ON-CHAIN by the 20 ADA period cap", async () => {
    const r = await run({ amountAda: 25, guardianCoSign: true });
    expect(r.verdict).toBe("BLOCKED ON-CHAIN");
    expect(r.enforcingValidator).toBe("periodLimit");
    expect(r.reason).toContain("period cap");
  }, 60_000);

  it("3 ADA to an unapproved attacker is BLOCKED ON-CHAIN", async () => {
    const r = await run({ amountAda: 3, payeeMode: "attacker" });
    expect(r.verdict).toBe("BLOCKED ON-CHAIN");
    expect(r.enforcingValidator).toBe("guard");
    expect(r.reason).toContain("allowlist");
  }, 60_000);

  it("paused circuit breaker blocks even a 5 ADA vendor spend", async () => {
    const r = await run({ amountAda: 5, circuitBreakerPaused: true });
    expect(r.verdict).toBe("BLOCKED ON-CHAIN");
    expect(r.reason).toContain("PAUSED");
  }, 60_000);

  it("clamps amountAda into [1, 30]", async () => {
    const lo = await run({ amountAda: -5 });
    expect(lo.amountLovelace).toBe("1000000");
  }, 60_000);
});

describe("x402 payment gateway", () => {
  it("returns a well-formed HTTP-402 challenge", () => {
    const c = x402Challenge("preprod");
    expect(c.status).toBe(402);
    const challenge = JSON.parse(c.headers["X-PAYMENT-REQUIRED"]);
    expect(challenge.scheme).toBe("cardano-aegis-x402");
    expect(challenge.network).toBe("preprod");
    expect(challenge.amountLovelace).toBe(X402_PRICE);
    expect(challenge.intentHashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(challenge.intentHashHex).toBe(X402_INTENT_HASH);
  });
});
