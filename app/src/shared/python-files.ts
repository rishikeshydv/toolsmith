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
 * The name a file is imported by: its module name, or for a package's
 * `__init__.py` the name of its folder. (A folder name alone does not make
 * every file in the folder used: `import pkg` runs `pkg/__init__.py`, which
 * names what it needs itself, and `from pkg import helper` names `helper`.)
 */
function importName(path: string): string | null {
  const parts = path.replace(/\.py$/, "").split("/");
  const last = parts.pop()!;
  if (last === "__init__") return parts.pop() ?? null;
  return last || null;
}

const WORD = /[A-Za-z0-9_\u0080-\uffff-]+/g;

/**
 * The text of each quoted string on one line, found by walking the line once:
 * a backslash skips the next character, and a string that is not closed on the
 * line runs to its end. (A regular expression for this is quadratic on a long
 * run of quotes and backslashes.)
 */
function stringsIn(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    const quote = line[i];
    if (quote !== '"' && quote !== "'") {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < line.length && line[j] !== quote) {
      j += line[j] === "\\" ? 2 : 1;
    }
    out.push(line.slice(i + 1, Math.min(j, line.length)));
    i = j + 1;
  }
  return out;
}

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
    if (line.includes('"') || line.includes("'")) {
      for (const text of stringsIn(line)) add(text);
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
  // Which files a word can name.
  const byName = new Map<string, string[]>();
  for (const f of files) {
    const name = importName(f.path);
    if (name === null) continue;
    const list = byName.get(name);
    if (list) list.push(f.path);
    else byName.set(name, [f.path]);
  }
  const used = new Set<string>();
  const queue: string[] = [];
  const add = (path: string) => {
    if (used.has(path)) return;
    used.add(path); // marked when queued, never queued twice
    queue.push(path);
  };
  for (const def of defs) {
    if (def.source?.kind === "python" && byPath.has(def.source.file)) {
      add(def.source.file);
    }
  }
  // Each distinct word is looked up once, however many files say it.
  const lookedUp = new Set<string>();
  while (queue.length > 0) {
    const path = queue.pop()!;
    // The package files of the folders it is in.
    const folders = path.split("/").slice(0, -1);
    for (let i = 1; i <= folders.length; i += 1) {
      const init = `${folders.slice(0, i).join("/")}/__init__.py`;
      if (byPath.has(init)) add(init);
    }
    for (const word of loadableWords(byPath.get(path)!.content)) {
      if (lookedUp.has(word)) continue;
      lookedUp.add(word);
      for (const candidate of byName.get(word) ?? []) add(candidate);
    }
  }
  return used;
}
