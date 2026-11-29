import {
  extractAttributeValue,
  parseSwitchState,
  type HubitatDevice,
} from "./hubitat-client";

export type MultiDeviceSwitchMode = "on" | "off" | "smart-toggle";
export type SwitchCommand = "on" | "off";
export type SwitchState = "on" | "off";

export type HubitatMultiDeviceSwitchSettings = {
  // Hubitat Maker API connection (shared via global settings)
  hubIp?: string;
  appId?: string;
  accessToken?: string;

  // Selected Hubitat device IDs to control together
  deviceIds?: string[] | string;

  // Explicit mode: Turn All On ("on"), Turn All Off ("off"), or Smart Toggle ("smart-toggle")
  mode?: MultiDeviceSwitchMode | string;

  // Optional custom title; when blank/unset, preserve the user's Stream Deck title
  customLabel?: string;
};

export type NormalizedMultiDeviceSwitchConfig = {
  deviceIds: string[];
  mode: MultiDeviceSwitchMode;
  customLabel?: string;
};

export type DeviceCommandFailure = {
  deviceId: string;
  // read-state: device details/state could not be loaded (offline, HTTP error)
  // unsupported: device loaded but is not switch-capable; never sent a command
  // send-command: switch command dispatch failed
  phase: "read-state" | "unsupported" | "send-command";
  error: unknown;
};

export type MultiDeviceSwitchExecutionResult = {
  command?: SwitchCommand;
  succeededDeviceIds: string[];
  failedDeviceIds: string[];
  unsupportedDeviceIds: string[];
  failures: DeviceCommandFailure[];
  hasFailures: boolean;
};

export type MultiDeviceSwitchClient = {
  getDevice(deviceId: string): Promise<HubitatDevice>;
  sendCommand(deviceId: string, command: SwitchCommand): Promise<void>;
};

/**
 * A device is switch-capable when it reports the Hubitat "Switch" capability,
 * or (for drivers that omit capabilities) exposes both `on` and `off`
 * commands. Maker API may list capabilities as strings or as attribute
 * descriptor objects, and commands as strings or `{ command }` objects.
 */
export function isSwitchCapableDevice(
  device: HubitatDevice | undefined,
): boolean {
  if (!device) {
    return false;
  }

  for (const cap of device.capabilities ?? []) {
    if (typeof cap === "string" && cap.trim().toLowerCase() === "switch") {
      return true;
    }
  }

  const commandNames = new Set<string>();
  for (const cmd of device.commands ?? []) {
    const name =
      typeof cmd === "string"
        ? cmd
        : cmd && typeof (cmd as { command?: unknown }).command === "string"
          ? (cmd as { command: string }).command
          : "";
    commandNames.add(name.trim().toLowerCase());
  }

  return commandNames.has("on") && commandNames.has("off");
}

export const DEFAULT_MULTI_DEVICE_SWITCH_MODE: MultiDeviceSwitchMode =
  "smart-toggle";

/**
 * Normalize a raw mode setting into one of the three supported modes:
 * - "on" (Turn All On)
 * - "off" (Turn All Off)
 * - "smart-toggle" (Smart Toggle)
 */
export function normalizeMultiDeviceSwitchMode(
  raw: unknown,
): MultiDeviceSwitchMode {
  if (typeof raw !== "string") {
    return DEFAULT_MULTI_DEVICE_SWITCH_MODE;
  }

  const normalized = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  switch (normalized) {
    case "on":
    case "all-on":
    case "turn-all-on":
      return "on";
    case "off":
    case "all-off":
    case "turn-all-off":
      return "off";
    case "smart-toggle":
    case "toggle":
      return "smart-toggle";
    default:
      return DEFAULT_MULTI_DEVICE_SWITCH_MODE;
  }
}

/**
 * Normalize selected device IDs from either an array (sdpi-checkbox-list) or
 * a comma-separated string, trimming whitespace and deduplicating in order.
 */
export function normalizeDeviceIds(raw: unknown): string[] {
  const candidates: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) {
      continue;
    }

    const id = String(candidate).trim();
    if (!id || seen.has(id)) {
      continue;
    }

    seen.add(id);
    normalized.push(id);
  }

  return normalized;
}

