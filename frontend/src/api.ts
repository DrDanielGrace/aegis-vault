/** Thin typed client for the Command Center API. */

/** Mounted under /devX on hackathon.creativegrace.tech, / locally. */
export const API_BASE =
  /^\/devx(?=\/|$)/i.exec(window.location.pathname)?.[0] ?? "";

export interface ProviderSel {
  kind: "demeter" | "blockfrost" | "koios" | "";
  key: string;
  url: string;
}

function headers(sel?: ProviderSel): Record<string, string> {
  if (!sel?.kind) return {};
  return {
    "x-provider-kind": sel.kind,
    "x-provider-key": sel.key,
    "x-provider-url": sel.url,
  };
}

/* Global in-flight counter - drives the fixed top progress bar. */
type PendingListener = (n: number) => void;
let pendingN = 0;
const pendingListeners = new Set<PendingListener>();
export const onPending = (l: PendingListener) => {
  pendingListeners.add(l);
  return () => {
    pendingListeners.delete(l);
  };
};
export const pending = (d: number) => {
  pendingN = Math.max(0, pendingN + d);
  for (const l of pendingListeners) l(pendingN);
};

export async function apiGet<T>(path: string, sel?: ProviderSel): Promise<T> {
  pending(1);
  try {
    const r = await fetch(`${API_BASE}${path}`, { headers: headers(sel) });
    return (await r.json()) as T;
  } finally {
    pending(-1);
  }
}

export async function apiPost<T>(
  path: string,
  body: unknown,
  sel?: ProviderSel,
): Promise<T> {
  pending(1);
  try {
    const r = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers(sel) },
      body: JSON.stringify(body),
    });
    return (await r.json()) as T;
  } finally {
    pending(-1);
  }
}

export interface ScenarioMeta {
  id: string;
  title: string;
  category: "happy" | "attack";
  validator: string;
  expected: "pass" | "blocked";
  summary: string;
}

export interface Health {
  ok: boolean;
  network: string;
  provider: string;
  providerDetail: string;
  blueprint: { loaded: boolean; validators: string[] };
  deployment: { deployed: boolean; at?: string };
  scenarios: string[];
  scenarioMeta?: ScenarioMeta[];
}

export interface LiveTx {
  txHash: string;
  label: string;
  category: "deploy" | "vesting" | "spend" | "security" | "governance" | string;
  amountAda?: string;
  blockHeight?: number;
  blockTime?: number;
  cardanoscan: string;
}

export interface ContractEntry {
  name: string;
  role: string;
  address?: string;
  stakeAddress?: string;
  policyId?: string;
  scriptHash?: string;
  refUtxo?: string;
  cardanoscan: string;
}

export interface PendingPolicy {
  next: { paused?: boolean; [k: string]: unknown };
  nextApply: number | null;
}

export interface RedTeamResult {
  scenario: string;
  title: string;
  expected: "pass" | "blocked";
  verdict: "PASS" | "BLOCKED ON-CHAIN" | "SETUP FAILURE";
  verdictOk: boolean;
  txBytes?: number;
  exUnits?: { tag: string; index: number; mem: number; cpu: number }[];
  phases?: { name: string; verdict: string; exUnits?: { tag: string; index: number; mem: number; cpu: number }[] }[];
  enforcingScript?: string;
  invariant: string;
  error?: string;
  ms: number;
  audit?: { seq: number; tipHash: string; totalSpent: string };
}
