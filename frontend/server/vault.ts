/**
 * Live Preprod vault inspector: reads the deployed AegisVault UTxOs through
 * the configured Demeter/Blockfrost/Koios provider, decodes inline datums,
 * and verifies the audit hash-chain against deployment/preprod.json.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  type Data,
  type UTxO,
  deserializeDatum,
} from "@meshsdk/core";
import {
  aegisPolicyFromData,
  auditStateFromData,
  replayAuditChain,
  type AuditState,
} from "aegis-vault-off-chain";
import type { ProviderConfig } from "./env.js";

const DEPLOYMENT_PATH = resolve("../deployment/preprod.json");

export interface Deployment {
  network: string;
  deployedAt: string | null;
  provider?: string;
  actors?: Record<string, string>;
  config: Record<string, number>;
  walletConfigSettings: {
    policyId: string; address: string; seedUtxo: string; launchTxHash: string;
  };
  aegisPolicySettings: {
    policyId: string; address: string; seedUtxo: string; launchTxHash: string;
    policy: unknown;
  };
  smartWallet: {
    policyId: string; address: string; seedUtxo: string; mintTxHash: string;
  };
  linearVesting: {
    scriptHash: string; address: string; lockTxHash: string;
    atomicClaimTxHash: string; datum: VestingDatumJson | null;
  };
  spenders: Record<string, { scriptHash: string; stakeAddress: string; referenceScriptUtxo: string }>;
  proofTxs: Record<string, string | string[]>;
  auditEntries: {
    seq: number; intentLabel?: string; intentHashHex: string;
    outflowLovelace: string; txHash?: string; tipHash?: string;
  }[];
}

interface VestingDatumJson {
  beneficiary: { kind: string; hash: string };
  locker: { kind: string; hash: string };
  vesting: { policyId: string; assetName: string; total: string }[];
  startTime: number;
  endTime: number;
  recoveryTime: number;
}

export function loadDeployment(): Deployment | null {
  if (!existsSync(DEPLOYMENT_PATH)) return null;
  try {
    const d = JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf-8")) as Deployment;
    return d.deployedAt ? d : null;
  } catch {
    return null;
  }
}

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
  return {
    alternative: Number(pd.constructor),
    fields: pd.fields.map(pdToData),
  } as Data;
}

function utxoDatum(u: UTxO): Data {
  const hex = u.output.plutusData;
  if (!hex) throw new Error("utxo has no inline datum");
  return pdToData(deserializeDatum(hex) as unknown as Pd);
}

const lovelaceOf = (u: UTxO): bigint =>
  BigInt(u.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");

const scan = (hash: string, net = "preprod") =>
  `https://${net === "mainnet" ? "" : "preprod."}cardanoscan.io/transaction/${hash}`;
const scanAddr = (addr: string, net = "preprod") =>
  `https://${net === "mainnet" ? "" : "preprod."}cardanoscan.io/address/${addr}`;

/** Human labels + feed categories for the recorded protocol proof transactions. */
interface TxMeta {
  label: string;
  category: "deploy" | "vesting" | "spend" | "security" | "governance";
  amountAda?: string;
}
const TX_META: Record<string, TxMeta> = {
  launchConfig: { label: "WalletConfig Settings Launch", category: "deploy" },
  launchPolicy: { label: "AegisPolicy Settings Launch", category: "deploy" },
  deployRefScripts: { label: "CIP-33 Reference Scripts Deploy", category: "deploy" },
  mintVault: { label: "Vault Mint + Spender Registration", category: "deploy" },
  lockVesting: { label: "Vesting Lock", category: "vesting", amountAda: "30" },
  atomicClaimIntoVault: { label: "Atomic Vesting→Vault Claim", category: "vesting", amountAda: "30" },
  autonomousAgentSpend: { label: "Autonomous Agent Spend → Vendor", category: "spend", amountAda: "4" },
  escalatedGuardianSpend: { label: "Escalated Guardian Spend", category: "spend", amountAda: "12" },
  emergencyPause: { label: "0-Delay Guardian EmergencyPause", category: "security" },
  proposeUnpause: { label: "Propose Unpause (timelocked)", category: "governance" },
};

interface ProofTxMeta extends TxMeta {
  key: string;
}

function proofMetaMap(deployment: Deployment): Map<string, ProofTxMeta> {
  const m = new Map<string, ProofTxMeta>();
  for (const [k, v] of Object.entries(deployment.proofTxs)) {
    for (const h of Array.isArray(v) ? v : [v]) {
      if (h) {
        const meta = TX_META[k] ?? { label: k, category: "deploy" as const };
        m.set(h, { key: k, ...meta });
      }
    }
  }
  return m;
}

