import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, test, expect } from "vitest";

import {
  deleteRoborockSession,
  loadRoborockSession,
  saveRoborockSession,
} from "./session_store.js";
import type { RoborockSession } from "./web_api.js";

describe("Roborock session store", () => {
  test("saves (readable only by the user), loads and deletes the session", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "node-miio-rr-"));
    const file = path.join(dir, "sub", "roborock-session.json");
    const session: RoborockSession = {
      email: "me@example.com",
      baseUrl: "https://euiot.roborock.com",
      clientId: "c",
      userData: {
        token: "t",
        rriot: {
          u: "u",
          s: "s",
          h: "h",
          k: "k",
          r: { r: "EU", a: "a", m: "m" },
        },
      },
    };
    await saveRoborockSession(session, file);
    // Windows doesn't support POSIX file modes
    const mode =
      process.platform === "win32" ? 0o600 : (await fs.stat(file)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(await loadRoborockSession(file)).toStrictEqual(session);
    await deleteRoborockSession(file);
    expect(await loadRoborockSession(file)).toBeUndefined();
    await fs.rm(dir, { recursive: true, force: true });
  });
});
