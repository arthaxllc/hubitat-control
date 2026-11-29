// src/actions/hubitat-brightness-dial.ts

import streamDeck, {
  action,
  DialDownEvent,
  DialRotateEvent,
  DidReceiveSettingsEvent,
  FeedbackPayload,
  SendToPluginEvent,
  SingletonAction,
  TouchTapEvent,
  WillAppearEvent,
  WillDisappearEvent,
} from "@elgato/streamdeck";

import {
  areFeedbackPayloadsEqual,
  buildDialFeedback,
  calculateNextBrightness,
  HubitatBrightnessDialSettings,
  normalizeDialConfig,
} from "../brightness";
import {
  HubitatClient,
  HubitatConfig,
  HubitatGlobalSettings,
} from "../hubitat-client";

type DialRuntimeState = {
  currentLevel?: number;
  switchState?: "on" | "off";
  pendingLevel?: number;
  debounceTimer?: NodeJS.Timeout;
  lastUserInteractionAt: number;
};

export type HubitatBrightnessDialOptions = {
  pollIntervalMs?: number;
  debounceMs?: number;
  pollGraceMs?: number;
};

type FeedbackCapableAction = {
  id: string;
  getSettings?: () => Promise<HubitatBrightnessDialSettings | undefined>;
  setSettings?: (settings: HubitatBrightnessDialSettings) => Promise<void>;
  setFeedback?: (feedback: FeedbackPayload) => Promise<void>;
  showAlert?: () => Promise<void>;
  isDial?: () => boolean;
};

@action({ UUID: "com.popcornhax.hubitat-control.brightness-dial" })
export class HubitatBrightnessDial extends SingletonAction<HubitatBrightnessDialSettings> {
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly pollGraceMs: number;

  private isRefreshAllInFlight = false;
  private clientCache = new Map<string, HubitatClient>();
  private clientRefCountByKey = new Map<string, number>();
  private clientKeyByContext = new Map<string, string>();
  private visibleActionContexts = new Set<string>();
  private pollTimer: NodeJS.Timeout | undefined;

  private settingsByContext = new Map<string, HubitatBrightnessDialSettings>();
  private lastConnectionKeyByContext = new Map<string, string>();
  private dialStateByContext = new Map<string, DialRuntimeState>();
  private lastSentFeedbackByContext = new Map<string, FeedbackPayload>();

  constructor(options: HubitatBrightnessDialOptions = {}) {
    super();
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.debounceMs = options.debounceMs ?? 150;
    this.pollGraceMs = options.pollGraceMs ?? 2000;
  }

  /**
   * When the dial appears on the Stream Deck+, hydrate shared global Hubitat
   * connection settings if needed, then sync the device's brightness state.
   */
  override async onWillAppear(
    ev: WillAppearEvent<HubitatBrightnessDialSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    this.markActionVisible(context);

    const settings = ev.payload.settings ?? {};
    const global =
      await streamDeck.settings.getGlobalSettings<HubitatGlobalSettings>();

    const merged: HubitatBrightnessDialSettings = {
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

    this.lastConnectionKeyByContext.set(
      context,
      this.buildConnectionKey(merged),
    );

    await this.syncFromDevice(ev.action as unknown as FeedbackCapableAction, merged);
  }

  /**
   * Persist shared global connection settings when updated from the Property
   * Inspector and re-sync from Hubitat when connection/device changes.
   */
  override async onDidReceiveSettings(
    ev: DidReceiveSettingsEvent<HubitatBrightnessDialSettings>,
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
    const connectionKey = this.buildConnectionKey(settings);

    this.updateContextClientTracking(context, settings);
    this.settingsByContext.set(context, settings);

    if (!context) {
      await this.syncFromDevice(
        ev.action as unknown as FeedbackCapableAction,
        settings,
      );
      return;
    }

    const previousKey = this.lastConnectionKeyByContext.get(context);
    this.lastConnectionKeyByContext.set(context, connectionKey);

    if (connectionKey.length > 0 && connectionKey !== previousKey) {
      this.clearPendingDebounce(context);
      this.dialStateByContext.delete(context);
      await this.syncFromDevice(
        ev.action as unknown as FeedbackCapableAction,
        settings,
      );
      return;
    }

    // Re-render local feedback when display-only settings (label/icons) change
    // without issuing an extra Hubitat network request while the user types.
    const state = this.dialStateByContext.get(context);
    if (state) {
      const feedback = buildDialFeedback({
        settings,
        switchState: state.switchState,
        level: state.currentLevel,
      });
      await this.applyFeedback(
        ev.action as unknown as FeedbackCapableAction,
        feedback,
        context,
      );
    }
  }

  override onWillDisappear(
    ev: WillDisappearEvent<HubitatBrightnessDialSettings>,
  ): void {
    const context = ev.action.id;
    this.clearPendingDebounce(context);
    this.markActionHidden(context);
    this.releaseContextClientTracking(context);
    this.lastConnectionKeyByContext.delete(context);
    this.dialStateByContext.delete(context);
    this.lastSentFeedbackByContext.delete(context);
    this.settingsByContext.delete(context);
  }

  /**
   * Handle dial rotation: optimistically update the Stream Deck+ touchscreen
   * feedback immediately, and coalesce rapid ticks into a debounced `setLevel`
   * Maker API call.
   */
  override async onDialRotate(
    ev: DialRotateEvent<HubitatBrightnessDialSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    const settings =
      ev.payload.settings ?? this.settingsByContext.get(context) ?? {};
    this.settingsByContext.set(context, settings);
    this.updateContextClientTracking(context, settings);

    const client = this.createClient(settings);
    if (!client || !settings.deviceId) {
      console.warn("[HubitatBrightnessDial] onDialRotate: missing client or deviceId");
      await this.applyFeedback(
        ev.action as unknown as FeedbackCapableAction,
        buildDialFeedback({ settings, statusText: "No device" }),
        context,
        true,
      );
      return;
    }

    const config = normalizeDialConfig(settings);
    const state = this.getOrCreateRuntimeState(context);
    const step = calculateNextBrightness({
      currentLevel: state.currentLevel,
      switchState: state.switchState,
      pendingLevel: state.pendingLevel,
      ticks: ev.payload.ticks,
      config,
    });

    if (!step.shouldSend) {
      return;
    }

    state.currentLevel = step.nextLevel;
    state.switchState = step.nextSwitchState;
    state.pendingLevel = step.nextLevel;
    state.lastUserInteractionAt = Date.now();

    const feedback = buildDialFeedback({
      settings,
      switchState: step.nextSwitchState,
      level: step.nextLevel,
    });
    await this.applyFeedback(
      ev.action as unknown as FeedbackCapableAction,
      feedback,
      context,
    );

    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
    }

    const actionRef = ev.action as unknown as FeedbackCapableAction;
    state.debounceTimer = setTimeout(() => {
      void this.flushPendingBrightness(context, actionRef);
    }, this.debounceMs);
  }

