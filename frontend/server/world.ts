/**
 * A fabricated in-memory Cardano ledger for real Plutus V3 evaluation.
 *
 * Nothing here is mocked: the UTxOs are synthetic, but the scripts are the
 * ACTUAL compiled Plutus V3 validators from ../blueprint/plutus.json (plus the
 * ContractsLibrary validators), the transactions are real Mesh-built CBOR, and
 * the verdicts come from Scalus - the same evaluator that runs on-chain.
 */
import {
  type Asset,
  type Data,
  type IEvaluator,
  type IFetcher,
  type PlutusScript,
  type Protocol,
  type SlotConfig,
  type UTxO,
  TxBuilder,
  customNetwork,
  pubKeyAddress,
  resolveScriptHash,
  resolveScriptRef,
  serializeAddressObj,
  serializeData,
  serializePlutusScript,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  feeCapScript,
  lovelaceSpendingPeriodLimitScript,
  settingsScript,
  smartWalletScript,
  settingsDatumToData,
  spendingPeriodStateToData,
  walletConfigToData,
  walletDatumToData,
  type SettingsParams,
  type SpendingPeriodState,
  type WalletDatum,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  aegisAuditSpenderScript,
  aegisGuardSpenderScript,
  aegisPolicySettingsScript,
  aegisPolicyToData,
  auditStateToData,
  type AegisPolicy,
  type AuditState,
} from "aegis-vault-off-chain";

export const NETWORK_ID = 0;
export const ADA = 1_000_000n;
export const WALLET_TOKEN_NAME = "4145474953"; // "AEGIS"
export const SETTINGS_TOKEN_NAME = "73657474696e6773"; // "settings"
export const PERIOD_INTERVAL_MS = 3_600_000;
export const PERIOD_CAP = 20_000_000n;
export const FEE_CAP = 5_000_000;
export const LIFETIME_CAP = 50_000_000n;
export const ESCALATION = 10_000_000n;

// Deterministic actor key hashes (28 bytes each).
const H = (n: number) => n.toString(16).padStart(2, "0").repeat(28);

export const KEYS = {
  admin: H(0xa1),
  agent: H(0xa2),
  guardian: H(0xa3),
  vendor: H(0xa4),
  attacker: H(0xa5),
  payer: H(0xa6),
};

export const ADDRS = Object.fromEntries(
  Object.entries(KEYS).map(([k, h]) => [
    k,
    serializeAddressObj(pubKeyAddress(h), NETWORK_ID),
  ]),
) as Record<keyof typeof KEYS, string>;

const TX = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

/** Reference-script CBOR in Mesh's normalized form (`[lang, script]` array). */
export const scriptRefHex = resolveScriptRef;

const datumHex = (d: Data): string => serializeData(d, "Mesh");

function utxo(
  txHash: string,
  outputIndex: number,
  address: string,
  amount: Asset[],
  plutusData?: string,
  scriptRef?: string,
): UTxO {
  return {
    input: { txHash, outputIndex },
    output: { address, amount, plutusData, scriptRef },
  };
}

const lovelace = (n: bigint): Asset => ({
  unit: "lovelace",
  quantity: n.toString(),
});

const token = (policy: string, name: string, q = 1n): Asset => ({
  unit: policy + name,
  quantity: q.toString(),
});

export interface SimScripts {
  config: PlutusScript;
  policy: PlutusScript;
  wallet: PlutusScript;
  guard: PlutusScript;
  audit: PlutusScript;
  periodLimit: PlutusScript;
  feeCap: PlutusScript;
}

export interface SimWorld {
  scripts: SimScripts;
  hashes: Record<string, string>;
  addresses: { config: string; policy: string; wallet: string };
  policy: AegisPolicy;
  auditState: AuditState;
  periodState: SpendingPeriodState;
  walletDatum: WalletDatum;
  cfgUtxo: UTxO;
  policyUtxo: UTxO;
  walletUtxo: UTxO;
  scriptStore: Record<"guard" | "audit" | "periodLimit" | "feeCap", UTxO>;
  payerUtxos: UTxO[];
  attackerUtxo: UTxO;
  slots: SlotConfig;
  fetcher: IFetcher;
  evaluator: IEvaluator;
}

