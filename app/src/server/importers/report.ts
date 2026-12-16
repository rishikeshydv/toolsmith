import type { ToolDefinition } from "../../shared/tool-definition";

/** Something found in the source that did not become a tool, and why. */
export interface SkippedItem {
  item: string;
  reason: string;
}

/** A skipped Python function a model may suggest as a tool (see the importer). */
export interface Candidate {
  /** `file::function`. */
  item: string;
  kind: "private" | "unmapped";
  /** A definition built from the signature; the model only describes it. */
  draft: Record<string, unknown>;
  /** Parameters whose type could not be read (the model supplies them). */
  unknown: string[];
  source: string;
  imports: string;
}

/** A function that cannot run in the sandbox, with the inputs it would have. */
export interface RuntimeBound {
  /** `file::function`. */
  item: string;
  /** Why it needs its own runtime, in plain words. */
  reasons: string[];
  /** Its input schema, the injected parameters left out. */
  inputSchema: Record<string, unknown>;
  description: string;
}

/** What an importer produced before anything is saved. */
export interface ParsedImport {
  definitions: ToolDefinition[];
  skipped: SkippedItem[];
  warnings: string[];
  /** Uploaded source files to keep with the server (Python imports). */
  files?: { path: string; content: string }[];
  /** Skipped Python functions a model may suggest as tools. */
  candidates?: Candidate[];
  /** Python functions that need a runtime of their own (not saved). */
  runtimeBound?: RuntimeBound[];
}

/** What the API returns after an import has been saved. */
export interface ImportReport {
  created: { name: string; toolId: string }[];
  /** Functions that need a runtime of their own; they were not saved. */
  runtimeBound?: RuntimeBound[];
  /** Tools the suggestion step made; they wait to be accepted. */
  suggested?: { name: string; toolId: string }[];
  skipped: SkippedItem[];
  warnings: string[];
}