  /**
   * Handle dial press: execute the configured press action (default: toggle).
   */
  override async onDialDown(
    ev: DialDownEvent<HubitatBrightnessDialSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    const settings =
      ev.payload.settings ?? this.settingsByContext.get(context) ?? {};
    this.settingsByContext.set(context, settings);
    this.updateContextClientTracking(context, settings);

    await this.executePressAction(
      ev.action as unknown as FeedbackCapableAction,
      settings,
      context,
    );
  }

  /**
   * Handle touchscreen tap:
   * - Short tap executes the configured press action (default: toggle).
   * - Long touch forces a fresh state sync from Hubitat.
   */
  override async onTouchTap(
    ev: TouchTapEvent<HubitatBrightnessDialSettings>,
  ): Promise<void> {
    const context = ev.action.id;
    const settings =
      ev.payload.settings ?? this.settingsByContext.get(context) ?? {};
    this.settingsByContext.set(context, settings);
    this.updateContextClientTracking(context, settings);

    if (ev.payload.hold) {
      this.clearPendingDebounce(context);
      const state = this.getOrCreateRuntimeState(context);
      state.lastUserInteractionAt = 0;
      await this.syncFromDevice(
        ev.action as unknown as FeedbackCapableAction,
        settings,
      );
      return;
    }

    await this.executePressAction(
      ev.action as unknown as FeedbackCapableAction,
      settings,
      context,
    );
  }

