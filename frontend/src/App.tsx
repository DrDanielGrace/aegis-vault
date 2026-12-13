import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  API_BASE,
  apiGet,
  apiPost,
  onPending,
  pending,
  type ContractEntry,
  type Health,
  type LiveTx,
  type ProviderSel,
  type RedTeamResult,
  type ScenarioMeta,
} from "./api";
import {
  IcoActivity,
  IcoAlert,
  IcoBack,
  IcoCheck,
  IcoExternal,
  IcoFile,
  IcoGithub,
  IcoHex,
  IcoHome,
  IcoLink,
  IcoMenu,
  IcoMoon,
  IcoPlay,
  IcoRefresh,
  IcoSend,
  IcoShield,
  IcoSliders,
  IcoSun,
  IcoTerminal,
  IcoWallet,
  IcoX,
  IcoZap,
  IcoGlobe,
  IcoPlane,
  IcoRocket,
} from "./icons";

const fmt = (n?: string | number | bigint) =>
  n == null ? "-" : (Number(n) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " ₳";
const short = (s?: string, n = 12) => (s ? s.slice(0, n) + "…" : "-");

/** On-chain credentials arrive as `{kind:"key"|"script", hash}` objects. */
const credStr = (v: unknown): string =>
  typeof v === "string"
    ? v
    : v && typeof v === "object" && "hash" in v
      ? String((v as { hash: unknown }).hash)
      : "";

/** tip = blake2b_256(prev_tip ‖ intent ‖ outflow_u64be) - mirrors the on-chain validator. */
function computeTipHex(prevTip: string, intentHex: string, outflow: bigint): string {
  const prev = prevTip ? hexToBytes(prevTip) : new Uint8Array(0);
  const intent = hexToBytes(intentHex);
  const u64 = new Uint8Array(8);
  new DataView(u64.buffer).setBigUint64(0, outflow, false);
  return bytesToHex(blake2b(new Uint8Array([...prev, ...intent, ...u64]), { dkLen: 32 }));
}
const intentOfLabel = (label: string) =>
  bytesToHex(blake2b(new TextEncoder().encode(label), { dkLen: 32 }));

type WalletApi = {
  getUsedAddresses(): Promise<string[]>;
  getChangeAddress?(): Promise<string>;
  getUtxos(): Promise<string[]>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
};
type CardanoNs = Record<
  string,
  { enable(): Promise<WalletApi>; name?: string; icon?: string } & Record<string, unknown>
>;
const cardanoNs = () => (window as unknown as { cardano?: CardanoNs }).cardano ?? {};

/* ---------------- toasts - module-level bus so any component can fire one */
type Toast = { id: number; msg: string; kind: "ok" | "err" | "info" };
let toastFire: (msg: string, kind?: Toast["kind"]) => void = () => {};
const toast = (msg: string, kind: Toast["kind"] = "ok") => toastFire(msg, kind);

/** Condense a raw evaluator trace into a human-readable one-liner. */
function cleanErr(e: string): string {
  const m = e.match(/name:\s*"?([A-Za-z_]+)"?/);
  if (m) return `Guardrail rejected - ${m[1]} evaluated to False`;
  const s = e.replace(/\s+/g, " ").trim();
  return s.length > 140 ? s.slice(0, 140) + "…" : s;
}

const NAV = [
  { id: "overview", label: "Overview", icon: IcoHome },
  { id: "redteam", label: "Red-Team Lab", icon: IcoShield },
  { id: "transactions", label: "Live Transactions", icon: IcoActivity },
  { id: "audit", label: "Audit & Vesting", icon: IcoLink },
  { id: "x402", label: "x402 Agent Gate", icon: IcoZap },
  { id: "contracts", label: "Contracts & SDK", icon: IcoTerminal },
  { id: "wallet", label: "Wallet Actions", icon: IcoWallet },
];
const NAV_IDS = new Set(NAV.map((n) => n.id));

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [theme, setTheme] = useState(() => localStorage.getItem("cg-theme") || "dark");
  const [provider, setProvider] = useState<ProviderSel>({ kind: "", key: "", url: "" });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [vault, setVault] = useState<Record<string, any> | null>(null);
  const [vaultErr, setVaultErr] = useState("");
  const [results, setResults] = useState<Record<string, RedTeamResult>>({});
  const [running, setRunning] = useState<Record<string, boolean>>({});
  const [walletName, setWalletName] = useState("");
  const [walletApi, setWalletApi] = useState<WalletApi | null>(null);
  const [walletAddr, setWalletAddr] = useState("");
  const [walletMenuOpen, setWalletMenuOpen] = useState(false);
  const [x402, setX402] = useState<{ challenge?: any; verify?: any }>({});
  const [x402Hash, setX402Hash] = useState("");
  const [tamper, setTamper] = useState(false);
  const [txOut, setTxOut] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [feedFilter, setFeedFilter] = useState("all");
  const [view, setViewState] = useState(() => {
    const h = window.location.hash.replace("#", "");
    return NAV_IDS.has(h) ? h : "overview";
  });
  const [pendingCount, setPendingCount] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [txStep, setTxStep] = useState(0);
  const [txScan, setTxScan] = useState("");
  const [x402Demo, setX402Demo] = useState(false);
  const [aerospace, setAerospace] = useState<Record<string, any> | null>(null);
  const [sandboxSeed, setSandboxSeed] = useState<string | null>(null);
  const autoRan = useRef(false);

  useEffect(() => {
    toastFire = (msg, kind = "ok") => {
      const id = Date.now() + Math.random();
      setToasts((t) => [...t, { id, msg, kind }]);
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2400);
    };
    return () => {
      toastFire = () => {};
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("cg-theme", theme);
  }, [theme]);

  const refresh = useCallback(async (sel: ProviderSel = provider, fresh = false) => {
    try {
      setHealth(await apiGet("/api/health", sel));
      const v = (await apiGet(
        `/api/vault/state${fresh ? "?fresh=1" : ""}`,
        sel,
      )) as Record<string, any>;
      setVault(v);
      setSyncedAt(Date.now());
      setVaultErr("");
      return v;
    } catch (e) {
      setVaultErr(String(e));
      return null;
    }
  }, [provider]);

  const syncNow = async () => {
    setSyncing(true);
    const v = await refresh(provider, true);
    setSyncing(false);
    if (v?.chainTip) toast(`Synced · Preprod block #${v.chainTip.height.toLocaleString()}`);
  };

  const setView = useCallback((v: string) => {
    setViewState(v);
    window.history.replaceState(null, "", `#${v}`);
    window.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const onHash = () => {
      const h = window.location.hash.replace("#", "");
      if (NAV_IDS.has(h)) setViewState(h);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => onPending(setPendingCount), []);

  const runScenario = useCallback(async (name: string, fresh = false) => {
    setRunning((r) => ({ ...r, [name]: true }));
    try {
      const out = await apiPost<{ results: RedTeamResult[] }>(
        "/api/redteam/run",
        { scenario: name, fresh },
        provider,
      );
      setResults((r) => {
        const next = { ...r };
        for (const res of out.results) next[res.scenario] = res;
        return next;
      });
    } finally {
      setRunning((r) => ({ ...r, [name]: false }));
    }
  }, [provider]);

  useEffect(() => {
    refresh();
    apiGet<Record<string, any>>("/api/aerospace/feed").then(setAerospace).catch(() => {});
    // Auto-run the full Plutus V3 gauntlet once on load.
    if (!autoRan.current) {
      autoRan.current = true;
      runScenario("all");
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!autoSync) return;
    const t = setInterval(() => refresh(), 15_000);
    return () => clearInterval(t);
  }, [autoSync, refresh]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-view", view);
  }, [view]);

  const detectedWallets = useMemo(
    () =>
      Object.keys(cardanoNs()).filter((k) =>
        ["lace", "eternl", "vespr", "nami", "yoroi", "flint", "typhon"].includes(k),
      ),
    [],
  );

  const connect = async (name: string) => {
    const w = cardanoNs()[name];
    if (!w) return;
    try {
      const api = await w.enable();
      setWalletApi(api);
      setWalletName(name);
      setWalletMenuOpen(false);
      const addrs = await api.getUsedAddresses();
      const raw = addrs[0] ?? (await api.getChangeAddress?.());
      setWalletAddr(raw ?? "");
      toast(`Connected ${name}`);
    } catch (e) {
      toast(`Wallet connect cancelled: ${e instanceof Error ? e.message : String(e)}`, "err");
    }
  };

  const disconnect = () => {
    setWalletApi(null);
    setWalletName("");
    setWalletAddr("");
    setWalletMenuOpen(false);
    toast("Wallet disconnected", "info");
  };

  const request402 = async () => {
    const r = await fetch(`${API_BASE}/api/x402/intelligence`, { headers: headers(provider) });
    const body = await r.json();
    setX402((x) => ({ ...x, challenge: { status: r.status, headers: r.headers.get("x-payment-required"), body } }));
  };

  const verify402 = async (hashOverride?: string) => {
    const hash = (hashOverride ?? x402Hash).trim();
    const r = await fetch(
      `${API_BASE}/api/x402/intelligence?txHash=${encodeURIComponent(hash)}`,
      { headers: headers(provider) },
    );
    const body = await r.json();
    setX402((x) => ({ ...x, verify: { status: r.status, body } }));
  };

  /* One click: real HTTP 402 challenge → real Preprod proof tx → HTTP 200. */
  const demo402 = async () => {
    setX402Demo(true);
    setX402((x) => ({ ...x, challenge: undefined, verify: undefined }));
    try {
      await request402();
      const proof = vault?.autonomousProofTx as string | undefined;
      if (proof) {
        setX402Hash(proof);
        await verify402(proof);
      }
      toast("x402 flow complete - 402 challenge → verified on Preprod");
    } finally {
      setX402Demo(false);
    }
  };

  const buildTx = async (action: string, extra?: Record<string, string>) => {
    setTxStep(1);
    setTxScan("");
    setTxOut(`building ${action}…`);
    try {
      const out = await apiPost<Record<string, unknown>>(
        "/api/tx/build",
        { action, walletAddress: walletAddr, ...extra },
        provider,
      );
      if (out.unsignedTx && walletApi) {
        try {
          setTxStep(2);
          const signed = await walletApi.signTx(String(out.unsignedTx), true);
          setTxStep(3);
          const hash = await walletApi.submitTx(signed);
          setTxStep(4);
          setTxScan(`https://preprod.cardanoscan.io/transaction/${hash}`);
          setTxOut(`submitted → ${hash}`);
          toast("Transaction submitted to Preprod");
        } catch (e) {
          setTxStep(0);
          setTxOut(`sign/submit failed: ${e}`);
          toast("Wallet sign/submit failed", "err");
        }
      } else {
        setTxStep(0);
        setTxOut(JSON.stringify(out).slice(0, 400));
      }
    } catch (e) {
      setTxStep(0);
      setTxOut(String(e));
      toast("Transaction build failed", "err");
    }
  };

  const syncedAgo = syncedAt ? Math.max(0, Math.floor((now - syncedAt) / 1000)) : null;
  const resultsList = (health?.scenarioMeta ?? []).map((m) => results[m.id]).filter(Boolean);
  const passedCount = resultsList.filter((r) => r.verdictOk).length;
  const proofCount = resultsList.filter(
    (r) => r.verdict === "PASS" || r.verdict === "BLOCKED ON-CHAIN",
  ).length;

  return (
    <div className="cg-shell">
      {/* ------------------------------------------------ left rail */}
      <aside className={`cg-rail ${railOpen ? "open" : ""}`}>
        <div className="rail-brand">
          <span className="logo"><IcoHex /></span>
          <div>
            <div className="rail-brand-name">Creative Grace</div>
            <div className="rail-brand-sub">
              AegisVault · DevX
              {vault?.chainTip && <span className="cg-dot" style={{ marginLeft: 6 }} />}
            </div>
          </div>
        </div>
        <nav className="rail-nav">
          {NAV.map((n) => (
            <a
              key={n.id}
              href={`#${n.id}`}
              className={view === n.id ? "active" : ""}
              onClick={(e) => {
                e.preventDefault();
                setView(n.id);
                setRailOpen(false);
              }}
            >
              <n.icon width={16} /> {n.label}
            </a>
          ))}
        </nav>
        <div className="rail-links">
          <a href={`${API_BASE}/pitch/AegisVault-Pitch.pdf`} target="_blank" rel="noreferrer">
            <IcoFile width={14} /> Pitch Deck PDF
          </a>
          <a href="https://github.com/DrDanielGrace/aegis-vault" target="_blank" rel="noreferrer">
            <IcoGithub width={14} /> GitHub Repo
          </a>
          <a href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
            <IcoBack width={14} /> Hackathon Hub
          </a>
        </div>
        <div className="rail-bottom">
          <button className="btn ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? <IcoSun width={14} /> : <IcoMoon width={14} />}
            {theme === "dark" ? " Warm Archival Paper" : " Midnight Flight Deck"}
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              setDrawerOpen(true);
              setRailOpen(false);
            }}
          >
            <IcoSliders width={14} /> Provider Settings
          </button>
        </div>
      </aside>
      {railOpen && <div className="rail-scrim" onClick={() => setRailOpen(false)} />}

      {/* ------------------------------------------------ main column */}
      <div className="cg-main">
        <div className="cg-topbar">
          <button className="btn ghost" onClick={() => setRailOpen(true)}><IcoMenu /></button>
          <span className="topbar-brand"><IcoHex width={15} /> AegisVault</span>
          {vault?.chainTip && <span className="cg-dot" />}
        </div>

        {view !== "overview" && (
          <header className="topbar slim">
            <h2 className="view-title">{NAV.find((n) => n.id === view)?.label}</h2>
            <div className="top-right">
              {vault?.chainTip && (
                <span className={`pill live ${autoSync ? "" : "paused"}`}>
                  <span className="cg-dot" />
                  Preprod #{vault.chainTip.height.toLocaleString()}
                  {syncedAgo != null ? ` · ${syncedAgo}s` : ""}
                </span>
              )}
              <button className="pill dim" title="Toggle 15s auto-sync" onClick={() => setAutoSync(!autoSync)}>
                auto-sync {autoSync ? "on" : "off"}
              </button>
              <button className="icon-btn" title="Sync now" onClick={syncNow} disabled={syncing}>
                {syncing ? <span className="spin" /> : <IcoRefresh />}
              </button>
              <button className="icon-btn" title="Provider settings" onClick={() => setDrawerOpen(true)}>
                <IcoSliders />
              </button>
              <WalletCluster
                walletName={walletName}
                walletAddr={walletAddr}
                walletMenuOpen={walletMenuOpen}
                setWalletMenuOpen={setWalletMenuOpen}
                detectedWallets={detectedWallets}
                connect={connect}
                disconnect={disconnect}
              />
            </div>
          </header>
        )}

        <main>
          {view === "overview" && (
            <div className="view">
              {/* ---- editorial hero */}
              <div className="hero card">
                <div className="eyebrow">Creative Grace Studios · Cardano DevX Hackathon</div>
                <h1>AegisVault</h1>
                <p className="hero-sub">
                  On-chain Plutus V3 guardrails for autonomous AI agents on Cardano.
                </p>
                <div className="hero-actions">
                  {vault?.chainTip && (
                    <span className={`pill live ${autoSync ? "" : "paused"}`}>
                      <span className="cg-dot" />
                      Preprod #{vault.chainTip.height.toLocaleString()}
                      {syncedAgo != null ? ` · synced ${syncedAgo}s ago` : ""}
                    </span>
                  )}
                  <button className="btn accent" onClick={() => setView("redteam")}>
                    <IcoPlay width={14} /> Launch Red-Team Sandbox
                  </button>
                  <WalletCluster
                    walletName={walletName}
                    walletAddr={walletAddr}
                    walletMenuOpen={walletMenuOpen}
                    setWalletMenuOpen={setWalletMenuOpen}
                    detectedWallets={detectedWallets}
                    connect={connect}
                    disconnect={disconnect}
                  />
                  <button className="icon-btn" title="Sync now" onClick={syncNow} disabled={syncing}>
                    {syncing ? <span className="spin" /> : <IcoRefresh />}
                  </button>
                  <button className="icon-btn" title="Provider settings" onClick={() => setDrawerOpen(true)}>
                    <IcoSliders />
                  </button>
                  <button className="pill dim" title="Toggle 15s auto-sync" onClick={() => setAutoSync(!autoSync)}>
                    auto-sync {autoSync ? "on" : "off"}
                  </button>
                </div>
                {vaultErr && <p className="hint err" style={{ marginTop: 10 }}>API error: {vaultErr}</p>}
              </div>

              {/* ---- 4-tile KPI bento */}
              <div className="grid kpis">
                <div className="card kpi">
                  <div className="k">Vault Treasury</div>
                  <div className="v accent">{vault?.wallet ? fmt(vault.wallet.balanceLovelace) : "-"}</div>
                  <div className="vsub">Smart Wallet NFT · Preprod</div>
                </div>
                <div className="card kpi">
                  <div className="k">Circuit Breaker</div>
                  <div className={`v ${vault?.policy?.paused ? "warn" : "ok"}`}>
                    {vault?.policy ? (vault.policy.paused ? "PAUSED" : "ARMED") : "-"}
                  </div>
                  <div className="vsub">
                    {vault?.pendingPolicy ? "Timelocked unpause pending" : "Guardian-controlled"}
                  </div>
                </div>
                <div className="card kpi">
                  <div className="k">Verified Audit Chain</div>
                  <div className={`v ${vault?.auditChain?.verified ? "ok" : ""}`}>
                    {vault?.auditState ? `${vault.auditState.seq} Spends` : "-"}
                  </div>
                  <div className="vsub">
                    {vault?.auditState ? `${fmt(vault.auditState.totalSpent)} · Blake2b-256 verified` : "awaiting chain"}
                  </div>
                </div>
                <div className="card kpi">
                  <div className="k">Security Verification</div>
                  <div className="v ok">538 / 538</div>
                  <div className="vsub">Aiken checks · 7/7 Plutus V3 proofs</div>
                </div>
              </div>

              {/* ---- 2-col bento: guardrails+pipeline | live activity */}
              <div className="grid two">
                <div className="card">
                  <h3>On-Chain Guardrails</h3>
                  <div className="gauges">
                    <CapGauge
                      label="Rolling Period"
                      used={Number(vault?.periodState?.accSpend ?? 0)}
                      cap={Number(vault?.config?.periodCap ?? 20_000_000)}
                      accent
                    />
                    <CapGauge
                      label="Lifetime Cap"
                      used={Number(vault?.auditState?.totalSpent ?? 0)}
                      cap={Number(vault?.config?.lifetimeCap ?? 50_000_000)}
                    />
                  </div>
                  <dl className="kv" style={{ marginTop: 12 }}>
                    <dt>Escalation threshold</dt>
                    <dd className="mono">{fmt(vault?.policy?.escalationThreshold)}</dd>
                    <dt>Approved payees</dt>
                    <dd className="mono">
                      {short(credStr(vault?.policy?.allowedPayees?.[0]), 14)}
                      {credStr(vault?.policy?.allowedPayees?.[0]) && (
                        <CopyBtn text={credStr(vault?.policy?.allowedPayees?.[0])} label="payee" />
                      )}
                    </dd>
                    <dt>Guardian</dt>
                    <dd className="mono">{short(credStr(vault?.policy?.guardian), 14)}</dd>
                  </dl>
                  {vault?.pendingPolicy && (
                    <div className="gov-callout">
                      <IcoAlert width={14} />
                      <span>
                        Pending on-chain proposal: paused → {String(vault.pendingPolicy.next?.paused)}
                        {vault.pendingPolicy.nextApply != null &&
                          ` · applies ≥ ${new Date(Number(vault.pendingPolicy.nextApply)).toLocaleString()}`}
                      </span>
                    </div>
                  )}
                  <GuardrailPipeline />
                </div>
                <div className="card">
                  <h3>Live Preprod Activity</h3>
                  <button className="score-mini" onClick={() => setView("redteam")}>
                    <IcoShield width={15} />
                    <b>{proofCount}/7</b> Plutus V3 invariants proven ·{" "}
                    {resultsList.filter((r) => r.verdict === "PASS").length} valid spends ·{" "}
                    {resultsList.filter((r) => r.verdict === "BLOCKED ON-CHAIN").length} attacks blocked
                    <span className="score-mini-cta">Try to break the vault →</span>
                  </button>
                  <MiniTxFeed vault={vault} onViewAll={() => setView("transactions")} />
                </div>
              </div>

              {/* ---- live aviation & space ops */}
              <AerospaceCard
                aerospace={aerospace}
                onUseInSandbox={() => {
                  if (!aerospace?.snapshotHashHex) return;
                  setSandboxSeed(`aerospace-ops:${aerospace.snapshotHashHex.slice(0, 16)}`);
                  setView("redteam");
                  toast("Live FAA + Launch snapshot loaded");
                }}
              />
            </div>
          )}

          {view === "redteam" && (
            <div className="view">
              <SandboxPanel provider={provider} aerospace={aerospace} seedMemo={sandboxSeed} onSeedConsumed={() => setSandboxSeed(null)} />
              <div className={`scoreboard ${proofCount === 7 ? "win" : ""}`}>
                {proofCount === 7 ? (
                  <>
                    <b>{passedCount} / 7</b> REAL PLUTUS V3 INVARIANTS PROVEN ·{" "}
                    {resultsList.filter((r) => r.verdict === "PASS").length} PASS ·{" "}
                    {resultsList.filter((r) => r.verdict === "BLOCKED ON-CHAIN").length} ATTACKS BLOCKED ON-CHAIN
                  </>
                ) : running.all ? (
                  "evaluating 7 scenarios against the real compiled validators…"
                ) : (
                  `${proofCount} / 7 proven - run the gauntlet`
                )}
              </div>
              <div className="row between">
                <p className="hint">
                  Every verdict comes from <b>real compiled Plutus V3 script execution</b> -
                  OfflineEvaluatorScalus on the actual blueprint validators. Zero mocks.
                </p>
                <button className="btn accent" onClick={() => runScenario("all", true)} disabled={running.all}>
                  {running.all ? "Running…" : "Re-Run All 7"}
                </button>
              </div>
              {running.all && (
                <>
                  <div className="shimmer" />
                  <p className="eval-note">Evaluating real Plutus V3…</p>
                </>
              )}
              <div className="grid cards">
                {(health?.scenarioMeta ?? []).map((m) => (
                  <ScenarioCard
                    key={m.id}
                    meta={m}
                    r={results[m.id]}
                    running={!!running[m.id] || !!running.all}
                    onRun={() => runScenario(m.id, true)}
                  />
                ))}
              </div>
            </div>
          )}

          {view === "transactions" && (
            <div className="view">
              <TxFeed vault={vault} filter={feedFilter} onFilter={setFeedFilter} />
            </div>
          )}

          {view === "audit" && (
            <div className="view">
              <AuditPanel vault={vault} tamper={tamper} onToggleTamper={() => setTamper(!tamper)} />
            </div>
          )}

          {view === "x402" && (
            <div className="view">
              <X402Panel
                vault={vault}
                x402={x402}
                x402Hash={x402Hash}
                setX402Hash={setX402Hash}
                request402={request402}
                verify402={() => verify402()}
                demo402={demo402}
                demoRunning={x402Demo}
              />
            </div>
          )}

          {view === "contracts" && (
            <div className="view">
              <ContractsPanel vault={vault} />
              <div style={{ marginTop: 22 }}>
                <h3>DevX Quickstart & AI Agent SDK</h3>
                <DevXPanel />
              </div>
            </div>
          )}

          {view === "wallet" && (
            <div className="view">
              <ActionsPanel
                vault={vault}
                walletApi={walletApi}
                buildTx={buildTx}
                txOut={txOut}
                txStep={txStep}
                txScan={txScan}
              />
            </div>
          )}
        </main>
        <footer className="footer">
          <span className="footer-brand"><IcoHex width={13} /> AegisVault · Daniel Grace - Creative Grace · Cardano DevX Hackathon</span>
          <a href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
            hackathon.creativegrace.tech <IcoExternal width={12} style={{verticalAlign:-1}} />
          </a>
        </footer>
      </div>

      {/* ------------------------------------------------ provider drawer */}
      {drawerOpen && (
        <>
          <div className="rail-scrim" onClick={() => setDrawerOpen(false)} />
          <section className="provider-drawer">
            <div className="row between">
              <h3>Chain Provider</h3>
              <button className="btn ghost" onClick={() => setDrawerOpen(false)}><IcoX width={14} /></button>
            </div>
            <div className="row">
              <select
                value={provider.kind}
                onChange={(e) => setProvider({ ...provider, kind: e.target.value as ProviderSel["kind"] })}
              >
                <option value="">server env default</option>
                <option value="demeter">Demeter (preferred)</option>
                <option value="blockfrost">Blockfrost</option>
                <option value="koios">Koios</option>
              </select>
              <input
                type="password"
                placeholder="API key (never leaves this device)"
                value={provider.key}
                onChange={(e) => setProvider({ ...provider, key: e.target.value })}
              />
            </div>
            <input
              placeholder="custom URL (optional - e.g. another Demeter instance)"
              value={provider.url}
              onChange={(e) => setProvider({ ...provider, url: e.target.value })}
              style={{ width: "100%" }}
            />
            <p className="hint">
              Demeter default: <code>https://cardano-preprod.blockfrost-m1.dmtr.host</code> -
              the key is sent as the <code>dmtr-api-key</code> header on server-side calls.
            </p>
            <div className="row">
              <button
                className="btn accent"
                onClick={async () => {
                  setDrawerOpen(false);
                  await refresh(provider);
                  toast(`Provider applied - ${provider.kind || "server default"}`);
                }}
              >
                Apply
              </button>
              <button
                className="btn ghost"
                onClick={async () => {
                  setProvider({ kind: "", key: "", url: "" });
                  setDrawerOpen(false);
                  await refresh({ kind: "", key: "", url: "" });
                  toast("Provider reset to server default", "info");
                }}
              >
                Reset to server default
              </button>
            </div>
          </section>
        </>
      )}

      {/* ------------------------------------------------ toasts */}
      {pendingCount > 0 && <div className="top-progress" />}
      <div className="cg-toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind === "info" ? "" : t.kind}`}>{t.msg}</div>
        ))}
      </div>
    </div>
  );
}

