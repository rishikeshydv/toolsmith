import { createAuth } from "../src/server/auth";
import { createDb } from "../src/server/db";

/** A fresh in-memory database and auth instance for one test file. */
export async function makeEnv() {
  const db = await createDb();
  const auth = createAuth(db);
  let counter = 0;

  /** Signs up a new user and creates a workspace they belong to. */
  async function signUpWithWorkspace(label: string) {
    counter += 1;
    const signUp = await auth.api.signUpEmail({
      body: {
        name: label,
        email: `${label}-${counter}@example.com`,
        password: "correct-horse-battery",
      },
    });
    const workspace = await auth.api.createOrganization({
      body: {
        name: `${label} team`,
        slug: `${label}-${counter}`,
        userId: signUp.user.id,
      },
    });
    return {
      caller: { userId: signUp.user.id },
      workspaceId: workspace!.id,
    };
  }

  return { db, auth, signUpWithWorkspace };
}

/** Starts the local test API on a free port; call `close()` when done. */
export async function startUpstream() {
  const { createUpstream } = await import("../../scripts/test-upstream.mjs");
  const server = createUpstream();
  // What the API itself saw, to compare with what a trace claims was sent.
  const log: { method: string; url: string; authorization: string | null }[] =
    [];
  server.on("request", (req) => {
    log.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization ?? null,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    log,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A hand-built REST tool pointing at a base URL, in the shape the builder form saves. */
export function restTool(
  baseUrl: string,
  path: string,
  over: Record<string, unknown> = {},
) {
  return {
    name: "call_upstream",
    description: "Calls the test upstream API and returns its JSON answer.",
    inputSchema: { type: "object", properties: {} },
    executionType: "rest",
    authRef: null,
    source: {
      kind: "rest",
      method: "get",
      path,
      serverUrl: baseUrl,
      parameters: [],
      bodyProperty: null,
      bodyContentType: null,
    },
    ...over,
  };
}

export const validTool = {
  name: "get_pet",
  description: "Fetch one pet by its id.",
  inputSchema: {
    type: "object",
    properties: { petId: { type: "integer" } },
    required: ["petId"],
  },
  executionType: "rest",
  authRef: null,
};
