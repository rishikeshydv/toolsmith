import { AppError } from "./errors";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A browser sends the page's `Origin` with every request that can change
 * something. If it names a site other than this app, refuse: the session
 * cookie alone is not enough proof that the person meant to do it (a page on
 * another port or a sibling subdomain is "same site" for cookies). Calls with
 * no `Origin` (scripts, curl, servers) are not browser requests and pass.
 */
export function assertSameOrigin(request: Request): void {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  const allowed = new Set([new URL(request.url).origin]);
  try {
    allowed.add(
      new URL(process.env["BETTER_AUTH_URL"] ?? "http://localhost:3000").origin,
    );
  } catch {
    // an unusable setting only means the request's own origin is the one allowed
  }
  if (!allowed.has(origin)) {
    throw new AppError(
      403,
      "forbidden_origin",
      "this request came from another site",
    );
  }
}

/**
 * Returns the request with its body read up to `limit` bytes (413 beyond
 * that, even without a Content-Length header), so a huge body cannot fill the
 * server's memory before the handler sees it.
 */
export async function withLimitedBody(
  request: Request,
  limit: number,
): Promise<Request> {
  if (SAFE_METHODS.has(request.method)) return request;
  const text = await readLimited(request, limit);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: text,
  });
}

const tooLarge = (limit: number) =>
  new AppError(
    413,
    "payload_too_large",
    `the request body is larger than ${
      limit >= 1024 * 1024
        ? `${Math.round(limit / (1024 * 1024))} MB`
        : `${Math.round(limit / 1024)} KB`
    }`,
  );

/**
 * Reads the request body as text but stops as soon as it goes over `limit`
 * bytes, so a huge or endless body (even without a Content-Length header)
 * cannot fill the server's memory.
 */
export async function readLimited(
  request: Request,
  limit: number,
): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) throw tooLarge(limit);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
