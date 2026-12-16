import { z } from "zod";
import { AppError } from "@/server/errors";
import { analyzePython } from "@/server/importers/python";
import { handle } from "@/server/rest";
import { getServer } from "@/server/services";
import { importWithSuggestions } from "@/server/suggestions-service";

const bodySchema = z.object({
  files: z
    .array(z.object({ path: z.string(), content: z.string() }))
    .min(1, "send at least one file")
    .max(200, "at most 200 files per import"),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    async ({ db, caller, body }) => {
      // Membership is checked first, so strangers cannot trigger an analysis.
      const server = await getServer(db, caller, serverId);
      const parsed = bodySchema.safeParse(body);
      if (!parsed.success) {
        throw new AppError(
          400,
          "invalid_input",
          'send {"files": [{"path": "utils.py", "content": "..."}]}',
          parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        );
      }
      const analysis = await analyzePython(
        { files: parsed.data.files },
        caller.userId,
        (server.requirements as string[] | null) ?? [],
      );
      return importWithSuggestions(db, caller, serverId, analysis);
    },
    200,
    { importer: true },
  );
}
