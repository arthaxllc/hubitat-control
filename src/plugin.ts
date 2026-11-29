import streamDeck, { LogLevel } from "@elgato/streamdeck";

import { HubitatBrightnessDial } from "./actions/hubitat-brightness-dial";
import { HubitatControl } from "./actions/hubitat-control";

// Verbose logging while we’re developing
//streamDeck.logger.setLevel(LogLevel.TRACE);

// Verbose logging while we’re developing
streamDeck.logger.setLevel(LogLevel.ERROR);


// Register our Hubitat actions
streamDeck.actions.registerAction(new HubitatControl());
streamDeck.actions.registerAction(new HubitatBrightnessDial());

// Finally, connect to the Stream Deck.
streamDeck.connect();