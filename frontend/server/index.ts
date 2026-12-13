/**
 * AegisVault Preprod Command Center - API + static server (zero framework).
 *
 *   GET  /api/health              network, provider mode, blueprint + deployment status
 *   GET  /api/vault/state         live Preprod vault telemetry (decoded datums + audit chain)
 *   POST /api/redteam/run         real Plutus V3 evaluations - 7 scenario gauntlet
 *   GET  /api/x402/intelligence   HTTP-402 paid endpoint (?txHash= to unlock)
 *   GET  /api/aerospace/feed      live FAA + orbital launch + METAR snapshot (Blake2b-256 committed)
 *   POST /api/tx/build            unsigned CBOR for CIP-30 browser wallets
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, resolve, normalize } from "node:path";
import { resolveProvider, overrideFromHeaders } from "./env.js";
import {
  vaultState,
  vaultStateCached,
  warmVaultCache,
  loadDeployment,
} from "./vault.js";
import {
  runCustomSandbox,
  runRedTeamCached,
  warmRedTeamCache,
  SCENARIOS,
  SCENARIO_META,
  type SandboxParams,
} from "./redteam.js";
import { x402Challenge, x402Verify } from "./x402.js";
import { getAerospaceFeedCached, warmAerospaceCache } from "./aerospace.js";
import { buildUnsigned, type TxBuildRequest } from "./txbuild.js";

const PORT = Number(process.env.FRONTEND_PORT ?? 4173);
const DIST = resolve("dist");
const BLUEPRINT = resolve("../blueprint/plutus.json");
const PITCH_PDF = resolve("../pitch/AegisVault-Pitch.pdf");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function blueprintStatus(): { loaded: boolean; validators: string[] } {
  if (!existsSync(BLUEPRINT)) return { loaded: false, validators: [] };
  try {
    const bp = JSON.parse(readFileSync(BLUEPRINT, "utf-8"));
    return {
      loaded: true,
      validators: (bp.validators ?? []).map((v: { title?: string }) => v.title ?? "?"),
    };
  } catch {
    return { loaded: false, validators: [] };
  }
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readBody(req: IncomingMessage): Promise<string> {
  let data = "";
  for await (const chunk of req) data += chunk;
  return data;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  // Serve identically at / (local `just frontend`) and /devX (hosted subpath).
  const raw = url.pathname;
  // Canonicalize the subpath root: `/devX` without trailing slash redirects to
  // `/devX/` so the Vite `base: "./"` assets resolve under `/devX/assets/...`.
  if (/^\/devx$/i.test(raw)) {
    res.writeHead(302, { location: "/devX/" });
    return res.end();
  }
  const path = raw.replace(/^\/devx(?=\/)/i, "");
  const override = overrideFromHeaders(req.headers as never);
  const cfg = resolveProvider(override);

  try {
    if (path === "/api/health") {
      const bp = blueprintStatus();
      const deployment = loadDeployment();
      return json(res, 200, {
        ok: true,
        network: cfg.network,
        provider: cfg.kind,
        providerDetail: cfg.detail,
        blueprint: bp,
        deployment: deployment ? { deployed: true, at: deployment.deployedAt } : { deployed: false },
        scenarios: SCENARIOS,
        scenarioMeta: SCENARIO_META,
      });
    }

    if (path === "/api/vault/state") {
      const hasOverride = Boolean(override.kind || override.key || override.url);
      const fresh = url.searchParams.get("fresh") === "1";
      return json(
        res,
        200,
        hasOverride ? await vaultState(cfg) : await vaultStateCached(cfg, fresh),
      );
    }

    if (path === "/api/aerospace/feed") {
      const fresh = url.searchParams.get("fresh") === "1";
      return json(res, 200, await getAerospaceFeedCached(fresh));
    }

    if (path === "/api/redteam/run" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const scenario = String(body.scenario ?? "all");
      const results = await runRedTeamCached(scenario, body.fresh === true);
      return json(res, 200, {
        evaluator: "OfflineEvaluatorScalus (real compiled Plutus V3)",
        results,
      });
    }

    if (path === "/api/redteam/custom" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const params: SandboxParams = {
        amountAda: Number(body.amountAda ?? 5),
        payeeMode: (["vendor", "attacker", "change_siphon"] as const).includes(
          body.payeeMode,
        )
          ? body.payeeMode
          : "vendor",
        guardianCoSign: Boolean(body.guardianCoSign),
        circuitBreakerPaused: Boolean(body.circuitBreakerPaused),
        intentMemo: String(body.intentMemo ?? "").slice(0, 200),
      };
      const result = await runCustomSandbox(params);
      return json(res, 200, {
        evaluator: "OfflineEvaluatorScalus (real compiled Plutus V3)",
        result,
      });
    }

    if (path === "/api/x402/intelligence") {
      const txHash = (url.searchParams.get("txHash") ?? req.headers["x-payment-tx"] ?? "") as string;
      if (!txHash) {
        const c = x402Challenge(cfg.network);
        return json(res, c.status, c.body, c.headers);
      }
      const r = await x402Verify(cfg, txHash.trim());
      return json(res, r.status, r.body);
    }

    if (path === "/api/tx/build" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}") as TxBuildRequest;
      const out = await buildUnsigned(cfg, body);
      return json(res, "error" in out ? 400 : 200, out);
    }

    // -------------------------------------------------- pitch deck
    if (path === "/pitch/AegisVault-Pitch.pdf") {
      if (!existsSync(PITCH_PDF)) {
        return json(res, 404, { error: "pitch deck not found - expected pitch/AegisVault-Pitch.pdf" });
      }
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": statSync(PITCH_PDF).size,
        "cache-control": "public, max-age=300",
      });
      return res.end(readFileSync(PITCH_PDF));
    }

    // -------------------------------------------------- static (Vite dist)
    let file = normalize(join(DIST, path === "/" ? "index.html" : path));
    if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) {
      file = join(DIST, "index.html"); // SPA fallback
    }
    if (!existsSync(file)) {
      return json(res, 503, { error: "UI not built - run `just -f frontend/Justfile build` (or `just frontend`)" });
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  } catch (err) {
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  const cfg = resolveProvider();
  console.log(`AegisVault Command Center → http://localhost:${PORT}`);
  console.log(`  network:  ${cfg.network}`);
  console.log(`  provider: ${cfg.kind} (${cfg.detail})`);
  console.log(`  blueprint: ${blueprintStatus().loaded ? "loaded" : "MISSING (run just build)"}`);
  // Pre-warm so the first visitor gets live Preprod state + the real 7/7
  // Plutus V3 scoreboard in single-digit milliseconds.
  warmVaultCache(cfg);
  warmRedTeamCache();
  warmAerospaceCache();
});
