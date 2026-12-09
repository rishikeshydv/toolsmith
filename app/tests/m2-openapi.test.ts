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

const okResponse = `responses: {"200": {description: x}}`;

describe("M2-D3 a spec that is wrong inside fails as a whole", () => {
  const withBody = (ref: string) => `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /good:
    get: {operationId: goodA, ${okResponse}}
  /b:
    post:
      operationId: broken
      requestBody:
        content:
          application/json:
            schema: {$ref: "${ref}"}
      ${okResponse}
`;

  test("test_M2_D3_a_ref_that_points_at_nothing_fails_the_whole_import", () => {
    const err = rejection(withBody("#/components/schemas/DoesNotExist"));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_source");
    expect(err.issues[0]!.path).toBe("paths./b.post");
    expect(err.message).toContain("DoesNotExist");
  });

  test.each([
    ["not a pointer at all"],
    ["#notapointer"],
    ["#/components/%E0%A4%A"],
  ])("test_M2_D3_malformed_ref_%s_fails_the_whole_import", (ref) => {
    const err = rejection(withBody(ref));
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe("paths./b.post");
    // Either way the reference is unusable and the whole import fails.
    expect(err.message).toMatch(/not a valid JSON pointer|points at nothing/);
  });

  test("test_M2_D4_a_ref_to_another_file_is_still_just_a_listed_skip", () => {
    const r = parseOpenApi(withBody("other.yaml#/Thing"));
    expect(r.definitions.map((d) => d.name)).toEqual(["goodA"]);
    expect(r.skipped[0]!.reason).toContain("external $ref");
  });

  test("test_M2_D3_a_yaml_alias_bomb_is_a_400_not_a_crash", () => {
    const lines = ["a: &a [x,x,x,x,x,x,x,x,x]"];
    let previous = "a";
    for (const name of "bcdefghij") {
      lines.push(
        `${name}: &${name} [${Array(9).fill(`*${previous}`).join(",")}]`,
      );
      previous = name;
    }
    const err = rejection(`${lines.join("\n")}\nopenapi: 3.0.0\npaths: {}\n`);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/alias/i);
  });

  test("test_M2_D3_a_nul_character_is_a_400_that_says_where", () => {
    const spec = JSON.stringify({
      openapi: "3.0.0",
      paths: {
        "/a": { get: { description: "bad \u0000 here", responses: {} } },
      },
    });
    const err = rejection(spec);
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe("paths./a.get.description");
    expect(err.message).toContain("NUL");
  });
});

describe("M2-D1 schema details are kept faithfully", () => {
  const specWithBody = (schema: string) => `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /a:
    post:
      operationId: make
      requestBody:
        required: true
        content:
          application/json:
            schema:
${schema}
      ${okResponse}
`;

  test("test_M2_D1_a_property_called_nullable_is_not_mistaken_for_the_keyword", () => {
    const r = parseOpenApi(
      specWithBody(`              type: object
              required: [name, nullable]
              properties:
                name: {type: string}
                nullable: {type: boolean}
                maybe: {type: string, nullable: true}`),
    );
    const body = (
      r.definitions[0]!.inputSchema as {
        properties: {
          body: { properties: Record<string, unknown>; required: string[] };
        };
      }
    ).properties.body;
    expect(Object.keys(body.properties).sort()).toEqual([
      "maybe",
      "name",
      "nullable",
    ]);
    expect(body.required).toEqual(["name", "nullable"]);
    // The real keyword still works.
    expect(body.properties["maybe"]).toEqual({ type: ["string", "null"] });
  });

  test("test_M2_D1_literal_data_such_as_defaults_and_enums_is_left_alone", () => {
    const r = parseOpenApi(
      specWithBody(`              type: object
              properties:
                config:
                  type: object
                  default: {nullable: true, exclusiveMinimum: true}
                kind:
                  type: string
                  enum: [nullable, other]`),
    );
    const props = (
      r.definitions[0]!.inputSchema as {
        properties: {
          body: { properties: Record<string, Record<string, unknown>> };
        };
      }
    ).properties.body.properties;
    expect(props["config"]!["default"]).toEqual({
      nullable: true,
      exclusiveMinimum: true,
    });
    expect(props["kind"]!["enum"]).toEqual(["nullable", "other"]);
  });

  test("test_M2_D1_a_pattern_that_is_not_a_regular_expression_is_skipped_with_a_reason", () => {
    const r = parseOpenApi(
      specWithBody(`              type: object
              properties:
                code: {type: string, pattern: "([unclosed"}`),
    );
    expect(r.definitions).toEqual([]);
    expect(r.skipped[0]!.reason).toMatch(/regular expression/);
  });
});