function headers(sel?: ProviderSel): Record<string, string> {
  if (!sel?.kind) return {};
  return { "x-provider-kind": sel.kind, "x-provider-key": sel.key, "x-provider-url": sel.url };
}

function WalletCluster({ walletName, walletAddr, walletMenuOpen, setWalletMenuOpen, detectedWallets, connect, disconnect }: {
  walletName: string;
  walletAddr: string;
  walletMenuOpen: boolean;
  setWalletMenuOpen: (v: boolean) => void;
  detectedWallets: string[];
  connect: (name: string) => void;
  disconnect: () => void;
}) {
  return (
    <span className="wallet-menu">
      <button
        className={`pill ${walletName ? "wallet" : "dim"}`}
        onClick={() => setWalletMenuOpen(!walletMenuOpen)}
      >
        <IcoWallet width={13} /> {walletName || "connect wallet"}
      </button>
      {walletMenuOpen && (
        <span className="wallet-list">
          {walletName && (
            <>
              <span className="wallet-status">
                Connected: <strong>{walletName}</strong>
                {walletAddr && <span className="mono">{short(walletAddr, 14)}</span>}
              </span>
              {detectedWallets.filter((w) => w !== walletName).map((w) => (
                <button key={w} onClick={() => connect(w)}>Switch to {w}</button>
              ))}
              <button className="wallet-disconnect" onClick={disconnect}>Disconnect wallet</button>
            </>
          )}
          {!walletName && (
            detectedWallets.length
              ? detectedWallets.map((w) => (
                  <button key={w} onClick={() => connect(w)}>{w}</button>
                ))
              : (
                <em>
                  No CIP-30 wallet detected. Install{" "}
                  <a href="https://www.lace.io" target="_blank" rel="noreferrer">Lace</a> or Eternl (Preprod).
                </em>
              )
          )}
        </span>
      )}
    </span>
  );
}

