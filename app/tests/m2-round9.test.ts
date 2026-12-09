import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the ninth M2 verification. */

const ok = { responses: { "200": { description: "ok" } } };
const spec = (extra: Record<string, unknown>) => ({
  openapi: "3.0.0",
  info: { title: "t", version: "1" },
  ...extra,
});
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

describe("M2 verification round 9", () => {
  test("test_M2_D3_unknown_path_item_fields_shared_across_paths_give_one_entry_each", () => {
    const item: Record<string, unknown> = { get: ok };
    for (let i = 0; i < 3000; i++) item[`field${i}`] = 1;
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) paths[`/p${i}`] = item;
    const report = run(spec({ paths }));
    expect(report.skipped).toHaveLength(30);
    expect(JSON.stringify(report).length).toBeLessThan(200_000);
  });

  test("test_M2_D3_few_unknown_fields_are_still_listed_one_by_one", () => {
    const report = run(spec({ paths: { "/a": { get: ok, GET: ok } } }));
    expect(report.skipped.map((s) => s.item)).toContain("GET /a");
  });

  test("test_M2_D3_custom_methods_shared_across_paths_give_one_entry_each", () => {
    const custom: Record<string, unknown> = {};
    for (let i = 0; i < 3000; i++) custom[`M${i}`] = {};
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      paths[`/p${i}`] = { get: ok, additionalOperations: custom };
    }
    const report = run(spec({ paths }));
    expect(report.skipped).toHaveLength(30);
  });

  test("test_M2_D4_whole_spec_warnings_come_first_and_survive_the_cap", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 1500; i++) {
      paths[`/p${i}`] = {
        get: {
          ...ok,
          security: [{ key: [] }],
          parameters: [{ name: "H", in: "header", schema: { type: "string" } }],
        },
      };
    }
    const report = run(
      spec({
        servers: [{ url: `https://example.com/${"a".repeat(3000)}` }],
        paths,
      }),
    );
    expect(report.warnings[0]).toMatch(/security requirements/);
    expect(report.warnings.join("\n")).toMatch(/server URL longer than 2048/);
    expect(report.warnings.at(-1)).toMatch(/more warnings/);
  });

  test("test_M2_D4_a_server_variable_left_unfilled_is_reported", () => {
    const report = run(
      spec({
        servers: [{ url: "https://{host}.example.com" }],
        paths: { "/a": { get: ok } },
      }),
    );
    expect(report.warnings.join(" ")).toMatch(
      /variables without a usable default/,
    );
  });

  test("test_M2_D4_more_needless_escapes_and_pattern_properties_are_rewritten", () => {
    const report = run(
      spec({
        paths: {
          "/a": {
            post: {
              ...ok,
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        a: { type: "string", pattern: "^\\\\_x\\\\ y$" },
                      },
                      patternProperties: { "^\\\\:k$": { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    );
    const body = (
      report.definitions[0]!.inputSchema["properties"] as Record<
        string,
        Record<string, unknown>
      >
    )["body"]!;
    const a = (body["properties"] as Record<string, Record<string, unknown>>)[
      "a"
    ]!;
    expect(() => new RegExp(String(a["pattern"]), "u")).not.toThrow();
    for (const key of Object.keys(
      body["patternProperties"] as Record<string, unknown>,
    )) {
      expect(() => new RegExp(key, "u")).not.toThrow();
    }
  });
});
