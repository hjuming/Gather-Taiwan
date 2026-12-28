// Serves what production serves, without Cloudflare: the static site from
// the repository root and the built app (dist/client) under /app/.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "../dist/client");
const siteRoot = resolve(import.meta.dirname, "../../..");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

async function send(response, file) {
  const body = await readFile(file);
  response.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
  response.end(body);
}

export function startServer(port = 0) {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
    try {
      if (path === "/app" || path.startsWith("/app/")) {
        const asset = path.slice("/app".length);
        if (extname(asset)) return await send(response, join(appRoot, asset));
        return await send(response, join(appRoot, "index.html"));
      }
      await send(response, join(siteRoot, path.endsWith("/") ? `${path}index.html` : path));
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = await startServer(Number(process.env.PORT ?? 4173));
  process.stdout.write(`http://127.0.0.1:${server.address().port}/app/\n`);
}