  /**
   * Handle data source requests from the dial Property Inspector.
   */
  override async onSendToPlugin(
    ev: SendToPluginEvent<
      {
        event?: string;
        isRefresh?: boolean;
        settings?: HubitatBrightnessDialSettings;
      },
      HubitatBrightnessDialSettings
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
        const settings =
          piSettings ??
          (await ev.action.getSettings<HubitatBrightnessDialSettings>()) ??
          {};
        const client = this.createClient(settings);
        if (!client) {
          await reply([]);
          return;
        }

        const devices = await client.listDevices();
        const items = devices.map((d) => ({
          label: d.label || d.name || d.id,
          value: d.id,
        }));

        await reply(items);
      }
    } catch (err) {
      console.error("[HubitatBrightnessDial] onSendToPlugin error", err);
    }
  }

  // --- core dial handlers -------------------------------------------------

  private async flushPendingBrightness(
    context: string,
    actionInstance: FeedbackCapableAction,
  ): Promise<void> {
    const state = this.dialStateByContext.get(context);
    if (!state) {
      return;
    }

    const targetLevel = state.pendingLevel;
    state.debounceTimer = undefined;
    state.pendingLevel = undefined;

    if (targetLevel === undefined) {
      return;
    }

    const settings = this.settingsByContext.get(context);
    if (!settings?.deviceId) {
      return;
    }

    const client = this.createClient(settings);
    if (!client) {
      return;
    }

    const config = normalizeDialConfig(settings);

    try {
      await client.setLevel(
        settings.deviceId,
        targetLevel,
        config.transitionSeconds,
      );
      state.lastUserInteractionAt = Date.now();
    } catch (err) {
      console.error("[HubitatBrightnessDial] setLevel error", err);
      await this.applyFeedback(
        actionInstance,
        buildDialFeedback({ settings, statusText: "Err" }),
        context,
        true,
      );
      await actionInstance.showAlert?.();
    }
  }

  private async executePressAction(
    actionInstance: FeedbackCapableAction,
    settings: HubitatBrightnessDialSettings,
    context: string,
  ): Promise<void> {
    const config = normalizeDialConfig(settings);
    if (config.pressAction === "none") {
      return;
    }

    const client = this.createClient(settings);
    if (!client || !settings.deviceId) {
      console.warn("[HubitatBrightnessDial] pressAction: missing client or deviceId");
      await this.applyFeedback(
        actionInstance,
        buildDialFeedback({ settings, statusText: "No device" }),
        context,
        true,
      );
      return;
    }

    // Cancel any queued rotation command so it doesn't race with press/tap.
    this.clearPendingDebounce(context);

    const state = this.getOrCreateRuntimeState(context);
    const deviceId = settings.deviceId;

    try {
      if (config.pressAction === "preset") {
        await client.setLevel(
          deviceId,
          config.presetLevel,
          config.transitionSeconds,
        );
        state.currentLevel = config.presetLevel;
        state.switchState = config.presetLevel > 0 ? "on" : "off";
        state.lastUserInteractionAt = Date.now();
      } else {
        let targetCommand: "on" | "off";

        if (config.pressAction === "on" || config.pressAction === "off") {
          targetCommand = config.pressAction;
        } else {
          // Resolve toggle deterministically using switch state so it works on
          // every Hubitat dimmer driver (many drivers omit a native `toggle`).
          let currentSwitch = state.switchState;
          if (currentSwitch === undefined) {
            const fetched = await client.getDimmerState(deviceId);
            currentSwitch = fetched.switchState;
            if (fetched.level !== undefined) {
              state.currentLevel = fetched.level;
            }
          }
          const isCurrentlyOn =
            currentSwitch === "on" ||
            (currentSwitch === undefined && (state.currentLevel ?? 0) > 0);
          targetCommand = isCurrentlyOn ? "off" : "on";
        }

        await client.sendCommand(deviceId, targetCommand);
        state.switchState = targetCommand;
        state.lastUserInteractionAt = Date.now();

        if (targetCommand === "on") {
          // Query the restored level after turning on, falling back gracefully
          // if the device hasn't updated or the follow-up fetch fails.
          try {
            const refreshed = await client.getDimmerState(deviceId);
            if (refreshed.level !== undefined) {
              state.currentLevel = refreshed.level;
            }
          } catch {
            // Keep previously known level if follow-up read fails.
          }
        }
      }

      const feedback = buildDialFeedback({
        settings,
        switchState: state.switchState,
        level: state.currentLevel,
      });
      await this.applyFeedback(actionInstance, feedback, context);
    } catch (err) {
      console.error("[HubitatBrightnessDial] pressAction error", err);
      await this.applyFeedback(
        actionInstance,
        buildDialFeedback({ settings, statusText: "Err" }),
        context,
        true,
      );
      await actionInstance.showAlert?.();
    }
  }

  private async syncFromDevice(
    actionInstance: FeedbackCapableAction,
    settings: HubitatBrightnessDialSettings,
  ): Promise<void> {
    const context = actionInstance.id;
    const client = this.createClient(settings);

    if (!client || !settings.deviceId) {
      await this.applyFeedback(
        actionInstance,
        buildDialFeedback({ settings, statusText: "--" }),
        context,
      );
      return;
    }

    try {
      const dimmerState = await client.getDimmerState(settings.deviceId);
      const state = this.getOrCreateRuntimeState(context);
      state.switchState = dimmerState.switchState;
      state.currentLevel = dimmerState.level;

      const feedback = buildDialFeedback({
        settings,
        switchState: dimmerState.switchState,
        level: dimmerState.level,
      });
      await this.applyFeedback(actionInstance, feedback, context);
    } catch (err) {
      console.error("[HubitatBrightnessDial] syncFromDevice error", err);
      await this.applyFeedback(
        actionInstance,
        buildDialFeedback({ settings, statusText: "Err" }),
        context,
      );
    }
  }

  // --- polling ------------------------------------------------------------

  private async refreshAllVisibleActions(): Promise<void> {
    if (this.isRefreshAllInFlight) {
      return;
    }

    this.isRefreshAllInFlight = true;

    try {
      const refreshes: Array<Promise<void>> = [];
      this.actions.forEach((instance) => {
        refreshes.push(
          this.refreshSingleInstance(instance as unknown as FeedbackCapableAction),
        );
      });
      await Promise.allSettled(refreshes);
    } finally {
      this.isRefreshAllInFlight = false;
    }
  }

  private async refreshSingleInstance(
    instance: FeedbackCapableAction,
  ): Promise<void> {
    try {
      const context = instance.id;
      const existingState = this.dialStateByContext.get(context);

      // Avoid overwriting optimistic UI while the user is actively rotating
      // or right after a command was sent to Hubitat.
      if (existingState) {
        if (existingState.debounceTimer || existingState.pendingLevel !== undefined) {
          return;
        }
        if (
          existingState.lastUserInteractionAt > 0 &&
          Date.now() - existingState.lastUserInteractionAt < this.pollGraceMs
        ) {
          return;
        }
      }

      let settings = this.settingsByContext.get(context);
      if (!settings && instance.getSettings) {
        settings = (await instance.getSettings()) ?? {};
        if (settings.deviceId) {
          this.settingsByContext.set(context, settings);
        }
      }

      if (!settings?.deviceId) {
        return;
      }

      const client = this.createClient(settings);
      if (!client) {
        return;
      }

      const dimmerState = await client.getDimmerState(settings.deviceId);
      const state = this.getOrCreateRuntimeState(context);

      // Re-check after the async fetch in case the user rotated while polling.
      if (
        state.debounceTimer ||
        state.pendingLevel !== undefined ||
        (state.lastUserInteractionAt > 0 &&
          Date.now() - state.lastUserInteractionAt < this.pollGraceMs)
      ) {
        return;
      }

      state.switchState = dimmerState.switchState;
      state.currentLevel = dimmerState.level;

      const feedback = buildDialFeedback({
        settings,
        switchState: dimmerState.switchState,
        level: dimmerState.level,
      });
      await this.applyFeedback(instance, feedback, context);
    } catch (err) {
      console.error("[HubitatBrightnessDial] refreshSingleInstance error", err);
    }
  }

  // --- helpers ------------------------------------------------------------

  private async applyFeedback(
    actionInstance: FeedbackCapableAction,
    feedback: FeedbackPayload,
    context: string,
    force = false,
  ): Promise<void> {
    if (typeof actionInstance.setFeedback !== "function") {
      return;
    }

    if (
      !force &&
      areFeedbackPayloadsEqual(
        this.lastSentFeedbackByContext.get(context),
        feedback,
      )
    ) {
      return;
    }

    await actionInstance.setFeedback(feedback);
    this.lastSentFeedbackByContext.set(context, feedback);
  }

  private getOrCreateRuntimeState(context: string): DialRuntimeState {
    let state = this.dialStateByContext.get(context);
    if (!state) {
      state = { lastUserInteractionAt: 0 };
      this.dialStateByContext.set(context, state);
    }
    return state;
  }

  private clearPendingDebounce(context: string): void {
    const state = this.dialStateByContext.get(context);
    if (!state) {
      return;
    }

    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = undefined;
    }
    state.pendingLevel = undefined;
  }

  private buildConnectionKey(settings: HubitatBrightnessDialSettings): string {
    return [
      settings.hubIp ?? "",
      settings.appId ?? "",
      settings.accessToken ?? "",
      settings.deviceId ?? "",
    ].join("|");
  }

  private createClient(
    settings: HubitatBrightnessDialSettings,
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

  private getClientCacheKey(
    settings: HubitatBrightnessDialSettings,
  ): string | undefined {
    const { hubIp, appId, accessToken } = settings;
    if (!hubIp || !appId || !accessToken) {
      return undefined;
    }
    return `${hubIp}|${appId}|${accessToken}`;
  }

  private markActionVisible(context: string | undefined): void {
    if (!context) {
      return;
    }

    this.visibleActionContexts.add(context);
    this.ensurePolling();
  }

  private markActionHidden(context: string | undefined): void {
    if (!context) {
      return;
    }

    this.visibleActionContexts.delete(context);
    if (this.visibleActionContexts.size === 0) {
      this.stopPolling();
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer) {
      return;
    }

    this.pollTimer = setInterval(() => {
      void this.refreshAllVisibleActions();
    }, this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (!this.pollTimer) {
      return;
    }

    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private updateContextClientTracking(
    context: string | undefined,
    settings: HubitatBrightnessDialSettings,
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
      return;
    }

    this.clientRefCountByKey.set(cacheKey, count - 1);
  }
}