/* ---- SVG radial cap gauge - animated stroke-dashoffset fill */
function CapGauge({ label, used, cap, accent }: { label: string; used: number; cap: number; accent?: boolean }) {
  const pct = cap > 0 ? Math.min(1, used / cap) : 0;
  const R = 42;
  const C = 2 * Math.PI * R;
  const id = `g-${label.replace(/\W/g, "")}`;
  return (
    <div className="gauge">
      <svg width={104} height={104} viewBox="0 0 104 104">
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            {accent
              ? <><stop offset="0%" stopColor="#4168D6" /><stop offset="100%" stopColor="#93ADFF" /></>
              : <><stop offset="0%" stopColor="#B5680C" /><stop offset="100%" stopColor="#FFD466" /></>}
          </linearGradient>
        </defs>
        <circle cx={52} cy={52} r={R} fill="none" stroke="var(--surface-subtle)" strokeWidth={9} />
        <circle
          cx={52} cy={52} r={R} fill="none"
          stroke={`url(#${id})`} strokeWidth={9} strokeLinecap="round"
          strokeDasharray={C}
          strokeDashoffset={C * (1 - pct)}
          transform="rotate(-90 52 52)"
          style={{ transition: "stroke-dashoffset .9s cubic-bezier(0.22,1,0.36,1)" }}
        />
        <text x={52} y={50} textAnchor="middle" className="gauge-pct">{Math.round(pct * 100)}%</text>
        <text x={52} y={66} textAnchor="middle" className="gauge-frac">{fmt(used)} / {fmt(cap)}</text>
      </svg>
      <span className="gauge-label">{label}</span>
    </div>
  );
}

