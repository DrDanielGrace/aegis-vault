/**
 * Unsigned-transaction builder for CIP-30 browser wallets. The UI sends the
 * wallet's address; the server resolves its UTxOs through the configured
 * provider, builds a real unsigned transaction for the deployed vault, and
 * returns CBOR the browser wallet signs and submits itself.
 */
import {
  type Data,
  type IFetcher,
  type PartEntry,
  type UTxO,
  TxBuilder,
  collateral,
  deserializeDatum,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  feeCapScript,
  lovelaceSpendingPeriodLimitScript,
  settingsScript,
  smartWalletScript,
  walletDepositParts,
  type SettingsParams,
  type SpendingPeriodState,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  aegisAuditSpenderScript,
  aegisGuardSpenderScript,
  aegisPolicyFromData,
  aegisPolicySettingsScript,
  aegisSpendParts,
  auditStateFromData,
  claimVestingIntoVaultParts,
  credentialFromData,
  emergencyPauseParts,
  type AegisPolicy,
  type AuditState,
} from "aegis-vault-off-chain";
import type { ProviderConfig } from "./env.js";
import { loadDeployment, type Deployment } from "./vault.js";
import { SLOT_CONFIG } from "./preprod.js";

const NETWORK_ID = 0;
const WALLET_TOKEN_NAME = "4145474953";
const SETTINGS_TOKEN_NAME = "73657474696e6773";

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

const datumOf = (u: UTxO): Data =>
  pdToData(deserializeDatum(u.output.plutusData!) as unknown as Pd);

/** Decode a live `linear_vesting` inline datum (Constr 0 layout per the lib). */
function vestingDatumFromData(d: Data): import("@contracts-library/meshjs").VestingDatum {
  const f = (d as { fields: Data[] }).fields;
  return {
    beneficiary: credentialFromData(f[0]),
    locker: credentialFromData(f[1]),
    vesting: (f[2] as unknown as Data[]).map((a) => {
      const af = (a as { fields: Data[] }).fields;
      return {
        policyId: af[0] as string,
        assetName: af[1] as string,
        total: BigInt(af[2] as bigint),
      };
    }),
    startTime: Number(f[3]),
    endTime: Number(f[4]),
    recoveryTime: Number(f[5]),
  };
}

interface DeployedScripts {
  policyScript: ReturnType<typeof aegisPolicySettingsScript>;
  walletScript: ReturnType<typeof smartWalletScript>;
  guard: ReturnType<typeof aegisGuardSpenderScript>;
  audit: ReturnType<typeof aegisAuditSpenderScript>;
  periodLimit: ReturnType<typeof lovelaceSpendingPeriodLimitScript>;
  feeCap: ReturnType<typeof feeCapScript>;
}

/** Rebuild every parameterized script exactly as `deploy-preprod` created it. */
export function scriptsFromDeployment(d: Deployment): DeployedScripts | null {
  const actors = (d as { actors?: Record<string, string> }).actors;
  if (!actors?.admin) return null;
  const seed = (ref: string) => {
    const [txHash, ix] = ref.split("#");
    return { txHash, outputIndex: Number(ix) };
  };
  const cfg = (d.config ?? {}) as Record<string, number>;
  const settingsParams: SettingsParams = {
    seedUtxo: seed(d.walletConfigSettings.seedUtxo),
    proposeAuth: { kind: "key", hash: actors.admin },
    applyAuth: { kind: "key", hash: actors.admin },
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const policyParams: SettingsParams = {
    ...settingsParams,
    seedUtxo: seed(d.aegisPolicySettings.seedUtxo),
  };
  const walletParams: WalletParams = {
    seedUtxo: seed(d.smartWallet.seedUtxo),
    settingsPolicy: d.walletConfigSettings.policyId,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: { kind: "key", hash: actors.admin },
  };
  const walletScript = smartWalletScript(walletParams);
  const walletCred = { kind: "script" as const, hash: d.smartWallet.policyId };
  return {
    policyScript: aegisPolicySettingsScript(policyParams),
    walletScript,
    guard: aegisGuardSpenderScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      policySettingsPolicy: d.aegisPolicySettings.policyId,
      policySettingsTokenName: SETTINGS_TOKEN_NAME,
    }),
    audit: aegisAuditSpenderScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      lifetimeCap: BigInt(cfg.lifetimeCap ?? LIFETIME_CAP_N),
    }),
    periodLimit: lovelaceSpendingPeriodLimitScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      interval: cfg.periodIntervalMs ?? PERIOD_INTERVAL,
      maxSpend: cfg.periodCap ?? PERIOD_CAP_N,
    }),
    feeCap: feeCapScript({
      wallet: walletCred,
      walletTokenName: WALLET_TOKEN_NAME,
      maxFee: cfg.feeCap ?? FEE_CAP_N,
    }),
  };
}

