/**
 * AegisVault Preprod deployment & live-proof runner.
 *
 *   npm run deploy:preprod            # deploy + proofs, write ../deployment/preprod.json
 *   npm run deploy:preprod -- --dry-run   # env/connectivity check + script hashes only
 *
 * Reads the standard env seam via loadEnv(): DEMETER_API_KEY (preferred),
 * BLOCKFROST_API_KEY, or KOIOS_API_KEY for the provider, and MNEMONIC for the
 * deployer. One funded wallet is enough: admin pays every fee while agent,
 * guardian, and vendor are deterministic sub-accounts (account indices 1–3)
 * of the same mnemonic, or separate AGENT_MNEMONIC / GUARDIAN_MNEMONIC /
 * VENDOR_MNEMONIC when provided. Only key hashes and tx hashes land in
 * deployment/preprod.json — never keys.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  type Data,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  deserializeDatum,
  type IEvaluator,
  type IFetcher,
  MeshWallet,
  mint,
  mConStr0,
  output,
  type PartsInput,
  pubKeyAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  serializeRewardAddress,
  SLOT_CONFIG_NETWORK,
  spend,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  authorizationParts,
  feeCapScript,
  launchParts,
  lockParts,
  lovelaceSpendingPeriodLimitScript,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  smartWalletScript,
  spendingPeriodStateToData,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
  type WalletDatum,
  walletConfigToData,
  walletDatumToData,
  type WalletParams,
} from "@contracts-library/meshjs";
import { blake2b } from "@noble/hashes/blake2b.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import {
  aegisPolicyToData,
  auditStateFromData,
  auditStateToData,
  computeAuditTipHex,
} from "./datum.js";
import { hasBundledBlueprint } from "./blueprint.js";
import {
  createProvider,
  loadEnv,
  type AegisEnv,
  type ChainProvider,
} from "./node.js";
import {
  aegisSpendParts,
  claimVestingIntoVaultParts,
  emergencyPauseParts,
  registerSpenderRef,
} from "./parts.js";
import {
  aegisAuditSpenderScript,
  aegisGuardSpenderScript,
  aegisPolicySettingsScript,
} from "./scripts.js";
import type { AegisPolicy, AuditState } from "./types.js";

const DRY_RUN = process.argv.includes("--dry-run");

const NETWORK_ID = 0;
const WALLET_TOKEN_NAME = "4145474953"; // hex "AEGIS"
const PERIOD_INTERVAL_MS = 3_600_000;
const PERIOD_CAP = 20_000_000n;
const FEE_CAP = 5_000_000; // a 5-script spend legitimately costs ~2.3 ADA
const LIFETIME_CAP = 50_000_000n;
const ESCALATION = 10_000_000n;
const VESTING_AMOUNT = 30_000_000n;

/** Slot clock resolved from CARDANO_NETWORK via Mesh's official configs. */
let SLOT_CONFIG = SLOT_CONFIG_NETWORK.preprod;

const DEPLOYMENT_PATH = resolve("../deployment/preprod.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Account {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  enterpriseAddress: string;
}

async function account(
  provider: ChainProvider,
  words: string[],
  accountIndex: number,
): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
    accountIndex,
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return {
    wallet,
    address,
    keyHash: pubKeyHash,
    enterpriseAddress: serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID),
  };
}

function mnemonicOf(name: string, fallback: string[]): string[] {
  const raw = (process.env[`${name}_MNEMONIC`] ?? "").trim();
  return raw ? raw.split(/\s+/) : fallback;
}

