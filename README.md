# Hubitat Control – Stream Deck Plugin

Control Hubitat Elevation devices directly from an Elgato Stream Deck. Supports full device command execution on keys, rotary brightness dimming on Stream Deck+ dials, dynamic state icons, and automatic device/command discovery.

## Features

- Auto-discovers Hubitat devices via Maker API
- **Full Device Control (Keys)**: Loads supported device commands (`on`, `off`, `toggle`, `setLevel`, `setColorTemperature`, `refresh`, `poll`, etc.) and optional matched/unmatched status icons
- **Multi-Device Switch (Keys)**: Control multiple Hubitat switches with one key in **Turn All On**, **Turn All Off**, or **Smart Toggle** mode (if any selected device is on, turn all off; if all are off, turn all on)
- **Brightness Dial (Stream Deck+ Encoders)**: Rotate a dial to adjust dimmer brightness (`setLevel`) with live touchscreen percentage + progress bar feedback, dial press / touchscreen tap power control, and long-touch refresh
- Coalesces rapid dial turns into a single Maker API `setLevel` call while updating the Stream Deck+ display immediately
- Automatic polling updates key titles, icons, and dial feedback
- Global Hubitat connection settings reused across all keys and dials
- Works with any device exposed by Maker API

## Requirements

- Hubitat Elevation with Maker API enabled
- Hub IP, Maker API App ID, and Access Token
- Stream Deck (Original, MK.2, XL, or Stream Deck+)

## Setup

1. Install the plugin by double-clicking the `.streamDeckPlugin` file
2. In Hubitat Maker API:
   - Enable desired devices
   - Copy Hub IP, App ID, and Access Token
3. In Stream Deck:
   - **For buttons (Keys)**: Add a **Full Device Control** action to any key
     - Enter Hubitat connection info (saved globally and reused on future actions)
     - Select a device and a command
     - (Optional) enter a command parameter
     - (Optional) choose a status attribute + expected value
     - (Optional) choose matched/unmatched images
   - **For multi-device switch keys (Keys)**: Add a **Multi-Device Switch** action to any key
     - Enter Hubitat connection info (auto-filled if already configured on another key or dial)
     - Select one or more Hubitat devices
     - Choose a mode: **Turn All On**, **Turn All Off**, or **Smart Toggle**
     - (Optional) enter a **Custom Label** (leave blank to keep your Stream Deck key title)
   - **For Stream Deck+ dials (Encoders)**: Add a **Brightness Dial** action to any dial slot
     - Enter Hubitat connection info (auto-filled if already configured on another key or dial)
     - Select a dimmable Hubitat device (any device supporting `setLevel`)
     - Customize brightness behavior if desired (see below)

## Multi-Device Switch (Keys)

The **Multi-Device Switch** action controls multiple Hubitat switch devices from a single Keypad button without background polling.

- **Turn All On**: Sends `on` to every selected device.
- **Turn All Off**: Sends `off` to every selected device.
- **Smart Toggle**: Checks the current switch state of selected devices on press — if any selected device is on, turns all selected devices off; if all selected devices are off, turns all selected devices on.
- **Title behavior**: Preserves the user's native Stream Deck title unless **Custom Label** is explicitly set.
- **Partial failures**: If one or more devices fail during fan-out, remaining devices still run and Stream Deck shows an alert without altering the key title.
- **Switch-capable devices only**: The device picker lists only devices with the `Switch` capability (or both `on`/`off` commands). On each press, every selected device is verified first; unsupported or unreachable devices are skipped (with an alert) and never sent a command.
- **Rapid presses**: While a fan-out is in progress, additional presses of the same key are ignored, so rapid presses cannot send duplicate or contradictory Smart Toggle commands.

## Stream Deck+ Brightness Dial

The **Brightness Dial** action uses the Stream Deck+ rotary encoder and touchscreen (`$B1` bar layout) to display the device name, current brightness (`Off` or `0%–100%`), progress bar, and optional On/Off icon.

### Dial Interactions

- **Rotate clockwise / counter-clockwise**: Increases or decreases brightness by the configured step size. Rapid turns update the touchscreen immediately and send a single debounced `setLevel` command to Hubitat once the turn settles. Rotating clockwise while the light is off smoothly ramps up from `0%`; rotating counter-clockwise while off leaves the light off.
- **Press dial / Short tap touchscreen**: Runs the configured **Press / Tap Action** (defaults to **Toggle Power**, turning the light on or off via `on`/`off`).
- **Long touch touchscreen**: Forces an immediate brightness and switch state refresh from Hubitat.

### Dial Settings

| Setting | Default | Description |
| --- | --- | --- |
| **Step Size (%)** | `5` | Brightness change per dial tick (`1–50`). |
| **Min Brightness (%)** | `0` | Lowest level reached when rotating down (`0–99`). |
| **Max Brightness (%)** | `100` | Highest level reached when rotating up (`1–100`). |
| **Fade Duration (s)** | *(empty)* | Optional transition duration in seconds passed as the second parameter to Hubitat `setLevel(level, duration)`. |
| **Press / Tap Action** | `Toggle Power` | Action on dial press or short touchscreen tap: `Toggle Power`, `Turn On`, `Turn Off`, `Set Preset Level`, or `Do Nothing`. |
| **Preset Level (%)** | `50` | Target brightness used when **Press / Tap Action** is `Set Preset Level`. |
| **Icon when On / Off** | *(optional)* | Custom icons displayed in the touchscreen layout when the light is on or off. |

## Status Icons (Keys)

You can provide two optional images on **Full Device Control** keys:
- Matched image (shown when attribute equals expected value)
- Unmatched image (shown otherwise)

Example:  
Attribute: `switch`  
Expected value: `on`

## Building & Testing From Source

```bash
npm install
npm run build
npm test
```

Or with `just`:

```bash
just check
```

The compiled plugin appears in:  
`com.popcornhax.hubitat-control.sdPlugin/bin/`

## Packaging A Release

1. Bump the plugin version in:  
   `com.popcornhax.hubitat-control.sdPlugin/manifest.json`  
2. Build and test:

```bash
npm run build
npm test
```

3. Package with a versioned filename:

```bash
VERSION=0.2.0
zip -r ../releases/"HubitatControl.${VERSION}.streamDeckPlugin" com.popcornhax.hubitat-control.sdPlugin
```

4. Import by double-clicking the `.streamDeckPlugin` file (or use Stream Deck > More Actions > Install from file).
