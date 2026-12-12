import { z } from "zod";
import { AppError } from "@/server/errors";
import { parseOpenApiIsolated } from "@/server/importers/openapi-isolated";
import { handle } from "@/server/rest";
import { getServer, importTools } from "@/server/services";

const MAX_SPEC_CHARS = 5_000_000;

const bodySchema = z.object({
  /** The spec as text: JSON or YAML. */
  content: z.string().min(1, "content is required"),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    async ({ db, caller, body }) => {
      // Membership is checked first, so strangers cannot make the server parse specs.
      await getServer(db, caller, serverId);
      const parsed = bodySchema.safeParse(body);
      if (!parsed.success) {
        throw new AppError(
          400,
          "invalid_input",
          'send {"content": "<spec text>"}',
          [
            {
              path: "content",
              message: "content (the spec as text) is required",
            },
          ],
        );
      }
      if (parsed.data.content.length > MAX_SPEC_CHARS) {
        throw new AppError(400, "too_large", "the spec is larger than 5 MB");
      }
      // The spec is read in an isolated worker with a time and memory limit.
      const result = await parseOpenApiIsolated(
        parsed.data.content,
        caller.userId,
      );
      return importTools(db, caller, serverId, result);
    },
    200,
    { importer: true },
  );
}
