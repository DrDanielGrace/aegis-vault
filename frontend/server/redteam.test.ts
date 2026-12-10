/**
 * Vitest: all 7 red-team scenarios execute the REAL compiled Plutus V3
 * validators through OfflineEvaluatorScalus — 2 happy paths PASS with valid
 * ExUnits, 5 adversarial attacks are genuinely REJECTED on-chain by the
 * enforcing script. Plus the x402 challenge shape.
 */
import { describe, expect, it } from "vitest";
import { runRedTeam, SCENARIOS, type RedTeamResult } from "./redteam.js";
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
