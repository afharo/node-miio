import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, test, vi } from "vitest";

import { configureMiotSpecs } from "./miot/spec_client.js";
import { modelSupport } from "./model_support.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

vi.mock("debug", () => ({ default: vi.fn(() => vi.fn()) }));

beforeAll(() => {
  configureMiotSpecs({
    offline: true,
    cacheDir: false,
    specDir: path.join(moduleDir, "__fixtures__", "miot"),
    snapshotPath: path.join(moduleDir, "__fixtures__", "missing.json.gz"),
  });
});

describe("modelSupport", () => {
  test.each([
    // Their own fan speeds and water levels
    ["roborock.vacuum.a65", "known"],
    ["roborock.vacuum.s5", "known"],
    // Pinned to a vacuum class in models.ts
    ["roborock.vacuum.m1s", "known"],
    ["viomi.vacuum.v7", "known"],
    ["dreame.vacuum.mc1808", "known"],
    // A spec describing a vacuum
    ["dreame.vacuum.p2008", "miot"],
    ["viomi.vacuum.v18", "miot"],
    ["ijai.vacuum.v3", "miot"],
    // Their brand's defaults: legacy brands, a placeholder spec, or no spec
    ["roborock.vacuum.zz99", "brand"],
    ["rockrobo.vacuum.zz99", "brand"],
    ["viomi.vacuum.v10", "brand"],
    ["dreame.vacuum.zz99", "brand"],
    // No spec, no legacy class
    ["acme.vacuum.zz99", "unsupported"],
    // Not vacuums
    ["zhimi.airpurifier.v1", "unsupported"],
    ["acme.light.zz99", "unsupported"],
  ])("%s is %s", async (model, level) => {
    await expect(modelSupport(model)).resolves.toEqual({ level });
  });
});
