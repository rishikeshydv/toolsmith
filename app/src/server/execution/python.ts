import { z } from "zod";
import { referencedPythonFiles } from "../../shared/python-files";
import type { ToolDefinition } from "../../shared/tool-definition";
import { AppError } from "../errors";
import { validateArguments } from "./rest";

export interface PythonFile {
  path: string;
  content: string;
}

export interface PythonResult {
  ok: boolean;
  /** The value the function returned (when `ok`). */
  result: unknown;
  error: { type: string; message: string; traceback: string } | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  /** Which isolation ran it, for example `seatbelt` or `bubblewrap`. */
  backend: string;
  file: string;
  function: string;
}

const replySchema = z.object({
  ok: z.boolean(),
  result: z.unknown(),
  error: z
    .object({ type: z.string(), message: z.string(), traceback: z.string() })
    .nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  durationMs: z.number(),
  backend: z.string(),
});

const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const unavailable = (detail: string) =>
  new AppError(
    502,
    "sandbox_unavailable",
    `the Python sandbox could not be reached or gave a bad answer (${detail})`,
  );

/** What the sandbox accepts in one call (`MAX_FILES`, `MAX_TOTAL_BYTES` there). */
const SANDBOX_MAX_FILES = 200;
const SANDBOX_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The files to send for one call. Every file of the server when they fit what
 * the sandbox takes (a tool may load any of them, however it names them). A
 * larger server sends only what this tool can load, by the rule the score and
 * the export use; if even that is too much, the call is refused with a clear
 * message.
 */
function filesForSandbox(
  files: PythonFile[],
  def: ToolDefinition,
  ownFile: string,
): PythonFile[] {
  const bytes = (list: PythonFile[]) =>
    list.reduce((total, f) => total + f.content.length, 0);
  if (files.length <= SANDBOX_MAX_FILES && bytes(files) <= SANDBOX_MAX_BYTES) {
    return files;
  }
  const needed = new Set(referencedPythonFiles([def], files));
  needed.add(ownFile);
  const sent = files.filter((f) => needed.has(f.path));
  if (sent.length > SANDBOX_MAX_FILES || bytes(sent) > SANDBOX_MAX_BYTES) {
    throw new AppError(
      400,
      "too_many_files",
      `this tool uses ${sent.length} Python files (${Math.ceil(bytes(sent) / 1024 / 1024)} MB), and at most ${SANDBOX_MAX_FILES} files and 10 MB can run in one call; split the server, or import only the files your tools need`,
    );
  }
  return sent;
}

/**
 * Runs a Python tool in the sandbox worker and returns what happened.
 *
 * The tool's code is never run in this process: the worker runs it in a
 * confined process (no network, no files but its own scratch folder, no
 * environment) and reports the result. Arguments are checked against the
 * tool's input schema first. A function that raises, times out or returns
 * something that is not JSON is a normal result with `ok: false`, not an
 * error here.
 */
export async function executePython(
  def: ToolDefinition,
  args: Record<string, unknown>,
  files: PythonFile[],
  requirements: string[] = [],
  owner?: string,
): Promise<PythonResult> {
  const source = def.source;
  if (source?.kind !== "python") {
    throw new AppError(
      400,
      "not_a_python_tool",
      "this tool has no Python file and function",
    );
  }
  if (!files.some((f) => f.path === source.file)) {
    throw new AppError(
      400,
      "missing_source_file",
      `the file ${source.file} is not stored on this server; import it again`,
    );
  }
  await validateArguments(def, args, owner);
  const sent = filesForSandbox(files, def, source.file);

  const base = process.env["SANDBOX_URL"] ?? "http://localhost:8082";
  const token = process.env["SANDBOX_TOKEN"];
  let response: Response;
  try {
    response = await fetch(`${base}/v1/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        files: sent,
        file: source.file,
        function: source.function,
        arguments: args,
        ...(requirements.length > 0 ? { requirements } : {}),
      }),
      signal: AbortSignal.timeout(45_000),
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
  if (!response.ok) {
    const parsed = errorSchema.safeParse(json);
    if (parsed.success && response.status === 400) {
      throw new AppError(
        400,
        parsed.data.error.code,
        parsed.data.error.message,
      );
    }
    throw unavailable(
      parsed.success
        ? `${parsed.data.error.code}: ${parsed.data.error.message}`
        : `status ${response.status}`,
    );
  }
  const reply = replySchema.safeParse(json);
  if (!reply.success) throw unavailable("unexpected response shape");
  return { ...reply.data, file: source.file, function: source.function };
}

const buildReplySchema = z.object({
  depsId: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * Asks the sandbox worker to prepare a folder holding exactly these pinned
 * packages (it installs them outside the sandbox from wheels only, so no
 * package's setup code runs) and returns its id, to pass to `executePython`.
 */
export async function buildDependencies(
  requirements: string[],
): Promise<string> {
  const base = process.env["SANDBOX_URL"] ?? "http://localhost:8082";
  const token = process.env["SANDBOX_TOKEN"];
  let response: Response;
  try {
    response = await fetch(`${base}/v1/build`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ requirements }),
      signal: AbortSignal.timeout(300_000),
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
  if (!response.ok) {
    const parsed = errorSchema.safeParse(json);
    if (parsed.success && response.status === 400) {
      throw new AppError(
        400,
        parsed.data.error.code,
        parsed.data.error.message,
      );
    }
    throw unavailable(`status ${response.status}`);
  }
  const reply = buildReplySchema.safeParse(json);
  if (!reply.success) throw unavailable("unexpected response shape");
  return reply.data.depsId;
}
