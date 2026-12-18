import { afterEach, describe, expect, test, vi } from "vitest";

import type { DeviceInfo } from "../device_info.js";
import { MiioError } from "../miio_error.js";

import {
  CloudFallbackDeviceApi,
  cloudFallbackApiOf,
  LOCAL_RETRY_MS,
  XiaomiCloudRpc,
} from "./device_api.js";
import { CloudApiError, CloudSessionExpiredError } from "./errors.js";

vi.mock("debug", () => ({ default: vi.fn(() => vi.fn()) }));

const did = "123456";

function fakeCloud(respond: (path: string, data: unknown) => unknown) {
  return {
    call: vi.fn(async (_server: string, path: string, data: unknown) =>
      respond(path, data),
    ),
  };
}

function fakeLocal(call: (method: string) => unknown) {
  return {
    model: "roborock.vacuum.s5",
    address: "192.168.1.20",
    port: 54321,
    token: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    autoToken: false,
    logger: undefined,
    call: vi.fn(async (method: string) => call(method)),
  } as unknown as DeviceInfo & { call: ReturnType<typeof vi.fn> };
}

const timeout = () => {
  throw new MiioError("Call to device timed out", "timeout");
};

afterEach(() => {
  vi.useRealTimers();
});

describe("XiaomiCloudRpc", () => {
  test("sends miIO methods through /home/rpc/<did>", async () => {
    const cloud = fakeCloud(() => [{ state: 8 }]);
    const rpc = new XiaomiCloudRpc({ cloud, server: "de", did });
    await expect(rpc.call("get_status", [])).resolves.toStrictEqual([
      { state: 8 },
    ]);
    expect(cloud.call).toHaveBeenCalledWith("de", "/home/rpc/123456", {
      id: 1,
      method: "get_status",
      params: [],
    });
    await rpc.call("get_status");
    expect(cloud.call.mock.calls[1][2]).toMatchObject({ id: 2 });
  });

  test("reads MIoT properties through /miotspec/prop/get, keeping the requested labels", async () => {
    const cloud = fakeCloud(() => [
      { did, siid: 2, piid: 2, code: 0, value: 50 },
      { did, siid: 2, piid: 1, code: 0, value: 1 },
    ]);
    const rpc = new XiaomiCloudRpc({ cloud, server: "de", did });
    await expect(
      rpc.call("get_properties", [
        { did: "status", siid: 2, piid: 1 },
        { did: "fan", siid: 2, piid: 2 },
      ]),
    ).resolves.toStrictEqual([
      { did: "fan", siid: 2, piid: 2, code: 0, value: 50 },
      { did: "status", siid: 2, piid: 1, code: 0, value: 1 },
    ]);
    expect(cloud.call).toHaveBeenCalledWith("de", "/miotspec/prop/get", {
      params: [
        { did, siid: 2, piid: 1 },
        { did, siid: 2, piid: 2 },
      ],
    });
  });

  test("writes MIoT properties through /miotspec/prop/set", async () => {
    const cloud = fakeCloud(() => [{ did, siid: 2, piid: 2, code: 0 }]);
    const rpc = new XiaomiCloudRpc({ cloud, server: "de", did });
    await expect(
      rpc.call("set_properties", [{ did: "fan", siid: 2, piid: 2, value: 3 }]),
    ).resolves.toStrictEqual([{ did: "fan", siid: 2, piid: 2, code: 0 }]);
    expect(cloud.call).toHaveBeenCalledWith("de", "/miotspec/prop/set", {
      params: [{ did, siid: 2, piid: 2, value: 3 }],
    });
  });

  test("calls MIoT actions through /miotspec/action", async () => {
    const cloud = fakeCloud(() => ({ did, siid: 2, aiid: 1, code: 0 }));
    const rpc = new XiaomiCloudRpc({ cloud, server: "de", did });
    await expect(
      rpc.call("action", { did: "start", siid: 2, aiid: 1, in: [] }),
    ).resolves.toStrictEqual({ did: "start", siid: 2, aiid: 1, code: 0 });
    expect(cloud.call).toHaveBeenCalledWith("de", "/miotspec/action", {
      params: { did, siid: 2, aiid: 1, in: [] },
    });
  });

  test("turns cloud errors into MiioErrors", async () => {
    const offline = new XiaomiCloudRpc({
      cloud: fakeCloud(() => {
        throw new CloudApiError("/home/rpc/123456 failed: device offline", -2);
      }),
      server: "de",
      did,
    });
    await expect(offline.call("get_status")).rejects.toMatchObject({
      code: "-2",
      message: "Xiaomi Cloud: /home/rpc/123456 failed: device offline",
    });

    const expired = new XiaomiCloudRpc({
      cloud: fakeCloud(() => {
        throw new CloudSessionExpiredError();
      }),
      server: "de",
      did,
    });
    await expect(expired.call("get_status")).rejects.toMatchObject({
      code: "cloud-session-expired",
    });
  });
});

