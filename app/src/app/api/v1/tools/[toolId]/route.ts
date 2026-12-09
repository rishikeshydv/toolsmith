import { AppError } from "@/server/errors";
import { handle } from "@/server/rest";
import { getTool, updateTool } from "@/server/services";

type Params = { params: Promise<{ toolId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { toolId } = await params;
  return handle(request, ({ db, caller }) => {
    const raw = new URL(request.url).searchParams.get("version");
    const version = raw === null ? undefined : Number(raw);
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new AppError(
        400,
        "invalid_input",
        "version must be a positive integer",
      );
    }
    return getTool(db, caller, toolId, version);
  });
}

export async function PUT(request: Request, { params }: Params) {
  const { toolId } = await params;
  return handle(request, ({ db, caller, body }) =>
    updateTool(db, caller, toolId, body),
  );
}
