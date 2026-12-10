/**
 * AegisVault off-chain SDK — browser-safe public surface.
 *
 * Bundles only `@meshsdk/core`, `@contracts-library/meshjs`, and pure data
 * helpers: no `node:fs`, no dotenv. Node-only env wiring lives in `./node.js`.
 */

export * from "./types.js";
export * from "./datum.js";
export * from "./blueprint.js";
export * from "./scripts.js";
export * from "./parts.js";