/**
 * Normalize an optional custom label. Blank or whitespace-only values resolve
 * to `undefined` so the user's Stream Deck title is preserved.
 */
export function normalizeCustomLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }

  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalize persisted action settings into a validated runtime configuration.
 */
export function normalizeMultiDeviceSwitchConfig(
  settings: HubitatMultiDeviceSwitchSettings | undefined,
): NormalizedMultiDeviceSwitchConfig {
  const s = settings ?? {};
  return {
    deviceIds: normalizeDeviceIds(s.deviceIds),
    mode: normalizeMultiDeviceSwitchMode(s.mode),
    customLabel: normalizeCustomLabel(s.customLabel),
  };
}

/**
 * Resolve the Smart Toggle target command from current device switch states:
 * - If any selected device is on (`any-on`) -> turn all selected devices off (`all-off`).
 * - If all selected devices are off (`all-off`) -> turn all selected devices on (`all-on`).
 */
export function resolveSmartToggleCommand(
  states: ReadonlyArray<SwitchState | undefined>,
): SwitchCommand {
  return states.some((state) => state === "on") ? "off" : "on";
}

/**
 * Execute a multi-device switch action against Hubitat Maker API.
 *
 * Every selected device is first loaded and checked for switch capability, so
 * unsupported device types are rejected before any command is dispatched.
 * Devices that cannot be loaded (offline / HTTP error) are also excluded, since
 * their capability cannot be verified. Smart Toggle resolves its command from
 * the switch states of the verified devices only.
 *
 * Uses `Promise.allSettled` so a failure on one device does not block the
 * remaining devices from receiving their command.
 */
export async function executeMultiDeviceSwitch(
  client: MultiDeviceSwitchClient,
  config: NormalizedMultiDeviceSwitchConfig,
): Promise<MultiDeviceSwitchExecutionResult> {
  const { deviceIds, mode } = config;
  const failures: DeviceCommandFailure[] = [];

  const buildResult = (
    command: SwitchCommand | undefined,
    succeededDeviceIds: string[],
  ): MultiDeviceSwitchExecutionResult => {
    const failedSet = new Set(failures.map((f) => f.deviceId));
    return {
      command,
      succeededDeviceIds,
      failedDeviceIds: deviceIds.filter((id) => failedSet.has(id)),
      unsupportedDeviceIds: failures
        .filter((f) => f.phase === "unsupported")
        .map((f) => f.deviceId),
      failures,
      hasFailures: failures.length > 0,
    };
  };

  if (deviceIds.length === 0) {
    return buildResult(undefined, []);
  }

  const detailSettled = await Promise.allSettled(
    deviceIds.map((deviceId) => client.getDevice(deviceId)),
  );

  const eligibleDeviceIds: string[] = [];
  const eligibleStates: Array<SwitchState | undefined> = [];

  detailSettled.forEach((entry, index) => {
    const deviceId = deviceIds[index];
    if (entry.status === "rejected") {
      failures.push({ deviceId, phase: "read-state", error: entry.reason });
      return;
    }

    if (!isSwitchCapableDevice(entry.value)) {
      failures.push({
        deviceId,
        phase: "unsupported",
        error: new Error("Device is not switch-capable"),
      });
      return;
    }

    eligibleDeviceIds.push(deviceId);
    eligibleStates.push(
      parseSwitchState(extractAttributeValue(entry.value, "switch")),
    );
  });

  // Nothing verified as switch-capable: abort rather than guessing.
  if (eligibleDeviceIds.length === 0) {
    return buildResult(undefined, []);
  }

  const command: SwitchCommand =
    mode === "on" || mode === "off"
      ? mode
      : resolveSmartToggleCommand(eligibleStates);

  const sendSettled = await Promise.allSettled(
    eligibleDeviceIds.map((deviceId) => client.sendCommand(deviceId, command)),
  );

  const succeededDeviceIds: string[] = [];
  sendSettled.forEach((entry, index) => {
    const deviceId = eligibleDeviceIds[index];
    if (entry.status === "fulfilled") {
      succeededDeviceIds.push(deviceId);
    } else {
      failures.push({ deviceId, phase: "send-command", error: entry.reason });
    }
  });

  return buildResult(command, succeededDeviceIds);
}
