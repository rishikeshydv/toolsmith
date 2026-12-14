import { handle } from "@/server/rest";
import {
  getWorkspaceSettings,
  updateWorkspaceSettings,
} from "@/server/suggestions-service";

type Params = { params: Promise<{ workspaceId: string }> };

/** The workspace's settings. Today: `suggestionsEnabled` (off by default). */
export async function GET(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(request, ({ db, caller }) =>
    getWorkspaceSettings(db, caller, workspaceId),
  );
}

/** Body: {"suggestionsEnabled": true}. Turning it on lets imports send skipped Python functions to a model. */
export async function PUT(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(request, ({ db, caller, body }) =>
    updateWorkspaceSettings(db, caller, workspaceId, body),
  );
}