describe("M2-D4 OpenAPI 3.2 operations are reported, not dropped", () => {
  test("test_M2_D4_query_and_custom_methods_are_listed_as_skipped", () => {
    const r = parseOpenApi(`
openapi: 3.2.0
info: {title: t, version: "1"}
paths:
  /search:
    get: {operationId: getSearch, ${okResponse}}
    query: {operationId: querySearch, ${okResponse}}
    additionalOperations:
      COPY: {operationId: copySearch, ${okResponse}}
`);
    expect(r.definitions.map((d) => d.name)).toEqual(["getSearch"]);
    expect(r.skipped.map((s) => s.item).sort()).toEqual([
      "COPY /search",
      "QUERY /search",
    ]);
    expect(r.skipped.every((s) => s.reason.length > 0)).toBe(true);
  });
});

describe("M2 shared tool rules", () => {
  const base = {
    name: "t",
    description: "A tool that does a thing.",
    inputSchema: { type: "object", properties: {} },
    executionType: "rest",
    authRef: null,
  };
  const issuePaths = (input: unknown) => {
    const r = toolDefinitionSchema.safeParse(input);
    return r.success ? null : r.error.issues.map((i) => i.path.join("."));
  };

  test("test_M2_D3_nul_characters_are_refused_wherever_they_are", () => {
    expect(issuePaths({ ...base, description: "bad \u0000 text" })).toEqual([
      "description",
    ]);
    expect(
      issuePaths({
        ...base,
        inputSchema: {
          type: "object",
          properties: { a: { type: "string", description: "x\u0000" } },
        },
      }),
    ).toEqual(["inputSchema.properties.a.description"]);
  });

  test("test_M2_D1_fixed_length_tuples_are_valid_json_schema", () => {
    const tuple = {
      type: "array",
      prefixItems: [{ type: "integer" }, { type: "string" }],
      minItems: 2,
      maxItems: 2,
    };
    expect(
      issuePaths({
        ...base,
        inputSchema: { type: "object", properties: { pair: tuple } },
      }),
    ).toBeNull();
  });

  test("test_M2_D1_a_schema_that_does_not_compile_is_refused", () => {
    expect(
      issuePaths({
        ...base,
        inputSchema: {
          type: "object",
          properties: { c: { type: "string", pattern: "([unclosed" } },
        },
      }),
    ).toEqual(["inputSchema"]);
  });
});

describe("M2-D3 JavaScript-specific traps are closed", () => {
  const spec = (inner: string) => `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
  /good:
    get: {operationId: goodA, ${okResponse}}
${inner}
`;
  const withRef = (ref: string) =>
    spec(`  /b:
    post:
      operationId: bad
      requestBody:
        content:
          application/json:
            schema: {$ref: "${ref}"}
      ${okResponse}`);

  test.each([
    ["#/components/schemas/constructor"],
    ["#/__proto__"],
    ["#/components/toString"],
    ["#/paths/hasOwnProperty"],
  ])("test_M2_D3_ref_%s_does_not_exist_by_inheritance", (ref) => {
    const err = rejection(withRef(ref));
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe("paths./b.post");
    expect(err.message).toContain("points at nothing");
  });

  test("test_M2_D3_the_reserved_key___proto___is_refused_with_its_place", () => {
    const text = `{"openapi":"3.0.0","paths":{"/a":{"post":{"requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}},"responses":{}}}}}`;
    const err = rejection(text);
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe(
      "paths./a.post.requestBody.content.application/json.schema.properties.__proto__",
    );
  });

  test("test_M2_D3_a_parameter_named___proto___is_refused", () => {
    const err = rejection(
      spec(`  /p:
    get:
      operationId: p
      parameters: [{name: __proto__, in: query, schema: {type: string}}]
      ${okResponse}`),
    );
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe("paths./p.get");
  });

  test.each([
    ["a lone high surrogate", '"a\\ud800b"'],
    ["a lone low surrogate", '"a\\udc80b"'],
  ])(
    "test_M2_D3_%s_in_a_description_is_a_400_that_says_where",
    (_label, literal) => {
      const text = `{"openapi":"3.0.0","paths":{"/z":{"get":{"description":${literal},"responses":{}}}}}`;
      const err = rejection(text);
      expect(err.status).toBe(400);
      expect(err.issues[0]!.path).toBe("paths./z.get.description");
    },
  );

  test("test_M2_D1_a_real_emoji_is_not_mistaken_for_a_lone_surrogate", () => {
    const r = parseOpenApi(
      spec(`  /e:
    get:
      operationId: emoji
      description: "Says hello 👋 to the caller, with a wave."
      ${okResponse}`),
    );
    expect(r.definitions.map((d) => d.name).sort()).toEqual(["emoji", "goodA"]);
  });

  test("test_M2_D3_numbers_json_cannot_hold_are_a_400_that_says_where", () => {
    const err = rejection(
      spec(`  /n:
    post:
      operationId: n
      requestBody:
        content:
          application/json:
            schema: {type: number, maximum: 1e400}
      ${okResponse}`),
    );
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toContain("maximum");
    expect(err.message).toMatch(/infinite|not a number/);
  });

  test("test_M2_D1_huge_integers_are_kept_approximately_and_the_report_says_so", () => {
    const r = parseOpenApi(
      spec(`  /n:
    get:
      operationId: bigint
      parameters: [{name: n, in: query, schema: {type: integer, format: int64, maximum: 9223372036854775807}}]
      ${okResponse}`),
    );
    expect(r.definitions.map((d) => d.name)).toContain("bigint");
    expect(r.warnings.join(" ")).toContain("larger than 2^53");
  });
});

