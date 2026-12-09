import { handle, withWarnings } from "@/server/rest";
import { listWorkspaceTools } from "@/server/services";

/** The library: every active tool in the workspace, with the server it lives on. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  const { workspaceId } = await params;
  return handle(request, async ({ db, caller }) =>
    (await listWorkspaceTools(db, caller, workspaceId)).map(
      ({ server, tool }) => ({ server, tool: withWarnings(tool) }),
    ),
  );
}
