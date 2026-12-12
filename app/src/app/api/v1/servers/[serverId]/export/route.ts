import { callerFrom, getEnv } from "@/server/context";
import { AppError } from "@/server/errors";
import { buildExport, zipProject } from "@/server/export/build-export";

/** Downloads the server as a ready-to-run Node.js MCP project (a zip). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  try {
    const { serverId } = await params;
    const caller = await callerFrom(request.headers);
    const { db } = await getEnv();
    const project = await buildExport(db, caller, serverId);
    return new Response(zipProject(project) as BodyInit, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${project.slug}.zip"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (e instanceof AppError) {
      return Response.json(e.toJSON(), { status: e.status });
    }
    console.error(e);
    return Response.json(
      { error: { code: "internal", message: "internal error", issues: [] } },
      { status: 500 },
    );
  }
}
