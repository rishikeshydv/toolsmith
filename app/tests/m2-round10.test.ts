import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";
import { parseOpenApiIsolated } from "../src/server/importers/openapi-isolated";

/** Fixes after the tenth M2 verification. */

const ok = { responses: { "200": { description: "ok" } } };
const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

describe("M2 verification round 10", () => {
  test("test_M2_D4_every_skipped_item_is_counted_after_the_list_is_trimmed", () => {
    for (const operations of [5010, 10_004, 15_000]) {
      const paths: Record<string, unknown> = {};
      for (let i = 0; i < operations; i++) {
        paths[`/p${i}`] = { GET: ok };
      }
      const report = run({
        openapi: "3.0.0",
        info: { title: "t", version: "1" },
        paths,
      });
      const last = report.skipped.at(-1)!;
      // Each path has one skipped upper-case "GET" and no definition.
      expect(last.reason).toMatch(/more skipped items/);
      const counted =
        report.skipped.length -
        1 +
        Number(/and (\d+) more/.exec(last.reason)![1]);
      expect(counted).toBe(operations);
    }
  }, 60_000);

  test("test_M2_D3_a_deeply_nested_schema_does_not_refuse_the_whole_spec_in_the_process", async () => {
    let nested: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 100; i++) nested = { type: "array", items: nested };
    const doc = {
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      paths: {
        "/deep": {
          post: {
            ...ok,
            requestBody: {
              content: { "application/json": { schema: nested } },
            },
          },
        },
        "/plain": { get: ok },
      },
    };
    const inProcess = run(doc);
    const isolated = await parseOpenApiIsolated(JSON.stringify(doc), "deep");
    expect(isolated.definitions.map((d) => d.name)).toEqual(
      inProcess.definitions.map((d) => d.name),
    );
  }, 30_000);

  test("test_M2_D3_the_import_child_starts_although_its_source_is_far_over_128_kb", async () => {
    const report = await parseOpenApiIsolated(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "t", version: "1" },
        paths: { "/a": { get: ok } },
      }),
      "start",
    );
    expect(report.definitions).toHaveLength(1);
  });
});