/** Live chain tip via the provider's raw GET (Blockfrost-compatible APIs). */
async function chainTip(
  provider: NonNullable<ProviderConfig["provider"]>,
): Promise<{ height: number; slot: number; time: number; hash: string } | null> {
  try {
    const b = (await (
      provider as unknown as { get?: (p: string) => Promise<unknown> }
    ).get?.("blocks/latest")) as
      | { height?: number; slot?: number; time?: number; hash?: string }
      | undefined;
    if (!b?.height) return null;
    return { height: b.height, slot: Number(b.slot), time: Number(b.time), hash: String(b.hash) };
  } catch {
    return null;
  }
}

interface LiveTx {
  txHash: string;
  label: string;
  category: string;
  amountAda?: string;
  blockHeight?: number;
  blockTime?: number;
  cardanoscan: string;
}

/** Confirmed-tx block metadata is immutable — cache it forever in memory so
 *  `txs/<hash>` is fetched at most once per process. */
const txMetaCache = new Map<string, { blockHeight?: number; blockTime?: number }>();

/** Recent confirmed protocol transactions — every recorded proof hash merged
 *  with live block heights/timestamps where the index exposes them. */
async function liveTxs(
  provider: NonNullable<ProviderConfig["provider"]>,
  deployment: Deployment,
  network: string,
): Promise<LiveTx[]> {
  const metas = proofMetaMap(deployment);
  const toLive = (h: string): LiveTx => {
    const m = metas.get(h);
    return {
      txHash: h,
      label: m?.label ?? "Protocol transaction",
      category: m?.category ?? "deploy",
      amountAda: m?.amountAda,
      cardanoscan: scan(h, network),
    };
  };
  const seen = new Map<string, LiveTx>();
  try {
    const get = (provider as unknown as { get?: (p: string) => Promise<unknown> }).get;
    if (!get) throw new Error("no raw GET");
    const watch = [
      deployment.smartWallet.address,
      deployment.aegisPolicySettings.address,
      deployment.linearVesting.address,
      deployment.walletConfigSettings.address,
    ];
    for (const addr of watch) {
      const rows = (await get.call(
        provider,
        `addresses/${addr}/transactions?order=desc&count=20`,
      )) as { tx_hash: string; block_height: number; block_time: number }[];
      for (const r of rows ?? []) {
        // Only this deployment's recorded proofs — the script addresses are
        // shared across runs (seed lives in the NFT policy, not the script),
        // so foreign txs touching them are skipped.
        if (metas.has(r.tx_hash) && !seen.has(r.tx_hash)) {
          const t = toLive(r.tx_hash);
          t.blockHeight = r.block_height;
          t.blockTime = r.block_time;
          seen.set(r.tx_hash, t);
          txMetaCache.set(r.tx_hash, {
            blockHeight: r.block_height,
            blockTime: r.block_time,
          });
        }
      }
    }
  } catch {
    // fall through — merge the recorded proofs below
  }
  // Guarantee every recorded protocol tx appears even if the index lags.
  for (const h of metas.keys()) {
    if (!seen.has(h)) seen.set(h, toLive(h));
  }
  // Backfill block info for proofs that don't touch a watched address
  // (e.g. the ref-script store txs live at the admin address).
  const get = (provider as unknown as { get?: (p: string) => Promise<unknown> }).get;
  if (get) {
    for (const t of seen.values()) {
      if (t.blockHeight == null) {
        const hit = txMetaCache.get(t.txHash);
        if (hit?.blockHeight != null) {
          t.blockHeight = hit.blockHeight;
          t.blockTime = hit.blockTime;
          continue;
        }
        try {
          const info = (await get.call(provider, `txs/${t.txHash}`)) as {
            block_height?: number;
            block_time?: number;
          };
          if (info?.block_height != null) t.blockHeight = info.block_height;
          if (info?.block_time != null) t.blockTime = info.block_time;
          txMetaCache.set(t.txHash, {
            blockHeight: info?.block_height ?? undefined,
            blockTime: info?.block_time ?? undefined,
          });
        } catch {
          // leave un-timestamped
        }
      }
    }
  }
  return [...seen.values()].sort(
    (a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0),
  );
}

