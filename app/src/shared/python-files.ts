import type { ToolDefinition } from "./tool-definition";

/** Source lines that are not whole-line comments. */
export function codeLines(content: string): string[] {
  return content.split("\n").filter((l) => !/^\s*#/.test(l));
}

/** The first-level module names a Python file imports. */
export function importedModules(content: string): string[] {
  const names = new Set<string>();
  for (const line of codeLines(content)) {
    const plain = /^\s*import\s+(.+)$/.exec(line);
    if (plain) {
      for (const part of plain[1]!.split(",")) {
        const name = /^\s*([A-Za-z_]\w*)/.exec(part)?.[1];
        if (name) names.add(name);
      }
      continue;
    }
    const from = /^\s*from\s+([A-Za-z_]\w*)[\w.]*\s+import\b/.exec(line);
    if (from) names.add(from[1]!);
  }
  return [...names];
}

/**
 * The files a server's tools actually use: the file of each Python tool, and
 * every uploaded file those files import (helper modules and packages),
 * followed all the way down. A file nobody uses (it is left over from a tool
 * that was removed) is not part of the server's behaviour, so it is neither
 * scored, exported nor protected from being replaced.
 */
export function referencedPythonFiles(
  defs: Pick<ToolDefinition, "source">[],
  files: { path: string; content: string }[],
): Set<string> {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const used = new Set<string>();
  const queue: string[] = [];
  for (const def of defs) {
    if (def.source?.kind === "python" && byPath.has(def.source.file)) {
      queue.push(def.source.file);
    }
  }
  while (queue.length > 0) {
    const path = queue.pop()!;
    if (used.has(path)) continue;
    used.add(path);
    for (const name of importedModules(byPath.get(path)!.content)) {
      for (const candidate of files) {
        if (
          !used.has(candidate.path) &&
          (candidate.path === `${name}.py` ||
            candidate.path.startsWith(`${name}/`))
        ) {
          queue.push(candidate.path);
        }
      }
    }
  }
  return used;
}
