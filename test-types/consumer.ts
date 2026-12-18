// Compiled against the published types (`npm run test:types`), the way the plugins use node-miio.
// It isn't run: it only has to type-check.
import * as miio from "node-miio";
import {
  configureLogging,
  isKnownVacuumState,
  isVacuum,
  MiotVacuum,
  VACUUM_STATES,
  vacuumActivity,
  Vacuum,
  type ErrorChangedEvent,
  type MiioLogger,
  type StateChangedEvent,
  type VacuumActivity,
  type VacuumDevice,
  type VacuumMode,
  type VacuumState,
} from "node-miio";

const logger: MiioLogger = { debug: (message: string) => console.log(message) };
configureLogging({ logger });

export async function connect(address: string, token: string) {
  const device = await miio.device({ address, token, logger });
  if (!isVacuum(device)) {
    return undefined;
  }
  return useVacuum(device);
}

async function useVacuum(device: VacuumDevice) {
  const model: string | undefined = device.miioModel;
  device.on("stateChanged", (change: StateChangedEvent) =>
    console.log(model, change.key, change.value),
  );
  device.on("errorChanged", (error: ErrorChangedEvent) =>
    console.log(error?.id, error?.description),
  );
  if (!device.connected) {
    return undefined;
  }

  await device.poll();
  const state: string | undefined = device.property<string>("state");
  const props: Record<string, unknown> = device.properties;
  console.log(state, props, device.matches("type:vacuum"));

  // Capabilities
  const battery: number = await device.batteryLevel();
  const charging: boolean = await device.charging;
  const cleaning: boolean = await device.cleaning();
  const fanSpeed: number | null = await device.fanSpeed();
  const fullState: Record<string, unknown> = await device.state();
  const error = await device.error;
  console.log(battery, charging, cleaning, fanSpeed, fullState, error?.id);
  await device.charge();
  await device.clean();
  device.on("batteryLevelChanged", (level: number) => console.log(level));

  // States
  const activity: VacuumActivity | undefined = vacuumActivity(state);
  const states: VacuumState[] = Object.keys(VACUUM_STATES) as VacuumState[];
  if (isKnownVacuumState(state)) {
    const known: VacuumState = state;
    console.log(known, VACUUM_STATES[known]);
  } else if (device instanceof MiotVacuum && state?.startsWith("unknown-")) {
    const description: string | undefined = device.describeStatus(
      Number(state.slice("unknown-".length)),
    );
    console.log(description);
  }
  console.log(activity, states);

  // Common vacuum API
  const fanSpeeds: VacuumMode[] = await device.fanSpeeds();
  const waterBoxModes: VacuumMode[] = await device.waterBoxModes();
  console.log(fanSpeeds[0]?.value, fanSpeeds[0]?.name, waterBoxModes);
  await device.activateCleaning();
  await device.pause();
  await device.activateCharging();
  await device.find();
  await device.changeFanSpeed(fanSpeeds[0].value);
  await device.cleanRooms([16, 17]);
  const info = await device.getDeviceInfo();
  const serial: string = await device.getSerialNumber();
  console.log(info, serial, await device.getRoomMap(), await device.getTimer());

  // Roborock-only API
  if (device instanceof Vacuum) {
    await device.cleanRooms([16], { repeat: 2 });
    await device.cleanZones([[25500, 25500, 26500, 26500, 1]]);
    await device.sendToLocation(25500, 25500);
    await device.startDustCollection();
    await device.startMopWash();
    await device.startMopDrying();
    const maps: Array<{ id: number; name: string }> = await device.getMaps();
    const backups: Array<{ id: number; savedAt: Date }> =
      await device.getBackupMaps();
    if (backups[0]) await device.loadBackupMap(backups[0].id);
    const waterBoxMode: number | undefined = await device.getWaterBoxMode();
    const presets: miio.CleanPreset[] = await device.cleanPresets();
    if (presets[0]) await device.setCleanMotorMode(presets[0]);
    console.log(
      maps,
      backups,
      waterBoxMode,
      device.property<boolean>("waterShortage"),
    );
  }

  // MIoT-only API
  if (device instanceof MiotVacuum) {
    const types = await device.cleaningTypes();
    await device.setCleaningType(types[0].value);
  }

  device.destroy();
}

// Roborock app accounts (experimental): list the robots
export async function roborockDevices() {
  const session = await miio.loadRoborockSession();
  if (!session) return [];
  const devices: miio.RoborockDevice[] = await new miio.RoborockWebApi(
    session,
  ).getDevices();
  const api = new miio.RoborockWebApi(session);
  const routines: miio.RoborockRoutine[] = devices[0]
    ? await api.getRoutines(devices[0].duid)
    : [];
  if (routines[0]) await api.runRoutine(routines[0].id);
  return devices.map(
    ({ model, protocolVersion }) => `${model} ${protocolVersion}`,
  );
}

// Xiaomi Cloud: the manual scenes that use a device
export async function xiaomiScenes(did: string) {
  const session = await miio.loadSession();
  if (!session) return [];
  const cloud = new miio.XiaomiCloud(session);
  const scenes: miio.XiaomiScene[] = await cloud.getScenes("de", { did });
  if (scenes[0]) await cloud.runScene("de", scenes[0].id);
  return scenes.map(({ name }) => name);
}

// Roborock app robots over the local network (experimental)
export async function roborockStatus(address: string) {
  const session = await miio.loadRoborockSession();
  if (!session) return;
  const home = await new miio.RoborockWebApi(session).getHomeData();
  const [robot] = miio.toDevices(home);
  const mqtt = new miio.RoborockMqttSession(session.userData.rriot);
  const device = await miio.roborockDevice({
    duid: robot.duid,
    localKey: robot.localKey,
    model: robot.model ?? "roborock.vacuum.a296",
    address,
    mqtt,
    localProtocolVersion: "L01",
  });
  if (device instanceof Vacuum) {
    const rooms: miio.RoborockRoom[] = miio.roomNames(
      await device.getRoomMap(),
      home.rooms,
    );
    console.log(await device.batteryLevel(), rooms[0]?.name);
    const map = await miio.roborockApiOf(device)?.getMap();
    console.log(
      map?.currentRoom,
      miio.roborockApiOf(device)?.localProtocolVersion,
    );
  }
  await device.destroy();
  await mqtt.close();
}

// The setup UI tells users how well their model is supported
export async function supportBadge(model: string): Promise<string> {
  const { level }: miio.ModelSupport = await miio.modelSupport(model);
  const labels: Record<miio.ModelSupportLevel, string> = {
    known: "Supported",
    miot: "Supported (MIoT spec)",
    brand: "Likely works",
    unsupported: "Not supported",
  };
  return labels[level];
}

// Robots behind routers that drop UDP: the Xiaomi Cloud forwards the calls
export async function cloudFallback(cloud: miio.XiaomiCloud) {
  const robot = await new miio.CloudDeviceCache(cloud).find({
    ip: "192.168.1.20",
  });
  if (!robot) return;
  const device = await miio.device({
    address: "192.168.1.20",
    token: robot.token,
    cloud: { cloud, server: robot.server, did: robot.did, model: robot.model },
  });
  const transport: "local" | "cloud" | undefined =
    miio.cloudFallbackApiOf(device)?.transport;
  console.log(transport);
  await device.destroy();
}
