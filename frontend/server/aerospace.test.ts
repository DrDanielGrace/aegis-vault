import { describe, expect, it } from "vitest";
import {
  computeSnapshotHash,
  parseFaaNasXml,
  type AerospaceSnapshot,
} from "./aerospace.js";
import { x402Challenge } from "./x402.js";

const FAA_XML_WITH_DELAYS = `<?xml version="1.0" encoding="UTF-8"?>
<NAS_Status>
<Update_Time>2024-06-01 18:30:00 UTC</Update_Time>
<Delay_type>
<Name>Ground Delay Programs</Name>
<Ground_Delay>
<ARPT>EWR</ARPT>
<Reason>weather / wind</Reason>
<Avg>45 minutes</Avg>
<Max>92 minutes</Max>
</Ground_Delay>
</Delay_type>
<Delay_type>
<Name>Ground Stops</Name>
<Ground_Stop>
<ARPT>LGA</ARPT>
<Reason>thunderstorms</Reason>
<End_Time>1900Z</End_Time>
</Ground_Stop>
</Delay_type>
</NAS_Status>`;

const FAA_XML_CLEAN = `<?xml version="1.0" encoding="UTF-8"?>
<NAS_Status>
<Update_Time>2024-06-01 12:00:00 UTC</Update_Time>
</NAS_Status>`;

function sampleCore(): Omit<AerospaceSnapshot, "snapshotHashHex"> {
  return {
    retrievedAt: "2024-06-01T18:30:00.000Z",
    faa: { mode: "live", updateTime: "2024-06-01 18:30:00 UTC", activeDelays: [
      { type: "Ground Delay Programs", airport: "EWR", reason: "weather / wind", avgDelay: "45 minutes" },
    ] },
    launches: { mode: "live", upcoming: [
      { name: "Falcon 9 | Starlink", provider: "SpaceX", status: "Go", net: "2024-06-02T00:00:00Z", pad: "Cape Canaveral" },
    ] },
    weather: { mode: "live", stations: [
      { icao: "KJFK", fltCat: "VFR", tempC: 21, windKt: 8, rawOb: "KJFK 011851Z" },
    ] },
  };
}

describe("parseFaaNasXml", () => {
  it("extracts ground delays and ground stops with reasons", () => {
    const parsed = parseFaaNasXml(FAA_XML_WITH_DELAYS);
    expect(parsed.updateTime).toBe("2024-06-01 18:30:00 UTC");
    expect(parsed.activeDelays).toHaveLength(2);
    const gdp = parsed.activeDelays.find((d) => d.airport === "EWR");
    expect(gdp).toBeDefined();
    expect(gdp!.type).toBe("Ground Delay Programs");
    expect(gdp!.reason).toBe("weather / wind");
    expect(gdp!.avgDelay).toBe("45 minutes");
    const stop = parsed.activeDelays.find((d) => d.airport === "LGA");
    expect(stop).toBeDefined();
    expect(stop!.type).toBe("Ground Stops");
    expect(stop!.reason).toBe("thunderstorms");
  });

  it("returns an empty delay list for a clean NAS", () => {
    const parsed = parseFaaNasXml(FAA_XML_CLEAN);
    expect(parsed.updateTime).toBe("2024-06-01 12:00:00 UTC");
    expect(parsed.activeDelays).toHaveLength(0);
  });

  it("tolerates empty input", () => {
    const parsed = parseFaaNasXml("");
    expect(parsed.updateTime).toBeNull();
    expect(parsed.activeDelays).toHaveLength(0);
  });
});

describe("computeSnapshotHash", () => {
  it("produces a deterministic 64-hex Blake2b-256 hash", () => {
    const core = sampleCore();
    const h1 = computeSnapshotHash(core);
    const h2 = computeSnapshotHash(sampleCore());
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
  });

  it("changes when any field changes", () => {
    const base = sampleCore();
    const modified = sampleCore();
    modified.launches.upcoming[0].status = "TBD";
    expect(computeSnapshotHash(base)).not.toBe(computeSnapshotHash(modified));
    const modified2 = sampleCore();
    modified2.faa.mode = "unavailable";
    expect(computeSnapshotHash(base)).not.toBe(computeSnapshotHash(modified2));
  });
});

describe("x402 challenge structure", () => {
  it("carries scheme, price and Blake2b-256 intent hash", () => {
    const ch = x402Challenge("preprod");
    expect(ch.status).toBe(402);
    const c = ch.body.challenge as Record<string, unknown>;
    expect(c.scheme).toBe("cardano-aegis-x402");
    expect(c.intentHashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(c.amountLovelace).toBe("4000000");
    expect(typeof c.payeeAddress).toBe("string");
  });
});
