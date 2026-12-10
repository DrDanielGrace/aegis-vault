import { useCallback, useEffect, useMemo, useState } from "react";
import {
  API_BASE,
  apiGet,
  apiPost,
  type Health,
  type ProviderSel,
  type RedTeamResult,
} from "./api";

const fmt = (n?: string | number | bigint) =>
  n == null ? "—" : (Number(n) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " ₳";
const short = (s?: string, n = 12) => (s ? s.slice(0, n) + "…" : "—");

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

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("cg-theme") || "dark",
  );
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("cg-theme", theme);
  }, [theme]);
  const [provider, setProvider] = useState<ProviderSel>({ kind: "", key: "", url: "" });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [vault, setVault] = useState<Record<string, any> | null>(null);
  const [vaultErr, setVaultErr] = useState("");
  const [results, setResults] = useState<Record<string, RedTeamResult>>({});
  const [running, setRunning] = useState<Record<string, boolean>>({});
  const [walletName, setWalletName] = useState("");
  const [walletApi, setWalletApi] = useState<WalletApi | null>(null);
  const [walletAddr, setWalletAddr] = useState("");
  const [x402, setX402] = useState<{ challenge?: any; verify?: any }>({});
  const [x402Hash, setX402Hash] = useState("");
  const [tamper, setTamper] = useState(false);
  const [txOut, setTxOut] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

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

  useEffect(() => {
    refresh();
  }, []);

  // 15 s live preprod auto-sync.
  useEffect(() => {
    if (!autoSync) return;
    const t = setInterval(() => refresh(), 15_000);
    return () => clearInterval(t);
  }, [autoSync, refresh]);

  // 1 s ticker for the "Synced Xs ago" readout.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  const applyProvider = async () => {
    setDrawerOpen(false);
    await refresh(provider);
  };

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
    const addrs = await api.getUsedAddresses();
    const raw = addrs[0] ?? (await api.getChangeAddress?.());
    setWalletAddr(raw ?? "");
  };

  const runScenario = async (name: string) => {
    setRunning((r) => ({ ...r, [name]: true }));
    try {
      const out = await apiPost<{ results: RedTeamResult[] }>("/api/redteam/run", { scenario: name }, provider);
      setResults((r) => {
        const next = { ...r };
        for (const res of out.results) next[res.scenario] = res;
        return next;
      });
    } finally {
      setRunning((r) => ({ ...r, [name]: false }));
    }
  };

  const request402 = async () => {
    const r = await fetch(`${API_BASE}/api/x402/intelligence`, { headers: headers(provider) });
    const body = await r.json();
    setX402({ challenge: { status: r.status, headers: r.headers.get("x-payment-required"), body } });
  };

  const verify402 = async () => {
    const r = await fetch(`${API_BASE}/api/x402/intelligence?txHash=${encodeURIComponent(x402Hash.trim())}`, { headers: headers(provider) });
    const body = await r.json();
    setX402((x) => ({ ...x, verify: { status: r.status, body } }));
  };

  const buildTx = async (action: string) => {
    setTxOut("building…");
    const out = await apiPost<Record<string, unknown>>(
      "/api/tx/build",
      { action, walletAddress: walletAddr },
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
      setTxOut(JSON.stringify(out).slice(0, 300));
    }
  };

  const providerActive = provider.kind || health?.provider || "none";

  return (
    <div className="app">
      <div className="chrome">
        <span className="lights"><i /><i /><i /></span>
        <span className="path">~/aegis-vault · cardano-preprod</span>
        <a className="back" href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
          hackathon.creativegrace.tech ↗
        </a>
      </div>
      <header className="topbar">
        <div className="brand">
          <span className="logo">⬡</span>
          <div>
            <div className="eyebrow">Creative Grace Studios · Cardano DevX Hackathon</div>
            <h1>AegisVault</h1>
            <span className="sub">Preprod Command Center · On-Chain Agent Guardrails</span>
          </div>
        </div>
        <div className="top-right">
          <span className="pill net">{health?.network ?? "preprod"}</span>
          <button className="pill provider" onClick={() => setDrawerOpen(!drawerOpen)}>
            ◈ {providerActive}
          </button>
          {vault?.chainTip && (
            <span className={`pill live ${autoSync ? "" : "paused"}`}>
              <span className="cg-dot" />
              LIVE PREPROD SYNC · block #{vault.chainTip.height.toLocaleString()} · slot{" "}
              {vault.chainTip.slot.toLocaleString()}
              {syncedAt ? ` · synced ${Math.max(0, Math.floor((now - syncedAt) / 1000))}s ago` : ""}
            </span>
          )}
          <button className="pill dim" onClick={() => refresh()}>sync now</button>
          <button className="pill dim" onClick={() => setAutoSync(!autoSync)}>
            auto-sync {autoSync ? "on" : "off"}
          </button>
          <button
            className="pill dim"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? "☀ light" : "☾ dark"}
          </button>
          {walletName ? (
            <span className="pill wallet">◉ {walletName}</span>
          ) : (
            <span className="wallet-menu">
              <span className="pill dim">connect wallet ▸</span>
              <span className="wallet-list">
                {detectedWallets.length
                  ? detectedWallets.map((w) => (
                      <button key={w} onClick={() => connect(w)}>{w}</button>
                    ))
                  : <em>no CIP-30 wallet detected</em>}
              </span>
            </span>
          )}
        </div>
      </header>

      {drawerOpen && (
        <section className="drawer card">
          <h3>Chain Provider</h3>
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
              placeholder="API key (never leaves the server-side call)"
              value={provider.key}
              onChange={(e) => setProvider({ ...provider, key: e.target.value })}
            />
            <input
              placeholder="custom URL (optional, e.g. Demeter instance)"
              value={provider.url}
              onChange={(e) => setProvider({ ...provider, url: e.target.value })}
            />
            <button className="btn" onClick={applyProvider}>Apply</button>
          </div>
          <p className="hint">
            Demeter exposes a Blockfrost-compatible API: a key alone derives
            <code> https://&lt;key&gt;.cardano-preprod.blockfrost-m1.demeter.run/api/v0</code>
          </p>
        </section>
      )}

      <main>
        <div className="grid kpis">
          <div className="card kpi">
            <div className="k">Vault Balance</div>
            <div className="v accent">{vault?.wallet ? fmt(vault.wallet.balanceLovelace) : "—"}</div>
          </div>
          <div className="card kpi">
            <div className="k">Circuit Breaker</div>
            <div className={`v ${vault?.policy?.paused ? "warn" : "ok"}`}>
              {vault?.policy ? (vault.policy.paused ? "PAUSED" : "ARMED") : "—"}
            </div>
          </div>
          <div className="card kpi">
            <div className="k">Audit Chain</div>
            <div className={`v ${vault?.auditChain?.verified ? "ok" : ""}`}>
              {vault?.auditChain ? (vault.auditChain.verified ? `seq ${vault.auditState?.seq ?? "?"} · verified` : "unverified") : "—"}
            </div>
          </div>
          <div className="card kpi">
            <div className="k">Preprod Block</div>
            <div className="v accent">{vault?.chainTip ? `#${vault.chainTip.height.toLocaleString()}` : "—"}</div>
          </div>
        </div>

        <Section title="Vault Telemetry" id="telemetry">
          <VaultPanel vault={vault} error={vaultErr} />
        </Section>

        <Section title="Live Preprod Protocol Transactions" id="livetx">
          <div className="card txfeed">
            {(vault?.liveTxs ?? []).length === 0 && (
              <p className="hint">No protocol transactions yet — deploy with `just deploy-preprod`.</p>
            )}
            {(vault?.liveTxs ?? []).map((t: any) => (
              <a className="txrow" key={t.txHash} href={t.cardanoscan} target="_blank" rel="noreferrer">
                <span className="txlabel">{t.label}</span>
                <span className="mono grow">{t.txHash.slice(0, 20)}…</span>
                {t.blockHeight ? <span className="mono dim">#{t.blockHeight.toLocaleString()}</span> : null}
                {t.blockTime ? (
                  <span className="mono dim">{new Date(t.blockTime * 1000).toLocaleString()}</span>
                ) : null}
                <span className="mono scan">↗</span>
              </a>
            ))}
          </div>
        </Section>

        <Section title="Plutus V3 Red-Team Attack Simulator" id="redteam">
          <div className="row between">
            <p className="hint">
              Every verdict comes from <b>real compiled Plutus V3 script execution</b> —
              OfflineEvaluatorScalus on the actual blueprint validators. Zero mocks.
            </p>
            <button className="btn accent" onClick={() => runScenario("all")} disabled={running.all}>
              {running.all ? "Running…" : "▶ Run All 7 Real Plutus V3 Proofs"}
            </button>
          </div>
          <div className="grid cards">
            {(health?.scenarios ?? []).map((s) => (
              <ScenarioCard
                key={s}
                name={s}
                r={results[s]}
                running={!!running[s]}
                onRun={() => runScenario(s)}
              />
            ))}
          </div>
        </Section>

        <Section title="Cryptographic Audit Chain & Vesting Runway" id="audit">
          <AuditPanel vault={vault} tamper={tamper} onToggleTamper={() => setTamper(!tamper)} />
        </Section>

        <Section title="x402 — AI Agent Payment Gateway (HTTP 402)" id="x402">
          <div className="row">
            <button className="btn" onClick={request402}>1 · Request Protected Feed (HTTP 402)</button>
            <input
              className="grow mono"
              placeholder="preprod txHash to verify (payment proof)"
              value={x402Hash}
              onChange={(e) => setX402Hash(e.target.value)}
            />
            <button className="btn" onClick={verify402}>2 · Verify Proof Tx (HTTP 200)</button>
          </div>
          {x402.challenge && (
            <pre className="code block">{JSON.stringify(x402.challenge, null, 2)}</pre>
          )}
          {x402.verify && (
            <pre className="code block">{JSON.stringify(x402.verify, null, 2)}</pre>
          )}
        </Section>

        <Section title="Wallet Actions (CIP-30)" id="actions">
          {walletApi ? (
            <>
              <div className="row">
                <button className="btn" onClick={() => buildTx("deposit")}>Deposit 2 ₳ → Vault</button>
                <button className="btn" onClick={() => buildTx("emergencyPause")}>Guardian EmergencyPause</button>
                <button className="btn" onClick={() => buildTx("atomicVestingClaim")}>Atomic Claim → Vault</button>
              </div>
              {txOut && <pre className="code block">{txOut}</pre>}
            </>
          ) : (
            <p className="hint">Connect a CIP-30 wallet (top right) to build, sign and submit real Preprod transactions.</p>
          )}
        </Section>
      </main>
      <footer className="footer">
        <span>⬡ AegisVault · Daniel Grace — Creative Grace · Cardano DevX Hackathon</span>
        <a href="https://hackathon.creativegrace.tech" target="_blank" rel="noreferrer">
          hackathon.creativegrace.tech ↗
        </a>
      </footer>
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

function VaultPanel({ vault, error }: { vault: Record<string, any> | null; error: string }) {
  if (error) return <p className="hint err">API error: {error}</p>;
  if (!vault) return <p className="hint">Loading…</p>;
  if (vault.deployed === false) return <p className="hint">{vault.message}</p>;
  if (!vault.wallet) return <p className="hint">{vault.message ?? "Vault not found on Preprod"}</p>;
  const p = vault.policy ?? {};
  const ps = vault.periodState ?? {};
  const audit = vault.auditState ?? {};
  const cap = 20_000_000;
  const spent = Number(ps.accSpend ?? 0);
  const total = Number(audit.totalSpent ?? 0);
  const lifetime = 50_000_000;
  return (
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
        </dl>
      </div>
      <div className="card">
        <h3>Caps</h3>
        <div className="meter">
          <label>Rolling period spend — {fmt(ps.accSpend)} / 20 ₳</label>
          <div className="bar"><div className="fill" style={{ width: `${Math.min(100, (spent / cap) * 100)}%` }} /></div>
        </div>
        <div className="meter">
          <label>Lifetime spend — {fmt(audit.totalSpent)} / 50 ₳</label>
          <div className="bar"><div className="fill amber" style={{ width: `${Math.min(100, (total / lifetime) * 100)}%` }} /></div>
        </div>
        <dl className="kv">
          <dt>Audit seq</dt><dd className="mono">{audit.seq ?? "—"}</dd>
          <dt>Tip hash</dt><dd className="mono">{short(audit.tipHash, 18)}</dd>
        </dl>
      </div>
    </div>
  );
}

function ScenarioCard({ name, r, running, onRun }: { name: string; r?: RedTeamResult; running: boolean; onRun: () => void }) {
  const cls = !r ? "dim" : r.verdict === "PASS" ? "emerald" : r.verdict === "BLOCKED ON-CHAIN" ? "crimson" : "amber";
  return (
    <div className="card scenario">
      <div className="row between">
        <h4 className="mono">{name}</h4>
        <span className={`badge ${cls}`}>{r ? r.verdict : "ready"}</span>
      </div>
      {r && <p className="title">{r.title}</p>}
      {r && <p className="invariant">{r.invariant}</p>}
      {r?.exUnits && (
        <p className="mono small">
          ExUnits: {r.exUnits.map((e) => `${e.tag}[${e.index}] ${(e.cpu / 1e6).toFixed(1)}M·${(e.mem / 1e3).toFixed(0)}K`).join("  ·  ")}
        </p>
      )}
      {r?.phases?.map((ph, i) => (
        <p key={i} className="mono small">↳ {ph.name}: {ph.verdict}</p>
      ))}
      {r?.txBytes && <p className="mono small">tx size {r.txBytes} B · {r.ms} ms</p>}
      {r?.enforcingScript && <p className="mono small">enforcer: {r.enforcingScript}</p>}
      {r?.error && <p className="mono small err">{r.error}</p>}
      {r?.audit && <p className="mono small">audit seq={r.audit.seq} tip={short(r.audit.tipHash, 16)} spent={fmt(r.audit.totalSpent)}</p>}
      <button className="btn ghost" onClick={onRun} disabled={running}>{running ? "evaluating…" : "run"}</button>
    </div>
  );
}

function AuditPanel({ vault, tamper, onToggleTamper }: { vault: Record<string, any> | null; tamper: boolean; onToggleTamper: () => void }) {
  const chain = vault?.auditChain;
  const entries = (vault?.auditEntries ?? []) as { seq: number; intentHashHex: string; outflowLovelace: string; txHash?: string; tipHash?: string }[];
  const verified = chain?.verified === true && !tamper;
  return (
    <div className="grid two">
      <div className="card">
        <h3>Blake2b-256 Hash-Chained Audit Log</h3>
        {entries.length === 0 && <p className="hint">No audit entries yet — deploy with `just deploy-preprod` to record real spends.</p>}
        {entries.map((e, i) => {
          const out = tamper && i === entries.length - 1 ? String(BigInt(e.outflowLovelace) + 1n) : e.outflowLovelace;
          return (
            <div key={i} className={`entry ${tamper && i === entries.length - 1 ? "tampered" : ""}`}>
              <span className="mono">#{e.seq}</span>
              <span className="mono grow">intent {short(e.intentHashHex, 12)}</span>
              <span className="mono">{fmt(out)}</span>
              <span className="mono dim">{short(e.tipHash, 10)}</span>
            </div>
          );
        })}
        <div className="row">
          <span className={`badge ${verified ? "emerald" : tamper ? "crimson" : "dim"}`}>
            {tamper ? "TAMPERING DETECTED" : verified ? "CHAIN VERIFIED" : "awaiting chain"}
          </span>
          <button className="btn ghost" onClick={onToggleTamper}>{tamper ? "restore" : "simulate tampering (+1 lovelace)"}</button>
        </div>
      </div>
      <div className="card">
        <h3>Vesting Runway</h3>
        {vault?.vesting ? (
          <>
            <div className="meter">
              <label>{fmt(vault.vesting.vestedLovelace)} vested / {fmt(vault.vesting.totalLovelace)}</label>
              <div className="bar"><div className="fill" style={{ width: `${(vault.vesting.fraction ?? 0) * 100}%` }} /></div>
            </div>
            <p className="hint">Locked treasury streams in via ContractsLibrary <code>linear_vesting</code>; claiming deposits atomically into the vault.</p>
          </>
        ) : (
          <p className="hint">No vesting schedule yet — `just deploy-preprod` locks 30 tADA.</p>
        )}
      </div>
    </div>
  );
}
