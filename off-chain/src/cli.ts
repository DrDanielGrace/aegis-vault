// AegisVault devnet driver. Node-only entry point.
//
//   tsx src/cli.ts <command>
//
// Commands drive the full AegisVault lifecycle on the configured chain —
// a local Yaci devnet via INDEXER_URL, or preprod via a public provider key.
// The end-to-end scenario (deployment, vesting, policy-checked spends,
// emergency pause, close) is exercised by `npx vitest run
// aegis.integration.test.ts`; this CLI deploys the live parts so they can be
// driven by hand.
import { getValidatorCode, hasBundledBlueprint } from "./index.js";
import { loadEnv } from "./node.js";

function fail(msg: string): never {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

const VALIDATOR_TITLES = [
  "aegis_policy_settings.aegis_policy_settings.spend",
  "aegis_guard_spender.aegis_guard_spender.publish",
  "aegis_audit_spender.aegis_audit_spender.publish",
];

async function main() {
  const cmd = process.argv[2];
  if (!cmd) {
    console.log(
      [
        "AegisVault CLI",
        "",
        "Usage: tsx src/cli.ts <command>",
        "",
        "  blueprint   Show the bundled custom validator titles and sizes",
        "  env         Show how this environment would connect to the chain",
        "",
        "The full end-to-end scenario runs via:",
        "  npx vitest run aegis.integration.test.ts",
      ].join("\n"),
    );
    return;
  }

  switch (cmd) {
    case "blueprint": {
      if (!hasBundledBlueprint()) {
        console.log(
          "No bundled blueprint — run `just build` at the repo root first.",
        );
        return;
      }
      for (const title of VALIDATOR_TITLES) {
        const code = getValidatorCode(title);
        console.log(`${title}: ${Math.floor(code.length / 2)} bytes`);
      }
      return;
    }
    case "env": {
      const res = loadEnv();
      if (!res.ok) {
        console.log(`Missing configuration: ${res.missing.join(", ")}`);
        process.exit(1);
      }
      const { network, provider } = res.env;
      console.log(`network:  ${network}`);
      console.log(
        `provider: ${provider.kind}${provider.kind === "yaci" ? ` (${provider.url})` : ""}`,
      );
      return;
    }
    default:
      fail(`unknown command: ${cmd}`);
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
