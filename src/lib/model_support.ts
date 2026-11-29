/**
 * How well a vacuum model is supported, from its model ID alone (without connecting to it).
 * It follows the routing of `connectToDevice`, so a setup UI can tell users what to expect before they configure it.
 */
import { models } from "./models.js";
import { vacuumModels } from "./devices/vacuums/vacuum_modes.js";
import {
  isPlaceholderSpec,
  isSupportedMiotVacuum,
} from "./devices/vacuums/miot-vacuum.js";
import { getMiotSpecClient } from "./miot/spec_client.js";
import { VacuumThing } from "./devices/vacuums/vacuum_thing.js";

/**
 * Vacuum brands that always speak the legacy miIO protocol (their MIoT specs are stubs for the cloud/voice assistants).
 * Viomi is not listed: older models (v6/v7/v8/v10…) publish placeholder specs and fall back to `ViomiVacuum`, while
 * newer ones (v13, v18…) are real MIoT devices.
 */
export const LEGACY_VACUUM_MODEL = /^(roborock|rockrobo)\./;

/**
 * Brands with both legacy miIO and MIoT models: placeholder specs mean "legacy miIO" for them.
 * (For other brands, a small spec may still be a genuine MIoT device, and there's no working legacy fallback.)
 */
export const LEGACY_WHEN_PLACEHOLDER_SPEC = /^viomi\./;

/** Brands with a legacy miIO class of their own, used when the model has no usable MIoT spec */
const LEGACY_BRAND_CLASS = /^(roborock|rockrobo|viomi|dreame)\./;

/**
 * - `known`: the model has its own profile (fan speeds, water levels…), checked by users of that model.
 * - `miot`: driven by the model's MIoT spec, which describes its modes.
 * - `brand`: driven by its brand's protocol with the brand's default modes: it should work, but its modes may differ.
 * - `unsupported`: not a vacuum, or a vacuum that none of the above can drive.
 */
export type ModelSupportLevel = "known" | "miot" | "brand" | "unsupported";

export interface ModelSupport {
  level: ModelSupportLevel;
}

/**
 * How well a vacuum model is supported. MIoT models need their spec (from the cache, miot-spec.org or the bundled
 * snapshot, see `configureMiotSpecs`). A MIoT model must still answer `get_properties` once connected.
 *
 * @param model The model ID (e.g. `roborock.vacuum.a65`)
 * @returns Its level of support
 */
export async function modelSupport(model: string): Promise<ModelSupport> {
  const pinned = (models as Record<string, { prototype: unknown }>)[model];
  if (
    vacuumModels().includes(model) ||
    pinned?.prototype instanceof VacuumThing
  ) {
    return { level: "known" };
  }
  if (pinned || !/^\w+\.vacuum\./.test(model)) return { level: "unsupported" };

  if (!LEGACY_VACUUM_MODEL.test(model)) {
    const resolved = await getMiotSpecClient()
      .getSpec(model)
      .catch(() => undefined);
    if (
      resolved &&
      isSupportedMiotVacuum(resolved.spec) &&
      !(
        LEGACY_WHEN_PLACEHOLDER_SPEC.test(model) &&
        isPlaceholderSpec(resolved.spec)
      )
    ) {
      return { level: "miot" };
    }
  }
  return { level: LEGACY_BRAND_CLASS.test(model) ? "brand" : "unsupported" };
}
