// Signs releases with the Ed25519 key in LAUNCHER_UPDATE_SIGNING_KEY (32-byte seed in hex, or PEM).
//   node update-manifest.mjs public-key
//   node update-manifest.mjs manifest <prism-launcher|prism-agent> <version> <exe> <url>
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const raw = (process.env.LAUNCHER_UPDATE_SIGNING_KEY ?? "").trim();
if (!raw) throw new Error("LAUNCHER_UPDATE_SIGNING_KEY is not set");
const key = /^[0-9a-f]{64}$/i.test(raw)
  ? createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${raw}`, "hex"), format: "der", type: "pkcs8" })
  : createPrivateKey(raw);
if (key.asymmetricKeyType !== "ed25519") throw new Error("The signing key is not Ed25519");

const [command, app, version, exe, url] = process.argv.slice(2);
if (command === "public-key") {
  process.stdout.write(createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12).toString("hex"));
} else if (command === "manifest" && ["prism-launcher", "prism-agent"].includes(app) && url) {
  const target = "x86_64-pc-windows-msvc";
  const sha256 = createHash("sha256").update(readFileSync(exe)).digest("hex");
  const signature = sign(null, Buffer.from(`${app}-update-v1\n${version}\n${target}\n${sha256}`), key).toString("hex");
  process.stdout.write(`${JSON.stringify({ version, url, sha256, target, signature }, null, 2)}\n`);
} else {
  throw new Error("Unknown arguments");
}
