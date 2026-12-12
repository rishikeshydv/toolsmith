import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";

const SPEC = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "t", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/things/{id}": {
      get: {
        operationId: "get_thing",
        summary: "Get one thing by its id",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
  },
});

describe("M2 the parser's limit is on CPU time", () => {
  test("test_M2_a_slow_wall_clock_does_not_make_a_normal_spec_too_long", () => {
    // A busy machine makes the clock on the wall jump ahead while the parser
    // works. A small spec must still be accepted: it used almost no CPU.
    const real = Date.now;
    let t = real.call(Date);
    Date.now = () => (t += 10_000);
    try {
      const parsed = parseOpenApi(SPEC);
      expect(parsed.definitions.map((d) => d.name)).toEqual(["get_thing"]);
    } finally {
      Date.now = real;
    }
  });
});
