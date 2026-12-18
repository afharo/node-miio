import type { DeviceApi, DeviceInfo } from "../device_info.js";
import { createDebug, type MiioLogger } from "../logger.js";
import { isMiioError, MiioError } from "../miio_error.js";

import { CloudApiError, CloudSessionExpiredError } from "./errors.js";

/** After the local connection fails, how long to use the cloud only before trying it again */
export const LOCAL_RETRY_MS = 5 * 60_000;

/** Local attempts (of 2 s each) before a call goes through the cloud */
const LOCAL_RETRIES = 2;

export interface CloudFallbackOptions {
  /** The Xiaomi Cloud client (`XiaomiCloud`) of the account the device is in */
  cloud: {
    call(server: string, path: string, data: unknown): Promise<unknown>;
  };
  /** The server the device is registered in (`de`, `us`, `cn`…: {@link CloudDevice.server}) */
  server: string;
  /** The device ID in the account (`CloudDevice.did`) */
  did: string;
  /** The device model (`CloudDevice.model`): needed when the device can't be reached locally at all */
  model?: string;
}

type Params = unknown;

interface MiotRequest {
  did: string;
  siid: number;
  piid?: number;
  aiid?: number;
  [key: string]: unknown;
}

/**
 * Sends the device's RPC calls through the Xiaomi Cloud, which forwards them to the device over its own cloud
 * connection: miIO methods through `/home/rpc/<did>`, MIoT properties and actions through `/miotspec/…`.
 */
export class XiaomiCloudRpc {
  private nextId = 1;

  constructor(private readonly options: CloudFallbackOptions) {}

  get did() {
    return this.options.did;
  }

  /**
   * @param method The method
   * @param params The params
   * @returns The result
   * Throws a `MiioError` with the cloud's error code (e.g. `-2` when the device is offline) or `cloud-session-expired`
   */
  async call(method: string, params: Params = []): Promise<unknown> {
    try {
      switch (method) {
        case "get_properties":
          return this.withRequestedDids(
            params as MiotRequest[],
            await this.miotspec("/miotspec/prop/get", params as MiotRequest[]),
          );
        case "set_properties":
          return this.withRequestedDids(
            params as MiotRequest[],
            await this.miotspec("/miotspec/prop/set", params as MiotRequest[]),
          );
        case "action": {
          const request = params as MiotRequest;
          const result = (await this.options.cloud.call(
            this.options.server,
            "/miotspec/action",
            { params: { ...request, did: this.did } },
          )) as MiotRequest | undefined;
          return result && { ...result, did: request.did };
        }
        default:
          return await this.options.cloud.call(
            this.options.server,
            `/home/rpc/${this.did}`,
            { id: this.nextId++, method, params },
          );
      }
    } catch (err) {
      if (err instanceof CloudSessionExpiredError) {
        throw new MiioError(err.message, "cloud-session-expired");
      }
      if (err instanceof CloudApiError) {
        throw new MiioError(
          `Xiaomi Cloud: ${err.message}`,
          String(err.code ?? "cloud-error"),
        );
      }
      throw err;
    }
  }

  private async miotspec(path: string, requests: MiotRequest[]) {
    return (await this.options.cloud.call(this.options.server, path, {
      params: requests.map((r) => ({ ...r, did: this.did })),
    })) as MiotRequest[] | undefined;
  }

  /**
   * The cloud needs the real device ID in `did`, where the local protocol echoes a free-form label: restore it.
   *
   * @param requests The requests
   * @param results The cloud's results
   * @returns The results, with the `did` of their request
   */
  private withRequestedDids(
    requests: MiotRequest[],
    results: MiotRequest[] | undefined,
  ) {
    if (!Array.isArray(results)) return results;
    return results.map((result, i) => {
      const request =
        requests.find(
          (r) => r.siid === result.siid && r.piid === result.piid,
        ) ?? requests[i];
      return request ? { ...result, did: request.did } : result;
    });
  }
}

export interface CloudFallbackDeviceApiOptions extends CloudFallbackOptions {
  /** The local (UDP) connection, when the device answered locally */
  local?: DeviceInfo;
  /** Connects locally again (when the first connection failed) */
  connectLocal?: () => Promise<DeviceInfo>;
  address: string;
  port?: number;
  logger?: MiioLogger;
}

