import { handle } from "@/server/rest";
import { createSecret, listSecrets } from "@/server/secrets-service";

type Params = { params: Promise<{ workspaceId: string }> };

/** Names, types and usage only. No endpoint ever returns a secret's value. */
export async function GET(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(request, ({ db, caller }) =>
    listSecrets(db, caller, workspaceId),
  );
}

/**
 * Body: {"name": "github", "secret": {"type": "bearer", "token": "..."}}.
 * Types: apiKey (name, in: header|query, value), bearer (token), basic (username, password).
 */
export async function POST(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(
    request,
    ({ db, caller, body }) => createSecret(db, caller, workspaceId, body),
    201,
  );
}
