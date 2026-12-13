/**
 * AegisVault end-to-end test against a live Yaci devnet.
 *
 * Runs only when INDEXER_URL is set (shared .env seam) AND a blueprint was
 * bundled (the on-chain `just build` ran). Otherwise it skips so `just test`
 * stays green without a devnet. When CARDANO_INIT_REQUIRE_DEVNET=1 and a
 * devnet is live but the blueprint is missing, it fails loudly.
 *
 * Scenario (12 steps, happy paths AND adversarial on-chain rejections):
 *   1. Launch WalletConfig `settings` (1-of-2: Admin + Agent)
 *   2. Launch `aegis_policy_settings` (paused=false, threshold=10 ADA,
 *      guardian, allowedPayees=[vendor])
 *   3. Mint smart_wallet registering 4 spenders: lovelace_spending_period_limit
 *      (20 ADA/period), fee_cap (2 ADA), aegis_guard_spender,
 *      aegis_audit_spender (50 ADA lifetime cap)
 *   4. Lock 30 ADA in linear_vesting + atomic claimVestingIntoVault
 *   5. Spend #1: 4 ADA agent→vendor, seq=1, totalSpent=4 ADA, tip chained
 *   6. Adversarial: 3 ADA→attacker — REJECTED (unapproved payee)
 *   7. Adversarial: 12 ADA→vendor w/o guardian — REJECTED (escalation)
 *   8. Spend #2: 12 ADA→vendor w/ guardian co-sign — seq=2, totalSpent=16 ADA
 *   9. Adversarial: 6 ADA→vendor — REJECTED (16+6 > 20 ADA period cap)
 *  10. Guardian EmergencyPause — paused=true, 0 delay
 *  11. Adversarial: 2 ADA spend while paused — REJECTED
 *  12. Close wallet — NFT burned, spenders deregistered
 */

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type Action,
  customNetwork,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IEvaluator,
  type IFetcher,
  MeshWallet,
  mint,
  output,
  spend,
  mConStr0,
  type PartEntry,
  type PartsInput,
  pubKeyAddress,
  resolveScriptHash,
  type SlotConfig,
  serializeAddressObj,
  serializePlutusScript,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  authorizationParts,
  feeCapScript,
  launchParts,
  lockParts,
  lovelaceSpendingPeriodLimitScript,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  smartWalletScript,
  spendingPeriodStateToData,
  type VestingDatum,
  vestingScriptAddress,
  type WalletDatum,
  walletCloseParts,
  walletConfigToData,
  walletDatumToData,
  type WalletParams,
} from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  aegisPolicyToData,
  aegisPolicyFromData,
  auditStateToData,
  auditStateFromData,
  computeAuditTipHex,
} from "./datum.js";
import {
  aegisAuditSpenderScript,
  aegisGuardSpenderScript,
  aegisPolicySettingsScript,
} from "./scripts.js";
import {
  aegisSpendParts,
  claimVestingIntoVaultParts,
  deregisterSpenderRef,
  emergencyPauseParts,
  registerSpenderRef,
} from "./parts.js";
import { hasBundledBlueprint } from "./blueprint.js";
import type { AegisPolicy, AuditState } from "./types.js";

// ------------------------------------------------------------ env gating

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const STORE_URL = (process.env.INDEXER_URL ?? "").trim();
const ADMIN_URL = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = STORE_URL !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && STORE_URL !== "" && !hasBundledBlueprint()) {
  describe("AegisVault devnet round-trip", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet live, no blueprint)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — run `just build` first.",
      );
    });
  });
}

// ------------------------------------------------------ devnet harness

const NETWORK_ID = 0;
const ADA = 1_000_000n;

const WALLET_TOKEN_NAME = "4145474953"; // hex "AEGIS"
// launchParts hardcodes the library's "settings" asset name; the aegis policy
// instance shares it (uniqueness comes from the policy id, not the name).
const POLICY_TOKEN_NAME = SETTINGS_TOKEN_NAME;
const PERIOD_INTERVAL_MS = 3_600_000; // 1 h — all test spends share one period
const PERIOD_CAP = 20_000_000n; // 20 ADA per period
const FEE_CAP = 5_000_000; // 5 ADA — a 5-script spend legitimately costs ~2.3 ADA
const LIFETIME_CAP = 50_000_000n; // 50 ADA
const ESCALATION = 10_000_000n; // 10 ADA -> guardian co-sign

