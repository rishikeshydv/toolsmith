import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { AppError } from "../src/server/errors";
import { parseOpenApi } from "../src/server/importers/openapi";
import { toolDefinitionSchema } from "../src/shared/tool-definition";

const FIXTURES = path.resolve(process.cwd(), "../fixtures/openapi");
const fixtureFiles = readdirSync(FIXTURES).filter((f) =>
  /\.ya?ml$|\.json$/.test(f),
);
const load = (file: string) => readFileSync(path.join(FIXTURES, file), "utf8");

const METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];

/** Counts operations straight from the file, without using the importer. */
function operationsIn(text: string): number {
  const spec = parse(text) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  return Object.values(spec.paths ?? {}).reduce(
    (n, item) => n + METHODS.filter((m) => m in item).length,
    0,
  );
}

function rejection(text: string): AppError {
  try {
    parseOpenApi(text);
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected the import to be rejected");
}

describe("M2-D1 every operation becomes a tool", () => {
  test("fixtures exist", () => {
    expect(fixtureFiles.length).toBeGreaterThanOrEqual(5);
  });

  test.each(fixtureFiles)(
    "test_M2_D1_every_operation_becomes_a_tool %s",
    (file) => {
      const text = load(file);
      const result = parseOpenApi(text);
      // Every operation either became a tool or is listed as skipped; none vanish.
      const skippedOps = result.skipped.filter((s) =>
        /^[A-Z]+ \//.test(s.item),
      ).length;
      expect(result.definitions.length + skippedOps).toBe(operationsIn(text));
      // None of the fixtures should need skipping for operations.
      expect(skippedOps).toBe(0);

      const ajv = new Ajv({ strict: false });
      const names = new Set<string>();
      for (const def of result.definitions) {
        expect(toolDefinitionSchema.safeParse(def).success).toBe(true);
        expect(ajv.validateSchema(def.inputSchema)).toBe(true);
        expect(names.has(def.name)).toBe(false);
        names.add(def.name);
      }
    },
  );

  test("test_M2_D1_petstore_matches_the_source_by_hand", () => {
    const { definitions } = parseOpenApi(load("petstore.yaml"));
    const byName = Object.fromEntries(definitions.map((d) => [d.name, d]));
    expect(Object.keys(byName).sort()).toEqual([
      "createPets",
      "listPets",
      "showPetById",
    ]);

    const list = byName["listPets"]!;
    expect(list.description).toBe("List all pets");
    expect(list.executionType).toBe("rest");
    expect(list.inputSchema).toEqual({
      type: "object",
      properties: {
        limit: {
          type: "integer",
          maximum: 100,
          format: "int32",
          description: "How many items to return at one time (max 100)",
        },
      },
    });
    expect(list.source).toMatchObject({
      kind: "openapi",
      method: "get",
      path: "/pets",
      serverUrl: "http://petstore.swagger.io/v1",
      parameters: [{ name: "limit", in: "query" }],
      bodyProperty: null,
    });

    const show = byName["showPetById"]!;
    expect(show.inputSchema).toMatchObject({
      type: "object",
      properties: { petId: { type: "string" } },
      required: ["petId"],
    });
    expect(show.source).toMatchObject({
      path: "/pets/{petId}",
      parameters: [{ name: "petId", in: "path" }],
    });

    // createPets has a required JSON body that is a $ref to the Pet schema.
    const create = byName["createPets"]!;
    expect(create.source).toMatchObject({
      method: "post",
      bodyProperty: "body",
      bodyContentType: "application/json",
    });
    expect(create.inputSchema).toMatchObject({
      required: ["body"],
      properties: {
        body: {
          type: "object",
          required: ["id", "name"],
          properties: { name: { type: "string" } },
        },
      },
    });
  });

  test("test_M2_D1_request_bodies_and_refs_are_inlined", () => {
    const { definitions } = parseOpenApi(load("petstore-expanded.yaml"));
    const add = definitions.find((d) => d.name === "addPet")!;
    expect(add.source).toMatchObject({
      kind: "openapi",
      bodyProperty: "body",
      bodyContentType: "application/json",
    });
    const body = (
      add.inputSchema as { properties: { body: Record<string, unknown> } }
    ).properties.body;
    expect(JSON.stringify(body)).not.toContain("$ref");
    expect(body["required"]).toContain("name");
    expect((add.inputSchema as { required?: string[] }).required).toEqual([
      "body",
    ]);
  });

  test("test_M2_D1_form_bodies_and_server_variables", () => {
    const { definitions } = parseOpenApi(load("uspto.yaml"));
    const search = definitions.find(
      (d) => d.source?.kind === "openapi" && d.source.method === "post",
    )!;
    expect(search.source).toMatchObject({
      bodyContentType: "application/x-www-form-urlencoded",
      serverUrl: "https://developer.uspto.gov/ds-api",
    });
  });
});

describe("M2-D4 skipped items carry reasons", () => {
  test("test_M2_D4_webhooks_are_skipped_with_a_reason", () => {
    const result = parseOpenApi(load("webhook-example.yaml"));
    expect(result.definitions).toEqual([]);
    expect(result.skipped.length).toBeGreaterThan(0);
    for (const s of result.skipped) {
      expect(s.item.length).toBeGreaterThan(0);
      expect(s.reason.length).toBeGreaterThan(0);
    }
  });

  test("test_M2_D4_external_ref_skips_only_that_operation", () => {
    const spec = `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /ok:
    get: {operationId: ok, responses: {"200": {description: fine}}}
  /bad:
    post:
      operationId: bad
      requestBody:
        content:
          application/json:
            schema: {$ref: "other.yaml#/Thing"}
      responses: {"200": {description: x}}
`;
    const r = parseOpenApi(spec);
    expect(r.definitions.map((d) => d.name)).toEqual(["ok"]);
    expect(r.skipped).toEqual([
      { item: "POST /bad", reason: expect.stringContaining("external $ref") },
    ]);
  });

  test("test_M2_D4_recursive_schemas_are_cut_and_reported", () => {
    const spec = `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /tree:
    post:
      operationId: addNode
      requestBody:
        content:
          application/json:
            schema: {$ref: "#/components/schemas/Node"}
      responses: {"200": {description: x}}
components:
  schemas:
    Node:
      type: object
      properties:
        child: {$ref: "#/components/schemas/Node"}
`;
    const r = parseOpenApi(spec);
    expect(r.definitions).toHaveLength(1);
    expect(r.warnings.join(" ")).toContain("recursive schema");
  });

  test("test_M2_D4_duplicate_operation_ids_are_renamed_not_dropped", () => {
    const spec = `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /a: {get: {operationId: same, responses: {"200": {description: x}}}}
  /b: {get: {operationId: same, responses: {"200": {description: x}}}}
`;
    const r = parseOpenApi(spec);
    expect(r.definitions.map((d) => d.name)).toEqual(["same", "same_2"]);
    expect(r.warnings.join(" ")).toContain("renamed");
  });
});

describe("M2-D1 long names", () => {
  const prefix =
    "PostTestHelpersIssuingPersonalizationDesignsPersonalizationDesign";
  const spec = (idA: string, idB: string) => `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /a: {post: {operationId: ${idA}, responses: {"200": {description: x}}}}
  /b: {post: {operationId: ${idB}, responses: {"200": {description: x}}}}
`;

  test("test_M2_D1_long_ids_sharing_a_prefix_stay_distinct_and_valid", () => {
    expect(prefix.length).toBeGreaterThan(64);
    const first = parseOpenApi(spec(`${prefix}Deactivate`, `${prefix}Reject`));
    expect(first.skipped).toEqual([]);
    const names = first.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(2);
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(64);
      expect(n).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
    }
    // The same spec always gives the same names, so re-imports line up.
    const again = parseOpenApi(spec(`${prefix}Deactivate`, `${prefix}Reject`));
    expect(again.definitions.map((d) => d.name)).toEqual(names);
  });

  test("test_M2_D1_duplicate_long_ids_still_fit_in_64_characters", () => {
    const same = `${prefix}Same`;
    const r = parseOpenApi(spec(same, same));
    expect(r.skipped).toEqual([]);
    const names = r.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(2);
    expect(names.every((n) => n.length <= 64)).toBe(true);
  });
});

