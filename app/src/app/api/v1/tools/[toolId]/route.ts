import { AppError } from "@/server/errors";
import { handle, withWarnings } from "@/server/rest";
import { getTool, removeTool, updateTool } from "@/server/services";

type Params = { params: Promise<{ toolId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { toolId } = await params;
  return handle(request, async ({ db, caller }) => {
    const raw = new URL(request.url).searchParams.get("version");
    const version = raw === null ? undefined : Number(raw);
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new AppError(
        400,
        "invalid_input",
        "version must be a positive integer",
      );
    }
    return withWarnings(await getTool(db, caller, toolId, version));
  });
}

export async function PUT(request: Request, { params }: Params) {
  const { toolId } = await params;
  return handle(request, async ({ db, caller, body }) =>
    withWarnings(await updateTool(db, caller, toolId, body)),
  );
}

/** Removes the tool from its server. It keeps its history and can be restored. */
export async function DELETE(request: Request, { params }: Params) {
  const { toolId } = await params;
  return handle(request, ({ db, caller }) => removeTool(db, caller, toolId));
}
