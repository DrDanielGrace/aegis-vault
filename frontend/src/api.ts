/** Thin typed client for the Command Center API. */

/** Mounted under /devX on hackathon.creativegrace.tech, / locally. */
export const API_BASE = window.location.pathname.startsWith("/devX") ? "/devX" : "";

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

export async function apiGet<T>(path: string, sel?: ProviderSel): Promise<T> {
  const r = await fetch(`${API_BASE}${path}`, { headers: headers(sel) });
  return (await r.json()) as T;
}

export async function apiPost<T>(
  path: string,
  body: unknown,
  sel?: ProviderSel,
): Promise<T> {
  const r = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers(sel) },
    body: JSON.stringify(body),
  });
  return (await r.json()) as T;
}

export interface Health {
  ok: boolean;
  network: string;
  provider: string;
  providerDetail: string;
  blueprint: { loaded: boolean; validators: string[] };
  deployment: { deployed: boolean; at?: string };
  scenarios: string[];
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
