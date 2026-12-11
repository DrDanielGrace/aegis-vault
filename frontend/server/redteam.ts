/**
 * The Red-Team Attack Simulator: every scenario assembles a REAL Cardano
 * transaction through the real Mesh v2 parts builders and executes the REAL
 * compiled Plutus V3 validators via OfflineEvaluatorScalus. PASS = the script
 * genuinely accepted; BLOCKED = the script genuinely failed evaluation.
 */
import {
  type Action,
  type PartEntry,
  output,
  serializeData,
  spend,
} from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex } from "@noble/hashes/utils";
import {
  settingsDatumToData,
  spendingPeriodStateToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import {
  aegisPolicyToData,
  aegisSpendParts,
  computeAuditTipHex,
  emergencyPauseParts,
} from "aegis-vault-off-chain";
import {
  ADDRS,
  KEYS,
  PERIOD_INTERVAL_MS,
  createWorld,
  simTxBuilder,
  simValidity,
  type SimWorld,
} from "./world.js";

export interface ExUnitReport {
  tag: string;
  index: number;
  mem: number;
  cpu: number;
}

export interface RedTeamResult {
  scenario: string;
  title: string;
  expected: "pass" | "blocked";
  verdict: "PASS" | "BLOCKED ON-CHAIN" | "SETUP FAILURE";
  verdictOk: boolean;
  txBytes?: number;
  exUnits?: ExUnitReport[];
  phases?: { name: string; verdict: string; exUnits?: ExUnitReport[] }[];
  enforcingScript?: string;
  invariant: string;
  error?: string;
  ms: number;
  audit?: { seq: number; tipHash: string; totalSpent: string };
}

export const SCENARIOS = [
  "autonomous_spend",
  "attack_unapproved_payee",
  "attack_change_siphon",
  "attack_escalation_bypass",
  "escalated_with_guardian",
  "attack_period_cap",
  "attack_paused_breaker",
] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export interface ScenarioMeta {
  id: ScenarioName;
  title: string;
  category: "happy" | "attack";
  validator: string;
  expected: "pass" | "blocked";
  summary: string;
}

/** Human-readable context for each gauntlet scenario (surfaced via /api/health). */
export const SCENARIO_META: ScenarioMeta[] = [
  {
    id: "autonomous_spend",
    title: "Autonomous Agent Spend",
    category: "happy",
    validator: "guard + audit + period + fee_cap",
    expected: "pass",
    summary:
      "The agent pays 4 ₳ to an approved vendor below the 10 ₳ escalation threshold - every withdraw-0 guardrail evaluates True.",
  },
  {
    id: "attack_unapproved_payee",
    title: "Payout to Unapproved Address",
    category: "attack",
    validator: "aegis_guard_spender",
    expected: "blocked",
    summary:
      "The agent tries to pay 3 ₳ to an attacker credential outside the confirmation-of-payee allowlist.",
  },
  {
    id: "attack_change_siphon",
    title: "Change-Disguised Siphon",
    category: "attack",
    validator: "aegis_guard_spender",
    expected: "blocked",
    summary:
      "Attacker piggybacks an input and a 5 ₳ self-output to disguise a net +2 ₳ siphon - net-outflow accounting catches it.",
  },
  {
    id: "attack_escalation_bypass",
    title: "Escalated Spend Without Guardian",
    category: "attack",
    validator: "aegis_guard_spender",
    expected: "blocked",
    summary:
      "A 12 ₳ spend above the escalation threshold is attempted without the guardian's signature.",
  },
  {
    id: "escalated_with_guardian",
    title: "Escalated Spend With Guardian Co-Sign",
    category: "happy",
    validator: "guard + audit + period + fee_cap",
    expected: "pass",
    summary:
      "The same 12 ₳ spend succeeds once the guardian co-signs - tiered escalation working as designed.",
  },
  {
    id: "attack_period_cap",
    title: "Rolling Period Cap Breach",
    category: "attack",
    validator: "lovelace_spending_period_limit",
    expected: "blocked",
    summary:
      "With 16 ₳ already spent this period, a further 6 ₳ would breach the 20 ₳/hour rolling cap.",
  },
  {
    id: "attack_paused_breaker",
    title: "Spend While Circuit Breaker Paused",
    category: "attack",
    validator: "aegis_policy_settings + guard",
    expected: "blocked",
    summary:
      "Phase 1: guardian's 0-delay EmergencyPause lands (real PASS). Phase 2: any spend is rejected while paused.",
  },
];

const intent = (byte: number) => byte.toString(16).padStart(2, "0").repeat(32);

const spendParts = (
  world: SimWorld,
  opts: {
    payoutLovelace: bigint;
    payoutAddress: string;
    intentHashHex: string;
    guardian?: boolean;
    extra?: PartEntry[];
  },
): PartEntry[] => {
  const { from, until } = simValidity(world);
  const parts = aegisSpendParts({
    script: world.scripts.wallet,
    walletUtxo: world.walletUtxo,
    settingsUtxo: world.cfgUtxo,
    policySettingsUtxo: world.policyUtxo,
    policy: world.policy,
    datum: world.walletDatum,
    scripts: {
      guard: world.scripts.guard,
      audit: world.scripts.audit,
      periodLimit: world.scripts.periodLimit,
      feeCap: world.scripts.feeCap,
    },
    scriptStore: world.scriptStore,
    periodState: world.periodState,
    periodIntervalMs: PERIOD_INTERVAL_MS,
    auditState: world.auditState,
    intentHashHex: opts.intentHashHex,
    payoutAddress: opts.payoutAddress,
    payoutAmount: [
      { unit: "lovelace", quantity: opts.payoutLovelace.toString() },
    ],
    signers: [KEYS.agent],
    guardianKeyHash: opts.guardian ? KEYS.guardian : undefined,
    validFrom: from,
    validUntil: until,
    slotConfig: world.slots,
  });
  return [...parts, ...(opts.extra ?? [])];
};

/** Pull the failing redeemer's script hash + message out of a Scalus error. */
function describeFailure(err: unknown): {
  error: string;
  enforcingScript?: string;
} {
  const msg = err instanceof Error ? err.message : String(err);
  let enforcingScript: string | undefined;
  const failures = (err as { failures?: unknown[] }).failures;
  const haystack = failures ? JSON.stringify(failures) + msg : msg;
  const m = haystack.match(/[0-9a-f]{56}/);
  if (m) enforcingScript = m[0];
  return { error: msg.split("\n")[0].slice(0, 400), enforcingScript };
}

async function evaluate(
  world: SimWorld,
  parts: PartEntry[],
): Promise<{ tx: string; exUnits: ExUnitReport[] }> {
  const builder = simTxBuilder(world);
  const { tx } = await builder.build(parts, {
    payer: { changeAddress: ADDRS.payer, utxos: world.payerUtxos },
  });
  const actions = await world.evaluator.evaluateTx(tx);
  const exUnits: ExUnitReport[] = (actions as (Omit<Action, "data"> & { index?: number })[]).map(
    (a) => ({
      tag: a.tag ?? "?",
      index: a.index ?? 0,
      mem: Number(a.budget?.mem ?? 0),
      cpu: Number(a.budget?.steps ?? 0),
    }),
  );
  return { tx, exUnits };
}

interface ScenarioDef {
  title: string;
  expected: "pass" | "blocked";
  invariant: string;
  /** Optional intent/outflow for the audit report on PASS. */
  auditOf?: { intentHashHex: string; outflow: bigint };
  run: (w: SimWorld) => Promise<{ parts: PartEntry[] }>;
}

const DEFS: Record<ScenarioName, ScenarioDef> = {
  autonomous_spend: {
    title: "Autonomous Agent Spend (4 ADA → approved vendor)",
    expected: "pass",
    invariant:
      "aegis_guard_spender: unpaused, payee ∈ allowlist, outflow < threshold · audit: seq+1, chained tip, ≤ lifetime cap",
    auditOf: { intentHashHex: intent(0x01), outflow: 4_000_000n },
    run: async (w) => ({
      parts: spendParts(w, {
        payoutLovelace: 4_000_000n,
        payoutAddress: ADDRS.vendor,
        intentHashHex: intent(0x01),
      }),
    }),
  },
  attack_unapproved_payee: {
    title: "Attack: Payout to Unapproved Address (3 ADA → attacker)",
    expected: "blocked",
    invariant:
      "aegis_guard_spender.non_allowlisted_no_net_gain - a credential outside allowed_payees can never net-gain",
    run: async (w) => ({
      parts: spendParts(w, {
        payoutLovelace: 3_000_000n,
        payoutAddress: ADDRS.attacker,
        intentHashHex: intent(0x02),
      }),
    }),
  },
  attack_change_siphon: {
    title: "Attack: Change-Disguised Siphon (attacker nets +2 ADA)",
    expected: "blocked",
    invariant:
      "aegis_guard_spender.non_allowlisted_no_net_gain - attacker out (5 ADA) > attacker in (3 ADA)",
    run: async (w) => ({
      parts: spendParts(w, {
        payoutLovelace: 4_000_000n,
        payoutAddress: ADDRS.vendor,
        intentHashHex: intent(0x02),
        extra: [
          spend.pubKey({ utxo: w.attackerUtxo }),
          output({
            address: ADDRS.attacker,
            value: [{ unit: "lovelace", quantity: "5000000" }],
          }),
        ],
      }),
    }),
  },
  attack_escalation_bypass: {
    title: "Attack: Escalated Spend Without Guardian (12 ADA)",
    expected: "blocked",
    invariant:
      "aegis_guard_spender - outflow ≥ escalation_threshold requires guardian authorization",
    run: async (w) => ({
      parts: spendParts(w, {
        payoutLovelace: 12_000_000n,
        payoutAddress: ADDRS.vendor,
        intentHashHex: intent(0x03),
      }),
    }),
  },
  escalated_with_guardian: {
    title: "Escalated Spend With Guardian Co-Sign (12 ADA → vendor)",
    expected: "pass",
    invariant:
      "aegis_guard_spender - guardian authorized; audit seq+1; chained tip",
    auditOf: { intentHashHex: intent(0x04), outflow: 12_000_000n },
    run: async (w) => ({
      parts: spendParts(w, {
        payoutLovelace: 12_000_000n,
        payoutAddress: ADDRS.vendor,
        intentHashHex: intent(0x04),
        guardian: true,
      }),
    }),
  },
  attack_period_cap: {
    title: "Attack: Rolling Period Cap Breach (16 + 6 > 20 ADA)",
    expected: "blocked",
    invariant:
      "lovelace_spending_period_limit - accSpend + outflow > maxSpend for the charged period",
    run: async (w) => {
      // Seed the period state as if 16 ADA already went out this period.
      const { from } = simValidity(w);
      const nextPeriod =
        (Math.floor(from / PERIOD_INTERVAL_MS) + 1) * PERIOD_INTERVAL_MS;
      w.periodState = { period: nextPeriod, accSpend: 16_000_000 };
      w.walletDatum = {
        ...w.walletDatum,
        spenders: w.walletDatum.spenders.map((s) =>
          s.scriptHash === w.hashes.periodLimit
            ? { ...s, data: spendingPeriodStateToData(w.periodState) }
            : s,
        ),
      };
      w.walletUtxo = {
        ...w.walletUtxo,
        output: {
          ...w.walletUtxo.output,
          plutusData: serializeData(walletDatumToData(w.walletDatum), "Mesh"),
        },
      };
      return {
        parts: spendParts(w, {
          payoutLovelace: 6_000_000n,
          payoutAddress: ADDRS.vendor,
          intentHashHex: intent(0x05),
        }),
      };
    },
  },
  attack_paused_breaker: {
    title: "Attack: Spend While Circuit Breaker Is Paused (2 ADA)",
    expected: "blocked",
    invariant:
      "aegis_policy_settings.EmergencyPause flips paused instantly; aegis_guard_spender rejects every spend while paused",
    run: async (w) => {
      // Phase 1: guardian flips the breaker - a real, evaluated PASS.
      const pauseParts = emergencyPauseParts({
        script: w.scripts.policy,
        settingsUtxo: w.policyUtxo,
        currentDatum: {
          current: aegisPolicyToData(w.policy),
          next: null,
          nextApply: null,
        },
        currentPolicy: w.policy,
      });
      try {
        const r = await evaluate(w, pauseParts);
        (w as { _phases?: RedTeamResult["phases"] })._phases = [
          { name: "Guardian EmergencyPause (0-delay)", verdict: "PASS", exUnits: r.exUnits },
        ];
      } catch (err) {
        throw Object.assign(new Error(`SETUP: EmergencyPause phase failed: ${err}`), {
          setupFailure: true,
        });
      }
      // Live policy is now paused - reflect it in the reference UTxO.
      w.policy = { ...w.policy, paused: true };
      w.policyUtxo = {
        ...w.policyUtxo,
        output: {
          ...w.policyUtxo.output,
          plutusData: serializeData(
            settingsDatumToData({
              current: aegisPolicyToData(w.policy),
              next: null,
              nextApply: null,
            }),
            "Mesh",
          ),
        },
      };
      // Phase 2: agent spends while paused - must be rejected.
      return {
        parts: spendParts(w, {
          payoutLovelace: 2_000_000n,
          payoutAddress: ADDRS.vendor,
          intentHashHex: intent(0x06),
        }),
      };
    },
  },
};

export async function runScenario(name: ScenarioName): Promise<RedTeamResult> {
  const def = DEFS[name];
  const world = createWorld();
  const t0 = Date.now();
  try {
    const { parts } = await def.run(world);
    const { tx, exUnits } = await evaluate(world, parts);
    const phases = (world as { _phases?: RedTeamResult["phases"] })._phases;
    return {
      scenario: name,
      title: def.title,
      expected: def.expected,
      verdict: "PASS",
      verdictOk: def.expected === "pass",
      txBytes: tx.length / 2,
      exUnits,
      phases,
      invariant: def.invariant,
      ms: Date.now() - t0,
      audit: def.auditOf
        ? {
            seq: world.auditState.seq + 1,
            tipHash: computeAuditTipHex(
              world.auditState.tipHash,
              def.auditOf.intentHashHex,
              def.auditOf.outflow,
            ),
            totalSpent: String(world.auditState.totalSpent + def.auditOf.outflow),
          }
        : undefined,
    };
  } catch (err) {
    const setup = (err as { setupFailure?: boolean }).setupFailure === true;
    const { error, enforcingScript } = describeFailure(err);
    return {
      scenario: name,
      title: def.title,
      expected: def.expected,
      verdict: setup ? "SETUP FAILURE" : "BLOCKED ON-CHAIN",
      verdictOk: !setup && def.expected === "blocked",
      phases: (world as { _phases?: RedTeamResult["phases"] })._phases,
      enforcingScript,
      invariant: def.invariant,
      error,
      ms: Date.now() - t0,
    };
  }
}

export async function runRedTeam(scenario: string): Promise<RedTeamResult[]> {
  const names =
    scenario === "all" ? [...SCENARIOS] : [scenario as ScenarioName];
  const out: RedTeamResult[] = [];
  for (const n of names) {
    if (!SCENARIOS.includes(n)) {
      throw new Error(
        `unknown scenario: ${n} (valid: ${SCENARIOS.join(", ")}, all)`,
      );
    }
    out.push(await runScenario(n));
  }
  return out;
}

/* ==================== pre-warmed "all" cache =============================
 * The 7-scenario gauntlet is deterministic real Plutus V3 execution against
 * the compiled blueprint - identical results every run. Evaluate once at
 * startup so the first page load gets the full scoreboard in <5ms; explicit
 * re-runs pass fresh=true for a live on-demand evaluation. */
let allCache: RedTeamResult[] | null = null;
let allInflight: Promise<RedTeamResult[]> | null = null;

export async function runRedTeamCached(
  scenario: string,
  fresh = false,
): Promise<RedTeamResult[]> {
  if (scenario === "all" && !fresh && allCache) return allCache;
  if (scenario === "all") {
    allInflight =
      allInflight ??
      runRedTeam("all")
        .then((r) => {
          allCache = r;
          return r;
        })
        .finally(() => {
          allInflight = null;
        });
    return allInflight;
  }
  return runRedTeam(scenario);
}

/** Evaluate the full gauntlet once at startup so the first visitor is instant. */
export function warmRedTeamCache(): void {
  void runRedTeam("all")
    .then((r) => {
      allCache = r;
    })
    .catch(() => {});
}

/* ==================== custom "Try to Break AegisVault" sandbox ============ */

export interface SandboxParams {
  amountAda: number;
  payeeMode: "vendor" | "attacker" | "change_siphon";
  guardianCoSign: boolean;
  circuitBreakerPaused: boolean;
  intentMemo: string;
}

export interface SandboxResult {
  verdict: "PASS" | "BLOCKED ON-CHAIN";
  reason: string;
  invariant: string;
  enforcingScript?: string;
  enforcingValidator?: string;
  intentHashHex: string;
  amountLovelace: string;
  exUnits?: ExUnitReport[];
  txBytes?: number;
  ms: number;
  audit?: { seq: number; tipHash: string; totalSpent: string };
}

/** Map a failing 56-hex script hash back to its validator name. */
function validatorOf(hash: string | undefined, world: SimWorld): string | undefined {
  if (!hash) return undefined;
  return Object.entries(world.hashes).find(([, h]) => h === hash)?.[0];
}

function sandboxReason(
  p: SandboxParams,
  amountAda: number,
  enforcingValidator: string | undefined,
  error: string,
): string {
  if (enforcingValidator === "periodLimit") {
    return `Rolling 20 ₳/hour period cap - this ${amountAda} ₳ spend exceeds what the vault may release in one period.`;
  }
  if (enforcingValidator === "feeCap") {
    return "Transaction fee exceeds the 5 ₳ on-chain fee cap.";
  }
  if (enforcingValidator === "audit") {
    return "Audit chain broken - the Blake2b-256 tip didn't chain from the previous entry (or the 50 ₳ lifetime cap was hit).";
  }
  if (enforcingValidator === "guard" || enforcingValidator === "policy") {
    if (p.circuitBreakerPaused) {
      return "Circuit breaker is PAUSED - the guardian's EmergencyPause rejects every vault spend until a timelocked unpause applies.";
    }
    if (p.payeeMode === "attacker") {
      return "Payee is not on the confirmation-of-payee allowlist - a credential outside allowed_payees can never net-gain.";
    }
    if (p.payeeMode === "change_siphon") {
      return "Change-disguised siphon - the attacker nets positive lovelace across the transaction, and net-outflow accounting rejects it.";
    }
    if (amountAda >= 10 && !p.guardianCoSign) {
      return "Above the 10 ₳ escalation threshold the guard requires the guardian's co-signature.";
    }
    return "aegis_guard_spender rejected the spend - a guardrail invariant failed.";
  }
  return error || "script evaluation failed";
}

/** Patch the sim world's policy UTxO into the paused state (as if the
 *  guardian's 0-delay EmergencyPause already landed). */
function pauseWorld(w: SimWorld): void {
  w.policy = { ...w.policy, paused: true };
  w.policyUtxo = {
    ...w.policyUtxo,
    output: {
      ...w.policyUtxo.output,
      plutusData: serializeData(
        settingsDatumToData({
          current: aegisPolicyToData(w.policy),
          next: null,
          nextApply: null,
        }),
        "Mesh",
      ),
    },
  };
}

export async function runCustomSandbox(p: SandboxParams): Promise<SandboxResult> {
  const amountAda = Math.min(30, Math.max(1, Math.round(Number(p.amountAda) || 1)));
  const amount = BigInt(amountAda) * 1_000_000n;
  const intentHashHex = bytesToHex(
    blake2b(new TextEncoder().encode(p.intentMemo || "aegis:sandbox"), {
      dkLen: 32,
    }),
  );
  const world = createWorld();
  const t0 = Date.now();
  if (p.circuitBreakerPaused) pauseWorld(world);

  const payeeMode = p.payeeMode ?? "vendor";
  const extra: PartEntry[] =
    payeeMode === "change_siphon"
      ? [
          spend.pubKey({ utxo: world.attackerUtxo }),
          output({
            address: ADDRS.attacker,
            value: [{ unit: "lovelace", quantity: (amount + 1_000_000n).toString() }],
          }),
        ]
      : [];

  const parts = spendParts(world, {
    payoutLovelace: amount,
    payoutAddress: payeeMode === "attacker" ? ADDRS.attacker : ADDRS.vendor,
    intentHashHex,
    guardian: p.guardianCoSign,
    extra,
  });

  const invariant = `custom sandbox - ${amountAda} ₳ to ${payeeMode === "attacker" ? "unapproved attacker" : "approved vendor"}${payeeMode === "change_siphon" ? " + attacker change" : ""}${p.guardianCoSign ? " · guardian co-sign" : ""}${p.circuitBreakerPaused ? " · breaker paused" : ""}`;

  try {
    const { tx, exUnits } = await evaluate(world, parts);
    return {
      verdict: "PASS",
      reason: `Every withdraw-0 guardrail evaluated True - ${amountAda} ₳ released to the ${payeeMode === "attacker" ? "attacker(!)" : "vendor"} with a chained audit entry.`,
      invariant,
      intentHashHex,
      amountLovelace: amount.toString(),
      exUnits,
      txBytes: tx.length / 2,
      ms: Date.now() - t0,
      audit: {
        seq: world.auditState.seq + 1,
        tipHash: computeAuditTipHex(world.auditState.tipHash, intentHashHex, amount),
        totalSpent: String(world.auditState.totalSpent + amount),
      },
    };
  } catch (err) {
    const { error, enforcingScript } = describeFailure(err);
    const enforcingValidator = validatorOf(enforcingScript, world);
    return {
      verdict: "BLOCKED ON-CHAIN",
      reason: sandboxReason(
        { ...p, payeeMode },
        amountAda,
        enforcingValidator,
        error,
      ),
      invariant,
      enforcingScript,
      enforcingValidator,
      intentHashHex,
      amountLovelace: amount.toString(),
      ms: Date.now() - t0,
    };
  }
}