describe("M2-D4 nothing is dropped without being said", () => {
  const spec = (inner: string) => `
openapi: 3.0.0
info: {title: t, version: "1"}
paths:
${inner}
`;

  test("test_M2_D4_wrongly_cased_and_unknown_path_item_keys_are_listed", () => {
    const r = parseOpenApi(
      spec(`  /a:
    GET: {operationId: upper, ${okResponse}}
    Post: {operationId: mixed, ${okResponse}}
    gett: {operationId: typo, ${okResponse}}
    get: {operationId: fine, ${okResponse}}
    x-internal: true`),
    );
    expect(r.definitions.map((d) => d.name)).toEqual(["fine"]);
    const reasons = Object.fromEntries(
      r.skipped.map((s) => [s.item, s.reason]),
    );
    expect(Object.keys(reasons).sort()).toEqual([
      "GET /a",
      "Post /a",
      "gett /a",
    ]);
    expect(reasons["GET /a"]).toContain("lower case");
    expect(reasons["gett /a"]).toContain("not a recognised");
  });

  test("test_M2_D4_a_spec_that_yields_nothing_is_never_silent", () => {
    const r = parseOpenApi(
      spec(`  /a:\n    fetch: {operationId: x, ${okResponse}}`),
    );
    expect(r.definitions).toEqual([]);
    expect(r.skipped.length + r.warnings.length).toBeGreaterThan(0);
  });

  test("test_M2_D4_callbacks_are_listed_like_webhooks", () => {
    const r = parseOpenApi(
      spec(`  /sub:
    post:
      operationId: subscribe
      callbacks:
        onEvent:
          "{$request.body#/url}":
            post: {${okResponse}}
      ${okResponse}`),
    );
    expect(r.definitions.map((d) => d.name)).toEqual(["subscribe"]);
    expect(r.skipped).toEqual([
      {
        item: "callback onEvent of POST /sub",
        reason: expect.stringContaining("callbacks are sent"),
      },
    ]);
  });

  test("test_M2_D3_parameters_that_are_not_a_list_fail_the_import", () => {
    const op = rejection(
      spec(
        `  /a:\n    get:\n      operationId: x\n      parameters: {name: q}\n      ${okResponse}`,
      ),
    );
    expect(op.issues[0]!.path).toBe("paths./a.get");
    const item = rejection(
      spec(
        `  /a:\n    parameters: {name: q}\n    get: {operationId: x, ${okResponse}}`,
      ),
    );
    expect(item.issues[0]!.path).toBe("paths./a.parameters");
  });

  test.each([
    ["no content at all", "requestBody: {description: hi}"],
    ["empty content", "requestBody: {content: {}}"],
    ["a body that is not a mapping", "requestBody: 5"],
  ])("test_M2_D3_a_request_body_with_%s_fails_the_import", (_label, body) => {
    const err = rejection(
      spec(
        `  /a:\n    post:\n      operationId: x\n      ${body}\n      ${okResponse}`,
      ),
    );
    expect(err.status).toBe(400);
    expect(err.issues[0]!.path).toBe("paths./a.post");
    expect(err.message).toContain("content");
  });

  test("test_M2_D1_a_path_variable_with_no_parameter_is_added_and_the_report_says_so", () => {
    const r = parseOpenApi(
      spec(`  /pets/{petId}:\n    get: {operationId: getPet, ${okResponse}}`),
    );
    const tool = r.definitions[0]!;
    expect(tool.inputSchema).toMatchObject({
      properties: { petId: { type: "string" } },
      required: ["petId"],
    });
    expect(tool.source).toMatchObject({
      parameters: [{ name: "petId", in: "path" }],
    });
    expect(r.warnings.join(" ")).toContain(
      "{petId} had no parameter definition",
    );
  });

  test("test_M2_D4_a_required_header_parameter_is_called_out_as_required", () => {
    const r = parseOpenApi(
      spec(`  /h:
    get:
      operationId: needsHeader
      parameters: [{name: X-Api-Version, in: header, required: true, schema: {type: string}}]
      ${okResponse}`),
    );
    const warning = r.warnings.find((w) => w.includes("X-Api-Version"))!;
    expect(warning).toContain("required header parameter");
    expect(warning).toContain("may refuse calls");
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

describe("M2 verification round 3", () => {
  const spec = (extra: Record<string, unknown>) => ({
    openapi: "3.0.0",
    info: { title: "t", version: "1" },
    ...extra,
  });
  const ok = { responses: { "200": { description: "ok" } } };
  const run = (doc: unknown) => parseOpenApi(JSON.stringify(doc));

  test("test_M2_D3_a_very_long_ref_chain_is_skipped_not_a_500", () => {
    const schemas: Record<string, unknown> = {};
    for (let i = 0; i < 7000; i++) {
      schemas[`S${i}`] = { $ref: `#/components/schemas/S${i + 1}` };
    }
    schemas["S7000"] = { type: "string" };
    const report = run(
      spec({
        components: { schemas },
        paths: {
          "/a": {
            get: {
              ...ok,
              parameters: [
                {
                  name: "q",
                  in: "query",
                  schema: { $ref: "#/components/schemas/S0" },
                },
              ],
            },
          },
        },
      }),
    );
    expect(report.definitions).toHaveLength(0);
    expect(report.skipped[0]?.reason).toMatch(/nested too deeply/);
  });

  test("test_M2_D3_a_huge_operation_id_is_quick", () => {
    const id = `a${"_".repeat(300_000)}b`;
    const start = Date.now();
    run(spec({ paths: { "/a": { get: { ...ok, operationId: id } } } }));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  test("test_M2_D4_a_parameter_named_request_body_is_not_overwritten", () => {
    const report = run(
      spec({
        paths: {
          "/a": {
            post: {
              ...ok,
              parameters: [
                { name: "body", in: "query", schema: { type: "integer" } },
                {
                  name: "request_body",
                  in: "query",
                  schema: { type: "boolean" },
                },
              ],
              requestBody: {
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      }),
    );
    const props = report.definitions[0]!.inputSchema["properties"] as Record<
      string,
      { type?: string }
    >;
    expect(props["request_body"]?.type).toBe("boolean");
    expect(props["request_body_2"]?.type).toBe("object");
  });

  test("test_M2_D4_yaml_merge_keys_are_applied", () => {
    const yaml = `openapi: 3.0.0
info: {title: t, version: "1"}
x-common: &common
  parameters:
    - {name: limit, in: query, required: true, schema: {type: integer}}
paths:
  /a:
    get:
      <<: *common
      responses: {"200": {description: ok}}
`;
    const report = parseOpenApi(yaml);
    expect(report.definitions[0]!.inputSchema["required"]).toEqual(["limit"]);
  });

  test("test_M2_D4_a_path_with_no_operations_is_reported", () => {
    const report = run(
      spec({ paths: { "/empty": { summary: "x" }, "/ok": { get: ok } } }),
    );
    expect(report.skipped.map((s) => s.item)).toContain("path /empty");
    expect(run(spec({ paths: {} })).warnings.join(" ")).toMatch(
      /paths is empty/,
    );
  });

  test("test_M2_D4_webhooks_that_are_a_list_are_refused", () => {
    expect(() => run(spec({ paths: {}, webhooks: ["a"] }))).toThrow(/webhooks/);
  });

  test("test_M2_V2_truncation_never_splits_an_emoji", () => {
    const description = `${"a".repeat(1023)}😀${"b".repeat(100)}`;
    const report = run(
      spec({ paths: { "/a": { get: { ...ok, description } } } }),
    );
    expect(report.definitions).toHaveLength(1);
  });
});
