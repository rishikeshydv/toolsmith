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

/** The names a file can be imported by: its module (or package) name and its folders'. */
function importNames(path: string): string[] {
  const parts = path.replace(/\.py$/, "").split("/");
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.filter((n) => /^[A-Za-z_]\w*$/.test(n));
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The files a server's tools actually use: the file of each Python tool, then
 * every uploaded file a used file could import, followed all the way down, and
 * the `__init__.py` of every folder a used file is in.
 *
 * Deciding what a file imports exactly would need a Python parser (relative
 * imports, `import a; import b`, an import after `if x:` on one line, a line
 * continued with a backslash, `importlib.import_module("name")`), and a miss
 * would ship an export that cannot run. So this is deliberately generous: a
 * file counts as used when its module name appears as a word anywhere in a used
 * file's text. A file nobody mentions (left over from a removed tool) is not
 * part of what the server does, so it is neither scored, exported nor
 * protected from being replaced.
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
  const mentioned = new Map<string, RegExp>();
  const mentions = (text: string, name: string) => {
    let pattern = mentioned.get(name);
    if (!pattern) {
      pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
      mentioned.set(name, pattern);
    }
    return pattern.test(text);
  };
  while (queue.length > 0) {
    const path = queue.pop()!;
    if (used.has(path)) continue;
    used.add(path);
    const text = byPath.get(path)!.content;
    // The package files of the folders it is in.
    const folders = path.split("/").slice(0, -1);
    for (let i = 1; i <= folders.length; i += 1) {
      const init = `${folders.slice(0, i).join("/")}/__init__.py`;
      if (byPath.has(init) && !used.has(init)) queue.push(init);
    }
    for (const candidate of files) {
      if (used.has(candidate.path)) continue;
      if (importNames(candidate.path).some((name) => mentions(text, name))) {
        queue.push(candidate.path);
      }
    }
  }
  return used;
}
