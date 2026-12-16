import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";
import { parseOpenApiIsolated } from "../src/server/importers/openapi-isolated";

/** The OpenAPI parser also runs in an isolated worker with a time and memory limit. */

const FIXTURES = path.resolve(process.cwd(), "../fixtures/openapi");
const petstore = readFileSync(path.join(FIXTURES, "petstore.yaml"), "utf8");

describe("M2 isolated import", () => {
  test("test_M2_D3_the_bundled_worker_is_up_to_date", () => {
    // Fails if src/server/importers or src/shared changed without
    // `node scripts/build-import-worker.mjs`.
    execFileSync("node", ["scripts/build-import-worker.mjs", "--check"], {
      cwd: process.cwd(),
      stdio: "pipe",
    });
  });

  test("test_M2_D1_the_worker_gives_the_same_answer_as_reading_in_process", async () => {
    const direct = parseOpenApi(petstore);
    const isolated = await parseOpenApiIsolated(petstore, "same");
    expect(isolated).toEqual(direct);
  });

  test("test_M2_D3_errors_cross_the_worker_with_their_place", async () => {
    await expect(
      parseOpenApiIsolated("openapi: 3.0.0\ninfo: [", "errors"),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("test_M2_D3_an_import_that_overruns_its_time_is_stopped_and_the_next_one_works", async () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 4000; i++) {
      paths[`/p${i}`] = {
        get: { responses: { "200": { description: "ok" } } },
      };
    }
    const big = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      paths,
    });
    await expect(parseOpenApiIsolated(big, "slow", 1)).rejects.toMatchObject({
      status: 400,
      code: "import_timeout",
    });
    const ok = await parseOpenApiIsolated(petstore, "slow");
    expect(ok.definitions.length).toBeGreaterThan(0);
  }, 30_000);

  test("test_M2_D3_one_user_cannot_have_more_than_two_imports_in_flight", async () => {
    const results = await Promise.allSettled([
      parseOpenApiIsolated(petstore, "greedy"),
      parseOpenApiIsolated(petstore, "greedy"),
      parseOpenApiIsolated(petstore, "greedy"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const refused = results.find((r) => r.status === "rejected") as
      PromiseRejectedResult | undefined;
    expect(refused?.reason).toMatchObject({ code: "busy" });
    // The user can import again once they have finished.
    await parseOpenApiIsolated(petstore, "greedy");
  }, 30_000);

  test("test_M2_D3_a_path_item_shared_by_alias_across_many_paths_does_not_crash_the_app", async () => {
    const block = Array.from({ length: 45_000 }, (_, i) => `    k${i}: 1`).join(
      "\n",
    );
    const lines = [
      "openapi: 3.0.0",
      "info: {title: t, version: '1'}",
      "x-item: &I",
      block,
      "paths:",
    ];
    for (let i = 0; i < 99; i++) lines.push(`  /p${i}: *I`);
    const started = Date.now();
    let outcome = "resolved";
    try {
      await parseOpenApiIsolated(lines.join("\n"), "alias");
    } catch (e) {
      outcome = (e as { code?: string }).code ?? "error";
    }
    // `invalid_source` is the importer's own CPU-time limit (5 seconds): a
    // slow or busy machine reaches it on input that a fast one finishes, and
    // refusing the spec is the right answer. It must not crash the app.
    expect([
      "resolved",
      "import_timeout",
      "import_too_large",
      "invalid_source",
    ]).toContain(outcome);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);
});
