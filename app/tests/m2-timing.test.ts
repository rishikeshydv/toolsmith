import { expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

test("test_M2_D3_many_unused_component_schemas_are_fast", () => {
  const schemas: Record<string, unknown> = {};
  for (let i = 0; i < 80_000; i++) {
    schemas[`S${i}`] = {
      type: "object",
      properties: { a: { type: "string" } },
    };
  }
  const doc = {
    openapi: "3.0.0",
    info: { title: "t", version: "1" },
    components: { schemas },
    paths: { "/a": { get: { responses: { "200": { description: "ok" } } } } },
  };
  const text = JSON.stringify(doc);
  const started = Date.now();
  parseOpenApi(text);
  const took = Date.now() - started;
  console.log(`size ${text.length} took ${took} ms`);
  expect(took).toBeLessThan(5000);
});
