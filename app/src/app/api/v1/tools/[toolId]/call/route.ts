import { callTool } from "@/server/execution/call";
import { handle } from "@/server/rest";

/**
 * Runs the tool once with the given arguments and returns the upstream's
 * answer. Credentials come from the vault and never appear in the reply.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, ({ db, caller, body }) =>
    callTool(db, caller, toolId, body),
  );
}
