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
