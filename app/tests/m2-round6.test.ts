import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the sixth M2 verification. */

const ok = { responses: { "200": { description: "ok" } } };
const spec = (extra: Record<string, unknown>, version = "3.0.0") => ({
  openapi: version,
  info: { title: "t", version: "1" },
  ...extra,
});
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));
const inputProps = (doc: unknown) =>
  run(doc).definitions[0]!.inputSchema["properties"] as Record<
    string,
    Record<string, unknown>
  >;

describe("M2 verification round 6", () => {
  test("test_M2_D3_a_path_with_100000_placeholders_is_skipped_quickly", () => {
    const path = `/${Array.from({ length: 100_000 }, (_, i) => `{p${i}}`).join("/")}`;
    const started = Date.now();
    const report = run(spec({ paths: { [path]: { get: ok } } }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.definitions).toHaveLength(0);
    expect(report.skipped[0]!.reason).toMatch(/at most 1000|longer than 4096/);
  });

  test("test_M2_D3_a_big_default_copied_by_a_ref_fan_out_is_skipped_not_a_500", () => {
    const schemas: Record<string, unknown> = {
      Leaf: { type: "string", default: "x".repeat(1_000_000) },
    };
    for (let level = 0; level < 10; level++) {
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
                    schema: { $ref: "#/components/schemas/N9" },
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
    expect(report.skipped[0]!.reason).toMatch(/text limit|too large|512 KB/);
  });

  test("test_M2_D1_the_standard_yaml_float_tag_is_read_like_pyyaml_does", () => {
    const yaml = `openapi: 3.0.0
info: {title: t, version: '1'}
paths:
  /a:
    get:
      parameters:
        - name: q
          in: query
          schema: {type: number, example: !!float 100, default: !!int 5}
      responses: {"200": {description: ok}}
`;
    const q = (
      parseOpenApi(yaml).definitions[0]!.inputSchema["properties"] as Record<
        string,
        Record<string, unknown>
      >
    )["q"]!;
    expect(q["example"]).toBe(100);
    expect(q["default"]).toBe(5);
  });

  test("test_M2_D3_in_3_1_a_ref_with_a_summary_still_works_for_bodies_and_parameters", () => {
    const doc = spec(
      {
        components: {
          requestBodies: {
            Pet: {
              content: {
                "application/json": { schema: { type: "object" } },
              },
            },
          },
          parameters: {
            Limit: { name: "limit", in: "query", schema: { type: "integer" } },
          },
        },
        paths: {
          "/a": {
            post: {
              ...ok,
              parameters: [
                { $ref: "#/components/parameters/Limit", summary: "Page size" },
              ],
              requestBody: {
                $ref: "#/components/requestBodies/Pet",
                summary: "A pet",
              },
            },
          },
        },
      },
      "3.1.0",
    );
    const report = run(doc);
    expect(report.definitions).toHaveLength(1);
    expect(Object.keys(inputProps(doc)).sort()).toEqual(["body", "limit"]);
  });

  test("test_M2_D4_unevaluated_properties_stays_beside_the_allOf", () => {
    const doc = spec(
      {
        components: {
          schemas: {
            User: { type: "object", properties: { name: { type: "string" } } },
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
                      unevaluatedProperties: false,
                    },
                  },
                },
              },
            },
          },
        },
      },
      "3.1.0",
    );
    const body = inputProps(doc)["body"]!;
    expect(body["unevaluatedProperties"]).toBe(false);
    expect(body["properties"]).toEqual({ name: { type: "string" } });
  });

  test("test_M2_D4_a_true_target_keeps_the_siblings", () => {
    const doc = spec(
      {
        components: { schemas: { Any: true } },
        paths: {
          "/a": {
            get: {
              ...ok,
              parameters: [
                {
                  name: "q",
                  in: "query",
                  schema: {
                    $ref: "#/components/schemas/Any",
                    type: "integer",
                    maximum: 5,
                  },
                },
              ],
            },
          },
        },
      },
      "3.1.0",
    );
    expect(inputProps(doc)["q"]).toMatchObject({ type: "integer", maximum: 5 });
  });

  test("test_M2_D3_a_key_called_pattern_inside_an_example_is_just_data", () => {
    const doc = spec({
      paths: {
        "/a": {
          post: {
            ...ok,
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    example: { pattern: "*.txt" },
                    "x-glob": { pattern: "**/*.py" },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(run(doc).definitions).toHaveLength(1);
  });

  test("test_M2_D4_a_null_key_and_an_empty_key_count_as_duplicates", () => {
    const yaml =
      "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths: {}\nx-m:\n  null: a\n  '': b\n";
    expect(() => parseOpenApi(yaml)).toThrow(/unique/);
  });
});