describe("CloudFallbackDeviceApi", () => {
  test("uses the local connection while it answers", async () => {
    const cloud = fakeCloud(() => "cloud");
    const local = fakeLocal(() => "local");
    const api = new CloudFallbackDeviceApi({
      cloud,
      server: "de",
      did,
      local,
      address: "192.168.1.20",
    });
    await expect(api.call("get_status")).resolves.toBe("local");
    expect(local.call).toHaveBeenCalledWith("get_status", [], { retries: 2 });
    expect(cloud.call).not.toHaveBeenCalled();
    expect(api.transport).toBe("local");
    expect(api.id).toBe(123456);
    expect(api.model).toBe("roborock.vacuum.s5");
    expect(api.token).toBe(local.token);
  });

  test("doesn't use the cloud for device errors", async () => {
    const cloud = fakeCloud(() => "cloud");
    const local = fakeLocal(() => {
      throw new MiioError("Invalid argument", "-5001");
    });
    const api = new CloudFallbackDeviceApi({
      cloud,
      server: "de",
      did,
      local,
      address: "192.168.1.20",
    });
    await expect(api.call("app_start")).rejects.toMatchObject({
      code: "-5001",
    });
    expect(cloud.call).not.toHaveBeenCalled();
  });

  test("uses the cloud after a local timeout, and the local connection again once it answers", async () => {
    vi.useFakeTimers();
    const cloud = fakeCloud(() => "cloud");
    let reachable = false;
    const local = fakeLocal(() => (reachable ? "local" : timeout()));
    const api = new CloudFallbackDeviceApi({
      cloud,
      server: "de",
      did,
      local,
      address: "192.168.1.20",
    });

    await expect(api.call("get_status")).resolves.toBe("cloud");
    expect(api.transport).toBe("cloud");
    // No local attempts until LOCAL_RETRY_MS
    local.call.mockClear();
    await expect(api.call("get_status")).resolves.toBe("cloud");
    expect(local.call).not.toHaveBeenCalled();

    // Checked in the background: still not answering
    vi.advanceTimersByTime(LOCAL_RETRY_MS);
    await expect(api.call("get_status")).resolves.toBe("cloud");
    expect(local.call).toHaveBeenCalledWith("miIO.info", [], { retries: 1 });
    await vi.waitFor(() => expect(api.transport).toBe("cloud"));

    reachable = true;
    vi.advanceTimersByTime(LOCAL_RETRY_MS);
    await expect(api.call("get_status")).resolves.toBe("cloud");
    await vi.waitFor(() => expect(api.transport).toBe("local"));
    await expect(api.call("get_status")).resolves.toBe("local");
  });

  test("without a local connection: uses the cloud and connects locally later", async () => {
    vi.useFakeTimers();
    const cloud = fakeCloud(() => "cloud");
    const local = fakeLocal(() => "local");
    const connectLocal = vi.fn(async () => local);
    const api = new CloudFallbackDeviceApi({
      cloud,
      server: "de",
      did,
      model: "xiaomi.vacuum.d101",
      connectLocal,
      address: "192.168.1.20",
      port: 54321,
    });
    expect(api.model).toBe("xiaomi.vacuum.d101");
    expect(api.address).toBe("192.168.1.20");
    expect(api.token).toBeNull();

    await expect(api.call("get_status")).resolves.toBe("cloud");
    expect(connectLocal).not.toHaveBeenCalled();

    vi.advanceTimersByTime(LOCAL_RETRY_MS);
    await expect(api.call("get_status")).resolves.toBe("cloud");
    await vi.waitFor(() => expect(api.transport).toBe("local"));
    await expect(api.call("get_status")).resolves.toBe("local");
    expect(connectLocal).toHaveBeenCalledTimes(1);
  });

  test("rejects sub-device calls through the cloud", async () => {
    const api = new CloudFallbackDeviceApi({
      cloud: fakeCloud(() => "cloud"),
      server: "de",
      did,
      address: "192.168.1.20",
    });
    await expect(
      api.call("get_prop", ["power"], { sid: "lumi.1" }),
    ).rejects.toThrow("Sub-device calls are not supported");
  });

  test("connected until closed", () => {
    const api = new CloudFallbackDeviceApi({
      cloud: fakeCloud(() => "cloud"),
      server: "de",
      did: "blt.1.abc",
      address: "192.168.1.20",
    });
    expect(api.connected).toBe(true);
    expect(api.id).toBe("blt.1.abc");
    api.close();
    expect(api.connected).toBe(false);
  });

  test("cloudFallbackApiOf", () => {
    const api = new CloudFallbackDeviceApi({
      cloud: fakeCloud(() => "cloud"),
      server: "de",
      did,
      address: "192.168.1.20",
    });
    expect(cloudFallbackApiOf({ handle: { api } })).toBe(api);
    expect(cloudFallbackApiOf({ handle: { api: {} } })).toBeUndefined();
    expect(cloudFallbackApiOf(undefined)).toBeUndefined();
  });
});