function describeError(err: unknown): string {
  const e = err as { response?: { data?: unknown }; message?: unknown } | string;
  if (typeof e === "string") return e;
  if (e?.response?.data !== undefined) {
    const d = e.response.data;
    return typeof d === "string" ? d : JSON.stringify(d);
  }
  if (e?.message !== undefined) return String(e.message);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function makeProvider(): YaciProvider {
  const provider = new YaciProvider(STORE_URL, ADMIN_URL);
  const patch = provider as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  // Devnet runs PV11 (node 11); Mesh's pinned defaults are stale and produce
  // ScriptIntegrityHashMismatch. Fetch live cost models instead.
  patch.fetchCostModels = fetchCostModels;

  // Yaci Store answers tx/submit with 200; YaciProvider only accepts 202.
  patch.submitTx = async (...args: unknown[]) => {
    const txHex = args[0] as string;
    try {
      const res = await fetch(`${STORE_URL}tx/submit`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: txHex,
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body}`);
      try {
        return JSON.parse(body) as string;
      } catch {
        return body;
      }
    } catch (err) {
      throw new Error(`submitTx rejected: ${describeError(err)}`);
    }
  };
  return provider;
}

let costModels: Promise<[number[], number[], number[]]> | null = null;
function fetchCostModels(): Promise<[number[], number[], number[]]> {
  costModels ??= (async () => {
    const res = await fetch(`${STORE_URL}epochs/latest/parameters`);
    if (!res.ok) throw new Error(`fetchCostModels: HTTP ${res.status}`);
    const data = (await res.json()) as {
      cost_models_raw?: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
      cost_models?: Record<string, Record<string, number>>;
    };
    const raw = data.cost_models_raw;
    if (raw?.PlutusV1 && raw.PlutusV2 && raw.PlutusV3) {
      return [raw.PlutusV1, raw.PlutusV2, raw.PlutusV3];
    }
    const models = data.cost_models;
    if (!models?.PlutusV1 || !models.PlutusV2 || !models.PlutusV3) {
      throw new Error("fetchCostModels: devnet params carry no cost models");
    }
    const toList = (m: Record<string, number>) =>
      Object.entries(m)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, v]) => v);
    return [toList(models.PlutusV1), toList(models.PlutusV2), toList(models.PlutusV3)];
  })();
  return costModels;
}

interface Tip {
  slot: number;
  time: number;
}

async function chainTip(): Promise<Tip> {
  const res = await fetch(`${STORE_URL}blocks/latest`);
  if (!res.ok) throw new Error(`blocks/latest: ${res.status}`);
  return (await res.json()) as Tip;
}

async function devnetSlotConfig(): Promise<SlotConfig> {
  const tip = await chainTip();
  const slotLength = 1000;
  return {
    zeroTime: tip.time * 1000 - tip.slot * slotLength,
    zeroSlot: 0,
    slotLength,
    startEpoch: 0,
    epochLength: 432000,
  };
}

const slotStartMs = (slot: number, cfg: SlotConfig) =>
  cfg.zeroTime + (slot - cfg.zeroSlot) * cfg.slotLength;

class DevnetEvaluator implements IEvaluator {
  readonly acceptsKnownUtxos = true;
  private inner?: Promise<OfflineEvaluatorScalus>;

  constructor(private readonly fetcher: IFetcher, private readonly slots: SlotConfig) {}

  evaluateTx(
    tx: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    this.inner ??= (async () => {
      const { zeroTime, zeroSlot, slotLength } = this.slots;
      return new OfflineEvaluatorScalus(
        this.fetcher,
        "testnet",
        { zeroTime, zeroSlot, slotLength },
        await fetchCostModels(),
      );
    })();
    return this.inner.then((e) => e.evaluateTx(tx, additionalUtxos, additionalTxs));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForTx(provider: YaciProvider, txHash: string, syncAddresses: string[] = [], timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() >= deadline) throw new Error(`tx ${txHash} not on-chain within ${timeoutMs}ms`);
    try {
      const outs = await provider.fetchUTxOs(txHash);
      if (outs.length > 0) break;
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  // Yaci Store's address UTxO index lags the tx index by a block or two.
  // Wait until every sync address that received an output in this tx shows
  // it in fetchAddressUTxOs before letting the next step build on top.
  for (const addr of new Set(syncAddresses)) {
    for (;;) {
      if (Date.now() >= deadline) throw new Error(`address index for ${addr.slice(0, 24)}… did not reflect ${txHash} within ${timeoutMs}ms`);
      try {
        const addrUtxos = await provider.fetchAddressUTxOs(addr);
        if (addrUtxos.some((u) => u.input.txHash === txHash)) break;
      } catch {
        // index not caught up yet
      }
      await sleep(2000);
    }
  }
}

interface Account {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  enterpriseAddress: string;
}

async function fundedAccount(provider: YaciProvider, adaTopups: number[] = [10_000, 10_000]): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const amount of adaTopups) {
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, String(amount));
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        console.warn(`[e2e] topup failed (attempt ${attempt}), retrying`);
        await sleep(1_500 * attempt);
      }
    }
  }
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (utxos.length >= adaTopups.length) break;
    await sleep(1000);
  }
  const { pubKeyHash } = deserializeAddress(address);
  const enterpriseAddress = serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID);
  return { wallet, address, keyHash: pubKeyHash, enterpriseAddress };
}

async function scriptOutputOf(provider: YaciProvider, txHash: string, scriptAddress: string): Promise<UTxO> {
  const outs = await provider.fetchUTxOs(txHash);
  const found = outs.find((u) => u.output.address === scriptAddress);
  if (!found) throw new Error(`no script output at ${scriptAddress} in ${txHash}`);
  return found;
}

async function devnetTxBuilder(provider: YaciProvider, slots: SlotConfig): Promise<TxBuilder> {
  return new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider,
    evaluator: new DevnetEvaluator(provider, slots),
  } as ConstructorParameters<typeof TxBuilder>[0]);
}

async function buildWith(provider: YaciProvider, slots: SlotConfig, payer: Account, parts: PartsInput, utxos?: UTxO[]): Promise<string> {
  const builder = await devnetTxBuilder(provider, slots);
  const { tx } = await builder.build(parts, {
    payer: {
      changeAddress: payer.address,
      utxos: utxos ?? (await provider.fetchAddressUTxOs(payer.address)),
    },
  });
  return tx;
}

async function signAndSubmit(account: Account, tx: string): Promise<string> {
  return account.wallet.submitTx(await account.wallet.signTx(tx, true));
}

/** Multi-signer submit: primary signs, then each co-signer appends. */
async function signAndSubmitMulti(primary: Account, coSigners: Account[], tx: string): Promise<string> {
  let signed = await primary.wallet.signTx(tx, true);
  for (const c of coSigners) signed = await c.wallet.signTx(signed, true);
  return primary.wallet.submitTx(signed);
}

const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");

/** Cardano PlutusData JSON form produced by `deserializeDatum`. */
type Pd =
  | { int: bigint }
  | { bytes: string }
  | { list: Pd[] }
  | { map: { k: Pd; v: Pd }[] }
  | { constructor: bigint; fields: Pd[] };

/** Convert the PlutusData JSON form to our Mesh `Data` shape. */
function pdToData(pd: Pd): Data {
  if ("int" in pd) return pd.int;
  if ("bytes" in pd) return pd.bytes;
  if ("list" in pd) return pd.list.map(pdToData);
  if ("map" in pd) {
    return new Map(pd.map.map((e) => [pdToData(e.k), pdToData(e.v)])) as unknown as Data;
  }
  return {
    alternative: Number(pd.constructor),
    fields: pd.fields.map(pdToData),
  } as Data;
}

/** Decode the inline datum of a UTxO to Mesh `Data` form. */
function utxoDatum(utxo: UTxO): Data {
  const hex = utxo.output.plutusData;
  if (!hex) throw new Error("utxo has no inline datum");
  return pdToData(deserializeDatum(hex) as unknown as Pd);
}

/** Extract the spenders map `{scriptHash -> data}` from a WalletDatum. */
function spendersOf(d: Data): Map<string, Data> {
  const constr = d as { alternative: number; fields: Data[] };
  const m = constr.fields[0] as unknown as Map<unknown, Data>;
  const out = new Map<string, Data>();
  for (const [k, v] of m.entries()) out.set(String(k), v);
  return out;
}

/** Bump the lovelace on a labeled output part (large datums need >1.5 ADA min). */
function bumpOutputLovelace(parts: PartEntry[], label: string, coin: bigint): PartEntry[] {
  return parts.map((p) => {
    const part = p as {
      kind?: string;
      label?: string;
      output?: { address: string; amount: { coin: string; assets?: unknown } };
    };
    if (part.kind === "output" && part.label === label && part.output?.amount) {
      return {
        ...part,
        output: {
          ...part.output,
          amount: { ...part.output.amount, coin: coin.toString() },
        },
      } as PartEntry;
    }
    return p;
  });
}

// --------------------------------------------------------------- suite

describe.skipIf(!canRun)("AegisVault devnet round-trip (Yaci)", () => {
  let provider: YaciProvider;
  let slots: SlotConfig;

  beforeAll(async () => {
    provider = makeProvider();
    slots = await devnetSlotConfig();
  });

  it("deploys, spends, rejects adversarial txs, pauses, and closes", async () => {
    // ---- actors
    const admin = await fundedAccount(provider);
    const agent = await fundedAccount(provider);
    const guardian = await fundedAccount(provider, [10_000]);
    const vendor = await fundedAccount(provider, [10_000]);
    const attacker = await fundedAccount(provider, [10_000]);

    // ================================================== 1. WalletConfig
    const settingsSeed = (await admin.wallet.getUtxos())[0];
    const settingsParams: SettingsParams = {
      seedUtxo: settingsSeed.input,
      proposeAuth: { kind: "key", hash: admin.keyHash },
      applyAuth: { kind: "key", hash: admin.keyHash },
      applyDelay: 4_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const walletConfigScript = settingsScript(settingsParams);
    const walletConfigPolicy = resolveScriptHash(walletConfigScript.code, walletConfigScript.version);
    const walletConfigAddr = serializePlutusScript(walletConfigScript, undefined, NETWORK_ID).address;

    const walletConfig: SettingsDatum = {
      current: walletConfigToData({ members: [admin.keyHash, agent.keyHash], threshold: 1 }),
      next: null,
      nextApply: null,
    };
    const cfgLaunchTx = await buildWith(provider, slots, admin, launchParts({
      script: walletConfigScript,
      seedUtxo: settingsSeed,
      datum: walletConfig,
      applyAuth: { kind: "key", hash: admin.keyHash },
    }));
    const cfgHash = await signAndSubmit(admin, cfgLaunchTx);
    await waitForTx(provider, cfgHash, [admin.address]);
    const cfgUtxo = await scriptOutputOf(provider, cfgHash, walletConfigAddr);

    // ===================================== 2. aegis_policy_settings launch
    const POLICY: AegisPolicy = {
      paused: false,
      escalationThreshold: ESCALATION,
      guardian: { kind: "key", hash: guardian.keyHash },
      allowedPayees: [{ kind: "key", hash: vendor.keyHash }],
    };
    const policySeed = (await admin.wallet.getUtxos())[0];
    const policyParams: SettingsParams = {
      seedUtxo: policySeed.input,
      proposeAuth: { kind: "key", hash: admin.keyHash },
      applyAuth: { kind: "key", hash: admin.keyHash },
      applyDelay: 4_000,
      settingsTokenName: POLICY_TOKEN_NAME,
    };
    const policyScript = aegisPolicySettingsScript(policyParams);
    const policyPolicy = resolveScriptHash(policyScript.code, policyScript.version);
    const policyAddr = serializePlutusScript(policyScript, undefined, NETWORK_ID).address;

    const policyDatum: SettingsDatum = {
      current: aegisPolicyToData(POLICY),
      next: null,
      nextApply: null,
    };
    const polLaunchTx = await buildWith(provider, slots, admin, launchParts({
      script: policyScript,
      seedUtxo: policySeed,
      datum: policyDatum,
      applyAuth: { kind: "key", hash: admin.keyHash },
    }));
    const polHash = await signAndSubmit(admin, polLaunchTx);
    await waitForTx(provider, polHash, [admin.address]);
    let policyUtxo = await scriptOutputOf(provider, polHash, policyAddr);

    // ================================ 3. smart_wallet mint w/ 4 spenders
    const walletSeed = (await admin.wallet.getUtxos())[0];
    const walletParams: WalletParams = {
      seedUtxo: walletSeed.input,
      settingsPolicy: walletConfigPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin: { kind: "key", hash: admin.keyHash },
    };
    const walletScript = smartWalletScript(walletParams);
    const walletPolicy = resolveScriptHash(walletScript.code, walletScript.version);
    const walletAddr = serializePlutusScript(walletScript, undefined, NETWORK_ID).address;
    const walletCred = { kind: "script" as const, hash: walletPolicy };

    const guardScript = aegisGuardSpenderScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      policySettingsPolicy: policyPolicy,
      policySettingsTokenName: POLICY_TOKEN_NAME,
    });
    const auditScript = aegisAuditSpenderScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      lifetimeCap: LIFETIME_CAP,
    });
    const periodScript = lovelaceSpendingPeriodLimitScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      interval: PERIOD_INTERVAL_MS,
      maxSpend: Number(PERIOD_CAP),
    });
    const feeScript = feeCapScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      maxFee: FEE_CAP,
    });

    const guardHash = resolveScriptHash(guardScript.code, guardScript.version);
    const auditHash = resolveScriptHash(auditScript.code, auditScript.version);
    const periodHash = resolveScriptHash(periodScript.code, periodScript.version);
    const feeHash = resolveScriptHash(feeScript.code, feeScript.version);
    console.log(`[e2e] spender hashes: guard=${guardHash} audit=${auditHash} period=${periodHash} fee=${feeHash}`);

    const GENESIS: AuditState = { seq: 0, tipHash: "", totalSpent: 0n, lastIntentHash: "" };
    const walletDatum: WalletDatum = {
      spenders: [
        { scriptHash: guardHash, data: 0 },
        { scriptHash: auditHash, data: auditStateToData(GENESIS) },
        { scriptHash: periodHash, data: spendingPeriodStateToData({ period: 0, accSpend: 0 }) },
        { scriptHash: feeHash, data: 0 },
      ],
      depositors: [],
    };

    // Deploy the four spenders as reference scripts: attaching them inline in
    // every mint/spend tx would blow the 16 KB tx-size limit. Two outputs per
    // tx so the store txs themselves stay small.
    const spenderScripts = {
      guard: guardScript,
      audit: auditScript,
      periodLimit: periodScript,
      feeCap: feeScript,
    };
    const scriptStore: Record<string, UTxO> = {};
    for (const group of [
      ["guard", "audit"],
      ["periodLimit", "feeCap"],
    ] as const) {
      // Keep the wallet's one-shot seed UTxO out of the store tx's inputs.
      const storeInputs = (await admin.wallet.getUtxos()).filter(
        (u) =>
          !(
            u.input.txHash === walletSeed.input.txHash &&
            u.input.outputIndex === walletSeed.input.outputIndex
          ),
      );
      const storeTx = await buildWith(provider, slots, admin, group.map((k) =>
        output({
          label: `store_${k}`,
          address: admin.address,
          value: { lovelace: 20_000_000n }, // scriptRef outputs need ~17.6 ADA min
          scriptRef: spenderScripts[k],
        }),
      ), storeInputs);
      const storeHash = await signAndSubmit(admin, storeTx);
      await waitForTx(provider, storeHash, [admin.address]);
      const outs = await provider.fetchUTxOs(storeHash);
      // scriptRef outputs were created in `group` order; the change output
      // carries no scriptRef.
      const refs = outs
        .filter((u) => u.output.scriptRef)
        .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
      if (refs.length !== group.length) {
        throw new Error(
          `script store: expected ${group.length} scriptRef outputs, got ${refs.length}`,
        );
      }
      group.forEach((k, i) => {
        scriptStore[k] = refs[i];
      });
    }

    // Mint: registers all four spenders' stake credentials, referencing the
    // store UTxOs instead of attaching the scripts (replicates walletMintParts
    // with reference-based registration to stay under the tx-size limit).
    const mintTx = await buildWith(provider, slots, admin, [
      authorizationParts({ kind: "key", hash: admin.keyHash }, undefined),
      registerSpenderRef(guardScript, scriptStore.guard),
      registerSpenderRef(auditScript, scriptStore.audit),
      registerSpenderRef(periodScript, scriptStore.periodLimit),
      registerSpenderRef(feeScript, scriptStore.feeCap),
      mint.plutus({
        script: walletScript,
        redeemer: { data: (tx: { output: (l: string) => number }) => mConStr0([tx.output("wallet")]) },
        assets: { [WALLET_TOKEN_NAME]: 1n },
      }),
      spend.pubKey({ utxo: walletSeed }),
      output({
        label: "wallet",
        address: walletAddr,
        value: {
          lovelace: 3_000_000n,
          [walletPolicy + WALLET_TOKEN_NAME]: 1n,
        },
        datum: { type: "inline", data: walletDatumToData(walletDatum) },
      }),
    ]);
    const mintHash = await signAndSubmit(admin, mintTx);
    await waitForTx(provider, mintHash, [admin.address]);
    // The mint registers all four spenders' stake credentials; spend txs need
    // those settled on the node. Wait one extra block after confirmation.
    {
      const s0 = (await chainTip()).slot;
      const deadline = Date.now() + 60_000;
      while ((await chainTip()).slot <= s0 && Date.now() < deadline) await sleep(1500);
    }
    let walletUtxo = await scriptOutputOf(provider, mintHash, walletAddr);

    // ========================== 4. vesting lock + atomic claim into vault
    const nowMs = (await chainTip()).time * 1000;
    const vestingDatum: VestingDatum = {
      beneficiary: { kind: "key", hash: agent.keyHash },
      locker: { kind: "key", hash: admin.keyHash },
      vesting: [{ policyId: "", assetName: "", total: 30_000_000n }],
      startTime: nowMs - 120_000,
      endTime: nowMs - 60_000, // fully vested already -> claim releases all 30 ADA
      recoveryTime: nowMs + 86_400_000,
    };
    const lockTx = await buildWith(provider, slots, admin, lockParts({ datum: vestingDatum }));
    const lockHash = await signAndSubmit(admin, lockTx);
    await waitForTx(provider, lockHash, [admin.address]);

    const vestingUtxo = await scriptOutputOf(provider, lockHash, vestingScriptAddress(NETWORK_ID));

    const claimTx = await buildWith(provider, slots, agent, claimVestingIntoVaultParts({
      vestingUtxo,
      vestingDatum,
      walletScript,
      walletUtxo,
      walletDatum,
      validFrom: nowMs - 30_000,
    }));
    const claimHash = await signAndSubmit(agent, claimTx);
    await waitForTx(provider, claimHash, [agent.address]);
    walletUtxo = await scriptOutputOf(provider, claimHash, walletAddr);
    expect(lovelaceOf(walletUtxo)).toBeGreaterThanOrEqual(30_000_000n);

    // ------------------------------------------------ aegis spend helper
    let auditState = GENESIS;
    let periodState = { period: 0, accSpend: 0 };
    const auditEntries: { intentHashHex: string; outflowLovelace: bigint }[] = [];

    async function buildSpend(opts: {
      payoutLovelace: bigint;
      payoutAddress: string;
      intent: string;
      includeGuardian?: boolean;
    }) {
      let tip = await chainTip();
      let slot = Math.ceil(
        (tip.time * 1000 - slots.zeroTime) / slots.slotLength,
      ) + slots.zeroSlot;
      let from = slotStartMs(slot, slots);
      // The rolling period validator requires upper <= period_end(lower).
      // In the last seconds of an hour the +120 slot upper bound crosses the
      // boundary, so wait for the next period instead of crossing it.
      let periodEnd = (Math.floor(from / PERIOD_INTERVAL_MS) + 1) * PERIOD_INTERVAL_MS;
      if (periodEnd - from < 15_000) {
        await sleep((periodEnd - from) + 2_000);
        tip = await chainTip();
        slot = Math.ceil(
          (tip.time * 1000 - slots.zeroTime) / slots.slotLength,
        ) + slots.zeroSlot;
        from = slotStartMs(slot, slots);
        periodEnd = (Math.floor(from / PERIOD_INTERVAL_MS) + 1) * PERIOD_INTERVAL_MS;
      }
      const until = Math.min(slotStartMs(slot + 120, slots), periodEnd - slots.slotLength);
      return aegisSpendParts({
        script: walletScript,
        walletUtxo,
        settingsUtxo: cfgUtxo,
        policySettingsUtxo: policyUtxo,
        policy: POLICY,
        datum: walletDatum,
        scripts: { guard: guardScript, audit: auditScript, periodLimit: periodScript, feeCap: feeScript },
        periodState,
        periodIntervalMs: PERIOD_INTERVAL_MS,
        auditState,
        intentHashHex: opts.intent,
        payoutAddress: opts.payoutAddress,
        payoutAmount: [{ unit: "lovelace", quantity: opts.payoutLovelace.toString() }],
        signers: [agent.keyHash],
        scriptStore,
        guardianKeyHash: opts.includeGuardian ? guardian.keyHash : undefined,
        validFrom: from,
        validUntil: until,
        slotConfig: slots,
      });
    }

    async function advance(walletTxHash: string, spent: bigint) {
      walletUtxo = await scriptOutputOf(provider, walletTxHash, walletAddr);
      const spenders = spendersOf(utxoDatum(walletUtxo));
      auditState = auditStateFromData(spenders.get(auditHash)!);
      const ps = spenders.get(periodHash) as { alternative: number; fields: [number, number] };
      periodState = { period: Number(ps.fields[0]), accSpend: Number(ps.fields[1]) };
      expect(auditState.totalSpent).toBe(spent);
    }

    // =========== 5. Spend #1 — 4 ADA agent->vendor, intent committed
    const intent1 = "01".repeat(32);
    const spend1Tx = await buildWith(provider, slots, agent, await buildSpend({
      payoutLovelace: 4_000_000n,
      payoutAddress: vendor.enterpriseAddress,
      intent: intent1,
    }));
    const spend1Hash = await signAndSubmit(agent, spend1Tx);
    await waitForTx(provider, spend1Hash, [agent.address]);
    auditEntries.push({ intentHashHex: intent1, outflowLovelace: 4_000_000n });
    await advance(spend1Hash, 4_000_000n);
    expect(auditState.seq).toBe(1);
    expect(auditState.tipHash).toBe(computeAuditTipHex("", intent1, 4_000_000n));
    expect(auditState.lastIntentHash).toBe(intent1);

    // =========== 6. ADVERSARIAL — 3 ADA -> unapproved attacker: REJECTED
    await expect(
      (async () =>
        buildWith(provider, slots, agent, await buildSpend({
          payoutLovelace: 3_000_000n,
          payoutAddress: attacker.enterpriseAddress,
          intent: "02".repeat(32),
        })))(),
    ).rejects.toThrow();

    // =========== 7. ADVERSARIAL — 12 ADA escalated w/o guardian: REJECTED
    await expect(
      (async () =>
        buildWith(provider, slots, agent, await buildSpend({
          payoutLovelace: 12_000_000n,
          payoutAddress: vendor.enterpriseAddress,
          intent: "03".repeat(32),
        })))(),
    ).rejects.toThrow();

    // =========== 8. Spend #2 — 12 ADA WITH guardian co-sign: OK
    const intent2 = "04".repeat(32);
    const spend2Parts = await buildSpend({
      payoutLovelace: 12_000_000n,
      payoutAddress: vendor.enterpriseAddress,
      intent: intent2,
      includeGuardian: true,
    });
    const spend2Tx = await buildWith(provider, slots, agent, spend2Parts);
    const spend2Hash = await signAndSubmitMulti(agent, [guardian], spend2Tx);
    await waitForTx(provider, spend2Hash, [agent.address]);
    auditEntries.push({ intentHashHex: intent2, outflowLovelace: 12_000_000n });
    await advance(spend2Hash, 16_000_000n);
    expect(auditState.seq).toBe(2);
    expect(auditState.tipHash).toBe(
      computeAuditTipHex(computeAuditTipHex("", intent1, 4_000_000n), intent2, 12_000_000n),
    );

    // =========== 9. ADVERSARIAL — 6 ADA (16+6=22 > 20 period cap): REJECTED
    await expect(
      (async () =>
        buildWith(provider, slots, agent, await buildSpend({
          payoutLovelace: 6_000_000n,
          payoutAddress: vendor.enterpriseAddress,
          intent: "05".repeat(32),
        })))(),
    ).rejects.toThrow();

    // =========== 10. Guardian EmergencyPause — 0 delay, paused=true
    const pauseParts = emergencyPauseParts({
      script: policyScript,
      settingsUtxo: policyUtxo,
      currentDatum: policyDatum,
      currentPolicy: POLICY,
    });
    const pauseTx = await buildWith(provider, slots, admin, pauseParts);
    const pauseHash = await signAndSubmitMulti(admin, [guardian], pauseTx);
    await waitForTx(provider, pauseHash, [admin.address]);
    policyUtxo = await scriptOutputOf(provider, pauseHash, policyAddr);
    const pausedDatum = utxoDatum(policyUtxo) as { fields: [unknown, unknown, unknown] };
    const pausedPolicy = aegisPolicyFromData(pausedDatum.fields[0] as never);
    expect(pausedPolicy.paused).toBe(true);
    // Guardian could ONLY flip paused — everything else must be identical
    expect(pausedPolicy.escalationThreshold).toBe(POLICY.escalationThreshold);
    expect(pausedPolicy.guardian).toEqual(POLICY.guardian);
    expect(pausedPolicy.allowedPayees).toEqual(POLICY.allowedPayees);

    // =========== 11. ADVERSARIAL — 2 ADA spend while paused: REJECTED
    POLICY.paused = true; // the live policy is paused now
    await expect(
      (async () =>
        buildWith(provider, slots, agent, await buildSpend({
          payoutLovelace: 2_000_000n,
          payoutAddress: vendor.enterpriseAddress,
          intent: "06".repeat(32),
        })))(),
    ).rejects.toThrow();

    // =========== 12. Close wallet — burn NFT, deregister spenders
    const closeTx = await buildWith(provider, slots, admin, [
      walletCloseParts({
        script: walletScript,
        walletTokenName: WALLET_TOKEN_NAME,
        walletUtxo,
        admin: { kind: "key", hash: admin.keyHash },
      }),
      deregisterSpenderRef(guardScript, scriptStore.guard),
      deregisterSpenderRef(auditScript, scriptStore.audit),
      deregisterSpenderRef(periodScript, scriptStore.periodLimit),
      deregisterSpenderRef(feeScript, scriptStore.feeCap),
    ]);
    const closeHash = await signAndSubmit(admin, closeTx);
    await waitForTx(provider, closeHash);
    const outs = await provider.fetchUTxOs(closeHash);
    expect(outs.some((u) => u.output.address === walletAddr)).toBe(false);
  }, 600_000);
});
