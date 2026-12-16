import { afterEach, describe, expect, test, vi } from "vitest";
import { AppError } from "../src/server/errors";
import { analyzePython } from "../src/server/importers/python";

const definition = {
  name: "restock",
  description: "Add stock.",
  inputSchema: { type: "object", properties: { sku: { type: "string" } } },
  executionType: "python",
  authRef: null,
  source: { kind: "python", file: "inventory.py", function: "restock" },
};
const goodReply = {
  definitions: [definition],
  skipped: [
    { item: "inventory.py::audit_log", reason: "not listed in __all__" },
  ],
  warnings: [],
  files: [{ path: "inventory.py", content: "x = 1\n" }],
};

function reply(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected a rejection");
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["IMPORTER_TOKEN"];
});

const files = { files: [{ path: "inventory.py", content: "x = 1\n" }] };

describe("M2 Python importer client", () => {
  test("test_M2_D2_returns_definitions_skips_and_files", async () => {
    reply(200, goodReply);
    const result = await analyzePython(files);
    expect(result.definitions.map((d) => d.name)).toEqual(["restock"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.files).toEqual(goodReply.files);
  });

  test("test_M2_D3_importer_400_keeps_file_line_and_column", async () => {
    reply(400, {
      error: {
        code: "invalid_source",
        message: "bad.py:1:7: invalid syntax",
        issues: [{ path: "bad.py:1:7", message: "invalid syntax" }],
      },
    });
    const err = await failure(analyzePython(files));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_source");
    expect(err.issues).toEqual([
      { path: "bad.py:1:7", message: "invalid syntax" },
    ]);
  });

  test("test_M2_D3_importer_down_is_a_502_not_a_crash", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const err = await failure(analyzePython(files));
    expect(err.status).toBe(502);
    expect(err.code).toBe("importer_unavailable");
  });

  test.each([
    ["server error", 500, { error: "boom" }],
    ["wrong shape", 200, { definitions: "nope" }],
    [
      "invalid tool rules",
      200,
      { ...goodReply, definitions: [{ ...definition, name: "9 bad name" }] },
    ],
    [
      "secret in authRef",
      200,
      {
        ...goodReply,
        definitions: [{ ...definition, authRef: "sk-live-123" }],
      },
    ],
    [
      "tool pointing at a file that was not returned",
      200,
      {
        ...goodReply,
        definitions: [
          {
            ...definition,
            source: { kind: "python", file: "other.py", function: "restock" },
          },
        ],
      },
    ],
    [
      "tool that is not a python tool",
      200,
      { ...goodReply, definitions: [{ ...definition, source: undefined }] },
    ],
  ])(
    "test_M2_importer_reply_is_not_trusted: %s",
    async (_label, status, body) => {
      reply(status, body);
      const err = await failure(analyzePython(files));
      expect(err.status).toBe(502);
    },
  );

  test("test_M2_sends_the_shared_secret_and_repo_fields", async () => {
    process.env["IMPORTER_TOKEN"] = "s3cret";
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(goodReply)),
    );
    vi.stubGlobal("fetch", fetchMock);
    await analyzePython({ url: "https://github.com/o/r", path: "src" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toMatch(/\/v1\/analyze-repo$/);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer s3cret",
    );
    expect(JSON.parse(init.body as string)).toEqual({
      url: "https://github.com/o/r",
      path: "src",
      requirements: [],
    });
  });

  test("test_M2_D3_one_user_gets_one_python_import_at_a_time", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return new Response(JSON.stringify(goodReply));
      }),
    );
    const first = analyzePython(files, "same-user");
    await expect(analyzePython(files, "same-user")).rejects.toMatchObject({
      code: "busy",
    });
    release();
    await first;
    await expect(analyzePython(files, "same-user")).resolves.toBeDefined();
  });

  test("test_M2_D3_an_upload_with_an_absurd_number_of_functions_is_refused_at_once", async () => {
    const huge = {
      files: [
        {
          path: "big.py",
          content: "def f(x: int): pass\n".repeat(26_000),
        },
      ],
    };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(analyzePython(huge, "big")).rejects.toMatchObject({
      status: 400,
      code: "too_many_functions",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("test_M2_D3_a_python_import_waits_for_a_free_slot_instead_of_being_refused", async () => {
    const releases: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releases.push(() =>
              resolve(new Response(JSON.stringify(goodReply))),
            );
          }),
      ),
    );
    const running = ["u1", "u2", "u3"].map((u) => analyzePython(files, u));
    const fourth = analyzePython(files, "u4"); // waits, is not refused
    await new Promise((r) => setTimeout(r, 50));
    expect(releases).toHaveLength(3);
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 50));
    expect(releases).toHaveLength(3); // the fourth has now started
    for (const release of releases.splice(0)) release();
    await Promise.all([...running, fourth]);
  });
});
