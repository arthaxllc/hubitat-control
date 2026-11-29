export type HubitatConfig = {
  /** Hubitat hub IP or hostname, e.g. 192.168.1.64 */
  hubIp: string;
  /** Maker API app ID, e.g. 110 */
  appId: string;
  /** Maker API access token */
  accessToken: string;
};

export type HubitatGlobalSettings = {
  hubIp: string | null;
  appId: string | null;
  accessToken: string | null;
};

export type HubitatDeviceAttribute = {
  name: string;
  value?: unknown;
  currentValue?: unknown;
};

export type HubitatDeviceCommand = {
  command: string;
};

export type HubitatDevice = {
  id: string;
  label: string;
  name: string;
  attributes?: HubitatDeviceAttribute[] | Record<string, unknown>;
  // Maker API may mix capability names with attribute descriptor objects.
  capabilities?: Array<string | Record<string, unknown>>;
  commands?: HubitatDeviceCommand[] | string[];
};

export type HubitatDimmerState = {
  switchState?: "on" | "off";
  level?: number;
};

/**
 * Parse a Hubitat switch attribute value into "on" | "off" | undefined.
 */
export function parseSwitchState(raw: unknown): "on" | "off" | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  const lowered = String(raw).trim().toLowerCase();
  if (lowered === "on" || lowered === "off") {
    return lowered;
  }

  return undefined;
}

/**
 * Parse a Hubitat level attribute value into an integer percentage clamped to 0..100.
 */
export function parseLevel(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  const text = String(raw).trim();
  if (text.length === 0) {
    return undefined;
  }

  const parsed = Number(text);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }

  return Math.max(0, Math.min(100, Math.round(parsed)));
}

/**
 * Extract an attribute's string value from a Maker API device payload.
 * Supports both array-style attributes ({ name, currentValue, value }) and
 * record-style maps ({ switch: "on", level: 50 }).
 */
export function extractAttributeValue(
  device: HubitatDevice | undefined,
  attributeName: string,
): string | undefined {
  const attrs = device?.attributes;
  if (!attrs) {
    return undefined;
  }

  const target = attributeName.trim().toLowerCase();
  if (!target) {
    return undefined;
  }

  if (Array.isArray(attrs)) {
    for (const attr of attrs) {
      if (!attr || typeof attr.name !== "string") continue;
      if (attr.name.trim().toLowerCase() !== target) continue;

      const raw = attr.currentValue !== undefined && attr.currentValue !== null
        ? attr.currentValue
        : attr.value;

      if (raw === undefined || raw === null) {
        return undefined;
      }

      const str = String(raw).trim();
      return str.length > 0 ? str : undefined;
    }

    return undefined;
  }

  for (const [key, raw] of Object.entries(attrs)) {
    if (key.trim().toLowerCase() !== target) continue;
    if (raw === undefined || raw === null) {
      return undefined;
    }

    const str = String(raw).trim();
    return str.length > 0 ? str : undefined;
  }

  return undefined;
}

/**
 * Lightweight client for Hubitat Maker API, used by the Stream Deck plugin.
 */
export class HubitatClient {
  private static readonly REQUEST_TIMEOUT_MS = 4000;
  private readonly baseUrl: string;
  private readonly accessToken: string;

  constructor(config: HubitatConfig) {
    this.baseUrl = this.buildBaseUrl(config.hubIp, config.appId);
    this.accessToken = config.accessToken;
  }

  private buildBaseUrl(hubIp: string, appId: string): string {
    // Allow the user to enter either "192.168.1.64" or "http://192.168.1.64".
    const hasProtocol = /^https?:\/\//i.test(hubIp);
    const withProtocol = hasProtocol ? hubIp : `http://${hubIp}`;
    const trimmedIp = withProtocol.replace(/\/$/, "");
    return `${trimmedIp}/apps/api/${appId}`;
  }

  private buildUrl(path: string): string {
    const sep = path.startsWith("/") ? "" : "/";
    return `${this.baseUrl}${sep}${path}?access_token=${this.accessToken}`;
  }

