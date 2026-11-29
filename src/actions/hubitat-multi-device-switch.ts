// src/actions/hubitat-multi-device-switch.ts

import streamDeck, {
  action,
  DidReceiveSettingsEvent,
  KeyDownEvent,
  SendToPluginEvent,
  SingletonAction,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";

import {
  HubitatClient,
  HubitatConfig,
  HubitatGlobalSettings,
} from "../hubitat-client";
import {
  executeMultiDeviceSwitch,
  HubitatMultiDeviceSwitchSettings,
  isSwitchCapableDevice,
  normalizeCustomLabel,
  normalizeMultiDeviceSwitchConfig,
  SwitchDeviceMemory,
} from "../multi-device-switch";

type KeypadActionRef = {
  id: string;
  getSettings?: () => Promise<HubitatMultiDeviceSwitchSettings | undefined>;
  setSettings?: (settings: HubitatMultiDeviceSwitchSettings) => Promise<void>;
  setTitle?: (title?: string) => Promise<void>;
  showAlert?: () => Promise<void>;
};

@action({ UUID: "com.popcornhax.hubitat-control.multi-device-switch" })
export class HubitatMultiDeviceSwitch extends SingletonAction<HubitatMultiDeviceSwitchSettings> {
  private clientCache = new Map<string, HubitatClient>();
  private clientRefCountByKey = new Map<string, number>();
  private clientKeyByContext = new Map<string, string>();
  private settingsByContext = new Map<string, HubitatMultiDeviceSwitchSettings>();

  // Verified switch capability and recently commanded states, per Hubitat
  // connection. Lets Turn All On/Off skip detail reads for known devices and
  // keeps Smart Toggle from acting on stale post-command state.
  private memoryByClientKey = new Map<string, SwitchDeviceMemory>();

  // Tracks custom labels explicitly set by this plugin so we never overwrite
  // the user's native Stream Deck title unless customLabel is configured, and
  // can cleanly release the override if customLabel is later cleared.
  private appliedCustomLabelByContext = new Map<string, string>();

  // Contexts with a fan-out currently in flight. Presses that arrive while a
  // fan-out is running are dropped so rapid repeated presses cannot issue
  // duplicate or contradictory (e.g. on then off) Smart Toggle commands.
  private inFlightContexts = new Set<string>();

  constructor() {
    super();
  }

  /**
   * When the key appears, hydrate shared global Hubitat connection settings if
   * needed, then apply an explicit custom label (if configured).
   */
  override async onWillAppear(
    ev: WillAppearEvent<HubitatMultiDeviceSwitchSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    const settings = ev.payload.settings ?? {};

    const global =
      await streamDeck.settings.getGlobalSettings<HubitatGlobalSettings>();

    const merged: HubitatMultiDeviceSwitchSettings = {
      ...settings,
      hubIp: settings.hubIp ?? (global?.hubIp ?? undefined),
      appId: settings.appId ?? (global?.appId ?? undefined),
      accessToken: settings.accessToken ?? (global?.accessToken ?? undefined),
    };

    this.updateContextClientTracking(context, merged);
    this.settingsByContext.set(context, merged);

    const connectionChanged =
      merged.hubIp !== settings.hubIp ||
      merged.appId !== settings.appId ||
      merged.accessToken !== settings.accessToken;

    if (connectionChanged) {
      await ev.action.setSettings(merged);
      return;
    }

    await this.syncTitle(
      ev.action as unknown as KeypadActionRef,
      merged,
      context,
    );
  }

  /**
   * Persist shared global connection settings when updated from the Property
   * Inspector and synchronize any explicit custom label.
   */
  override async onDidReceiveSettings(
    ev: DidReceiveSettingsEvent<HubitatMultiDeviceSwitchSettings>,
  ): Promise<void> {
    const settings = ev.payload.settings ?? {};

    if (settings.hubIp || settings.appId || settings.accessToken) {
      const global: HubitatGlobalSettings = {
        hubIp: settings.hubIp ?? null,
        appId: settings.appId ?? null,
        accessToken: settings.accessToken ?? null,
      };
      await streamDeck.settings.setGlobalSettings(global);
    }

    const context = ev.action.id;
    this.updateContextClientTracking(context, settings);
    this.settingsByContext.set(context, settings);

    await this.syncTitle(
      ev.action as unknown as KeypadActionRef,
      settings,
      context,
    );
  }

  override onWillDisappear(
    ev: WillDisappearEvent<HubitatMultiDeviceSwitchSettings>,
  ): void {
    const context = ev.action.id;
    this.releaseContextClientTracking(context);
    this.settingsByContext.delete(context);
    this.appliedCustomLabelByContext.delete(context);
    this.inFlightContexts.delete(context);
  }

  /**
   * Handle key press: execute Turn All On, Turn All Off, or Smart Toggle across
   * all selected devices. Partial or total failures trigger an alert without
   * changing or replacing the Stream Deck title.
   */
  override async onKeyDown(
    ev: KeyDownEvent<HubitatMultiDeviceSwitchSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    const actionRef = ev.action as unknown as KeypadActionRef;

    if (this.inFlightContexts.has(context)) {
      // Ignore the repeat press; the in-flight fan-out reports its own result.
      return;
    }
    this.inFlightContexts.add(context);

    try {
      const settings =
        ev.payload.settings ?? this.settingsByContext.get(context) ?? {};

      this.updateContextClientTracking(context, settings);
      this.settingsByContext.set(context, settings);

      const config = normalizeMultiDeviceSwitchConfig(settings);
      const client = this.createClient(settings);

      if (!client || config.deviceIds.length === 0) {
        console.warn(
          "[HubitatMultiDeviceSwitch] onKeyDown: missing Hubitat connection or selected devices",
        );
        await actionRef.showAlert?.();
        return;
      }

      const result = await executeMultiDeviceSwitch(client, config, {
        memory: this.getMemory(settings),
      });
      if (result.hasFailures) {
        const unsupported = result.unsupportedDeviceIds.length;
        console.error(
          `[HubitatMultiDeviceSwitch] onKeyDown: ${result.failedDeviceIds.length} of ${config.deviceIds.length} device(s) failed` +
            (unsupported > 0 ? ` (${unsupported} not switch-capable)` : ""),
        );
        await actionRef.showAlert?.();
      }
    } catch {
      console.error("[HubitatMultiDeviceSwitch] onKeyDown: unexpected error");
      await actionRef.showAlert?.();
    } finally {
      this.inFlightContexts.delete(context);
    }
  }

  /**
   * Handle data source requests from the Property Inspector.
   */
  override async onSendToPlugin(
    ev: SendToPluginEvent<
      {
        event?: string;
        isRefresh?: boolean;
        settings?: HubitatMultiDeviceSwitchSettings;
      },
      HubitatMultiDeviceSwitchSettings
    >,
  ): Promise<void> {
    const { event: eventName, settings: piSettings } = ev.payload;

    if (!eventName) {
      return;
    }

    const reply = async (
      items: Array<{ label?: string; value: string }>,
    ): Promise<void> => {
      await streamDeck.ui.current?.sendToPropertyInspector({
        event: eventName,
        items,
      });
    };

    try {
      if (eventName === "hubitatDevices") {
        const rawSettings =
          piSettings ??
          (await ev.action.getSettings<HubitatMultiDeviceSwitchSettings>()) ??
          {};

        let effectiveSettings = rawSettings;
        if (
          !rawSettings.hubIp ||
          !rawSettings.appId ||
          !rawSettings.accessToken
        ) {
          const global =
            await streamDeck.settings.getGlobalSettings<HubitatGlobalSettings>();
          effectiveSettings = {
            ...rawSettings,
            hubIp: rawSettings.hubIp ?? (global?.hubIp ?? undefined),
            appId: rawSettings.appId ?? (global?.appId ?? undefined),
            accessToken:
              rawSettings.accessToken ?? (global?.accessToken ?? undefined),
          };
        }

        const client = this.createClient(effectiveSettings);
        if (!client) {
          await reply([]);
          return;
        }

        // Only offer switch-capable devices; the command path also rejects
        // unsupported devices that were selected before this filter existed.
        const devices = await client.listDevicesWithDetails();
        this.getMemory(effectiveSettings)?.rememberDevices(devices);
        const items = devices.filter(isSwitchCapableDevice).map((d) => ({
          label: d.label || d.name || d.id,
          value: d.id,
        }));

        await reply(items);
      }
    } catch {
      console.error(
        "[HubitatMultiDeviceSwitch] onSendToPlugin: failed to load devices",
      );
      await reply([]);
    }
  }

  // --- helpers ------------------------------------------------------------

  private async syncTitle(
    actionRef: KeypadActionRef,
    settings: HubitatMultiDeviceSwitchSettings,
    context: string | undefined,
  ): Promise<void> {
    if (typeof actionRef.setTitle !== "function") {
      return;
    }

    const customLabel = normalizeCustomLabel(settings.customLabel);

    if (customLabel !== undefined) {
      if (
        !context ||
        this.appliedCustomLabelByContext.get(context) !== customLabel
      ) {
        await actionRef.setTitle(customLabel);
        if (context) {
          this.appliedCustomLabelByContext.set(context, customLabel);
        }
      }
      return;
    }

    // Only clear the title override if this plugin previously applied one;
    // otherwise leave the user's native Stream Deck title untouched.
    if (context && this.appliedCustomLabelByContext.has(context)) {
      this.appliedCustomLabelByContext.delete(context);
      await actionRef.setTitle(undefined);
    }
  }

  private createClient(
    settings: HubitatMultiDeviceSwitchSettings,
  ): HubitatClient | undefined {
    const { hubIp, appId, accessToken } = settings;
    const cacheKey = this.getClientCacheKey(settings);
    if (!cacheKey) {
      return undefined;
    }

    const cachedClient = this.clientCache.get(cacheKey);
    if (cachedClient) {
      return cachedClient;
    }

    if (!hubIp || !appId || !accessToken) {
      return undefined;
    }

    const cfg: HubitatConfig = { hubIp, appId, accessToken };
    const client = new HubitatClient(cfg);
    this.clientCache.set(cacheKey, client);
    return client;
  }

  private getMemory(
    settings: HubitatMultiDeviceSwitchSettings,
  ): SwitchDeviceMemory | undefined {
    const cacheKey = this.getClientCacheKey(settings);
    if (!cacheKey) {
      return undefined;
    }

    let memory = this.memoryByClientKey.get(cacheKey);
    if (!memory) {
      memory = new SwitchDeviceMemory();
      this.memoryByClientKey.set(cacheKey, memory);
    }
    return memory;
  }

  private getClientCacheKey(
    settings: HubitatMultiDeviceSwitchSettings,
  ): string | undefined {
    const { hubIp, appId, accessToken } = settings;
    if (!hubIp || !appId || !accessToken) {
      return undefined;
    }
    return `${hubIp}|${appId}|${accessToken}`;
  }

  private updateContextClientTracking(
    context: string | undefined,
    settings: HubitatMultiDeviceSwitchSettings,
  ): void {
    if (!context) {
      return;
    }

    const nextKey = this.getClientCacheKey(settings);
    const prevKey = this.clientKeyByContext.get(context);

    if (prevKey === nextKey) {
      return;
    }

    if (prevKey) {
      this.decrementClientRef(prevKey);
      this.clientKeyByContext.delete(context);
    }

    if (nextKey) {
      this.clientKeyByContext.set(context, nextKey);
      this.incrementClientRef(nextKey);
    }
  }

  private releaseContextClientTracking(context: string | undefined): void {
    if (!context) {
      return;
    }

    const cacheKey = this.clientKeyByContext.get(context);
    if (!cacheKey) {
      return;
    }

    this.clientKeyByContext.delete(context);
    this.decrementClientRef(cacheKey);
  }

  private incrementClientRef(cacheKey: string): void {
    const count = this.clientRefCountByKey.get(cacheKey) ?? 0;
    this.clientRefCountByKey.set(cacheKey, count + 1);
  }

  private decrementClientRef(cacheKey: string): void {
    const count = this.clientRefCountByKey.get(cacheKey);
    if (count === undefined) {
      return;
    }

    if (count <= 1) {
      this.clientRefCountByKey.delete(cacheKey);
      this.clientCache.delete(cacheKey);
      this.memoryByClientKey.delete(cacheKey);
      return;
    }

    this.clientRefCountByKey.set(cacheKey, count - 1);
  }
}
