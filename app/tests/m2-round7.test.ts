import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the seventh M2 verification. */

const ok = { responses: { "200": { description: "ok" } } };
const spec = (extra: Record<string, unknown>, version = "3.0.0") => ({
  openapi: version,
  info: { title: "t", version: "1" },
  ...extra,
});
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

describe("M2 verification round 7", () => {
  test("test_M2_D3_a_huge_enum_does_not_crash_the_size_count", () => {
    const report = run(
      spec({
        paths: {
          "/a": {
            get: {
              ...ok,
              parameters: [
                {
                  name: "q",
                  in: "query",
                  schema: {
                    type: "integer",
                    enum: Array.from({ length: 300_000 }, (_, i) => i),
                  },
                },
              ],
            },
          },
        },
      }),
    );
    // Either imported or skipped with a reason; never an exception.
    expect(report.definitions.length + report.skipped.length).toBe(1);
  });

  test("test_M2_D1_a_big_well_documented_body_is_still_imported", () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i++) {
      properties[`field${i}`] = {
        type: "string",
        description: "d".repeat(250),
      };
    }
    const report = run(
      spec({
        paths: {
          "/a": {
            post: {
              ...ok,
              requestBody: {
                content: {
                  "application/json": {
                    schema: { type: "object", properties },
                  },
                },
              },
            },
          },
        },
      }),
    );
    expect(report.definitions).toHaveLength(1);
  });

  test("test_M2_D3_a_giant_server_url_is_not_copied_into_every_tool", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i++) paths[`/p${i}`] = { get: ok };
    const started = Date.now();
    const report = run(
      spec({
        servers: [{ url: `https://example.com/${"{a}".repeat(500_000)}` }],
        paths,
      }),
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(
      report.definitions.every((d) => {
        const source = d.source;
        const url =
          source && "serverUrl" in source ? (source.serverUrl ?? "") : "";
        return url.length <= 2048;
      }),
    ).toBe(true);
  });

  test("test_M2_D3_a_long_ref_repeated_in_every_operation_gives_a_small_report", () => {
    const longRef = `https://example.com/${"a".repeat(100_000)}.json`;
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      paths[`/p${i}`] = {
        post: {
          ...ok,
          requestBody: {
            content: {
              "application/json": { schema: { $ref: longRef } },
            },
          },
        },
      };
    }
    const report = run(spec({ paths }));
    const size = JSON.stringify(report).length;
    expect(size).toBeLessThan(2_000_000);
    expect(report.skipped.length).toBe(100);
    expect(report.skipped.every((s) => s.reason.length <= 303)).toBe(true);
  });

  test("test_M2_D4_nullable_only_applies_in_3_0", () => {
    const doc = (version: string) =>
      spec(
        {
          paths: {
            "/a": {
              get: {
                ...ok,
                parameters: [
                  {
                    name: "q",
                    in: "query",
                    schema: { type: "string", nullable: true },
                  },
                ],
              },
            },
          },
        },
        version,
      );
    const q = (version: string) =>
      (
        run(doc(version)).definitions[0]!.inputSchema["properties"] as Record<
          string,
          Record<string, unknown>
        >
      )["q"]!;
    expect(q("3.0.0")["type"]).toEqual(["string", "null"]);
    expect(q("3.1.0")["type"]).toBe("string");
  });

  test("test_M2_V1_a_pattern_with_an_escape_valid_only_without_unicode_mode_is_kept", () => {
    const report = run(
      spec({
        paths: {
          "/tags/{tag_id}": {
            get: {
              ...ok,
              parameters: [
                {
                  name: "tag_id",
                  in: "path",
                  required: true,
                  schema: { type: "string", pattern: "^[a-zA-Z0-9_\\-\\:]+$" },
                },
              ],
            },
          },
        },
      }),
    );
    expect(report.definitions).toHaveLength(1);
  });

  test("test_M2_D4_a_sibling_unevaluated_keyword_does_not_replace_the_targets", () => {
    const report = run(
      spec(
        {
          components: {
            schemas: {
              User: {
                type: "object",
                properties: { name: { type: "string" } },
                unevaluatedProperties: false,
              },
            },
          },
          paths: {
            "/a": {
              post: {
                ...ok,
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        $ref: "#/components/schemas/User",
                        unevaluatedProperties: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "3.1.0",
      ),
    );
    const body = (
      report.definitions[0]!.inputSchema["properties"] as Record<
        string,
        Record<string, unknown>
      >
    )["body"]!;
    expect(JSON.stringify(body)).toContain("false");
    expect(JSON.stringify(body)).toContain(
      '"unevaluatedProperties":{"type":"string"}',
    );
  });
});
