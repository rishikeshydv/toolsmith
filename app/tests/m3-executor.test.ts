import http from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { executeRest } from "../src/server/execution/rest";
import { AppError } from "../src/server/errors";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { restTool, startUpstream } from "./helpers";

let upstream: Awaited<ReturnType<typeof startUpstream>>;
beforeAll(async () => {
  upstream = await startUpstream();
});
afterAll(() => upstream.close());

const def = (
  baseUrl: string,
  path: string,
  over: Record<string, unknown> = {},
) => toolDefinitionSchema.parse(restTool(baseUrl, path, over));

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected a rejection");
}

describe("M3 executor: calls to internal addresses are blocked by default", () => {
  test.each([
    ["loopback IPv4", "http://127.0.0.1:8099"],
    ["cloud metadata address", "http://169.254.169.254"],
    ["private 10.x", "http://10.0.0.5"],
    ["private 192.168.x", "http://192.168.1.1"],
    ["private 172.16.x", "http://172.16.0.1"],
    ["loopback IPv6", "http://[::1]:1"],
    ["IPv4 written as IPv6", "http://[::ffff:127.0.0.1]:1"],
    ["unspecified address", "http://0.0.0.0:1"],
  ])("test_M3_blocks_%s", async (_label, base) => {
    const err = await failure(
      executeRest(def(base, "/x"), {}, null, { allowPrivate: false }),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("blocked_address");
  });

  test("test_M3_a_name_that_resolves_to_loopback_is_blocked_even_though_a_server_is_listening", async () => {
    // The test API really is listening on this port, so only the block stops the call.
    const port = new URL(upstream.baseUrl).port;
    const err = await failure(
      executeRest(def(`http://localhost:${port}`, "/echo"), {}, null, {
        allowPrivate: false,
      }),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("blocked_address");
    const allowed = await executeRest(
      def(`http://localhost:${port}`, "/echo"),
      {},
      null,
      { allowPrivate: true },
    );
    expect(allowed.status).toBe(200);
  });

  test("test_M3_private_addresses_are_blocked_unless_explicitly_allowed", async () => {
    const blocked = await failure(
      executeRest(def(upstream.baseUrl, "/echo"), {}, null),
    );
    expect(blocked.code).toBe("blocked_address");
    const allowed = await executeRest(
      def(upstream.baseUrl, "/echo"),
      {},
      null,
      { allowPrivate: true },
    );
    expect(allowed.status).toBe(200);
  });
});

describe("M3 executor behaviour", () => {
  const local = { allowPrivate: true };

  test("test_M3_redirects_are_reported_not_followed", async () => {
    const r = await executeRest(
      def(upstream.baseUrl, "/redirect"),
      {},
      null,
      local,
    );
    expect(r.status).toBe(302);
    expect(r.headers["location"]).toBe("/echo");
  });

  test("test_M3_huge_responses_are_cut_at_one_megabyte", async () => {
    const r = await executeRest(def(upstream.baseUrl, "/big"), {}, null, local);
    expect(r.truncated).toBe(true);
    expect(r.body.length).toBeLessThanOrEqual(1024 * 1024);
  });

  test("test_M3_credentials_in_the_url_are_refused", async () => {
    // Saving such a tool is refused now (see m1-hardening.test.ts); the call
    // refuses it too, for a definition stored before that rule or built by hand.
    const stored = def("http://127.0.0.1:1", "/x");
    (stored.source as { serverUrl: string }).serverUrl =
      "http://user:pass12345@127.0.0.1:1";
    const err = await failure(executeRest(stored, {}, null, local));
    expect(err.code).toBe("invalid_url");
  });

  test("test_M3_non_http_base_urls_are_refused", async () => {
    for (const base of [
      "ftp://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      const err = await failure(executeRest(def(base, "/x"), {}, null, local));
      expect(["no_server_url", "invalid_url"]).toContain(err.code);
    }
  });

  test("test_M3_an_unreachable_upstream_is_a_502_that_does_not_name_the_url", async () => {
    // Find a port that is genuinely closed: listen on a free one, then stop.
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const closedPort = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const err = await failure(
      executeRest(
        def(`http://127.0.0.1:${closedPort}`, "/secret-path-xyz"),
        {},
        null,
        local,
      ),
    );
    expect(err.status).toBe(502);
    expect(err.code).toBe("upstream_unreachable");
    expect(err.message).not.toContain("secret-path-xyz");
  });

  test("test_M3_the_api_key_in_the_query_string_is_hidden_in_the_reported_url", async () => {
    const r = await executeRest(
      def(upstream.baseUrl, "/key-query"),
      {},
      {
        type: "apiKey",
        name: "api_key",
        in: "query",
        value: "query-key-12345",
      },
      local,
    );
    expect(r.status).toBe(200);
    expect(r.requestUrl).not.toContain("query-key-12345");
    expect(r.requestUrl).toContain("api_key=%5Bredacted%5D");
  });

  test("test_M3_form_bodies_are_sent_as_forms", async () => {
    const tool = toolDefinitionSchema.parse({
      ...restTool(upstream.baseUrl, "/form"),
      inputSchema: { type: "object", properties: { body: { type: "object" } } },
      source: {
        kind: "rest",
        method: "post",
        path: "/form",
        serverUrl: upstream.baseUrl,
        parameters: [],
        bodyProperty: "body",
        bodyContentType: "application/x-www-form-urlencoded",
      },
    });
    const r = await executeRest(
      tool,
      { body: { a: "1", b: "x y" } },
      null,
      local,
    );
    expect(JSON.parse(r.body)).toEqual({
      fields: { a: "1", b: "x y" },
      contentType: "application/x-www-form-urlencoded",
    });
  });
});
