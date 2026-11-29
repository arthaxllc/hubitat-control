import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testsDir, "..");

// @elgato/streamdeck reads manifest.json relative to process.cwd() on import.
process.chdir(path.join(repoRoot, "com.popcornhax.hubitat-control.sdPlugin"));

// Allow Node ESM tests to resolve TypeScript Bundler-style extensionless relative imports.
register(pathToFileURL(path.join(testsDir, "esm-loader.mjs")).href);
