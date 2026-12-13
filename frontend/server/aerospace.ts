/**
 * Live aviation and orbital launch telemetry for the x402 gate and the
 * Plutus V3 sandbox. Pulls FAA NAS status, Launch Library 2, and AWC METARs,
 * commits them to a deterministic Blake2b-256 snapshot hash, and serves them
 * through a 3-minute stale-while-revalidate cache so warm responses land in
 * single-digit milliseconds. If an upstream fails, the snapshot honestly
 * reports mode: "unavailable" with the error string attached.
 */
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex } from "@noble/hashes/utils";

export type FaaDelay = {
  type: string;
  airport: string;
  reason: string | null;
  avgDelay: string | null;
};

export type LaunchMission = {
  name: string;
  provider: string;
  status: string;
  net: string;
  pad: string;
};

export type WeatherStation = {
  icao: string;
  fltCat: string | null;
  tempC: number | null;
  windKt: number | null;
  rawOb: string | null;
};

export type AerospaceSnapshot = {
  retrievedAt: string;
  snapshotHashHex: string;
  faa: {
    mode: "live" | "unavailable";
    updateTime: string | null;
    activeDelays: FaaDelay[];
    error?: string;
  };
  launches: {
    mode: "live" | "unavailable";
    upcoming: LaunchMission[];
    error?: string;
  };
  weather: {
    mode: "live" | "unavailable";
    stations: WeatherStation[];
    error?: string;
  };
};

const UA = "AegisVault-Preprod/1.0";
const FAA_URL = "https://nasstatus.faa.gov/api/airport-status-information";
const LL2_URL = "https://ll.thespacedevs.com/2.2.0/launch/upcoming/?limit=4";
const METAR_URL =
  "https://aviationweather.gov/api/data/metar?ids=KJFK,KDFW,KLAX,EGLL&format=json";

/** Parse FAA NAS status XML. Safe regex only, no parser dependency. */
export function parseFaaNasXml(xml: string): {
  updateTime: string | null;
  activeDelays: FaaDelay[];
} {
  const pick = (src: string, tag: string): string | null => {
    const m = src.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() : null;
  };
  const updateTime = pick(xml, "Update_Time");
  const activeDelays: FaaDelay[] = [];
  const delayTypes = xml.match(/<Delay_type>[\s\S]*?<\/Delay_type>/g) ?? [];
  for (const dt of delayTypes) {
    const typeName = pick(dt, "Name") ?? "Unknown";
    const entries = dt.match(
      /<(?:Ground_Delay|Ground_Stop|Arrival_Departure_Delay|Delay)>[\s\S]*?<\/(?:Ground_Delay|Ground_Stop|Arrival_Departure_Delay|Delay)>/g,
    ) ?? [];
    for (const e of entries) {
      const airport = pick(e, "ARPT");
      if (!airport) continue;
      activeDelays.push({
        type: typeName,
        airport,
        reason: pick(e, "Reason"),
        avgDelay: pick(e, "Avg") ?? pick(e, "Max"),
      });
    }
  }
  return { updateTime, activeDelays };
}

/** Deterministic Blake2b-256 commitment over the snapshot contents. */
export function computeSnapshotHash(
  snapshot: Omit<AerospaceSnapshot, "snapshotHashHex">,
): string {
  return bytesToHex(
    blake2b(new TextEncoder().encode(canonicalize(snapshot)), { dkLen: 32 }),
  );
}

/** Canonical JSON: recursively sorted keys so the hash is deterministic. */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

