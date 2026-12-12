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
  return parts.filter((n) => n.length > 0);
}

const WORD = /[A-Za-z0-9_\u0080-\uffff-]+/g;

/**
 * The words in a file's text that can name something it loads: every word on
 * an import statement (`import`, `from ... import`, `importlib`,
 * `__import__`; a statement continued in parentheses or with a backslash
 * counts to its end), and every word inside a quoted string (`"helper"`,
 * `"pkg.helper"`, `"my-helper.py"`). Words elsewhere (a variable called
 * `client`) do not make a file "used". One pass over the text.
 */
function loadableWords(text: string): Set<string> {
  const words = new Set<string>();
  const add = (chunk: string) => {
    for (const m of chunk.matchAll(WORD)) {
      words.add(m[0]);
      for (const part of m[0].split("-")) if (part) words.add(part);
    }
  };
  let open = 0; // unclosed parentheses of an import statement
  let continued = false; // the previous line ended with a backslash
  for (const line of text.split("\n")) {
    if (open > 0 || continued || line.includes("import")) {
      add(line);
      open = Math.max(
        0,
        open + (line.split("(").length - 1) - (line.split(")").length - 1),
      );
      continued = line.trimEnd().endsWith("\\");
    }
    for (const m of line.matchAll(/(["'])((?:(?!\1).){0,300})\1/g)) {
      add(m[2]!);
    }
  }
  return words;
}

/**
 * The files a server's tools actually use: the file of each Python tool, then
 * every uploaded file a used file could load, followed all the way down, and
 * the `__init__.py` of every folder a used file is in.
 *
 * Deciding what a file loads exactly would need a Python parser, and a miss
 * would ship an export that cannot run, so this is deliberately generous: a
 * file counts as used when its module name is a word on an import statement or
 * inside a string of a used file. A file nobody names (left over from a removed
 * tool) is not part of what the server does, so it is neither scored, exported
 * nor protected from being replaced. The cost is linear in the size of the used
 * files. Known gaps: a name built from pieces (`"hel" + "per"`), and a tool
 * that discovers files by scanning its own folder, which then sees fewer files
 * in an export than on the server.
 */
export function referencedPythonFiles(
  defs: Pick<ToolDefinition, "source">[],
  files: { path: string; content: string }[],
): Set<string> {
  const byPath = new Map(files.map((f) => [f.path, f]));
  // Which files can be named by a word: module or package name, and the
  // folders it is in.
  const byName = new Map<string, string[]>();
  for (const f of files) {
    for (const name of importNames(f.path)) {
      const list = byName.get(name);
      if (list) list.push(f.path);
      else byName.set(name, [f.path]);
    }
  }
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
    // The package files of the folders it is in.
    const folders = path.split("/").slice(0, -1);
    for (let i = 1; i <= folders.length; i += 1) {
      const init = `${folders.slice(0, i).join("/")}/__init__.py`;
      if (byPath.has(init) && !used.has(init)) queue.push(init);
    }
    for (const word of loadableWords(byPath.get(path)!.content)) {
      for (const candidate of byName.get(word) ?? []) {
        if (!used.has(candidate)) queue.push(candidate);
      }
    }
  }
  return used;
}
