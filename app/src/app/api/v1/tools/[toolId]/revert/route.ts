import { z } from "zod";
import { AppError } from "@/server/errors";
import { handle, withWarnings } from "@/server/rest";
import { revertTool } from "@/server/services";

const bodySchema = z.object({ version: z.number().int().min(1) });

/** Adds a new version whose content equals the chosen earlier one. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, async ({ db, caller, body }) => {
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, "invalid_input", 'send {"version": <number>}', [
        { path: "version", message: "version must be a positive integer" },
      ]);
    }
    return withWarnings(
      await revertTool(db, caller, toolId, parsed.data.version),
    );
  });
}
