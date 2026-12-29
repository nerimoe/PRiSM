import { mkdir } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const outputPath = fileURLToPath(new URL("../wrangler.generated.jsonc", import.meta.url));
const redirectPath = fileURLToPath(new URL("../.wrangler/deploy/config.json", import.meta.url));
const localOnly = Bun.argv.includes("--local");
const platform = Bun.argv.includes("--platform");

const workerName = readOptional("WORKER_NAME") ?? readOptional("WRANGLER_CI_OVERRIDE_NAME") ?? "prism-api";
const databaseName = readOptional("D1_DATABASE_NAME") ?? "prism";
const databaseId = readOptional("D1_DATABASE_ID") ?? (localOnly ? "00000000-0000-0000-0000-000000000000" : undefined);
const previewDatabaseId = readOptional("D1_PREVIEW_DATABASE_ID");

if (!databaseId) {
  throw new Error(
    "D1_DATABASE_ID is required. Set it in .env locally or in Cloudflare Workers Builds variables.",
  );
}

validateWorkerName(workerName);
validateDatabaseId("D1_DATABASE_ID", databaseId);
if (previewDatabaseId) validateDatabaseId("D1_PREVIEW_DATABASE_ID", previewDatabaseId);

const databaseBinding: Record<string, string> = {
  binding: "DB",
  database_name: databaseName,
  database_id: databaseId,
};
if (previewDatabaseId) databaseBinding.preview_database_id = previewDatabaseId;

const config: Record<string, unknown> = {
  $schema: "node_modules/wrangler/config-schema.json",
  name: workerName,
  main: "packages/server/src/worker.ts",
  compatibility_date: "2026-06-07",
  d1_databases: [databaseBinding],
  vars: {},
  observability: {
    enabled: true,
    // Our own lines only (`packages/server/src/log.ts`), not a record per invocation.
    logs: { enabled: true, invocation_logs: false },
  },
};

if (platform) {
  const template = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).json();
  const required = (name: string, localDefault: string): string => {
    const value = readOptional(name) ?? (localOnly ? localDefault : undefined);
    if (!value) throw new Error(`${name} is required in Cloudflare Workers Builds variables.`);
    return value;
  };
  const accountId = required("CLOUDFLARE_ACCOUNT_ID", "00000000000000000000000000000000");
  for (const [name, value] of [["CLOUDFLARE_ACCOUNT_ID", accountId]]) {
    if (!/^[0-9a-f]{32}$/i.test(value!)) throw new Error(`${name} must be a 32-character hexadecimal ID.`);
  }
  const appOrigin = required("APP_ORIGIN", "http://localhost:8787");
  const parsedOrigin = new URL(appOrigin);
  if (parsedOrigin.origin !== appOrigin || !["http:", "https:"].includes(parsedOrigin.protocol)) {
    throw new Error("APP_ORIGIN must be an HTTP(S) origin without a trailing slash.");
  }
  const route = readOptional("CUSTOM_DOMAIN");
  // Bound only where it is asked for: with the binding, a deploy fails until the gateway's own Worker exists.
  const gatewayOwner = readOptional("PLATFORM_GATEWAY_OWNER");
  if (gatewayOwner && !/^[a-z][a-z0-9_]{0,30}$/.test(gatewayOwner)) {
    throw new Error("PLATFORM_GATEWAY_OWNER must be lowercase letters, digits and underscores, such as beta.");
  }
  Object.assign(config, template, {
    name: workerName,
    ...(!localOnly ? { account_id: accountId } : {}),
    d1_databases: [{ ...databaseBinding, migrations_dir: "migrations" }],
    ...(gatewayOwner ? {
      durable_objects: {
        bindings: [
          ...template.durable_objects.bindings,
          { name: "PLATFORM_GATEWAY", class_name: "PlatformGateway", script_name: "prism-gateway" },
        ],
      },
    } : {}),
    workers_dev: !route,
    preview_urls: false,
    routes: route ? [{ pattern: route.replace(/\/\*$/, ""), custom_domain: true }] : [],
    vars: {
      APP_ORIGIN: appOrigin,
      MUNET_CLIENT_ID: required("MUNET_CLIENT_ID", "local-munet-client"),
      APPLE_TEAM_ID: required("APPLE_TEAM_ID", "LOCALTEAM"),
      ANDROID_CERT_FINGERPRINTS: readOptional("ANDROID_CERT_FINGERPRINTS") ?? "",
      EXTRA_ALLOWED_ORIGINS: readOptional("EXTRA_ALLOWED_ORIGINS") ?? "",
      ...(gatewayOwner ? { PLATFORM_GATEWAY_OWNER: gatewayOwner } : {}),
      // Remote Live Activity delivery. Deliberately optional: with no key configured the
      // feature stays inert, so local and beta deployments need no Apple credentials.
      // The signing key itself is a `wrangler secret`, never a plain var.
      ...(readOptional("APNS_KEY_ID") ? { APNS_KEY_ID: readOptional("APNS_KEY_ID")! } : {}),
      ...(readOptional("APNS_TEAM_ID") ? { APNS_TEAM_ID: readOptional("APNS_TEAM_ID")! } : {}),
    },
  });
}

await Bun.write(outputPath, `${JSON.stringify(config, null, 2)}\n`);
await mkdir(dirname(redirectPath), { recursive: true });
await Bun.write(redirectPath, '{"configPath":"../../wrangler.generated.jsonc"}\n');

console.log(`Generated ${relative(projectRoot, outputPath)} for Worker ${workerName}.`);

function readOptional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function validateWorkerName(value: string): void {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?$/.test(value)) {
    throw new Error("WORKER_NAME must contain only lowercase letters, digits, and interior dashes.");
  }
}

function validateDatabaseId(name: string, value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      || (!localOnly && value === "00000000-0000-0000-0000-000000000000")) {
    throw new Error(`${name} must be a non-placeholder D1 database UUID.`);
  }
}
