import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Env } from "./bindings.js";
import { createLocalServer, objectsPathBeside } from "./local-server.js";
import { logger } from "./log.js";

/**
 * The Bun server: `bun run dev:local` for development, `bun run start`
 * (`--self-host`) to run the platform on a machine of your own. Only the
 * second reads its settings from the environment, so a `.env` written for a
 * Cloudflare deployment never changes what a development run does.
 * See docs/self-hosting.md.
 */

const log = logger("serve");
const selfHost = process.argv.includes("--self-host");
const databasePath = process.env.PRISM_SQLITE_PATH ?? "./prism.sqlite";
const port = Number.parseInt(process.env.PORT ?? "8787", 10);

if (selfHost) {
  // One JSON line per entry, as a log collector expects, instead of Bun's many-line print of an object.
  for (const level of ["info", "warn", "error"] as const) {
    const print = console[level].bind(console);
    console[level] = (...entry: unknown[]) =>
      entry.length === 1 && entry[0] !== null && typeof entry[0] === "object" && "kind" in entry[0]
        ? print(JSON.stringify(entry[0]))
        : print(...entry);
  }
}

process.on("uncaughtException", (error) => {
  log.error("uncaught exception", { error });
});
process.on("unhandledRejection", (reason) => {
  log.error("unhandled rejection", { error: reason });
});

/** The Worker's variables and secrets a self-hosted server takes from the environment. */
const SETTINGS = [
  "APP_ORIGIN", "SESSION_SECRET", "URL_ENCRYPTION_KEY", "EXTRA_ALLOWED_ORIGINS",
  "MUNET_CLIENT_ID", "MUNET_CLIENT_SECRET", "APPLE_TEAM_ID", "ANDROID_CERT_FINGERPRINTS",
  "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_PRIVATE_KEY", "LAUNCHER_UPDATE_REPO", "LAUNCHER_UPDATE_MIRROR_PREFIX",
] as const satisfies ReadonlyArray<keyof Env>;

const settings: Partial<Env> = {};
if (selfHost) {
  for (const name of SETTINGS) {
    const value = process.env[name]?.trim();
    if (value) settings[name] = value;
  }
  // Each is a feature that answers 503 without it, not a reason to refuse to start.
  if (!settings.APP_ORIGIN) log.warn(`APP_ORIGIN is not set; links and sign-in assume http://localhost:${port}`);
  if (!settings.SESSION_SECRET) log.warn("SESSION_SECRET is not set; scanned resource pages cannot be opened");
  if (!settings.URL_ENCRYPTION_KEY) log.warn("URL_ENCRYPTION_KEY is not set; device secrets, cards and bots cannot be saved");
  // Accounts are only made by a MuNET sign-in, and the first to sign in becomes the platform administrator.
  if (!settings.MUNET_CLIENT_ID || !settings.MUNET_CLIENT_SECRET) log.warn("MUNET_CLIENT_ID and MUNET_CLIENT_SECRET are not set; nobody can sign in");
}

const migrations = resolve(import.meta.dir, "../../../migrations");
const builtWeb = resolve(import.meta.dir, "../../prism-web/dist");
const webRoot = process.env.PRISM_WEB_ROOT || (existsSync(resolve(builtWeb, "index.html")) ? builtWeb : undefined);
const tls = selfHost && process.env.PRISM_TLS_CERT && process.env.PRISM_TLS_KEY
  ? { cert: process.env.PRISM_TLS_CERT, key: process.env.PRISM_TLS_KEY }
  : undefined;

function open() {
  try {
    return createLocalServer({
      databasePath,
      port,
      hostname: selfHost ? process.env.HOST || undefined : undefined,
      env: settings,
      migrations: existsSync(migrations) ? migrations : undefined,
      // A server people sign in to: the first of them becomes its administrator and opens the first shop.
      seed: !selfHost,
      objects: { path: process.env.PRISM_OBJECTS_SQLITE_PATH || objectsPathBeside(databasePath) },
      webRoot,
      trustProxy: selfHost && process.env.PRISM_TRUST_PROXY === "1",
      tls,
    });
  } catch (error) {
    // A migration that failed, a port in use, a certificate that cannot be read: nothing is served, so say so and leave.
    log.error("could not start", { error, database: databasePath });
    process.exit(1);
  }
}

const server = open();

log.info(`listening on ${tls ? "https" : "http"}://${server.hostname}:${server.port}`, {
  database: databasePath,
  web: webRoot ?? null,
  selfHost,
});

// Asked to stop: close the connections and let the objects finish what that sets
// off (nodes are marked offline), so the next start does not begin with stale presence.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log.info(`stopping on ${signal}`);
    server.stop(true).finally(() => process.exit(0));
  });
}
