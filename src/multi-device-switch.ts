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
  phase: "read-state" | "send-command";
  error: unknown;
};

export type MultiDeviceSwitchExecutionResult = {
  command?: SwitchCommand;
  succeededDeviceIds: string[];
  failedDeviceIds: string[];
  failures: DeviceCommandFailure[];
  hasFailures: boolean;
};

export type MultiDeviceSwitchClient = {
  fetchSwitchState(deviceId: string): Promise<SwitchState | undefined>;
  sendCommand(deviceId: string, command: SwitchCommand): Promise<void>;
};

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
 * Uses `Promise.allSettled` so a failure on one device does not block the
 * remaining devices from receiving their command.
 */
export async function executeMultiDeviceSwitch(
  client: MultiDeviceSwitchClient,
  config: NormalizedMultiDeviceSwitchConfig,
): Promise<MultiDeviceSwitchExecutionResult> {
  const { deviceIds, mode } = config;
  if (deviceIds.length === 0) {
    return {
      command: undefined,
      succeededDeviceIds: [],
      failedDeviceIds: [],
      failures: [],
      hasFailures: false,
    };
  }

  const failures: DeviceCommandFailure[] = [];
  let command: SwitchCommand;

  if (mode === "on" || mode === "off") {
    command = mode;
  } else {
    const readSettled = await Promise.allSettled(
      deviceIds.map((deviceId) => client.fetchSwitchState(deviceId)),
    );

    const knownStates: Array<SwitchState | undefined> = [];
    let readFailureCount = 0;

    readSettled.forEach((entry, index) => {
      const deviceId = deviceIds[index];
      if (entry.status === "fulfilled") {
        knownStates.push(entry.value);
      } else {
        readFailureCount += 1;
        failures.push({
          deviceId,
          phase: "read-state",
          error: entry.reason,
        });
      }
    });

    // If every state read failed, abort rather than blindly guessing a command.
    if (readFailureCount === deviceIds.length) {
      return {
        command: undefined,
        succeededDeviceIds: [],
        failedDeviceIds: [...deviceIds],
        failures,
        hasFailures: true,
      };
    }

    command = resolveSmartToggleCommand(knownStates);
  }

  const sendSettled = await Promise.allSettled(
    deviceIds.map((deviceId) => client.sendCommand(deviceId, command)),
  );

  const succeededDeviceIds: string[] = [];

  sendSettled.forEach((entry, index) => {
    const deviceId = deviceIds[index];
    if (entry.status === "fulfilled") {
      succeededDeviceIds.push(deviceId);
    } else {
      failures.push({
        deviceId,
        phase: "send-command",
        error: entry.reason,
      });
    }
  });

  const failedSet = new Set(failures.map((f) => f.deviceId));
  const failedDeviceIds = deviceIds.filter((id) => failedSet.has(id));

  return {
    command,
    succeededDeviceIds,
    failedDeviceIds,
    failures,
    hasFailures: failures.length > 0,
  };
}
