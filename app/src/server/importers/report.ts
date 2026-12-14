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

/** What an importer produced before anything is saved. */
export interface ParsedImport {
  definitions: ToolDefinition[];
  skipped: SkippedItem[];
  warnings: string[];
  /** Uploaded source files to keep with the server (Python imports). */
  files?: { path: string; content: string }[];
  /** Skipped Python functions a model may suggest as tools. */
  candidates?: Candidate[];
}

/** What the API returns after an import has been saved. */
export interface ImportReport {
  created: { name: string; toolId: string }[];
  /** Tools the suggestion step made; they wait to be accepted. */
  suggested?: { name: string; toolId: string }[];
  skipped: SkippedItem[];
  warnings: string[];
}
