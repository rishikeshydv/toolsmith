import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseOpenApi } from "../src/server/importers/openapi";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../src/shared/tool-definition";
import {
  blankForm,
  blankInput,
  fromForm,
  pathPlaceholders,
  toForm,
} from "../src/shared/tool-form";

const FIXTURES = path.resolve(process.cwd(), "../fixtures/openapi");

/** `required` is a set, so its order is not meaningful. */
function normalised(def: ToolDefinition) {
  const copy = structuredClone(def);
  const req = copy.inputSchema["required"];
  if (Array.isArray(req)) copy.inputSchema["required"] = [...req].sort();
  return copy;
}

describe("M3-D1 the form never changes what the user did not touch", () => {
  const allTools = readdirSync(FIXTURES)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((f) =>
      parseOpenApi(
        readFileSync(path.join(FIXTURES, f), "utf8"),
      ).definitions.map((d) => [`${f}:${d.name}`, d] as const),
    );

  test("fixtures give a real set of tools to try", () => {
    expect(allTools.length).toBeGreaterThanOrEqual(10);
  });

  test.each(allTools)(
    "test_M3_D1_form_round_trip_is_lossless: %s",
    (_label, def) => {
      const rebuilt = toolDefinitionSchema.parse(fromForm(toForm(def)));
      expect(normalised(rebuilt)).toEqual(normalised(def));
    },
  );

  test("test_M3_D1_python_tools_keep_their_source_through_the_form", () => {
    const def = toolDefinitionSchema.parse({
      name: "add",
      description: "Add two numbers together, returning the sum.",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "integer", description: "First." },
          y: { type: "integer" },
        },
        required: ["x", "y"],
      },
      executionType: "python",
      authRef: null,
      source: { kind: "python", file: "math.py", function: "add" },
    });
    const form = toForm(def);
    expect(form.inputs.every((i) => i.location === "none")).toBe(true);
    expect(toolDefinitionSchema.parse(fromForm(form))).toEqual(def);
  });

  test("test_M3_D1_complex_input_schemas_survive_unedited", () => {
    const def = toolDefinitionSchema.parse({
      name: "search_items",
      description: "Search for items with a rich filter object.",
      inputSchema: {
        type: "object",
        properties: {
          filter: {
            description: "A filter.",
            anyOf: [
              { type: "string" },
              { type: "object", properties: { tag: { type: "string" } } },
            ],
          },
        },
      },
      executionType: "rest",
      authRef: null,
    });
    const form = toForm(def);
    expect(form.inputs[0]!.type).toBe("custom");
    expect(toolDefinitionSchema.parse(fromForm(form)).inputSchema).toEqual(
      def.inputSchema,
    );
  });
});

describe("M3-D1 building a tool from blank fields", () => {
  test("test_M3_D1_a_blank_form_becomes_a_valid_rest_tool_without_writing_json", () => {
    const form = blankForm();
    form.name = "get_order";
    form.description =
      "Fetch one order by its id, with its status and line items.";
    form.serverUrl = "https://api.example.com/v1";
    form.path = "/orders/{orderId}";
    form.authRef = "secret:orders-key";

    for (const placeholder of pathPlaceholders(form.path)) {
      const row = blankInput("path");
      row.name = placeholder;
      row.description = "The order's id.";
      form.inputs.push(row);
    }
    const limit = blankInput("query");
    limit.name = "limit";
    limit.type = "integer";
    limit.description = "How many line items to return.";
    form.inputs.push(limit);

    const def = toolDefinitionSchema.parse(fromForm(form));
    expect(def.inputSchema).toEqual({
      type: "object",
      properties: {
        orderId: { type: "string", description: "The order's id." },
        limit: {
          type: "integer",
          description: "How many line items to return.",
        },
      },
      required: ["orderId"], // a path input is always required
    });
    expect(def.source).toEqual({
      kind: "rest",
      method: "get",
      path: "/orders/{orderId}",
      serverUrl: "https://api.example.com/v1",
      parameters: [
        { name: "orderId", in: "path" },
        { name: "limit", in: "query" },
      ],
      bodyProperty: null,
      bodyContentType: null,
    });
    expect(def.authRef).toBe("secret:orders-key");
  });

  test("test_M3_D1_a_body_input_sets_the_body_fields", () => {
    const form = blankForm();
    form.name = "make_order";
    form.description =
      "Create an order from a list of items and a customer id.";
    form.method = "post";
    form.serverUrl = "https://api.example.com";
    form.path = "/orders";
    const body = blankInput("body");
    body.name = "order";
    body.type = "object";
    body.required = true;
    form.inputs.push(body);
    const def = toolDefinitionSchema.parse(fromForm(form));
    expect(def.source).toMatchObject({
      method: "post",
      bodyProperty: "order",
      bodyContentType: "application/json",
    });
    expect(def.inputSchema["required"]).toEqual(["order"]);
  });

  test("test_M3_D1_changing_an_inputs_type_resets_type_specific_keys_but_keeps_the_rest", () => {
    const def = toolDefinitionSchema.parse({
      name: "f_tool",
      description: "A tool used for this particular test case.",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "string", enum: ["a", "b"], description: "d" },
        },
      },
      executionType: "rest",
      authRef: null,
    });
    const form = toForm(def);
    form.inputs[0]!.type = "array";
    const rebuilt = toolDefinitionSchema.parse(fromForm(form));
    expect(rebuilt.inputSchema["properties"]).toEqual({
      x: {
        type: "array",
        items: { type: "string" },
        enum: ["a", "b"],
        description: "d",
      },
    });
  });

  test("test_M3_D1_rows_without_a_name_are_ignored_and_names_are_trimmed", () => {
    const form = blankForm();
    form.name = "  spaced_name  ";
    form.description = "  A description with edge spaces for the test.  ";
    form.serverUrl = "  https://api.example.com  ";
    form.inputs.push(blankInput("query"));
    const named = blankInput("query");
    named.name = "  q  ";
    form.inputs.push(named);
    const def = toolDefinitionSchema.parse(fromForm(form));
    expect(def.name).toBe("spaced_name");
    expect(Object.keys(def.inputSchema["properties"] as object)).toEqual(["q"]);
    expect(def.source).toMatchObject({ serverUrl: "https://api.example.com" });
  });

  test("test_M3_D1_pathPlaceholders_finds_every_placeholder", () => {
    expect(pathPlaceholders("/orders/{orderId}/items/{itemId}")).toEqual([
      "orderId",
      "itemId",
    ]);
    expect(pathPlaceholders("/plain")).toEqual([]);
  });
});