  private async fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HubitatClient.REQUEST_TIMEOUT_MS);

    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`Hubitat request timed out after ${HubitatClient.REQUEST_TIMEOUT_MS}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * List all devices exposed via Maker API.
   */
  async listDevices(): Promise<HubitatDevice[]> {
    const url = this.buildUrl("devices");
    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      throw new Error(`Hubitat listDevices failed: ${res.status} ${res.statusText}`);
    }

    const data = (await res.json()) as HubitatDevice[];

    // Sort devices by label, then name, then id
    data.sort((a, b) => {
      const aKey = (a.label || a.name || a.id).toString();
      const bKey = (b.label || b.name || b.id).toString();
      return aKey.localeCompare(bKey);
    });

    return data;
  }

  /**
   * List all devices with full details (capabilities, commands, attributes)
   * via Maker API `/devices/all`, sorted the same way as `listDevices`.
   */
  async listDevicesWithDetails(): Promise<HubitatDevice[]> {
    const url = this.buildUrl("devices/all");
    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      throw new Error(
        `Hubitat listDevicesWithDetails failed: ${res.status} ${res.statusText}`,
      );
    }

    const data = (await res.json()) as HubitatDevice[];
    data.sort((a, b) => {
      const aKey = (a.label || a.name || a.id).toString();
      const bKey = (b.label || b.name || b.id).toString();
      return aKey.localeCompare(bKey);
    });

    return data;
  }

  /**
   * Get a single device with attributes, capabilities, and commands.
   */
  async getDevice(deviceId: string): Promise<HubitatDevice> {
    const url = this.buildUrl(`devices/${encodeURIComponent(deviceId)}`);
    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      throw new Error(`Hubitat getDevice failed: ${res.status} ${res.statusText}`);
    }

    const data = (await res.json()) as HubitatDevice;
    return data;
  }

  /**
   * Send a command to a device.
   * Example: sendCommand("123", "on") or sendCommand("123", "setLevel", [50])
   */
  async sendCommand(
    deviceId: string,
    command: string,
    args: (string | number)[] = [],
  ): Promise<void> {
    // Maker API format: /devices/{id}/{command}/{arg1}/{arg2}
    const encodedArgs = args.map((a) => encodeURIComponent(String(a))).join("/");
    const commandPath = encodedArgs
      ? `devices/${encodeURIComponent(deviceId)}/${encodeURIComponent(command)}/${encodedArgs}`
      : `devices/${encodeURIComponent(deviceId)}/${encodeURIComponent(command)}`;

    const url = this.buildUrl(commandPath);
    const res = await this.fetchWithTimeout(url, { method: "GET" });

    if (!res.ok) {
      throw new Error(
        `Hubitat sendCommand failed (${deviceId} ${command}): ${res.status} ${res.statusText}`,
      );
    }

    // Consume and discard the response body so the underlying connection is
    // released back to the pool rather than held open.
    await res.body?.cancel();
  }

  /**
   * Get a list of commands for a device to expose in the Stream Deck UI.
   *
   * We:
   * - Start with every command the device reports via Maker API.
   *   Maker API can represent commands either as strings ("on") or as
   *   objects ({ command: "on" }), so we handle both.
   */
  async getSimpleCommands(deviceId: string): Promise<string[]> {
    const device = await this.getDevice(deviceId);
    const caps = new Set(device.capabilities ?? []);

    const names = new Set<string>();

    for (const cmd of device.commands ?? []) {
      let name = "";

      if (typeof cmd === "string") {
        name = cmd.trim();
      } else if (cmd && typeof (cmd as any).command === "string") {
        name = (cmd as any).command.trim();
      }

      if (!name) continue;
      names.add(name);
    }

    // For switch-like devices, make sure a synthetic "toggle" exists even if the
    // driver doesn't explicitly list it.
    if (
      caps.has("Switch") ||
      caps.has("Outlet") ||
      caps.has("Light") ||
      caps.has("Bulb")
    ) {
      names.add("toggle");
    }

    // Fallback: if the driver reports no commands at all, offer a synthetic toggle
    // so the UI has at least one option.
    if (names.size === 0) {
      names.add("toggle");
    }

    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Get the value of a specific attribute (via /devices/{id}/attribute/{name}).
   */
  private async getAttributeValue(
    deviceId: string,
    attributeName: string,
  ): Promise<string | undefined> {
    const url = this.buildUrl(
      `devices/${encodeURIComponent(deviceId)}/attribute/${encodeURIComponent(attributeName)}`,
    );
    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      throw new Error(
        `Hubitat getAttributeValue failed (${deviceId} ${attributeName}): ${res.status} ${res.statusText}`,
      );
    }

    const data = (await res.json()) as
      | { id: string; attribute: string; value?: unknown; currentValue?: unknown }
      | undefined;

    if (!data) return undefined;

    // Maker API sometimes uses value, sometimes currentValue.
    const raw = data.value ?? data.currentValue;
    if (raw === undefined || raw === null) return undefined;
    const v = String(raw).trim();
    return v.length > 0 ? v : undefined;
  }

  /**
   * Fetch the switch state ("on" | "off" | undefined) for a device via Maker API,
   * propagating HTTP/network errors to the caller.
   */
  async fetchSwitchState(deviceId: string): Promise<"on" | "off" | undefined> {
    const value = await this.getAttributeValue(deviceId, "switch");
    return parseSwitchState(value);
  }

  /**
   * Convenience helper to get the switch state for a device.
   * Returns "on", "off", or undefined if the state can't be determined.
   */
  async getSwitchState(deviceId: string): Promise<string | undefined> {
    try {
      return await this.fetchSwitchState(deviceId);
    } catch (err) {
      // Log upstream; callers can decide how to handle a missing/failed state.
      console.error("Hubitat getSwitchState error", err);
      return undefined;
    }
  }

  /**
   * Convenience helper to get the brightness level (0-100) for a dimmer device.
   * Returns an integer 0..100, or undefined if unavailable.
   */
  async getLevel(deviceId: string): Promise<number | undefined> {
    try {
      const value = await this.getAttributeValue(deviceId, "level");
      return parseLevel(value);
    } catch (err) {
      console.error("Hubitat getLevel error", err);
      return undefined;
    }
  }

  /**
   * Fetch both switch and level attributes in a single Maker API device call.
   */
  async getDimmerState(deviceId: string): Promise<HubitatDimmerState> {
    const device = await this.getDevice(deviceId);
    const switchState = parseSwitchState(extractAttributeValue(device, "switch"));
    const level = parseLevel(extractAttributeValue(device, "level"));
    return { switchState, level };
  }

  /**
   * Set the brightness level (0-100) on a dimmer device via Maker API `setLevel`.
   * Optionally accepts a transition duration in seconds.
   */
  async setLevel(
    deviceId: string,
    level: number,
    durationSeconds?: number,
  ): Promise<void> {
    const clampedLevel = Math.max(0, Math.min(100, Math.round(level)));
    const args: (string | number)[] = [clampedLevel];

    if (
      durationSeconds !== undefined &&
      Number.isFinite(durationSeconds) &&
      durationSeconds >= 0
    ) {
      args.push(durationSeconds);
    }

    await this.sendCommand(deviceId, "setLevel", args);
  }
}