class SimFetcher implements IFetcher {
  constructor(private readonly utxos: UTxO[]) {}
  fetchAddressUTxOs(address: string): Promise<UTxO[]> {
    return Promise.resolve(
      this.utxos.filter((u) => u.output.address === address),
    );
  }
  fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return Promise.resolve(
      this.utxos.filter(
        (u) =>
          u.input.txHash === hash &&
          (index === undefined || u.input.outputIndex === index),
      ),
    );
  }
  fetchProtocolParameters(): Promise<Protocol> {
    return Promise.resolve(DEFAULT_PROTOCOL_PARAMETERS);
  }
  fetchCostModels(): Promise<number[][]> {
    return Promise.resolve([
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ]);
  }
  fetchAccountInfo(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchAddressTxs(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchAssetAddresses(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchAssetMetadata(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchBlockInfo(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchCollectionAssets(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchTxInfo(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  fetchGovernanceProposal(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
  get(): Promise<never> {
    return Promise.reject(new Error("offline sim fetcher"));
  }
}

const GENESIS: AuditState = {
  seq: 0,
  tipHash: "",
  totalSpent: 0n,
  lastIntentHash: "",
};

/**
 * A fresh fabricated world: the vault already deployed - wallet UTxO with the
 * 4 registered spenders, wallet-config + aegis policy settings UTxOs, script
 * store reference UTxOs, and funded payer/attacker legs.
 */
export function createWorld(now = Date.now()): SimWorld {
  const zeroTime = now - 7_200_000; // sim chain started 2h ago
  const slots: SlotConfig = {
    zeroTime,
    zeroSlot: 0,
    slotLength: 1_000,
    epochLength: 432_000,
    startEpoch: 0,
  };

  const cfgSeed = { txHash: TX(0x10), outputIndex: 0 };
  const polSeed = { txHash: TX(0x11), outputIndex: 0 };
  const walSeed = { txHash: TX(0x12), outputIndex: 0 };

  const cfgParams: SettingsParams = {
    seedUtxo: cfgSeed,
    proposeAuth: { kind: "key", hash: KEYS.admin },
    applyAuth: { kind: "key", hash: KEYS.admin },
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const config = settingsScript(cfgParams);
  const policy = aegisPolicySettingsScript({ ...cfgParams, seedUtxo: polSeed });
  const configPolicy = resolveScriptHash(config.code, config.version);
  const policyPolicy = resolveScriptHash(policy.code, policy.version);

  const walParams: WalletParams = {
    seedUtxo: walSeed,
    settingsPolicy: configPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: { kind: "key", hash: KEYS.admin },
  };
  const wallet = smartWalletScript(walParams);
  const walletPolicy = resolveScriptHash(wallet.code, wallet.version);
  const walletCred = { kind: "script" as const, hash: walletPolicy };

  const guard = aegisGuardSpenderScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    policySettingsPolicy: policyPolicy,
    policySettingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const audit = aegisAuditSpenderScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    lifetimeCap: LIFETIME_CAP,
  });
  const periodLimit = lovelaceSpendingPeriodLimitScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    interval: PERIOD_INTERVAL_MS,
    maxSpend: Number(PERIOD_CAP),
  });
  const feeCap = feeCapScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    maxFee: FEE_CAP,
  });

  const scripts: SimScripts = { config, policy, wallet, guard, audit, periodLimit, feeCap };
  const hashes = {
    config: configPolicy,
    policy: policyPolicy,
    wallet: walletPolicy,
    guard: resolveScriptHash(guard.code, guard.version),
    audit: resolveScriptHash(audit.code, audit.version),
    periodLimit: resolveScriptHash(periodLimit.code, periodLimit.version),
    feeCap: resolveScriptHash(feeCap.code, feeCap.version),
  };
  const addresses = {
    config: serializePlutusScript(config, undefined, NETWORK_ID).address,
    policy: serializePlutusScript(policy, undefined, NETWORK_ID).address,
    wallet: serializePlutusScript(wallet, undefined, NETWORK_ID).address,
  };

  const POLICY: AegisPolicy = {
    paused: false,
    escalationThreshold: ESCALATION,
    guardian: { kind: "key", hash: KEYS.guardian },
    allowedPayees: [{ kind: "key", hash: KEYS.vendor }],
  };

  const walletDatum: WalletDatum = {
    spenders: [
      { scriptHash: hashes.guard, data: 0 },
      { scriptHash: hashes.audit, data: auditStateToData(GENESIS) },
      {
        scriptHash: hashes.periodLimit,
        data: spendingPeriodStateToData({ period: 0, accSpend: 0 }),
      },
      { scriptHash: hashes.feeCap, data: 0 },
    ],
    depositors: [],
  };

  const cfgUtxo = utxo(
    TX(0x20), 0, addresses.config,
    [lovelace(2_000_000n), token(configPolicy, SETTINGS_TOKEN_NAME)],
    datumHex(
      settingsDatumToData({
        current: walletConfigToData({
          members: [KEYS.admin, KEYS.agent],
          threshold: 1,
        }),
        next: null,
        nextApply: null,
      }),
    ),
  );

  const policyUtxo = utxo(
    TX(0x21), 0, addresses.policy,
    [lovelace(2_000_000n), token(policyPolicy, SETTINGS_TOKEN_NAME)],
    datumHex(
      settingsDatumToData({
        current: aegisPolicyToData(POLICY),
        next: null,
        nextApply: null,
      }),
    ),
  );

  const walletUtxo = utxo(
    TX(0x22), 0, addresses.wallet,
    [lovelace(33_000_000n), token(walletPolicy, WALLET_TOKEN_NAME)],
    datumHex(walletDatumToData(walletDatum)),
  );

  const storeScripts = { guard, audit, periodLimit, feeCap };
  const scriptStore = Object.fromEntries(
    (Object.keys(storeScripts) as (keyof typeof storeScripts)[]).map((k, i) => [
      k,
      utxo(TX(0x30), i, ADDRS.payer, [lovelace(20_000_000n)], undefined, scriptRefHex(storeScripts[k])),
    ]),
  ) as SimWorld["scriptStore"];

  const payerUtxos = [0, 1, 2].map((i) =>
    utxo(TX(0x40 + i), 0, ADDRS.payer, [lovelace(40_000_000n)]),
  );
  const attackerUtxo = utxo(TX(0x50), 0, ADDRS.attacker, [lovelace(3_000_000n)]);

  const allUtxos = [cfgUtxo, policyUtxo, walletUtxo, ...Object.values(scriptStore), ...payerUtxos, attackerUtxo];
  const fetcher = new SimFetcher(allUtxos);
  const evaluator = new OfflineEvaluatorScalus(fetcher, "testnet", {
    zeroTime: slots.zeroTime,
    zeroSlot: slots.zeroSlot,
    slotLength: slots.slotLength,
  });

  return {
    scripts,
    hashes,
    addresses,
    policy: POLICY,
    auditState: GENESIS,
    periodState: { period: 0, accSpend: 0 },
    walletDatum,
    cfgUtxo,
    policyUtxo,
    walletUtxo,
    scriptStore,
    payerUtxos,
    attackerUtxo,
    slots,
    fetcher,
    evaluator,
  };
}

/** A Mesh v2 TxBuilder wired to the sim ledger + the real Scalus evaluator. */
export function simTxBuilder(world: SimWorld): TxBuilder {
  return new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: world.slots.zeroTime,
      slotLengthMs: world.slots.slotLength,
      epochLength: world.slots.epochLength,
    }),
    provider: world.fetcher,
    evaluator: world.evaluator,
  } as ConstructorParameters<typeof TxBuilder>[0]);
}

/** Current sim slot and its POSIX-ms bounds for a tx validity window. */
export function simValidity(world: SimWorld, now = Date.now()) {
  let slot =
    Math.floor((now - world.slots.zeroTime) / world.slots.slotLength) +
    world.slots.zeroSlot;
  const start = (s: number) =>
    world.slots.zeroTime + (s - world.slots.zeroSlot) * world.slots.slotLength;
  // The rolling period validator requires upper <= period_end(lower). In the
  // last seconds of an hour the +120 slot window would cross the boundary;
  // shift the window into the next period instead and clamp the upper bound.
  let from = start(slot);
  let periodEnd = (Math.floor(from / PERIOD_INTERVAL_MS) + 1) * PERIOD_INTERVAL_MS;
  if (periodEnd - from < 10_000) {
    slot -= 15;
    from = start(slot);
    periodEnd = (Math.floor(from / PERIOD_INTERVAL_MS) + 1) * PERIOD_INTERVAL_MS;
  }
  const until = Math.min(start(slot + 120), periodEnd - world.slots.slotLength);
  return { from, until };
}
