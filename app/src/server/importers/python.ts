import { z } from "zod";
import { toolDefinitionSchema } from "../../shared/tool-definition";
import { AppError } from "../errors";
import type { ParsedImport } from "./report";

export interface PythonFile {
  path: string;
  content: string;
}

export type PythonSource =
  { files: PythonFile[] } | { url: string; path?: string };

/** What the importer service must send back; anything else is treated as a fault. */
const analysisSchema = z.object({
  definitions: z.array(toolDefinitionSchema),
  skipped: z.array(z.object({ item: z.string(), reason: z.string() })),
  warnings: z.array(z.string()),
  files: z.array(z.object({ path: z.string(), content: z.string() })),
});

const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })),
  }),
});

const unavailable = (detail: string) =>
  new AppError(
    502,
    "importer_unavailable",
    `the Python importer could not be reached or gave a bad answer (${detail})`,
  );

/**
 * Sends Python source to the importer service and returns what it found.
 * The service reads the code with `ast` and never runs it. Its answer is
 * checked against the app's own tool rules before anything is saved.
 */
export async function analyzePython(
  source: PythonSource,
): Promise<ParsedImport> {
  const base = process.env["IMPORTER_URL"] ?? "http://localhost:8081";
  const token = process.env["IMPORTER_TOKEN"];
  const [endpoint, payload] =
    "files" in source
      ? ["/v1/analyze", { files: source.files }]
      : ["/v1/analyze-repo", { url: source.url, path: source.path ?? "" }];

  let response: Response;
  try {
    response = await fetch(`${base}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw unavailable(e instanceof Error ? e.message : "network error");
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw unavailable(`status ${response.status}, not JSON`);
  }

  if (response.status === 400) {
    const parsed = errorSchema.safeParse(json);
    if (parsed.success) {
      const { code, message, issues } = parsed.data.error;
      throw new AppError(400, code, message, issues);
    }
  }
  if (!response.ok) throw unavailable(`status ${response.status}`);

  const analysis = analysisSchema.safeParse(json);
  if (!analysis.success) throw unavailable("unexpected response shape");

  const known = new Set(analysis.data.files.map((f) => f.path));
  for (const def of analysis.data.definitions) {
    if (def.source?.kind !== "python" || !known.has(def.source.file)) {
      throw unavailable(`tool ${def.name} does not point at an imported file`);
    }
  }
  return analysis.data;
}