const lovelaceOf = (u: UTxO): bigint =>
  BigInt(u.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");

/** Cardano PlutusData JSON form produced by `deserializeDatum`. */
type Pd =
  | { int: bigint }
  | { bytes: string }
  | { list: Pd[] }
  | { map: { k: Pd; v: Pd }[] }
  | { constructor: bigint; fields: Pd[] };

function pdToData(pd: Pd): Data {
  if ("int" in pd) return pd.int;
  if ("bytes" in pd) return pd.bytes;
  if ("list" in pd) return pd.list.map(pdToData);
  if ("map" in pd) {
    return new Map(pd.map.map((e) => [pdToData(e.k), pdToData(e.v)])) as unknown as Data;
  }
  return { alternative: Number(pd.constructor), fields: pd.fields.map(pdToData) } as Data;
}

const utxoDatum = (u: UTxO): Data =>
  pdToData(deserializeDatum(u.output.plutusData!) as unknown as Pd);

/** Extract the spenders map `{scriptHash -> data}` from a WalletDatum. */
function spendersOf(d: Data): Map<string, Data> {
  const constr = d as { alternative: number; fields: Data[] };
  const m = constr.fields[0] as unknown as Map<unknown, Data>;
  const out = new Map<string, Data>();
  for (const [k, v] of m.entries()) out.set(String(k), v);
  return out;
}

/** Retry transient provider failures (Demeter replicas lag behind each other). */
async function withRetry<T>(fn: () => Promise<T>, tries = 4, delayMs = 5_000): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i < tries - 1) await sleep(delayMs * (i + 1));
    }
  }
  throw last;
}

/** Wait until the tx's outputs are visible, then return them (avoids a racy re-fetch). */
async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  timeoutMs = 600_000,
): Promise<UTxO[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const outs = await provider.fetchUTxOs(txHash);
      if (outs.length > 0) {
        await sleep(8_000); // let replicas/index settle before dependent txs
        return outs;
      }
    } catch {
      // not indexed yet
    }
    await sleep(15_000);
  }
  throw new Error(`tx ${txHash} not on-chain within ${timeoutMs}ms`);
}

function scriptOutputOf(outs: UTxO[], txHash: string, scriptAddress: string): UTxO {
  const found = outs.find((u) => u.output.address === scriptAddress);
  if (!found) throw new Error(`no script output at ${scriptAddress} in ${txHash}`);
  return found;
}

let costModels: Promise<[number[], number[], number[]]> | null = null;
function fetchCostModels(provider: ChainProvider): Promise<[number[], number[], number[]]> {
  costModels ??= (async () => {
    try {
      const data = (await (provider as { get?: (p: string) => Promise<unknown> })
        .get?.("epochs/latest/parameters")) as {
        cost_models_raw?: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
        cost_models?: Record<string, Record<string, number>>;
      } | undefined;
      const raw = data?.cost_models_raw;
      if (raw?.PlutusV1 && raw.PlutusV2 && raw.PlutusV3) {
        return [raw.PlutusV1, raw.PlutusV2, raw.PlutusV3];
      }
      const models = data?.cost_models;
      if (models?.PlutusV1 && models.PlutusV2 && models.PlutusV3) {
        const toList = (m: Record<string, number>) =>
          Object.entries(m)
            .sort(([a], [b]) => Number(a) - Number(b))
            .map(([, v]) => v);
        return [toList(models.PlutusV1), toList(models.PlutusV2), toList(models.PlutusV3)];
      }
    } catch {
      // fall through to Mesh's pinned defaults
    }
    return [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ];
  })();
  return costModels;
}

/** Offline Scalus evaluation: resolves inputs through the same index waitForTx
 *  already confirmed, so it never races a lagging evaluateTx backend. */
async function evaluatorFor(provider: ChainProvider): Promise<IEvaluator> {
  return new OfflineEvaluatorScalus(
    provider as unknown as IFetcher,
    "testnet",
    SLOT_CONFIG,
    await fetchCostModels(provider),
  );
}

