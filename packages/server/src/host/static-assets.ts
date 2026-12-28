import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * The built web client served from a folder, in place of the Worker's `ASSETS`
 * binding: a file when the path names one, `index.html` for a folder, `404`
 * otherwise (the Worker decides what a missing page becomes). The folder's
 * `_headers` file applies as it does on Cloudflare, for exact paths and `*`.
 */

type HeaderRule = { matches: (path: string) => boolean; headers: Array<[string, string]> };

/** Files that configure the asset layer and are never served. */
const NOT_SERVED = new Set(["/_headers", "/_redirects"]);

export function staticAssets(directory: string): { fetch(request: Request): Promise<Response> } {
  const root = resolve(directory);
  const rules = headerRules(root);

  const fileAt = (path: string) => {
    const full = resolve(root, `.${path}`);
    // A path that climbs out of the folder names nothing.
    if (full !== root && !full.startsWith(root + sep)) return null;
    try {
      const stat = statSync(full);
      return stat.isFile() ? { full, stat } : null;
    } catch {
      return null;
    }
  };

  return {
    async fetch(request) {
      let path: string;
      try {
        path = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response(null, { status: 404 });
      }
      if (path.includes("\0") || NOT_SERVED.has(path)) return new Response(null, { status: 404 });
      const found = path.endsWith("/")
        ? fileAt(`${path}index.html`)
        : fileAt(path) ?? fileAt(`${path}.html`) ?? fileAt(`${path}/index.html`);
      if (!found) return new Response(null, { status: 404 });

      const file = Bun.file(found.full);
      const etag = `"${found.stat.size.toString(16)}-${Math.floor(found.stat.mtimeMs).toString(16)}"`;
      const headers = new Headers({
        "content-type": file.type || "application/octet-stream",
        "cache-control": "public, max-age=0, must-revalidate",
        etag,
      });
      for (const rule of rules) {
        if (rule.matches(path)) for (const [name, value] of rule.headers) headers.set(name, value);
      }
      if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
      headers.set("content-length", String(found.stat.size));
      return new Response(request.method === "HEAD" ? null : file, { headers });
    },
  };
}

function headerRules(root: string): HeaderRule[] {
  let text: string;
  try {
    text = readFileSync(resolve(root, "_headers"), "utf8");
  } catch {
    return [];
  }
  const rules: HeaderRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim();
      const expression = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      rules.push({ matches: (path) => expression.test(path), headers: [] });
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0) rules.at(-1)?.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return rules;
}