/* ---- animated guardrail flow pipeline with icons */
function GuardrailPipeline() {
  const nodes: [typeof IcoHome, string, string][] = [
    [IcoFile, "Linear Vesting", "30 ₳ runway"],
    [IcoHex, "Smart Wallet", "NFT-gated vault"],
    [IcoShield, "4× Withdraw-0", "Guard · Audit · Period · Fee"],
    [IcoSliders, "Policy NFT", "live guardrail state"],
    [IcoSend, "Vendor", "allowlisted payee"],
  ];
  return (
    <div className="pipeline" style={{ marginTop: 14 }}>
      {nodes.map(([Icon, t, s], i) => (
        <div className="pipe-node" key={t}>
          <span className="pipe-icon"><Icon width={15} /></span>
          <span className="pipe-label">{t}</span>
          <span className="pipe-sub">{s}</span>
          {i < nodes.length - 1 && <span className="pipe-arrow">→</span>}
        </div>
      ))}
    </div>
  );
}

/* ---- compact 5-row activity feed for the overview bento */
function MiniTxFeed({ vault, onViewAll }: { vault: Record<string, any> | null; onViewAll: () => void }) {
  const txs = ((vault?.liveTxs ?? []) as LiveTx[]).slice(0, 5);
  const total = (vault?.liveTxs ?? []).length;
  if (!txs.length) return <p className="hint">Awaiting first confirmed protocol transaction…</p>;
  return (
    <>
      <div className="mini-feed">
        {txs.map((t) => (
          <div className="mini-tx" key={t.txHash}>
            <span className={`chip c-${t.category}`}>{t.category}</span>
            <span className="mini-tx-label">{t.label}</span>
            <span className="mono dim">{t.blockHeight ? `#${t.blockHeight.toLocaleString()}` : "…"}</span>
            <a className="scan" href={t.cardanoscan} target="_blank" rel="noreferrer" title="Cardanoscan">
              <IcoExternal width={13} />
            </a>
          </div>
        ))}
      </div>
      <button className="btn ghost" style={{ marginTop: 8 }} onClick={onViewAll}>
        View all {total} transactions →
      </button>
    </>
  );
}

