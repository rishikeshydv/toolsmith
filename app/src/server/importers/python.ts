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
  runtime_bound: z
    .array(
      z.object({
        item: z.string(),
        reasons: z.array(z.string()),
        input_schema: z.record(z.string(), z.unknown()),
        description: z.string(),
      }),
    )
    .default([]),
  /** The saved tools (`file::function`) that can run in the sandbox. */
  runnable: z.array(z.string()).default([]),
  candidates: z
    .array(
      z.object({
        item: z.string(),
        kind: z.enum(["private", "unmapped"]),
        draft: z.record(z.string(), z.unknown()),
        unknown: z.array(z.string()),
        source: z.string(),
        imports: z.string(),
      }),
    )
    .default([]),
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
const MAX_TOOL_BYTES = 1024 * 1024;
// One skip per function at most, and an upload may define 25,000 functions.
const MAX_SKIPPED = 30_000;
const MAX_WARNINGS = 1000;
/** The runtime-bound functions shown in a report: at most this many, and this many bytes of schemas. */
const MAX_RUNTIME_BOUND = 500;
const MAX_RUNTIME_BOUND_BYTES = 2 * 1024 * 1024;
/** Tool names listed in the "no missing imports found" line of a report. */
const MAX_RUNNABLE_NAMED = 50;

/** Keeps a report list to `max` entries, ending with a count of the rest. */
function cap<T>(list: T[], max: number, more: (n: number) => T): T[] {
  return list.length <= max
    ? list
    : [...list.slice(0, max), more(list.length - max)];
}

/** Python analysis runs in one shared service, so each user gets one at a time and only a few run together. */
const MAX_PYTHON_PER_USER = 1;
const MAX_PYTHON_TOTAL = 3;
const MAX_PYTHON_WAITING = 20;
const MAX_PYTHON_WAIT_MS = 30_000;
/** Functions (any kind) one upload may hold; far more than any real project's files. */
const MAX_PYTHON_DEFS = 25_000;
const pythonRunning = new Map<string, number>();
let pythonTotal = 0;
const pythonWaiters: Array<() => void> = [];

/** Takes one of the shared slots, waiting a little if all are in use; false if it is too busy. */
function acquirePythonSlot(): Promise<boolean> {
  if (pythonTotal < MAX_PYTHON_TOTAL) {
    pythonTotal += 1;
    return Promise.resolve(true);
  }
  if (pythonWaiters.length >= MAX_PYTHON_WAITING) return Promise.resolve(false);
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      pythonTotal += 1;
      resolve(true);
    };
    const timer = setTimeout(() => {
      const at = pythonWaiters.indexOf(wake);
      if (at >= 0) pythonWaiters.splice(at, 1);
      resolve(false);
    }, MAX_PYTHON_WAIT_MS);
    pythonWaiters.push(wake);
  });
}

function releasePythonSlot() {
  pythonTotal -= 1;
  pythonWaiters.shift()?.();
}

export async function analyzePython(
  source: PythonSource,
  owner = "anonymous",
  requirements: string[] = [],
): Promise<ParsedImport> {
  const busy = () =>
    new AppError(
      502,
      "busy",
      "too many Python imports are running; wait for yours to finish and try again",
    );
  if ((pythonRunning.get(owner) ?? 0) >= MAX_PYTHON_PER_USER) throw busy();
  if ("files" in source) {
    // Cheap check before the service spends minutes on a doomed upload.
    let defs = 0;
    for (const file of source.files) {
      defs +=
        file.content.match(/^[ \t]*(?:async[ \t]+)?def[ \t]/gm)?.length ?? 0;
    }
    if (defs > MAX_PYTHON_DEFS) {
      throw new AppError(
        400,
        "too_many_functions",
        `the files define more than ${MAX_PYTHON_DEFS} functions; import them in parts`,
      );
    }
  }
  // Counted from here on, while waiting too, so one user cannot queue twice.
  pythonRunning.set(owner, (pythonRunning.get(owner) ?? 0) + 1);
  let held = false;
  try {
    held = await acquirePythonSlot();
    if (!held) throw busy();
    return await analyzePythonNow(source, requirements);
  } finally {
    if (held) releasePythonSlot();
    const left = (pythonRunning.get(owner) ?? 1) - 1;
    if (left <= 0) pythonRunning.delete(owner);
    else pythonRunning.set(owner, left);
  }
}

/** The importer accepts at most this many pin lines, each at most this long. */
const MAX_PIN_LINES = 100;
const MAX_PIN_CHARS = 300;
/** Pin lines that pull in another file (`-r base.txt`); the app cannot read that file. */
const INCLUDE_LINE = /^\s*(?:-r|-c|--requirement|--constraint)(?:\s|=|$)/;

