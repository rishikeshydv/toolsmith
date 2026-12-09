#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
// A tiny API for testing upstream authentication. Each route needs a different kind of credential.
// Usage: node scripts/test-upstream.mjs [port]   (default 4010)
//
//   GET  /key-header   needs header  X-Api-Key: header-key-12345
//   GET  /key-query    needs query   ?api_key=query-key-12345
//   GET  /bearer       needs header  Authorization: Bearer bearer-token-12345
//   GET  /basic        needs Basic   tester : basic-pass-12345
//   GET  /echo         returns the request's headers and URL (it LEAKS credentials on purpose)
//   GET  /items/:id    returns { id, limit }
//   POST /items        returns the JSON body it was sent
//   POST /form         returns the form fields it was sent
//   GET  /redirect     302 to /echo
//   GET  /big          a 2 MB response
//   GET  /__log        every request received so far, as JSON: [{method, url, authorization}]
import http from "node:http";

export const CREDENTIALS = {
  header: "header-key-12345",
  query: "query-key-12345",
  bearer: "bearer-token-12345",
  basicUser: "tester",
  basicPass: "basic-pass-12345",
};

export function createUpstream() {
  // Every request this API receives, so a test can compare it with what a trace claims was sent.
  // Read it with GET /__log (the log itself is not recorded).
  const received = [];
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/__log") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(received));
    }
    received.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null });
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const auth = req.headers.authorization ?? "";
      const deny = () => send(401, { error: "unauthorized" }, { "www-authenticate": "Test" });

      if (url.pathname === "/key-header") {
        return req.headers["x-api-key"] === CREDENTIALS.header ? send(200, { ok: "header key" }) : deny();
      }
      if (url.pathname === "/key-query") {
        return url.searchParams.get("api_key") === CREDENTIALS.query ? send(200, { ok: "query key" }) : deny();
      }
      if (url.pathname === "/bearer") {
        return auth === `Bearer ${CREDENTIALS.bearer}` ? send(200, { ok: "bearer" }) : deny();
      }
      if (url.pathname === "/basic") {
        const want = "Basic " + Buffer.from(`${CREDENTIALS.basicUser}:${CREDENTIALS.basicPass}`).toString("base64");
        return auth === want ? send(200, { ok: "basic" }) : deny();
      }
      if (url.pathname === "/echo") {
        return send(200, { url: req.url, headers: req.headers, note: `got ${auth}` });
      }
      if (url.pathname === "/redirect") return send(302, "", { location: "/echo" });
      if (url.pathname === "/boundary") {
        // Padding, then the request URL (which carries a query-string key), so
        // the key sits across the 1 MB cut when ?cut=N is small enough.
        const cut = Number(url.searchParams.get("cut") ?? 0);
        return send(200, "x".repeat(1024 * 1024 - cut) + req.url);
      }
      if (url.pathname === "/big") return send(200, JSON.stringify({ data: "x".repeat(2 * 1024 * 1024) }));
      if (req.method === "GET" && url.pathname.startsWith("/items/")) {
        return send(200, {
          id: decodeURIComponent(url.pathname.slice("/items/".length)),
          limit: url.searchParams.getAll("limit"),
          tags: url.searchParams.getAll("tag"),
        });
      }
      if (req.method === "POST" && url.pathname === "/items") {
        return send(200, { received: JSON.parse(raw || "null"), contentType: req.headers["content-type"] });
      }
      if (req.method === "POST" && url.pathname === "/form") {
        return send(200, { fields: Object.fromEntries(new URLSearchParams(raw)), contentType: req.headers["content-type"] });
      }
      return send(404, { error: "not found" });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const port = Number(process.argv[2] ?? 4010);
  createUpstream().listen(port, "127.0.0.1", () => console.log(`test upstream on http://127.0.0.1:${port}`));
}
