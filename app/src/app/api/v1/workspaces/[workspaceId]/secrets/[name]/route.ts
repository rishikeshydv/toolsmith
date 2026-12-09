import { handle } from "@/server/rest";
import { deleteSecret, rotateSecret } from "@/server/secrets-service";

type Params = { params: Promise<{ workspaceId: string; name: string }> };

/** Replaces the value. Tools keep pointing at the secret by name. */
export async function PUT(request: Request, { params }: Params) {
  const { workspaceId, name } = await params;
  return handle(request, ({ db, caller, body }) =>
    rotateSecret(db, caller, workspaceId, name, body),
  );
}

/** Refused while any tool still points at the secret. */
export async function DELETE(request: Request, { params }: Params) {
  const { workspaceId, name } = await params;
  return handle(request, ({ db, caller }) =>
    deleteSecret(db, caller, workspaceId, name),
  );
}
