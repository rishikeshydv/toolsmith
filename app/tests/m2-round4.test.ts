import { describe, expect, test } from "vitest";
import { AppError } from "../src/server/errors";
import { parseOpenApi } from "../src/server/importers/openapi";

/** Fixes after the fourth M2 verification. */

const spec = (extra: Record<string, unknown>) => ({
  openapi: "3.0.0",
  info: { title: "t", version: "1" },
  ...extra,
});
const ok = { responses: { "200": { description: "ok" } } };
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));
const props = (doc: unknown, tool = 0) =>
  run(doc).definitions[tool]!.inputSchema["properties"] as Record<
    string,
    Record<string, unknown>
  >;

describe("M2 verification round 4", () => {
  test("test_M2_D3_a_huge_mapping_does_not_freeze_the_parser", () => {
    const pad: Record<string, number> = {};
    for (let i = 0; i < 100_000; i++) pad[`k${i}`] = i;
    const started = Date.now();
    run(spec({ "x-pad": pad, paths: { "/a": { get: ok } } }));
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("test_M2_D3_duplicate_keys_are_still_refused_with_a_place", () => {
    const yaml =
      "openapi: 3.0.0\ninfo: {title: t, version: '1'}\npaths: {}\npaths: {}\n";
    try {
      parseOpenApi(yaml);
      throw new Error("expected a rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect(JSON.stringify((e as AppError).issues)).toMatch(/line 4/);
    }
  });

  test("test_M2_D3_many_operations_sharing_a_big_schema_hit_the_total_limit", () => {
    const big: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) big[`p${i}`] = { type: "string" };
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 3000; i++) {
      paths[`/p${i}`] = {
        post: {
          ...ok,
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Big" },
              },
            },
          },
        },
      };
    }
    const started = Date.now();
    expect(() =>
      run(
        spec({
          components: { schemas: { Big: { type: "object", properties: big } } },
          paths,
        }),
      ),
    ).toThrow(/too large to expand|took too long/);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  test("test_M2_D4_nullable_is_kept_next_to_allOf_and_with_no_type", () => {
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
                    properties: {
                      a: { nullable: true, allOf: [{ type: "string" }] },
                      b: { nullable: true },
                      c: { nullable: true, type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const body = props(doc)["body"]!["properties"] as Record<
      string,
      Record<string, unknown>
    >;
    expect(body["a"]!["anyOf"]).toEqual([
      { allOf: [{ type: "string" }] },
      { type: "null" },
    ]);
    expect(body["b"]!["anyOf"]).toBeDefined();
    expect(body["c"]!["type"]).toEqual(["string", "null"]);
  });

  test("test_M2_D4_required_next_to_a_ref_adds_to_the_targets_required", () => {
    const doc = spec({
      components: {
        schemas: {
          P: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" }, extra: { type: "string" } },
          },
        },
      },
      paths: {
        "/a": {
          post: {
            ...ok,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/P",
                    required: ["extra"],
                  },
                },
              },
            },
          },
        },
      },
    });
    const body = props(doc)["body"]!;
    expect([...(body["required"] as string[])].sort()).toEqual([
      "extra",
      "name",
    ]);
  });

  test("test_M2_D4_a_ref_key_inside_a_literal_is_left_alone", () => {
    const doc = spec({
      paths: {
        "/a": {
          get: {
            ...ok,
            parameters: [
              {
                name: "q",
                in: "query",
                schema: {
                  type: "object",
                  default: { $ref: "#/components/schemas/Nope" },
                  example: { $ref: "#/definitions/Pet" },
                },
              },
            ],
          },
        },
      },
    });
    const q = props(doc)["q"]!;
    expect(q["default"]).toEqual({ $ref: "#/components/schemas/Nope" });
  });

  test("test_M2_D3_a_ref_to_a_named_anchor_skips_the_operation", () => {
    const doc = spec({
      paths: {
        "/a": {
          get: {
            ...ok,
            parameters: [{ name: "q", in: "query", schema: { $ref: "#node" } }],
          },
        },
        "/b": { get: ok },
      },
    });
    const report = run(doc);
    expect(report.definitions).toHaveLength(1);
    expect(report.skipped[0]!.reason).toMatch(/anchor/);
  });
});
