import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  API_BASE,
  apiGet,
  apiPost,
  type ContractEntry,
  type Health,
  type LiveTx,
  type ProviderSel,
  type RedTeamResult,
  type ScenarioMeta,
} from "./api";

const fmt = (n?: string | number | bigint) =>
  n == null ? "—" : (Number(n) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " ₳";
const short = (s?: string, n = 12) => (s ? s.slice(0, n) + "…" : "—");

/** tip = blake2b_256(prev_tip ‖ intent ‖ outflow_u64be) — mirrors the on-chain validator. */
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

const NAV = [
  { id: "overview", label: "Overview" },
  { id: "feed", label: "Live Tx Feed" },
  { id: "redteam", label: "Red-Team Lab" },
  { id: "audit", label: "Audit & Vesting" },
  { id: "x402", label: "x402 Gateway" },
  { id: "contracts", label: "Contracts" },
  { id: "actions", label: "CIP-30 Actions" },
];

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
  const [activeSection, setActiveSection] = useState("overview");
  const autoRan = useRef(false);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("cg-theme", theme);
  }, [theme]);

  const refresh = useCallback(async (sel: ProviderSel = provider) => {
    try {
      setHealth(await apiGet("/api/health", sel));
      setVault(await apiGet("/api/vault/state", sel));
      setSyncedAt(Date.now());
      setVaultErr("");
    } catch (e) {
      setVaultErr(String(e));
    }
  }, [provider]);

  const runScenario = useCallback(async (name: string) => {
    setRunning((r) => ({ ...r, [name]: true }));
    try {
      const out = await apiPost<{ results: RedTeamResult[] }>(
        "/api/redteam/run",
        { scenario: name },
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

  // Scroll-spy for the rail nav.
  useEffect(() => {
    const onScroll = () => {
      let current = NAV[0].id;
      for (const n of NAV) {
        const el = document.getElementById(n.id);
        if (el && el.getBoundingClientRect().top < 140) current = n.id;
      }
      setActiveSection(current);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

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
    const api = await w.enable();
    setWalletApi(api);
    setWalletName(name);
    setWalletMenuOpen(false);
    const addrs = await api.getUsedAddresses();
    const raw = addrs[0] ?? (await api.getChangeAddress?.());
    setWalletAddr(raw ?? "");
  };

  const request402 = async () => {
    const r = await fetch(`${API_BASE}/api/x402/intelligence`, { headers: headers(provider) });
    const body = await r.json();
    setX402((x) => ({ ...x, challenge: { status: r.status, headers: r.headers.get("x-payment-required"), body } }));
  };

  const verify402 = async () => {
    const r = await fetch(
      `${API_BASE}/api/x402/intelligence?txHash=${encodeURIComponent(x402Hash.trim())}`,
      { headers: headers(provider) },
    );
    const body = await r.json();
    setX402((x) => ({ ...x, verify: { status: r.status, body } }));
  };

  const buildTx = async (action: string, extra?: Record<string, string>) => {
    setTxOut(`building ${action}…`);
    const out = await apiPost<Record<string, unknown>>(
      "/api/tx/build",
      { action, walletAddress: walletAddr, ...extra },
      provider,
    );
    if (out.unsignedTx && walletApi) {
      try {
        const signed = await walletApi.signTx(String(out.unsignedTx), true);
        const hash = await walletApi.submitTx(signed);
        setTxOut(`submitted → ${hash}`);
      } catch (e) {
        setTxOut(`sign/submit failed: ${e}`);
      }
    } else {
      setTxOut(JSON.stringify(out).slice(0, 400));
    }
  };

  const providerActive = provider.kind || health?.provider || "none";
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
          <span className="logo">⬡</span>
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
              className={activeSection === n.id ? "active" : ""}
              onClick={() => setRailOpen(false)}
            >
              {n.label}
            </a>
          ))}
        </nav>
        <div className="rail-links">
          <a href={`${API_BASE}/pitch/AegisVault-Pitch.pdf`} target="_blank" rel="noreferrer">
            ▸ Pitch Deck PDF
          </a>
          <a href="https://github.com/DrDanielGrace/aegis-vault" target="_blank" rel="noreferrer">
            ▸ GitHub Repo
          </a>
          <a href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
            ▸ ← Hackathon Hub
          </a>
        </div>
        <div className="rail-bottom">
          <button className="btn ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? "☀ Warm Archival Paper" : "☾ Midnight Flight Deck"}
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              setDrawerOpen(true);
              setRailOpen(false);
            }}
          >
            ◈ Provider Settings
          </button>
        </div>
      </aside>
      {railOpen && <div className="rail-scrim" onClick={() => setRailOpen(false)} />}

      {/* ------------------------------------------------ main column */}
      <div className="cg-main">
        <div className="cg-topbar">
          <button className="btn ghost" onClick={() => setRailOpen(true)}>☰</button>
          <span className="mono">⬡ AegisVault</span>
          {vault?.chainTip && <span className="cg-dot" />}
        </div>

        <header className="topbar">
          <div className="brand">
            <div>
              <div className="eyebrow">Creative Grace Studios · Cardano DevX Hackathon</div>
              <h1>AegisVault</h1>
              <span className="sub">On-chain guardrail smart wallet for autonomous agents · Cardano Preprod</span>
            </div>
          </div>
          <div className="top-right">
            <span className="pill net">{health?.network ?? "preprod"} · {providerActive}</span>
            {vault?.chainTip && (
              <span className={`pill live ${autoSync ? "" : "paused"}`}>
                <span className="cg-dot" />
                LIVE PREPROD SYNC · Block #{vault.chainTip.height.toLocaleString()}
                {syncedAgo != null ? ` · Synced ${syncedAgo}s ago` : ""}
              </span>
            )}
            <button className="pill dim" onClick={() => refresh()}>sync now</button>
            <button className="pill dim" onClick={() => setAutoSync(!autoSync)}>
              auto-sync {autoSync ? "on" : "off"}
            </button>
            {walletName ? (
              <span className="pill wallet">◉ {walletName}</span>
            ) : (
              <span className="wallet-menu">
                <button className="pill dim" onClick={() => setWalletMenuOpen(!walletMenuOpen)}>
                  connect wallet ▸
                </button>
                {walletMenuOpen && (
                  <span className="wallet-list">
                    {detectedWallets.length
                      ? detectedWallets.map((w) => (
                          <button key={w} onClick={() => connect(w)}>{w}</button>
                        ))
                      : <em>no CIP-30 wallet detected</em>}
                  </span>
                )}
              </span>
            )}
          </div>
        </header>

        <main>
          {/* 5-tile KPI strip */}
          <div className="grid kpis">
            <div className="card kpi">
              <div className="k">Live Vault Balance</div>
              <div className="v accent">{vault?.wallet ? fmt(vault.wallet.balanceLovelace) : "—"}</div>
            </div>
            <div className="card kpi">
              <div className="k">Circuit Breaker</div>
              <div className={`v ${vault?.policy?.paused ? "warn" : "ok"}`}>
                {vault?.policy ? (vault.policy.paused ? "PAUSED" : "ARMED") : "—"}
              </div>
              {vault?.pendingPolicy && <div className="k" style={{ marginTop: 4 }}>unpause proposed</div>}
            </div>
            <div className="card kpi">
              <div className="k">Verified Audit Chain</div>
              <div className={`v ${vault?.auditChain?.verified ? "ok" : ""}`}>
                {vault?.auditChain?.verified
                  ? `seq ${vault.auditState?.seq ?? "?"} · ${fmt(vault.auditState?.totalSpent)}`
                  : "—"}
              </div>
            </div>
            <div className="card kpi">
              <div className="k">On-Chain Security Proofs</div>
              <div className="v ok">538 Aiken checks</div>
            </div>
            <div className="card kpi">
              <div className="k">Live Preprod Tip</div>
              <div className="v accent">
                {vault?.chainTip ? `#${vault.chainTip.height.toLocaleString()}` : "—"}
              </div>
              {vault?.chainTip && <div className="k" style={{ marginTop: 4 }}>slot {vault.chainTip.slot.toLocaleString()}</div>}
            </div>
          </div>

          <Section title="Overview — Guardrail Stack" id="overview">
            <OverviewPanel vault={vault} error={vaultErr} />
          </Section>

          <Section title="Live Preprod Protocol Transactions" id="feed">
            <TxFeed vault={vault} filter={feedFilter} onFilter={setFeedFilter} />
          </Section>

          <Section title="Plutus V3 Red-Team Lab" id="redteam">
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
                `${proofCount} / 7 proven — run the gauntlet`
              )}
            </div>
            <div className="row between">
              <p className="hint">
                Every verdict comes from <b>real compiled Plutus V3 script execution</b> —
                OfflineEvaluatorScalus on the actual blueprint validators. Zero mocks.
              </p>
              <button className="btn accent" onClick={() => runScenario("all")} disabled={running.all}>
                {running.all ? "Running…" : "▶ Re-Run All 7"}
              </button>
            </div>
            <div className="grid cards">
              {(health?.scenarioMeta ?? []).map((m) => (
                <ScenarioCard
                  key={m.id}
                  meta={m}
                  r={results[m.id]}
                  running={!!running[m.id] || !!running.all}
                  onRun={() => runScenario(m.id)}
                />
              ))}
            </div>
          </Section>

          <Section title="Cryptographic Audit Chain & Vesting Runway" id="audit">
            <AuditPanel vault={vault} tamper={tamper} onToggleTamper={() => setTamper(!tamper)} />
          </Section>

          <Section title="x402 — AI Agent Payment Gateway (HTTP 402)" id="x402">
            <X402Panel
              vault={vault}
              x402={x402}
              x402Hash={x402Hash}
              setX402Hash={setX402Hash}
              request402={request402}
              verify402={verify402}
            />
          </Section>

          <Section title="Deployed Contracts — Cardano Preprod" id="contracts">
            <ContractsPanel vault={vault} />
          </Section>

          <Section title="CIP-30 Wallet Actions" id="actions">
            <ActionsPanel
              vault={vault}
              walletApi={walletApi}
              buildTx={buildTx}
              txOut={txOut}
            />
          </Section>
        </main>
        <footer className="footer">
          <span>⬡ AegisVault · Daniel Grace — Creative Grace · Cardano DevX Hackathon</span>
          <a href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
            hackathon.creativegrace.tech ↗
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
              <button className="btn ghost" onClick={() => setDrawerOpen(false)}>✕</button>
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
              className="grow"
              placeholder="custom URL (optional — e.g. another Demeter instance)"
              value={provider.url}
              onChange={(e) => setProvider({ ...provider, url: e.target.value })}
              style={{ width: "100%" }}
            />
            <p className="hint">
              Demeter default: <code>https://cardano-preprod.blockfrost-m1.dmtr.host</code> —
              the key is sent as the <code>dmtr-api-key</code> header on server-side calls.
            </p>
            <div className="row">
              <button
                className="btn accent"
                onClick={async () => {
                  setDrawerOpen(false);
                  await refresh(provider);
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
                }}
              >
                Reset to server default
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function headers(sel?: ProviderSel): Record<string, string> {
  if (!sel?.kind) return {};
  return { "x-provider-kind": sel.kind, "x-provider-key": sel.key, "x-provider-url": sel.url };
}

