# Agent Contract

## Stack and layout

- TypeScript Stream Deck plugin built with Rollup. `src/plugin.ts` owns Stream Deck lifecycle and action registration; `src/hubitat-client.ts` owns Maker API communication; `src/actions/hubitat-control.ts` owns single-device Full Device Control Keypad actions; `src/actions/hubitat-multi-device-switch.ts` and `src/multi-device-switch.ts` own Multi-Device Switch Keypad actions; `src/actions/hubitat-brightness-dial.ts` and `src/brightness.ts` own Stream Deck+ Encoder brightness dial actions.
- `com.popcornhax.hubitat-control.sdPlugin/` contains the plugin manifest, property inspectors (`ui/hubitat-control.html`, `ui/hubitat-multi-device-switch.html`, `ui/hubitat-brightness-dial.html`), images, and generated `bin/` output.
- Rollup compiles `src/plugin.ts` to the ignored plugin `bin/plugin.js`; watch mode also restarts the Stream Deck plugin.

## Boundaries and hazards

- Hubitat IP, Maker API app ID, access token, device state, and Stream Deck settings are secrets or personal data. Never log or commit them.
- Device commands have physical effects. Routine checks must not contact a live hub or invoke commands.
- Keep manifest UUIDs, action identifiers, property-inspector messages, plugin runtime messages, and settings keys compatible.
- Packaging, installation, release archives, and watch-mode restarts are outside `check`.

## Canonical commands

- Bootstrap: `just bootstrap`
- Production bundle: `just build`
- Automated unit tests (mocked Maker API, no live hub contact): `just test`
- Full safe check: `just check` (runs `build` and `test`)
- No lint lane exists; `just lint` fails explicitly.

## Completion evidence

- Run `just check` and confirm Rollup/TypeScript and unit tests pass.
- Manually verify the property inspector and plugin in Stream Deck (including Stream Deck+ dial hardware) with a non-production or explicitly authorized Hubitat environment. Report live device behavior as unverified otherwise.
