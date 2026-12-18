import {
  CloudFallbackDeviceApi,
  type CloudFallbackOptions,
} from "./cloud/device_api.js";
import { Device, IDevice } from "./device.js";
import type { DeviceApi, DeviceInfo } from "./device_info.js";
import { DreameVacuum } from "./devices/vacuums/dreamevacuum.js";
import {
  isPlaceholderSpec,
  isSupportedMiotVacuum,
  MiotVacuum,
} from "./devices/vacuums/miot-vacuum.js";
import { Vacuum } from "./devices/vacuums/vacuum.js";
import { ViomiVacuum } from "./devices/vacuums/viomivacuum.js";
import { isMiioError, MiioError } from "./miio_error.js";
import { MiotSpecIndex } from "./miot/miot_spec.js";
import { getMiotSpecClient } from "./miot/spec_client.js";
import {
  LEGACY_VACUUM_MODEL,
  LEGACY_WHEN_PLACEHOLDER_SPEC,
} from "./model_support.js";
import { models } from "./models.js";
import { type FindDeviceViaAddressOptions, network } from "./network.js";
import { Placeholder } from "./placeholder.js";

export interface ConnectToDeviceOptions extends FindDeviceViaAddressOptions {
  withPlaceholder?: boolean;
  /**
   * The device in the Xiaomi account: calls go through the Xiaomi Cloud when the device can't be reached over UDP
   * (e.g. routers that drop UDP between networks). Local calls are still preferred.
   */
  cloud?: CloudFallbackOptions;
}

type DeviceHandleForConnect = ConstructorParameters<typeof Device>[0];

/**
 * Tries to create a spec-driven vacuum. It only succeeds if a spec is available, it describes a supported vacuum,
 * and the device responds to `get_properties` for its status (so devices that only speak legacy miIO keep working).
 *
 * @param model The device model
 * @param handle The device handle
 * @returns The device, or `undefined` if MIoT can't be used
 */
async function tryMiotVacuum(
  model: string,
  handle: DeviceHandleForConnect,
): Promise<IDevice | undefined> {
  const resolved = await getMiotSpecClient()
    .getSpec(model)
    .catch(() => undefined);
  if (
    !resolved ||
    !isSupportedMiotVacuum(resolved.spec) ||
    (LEGACY_WHEN_PLACEHOLDER_SPEC.test(model) &&
      isPlaceholderSpec(resolved.spec))
  ) {
    return undefined;
  }

  const status = new MiotSpecIndex(resolved.spec).property("vacuum", "status");
  if (!status) return undefined;
  try {
    const [result] = await handle.api.call("get_properties", [
      { did: "status", siid: status.siid, piid: status.piid },
    ]);
    if (!result || result.code !== 0) return undefined;
  } catch {
    return undefined;
  }
  return new MiotVacuum(handle, resolved.spec) as unknown as IDevice;
}

/**
 * Connects over UDP, or through the Xiaomi Cloud (with `options.cloud`) when the device doesn't answer.
 *
 * @param options The connection options
 * @returns The connection
 */
async function connectApi(options: ConnectToDeviceOptions): Promise<DeviceApi> {
  const { cloud } = options;
  if (!cloud) return network.findDeviceViaAddress(options);

  const connectLocal = () =>
    network.findDeviceViaAddress({ ...options, model: cloud.model });
  const common = {
    ...cloud,
    address: options.address,
    port: options.port,
    logger: options.logger,
    connectLocal,
  };
  try {
    return new CloudFallbackDeviceApi({
      ...common,
      local: await connectLocal(),
    });
  } catch (err) {
    if (
      !isMiioError(err) ||
      (err.code !== "timeout" && err.code !== "connection-failure")
    ) {
      throw err;
    }
  }

  const api = new CloudFallbackDeviceApi(common);
  if (!api.model) {
    const info = await api.call("miIO.info");
    api.model = info.model;
  }
  return api;
}

/**
 *
 * @param options
 */
export async function connectToDevice(options: ConnectToDeviceOptions) {
  const handle = network.ref();
  let device: IDevice;

  try {
    // Connecting to a device via IP, ask the network if it knows about it
    const deviceInfo = await connectApi(options);
    const ref = network.ref();
    const deviceHandle = {
      ref:
        deviceInfo instanceof CloudFallbackDeviceApi
          ? {
              release: () => {
                deviceInfo.close();
                ref.release();
              },
            }
          : ref,
      api: deviceInfo,
    };

    // Try to resolve the correct model, otherwise use the generic device
    let d = models[deviceInfo.model as string];

    const model = deviceInfo.model ?? "";
    let miotDevice: IDevice | undefined;

    // Accept any vacuum in the form of 'WORD.vacuum.*'
    if (!d && /^\w+\.vacuum\./.test(model)) {
      if (!LEGACY_VACUUM_MODEL.test(model)) {
        miotDevice = await tryMiotVacuum(model, deviceHandle);
      }
      if (model.startsWith("viomi.")) {
        d = ViomiVacuum;
      } else if (model.startsWith("dreame.")) {
        d = DreameVacuum;
      } else {
        d = Vacuum;
      }
    }

    if (miotDevice) {
      device = miotDevice;
    } else if (!d) {
      device = new Device(deviceHandle);
    } else {
      device = new d(deviceHandle);
    }
  } catch (e) {
    if (
      isMiioError(e) &&
      (e.code === "missing-token" || e.code === "connection-failure") &&
      options.withPlaceholder
    ) {
      const deviceHandle = {
        ref: network.ref(),
        api: e.device as DeviceInfo,
      };

      device = new Placeholder(deviceHandle);
    } else {
      // Error handling - make sure to always release the handle
      handle.release();

      (e as MiioError).device = void 0;
      throw e;
    }
  }
  // Make sure to release the handle
  handle.release();

  return device.init();
}
