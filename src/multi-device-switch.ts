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
 * How long a commanded switch state is trusted over a contradicting reported
 * state. Hubitat devices report their new state asynchronously after a
 * command, so a detail read shortly after a fan-out may still return the old
 * state.
 */
export const DEFAULT_EXPECTED_STATE_TTL_MS = 8000;

/**
 * Per-connection memory shared across presses:
 * - Switch-capable device IDs already verified (from a device detail read or
 *   the Property Inspector device listing). Only positives are cached, so a
 *   device rejected as unsupported is always re-verified.
 * - Recently commanded switch states, so Smart Toggle does not repeat a
 *   command when the hub still reports the pre-command state.
 */
export class SwitchDeviceMemory {
  private readonly switchCapable = new Set<string>();
  private readonly expected = new Map<
    string,
    { state: SwitchState; expiresAt: number }
  >();

  constructor(
    private readonly expectedStateTtlMs = DEFAULT_EXPECTED_STATE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  isKnownSwitchCapable(deviceId: string): boolean {
    return this.switchCapable.has(deviceId);
  }

  rememberSwitchCapable(deviceId: string): void {
    this.switchCapable.add(deviceId);
  }

  forgetSwitchCapable(deviceId: string): void {
    this.switchCapable.delete(deviceId);
  }

  /**
   * Replace the verified capability snapshot from a successful picker refresh.
   * A device omitted from the new snapshot may have lost its Switch capability,
   * so keeping older positive entries would allow stale On/Off commands.
   */
  replaceDevices(devices: ReadonlyArray<HubitatDevice>): void {
    this.switchCapable.clear();
    for (const device of devices) {
      if (device && isSwitchCapableDevice(device)) {
        this.switchCapable.add(String(device.id));
      }
    }
  }

  rememberCommandedState(deviceId: string, state: SwitchState): void {
    this.expected.set(deviceId, {
      state,
      expiresAt: this.now() + this.expectedStateTtlMs,
    });
  }

  forgetCommandedState(deviceId: string): void {
    this.expected.delete(deviceId);
  }

  /**
   * Combine a freshly reported state with a recently commanded one. A
   * matching report confirms the command and clears the hint; an unexpired
   * hint wins over a contradicting (likely stale) report.
   */
  reconcileState(
    deviceId: string,
    reported: SwitchState | undefined,
  ): SwitchState | undefined {
    const hint = this.expected.get(deviceId);
    if (!hint) {
      return reported;
    }

    if (hint.expiresAt <= this.now() || reported === hint.state) {
      this.expected.delete(deviceId);
      return reported;
    }

    return hint.state;
  }
}

export type ExecuteMultiDeviceSwitchOptions = {
  memory?: SwitchDeviceMemory;
};

type DeviceOutcome =
  | { deviceId: string; status: "sent" }
  | { deviceId: string; status: "failed"; failure: DeviceCommandFailure };

/**
 * Execute a multi-device switch action against Hubitat Maker API.
 *
 * Switch capability is verified for every selected device before it can be
 * sent a command: either from `memory` (already verified) or from a device
 * detail read. Unsupported devices and devices whose capability cannot be
 * verified (offline / HTTP error) are never sent a command.
 *
 * Turn All On / Turn All Off run one independent pipeline per device, so a
 * verified device is commanded immediately without waiting on detail reads of
 * other devices (or any read at all when its capability is already known).
 *
 * Smart Toggle must read every device's state first; reported states are
 * reconciled with recently commanded states from `memory` so rapid successive
 * presses alternate instead of repeating a command based on stale state.
 *
 * A failure on one device never blocks the remaining devices.
 */
export async function executeMultiDeviceSwitch(
  client: MultiDeviceSwitchClient,
  config: NormalizedMultiDeviceSwitchConfig,
  options: ExecuteMultiDeviceSwitchOptions = {},
): Promise<MultiDeviceSwitchExecutionResult> {
  const { deviceIds, mode } = config;
  const { memory } = options;

  const buildResult = (
    command: SwitchCommand | undefined,
    outcomes: DeviceOutcome[],
  ): MultiDeviceSwitchExecutionResult => {
    const failures: DeviceCommandFailure[] = [];
    const succeededDeviceIds: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === "failed") {
        failures.push(outcome.failure);
      } else if (outcome.status === "sent") {
        succeededDeviceIds.push(outcome.deviceId);
      }
    }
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

