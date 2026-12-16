import { expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

// A spec with many unused component schemas must cost time in proportion to
// its size. The test used to assert an absolute time (under 5 seconds for
// 80,000 schemas), but the importer refuses a spec that needs more than 5
// seconds of CPU time, and a shared CI runner is several times slower than a
// developer machine, so a fixed size either proves nothing on a fast machine
// or hits that limit on a slow one. Comparing two sizes on the same machine
// does not depend on how fast it is: linear work takes about 4 times as long
// for 4 times the schemas, quadratic work about 16 times.

function specWithSchemas(count: number): string {
  const schemas: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    schemas[`S${i}`] = {
      type: "object",
      properties: { a: { type: "string" } },
    };
  }
  return JSON.stringify({
    openapi: "3.0.0",
    info: { title: "t", version: "1" },
    components: { schemas },
    paths: { "/a": { get: { responses: { "200": { description: "ok" } } } } },
  });
}

function timeToParse(count: number): number {
  const text = specWithSchemas(count);
  const started = performance.now();
  parseOpenApi(text);
  return performance.now() - started;
}

test("test_M2_D3_many_unused_component_schemas_are_fast", () => {
  const small = 10_000;
  const large = 40_000;
  timeToParse(small); // warm up the parser before measuring
  const tookSmall = timeToParse(small);
  const tookLarge = timeToParse(large);
  console.log(
    `${small} schemas took ${tookSmall.toFixed(0)} ms, ${large} took ${tookLarge.toFixed(0)} ms`,
  );
  // Both parses finished (neither hit the importer's CPU limit). Four times
  // the schemas must not cost much more than four times the time: allow up to
  // 8 times, which still separates linear (4) from quadratic (16).
  expect(tookLarge).toBeLessThan(Math.max(tookSmall, 50) * 8);
});
