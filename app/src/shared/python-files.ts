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
 * Walks a file's text once and reports the words that can name something it
 * loads: every word on an import statement (`import`, `from ... import`,
 * `importlib`, `__import__`; a statement continued in parentheses or with a
 * backslash counts to its end) to `importWord`, and every word inside a quoted
 * string (`"helper"`, `"pkg.helper"`, `"my-helper.py"`, `"plugins"`) to
 * `stringWord`. Words elsewhere (a variable called `client`) are not reported.
 * Nothing is collected here: the caller decides what to keep, so a file of a
 * million different words costs time, not memory.
 */
function scanText(
  text: string,
  importWord: (word: string) => void,
  stringWord: (word: string) => void,
): void {
  const each = (chunk: string, report: (word: string) => void) => {
    for (const m of chunk.matchAll(WORD)) {
      report(m[0]);
      if (m[0].includes("-")) {
        for (const part of m[0].split("-")) if (part) report(part);
      }
    }
  };
  let open = 0; // unclosed parentheses of an import statement
  let continued = false; // the previous line ended with a backslash
  for (const line of text.split("\n")) {
    if (open > 0 || continued || line.includes("import")) {
      each(line, importWord);
      open = Math.max(
        0,
        open + (line.split("(").length - 1) - (line.split(")").length - 1),
      );
      continued = line.trimEnd().endsWith("\\");
    }
    if (line.includes('"') || line.includes("'")) {
      for (const inside of stringsIn(line)) each(inside, stringWord);
    }
  }
}

/** Calls that find files by looking in a folder instead of naming them. */
const FOLDER_SCAN =
  /\b(?:iter_modules|walk_packages|walk|listdir|scandir|iterdir|rglob|glob|__path__)\b/;

/** Calls that look in all the folders below as well. */
const RECURSIVE_SCAN =
  /\b(?:rglob|walk|walk_packages)\b|\brecursive\s*=\s*True\b|\*\*/;

/**
 * The files a server's tools actually use: the file of each Python tool, then
 * every uploaded file a used file could load, followed all the way down, and
 * the `__init__.py` of every folder a used file is in.
 *
 * Deciding what a file loads exactly would need a Python parser, and a miss
 * would ship an export that cannot run, so this is deliberately generous.
 * - A file is used when its module name is a word on an import statement or
 *   inside a quoted string of a used file (for a package's `__init__.py`, the
 *   folder's name). An import names modules, not folders: `import pkg` runs
 *   `pkg/__init__.py`, which names what it needs, so a leftover file in the
 *   same folder is not pulled in.
 * - A folder's whole content is used when a used file names the folder in a
 *   quoted string (`glob("plugins/*.py")`), or when it calls something that
 *   looks in folders (`glob`, `listdir`, `iter_modules`, `__path__`, ...) and
 *   names the folder anywhere, or has no name for it at all (then its own
 *   folder counts).
 * A file nobody names (left over from a removed tool) is not part of what the
 * server does, so it is neither scored, exported nor protected from being
 * replaced. The work is linear in the size of the used files and keeps only
 * words that name something. Known gap: a name built from pieces
 * (`"hel" + "per"`).
 */
/** Folder levels looked at per file for package files and folder names (Python nests packages a few levels, not hundreds). */
const MAX_LEVELS = 24;