/**
 * Picks the pin lines the importer can take and says in the report which it
 * left out: includes (`-r`), lines over the length limit, and lines past the
 * line limit. Nothing is dropped without a note.
 */
function prepareRequirements(requirements: string[]): {
  sent: string[];
  notes: string[];
} {
  const notes: string[] = [];
  const includes = requirements.filter((r) => INCLUDE_LINE.test(r));
  const rest = requirements.filter((r) => !INCLUDE_LINE.test(r));
  const fitting = rest.filter((r) => r.length <= MAX_PIN_CHARS);
  const tooLong = rest.length - fitting.length;
  const sent = fitting.slice(0, MAX_PIN_LINES);
  const pastLimit = fitting.length - sent.length;
  if (includes.length > 0) {
    const shown = includes.slice(0, 5).map((r) => r.trim().slice(0, 80));
    notes.push(
      `a requirements file include (-r) was not followed, so the libraries in it are not counted as pinned: ${shown.join(", ")}${includes.length > 5 ? `, and ${includes.length - 5} more` : ""}`,
    );
  }
  const skipped: string[] = [];
  if (tooLong > 0) {
    skipped.push(
      `${tooLong} requirement ${tooLong === 1 ? "line is" : "lines are"} longer than ${MAX_PIN_CHARS} characters`,
    );
  }
  if (pastLimit > 0) {
    skipped.push(
      `${pastLimit} requirement ${pastLimit === 1 ? "line" : "lines"} past the first ${MAX_PIN_LINES}`,
    );
  }
  if (skipped.length > 0) {
    notes.push(
      `some of the server's requirements were not read, so their libraries may show as "must be pinned": ${skipped.join("; ")}`,
    );
  }
  return { sent, notes };
}

async function analyzePythonNow(
  source: PythonSource,
  requirements: string[],
): Promise<ParsedImport> {
  const { sent, notes: requirementNotes } = prepareRequirements(requirements);
  requirements = sent;
  const base = process.env["IMPORTER_URL"] ?? "http://localhost:8081";
  const token = process.env["IMPORTER_TOKEN"];
  const [endpoint, payload] =
    "files" in source
      ? ["/v1/analyze", { files: source.files, requirements }]
      : [
          "/v1/analyze-repo",
          { url: source.url, path: source.path ?? "", requirements },
        ];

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
  // Output is bounded: a tool over 1 MB is skipped, and long lists end with a
  // count of the rest.
  const definitions = [];
  const skipped = [...analysis.data.skipped];
  for (const def of analysis.data.definitions) {
    if (Buffer.byteLength(JSON.stringify(def)) > MAX_TOOL_BYTES) {
      skipped.push({
        item: def.name,
        reason: "the generated tool is larger than 1 MB",
      });
    } else {
      definitions.push(def);
    }
  }
  const { runtime_bound: allRuntimeBound, runnable, ...rest } = analysis.data;
  // Only the tools that were really kept are named as able to run.
  const kept = new Set(definitions.map((d) => d.name));
  const canRun = runnable
    .map((item) => item.split("::").pop() ?? item)
    .filter((name) => kept.has(name));
  const runtimeBound: typeof allRuntimeBound = [];
  let runtimeBoundBytes = 0;
  for (const bound of allRuntimeBound) {
    runtimeBoundBytes += Buffer.byteLength(JSON.stringify(bound));
    if (
      runtimeBound.length >= MAX_RUNTIME_BOUND ||
      runtimeBoundBytes > MAX_RUNTIME_BOUND_BYTES
    ) {
      break;
    }
    runtimeBound.push(bound);
  }
  const leftOut = allRuntimeBound.length - runtimeBound.length;
  return {
    ...rest,
    runtimeBound: runtimeBound.map((b) => ({
      item: b.item,
      reasons: b.reasons,
      inputSchema: b.input_schema,
      description: b.description,
    })),
    definitions,
    skipped: cap(skipped, MAX_SKIPPED, (n) => ({
      item: "more",
      reason: `and ${n} more skipped items`,
    })),
    warnings: [
      ...requirementNotes,
      ...(canRun.length > 0
        ? [
            `no missing imports found (not a guarantee that they run: imports inside functions, under try or if, or made with __import__ or importlib are not checked, see the warnings of each tool): ${cap(
              canRun,
              MAX_RUNNABLE_NAMED,
              (n) => `and ${n} more`,
            ).join(", ")}`,
          ]
        : []),
      ...cap(
        analysis.data.warnings,
        MAX_WARNINGS,
        (n) => `and ${n} more warnings`,
      ),
      ...(leftOut > 0
        ? [
            `and ${leftOut} more functions that need a runtime (their reasons are in the skipped list)`,
          ]
        : []),
    ],
  };
}