async function main() {
  const envRes = loadEnv();
  if (!envRes.ok) {
    console.error("✗ Missing env: " + envRes.missing.join(", "));
    console.error("  See off-chain/.env.example — Demeter key preferred.");
    process.exit(1);
  }
  const env: AegisEnv = envRes.env;
  if (env.provider.kind === "yaci") {
    console.error("✗ INDEXER_URL points at a local devnet; deploy-preprod targets public testnets. Clear it or unset it first.");
    process.exit(1);
  }
  if (env.network !== "preprod" && env.network !== "preview") {
    console.error(`✗ CARDANO_NETWORK=${env.network}: deploy-preprod only supports testnets.`);
    process.exit(1);
  }
  SLOT_CONFIG = SLOT_CONFIG_NETWORK[env.network];
  if (!hasBundledBlueprint()) {
    console.error("✗ No bundled blueprint — run `just build` first.");
    process.exit(1);
  }

  const provider = createProvider(env.provider);
  const providerLabel = env.provider.kind;

  console.log(`⬡ AegisVault deploy → ${env.network} via ${providerLabel}${DRY_RUN ? " (DRY RUN)" : ""}`);

  // Connectivity check (works on every IFetcher).
  try {
    await provider.fetchProtocolParameters();
  } catch (err) {
    const msg = err instanceof Error ? err.message : JSON.stringify(err ?? "request failed");
    console.error(`✗ provider unreachable: ${msg}`);
    process.exit(1);
  }

  const admin = await account(provider, env.mnemonic, 0);
  const agent = await account(provider, mnemonicOf("AGENT", env.mnemonic), 1);
  const guardian = await account(provider, mnemonicOf("GUARDIAN", env.mnemonic), 2);
  const vendor = await account(provider, mnemonicOf("VENDOR", env.mnemonic), 3);
  console.log(`  admin    ${admin.address}`);
  console.log(`  agent    ${agent.enterpriseAddress} (${agent.keyHash})`);
  console.log(`  guardian ${guardian.enterpriseAddress} (${guardian.keyHash})`);
  console.log(`  vendor   ${vendor.enterpriseAddress} (${vendor.keyHash})`);

  const utxos = await admin.wallet.getUtxos();
  const balance = utxos.reduce((a, u) => a + lovelaceOf(u), 0n);
  console.log(`  admin balance: ${Number(balance) / 1e6} tADA across ${utxos.length} UTxOs`);

  const builder = async () =>
    new TxBuilder({
      network: env.network,
      provider: provider as unknown as IFetcher,
      evaluator: await evaluatorFor(provider),
    } as ConstructorParameters<typeof TxBuilder>[0]);

  const buildWith = async (payer: Account, parts: PartsInput, spendUtxos?: UTxO[]) => {
    const payerUtxos = spendUtxos ?? (await payer.wallet.getUtxos());
    const { tx } = await withRetry(() =>
      builder().then((b) =>
        b.build(parts, {
          payer: { changeAddress: payer.address, utxos: payerUtxos },
        }),
      ),
    );
    return tx;
  };

  const submitMulti = async (primary: Account, coSigners: Account[], tx: string) => {
    let signed = await primary.wallet.signTx(tx, true);
    for (const c of coSigners) signed = await c.wallet.signTx(signed, true);
    return withRetry(() => primary.wallet.submitTx(signed));
  };

  if (DRY_RUN) {
    console.log("  all script addresses are parameterized by 3 dedicated seed UTxOs created at run time");
    console.log("✓ dry run ok — env valid, provider reachable, wallets derived");
    return;
  }

  // -------------------------------------------------- 0. seed fan-out
  // Three dedicated 5 tADA one-shot seeds drive the three launches. They MUST
  // be small: the script-store txs exclude the wallet seed, so a big seed
  // would lock most of the balance out of the store transactions.
  console.log("▸ 0/9 fan-out: creating 3 dedicated seed UTxOs");
  const fanTx = await buildWith(admin, [0, 1, 2].map((i) =>
    output({ label: `seed_${i}`, address: admin.address, value: { lovelace: 5_000_000n } }),
  ));
  const fanHash = await admin.wallet.submitTx(await admin.wallet.signTx(fanTx, true));
  const fanOuts = await waitForTx(provider, fanHash);
  const seeds = fanOuts
    .filter((u) => u.output.address === admin.address && lovelaceOf(u) === 5_000_000n)
    .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
  if (seeds.length < 3) throw new Error(`seed fan-out produced ${seeds.length} outputs, expected 3`);
  const [settingsSeed, policySeed, walletSeed] = seeds;

  const proofTxs: Record<string, string | string[]> = {};
  const auditEntries: { seq: number; intentLabel: string; intentHashHex: string; outflowLovelace: string; txHash: string; tipHash: string }[] = [];

  // -------------------------------------------------- 1. WalletConfig settings
  console.log("▸ 1/9 launching WalletConfig settings");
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
  const cfgLaunchTx = await buildWith(admin, launchParts({
    script: walletConfigScript,
    seedUtxo: settingsSeed,
    datum: {
      current: walletConfigToData({ members: [admin.keyHash, agent.keyHash], threshold: 1 }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: admin.keyHash },
    minUtxoLovelace: 4_000_000n,
  }));
  const cfgHash = await submitMulti(admin, [], cfgLaunchTx);
  proofTxs.launchConfig = cfgHash;
  console.log(`  ✓ ${cfgHash}`);
  const cfgUtxo = scriptOutputOf(await waitForTx(provider, cfgHash), cfgHash, walletConfigAddr);

  // -------------------------------------------------- 2. aegis_policy_settings
  console.log("▸ 2/9 launching aegis_policy_settings");
  const POLICY: AegisPolicy = {
    paused: false,
    escalationThreshold: ESCALATION,
    guardian: { kind: "key", hash: guardian.keyHash },
    allowedPayees: [{ kind: "key", hash: vendor.keyHash }],
  };
  const policyParams: SettingsParams = { ...settingsParams, seedUtxo: policySeed.input };
  const policyScript = aegisPolicySettingsScript(policyParams);
  const policyPolicy = resolveScriptHash(policyScript.code, policyScript.version);
  const policyAddr = serializePlutusScript(policyScript, undefined, NETWORK_ID).address;
  const polLaunchTx = await buildWith(admin, launchParts({
    script: policyScript,
    seedUtxo: policySeed,
    datum: { current: aegisPolicyToData(POLICY), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: admin.keyHash },
    minUtxoLovelace: 4_000_000n,
  }));
  const polHash = await submitMulti(admin, [], polLaunchTx);
  proofTxs.launchPolicy = polHash;
  console.log(`  ✓ ${polHash}`);
  let policyUtxo = scriptOutputOf(await waitForTx(provider, polHash), polHash, policyAddr);

  // -------------------------------------------------- 3. spenders + ref store
  console.log("▸ 3/9 deploying 4 spender reference scripts (CIP-33)");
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

  const scripts = {
    guard: aegisGuardSpenderScript({
      wallet: walletCred, walletTokenName: WALLET_TOKEN_NAME,
      policySettingsPolicy: policyPolicy, policySettingsTokenName: SETTINGS_TOKEN_NAME,
    }),
    audit: aegisAuditSpenderScript({ wallet: walletCred, walletTokenName: WALLET_TOKEN_NAME, lifetimeCap: LIFETIME_CAP }),
    periodLimit: lovelaceSpendingPeriodLimitScript({
      wallet: walletCred, walletTokenName: WALLET_TOKEN_NAME,
      interval: PERIOD_INTERVAL_MS, maxSpend: Number(PERIOD_CAP),
    }),
    feeCap: feeCapScript({ wallet: walletCred, walletTokenName: WALLET_TOKEN_NAME, maxFee: FEE_CAP }),
  };
  const hashes = Object.fromEntries(
    Object.entries(scripts).map(([k, s]) => [k, resolveScriptHash(s.code, s.version)]),
  );
  const stakeAddrOf = (h: string) => serializeRewardAddress(h, true, NETWORK_ID) as string;

  const scriptStore: Record<string, UTxO> = {};
  const storeHashes: string[] = [];
  for (const group of [["guard", "audit"], ["periodLimit", "feeCap"]] as const) {
    const storeInputs = (await admin.wallet.getUtxos()).filter(
      (u) => !(u.input.txHash === walletSeed.input.txHash && u.input.outputIndex === walletSeed.input.outputIndex),
    );
    const storeTx = await buildWith(admin, group.map((k) =>
      output({ label: `store_${k}`, address: admin.address, value: { lovelace: 20_000_000n }, scriptRef: scripts[k] }),
    ), storeInputs);
    const storeHash = await submitMulti(admin, [], storeTx);
    storeHashes.push(storeHash);
    console.log(`  ✓ store ${group.join("+")}: ${storeHash}`);
    const refs = (await waitForTx(provider, storeHash))
      .filter((u) => u.output.scriptRef)
      .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
    group.forEach((k, i) => { scriptStore[k] = refs[i]; });
  }
  proofTxs.deployRefScripts = storeHashes;

  // -------------------------------------------------- 4. smart_wallet mint
  console.log("▸ 4/9 minting smart_wallet, registering spenders");
  const GENESIS: AuditState = { seq: 0, tipHash: "", totalSpent: 0n, lastIntentHash: "" };
  const walletDatum: WalletDatum = {
    spenders: [
      { scriptHash: hashes.guard, data: 0 },
      { scriptHash: hashes.audit, data: auditStateToData(GENESIS) },
      { scriptHash: hashes.periodLimit, data: spendingPeriodStateToData({ period: 0, accSpend: 0 }) },
      { scriptHash: hashes.feeCap, data: 0 },
    ],
    depositors: [],
  };
  const mintTx = await buildWith(admin, [
    authorizationParts({ kind: "key", hash: admin.keyHash }, undefined),
    registerSpenderRef(scripts.guard, scriptStore.guard),
    registerSpenderRef(scripts.audit, scriptStore.audit),
    registerSpenderRef(scripts.periodLimit, scriptStore.periodLimit),
    registerSpenderRef(scripts.feeCap, scriptStore.feeCap),
    mint.plutus({
      script: walletScript,
      redeemer: { data: (tx: { output: (l: string) => number }) => mConStr0([tx.output("wallet")]) },
      assets: { [WALLET_TOKEN_NAME]: 1n },
    }),
    spend.pubKey({ utxo: walletSeed }),
    output({
      label: "wallet",
      address: walletAddr,
      value: { lovelace: 3_000_000n, [walletPolicy + WALLET_TOKEN_NAME]: 1n },
      datum: { type: "inline", data: walletDatumToData(walletDatum) },
    }),
  ]);
  const mintHash = await submitMulti(admin, [], mintTx);
  proofTxs.mintVault = mintHash;
  console.log(`  ✓ ${mintHash}`);
  let walletUtxo = scriptOutputOf(await waitForTx(provider, mintHash), mintHash, walletAddr);

  // -------------------------------------------------- 5. vesting lock + atomic claim
  console.log("▸ 5/9 locking 30 tADA vesting + atomic claim into vault");
  const nowMs = Date.now();
  const vestingDatum: VestingDatum = {
    beneficiary: { kind: "key", hash: agent.keyHash },
    locker: { kind: "key", hash: admin.keyHash },
    vesting: [{ policyId: "", assetName: "", total: VESTING_AMOUNT }],
    startTime: nowMs - 120_000,
    endTime: nowMs - 60_000, // fully vested
    recoveryTime: nowMs + 86_400_000,
  };
  const lockTx = await buildWith(admin, lockParts({ datum: vestingDatum }));
  const lockHash = await submitMulti(admin, [], lockTx);
  proofTxs.lockVesting = lockHash;
  console.log(`  ✓ lock ${lockHash}`);
  const vestingUtxo = scriptOutputOf(await waitForTx(provider, lockHash), lockHash, vestingScriptAddress(NETWORK_ID));

  const claimTx = await buildWith(admin, claimVestingIntoVaultParts({
    vestingUtxo,
    vestingDatum,
    walletScript,
    walletUtxo,
    walletDatum,
    validFrom: nowMs - 30_000,
  }));
  const claimHash = await submitMulti(admin, [agent], claimTx);
  proofTxs.atomicClaimIntoVault = claimHash;
  console.log(`  ✓ atomic claim ${claimHash}`);
  walletUtxo = scriptOutputOf(await waitForTx(provider, claimHash), claimHash, walletAddr);

  // -------------------------------------------------- spend helper
  let auditState = GENESIS;
  let periodState = { period: 0, accSpend: 0 };

  const spendParts = async (payout: bigint, payee: string, intentLabel: string, withGuardian = false) => {
    const slot = Math.floor((Date.now() - SLOT_CONFIG.zeroTime) / SLOT_CONFIG.slotLength) + SLOT_CONFIG.zeroSlot;
    const at = (s: number) => SLOT_CONFIG.zeroTime + (s - SLOT_CONFIG.zeroSlot) * SLOT_CONFIG.slotLength;
    const intentHashHex = bytesToHex(blake2b(Buffer.from(intentLabel, "utf8"), { dkLen: 32 }));
    const parts = await aegisSpendParts({
      script: walletScript,
      walletUtxo,
      settingsUtxo: cfgUtxo,
      policySettingsUtxo: policyUtxo,
      policy: POLICY,
      datum: walletDatum,
      scripts,
      periodState,
      periodIntervalMs: PERIOD_INTERVAL_MS,
      auditState,
      intentHashHex,
      payoutAddress: payee,
      payoutAmount: [{ unit: "lovelace", quantity: payout.toString() }],
      signers: [agent.keyHash],
      scriptStore,
      guardianKeyHash: withGuardian ? guardian.keyHash : undefined,
      validFrom: at(slot),
      validUntil: at(slot + 120),
      slotConfig: SLOT_CONFIG,
    });
    return { parts, intentHashHex };
  };

  const advance = async (txHash: string) => {
    walletUtxo = scriptOutputOf(await waitForTx(provider, txHash), txHash, walletAddr);
    const spenders = spendersOf(utxoDatum(walletUtxo));
    auditState = auditStateFromData(spenders.get(hashes.audit)!);
    const ps = spenders.get(hashes.periodLimit) as unknown as { fields: [bigint, bigint] };
    periodState = { period: Number(ps.fields[0]), accSpend: Number(ps.fields[1]) };
  };

  // -------------------------------------------------- 6. autonomous spend proof
  console.log("▸ 6/9 proof: autonomous agent spend (4 tADA → vendor)");
  {
    const { parts, intentHashHex } = await spendParts(4_000_000n, vendor.enterpriseAddress, "aegis:autonomous_spend");
    const tx = await buildWith(admin, parts);
    const hash = await submitMulti(admin, [agent], tx);
    proofTxs.autonomousAgentSpend = hash;
    console.log(`  ✓ ${hash}`);
    await waitForTx(provider, hash);
    await advance(hash);
    auditEntries.push({
      seq: auditState.seq, intentLabel: "aegis:autonomous_spend", intentHashHex,
      outflowLovelace: "4000000", txHash: hash, tipHash: auditState.tipHash,
    });
  }

  // -------------------------------------------------- 7. escalated spend proof
  console.log("▸ 7/9 proof: escalated spend with guardian co-sign (12 tADA)");
  {
    const { parts, intentHashHex } = await spendParts(12_000_000n, vendor.enterpriseAddress, "aegis:escalated_spend", true);
    const tx = await buildWith(admin, parts);
    const hash = await submitMulti(admin, [agent, guardian], tx);
    proofTxs.escalatedGuardianSpend = hash;
    console.log(`  ✓ ${hash}`);
    await waitForTx(provider, hash);
    await advance(hash);
    auditEntries.push({
      seq: auditState.seq, intentLabel: "aegis:escalated_spend", intentHashHex,
      outflowLovelace: "12000000", txHash: hash, tipHash: auditState.tipHash,
    });
  }

  // -------------------------------------------------- 8. emergency pause proof
  console.log("▸ 8/9 proof: guardian EmergencyPause (circuit breaker)");
  const pausedPolicy: AegisPolicy = { ...POLICY, paused: true };
  {
    const tx = await buildWith(admin, emergencyPauseParts({
      script: policyScript,
      settingsUtxo: policyUtxo,
      currentDatum: { current: aegisPolicyToData(POLICY), next: null, nextApply: null },
      currentPolicy: POLICY,
    }));
    const hash = await submitMulti(admin, [guardian], tx);
    proofTxs.emergencyPause = hash;
    console.log(`  ✓ ${hash}`);
    policyUtxo = scriptOutputOf(await waitForTx(provider, hash), hash, policyAddr);
  }

  // -------------------------------------------------- 9. propose unpause
  // Leaves the vault live and inspectable: the pause is on-chain, and an
  // unpause proposal sits pending for the admin to apply after applyDelay.
  console.log("▸ 9/9 proof: admin proposeUnpause (pending apply)");
  {
    const tx = await buildWith(admin, proposeParts({
      script: policyScript,
      settingsUtxo: policyUtxo,
      datum: { current: aegisPolicyToData(pausedPolicy), next: null, nextApply: null },
      newValue: aegisPolicyToData(POLICY),
      validFrom: Date.now(),
      proposeAuth: { kind: "key", hash: admin.keyHash },
      applyDelay: 4_000,
    }));
    const hash = await submitMulti(admin, [], tx);
    proofTxs.proposeUnpause = hash;
    console.log(`  ✓ ${hash}`);
    await waitForTx(provider, hash);
  }

  // -------------------------------------------------- record
  mkdirSync(resolve("../deployment"), { recursive: true });
  const deployment = {
    network: env.network,
    deployedAt: new Date().toISOString(),
    provider: providerLabel,
    actors: {
      admin: admin.keyHash,
      agent: agent.keyHash,
      guardian: guardian.keyHash,
      vendor: vendor.keyHash,
      vendorAddress: vendor.enterpriseAddress,
    },
    config: {
      escalationThreshold: Number(ESCALATION),
      periodIntervalMs: PERIOD_INTERVAL_MS,
      periodCap: Number(PERIOD_CAP),
      lifetimeCap: Number(LIFETIME_CAP),
      feeCap: FEE_CAP,
    },
    walletConfigSettings: {
      policyId: walletConfigPolicy,
      address: walletConfigAddr,
      seedUtxo: `${settingsSeed.input.txHash}#${settingsSeed.input.outputIndex}`,
      launchTxHash: cfgHash,
    },
    aegisPolicySettings: {
      policyId: policyPolicy,
      address: policyAddr,
      seedUtxo: `${policySeed.input.txHash}#${policySeed.input.outputIndex}`,
      launchTxHash: polHash,
      policy: {
        paused: POLICY.paused,
        escalationThreshold: Number(POLICY.escalationThreshold),
        guardian: POLICY.guardian,
        allowedPayees: POLICY.allowedPayees,
      },
    },
    smartWallet: {
      policyId: walletPolicy,
      address: walletAddr,
      seedUtxo: `${walletSeed.input.txHash}#${walletSeed.input.outputIndex}`,
      mintTxHash: mintHash,
    },
    linearVesting: {
      scriptHash: resolveScriptHash(vestingScript().code, vestingScript().version),
      address: vestingScriptAddress(NETWORK_ID),
      lockTxHash: lockHash,
      atomicClaimTxHash: claimHash,
      datum: {
        beneficiary: vestingDatum.beneficiary,
        locker: vestingDatum.locker,
        vesting: vestingDatum.vesting.map((v) => ({
          policyId: v.policyId, assetName: v.assetName, total: v.total.toString(),
        })),
        startTime: vestingDatum.startTime,
        endTime: vestingDatum.endTime,
        recoveryTime: vestingDatum.recoveryTime,
      },
    },
    spenders: {
      guard: { scriptHash: hashes.guard, stakeAddress: stakeAddrOf(hashes.guard), referenceScriptUtxo: `${scriptStore.guard.input.txHash}#${scriptStore.guard.input.outputIndex}` },
      audit: { scriptHash: hashes.audit, stakeAddress: stakeAddrOf(hashes.audit), referenceScriptUtxo: `${scriptStore.audit.input.txHash}#${scriptStore.audit.input.outputIndex}` },
      periodLimit: { scriptHash: hashes.periodLimit, stakeAddress: stakeAddrOf(hashes.periodLimit), referenceScriptUtxo: `${scriptStore.periodLimit.input.txHash}#${scriptStore.periodLimit.input.outputIndex}` },
      feeCap: { scriptHash: hashes.feeCap, stakeAddress: stakeAddrOf(hashes.feeCap), referenceScriptUtxo: `${scriptStore.feeCap.input.txHash}#${scriptStore.feeCap.input.outputIndex}` },
    },
    proofTxs,
    auditEntries,
  };
  writeFileSync(DEPLOYMENT_PATH, JSON.stringify(deployment, null, 2) + "\n");
  console.log(`\n✓ deployment recorded → ${DEPLOYMENT_PATH}`);
  console.log(`  vault ${walletAddr} remains live & inspectable on ${env.network}`);
}

main().catch((err) => {
  console.error("✗ deploy failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