/**
 * The connection of a miIO device that falls back to the Xiaomi Cloud when it can't be reached over UDP (e.g.
 * routers that drop UDP between networks). Calls go locally while the device answers; after a local timeout they go
 * through the cloud, and the local connection is checked again in the background every {@link LOCAL_RETRY_MS}.
 */
export class CloudFallbackDeviceApi implements DeviceApi {
  private local?: DeviceInfo;
  private localFailedAt?: number;
  private probing?: Promise<void>;
  private closed = false;
  private readonly rpc: XiaomiCloudRpc;
  private readonly debug;
  private _logger?: MiioLogger;
  private _model?: string;

  constructor(private readonly options: CloudFallbackDeviceApiOptions) {
    this.rpc = new XiaomiCloudRpc(options);
    this.local = options.local;
    this._logger = options.logger;
    this._model = options.local?.model ?? options.model;
    this.debug = createDebug(
      `miio:cloud-fallback:${options.did}`,
      () => this.logger,
    );
    if (!this.local) this.localFailedAt = Date.now();
  }

  get id(): number | string {
    return /^\d+$/.test(this.options.did)
      ? Number(this.options.did)
      : this.options.did;
  }

  get model() {
    return this.local?.model ?? this._model;
  }

  set model(model: string | undefined) {
    this._model = model;
  }

  get address() {
    return this.local?.address ?? this.options.address;
  }

  get port() {
    return this.local?.port ?? this.options.port;
  }

  get token() {
    return this.local?.token ?? null;
  }

  get autoToken() {
    return this.local?.autoToken ?? false;
  }

  get logger() {
    return this._logger;
  }

  set logger(logger: MiioLogger | undefined) {
    this._logger = logger;
    if (this.local) this.local.logger = logger;
  }

  /** `false` only after {@link close}: the cloud doesn't need the local socket */
  get connected() {
    return !this.closed;
  }

  /** How the device is reached right now */
  get transport(): "local" | "cloud" {
    return this.local && this.localFailedAt === undefined ? "local" : "cloud";
  }

  /**
   * Checks in the background whether the device answers locally again.
   */
  private probeLocal() {
    if (this.probing || this.closed) return;
    if (
      this.localFailedAt !== undefined &&
      Date.now() - this.localFailedAt < LOCAL_RETRY_MS
    ) {
      return;
    }
    this.localFailedAt = Date.now();
    this.probing = (async () => {
      try {
        if (this.local) {
          await this.local.call("miIO.info", [], { retries: 1 });
        } else if (this.options.connectLocal) {
          this.local = await this.options.connectLocal();
          this.local.logger = this._logger;
        } else {
          return;
        }
        this.debug("The device answers locally again");
        this.localFailedAt = undefined;
      } catch (err) {
        this.debug(`Still not reachable locally: ${(err as Error).message}`);
      } finally {
        this.probing = undefined;
      }
    })();
  }

  call = (async (
    method: string,
    params: Params = [],
    options: { sid?: number | string; retries?: number } = {},
  ) => {
    if (this.local && this.localFailedAt === undefined) {
      try {
        return await this.local.call(method as never, params as never, {
          ...options,
          retries: Math.min(options.retries ?? LOCAL_RETRIES, LOCAL_RETRIES),
        });
      } catch (err) {
        if (!isMiioError(err) || err.code !== "timeout") throw err;
        this.debug(
          `${method} timed out locally, using the Xiaomi Cloud for the next ${LOCAL_RETRY_MS / 60_000} minutes`,
        );
        this.localFailedAt = Date.now();
      }
    } else {
      this.probeLocal();
    }
    if (options.sid !== undefined) {
      throw new MiioError(
        "Sub-device calls are not supported through the Xiaomi Cloud",
        "timeout",
      );
    }
    return this.rpc.call(method, params);
  }) as DeviceApi["call"];

  close() {
    this.closed = true;
  }
}

/**
 * @param device A device (e.g. from `device({ cloud })`)
 * @returns Its cloud fallback connection (to read its `transport`), or `undefined` without the `cloud` option
 */
export function cloudFallbackApiOf(
  device: unknown,
): CloudFallbackDeviceApi | undefined {
  const api = (device as { handle?: { api?: unknown } } | undefined)?.handle
    ?.api;
  return api instanceof CloudFallbackDeviceApi ? api : undefined;
}