describe("M2-D3 invalid specs fail with a location", () => {
  test("test_M2_D3_broken_yaml_reports_line_and_column", () => {
    const err = rejection("openapi: 3.0.0\npaths:\n  /a:\n   get: [unclosed\n");
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_source");
    expect(err.issues[0]!.path).toMatch(/^line \d+, column \d+$/);
  });

  test("test_M2_D3_broken_json_reports_line_and_column", () => {
    const err = rejection('{\n  "openapi": "3.0.0",\n  "paths": {,}\n}');
    expect(err.issues[0]!.path).toMatch(/^line \d+/);
  });

  test("test_M2_D3_swagger_2_is_refused_clearly", () => {
    const err = rejection(
      "swagger: '2.0'\ninfo: {title: t, version: '1'}\npaths: {}\n",
    );
    expect(err.issues[0]!.path).toBe("swagger");
    expect(err.message).toContain("Swagger 2.0");
  });

  test.each([
    ["not a spec at all", "just some words", "document"],
    ["missing version", "info: {title: t}\npaths: {}\n", "openapi"],
    ["no paths", "openapi: 3.0.0\ninfo: {title: t, version: '1'}\n", "paths"],
    ["paths is a list", "openapi: 3.0.0\npaths: [1]\n", "paths"],
    [
      "path without a slash",
      "openapi: 3.0.0\npaths:\n  pets: {}\n",
      "paths.pets",
    ],
    [
      "operation is not a mapping",
      "openapi: 3.0.0\npaths:\n  /a:\n    get: 5\n",
      "paths./a.get",
    ],
  ])("test_M2_D3_rejects_%s", (_label, text, where) => {
    expect(rejection(text).issues[0]!.path).toBe(where);
  });
});