  const failed = (
    deviceId: string,
    phase: DeviceCommandFailure["phase"],
    error: unknown,
  ): DeviceOutcome => ({
    deviceId,
    status: "failed",
    failure: { deviceId, phase, error },
  });

  const unsupported = (deviceId: string): DeviceOutcome =>
    failed(deviceId, "unsupported", new Error("Device is not switch-capable"));

  const send = async (
    deviceId: string,
    command: SwitchCommand,
  ): Promise<DeviceOutcome> => {
    try {
      await client.sendCommand(deviceId, command);
    } catch (error) {
      memory?.forgetCommandedState(deviceId);
      return failed(deviceId, "send-command", error);
    }
    memory?.rememberCommandedState(deviceId, command);
    return { deviceId, status: "sent" };
  };

  if (deviceIds.length === 0) {
    return buildResult(undefined, []);
  }

  if (mode === "on" || mode === "off") {
    const command: SwitchCommand = mode;
    const outcomes = await Promise.all(
      deviceIds.map(async (deviceId): Promise<DeviceOutcome> => {
        if (!memory?.isKnownSwitchCapable(deviceId)) {
          let device: HubitatDevice;
          try {
            device = await client.getDevice(deviceId);
          } catch (error) {
            return failed(deviceId, "read-state", error);
          }
          if (!isSwitchCapableDevice(device)) {
            return unsupported(deviceId);
          }
          memory?.rememberSwitchCapable(deviceId);
        }
        return send(deviceId, command);
      }),
    );

    // Nothing verified as switch-capable: no command was dispatched.
    const dispatched = outcomes.some(
      (o) =>
        o.status === "sent" ||
        (o.status === "failed" && o.failure.phase === "send-command"),
    );
    return buildResult(dispatched ? command : undefined, outcomes);
  }

  // Smart Toggle: read every device, then resolve one command for all.
  const detailSettled = await Promise.allSettled(
    deviceIds.map((deviceId) => client.getDevice(deviceId)),
  );

  const eligible: Array<{ deviceId: string; state: SwitchState | undefined }> =
    [];
  const outcomeByDevice = new Map<string, DeviceOutcome>();

  detailSettled.forEach((entry, index) => {
    const deviceId = deviceIds[index];
    if (entry.status === "rejected") {
      outcomeByDevice.set(deviceId, failed(deviceId, "read-state", entry.reason));
      return;
    }

    if (!isSwitchCapableDevice(entry.value)) {
      memory?.forgetSwitchCapable(deviceId);
      outcomeByDevice.set(deviceId, unsupported(deviceId));
      return;
    }

    memory?.rememberSwitchCapable(deviceId);
    const reported = parseSwitchState(
      extractAttributeValue(entry.value, "switch"),
    );
    eligible.push({
      deviceId,
      state: memory ? memory.reconcileState(deviceId, reported) : reported,
    });
  });

  // Nothing verified as switch-capable: abort rather than guessing.
  if (eligible.length === 0) {
    return buildResult(
      undefined,
      deviceIds.map((id) => outcomeByDevice.get(id)!),
    );
  }

  const command = resolveSmartToggleCommand(eligible.map((e) => e.state));
  const sent = await Promise.all(
    eligible.map(({ deviceId }) => send(deviceId, command)),
  );
  for (const outcome of sent) {
    outcomeByDevice.set(outcome.deviceId, outcome);
  }

  return buildResult(
    command,
    deviceIds.map((id) => outcomeByDevice.get(id)!),
  );
}