function Section({ title, id, children }: { title: string; id: string; children: React.ReactNode }) {
  return (
    <section className="section" id={id}>
      <h2>{title}</h2>
      {children}
    </section>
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
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? "Copied ✓" : (label ?? "copy")}
    </button>
  );
}

/* ================================================================ overview */

function OverviewPanel({ vault, error }: { vault: Record<string, any> | null; error: string }) {
  if (error) return <p className="hint err">API error: {error}</p>;
  if (!vault) return <p className="hint">Loading…</p>;
  if (vault.deployed === false) return <p className="hint">{vault.message}</p>;
  if (!vault.wallet) return <p className="hint">{vault.message ?? "Vault not found on Preprod"}</p>;
  const p = vault.policy ?? {};
  const ps = vault.periodState ?? {};
  const audit = vault.auditState ?? {};
  const cfg = vault.config ?? {};
  const cap = Number(cfg.periodCap ?? 0) || 20_000_000;
  const lifetime = Number(cfg.lifetimeCap ?? 0) || 50_000_000;
  const spent = Number(ps.accSpend ?? 0);
  const total = Number(audit.totalSpent ?? 0);
  const pend = vault.pendingPolicy;
  return (
    <>
      <div className="pipeline card">
        {[
          ["Linear Vesting", "30 ₳ runway"],
          ["Smart Wallet", "NFT-gated vault"],
          ["4× Withdraw-0", "Guard · Audit · Period · Fee"],
          ["Policy NFT", "live guardrail state"],
          ["Vendor", "allowlisted payee"],
        ].map(([t, s], i) => (
          <div className="pipe-node" key={t}>
            <span className="pipe-label">{t}</span>
            <span className="pipe-sub">{s}</span>
            {i < 4 && <span className="pipe-arrow">→</span>}
          </div>
        ))}
      </div>
      <div className="grid two">
        <div className="card">
          <h3>Guardrail Stack</h3>
          <dl className="kv">
            <dt>Balance</dt><dd className="mono">{fmt(vault.wallet.balanceLovelace)}</dd>
            <dt>Circuit breaker</dt>
            <dd><span className={p.paused ? "badge crimson" : "badge emerald"}>{p.paused ? "PAUSED" : "ARMED"}</span></dd>
            <dt>Escalation threshold</dt><dd className="mono">{fmt(p.escalationThreshold)}</dd>
            <dt>Approved payees</dt>
            <dd className="mono">{(p.allowedPayees ?? []).map((x: any) => short(x.hash, 10)).join(", ") || "—"}</dd>
            <dt>Guardian</dt><dd className="mono">{short(p.guardian?.hash, 10)}</dd>
          </dl>
          {pend && (
            <div className="gov-banner">
              ◔ Pending on-chain proposal: <b>paused → {String(pend.next?.paused)}</b>
              {pend.nextApply ? ` · applies ≥ ${new Date(pend.nextApply).toLocaleString()}` : ""}
            </div>
          )}
        </div>
        <div className="card">
          <h3>Caps (live policy)</h3>
          <div className="meter">
            <label>Rolling period spend — {fmt(ps.accSpend)} / {fmt(cap)}</label>
            <div className="bar"><div className="fill" style={{ width: `${Math.min(100, (spent / cap) * 100)}%` }} /></div>
          </div>
          <div className="meter">
            <label>Lifetime spend — {fmt(audit.totalSpent)} / {fmt(lifetime)}</label>
            <div className="bar"><div className="fill amber" style={{ width: `${Math.min(100, (total / lifetime) * 100)}%` }} /></div>
          </div>
          <dl className="kv">
            <dt>Audit seq</dt><dd className="mono">{audit.seq ?? "—"}</dd>
            <dt>Tip hash</dt><dd className="mono">{short(audit.tipHash, 18)}</dd>
          </dl>
        </div>
      </div>
    </>
  );
}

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
          <a className="mono scan" href={t.cardanoscan} target="_blank" rel="noreferrer">↗</a>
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
    <div className="card scenario">
      <div className="row between">
        <span className={`chip ${meta.category === "happy" ? "c-spend" : "c-security"}`}>
          {meta.category === "happy" ? "HAPPY PATH" : "RED-TEAM ATTACK"}
        </span>
        <span className={`badge ${cls}`}>{r ? r.verdict : running ? "evaluating…" : "ready"}</span>
      </div>
      <p className="title">{meta.title}</p>
      <p className="invariant">{meta.summary}</p>
      <p className="mono small"><span className="chip c-deploy">{meta.validator}</span></p>
      {!r && running && <p className="mono small dim">…running real script evaluation</p>}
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
      {r?.error && <p className="mono small err">{r.error}</p>}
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

  // Recompute the chain in the browser — real blake2b-256, same as on-chain.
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
                <a className="mono scan" href={`https://preprod.cardanoscan.io/transaction/${e.txHash}`} target="_blank" rel="noreferrer">↗</a>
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
            <div className="badge crimson">BLAKE2B-256 MISMATCH — TAMPERING DETECTED</div>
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
            <p className="hint">Claimed atomically into the vault in one transaction — the vesting script and wallet NFT compose without conflicts.</p>
          </>
        ) : (
          <p className="hint">No vesting datum on record.</p>
        )}
      </div>
    </div>
  );
}

