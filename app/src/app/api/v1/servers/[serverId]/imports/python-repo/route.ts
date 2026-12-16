import { z } from "zod";
import { AppError } from "@/server/errors";
import { analyzePython } from "@/server/importers/python";
import { handle } from "@/server/rest";
import { getServer } from "@/server/services";
import { importWithSuggestions } from "@/server/suggestions-service";

const bodySchema = z.object({
  /** A public repository, for example https://github.com/owner/repo */
  url: z.string().min(1, "url is required"),
  /** Optional folder inside the repository to read, for example src/ */
  path: z.string().optional(),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    async ({ db, caller, body }) => {
      const server = await getServer(db, caller, serverId);
      const parsed = bodySchema.safeParse(body);
      if (!parsed.success) {
        throw new AppError(
          400,
          "invalid_input",
          'send {"url": "https://github.com/owner/repo"}',
          parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        );
      }
      const analysis = await analyzePython(
        parsed.data,
        caller.userId,
        (server.requirements as string[] | null) ?? [],
      );
      return importWithSuggestions(db, caller, serverId, analysis);
    },
    200,
    { importer: true },
  );
}