export async function vaultState(
  cfg: ProviderConfig,
): Promise<Record<string, unknown>> {
  const deployment = loadDeployment();
  if (!deployment) {
    return {
      deployed: false,
      message:
        "No Preprod deployment yet — run `just deploy-preprod` to deploy the vault, then refresh.",
    };
  }
  if (!cfg.provider) {
    return {
      deployed: true,
      provider: cfg.kind,
      message:
        "Deployment found but no provider key — set DEMETER_API_KEY (preferred), BLOCKFROST_API_KEY or KOIOS_API_KEY in frontend/.env, or use the in-UI provider drawer.",
      deployment,
    };
  }
  const provider = cfg.provider;
  const fetchAt = async (address: string) =>
    address ? provider.fetchAddressUTxOs(address) : [];

  const [walletUtxos, policyUtxos, configUtxos, vestingUtxos, tip, txs] = await Promise.all([
    fetchAt(deployment.smartWallet.address),
    fetchAt(deployment.aegisPolicySettings.address),
    fetchAt(deployment.walletConfigSettings.address),
    fetchAt(deployment.linearVesting.address),
    chainTip(provider),
    liveTxs(provider, deployment, cfg.network),
  ]);

  const walletUtxo = walletUtxos.find((u) =>
    u.output.amount.some((a) => a.unit === deployment.smartWallet.policyId + "4145474953"),
  ) ?? walletUtxos[0];
  const policyUtxo = policyUtxos[0];
  const configUtxo = configUtxos[0];
  const vestingUtxo = vestingUtxos[0];

  // Decode the wallet datum's spenders map → per-script state.
  let auditState: AuditState | null = null;
  let periodState: { period: number; accSpend: number } | null = null;
  if (walletUtxo?.output.plutusData) {
    const d = utxoDatum(walletUtxo) as { fields: Data[] };
    const spenders = d.fields[0] as unknown as Map<unknown, Data>;
    const auditHash = deployment.spenders.audit?.scriptHash;
    const periodHash = deployment.spenders.periodLimit?.scriptHash;
    for (const [k, v] of spenders.entries()) {
      if (String(k) === auditHash) auditState = auditStateFromData(v);
      if (String(k) === periodHash) {
        const ps = v as unknown as { fields: [bigint, bigint] };
        periodState = { period: Number(ps.fields[0]), accSpend: Number(ps.fields[1]) };
      }
    }
  }

  // Decode the live policy (+ any pending timelocked proposal).
  let policy: unknown = null;
  let pendingPolicy: unknown = null;
  if (policyUtxo?.output.plutusData) {
    const d = utxoDatum(policyUtxo) as { fields: Data[] };
    policy = aegisPolicyFromData(d.fields[0]);
    try {
      const some = (x: unknown): Data | null => {
        const c = x as { alternative?: number; fields?: Data[] } | undefined;
        return c?.alternative === 0 && c.fields?.length ? c.fields[0] : null;
      };
      const nextD = some(d.fields[1]);
      const applyD = some(d.fields[2]);
      if (nextD != null) {
        pendingPolicy = {
          next: aegisPolicyFromData(nextD),
          nextApply: applyD != null ? Number(applyD) : null,
        };
      }
    } catch {
      // unfamiliar datum shape — omit the proposal field
    }
  }

  // Audit chain verification against the deployment's recorded entries.
  const entries = deployment.auditEntries.map((e) => ({
    intentHashHex: e.intentHashHex,
    outflowLovelace: BigInt(e.outflowLovelace),
  }));
  const genesis: AuditState = { seq: 0, tipHash: "", totalSpent: 0n, lastIntentHash: "" };
  const replayed = replayAuditChain(genesis, entries);
  const chainOk =
    auditState != null &&
    replayed.seq === auditState.seq &&
    replayed.tipHash === auditState.tipHash &&
    replayed.totalSpent === auditState.totalSpent;

  // Vesting runway.
  const vd = deployment.linearVesting.datum;
  const now = Date.now();
  let vesting: Record<string, unknown> | null = null;
  if (vd) {
    const totalLovelace = vd.vesting.find((a) => a.policyId === "")?.total ?? "0";
    const span = Math.max(1, vd.endTime - vd.startTime);
    const frac = Math.min(1, Math.max(0, (now - vd.startTime) / span));
    const vested = (BigInt(totalLovelace) * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
    vesting = {
      totalLovelace,
      vestedLovelace: vested.toString(),
      lockedLovelace: (BigInt(totalLovelace) - vested).toString(),
      fraction: frac,
      startTime: vd.startTime,
      endTime: vd.endTime,
      liveUtxoLovelace: vestingUtxo ? lovelaceOf(vestingUtxo).toString() : null,
    };
  }

  // The full deployed-contracts registry for the UI matrix.
  const contracts = [
    {
      name: "smart_wallet (NFT vault)",
      role: "treasury UTxO",
      address: deployment.smartWallet.address,
      policyId: deployment.smartWallet.policyId,
      cardanoscan: scanAddr(deployment.smartWallet.address, cfg.network),
    },
    {
      name: "wallet_config settings",
      role: "member/threshold policy",
      address: deployment.walletConfigSettings.address,
      policyId: deployment.walletConfigSettings.policyId,
      cardanoscan: scanAddr(deployment.walletConfigSettings.address, cfg.network),
    },
    {
      name: "aegis_policy_settings",
      role: "circuit breaker + guardrails",
      address: deployment.aegisPolicySettings.address,
      policyId: deployment.aegisPolicySettings.policyId,
      cardanoscan: scanAddr(deployment.aegisPolicySettings.address, cfg.network),
    },
    {
      name: "linear_vesting",
      role: "timelocked treasury funding",
      address: deployment.linearVesting.address,
      scriptHash: deployment.linearVesting.scriptHash,
      cardanoscan: scanAddr(deployment.linearVesting.address, cfg.network),
    },
    ...Object.entries(deployment.spenders).map(([k, s]) => ({
      name: `${k} spender (withdraw-0)`,
      role: "CIP-33 reference script",
      stakeAddress: s.stakeAddress,
      scriptHash: s.scriptHash,
      refUtxo: s.referenceScriptUtxo,
      cardanoscan: `https://${cfg.network === "mainnet" ? "" : "preprod."}cardanoscan.io/stakeAddress/${s.stakeAddress}`,
    })),
  ];

  return {
    deployed: true,
    provider: cfg.kind,
    network: cfg.network,
    config: deployment.config,
    actors: deployment.actors,
    contracts,
    pendingPolicy,
    autonomousProofTx: deployment.proofTxs.autonomousAgentSpend ?? null,
    chainTip: tip,
    syncedAt: new Date().toISOString(),
    liveTxs: txs,
    wallet: walletUtxo
      ? {
          address: deployment.smartWallet.address,
          balanceLovelace: lovelaceOf(walletUtxo).toString(),
          cardanoscan: scanAddr(deployment.smartWallet.address, cfg.network),
        }
      : null,
    auditState,
    periodState,
    policy,
    auditEntries: deployment.auditEntries,
    auditChain: { entries: entries.length, replayed, onChain: auditState, verified: chainOk },
    vesting,
    configUtxo: configUtxo ? { txHash: configUtxo.input.txHash, cardanoscan: scan(configUtxo.input.txHash, cfg.network) } : null,
    policyUtxo: policyUtxo ? { txHash: policyUtxo.input.txHash, cardanoscan: scan(policyUtxo.input.txHash, cfg.network) } : null,
    proofTxs: Object.fromEntries(
      Object.entries(deployment.proofTxs).map(([k, v]) => [
        k,
        Array.isArray(v) ? v.map((h) => scan(h, cfg.network)) : v ? scan(v, cfg.network) : null,
      ]),
    ),
    spenders: deployment.spenders,
  };
}

/* ==================== default-provider SWR cache =========================
 * The site polls every 15s; the provider round-trip (chain tip + 4 watched
 * addresses + UTxO set) is the expensive part. Serve the last good snapshot
 * in <5ms and refresh asynchronously once it is ~12s stale. Custom
 * X-Provider-* requests bypass this entirely (handled in index.ts). */

const SWR_MS = 12_000;
let swrData: Record<string, unknown> | null = null;
let swrAt = 0;
let swrInflight: Promise<Record<string, unknown>> | null = null;

async function refreshSwr(cfg: ProviderConfig): Promise<Record<string, unknown>> {
  const data = await vaultState(cfg);
  swrData = data;
  swrAt = Date.now();
  return data;
}

export async function vaultStateCached(
  cfg: ProviderConfig,
  fresh = false,
): Promise<Record<string, unknown>> {
  if (fresh || !swrData) {
    // Cold or explicit refresh — wait for the real state, then cache it.
    swrInflight = swrInflight ?? refreshSwr(cfg).finally(() => {
      swrInflight = null;
    });
    return swrInflight;
  }
  if (Date.now() - swrAt > SWR_MS) {
    // Stale — kick a background refresh, serve the snapshot immediately.
    swrInflight = swrInflight ?? refreshSwr(cfg).finally(() => {
      swrInflight = null;
    });
    void swrInflight.catch(() => {});
  }
  return swrData;
}

/** Pre-warm once at startup and keep the snapshot fresh in the background. */
export function warmVaultCache(cfg: ProviderConfig): void {
  void refreshSwr(cfg).catch(() => {});
  const t = setInterval(() => {
    void refreshSwr(cfg).catch(() => {});
  }, 15_000);
  t.unref();
}
