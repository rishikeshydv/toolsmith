import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the eighth M2 verification. */

const ok = { responses: { "200": { description: "ok" } } };
const spec = (extra: Record<string, unknown>) => ({
  openapi: "3.0.0",
  info: { title: "t", version: "1" },
  ...extra,
});
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

describe("M2 verification round 8", () => {
  test("test_M2_D3_a_path_made_of_open_braces_is_quick", () => {
    const path = `/${"{".repeat(250_000)}`;
    const started = Date.now();
    const report = run(spec({ paths: { [path]: { get: ok, post: ok } } }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.definitions).toHaveLength(0);
  });

  test("test_M2_D3_a_shared_callbacks_block_does_not_multiply_the_report", () => {
    const callbacks: Record<string, unknown> = {};
    for (let i = 0; i < 5_000; i++) callbacks[`cb${i}`] = {};
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) {
      paths[`/p${i}`] = { post: { ...ok, callbacks } };
    }
    const report = run(spec({ paths }));
    expect(report.definitions).toHaveLength(40);
    expect(report.skipped).toHaveLength(40);
    expect(JSON.stringify(report).length).toBeLessThan(500_000);
  });

  test("test_M2_D3_many_header_parameters_give_one_warning_per_operation", () => {
    const parameters = Array.from({ length: 1500 }, (_, i) => ({
      name: `H${i}`,
      in: "header",
      schema: { type: "string" },
    }));
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) paths[`/p${i}`] = { parameters, get: ok };
    const report = run(spec({ paths }));
    expect(report.warnings.length).toBeLessThan(100);
    expect(JSON.stringify(report).length).toBeLessThan(500_000);
  });

  test("test_M2_D3_the_report_is_capped_with_a_count_of_the_rest", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 4000; i++) {
      paths[`/p${i}`] = {
        get: {
          ...ok,
          parameters: [{ name: "a", in: "header", schema: { type: "string" } }],
        },
      };
    }
    const report = run(spec({ paths }));
    expect(report.warnings.length).toBeLessThanOrEqual(1001);
    expect(report.warnings.at(-1)).toMatch(/more warnings/);
  });

  test("test_M2_D4_a_server_url_that_is_not_kept_is_reported", () => {
    const report = run(
      spec({
        servers: [{ url: `https://example.com/${"a".repeat(3000)}` }],
        paths: { "/a": { get: ok } },
      }),
    );
    expect(report.warnings.join(" ")).toMatch(/server URL longer than 2048/);
  });

  test("test_M2_D4_a_pattern_valid_only_without_unicode_mode_is_rewritten", () => {
    const report = run(
      spec({
        paths: {
          "/t/{id}": {
            get: {
              ...ok,
              parameters: [
                {
                  name: "id",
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
    const id = (
      report.definitions[0]!.inputSchema["properties"] as Record<
        string,
        Record<string, unknown>
      >
    )["id"]!;
    expect(() => new RegExp(String(id["pattern"]), "u")).not.toThrow();
  });

  test("test_M2_D3_a_ref_inside_an_x_extension_is_just_data", () => {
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
                  schema: { type: "string", "x-meta": { $ref: "#/nope" } },
                },
              ],
            },
          },
        },
      }),
    );
    expect(report.definitions).toHaveLength(1);
  });
});