/* ================================================================ x402 */

function X402Panel({ vault, x402, x402Hash, setX402Hash, request402, verify402 }: {
  vault: Record<string, any> | null;
  x402: { challenge?: any; verify?: any };
  x402Hash: string;
  setX402Hash: (v: string) => void;
  request402: () => void;
  verify402: () => void;
}) {
  const ch = x402.challenge?.body?.challenge;
  const vr = x402.verify;
  const proofTx = vault?.autonomousProofTx as string | undefined;
  return (
    <>
      <div className="row">
        <button className="btn" onClick={request402}>1 · Request Protected Feed (HTTP 402)</button>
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
        <button className="btn accent" onClick={verify402}>2 · Verify Proof Tx (HTTP 200)</button>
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
                receipt on Cardanoscan ↗
              </a>
            )}
          </div>
          {vr.status === 200 && (
            <>
              <dl className="kv" style={{ marginTop: 10 }}>
                <dt>Payment tx</dt><dd className="mono">{short(vr.body.txHash, 24)}</dd>
                <dt>Vault address matched</dt><dd>{vr.body.vaultAddressMatched ? <span className="badge emerald">yes</span> : <span className="badge dim">n/a</span>}</dd>
              </dl>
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
    <div className="grid cards">
      {contracts.map((c) => {
        const id = c.address ?? c.stakeAddress ?? "";
        return (
          <div className="card" key={c.name}>
            <div className="row between">
              <h4>{c.name}</h4>
              <a className="mono scan" href={c.cardanoscan} target="_blank" rel="noreferrer">↗</a>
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

function ActionsPanel({ vault, walletApi, buildTx, txOut }: {
  vault: Record<string, any> | null;
  walletApi: WalletApi | null;
  buildTx: (action: string, extra?: Record<string, string>) => void;
  txOut: string;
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
      {txOut && <pre className="code block">{txOut}</pre>}
    </>
  );
}