function CopyBtn({ text, label }: { text?: string; label?: string }) {
  const [done, setDone] = useState(false);
  if (!text) return null;
  return (
    <button
      className="btn ghost"
      onClick={() => {
        navigator.clipboard?.writeText(text);
        setDone(true);
        toast(`Copied ${label ?? "value"} to clipboard`);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? <><IcoCheck width={12} style={{verticalAlign:-1}} /> Copied</> : (label ?? "copy")}
    </button>
  );
}

/* ================================================================ overview */

/* ================================================================ tx feed */

const FEED_FILTERS = [
  { id: "all", label: "All" },
  { id: "spend", label: "Spends" },
  { id: "security", label: "Security" },
  { id: "governance", label: "Governance" },
  { id: "vesting", label: "Vesting" },
  { id: "deploy", label: "Deploy" },
];

function TxFeed({ vault, filter, onFilter }: { vault: Record<string, any> | null; filter: string; onFilter: (f: string) => void }) {
  const txs = (vault?.liveTxs ?? []) as LiveTx[];
  const shown = filter === "all" ? txs : txs.filter((t) => t.category === filter);
  return (
    <div className="card txfeed">
      <div className="cg-fps">
        {FEED_FILTERS.map((f) => (
          <button
            key={f.id}
            className={`cg-fp ${filter === f.id ? "active" : ""}`}
            onClick={() => onFilter(f.id)}
          >
            {f.label}
            {f.id !== "all" && ` · ${txs.filter((t) => t.category === f.id).length}`}
          </button>
        ))}
      </div>
      {shown.length === 0 && <p className="hint">No transactions in this category yet.</p>}
      {shown.map((t) => (
        <div className="txrow" key={t.txHash}>
          <span className={`chip c-${t.category}`}>{t.category}</span>
          <span className="txlabel">
            {t.label}
            {t.amountAda ? <b className="mono"> · {t.amountAda} ₳</b> : null}
          </span>
          <span className="mono grow txhash" title={t.txHash}>{t.txHash.slice(0, 20)}…</span>
          <CopyBtn text={t.txHash} />
          {t.blockHeight ? <span className="mono dim">#{t.blockHeight.toLocaleString()}</span> : <span className="mono dim">confirming…</span>}
          {t.blockTime ? (
            <span className="mono dim">{new Date(t.blockTime * 1000).toLocaleString()}</span>
          ) : null}
          <a className="mono scan" href={t.cardanoscan} target="_blank" rel="noreferrer" title="Cardanoscan"><IcoExternal width={13} /></a>
        </div>
      ))}
    </div>
  );
}

/* ================================================================ red-team */

function ScenarioCard({ meta, r, running, onRun }: { meta: ScenarioMeta; r?: RedTeamResult; running: boolean; onRun: () => void }) {
  const cls = !r ? "dim" : r.verdict === "PASS" ? "emerald" : r.verdict === "BLOCKED ON-CHAIN" ? "crimson" : "amber";
  const cpu = r?.exUnits?.reduce((a, e) => a + e.cpu, 0);
  const mem = r?.exUnits?.reduce((a, e) => a + e.mem, 0);
  return (
    <div className={`card scenario ${running ? "is-evaluating" : ""}`}>
      <div className="row between">
        <span className={`chip ${meta.category === "happy" ? "c-spend" : "c-security"}`}>
          {meta.category === "happy" ? "HAPPY PATH" : "RED-TEAM ATTACK"}
        </span>
        <span className={`badge ${cls}`}>{r ? r.verdict : running ? "evaluating…" : "ready"}</span>
      </div>
      <p className="title">{meta.title}</p>
      <p className="invariant">{meta.summary}</p>
      <p className="mono small"><span className="chip c-deploy">{meta.validator}</span></p>
      {running && <div className="shimmer" />}
      {r?.exUnits && (
        <p className="mono small">
          cpu {(cpu! / 1e6).toFixed(1)}M · mem {(mem! / 1e3).toFixed(0)}K
          {r.txBytes ? ` · ${r.txBytes} B` : ""} · {r.ms} ms
        </p>
      )}
      {r?.phases?.map((ph, i) => (
        <p key={i} className="mono small">↳ {ph.name}: {ph.verdict}</p>
      ))}
      {r?.enforcingScript && <p className="mono small">enforcer: {r.enforcingScript}</p>}
      {r?.error && (
        <>
          <p className="small err">{cleanErr(r.error)}</p>
          <details><summary className="mono small dim">raw evaluator trace</summary>
            <pre className="code" style={{ fontSize: 10.5 }}>{r.error}</pre>
          </details>
        </>
      )}
      {r?.audit && <p className="mono small">audit seq={r.audit.seq} tip={short(r.audit.tipHash, 16)} spent={fmt(r.audit.totalSpent)}</p>}
      <button className="btn ghost" onClick={onRun} disabled={running}>{running ? "evaluating…" : "re-run"}</button>
    </div>
  );
}

/* ================================================================ audit */

function AuditPanel({ vault, tamper, onToggleTamper }: { vault: Record<string, any> | null; tamper: boolean; onToggleTamper: () => void }) {
  const chain = vault?.auditChain;
  const entries = (vault?.auditEntries ?? []) as {
    seq: number; intentHashHex: string; outflowLovelace: string; txHash?: string; tipHash?: string;
  }[];

  // Recompute the chain in the browser - real blake2b-256, same as on-chain.
  const recomputed = useMemo(() => {
    let tip = "";
    return entries.map((e, i) => {
      const outflow =
        tamper && i === entries.length - 1
          ? BigInt(e.outflowLovelace) + 1n
          : BigInt(e.outflowLovelace);
      tip = computeTipHex(tip, e.intentHashHex, outflow);
      return tip;
    });
  }, [entries, tamper]);

  const liveTip = vault?.auditState?.tipHash as string | undefined;
  const browserTip = recomputed[recomputed.length - 1];
  const verified = entries.length > 0 && browserTip === liveTip;
  return (
    <div className="grid two">
      <div className="card">
        <h3>Blake2b-256 Hash-Chained Audit Log</h3>
        <p className="hint">Each tip is recomputed in your browser: blake2b₂₅₆(prev_tip ‖ intent ‖ outflow_u64be).</p>
        <div className="audit-chain">
          <div className="audit-node genesis">GENESIS · tip ∅</div>
          {entries.map((e, i) => (
            <div key={i} className={`audit-node ${tamper && i === entries.length - 1 ? "tampered" : ""}`}>
              <span className="mono">#{e.seq}</span>
              <span>{fmt(tamper && i === entries.length - 1 ? BigInt(e.outflowLovelace) + 1n : e.outflowLovelace)}</span>
              <span className="mono dim">intent {short(e.intentHashHex, 8)}</span>
              <span className="mono">→ tip {short(recomputed[i], 10)}</span>
              {e.txHash && (
                <a className="mono scan" href={`https://preprod.cardanoscan.io/transaction/${e.txHash}`} target="_blank" rel="noreferrer"><IcoExternal width={13} /></a>
              )}
            </div>
          ))}
          {liveTip && (
            <div className={`audit-node tip ${verified ? "match" : "mismatch"}`}>
              <span className="mono">ON-CHAIN PREPROD TIP</span>
              <span className="mono">{short(liveTip, 18)}</span>
            </div>
          )}
        </div>
        {tamper && browserTip && liveTip && (
          <div className="tamper-compare">
            <div><span className="dim">corrupted tip:</span> <span className="mono">{browserTip.slice(0, 24)}…</span></div>
            <div><span className="dim">on-chain tip:</span> <span className="mono">{liveTip.slice(0, 24)}…</span></div>
            <div className="badge crimson">BLAKE2B-256 MISMATCH - TAMPERING DETECTED</div>
          </div>
        )}
        <div className="row">
          <span className={`badge ${tamper ? "crimson" : verified ? "emerald" : "dim"}`}>
            {tamper ? "TAMPERING DETECTED" : verified ? "CHAIN VERIFIED (browser recomputed)" : "awaiting chain"}
          </span>
          <button className="btn ghost" onClick={onToggleTamper}>
            {tamper ? "restore" : "simulate +1 lovelace tampering"}
          </button>
        </div>
      </div>
      <div className="card">
        <h3>Vesting Runway</h3>
        {vault?.vesting ? (
          <>
            <div className="meter">
              <label>{fmt(vault.vesting.vestedLovelace)} vested / {fmt(vault.vesting.totalLovelace)}</label>
              <div className="bar"><div className="fill" style={{ width: `${(vault.vesting.fraction * 100).toFixed(1)}%` }} /></div>
            </div>
            <dl className="kv">
              <dt>Locked remaining</dt><dd className="mono">{fmt(vault.vesting.lockedLovelace)}</dd>
              <dt>Start</dt><dd className="mono">{new Date(vault.vesting.startTime).toLocaleString()}</dd>
              <dt>End</dt><dd className="mono">{new Date(vault.vesting.endTime).toLocaleString()}</dd>
              <dt>Live script UTxO</dt><dd className="mono">{fmt(vault.vesting.liveUtxoLovelace)}</dd>
            </dl>
            <p className="hint">Claimed atomically into the vault in one transaction - the vesting script and wallet NFT compose without conflicts.</p>
          </>
        ) : (
          <p className="hint">No vesting datum on record.</p>
        )}
      </div>
    </div>
  );
}

/* ================================================================ x402 */

function X402Panel({ vault, x402, x402Hash, setX402Hash, request402, verify402, demo402, demoRunning }: {
  vault: Record<string, any> | null;
  x402: { challenge?: any; verify?: any };
  x402Hash: string;
  setX402Hash: (v: string) => void;
  request402: () => void;
  verify402: () => void;
  demo402: () => void;
  demoRunning: boolean;
}) {
  const ch = x402.challenge?.body?.challenge;
  const vr = x402.verify;
  const proofTx = vault?.autonomousProofTx as string | undefined;
  const x402Steps = [
    { label: "Request 402 Challenge", done: !!x402.challenge, active: demoRunning && !x402.challenge },
    { label: "Attach Preprod Proof Tx", done: !!vr, active: !!x402.challenge && !vr && (!!x402Hash || demoRunning) },
    { label: "On-Chain Verified (HTTP 200)", done: vr?.status === 200, active: !!vr && vr.status !== 200 },
  ];
  return (
    <>
      <div className="steps">
        {x402Steps.map((s, i) => (
          <Fragment key={s.label}>
            {i > 0 && <span className={`step-sep ${x402Steps[i - 1].done ? "done" : ""}`} />}
            <span className={`step ${s.done ? "done" : s.active ? "active" : ""}`}>
              <span className="n">{s.done ? <IcoCheck width={11} /> : i + 1}</span>{s.label}
            </span>
          </Fragment>
        ))}
      </div>
      <div className="row">
        <button className="btn" onClick={request402} disabled={demoRunning}>1 · Request Protected Feed (HTTP 402)</button>
        <input
          className="grow mono"
          placeholder="preprod txHash to verify (payment proof)"
          value={x402Hash}
          onChange={(e) => setX402Hash(e.target.value)}
        />
        {proofTx && (
          <button className="btn ghost" onClick={() => setX402Hash(proofTx)}>
            Load live proof ({short(proofTx, 10)})
          </button>
        )}
        <button className="btn accent" onClick={verify402} disabled={demoRunning}>2 · Verify Proof Tx (HTTP 200)</button>
        <button className="btn accent" onClick={demo402} disabled={demoRunning || !proofTx}>
          {demoRunning ? <span className="spin" /> : <IcoPlay width={13} />} 1-Click Live Demo (402 → 200)
        </button>
      </div>
      {ch && (
        <div className="card block x402-card">
          <div className="row between">
            <span className="badge amber">HTTP {x402.challenge.status} · PAYMENT REQUIRED</span>
            <span className="mono dim">{ch.scheme}</span>
          </div>
          <dl className="kv" style={{ marginTop: 10 }}>
            <dt>Payee</dt>
            <dd className="mono">{short(ch.payeeAddress, 40)} <CopyBtn text={ch.payeeAddress} /></dd>
            <dt>Price</dt><dd className="mono">{fmt(ch.amountLovelace)}</dd>
            <dt>Intent label</dt><dd className="mono">{ch.intentLabel}</dd>
            <dt>Intent hash (Blake2b-256)</dt><dd className="mono">{short(ch.intentHashHex, 24)} <CopyBtn text={ch.intentHashHex} /></dd>
          </dl>
          <details className="block"><summary className="mono small">raw challenge JSON</summary>
            <pre className="code">{JSON.stringify(x402.challenge, null, 2)}</pre>
          </details>
        </div>
      )}
      {vr && (
        <div className={`card block x402-card ${vr.status === 200 ? "ok" : ""}`}>
          <div className="row between">
            <span className={`badge ${vr.status === 200 ? "emerald" : "amber"}`}>
              {vr.status === 200 ? "VERIFIED ON CARDANO PREPROD" : `HTTP ${vr.status}`}
            </span>
            {vr.body?.cardanoscan && (
              <a className="mono scan" href={vr.body.cardanoscan} target="_blank" rel="noreferrer">
                receipt on Cardanoscan <IcoExternal width={12} style={{verticalAlign:-1}} />
              </a>
            )}
          </div>
          {vr.status === 200 && (
            <>
              <dl className="kv" style={{ marginTop: 10 }}>
                <dt>Payment tx</dt><dd className="mono">{short(vr.body.txHash, 24)}</dd>
                <dt>Vault address matched</dt><dd>{vr.body.vaultAddressMatched ? <span className="badge emerald">yes</span> : <span className="badge dim">n/a</span>}</dd>
              </dl>
              {vr.body.payload?.aerospaceOps && <AerospaceUnlocked ops={vr.body.payload.aerospaceOps} />}
              <h4 style={{ marginTop: 12 }}>DeFi Risk Signals (paid payload)</h4>
              <table className="vtable">
                <thead><tr><th>market</th><th>risk</th><th>note</th></tr></thead>
                <tbody>
                  {(vr.body.payload?.signals ?? []).map((s: any) => (
                    <tr key={s.market}><td className="mono">{s.market}</td><td>{s.risk}</td><td>{s.note}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {vr.status !== 200 && <p className="mono small err">{vr.body?.error}</p>}
          <details className="block"><summary className="mono small">raw verify JSON</summary>
            <pre className="code">{JSON.stringify(vr, null, 2)}</pre>
          </details>
        </div>
      )}
    </>
  );
}

/* ================================================================ contracts */

function ContractsPanel({ vault }: { vault: Record<string, any> | null }) {
  const contracts = (vault?.contracts ?? []) as ContractEntry[];
  if (!contracts.length) return <p className="hint">Deploy first with `just deploy-preprod`.</p>;
  return (
    <div className="cgrid">
      {contracts.map((c) => {
        const id = c.address ?? c.stakeAddress ?? "";
        return (
          <div className="card" key={c.name}>
            <div className="row between">
              <h4>{c.name}</h4>
              <a className="mono scan" href={c.cardanoscan} target="_blank" rel="noreferrer"><IcoExternal width={13} /></a>
            </div>
            <p className="invariant">{c.role}</p>
            <dl className="kv">
              {c.address && <><dt>address</dt><dd className="mono">{short(id, 26)} <CopyBtn text={id} /></dd></>}
              {c.stakeAddress && <><dt>stake</dt><dd className="mono">{short(id, 26)} <CopyBtn text={id} /></dd></>}
              {c.policyId && <><dt>policy id</dt><dd className="mono">{short(c.policyId, 18)} <CopyBtn text={c.policyId} /></dd></>}
              {c.scriptHash && <><dt>script hash</dt><dd className="mono">{short(c.scriptHash, 18)} <CopyBtn text={c.scriptHash} /></dd></>}
              {c.refUtxo && <><dt>CIP-33 ref</dt><dd className="mono">{short(c.refUtxo, 22)} <CopyBtn text={c.refUtxo} /></dd></>}
            </dl>
          </div>
        );
      })}
    </div>
  );
}

/* ================================================================ CIP-30 */

function ActionsPanel({ vault, walletApi, buildTx, txOut, txStep, txScan }: {
  vault: Record<string, any> | null;
  walletApi: WalletApi | null;
  buildTx: (action: string, extra?: Record<string, string>) => void;
  txOut: string;
  txStep: number;
  txScan: string;
}) {
  const [depAmt, setDepAmt] = useState("2");
  const [spendAmt, setSpendAmt] = useState("4");
  const [intentLabel, setIntentLabel] = useState("aegis:agent_payment");
  const intentPreview = useMemo(() => intentOfLabel(intentLabel), [intentLabel]);
  const vendor = (vault?.actors?.vendorAddress ?? "") as string;
  if (!walletApi) {
    return <p className="hint">Connect a CIP-30 wallet (top right) to build, sign and submit real Preprod transactions.</p>;
  }
  const ada = (s: string) => String(Math.round(Number(s || "0") * 1e6));
  return (
    <>
      <div className="grid two">
        <div className="card">
          <h3>Deposit → Vault</h3>
          <div className="row">
            <input className="grow" value={depAmt} onChange={(e) => setDepAmt(e.target.value)} placeholder="ADA amount" />
            <button className="btn" onClick={() => buildTx("deposit", { depositLovelace: ada(depAmt) })}>
              Deposit {depAmt} ₳
            </button>
          </div>
        </div>
        <div className="card">
          <h3>Agent Spend → Vendor</h3>
          <input className="grow mono" style={{ width: "100%" }} value={vendor} readOnly />
          <div className="row" style={{ marginTop: 8 }}>
            <input value={spendAmt} onChange={(e) => setSpendAmt(e.target.value)} placeholder="ADA" />
            <input className="grow" value={intentLabel} onChange={(e) => setIntentLabel(e.target.value)} placeholder="intent label" />
          </div>
          <p className="mono small" style={{ margin: "8px 0" }}>intent blake2b₂₅₆: {intentPreview}</p>
          <button
            className="btn"
            onClick={() =>
              buildTx("spend", {
                payoutAddress: vendor,
                payoutLovelace: ada(spendAmt),
                intentHashHex: intentPreview,
              })
            }
          >
            Build Agent Spend {spendAmt} ₳
          </button>
        </div>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn" onClick={() => buildTx("emergencyPause")}>Guardian EmergencyPause</button>
        <button className="btn" onClick={() => buildTx("atomicVestingClaim")}>Atomic Vesting Claim → Vault</button>
      </div>
      {txStep > 0 && (
        <div className="steps" style={{ marginTop: 14 }}>
          {["Building Plutus V3 Tx", "Sign in Wallet", "Broadcasting to Preprod", "Submitted ✓"].map((s, i) => (
            <Fragment key={s}>
              {i > 0 && <span className={`step-sep ${txStep > i + 1 || txStep === 4 ? "done" : ""}`} />}
              <span className={`step ${txStep === i + 1 ? "active" : txStep > i + 1 ? "done" : ""}`}>
                <span className="n">{txStep > i + 1 ? <IcoCheck width={11} /> : txStep === i + 1 ? <span className="spin" style={{ margin: 0 }} /> : i + 1}</span>
                {s}
              </span>
            </Fragment>
          ))}
          {txStep === 4 && txScan && (
            <a className="mono scan" href={txScan} target="_blank" rel="noreferrer" style={{ marginLeft: 10 }}>
              view on Cardanoscan <IcoExternal width={12} style={{verticalAlign:-1}} />
            </a>
          )}
        </div>
      )}
      {txOut && <pre className="code block">{txOut}</pre>}
    </>
  );
}

/* ================================================================ sandbox */

type SandboxResult = {
  verdict: "PASS" | "BLOCKED ON-CHAIN";
  reason: string;
  invariant: string;
  enforcingScript?: string;
  enforcingValidator?: string;
  intentHashHex: string;
  amountLovelace: string;
  exUnits?: { tag: string; index: number; mem: number; cpu: number }[];
  txBytes?: number;
  ms: number;
  audit?: { seq: number; tipHash: string; totalSpent: string };
};

function SandboxPanel({ provider, aerospace, seedMemo, onSeedConsumed }: {
  provider: ProviderSel;
  aerospace: Record<string, any> | null;
  seedMemo: string | null;
  onSeedConsumed: () => void;
}) {
  const [amt, setAmt] = useState(5);
  const [payee, setPayee] = useState<"vendor" | "attacker" | "change_siphon">("vendor");
  const [guardian, setGuardian] = useState(false);
  const [paused, setPaused] = useState(false);
  const [memo, setMemo] = useState("Pay x402 Cardano risk oracle invoice #42");
  const [res, setRes] = useState<SandboxResult | null>(null);
  const [busy, setBusy] = useState(false);
  const intentPreview = useMemo(() => intentOfLabel(memo || "aegis:sandbox"), [memo]);

  useEffect(() => {
    if (seedMemo) {
      setMemo(seedMemo);
      onSeedConsumed();
    }
  }, [seedMemo, onSeedConsumed]);

  const snapShort = aerospace?.snapshotHashHex ? String(aerospace.snapshotHashHex).slice(0, 8) : null;
  const applyPreset = (p: { amt: number; payee: "vendor" | "attacker" | "change_siphon"; guardian: boolean; paused: boolean; memo: string }) => {
    setAmt(p.amt);
    setPayee(p.payee);
    setGuardian(p.guardian);
    setPaused(p.paused);
    setMemo(p.memo);
    toast(`Preset loaded: ${p.amt} ADA to ${p.payee === "vendor" ? "approved vendor" : p.payee === "attacker" ? "attacker" : "change siphon"}`);
  };
  const aeroPresets = [
    { label: "Flight-Alert x402 (4 ADA)", amt: 4, payee: "vendor" as const, guardian: false, paused: false, memo: `x402 FAA/Launch telemetry pass | snap:${snapShort ?? "pending"}` },
    { label: "Emergency Rebook (12 ADA + Guardian)", amt: 12, payee: "vendor" as const, guardian: true, paused: false, memo: "Flight delay hotel & rebook | Guardian co-signed" },
    { label: "Fake Booking Phish (3 ADA)", amt: 3, payee: "attacker" as const, guardian: false, paused: false, memo: "Prompt-injected fake airline checkout" },
    { label: "FAA Ground Stop Freeze", amt: 2, payee: "vendor" as const, guardian: false, paused: true, memo: "EmergencyPause active during airport ground stop" },
  ];

  // Live zone - autonomous < 10 ₳, escalation ≥ 10 ₳, period-cap breach > 20 ₳.
  const zone = amt < 10 ? "auto" : amt <= 20 ? "esc" : "cap";
  const zoneColor = { auto: "var(--ok)", esc: "var(--gold)", cap: "var(--danger)" }[zone];
  const zoneLabel = {
    auto: "AUTONOMOUS ZONE",
    esc: "ESCALATION ZONE - needs guardian",
    cap: "PERIOD CAP BREACH",
  }[zone];

  // Local optimistic prediction - mirrors the on-chain invariant ordering.
  const predicted =
    paused || payee !== "vendor" || amt > 20 || (amt >= 10 && !guardian)
      ? "BLOCKED ON-CHAIN"
      : "PASS";

  const exec = async () => {
    setBusy(true);
    try {
      const out = await apiPost<{ result: SandboxResult }>(
        "/api/redteam/custom",
        {
          amountAda: amt,
          payeeMode: payee,
          guardianCoSign: guardian,
          circuitBreakerPaused: paused,
          intentMemo: memo,
        },
        provider,
      );
      setRes(out.result);
      toast(
        out.result.verdict === "PASS"
          ? `Plutus V3 PASS - ${amt} ₳ released to vendor`
          : `BLOCKED ON-CHAIN by ${out.result.enforcingValidator ?? "the guardrails"}`,
        out.result.verdict === "PASS" ? "ok" : "err",
      );
    } catch (e) {
      toast(`Sandbox error: ${e}`, "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="card sandbox"
      style={{ marginBottom: 18, ["--zone" as string]: zoneColor }}
    >
      <div className="sandbox-head">
        <h3>Interactive Plutus V3 Sandbox: Try to Break the Vault</h3>
        <span
          className="badge zone-badge"
          style={{
            color: zoneColor,
            borderColor: zoneColor,
            background: "transparent",
          }}
        >
          {zoneLabel}
        </span>
      </div>
      <p className="hint">
        Every run builds a real Cardano transaction and evaluates it through the actual
        compiled validators. Dial up an attack and watch the on-chain guardrails fire.
      </p>

      <div className="preset-row">
        <span className="preset-label"><IcoPlane width={13} /> Travel & Aerospace Agent Presets</span>
        {aeroPresets.map((p) => (
          <button key={p.label} className="btn ghost preset" onClick={() => applyPreset(p)}>
            {p.label}
          </button>
        ))}
      </div>

      <div className="slider-row">
        <input
          type="range" min={1} max={30} step={1} value={amt}
          onChange={(e) => setAmt(Number(e.target.value))}
        />
        <span className="amt-readout" style={{ color: zoneColor }}>{amt} ₳</span>
      </div>
      <div className="marker-row">
        <span className="mk" style={{ left: "32%" }}>▲ 10 ₳ escalation</span>
        <span className="mk2" style={{ left: "66%" }}>▲ 20 ₳ period cap</span>
      </div>

      <div className="sb-grid">
        <div className="sb-field">
          <label>Destination</label>
          <div className="seg">
            {([
              ["vendor", "Approved Vendor"],
              ["attacker", "Unapproved Attacker"],
              ["change_siphon", "Fee-Payer Change Siphon"],
            ] as const).map(([id, label]) => (
              <button key={id} className={`btn ${payee === id ? "on" : ""}`} onClick={() => setPayee(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="sb-field">
          <label>Context</label>
          <div className="seg">
            <button className={`btn ${guardian ? "on" : ""}`} onClick={() => setGuardian(!guardian)}>
              Guardian Co-Sign {guardian ? "ON" : "OFF"}
            </button>
            <button className={`btn ${paused ? "on" : ""}`} onClick={() => setPaused(!paused)}>
              Circuit Breaker {paused ? "PAUSED" : "ARMED"}
            </button>
          </div>
        </div>
      </div>

      <div className="sb-field">
        <div className="row between" style={{ marginBottom: 4 }}>
          <label>Agent Intent Memo</label>
          {aerospace?.snapshotHashHex && (
            <button
              className="btn ghost small-btn"
              onClick={() => {
                setMemo(`aerospace-ops:${String(aerospace.snapshotHashHex).slice(0, 16)}`);
                toast("Live FAA + Launch snapshot loaded");
              }}
            >
              <IcoGlobe width={12} /> Commit Live FAA/Launch Hash
            </button>
          )}
        </div>
        <input className="grow" style={{ width: "100%" }} value={memo} onChange={(e) => setMemo(e.target.value)} />
        <p className="mono small" style={{ marginTop: 6 }}>blake2b₂₅₆: {intentPreview}</p>
      </div>

      <div className="row" style={{ marginTop: 10 }}>
        <button className="btn accent" onClick={exec} disabled={busy}>
          {busy ? <span className="spin" /> : <IcoPlay width={13} />} Execute Real Plutus V3 Transaction
        </button>
        <span className={`badge predict ${predicted === "PASS" ? "emerald" : "crimson"}`}>
          predicted: {predicted}
        </span>
      </div>

      {busy && <div className="shimmer" />}
      {res && (
        <div
          className={`card block sb-result ${res.verdict === "PASS" ? "pass" : "blocked"}`}
          style={{ background: "var(--bg-deep)" }}
        >
          <div className="row between">
            <span className={`badge ${res.verdict === "PASS" ? "emerald" : "crimson"}`}>{res.verdict}</span>
            <span className="mono dim">{res.ms} ms</span>
          </div>
          <p style={{ margin: "10px 0 6px" }}>{res.reason}</p>
          <p className="invariant">{res.invariant}</p>
          {res.exUnits && (() => {
            const cpu = res.exUnits!.reduce((a, e) => a + e.cpu, 0);
            const mem = res.exUnits!.reduce((a, e) => a + e.mem, 0);
            return (
              <div className="exline">
                <span className="mono small">CPU {(cpu / 1e6).toFixed(1)}M</span>
                <div className="exbar"><i style={{ width: `${Math.min(100, cpu / 3e7)}%` }} /></div>
                <span className="mono small">MEM {(mem / 1e3).toFixed(0)}K</span>
                <div className="exbar mem"><i style={{ width: `${Math.min(100, mem / 1.5e5)}%` }} /></div>
                {res.txBytes && <span className="mono small dim" style={{ gridColumn: "1 / -1" }}>{res.txBytes} B tx</span>}
              </div>
            );
          })()}
          {res.enforcingValidator && (
            <p className="mono small">enforcing validator: {res.enforcingValidator} ({short(res.enforcingScript, 16)})</p>
          )}
          {res.audit && (
            <p className="mono small">
              audit seq={res.audit.seq} · tip {short(res.audit.tipHash, 16)} · spent {fmt(res.audit.totalSpent)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/* ================================================================ devx sdk */

const DEVX_SNIPPETS: { id: string; label: string; code: string }[] = [
  {
    id: "meshjs",
    label: "MeshJS SDK",
    code: `import { aegisSpendParts } from "aegis-vault-off-chain";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex } from "@noble/hashes/utils";

// The guardrail vault composes ContractsLibrary spenders with
// AegisVault's custom withdraw-0 validators in ONE atomic tx.
const parts = aegisSpendParts(world, {
  payoutAddress: VENDOR_ADDR,
  payoutLovelace: 4_000_000n,   // 4 ₳ - under the 10 ₳ escalation threshold
  intentHashHex: bytesToHex(blake2b(new TextEncoder().encode(
    "pay x402 risk-oracle invoice #42",
  ), { dkLen: 32 })),
});
tx.attach(parts);  // guard · audit · period-limit · fee-cap all evaluated
const signed = await wallet.signTx(tx, true);
const txHash = await wallet.submitTx(signed);      // → Cardano Preprod`,
  },
  {
    id: "curl",
    label: "x402 Live cURL",
    code: `# 1. Agent hits the paywalled feed → HTTP 402 Payment Required
curl -i https://hackathon.creativegrace.tech/devX/api/x402/intelligence

# 2. Attach a real vault-approved Preprod payment tx → HTTP 200 + payload
curl -s "https://hackathon.creativegrace.tech/devX/api/x402/intelligence\\
?txHash=08fde3247343ef8c3a316c0415f2d7df9a3536668c8bc894cb19e5d60b9502f9"

# → { "verified": true, "vaultAddressMatched": true, "payload": { ... signals } }`,
  },
  {
    id: "mcp",
    label: "AI Agent MCP Tool",
    code: `{
  "name": "aegis_pay_vendor",
  "description": "Pay an allowlisted vendor from the AegisVault smart-wallet on Cardano Preprod. Every spend is validated on-chain against the guard, audit, period-limit and fee-cap withdraw-0 spenders.",
  "input_schema": {
    "type": "object",
    "properties": {
      "amountAda": {
        "type": "number",
        "description": "Amount in ADA. Spends >= 10 ADA require the guardian co-signature; >= 20 ADA exceed the rolling period cap.",
        "minimum": 0.1, "maximum": 20
      },
      "vendorAddress": {
        "type": "string",
        "description": "Preprod address - must already be on the on-chain allowed_payees list."
      },
      "intentMemo": {
        "type": "string",
        "description": "Human-readable reason; hashed to a 32-byte Blake2b-256 intent committed on-chain."
      }
    },
    "required": ["amountAda", "vendorAddress", "intentMemo"]
  }
}`,
  },
];

function DevXPanel() {
  const [tab, setTab] = useState("meshjs");
  const cur = DEVX_SNIPPETS.find((s) => s.id === tab)!;
  return (
    <div className="card">
      <div className="devx-tabs">
        {DEVX_SNIPPETS.map((s) => (
          <button key={s.id} className={`btn ${tab === s.id ? "on" : ""}`} onClick={() => setTab(s.id)}>
            {s.label}
          </button>
        ))}
      </div>
      <div className="code-wrap">
        <CopyBtn text={cur.code} label="snippet" />
        <pre className="code">{cur.code}</pre>
      </div>
      {tab === "curl" && (
        <p className="hint" style={{ marginTop: 10 }}>
          Works against the live deployment right now - paste into any terminal.
        </p>
      )}
    </div>
  );
}

/* ============================================================ aerospace ops */

function AerospaceCard({ aerospace, onUseInSandbox }: {
  aerospace: Record<string, any> | null;
  onUseInSandbox: () => void;
}) {
  if (!aerospace) {
    return (
      <div className="card aero-card">
        <h3><IcoPlane width={15} /> Live Travel & Aerospace Ops (FAA + Orbital Feeds)</h3>
        <p className="hint">Loading live feeds…</p>
      </div>
    );
  }
  const faa = aerospace.faa ?? {};
  const launches = aerospace.launches ?? {};
  const weather = aerospace.weather ?? {};
  const delays: any[] = faa.activeDelays ?? [];
  return (
    <div className="card aero-card">
      <div className="row between">
        <h3><IcoPlane width={15} /> Live Travel & Aerospace Ops (FAA + Orbital Feeds)</h3>
        <span className="mono small dim">snapshot {aerospace.retrievedAt ? new Date(aerospace.retrievedAt).toLocaleTimeString() : "-"}</span>
      </div>
      <div className="aero-grid">
        <div className="aero-col">
          <div className="aero-head">
            <IcoGlobe width={13} /> FAA Airport Status
            {faa.mode === "live"
              ? <span className="badge emerald">LIVE</span>
              : <span className="badge dim">unavailable</span>}
          </div>
          {faa.mode === "live" ? (
            delays.length ? (
              <>
                <p className="aero-big warn-text">{delays.length} active {delays.length === 1 ? "delay" : "delays"}</p>
                <p className="mono small">
                  {delays[0].airport} · {delays[0].type}
                  {delays[0].avgDelay ? ` · avg ${delays[0].avgDelay}` : ""}
                  {delays[0].reason ? ` · ${delays[0].reason}` : ""}
                </p>
              </>
            ) : (
              <p className="aero-big ok-text">US NAS Normal</p>
            )
          ) : (
            <p className="hint">FAA upstream unavailable{faa.error ? `: ${faa.error}` : ""}</p>
          )}
          {faa.updateTime && <p className="mono small dim">FAA update: {faa.updateTime}</p>}
        </div>
        <div className="aero-col">
          <div className="aero-head">
            <IcoRocket width={13} /> Next Orbital Launches
            {launches.mode === "live"
              ? <span className="badge emerald">LIVE</span>
              : <span className="badge dim">unavailable</span>}
          </div>
          {launches.mode === "live" ? (
            (launches.upcoming ?? []).slice(0, 2).map((l: any) => (
              <div className="aero-launch" key={l.name}>
                <div className="row between">
                  <b className="aero-launch-name">{l.name}</b>
                  <span className="badge gold">{l.status}</span>
                </div>
                <p className="mono small dim">{l.provider}{l.pad ? ` · ${l.pad}` : ""}</p>
                <p className="mono small">NET {l.net ? new Date(l.net).toUTCString().replace("GMT", "UTC") : "TBD"}</p>
              </div>
            ))
          ) : (
            <p className="hint">Launch Library unavailable{launches.error ? `: ${launches.error}` : ""}</p>
          )}
        </div>
        <div className="aero-col">
          <div className="aero-head">
            <IcoActivity width={13} /> Aviation Weather (METAR)
            {weather.mode === "live"
              ? <span className="badge emerald">LIVE</span>
              : <span className="badge dim">AWC upstream unavailable</span>}
          </div>
          {weather.mode === "live" ? (
            <div className="aero-metars">
              {(weather.stations ?? []).slice(0, 4).map((m: any) => (
                <span key={m.icao} className={`badge ${m.fltCat === "VFR" ? "emerald" : m.fltCat ? "amber" : "dim"}`}>
                  {m.icao} {m.fltCat ?? ""}{m.tempC != null ? ` ${Math.round(m.tempC)}°C` : ""}{m.windKt != null ? ` ${Math.round(m.windKt)}kt` : ""}
                </span>
              ))}
            </div>
          ) : (
            <p className="hint">METAR feed unavailable{weather.error ? `: ${weather.error}` : ""}</p>
          )}
        </div>
      </div>
      <div className="row between aero-foot">
        <div className="row">
          <span className="mono small dim">Snapshot commitment (Blake2b-256):</span>
          <span className="mono small">{short(aerospace.snapshotHashHex, 20)}</span>
          <CopyBtn text={aerospace.snapshotHashHex} label="snapshot hash" />
        </div>
        <button className="btn accent" onClick={onUseInSandbox} disabled={!aerospace.snapshotHashHex}>
          <IcoShield width={13} /> Use Live Snapshot in Plutus V3 Sandbox
        </button>
      </div>
    </div>
  );
}

function AerospaceUnlocked({ ops }: { ops: Record<string, any> }) {
  const faa = ops.faa ?? {};
  const launches = ops.launches ?? {};
  const delays: any[] = faa.activeDelays ?? [];
  return (
    <div className="aero-unlocked">
      <h4 style={{ marginTop: 12 }}><IcoPlane width={14} /> Unlocked Live Aerospace & Travel Feed</h4>
      <div className="aero-grid" style={{ marginTop: 8 }}>
        <div className="aero-col">
          <div className="aero-head">FAA Status {faa.mode === "live" ? <span className="badge emerald">LIVE</span> : <span className="badge dim">unavailable</span>}</div>
          {faa.mode === "live" ? (
            <p className="mono small">{delays.length ? `${delays.length} active delays · first: ${delays[0].airport} (${delays[0].type})` : "US NAS Normal · no active delays"}</p>
          ) : (
            <p className="mono small dim">upstream unavailable</p>
          )}
        </div>
        <div className="aero-col">
          <div className="aero-head">Orbital Launches {launches.mode === "live" ? <span className="badge emerald">LIVE</span> : <span className="badge dim">unavailable</span>}</div>
          {(launches.upcoming ?? []).slice(0, 2).map((l: any) => (
            <p className="mono small" key={l.name}>{l.name} · {l.provider} · NET {l.net ? new Date(l.net).toUTCString().replace("GMT", "UTC") : "TBD"}</p>
          ))}
        </div>
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <span className="mono small dim">Live snapshot (Blake2b-256):</span>
        <span className="mono small">{short(ops.snapshotHashHex, 20)}</span>
        <CopyBtn text={ops.snapshotHashHex} label="snapshot hash" />
      </div>
    </div>
  );
}