const LIFETIME_CAP_N = 50_000_000;
const PERIOD_INTERVAL = 3_600_000;
const PERIOD_CAP_N = 20_000_000;
const FEE_CAP_N = 5_000_000;

export interface TxBuildRequest {
  action: "deposit" | "spend" | "emergencyPause" | "atomicVestingClaim";
  walletAddress: string;
  depositLovelace?: string;
  payoutAddress?: string;
  payoutLovelace?: string;
  intentHashHex?: string;
}

export async function buildUnsigned(
  cfg: ProviderConfig,
  req: TxBuildRequest,
): Promise<Record<string, unknown>> {
  const d = loadDeployment();
  if (!d) return { error: "no Preprod deployment — run `just deploy-preprod` first" };
  if (!cfg.provider) return { error: "no provider configured (Demeter/Blockfrost/Koios)" };
  const scripts = scriptsFromDeployment(d);
  if (!scripts) return { error: "deployment record missing actors — redeploy" };
  const provider = cfg.provider;

  const fetchAt = (a: string) => (a ? provider.fetchAddressUTxOs(a) : Promise.resolve([]));
  const [walletUtxos, policyUtxos, configUtxos, vestingUtxos, payerUtxos] =
    await Promise.all([
      fetchAt(d.smartWallet.address),
      fetchAt(d.aegisPolicySettings.address),
      fetchAt(d.walletConfigSettings.address),
      fetchAt(d.linearVesting.address),
      fetchAt(req.walletAddress),
    ]);
  const walletUtxo =
    walletUtxos.find((u) =>
      u.output.amount.some((a) => a.unit === d.smartWallet.policyId + WALLET_TOKEN_NAME),
    ) ?? walletUtxos[0];
  const policyUtxo = policyUtxos[0];
  const configUtxo = configUtxos[0];
  const vestingUtxo = vestingUtxos[0];
  if (!walletUtxo || !policyUtxo) return { error: "vault UTxOs not found on Preprod" };
  if (!payerUtxos.length) return { error: "connected wallet holds no spendable tADA" };

  // Decode live datums.
  const walletDatumData = datumOf(walletUtxo) as { fields: Data[] };
  const spenders = walletDatumData.fields[0] as unknown as Map<unknown, Data>;
  const depositors = walletDatumData.fields[1] as unknown as Map<unknown, Data>;
  const walletDatum = {
    spenders: [...spenders.entries()].map(([k, v]) => ({ scriptHash: String(k), data: v })),
    depositors: [...depositors.entries()].map(([k, v]) => ({ scriptHash: String(k), data: v })),
  };
  const policyDatum = datumOf(policyUtxo) as { fields: Data[] };
  const policy = aegisPolicyFromData(policyDatum.fields[0]) as AegisPolicy;
  const currentSettingsDatum = {
    current: policyDatum.fields[0],
    next: (policyDatum.fields[1] as { alternative?: number }).alternative === 0
      ? (policyDatum.fields[1] as { fields: Data[] }).fields[0]
      : null,
    nextApply: (policyDatum.fields[2] as { alternative?: number }).alternative === 0
      ? Number((policyDatum.fields[2] as unknown as { fields: [bigint] }).fields[0])
      : null,
  };
  let auditState: AuditState = { seq: 0, tipHash: "", totalSpent: 0n, lastIntentHash: "" };
  let periodState: SpendingPeriodState = { period: 0, accSpend: 0 };
  for (const s of walletDatum.spenders) {
    if (s.scriptHash === d.spenders.audit?.scriptHash) auditState = auditStateFromData(s.data);
    if (s.scriptHash === d.spenders.periodLimit?.scriptHash) {
      const f = s.data as unknown as { fields: [bigint, bigint] };
      periodState = { period: Number(f.fields[0]), accSpend: Number(f.fields[1]) };
    }
  }

  // Script-store reference UTxOs from the deployment record.
  const scriptStore: Record<string, UTxO> = {};
  for (const k of ["guard", "audit", "periodLimit", "feeCap"] as const) {
    const ref = d.spenders[k]?.referenceScriptUtxo;
    if (ref) {
      const [h, i] = ref.split("#");
      const found = await provider.fetchUTxOs(h, Number(i));
      if (found[0]) scriptStore[k] = found[0];
    }
  }

  const nowMs = Date.now();
  const slot = Math.floor((nowMs - SLOT_CONFIG.zeroTime) / SLOT_CONFIG.slotLength) + SLOT_CONFIG.zeroSlot;
  const at = (s: number) => SLOT_CONFIG.zeroTime + (s - SLOT_CONFIG.zeroSlot) * SLOT_CONFIG.slotLength;
  const validFrom = at(slot);
  const validUntil = at(slot + 120);

  const payer = { changeAddress: req.walletAddress, utxos: payerUtxos };
  // Any small wallet UTxO can serve as collateral for the script tx.
  const collateralUtxo = [...payerUtxos].sort(
    (a, b) => Number(lovelace(a) - lovelace(b)),
  )[0];

  let parts: PartEntry[];
  switch (req.action) {
    case "deposit": {
      const amount = BigInt(req.depositLovelace ?? "2000000");
      parts = [
        walletDepositParts({
          script: scripts.walletScript,
          walletUtxo,
          datum: walletDatum,
          deposit: [{ unit: "lovelace", quantity: amount.toString() }],
        }),
        collateral({ utxo: collateralUtxo }),
      ];
      break;
    }
    case "spend": {
      if (!req.payoutAddress || !req.payoutLovelace || !req.intentHashHex) {
        return { error: "spend needs payoutAddress, payoutLovelace, intentHashHex" };
      }
      const payerHash = (await import("@meshsdk/core")).deserializeAddress(req.walletAddress).pubKeyHash;
      parts = [
        aegisSpendParts({
          script: scripts.walletScript,
          walletUtxo,
          settingsUtxo: configUtxo!,
          policySettingsUtxo: policyUtxo,
          policy,
          datum: walletDatum,
          scripts: {
            guard: scripts.guard,
            audit: scripts.audit,
            periodLimit: scripts.periodLimit,
            feeCap: scripts.feeCap,
          },
          scriptStore,
          periodState,
          periodIntervalMs: d.config?.periodIntervalMs ?? PERIOD_INTERVAL,
          auditState,
          intentHashHex: req.intentHashHex,
          payoutAddress: req.payoutAddress,
          payoutAmount: [{ unit: "lovelace", quantity: req.payoutLovelace }],
          signers: [payerHash],
          guardianKeyHash: (d as { actors?: Record<string, string> }).actors?.guardian,
          validFrom,
          validUntil,
          slotConfig: SLOT_CONFIG,
        }),
        collateral({ utxo: collateralUtxo }),
      ];
      break;
    }
    case "emergencyPause": {
      parts = [
        emergencyPauseParts({
          script: scripts.policyScript,
          settingsUtxo: policyUtxo,
          currentDatum: currentSettingsDatum,
          currentPolicy: policy,
        }),
        collateral({ utxo: collateralUtxo }),
      ];
      break;
    }
    case "atomicVestingClaim": {
      if (!vestingUtxo) return { error: "no vesting UTxO at the vesting address" };
      const vestingDatum = vestingDatumFromData(datumOf(vestingUtxo));
      parts = [
        claimVestingIntoVaultParts({
          vestingUtxo,
          vestingDatum,
          walletScript: scripts.walletScript,
          walletUtxo,
          walletDatum,
          validFrom: at(slot - 30),
        }),
        collateral({ utxo: collateralUtxo }),
      ];
      break;
    }
    default:
      return { error: `unknown action: ${req.action}` };
  }

  const builder = new TxBuilder({
    network: "preprod",
    provider: provider as unknown as IFetcher,
    evaluator: new OfflineEvaluatorScalus(provider as unknown as IFetcher, "testnet", SLOT_CONFIG),
  } as ConstructorParameters<typeof TxBuilder>[0]);

  const { tx } = await builder.build(parts, { payer });
  return {
    unsignedTx: tx,
    action: req.action,
    note: "Sign this CBOR with the connected CIP-30 wallet (partial sign), then submitTx.",
  };
}

const lovelace = (u: UTxO): bigint =>
  BigInt(u.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");
