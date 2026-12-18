import type { CommandBuilder } from "yargs";

import {
  CloudError,
  CloudSessionExpiredError,
  loadSession,
  XiaomiCloud,
  XiaomiCloudRpc,
} from "../../../lib/cloud/index.js";
import { log } from "../../log.js";
import { parseCallParams } from "../../params.js";

export const command = "call <device> <method> [params...]";
export const description =
  "Call a raw method on a device through the Xiaomi Cloud (no local network needed), e.g. to check the fallback used when UDP is blocked";
export const builder: CommandBuilder = {
  json: { type: "boolean", description: "Print only the result, as JSON" },
};

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Sends a method to the device through the Xiaomi Cloud and prints its response.
 *
 * @param argv The parsed command line
 * @param argv.device The device ID or IP (from `node-miio cloud devices`)
 * @param argv.method The method, e.g. `get_status` or `get_properties`
 * @param argv.params Its parameters (JSON, or plain strings)
 * @param argv.json Print only the result
 */
export const handler = async (argv: {
  device: string;
  method: string;
  params?: unknown;
  json?: boolean;
}) => {
  const session = await loadSession();
  if (!session) {
    log.error("Not logged in. Run: node-miio cloud login");
    process.exitCode = 1;
    return;
  }

  try {
    const cloud = new XiaomiCloud(session);
    const target = String(argv.device);
    const device = await cloud.findDevice(
      IPV4.test(target) ? { ip: target } : { did: target },
    );
    if (!device) {
      log.error(
        `${target} isn't in your Xiaomi account (use the device ID or IP from: node-miio cloud devices)`,
      );
      process.exitCode = 1;
      return;
    }
    const parsed = parseCallParams(argv.params);
    // A MIoT action takes one object, not a list
    const params =
      argv.method === "action" && parsed.length === 1 ? parsed[0] : parsed;
    if (!argv.json) {
      log.info(
        `Calling ${argv.method} on ${device.name} (${device.model}) through the Xiaomi Cloud (${device.server})`,
      );
    }
    const rpc = new XiaomiCloudRpc({
      cloud,
      server: device.server,
      did: device.did,
    });
    const result = await rpc.call(argv.method, params);
    if (!argv.json) log.info("Got result:");
    log.plain(JSON.stringify(result, null, "  "));
  } catch (err) {
    if (err instanceof CloudSessionExpiredError) {
      log.error(err.message);
    } else if (err instanceof CloudError) {
      log.error("Xiaomi Cloud error:", err.message);
    } else {
      log.error((err as Error).message);
    }
    process.exitCode = 1;
  }
};
