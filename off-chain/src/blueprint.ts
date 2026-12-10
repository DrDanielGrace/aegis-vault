/**
 * Access to the on-chain blueprint produced by `just -f ../on-chain/Justfile
 * build` and inlined into `blueprint.generated.ts` before every build/test.
 *
 * The library degrades gracefully when `../blueprint/plutus.json` is absent
 * (the on-chain component hasn't been built yet): `hasBundledBlueprint()` is
 * false and `getValidatorCode` throws an actionable error only when called.
 */

import { bundledBlueprint } from "./blueprint.generated.js";
import type { Blueprint } from "./types.js";

export { bundledBlueprint };

/** Whether a blueprint was bundled at build time. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** All bundled validator titles (empty when no blueprint is bundled). */
export function bundledValidatorTitles(): string[] {
  return (bundledBlueprint?.validators ?? []).map((v) => v.title);
}

/**
 * The compiled CBOR of the validator with the given blueprint `title`
 * (e.g. `"aegis_guard_spender.aegis_guard_spender.publish"`). Every purpose of
 * a multivalidator shares the same `compiledCode`; any of its titles works.
 */
export function getValidatorCode(title: string): string {
  if (!bundledBlueprint) {
    throw new Error(
      "No blueprint bundled — build the on-chain component first " +
        "(just -f ../on-chain/Justfile build).",
    );
  }
  const found = bundledBlueprint.validators.find((v) => v.title === title);
  if (!found) {
    throw new Error(
      `Validator "${title}" not in blueprint. Available: ` +
        bundledBlueprint.validators.map((v) => v.title).join(", "),
    );
  }
  return found.compiledCode;
}
