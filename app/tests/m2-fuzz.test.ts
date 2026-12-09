import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { AppError } from "../src/server/errors";
import { parseOpenApi } from "../src/server/importers/openapi";
import { toolDefinitionSchema } from "../src/shared/tool-definition";

/**
 * Throws thousands of damaged specs at the importer. Whatever the input, it
 * must either return a report in which everything is accounted for, or
 * refuse with a clear 400. It must never crash, and what it returns must
 * survive being written down as JSON unchanged.
 */

// A small seeded random generator, so a failure can be reproduced.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const FIXTURES = path.resolve(process.cwd(), "../fixtures/openapi");
const base = (file: string) =>
  parse(readFileSync(path.join(FIXTURES, file), "utf8")) as Record<
    string,
    unknown
  >;

// Values that tend to break things.
const NASTY: unknown[] = [
  null,
  true,
  false,
  0,
  -1,
  1.5,
  2 ** 53 + 2,
  "",
  " ",
  "x",
  "{x}",
  "{}",
  "/",
  "a/b",
  "constructor",
  "__proto__",
  "prototype",
  "toString",
  "hasOwnProperty",
  "\u0000",
  "a\ud800b",
  "\udc80",
  "👋",
  "é",
  "A".repeat(5000),
  "#/",
  "#/paths",
  "#/components/schemas/Nope",
  "other.yaml#/x",
  "http://x/y",
  "../../etc/passwd",
  [],
  [null],
  [[]],
  {},
  { $ref: "#/paths" },
  { $ref: "#/components/schemas/Pet" },
  { $ref: 5 },
  { type: "object", properties: { constructor: { type: "string" } } },
  { type: "string", pattern: "(" },
  { type: ["a"] },
  { type: 5 },
  { content: {} },
  { content: { "application/json": {} } },
  { content: { "application/json": { schema: null } } },
  { name: "q", in: "query" },
  { name: 5, in: "query" },
  { name: "x", in: "cookie" },
  { name: "x", in: "path", schema: { $ref: "#/nowhere" } },
];

function randomPaths(
  node: unknown,
  at: (string | number)[] = [],
  out: (string | number)[][] = [],
) {
  out.push(at);
  if (Array.isArray(node))
    node.forEach((v, i) => randomPaths(v, [...at, i], out));
  else if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node)) randomPaths(v, [...at, k], out);
  }
  return out;
}

type Container = Record<string | number, unknown>;

function setAt(root: unknown, at: (string | number)[], value: unknown) {
  if (at.length === 0) return value;
  let node = root as Container;
  for (const key of at.slice(0, -1)) node = node[key] as Container;
  const last = at[at.length - 1]!;
  if (value === undefined) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else node[last] = value;
  return root;
}

function check(text: string, label: string) {
  let report;
  try {
    report = parseOpenApi(text);
  } catch (e) {
    if (e instanceof AppError && e.status === 400 && e.issues.length > 0)
      return "refused";
    throw new Error(
      `${label}: unexpected failure: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`,
    );
  }
  for (const def of report.definitions) {
    expect(
      toolDefinitionSchema.safeParse(def).success,
      `${label}: invalid definition ${def.name}`,
    ).toBe(true);
    // Nothing may change when written down and read back (no NaN, undefined, lost keys).
    expect(
      JSON.parse(JSON.stringify(def)),
      `${label}: ${def.name} does not survive JSON`,
    ).toEqual(def);
  }
  const names = report.definitions.map((d) => d.name);
  expect(new Set(names).size, `${label}: duplicate tool names`).toBe(
    names.length,
  );
  for (const s of report.skipped) {
    expect(
      s.item.length + s.reason.length,
      `${label}: empty skip`,
    ).toBeGreaterThan(2);
  }
  return "imported";
}

describe("M2 fuzz: damaged specs never crash the importer", () => {
  for (const [file, seed] of [
    ["petstore.yaml", 1],
    ["petstore-expanded.yaml", 2],
    ["uspto.yaml", 3],
    ["api-with-examples.yaml", 4],
  ] as const) {
    test(`test_M2_D3_fuzz_${file}`, () => {
      const random = rng(seed);
      let refused = 0;
      let imported = 0;
      for (let i = 0; i < 600; i++) {
        const doc = structuredClone(base(file));
        const mutations = 1 + Math.floor(random() * 3);
        for (let m = 0; m < mutations; m++) {
          const paths = randomPaths(doc);
          const at = paths[Math.floor(random() * paths.length)]!;
          const pick = random();
          const value =
            pick < 0.1
              ? undefined
              : structuredClone(NASTY[Math.floor(random() * NASTY.length)]);
          if (at.length === 0) continue; // keep the document an object
          setAt(doc, at, value);
        }
        // A "__proto__" key must be written as text, as a real file would have it.
        const text = JSON.stringify(doc);
        const outcome = check(text, `${file} #${i}`);
        if (outcome === "refused") refused += 1;
        else imported += 1;
      }
      // The fuzzing really exercised both outcomes.
      expect(refused).toBeGreaterThan(20);
      expect(imported).toBeGreaterThan(20);
    });
  }

  test("test_M2_D3_fuzz_random_yaml_text_never_crashes", () => {
    const random = rng(99);
    const pieces = [
      "openapi: 3.0.0",
      "paths:",
      "  /a:",
      "    get:",
      "      responses: {}",
      "info: {title: t}",
      "&a",
      "*a",
      "!!str 1",
      ".inf",
      "-.inf",
      ".nan",
      "1e400",
      "0x7fffffffffffffff",
      "? complex",
      ": value",
      "- item",
      "- - nested",
      "'unterminated",
      '"\\ud800"',
      '"\\u0000"',
      "key: |\n  block",
      "<<: *a",
      "---",
      "...",
      "\t",
      "  /b: {get: {}}",
      "x-ext: 1",
      "components:",
      "  schemas:",
      "    A: {type: object}",
      "      $ref: '#/components/schemas/A'",
    ];
    for (let i = 0; i < 1500; i++) {
      const lines = Array.from(
        { length: 1 + Math.floor(random() * 10) },
        () => pieces[Math.floor(random() * pieces.length)]!,
      );
      check(lines.join("\n"), `yaml #${i}`);
    }
  });
});