async function fetchFaa(): Promise<AerospaceSnapshot["faa"]> {
  try {
    const res = await fetch(FAA_URL, {
      signal: AbortSignal.timeout(6000),
      headers: { "User-Agent": UA },
    });
    if (!res.ok) throw new Error(`FAA upstream HTTP ${res.status}`);
    const xml = await res.text();
    const parsed = parseFaaNasXml(xml);
    return { mode: "live", updateTime: parsed.updateTime, activeDelays: parsed.activeDelays };
  } catch (err) {
    return {
      mode: "unavailable",
      updateTime: null,
      activeDelays: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function fetchLaunches(): Promise<AerospaceSnapshot["launches"]> {
  try {
    const res = await fetch(LL2_URL, {
      signal: AbortSignal.timeout(6000),
      headers: { "User-Agent": UA },
    });
    if (!res.ok) throw new Error(`Launch Library upstream HTTP ${res.status}`);
    const data = (await res.json()) as {
      results?: Array<{
        name?: string;
        net?: string;
        status?: { abbrev?: string; name?: string };
        launch_service_provider?: { name?: string };
        pad?: { name?: string; location?: { name?: string } };
      }>;
    };
    const upcoming: LaunchMission[] = (data.results ?? []).map((r) => ({
      name: r.name ?? "Unknown mission",
      provider: r.launch_service_provider?.name ?? "Unknown",
      status: r.status?.abbrev ?? r.status?.name ?? "TBD",
      net: r.net ?? "",
      pad: r.pad?.location?.name ?? r.pad?.name ?? "",
    }));
    return { mode: "live", upcoming };
  } catch (err) {
    return {
      mode: "unavailable",
      upcoming: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function fetchWeather(): Promise<AerospaceSnapshot["weather"]> {
  try {
    const res = await fetch(METAR_URL, {
      signal: AbortSignal.timeout(6000),
      headers: { "User-Agent": UA },
    });
    if (!res.ok) throw new Error(`AWC upstream HTTP ${res.status}`);
    const data = (await res.json()) as Array<{
      icaoId?: string;
      fltCat?: string;
      temp?: number;
      wspd?: number;
      rawOb?: string;
    }>;
    if (!Array.isArray(data)) throw new Error("AWC returned non-array payload");
    const stations: WeatherStation[] = data.map((m) => ({
      icao: m.icaoId ?? "",
      fltCat: m.fltCat ?? null,
      tempC: typeof m.temp === "number" ? m.temp : null,
      windKt: typeof m.wspd === "number" ? m.wspd : null,
      rawOb: m.rawOb ?? null,
    }));
    return { mode: "live", stations };
  } catch (err) {
    return {
      mode: "unavailable",
      stations: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchAerospaceSnapshot(): Promise<AerospaceSnapshot> {
  const [faa, launches, weather] = await Promise.all([
    fetchFaa(),
    fetchLaunches(),
    fetchWeather(),
  ]);
  const retrievedAt = new Date().toISOString();
  const core = { retrievedAt, faa, launches, weather };
  return { ...core, snapshotHashHex: computeSnapshotHash(core) };
}

const TTL = 180_000; // 3 minutes

let cache: { snap: AerospaceSnapshot; at: number } | null = null;
let inflight: Promise<AerospaceSnapshot> | null = null;

const HARD_TIMEOUT_MS = 9_000;

function unavailableSnapshot(error: string): AerospaceSnapshot {
  const retrievedAt = new Date().toISOString();
  const core = {
    retrievedAt,
    faa: { mode: "unavailable" as const, updateTime: null, activeDelays: [], error },
    launches: { mode: "unavailable" as const, upcoming: [], error },
    weather: { mode: "unavailable" as const, stations: [], error },
  };
  return { ...core, snapshotHashHex: computeSnapshotHash(core) };
}

async function refresh(): Promise<AerospaceSnapshot> {
  if (!inflight) {
    inflight = (async () => {
      let snap: AerospaceSnapshot;
      try {
        // Hard race: even if an upstream socket wedges open despite the
        // AbortSignal, the snapshot resolves within HARD_TIMEOUT_MS.
        snap = await Promise.race([
          fetchAerospaceSnapshot(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("aerospace upstream hard timeout")), HARD_TIMEOUT_MS).unref(),
          ),
        ]);
      } catch (err) {
        snap = unavailableSnapshot(err instanceof Error ? err.message : String(err));
      }
      cache = { snap, at: Date.now() };
      return snap;
    })().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Stale-while-revalidate: warm hits return in microseconds. */
export async function getAerospaceFeedCached(
  fresh = false,
): Promise<AerospaceSnapshot> {
  if (fresh) return refresh();
  if (!cache) return refresh();
  if (Date.now() - cache.at > TTL) void refresh(); // background revalidate
  return cache.snap;
}

/** Prime the cache on startup and keep it warm. The first fetch is
 * delayed past the boot window: tsx compilation and the red-team evaluator
 * warm saturate the CPU for the first seconds, starving upstream sockets. */
export function warmAerospaceCache(): void {
  setTimeout(() => void refresh().catch(() => undefined), 20_000).unref();
  setInterval(() => void refresh().catch(() => undefined), TTL).unref();
}

// Re-export canonicalize for tests that verify hash determinism internals.
export { canonicalize };
