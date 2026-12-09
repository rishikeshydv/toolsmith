import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "@/server/errors";
import { handle } from "@/server/rest";

const createSchema = z.object({ name: z.string().trim().min(1).max(100) });

export function GET(request: Request) {
  return handle(request, async ({ auth }) => {
    const workspaces = await auth.api.listOrganizations({
      headers: request.headers,
    });
    return workspaces.map((w) => ({ id: w.id, name: w.name }));
  });
}

export function POST(request: Request) {
  return handle(
    request,
    async ({ auth, body }) => {
      const parsed = createSchema.safeParse(body);
      if (!parsed.success) {
        throw new AppError(400, "invalid_input", "name is required", [
          { path: "name", message: "name is required" },
        ]);
      }
      const { name } = parsed.data;
      const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomUUID().slice(0, 8)}`;
      const created = await auth.api.createOrganization({
        body: { name, slug },
        headers: request.headers,
      });
      return { id: created!.id, name: created!.name };
    },
    201,
  );
}
