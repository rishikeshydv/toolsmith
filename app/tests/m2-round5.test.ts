import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the fifth M2 verification: freezes, huge expansions, constraints and YAML values. */

const ok = { responses: { "200": { description: "ok" } } };
const spec = (extra: Record<string, unknown>, version = "3.0.0") => ({
  openapi: version,
  info: { title: "t", version: "1" },
  ...extra,
});
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

describe("M2 verification round 5", () => {
  test("test_M2_D3_thousands_of_operations_sharing_a_name_are_not_quadratic", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 40_000; i++) {
      paths[`/p${i}`] = { get: { ...ok, operationId: "same" } };
    }
    const started = Date.now();
    const report = run(spec({ paths }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(report.definitions).toHaveLength(40_000);
    expect(new Set(report.definitions.map((d) => d.name)).size).toBe(40_000);
  });

  test("test_M2_D3_a_fan_out_with_very_long_ref_names_stops_quickly", () => {
    const schemas: Record<string, unknown> = {};
    const name = (level: number) => `L${level}_${"x".repeat(20_000)}`;
    for (let level = 0; level < 11; level++) {
      const next = { $ref: `#/components/schemas/${name(level + 1)}` };
      schemas[name(level)] = {
        type: "object",
        properties: { a: next, b: next },
      };
    }
    schemas[name(11)] = { type: "string" };
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      paths[`/p${i}`] = {
        post: {
          ...ok,
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: `#/components/schemas/${name(0)}` },
              },
            },
          },
        },
      };
    }
    const started = Date.now();
    try {
      run(spec({ components: { schemas }, paths }));
    } catch (e) {
      expect(e).toMatchObject({ status: 400 });
    }
    expect(Date.now() - started).toBeLessThan(9000);
  });

  test("test_M2_D3_a_small_spec_that_expands_to_huge_text_is_skipped_not_a_500", () => {
    const schemas: Record<string, unknown> = {
      Leaf: { type: "string", description: "x".repeat(1_000_000) },
    };
    for (let level = 0; level < 9; level++) {
      const next = {
        $ref: `#/components/schemas/${level === 0 ? "Leaf" : `N${level - 1}`}`,
      };
      schemas[`N${level}`] = {
        type: "object",
        properties: { a: next, b: next },
      };
    }
    const started = Date.now();
    const report = run(
      spec({
        components: { schemas },
        paths: {
          "/a": {
            post: {
              ...ok,
              requestBody: {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/N8" },
                  },
                },
              },
            },
          },
        },
      }),
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(report.definitions).toHaveLength(0);
    expect(report.skipped[0]?.reason).toMatch(/too large/);
  });

  test("test_M2_D4_in_3_1_keywords_next_to_a_ref_apply_together_with_the_target", () => {
    const report = run(
      spec(
        {
          components: {
            schemas: { Code: { type: "string", enum: ["a", "b", "c"] } },
          },
          paths: {
            "/a": {
              post: {
                ...ok,
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        $ref: "#/components/schemas/Code",
                        enum: ["a", "z"],
                        description: "pick one",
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
    expect(body["description"]).toBe("pick one");
    expect(body["allOf"]).toEqual([
      { type: "string", enum: ["a", "b", "c"] },
      { enum: ["a", "z"] },
    ]);
  });

  test("test_M2_D4_yaml_tagged_values_are_refused_not_changed", () => {
    for (const value of [
      "!!omap [{a: 1}, {b: 2}]",
      "!!set {x}",
      "!!binary aGVsbG8=",
    ]) {
      const yaml = `openapi: 3.0.0\ninfo: {title: t, version: '1'}\nx-v: ${value}\npaths: {}\n`;
      expect(() => parseOpenApi(yaml)).toThrow();
    }
    const timestamp =
      "%YAML 1.1\n---\nopenapi: 3.0.0\ninfo: {title: t, version: '1'}\nx-v: 2020-01-01\npaths: {}\n";
    expect(() => parseOpenApi(timestamp)).toThrow(/date|binary|set/);
  });

  test("test_M2_D4_keys_1_and_quoted_1_count_as_duplicates", () => {
    const yaml =
      "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths: {}\nx-m:\n  1: a\n  '1': b\n";
    expect(() => parseOpenApi(yaml)).toThrow(/unique/);
  });
});