export function referencedPythonFiles(
  defs: Pick<ToolDefinition, "source">[],
  files: { path: string; content: string }[],
): Set<string> {
  const paths = files.map((f) => f.path);
  const byPath = new Map(files.map((f) => [f.path, f]));
  // Which files a word can name as a module.
  const byName = new Map<string, string[]>();
  // The files directly in each folder, and the files that have a folder of a
  // given name somewhere above them (indexes into `paths`).
  const filesIn = new Map<string, string[]>();
  const underName = new Map<string, number[]>();
  files.forEach((f, index) => {
    const name = importName(f.path);
    if (name !== null) {
      // A name with dots (`my.helper.py`) can be loaded by any of its parts.
      for (const alias of new Set([name, ...name.split(".")])) {
        if (!alias) continue;
        const list = byName.get(alias);
        if (list) list.push(f.path);
        else byName.set(alias, [f.path]);
      }
    }
    const slash = f.path.lastIndexOf("/");
    const dir = slash < 0 ? "" : f.path.slice(0, slash);
    const here = filesIn.get(dir);
    if (here) here.push(f.path);
    else filesIn.set(dir, [f.path]);
    if (slash >= 0) {
      const seen = new Set<string>();
      for (const segment of dir.split("/", MAX_LEVELS)) {
        if (seen.has(segment)) continue;
        seen.add(segment);
        const list = underName.get(segment);
        if (list) list.push(index);
        else underName.set(segment, [index]);
      }
    }
  });
  // The paths in order, to find everything below a folder in one step.
  const order = [...paths.keys()].sort((x, y) =>
    paths[x]! < paths[y]! ? -1 : paths[x]! > paths[y]! ? 1 : 0,
  );
  const firstAtOrAfter = (prefix: string) => {
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (paths[order[mid]!]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const used = new Set<string>();
  const queue: string[] = [];
  const add = (path: string) => {
    if (used.has(path)) return;
    used.add(path); // marked when queued, never queued twice
    queue.push(path);
  };
  const treesDone = new Set<string>();
  const addTree = (dir: string) => {
    if (treesDone.has(dir)) return;
    treesDone.add(dir);
    const prefix = dir === "" ? "" : `${dir}/`;
    for (let i = firstAtOrAfter(prefix); i < order.length; i += 1) {
      const path = paths[order[i]!]!;
      if (!path.startsWith(prefix)) break;
      add(path);
    }
  };
  const folderNamesDone = new Set<string>();
  const addFolderNamed = (name: string) => {
    if (folderNamesDone.has(name)) return;
    folderNamesDone.add(name);
    for (const index of underName.get(name) ?? []) add(paths[index]!);
  };
  const siblingsDone = new Set<string>();

  for (const def of defs) {
    if (def.source?.kind === "python" && byPath.has(def.source.file)) {
      add(def.source.file);
    }
  }
  // A word is looked up once, however many files say it, and only words that
  // name something are remembered.
  const seenAsImport = new Set<string>();
  const seenAsString = new Set<string>();
  const seenAsCode = new Set<string>();
  while (queue.length > 0) {
    const path = queue.pop()!;
    const text = byPath.get(path)!.content;
    const slash = path.lastIndexOf("/");
    const dir = slash < 0 ? "" : path.slice(0, slash);
    // The package files of the folders above it (the nearest levels).
    let above = dir;
    for (let level = 0; above !== "" && level < MAX_LEVELS; level += 1) {
      const init = `${above}/__init__.py`;
      if (byPath.has(init)) add(init);
      const cut = above.lastIndexOf("/");
      above = cut < 0 ? "" : above.slice(0, cut);
    }
    const importWord = (word: string) => {
      if (seenAsImport.has(word) || !byName.has(word)) return;
      seenAsImport.add(word);
      for (const candidate of byName.get(word)!) add(candidate);
    };
    const stringWord = (word: string) => {
      importWord(word);
      if (seenAsString.has(word) || !underName.has(word)) return;
      seenAsString.add(word);
      addFolderNamed(word);
    };
    scanText(text, importWord, stringWord);
    if (FOLDER_SCAN.test(text)) {
      // It looks in folders: the files next to it are in play (all below it
      // too, if it walks), and so is any folder it names.
      if (RECURSIVE_SCAN.test(text)) addTree(dir);
      else if (!siblingsDone.has(dir)) {
        // Once per folder, however many files in it look in folders.
        siblingsDone.add(dir);
        for (const sibling of filesIn.get(dir) ?? []) add(sibling);
      }
      for (const m of text.matchAll(WORD)) {
        const word = m[0];
        if (seenAsCode.has(word) || !underName.has(word)) continue;
        seenAsCode.add(word);
        addFolderNamed(word);
      }
    }
  }
  return used;
}
