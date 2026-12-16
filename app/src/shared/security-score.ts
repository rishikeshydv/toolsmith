import { PYTHON_STDLIB } from "./python-stdlib";
import {
  codeLines,
  importedModules,
  referencedPythonFiles,
} from "./python-files";
import type { ToolDefinition } from "./tool-definition";

/**
 * Security score v1: a 0-100 score and an A-F grade from the checks of the
 * SlowMist MCP Security Checklist that can be tested automatically from what
 * a server contains (its tool definitions, Python files, pinned packages and
 * access keys). `docs/security-score.md` lists what is and is not covered.
 *
 * Each check is worth its priority in the checklist (High 3, Medium 2) and is
 * scored by the share of its units that pass (a tool, a property, a file, a
 * key). The score is the weighted share of passing units over the checks that
 * apply to this server. Every unit that fails is a finding that names its
 * checklist item and says how to fix it.
 */

const CHECKLIST = "https://github.com/slowmist/MCP-Security-Checklist";

export type Priority = "High" | "Medium";
export type Grade = "A" | "B" | "C" | "D" | "F";

export interface Finding {
  checkId: string;
  /** The checklist item, as the checklist words it. */
  item: string;
  priority: Priority;
  /** The checklist section the item is in. */
  section: string;
  /** A link to that section of the checklist. */
  url: string;
  /** The tool or file the finding is about, if any. */
  where: string | null;
  message: string;
  fix: string;
  /** How many points of the 0-100 score this one finding costs. */
  points: number;
}

export interface CheckSummary {
  checkId: string;
  item: string;
  priority: Priority;
  section: string;
  url: string;
  /** How many things were checked and how many passed. */
  units: number;
  passed: number;
}

export interface SecurityScore {
  /** 0-100, or null when there is nothing to score yet (no tools). */
  score: number | null;
  grade: Grade | null;
  findings: Finding[];
  checks: CheckSummary[];
}

export interface ScoreInput {
  tools: ToolDefinition[];
  files: { path: string; content: string }[];
  /** Exact pins such as `idna==3.7`. */
  requirements: string[];
  accessKeys: { createdAt: Date | string; revokedAt: Date | string | null }[];
  now?: Date;
}

interface CheckDef {
  id: string;
  item: string;
  priority: Priority;
  section: string;
  anchor: string;
}

const WEIGHT: Record<Priority, number> = { High: 3, Medium: 2 };

const CHECKS = {
  inputValidation: {
    id: "input-validation",
    item: "Input Validation",
    priority: "High",
    section: "Tools Security",
    anchor: "tools-security",
  },
  credentialManagement: {
    id: "credential-management",
    item: "Credential Management",
    priority: "High",
    section: "Server Authentication & Authorization",
    anchor: "server-authentication--authorization",
  },
  sensitiveData: {
    id: "sensitive-data-identification",
    item: "Sensitive Data Identification",
    priority: "High",
    section: "Data Security & Privacy",
    anchor: "data-security--privacy",
  },
  externalAuth: {
    id: "external-service-authentication",
    item: "External Service Authentication",
    priority: "High",
    section: "Server Authentication & Authorization",
    anchor: "server-authentication--authorization",
  },
  secureCoding: {
    id: "secure-coding-practices",
    item: "Secure Coding Practices",
    priority: "High",
    section: "Tools Security",
    anchor: "tools-security",
  },
  behavior: {
    id: "tool-behavior-constraints",
    item: "Tool Behavior Constraints",
    priority: "High",
    section: "Tools Security",
    anchor: "tools-security",
  },
  dependencies: {
    id: "dependency-management",
    item: "Dependency Management",
    priority: "High",
    section: "Supply Chain Security",
    anchor: "supply-chain-security",
  },
  keyRotation: {
    id: "api-key-rotation",
    item: "API Key Rotation",
    priority: "Medium",
    section: "Server Authentication & Authorization",
    anchor: "server-authentication--authorization",
  },
} as const satisfies Record<string, CheckDef>;

// --- What each check looks for ---

/** Names of inputs that carry a credential or other secret. */
const SENSITIVE_NAME =
  /(^|[_\-.])(pass(word|wd)?|secret|token|api[_-]?key|apikey|authorization|private[_-]?key|credential|ssn|cvv|card[_-]?number)([_\-.]|$)|^(pwd|auth|bearer)$/i;

/** Names of inputs that let a model steer a path, address or command. */
const STEERING_NAME =
  /^(path|file|filename|filepath|dir|directory|url|uri|host|hostname|endpoint|command|cmd|shell|script|code|expression|sql)$/i;

/** Token shapes that are a credential wherever they appear. */
const TOKEN_SHAPES: RegExp[] = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /sk-[A-Za-z0-9]{32,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

/** Looser patterns for source files and definitions (no placeholder check). */
const SECRET_PATTERNS: RegExp[] = [
  ...TOKEN_SHAPES,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*["'][^"'\s]{8,}["']/i,
];

/** True when the text holds something that looks like a credential. */
export const containsCredential = (text: string): boolean =>
  SECRET_PATTERNS.some((p) => p.test(text));

/**
 * Forms a credential takes in a pasted request (a curl example, a page of API
 * documentation). Each pattern's last group is the value. A value that is a
 * placeholder (`<KEY>`, `{token}`, `$KEY`, `YOUR_KEY`, `REPLACE_ME`, `pass`,
 * `string`) is not a credential. Every match is checked, so a placeholder
 * early in the text cannot hide a real value later on.
 */
const VALUE = String.raw`["']?([^\s"'<>{}$,;)]`;
const REQUEST_CREDENTIALS: RegExp[] = [
  // A named secret in a query string.
  new RegExp(
    String.raw`[?&](?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd)=([^&\s"'<>{}$]{8,})`,
    "gi",
  ),
  // A named key written with "=", as in a form body or a sentence.
  new RegExp(
    String.raw`\b(?:api[_-]?key|apikey|client[_-]?secret)\s*=\s*${VALUE}{8,})`,
    "gi",
  ),
  // A plain key or token in a query string: only a value that looks generated.
  new RegExp(
    String.raw`[?&](?:key|token|auth)=((?=[^&\s"'<>{}$]*\d)(?=[^&\s"'<>{}$]*[A-Za-z])[^&\s"'<>{}$]{12,})`,
    "gi",
  ),
  // A header that carries a key or token.
  new RegExp(
    String.raw`\b(?:private-token|api-token|x-api-key|api-key|apikey|x-[a-z-]*(?:token|key|secret|auth)[a-z-]*)\s*:\s*${VALUE}{8,})`,
    "gi",
  ),
  new RegExp(String.raw`\bCookie\s*:\s*["']?[^\s"';=]+=([^\s"';]{8,})`, "gi"),
  new RegExp(
    String.raw`\bAuthorization\s*:\s*["']?(?:Basic|Token|Digest|ApiKey)\s+([^\s"'<>{}$]{8,})`,
    "gi",
  ),
  new RegExp(String.raw`\bbearer\s+([^\s"'<>{}$,;)]{16,})`, "gi"),
  // curl -u user:password, curl --user=user:password.
  new RegExp(
    String.raw`(?:^|\s)(?:-u|--user)[\s=]+["']?[^\s:"']+:([^\s"'<>{}$]{2,})`,
    "g",
  ),
  // user:password in the address.
  /https?:\/\/[^\s/:@]+:([^\s/@<>{}$]+)@/g,
  // A secret in a JSON body.
  /["'](?:password|passwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret)["']\s*:\s*["']([^"']{4,})["']/gi,
  // A YAML or properties line: `api_key: value`.
  new RegExp(
    String.raw`^[ \t-]*(?:api[_-]?key|apikey|token|secret|password|access[_-]?token|client[_-]?secret)[ \t]*:[ \t]*${VALUE}{8,})`,
    "gim",
  ),
  // password = value, access_token: value.
  new RegExp(
    String.raw`\b(?:password|passwd|pwd|access[_-]?token|aws_secret_access_key|client_secret)\s*[:=]\s*${VALUE}{6,})`,
    "gi",
  ),
  // MY_SERVICE_TOKEN=value, as in an exported environment variable.
  new RegExp(
    String.raw`\b(?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD)\s*=\s*${VALUE}{6,})`,
    "g",
  ),
  // A .netrc entry.
  /\blogin\s+\S+\s+password\s+(\S{4,})/gi,
];

const PLACEHOLDER =
  /^(?:[<{$%[(]|your|my[_-]|xxx|required$|optional$|true$|false$|null$|none$|undefined$|\*+$|\.{3}|example|sample|changeme|change[_-]me|replace|insert|redacted|placeholder|token$|key$|secret$|pass(?:word)?$|user(?:name)?$|string$|integer$|number$|boolean$|object$|array$)/i;

/**
 * True when pasted request text holds something that looks like a credential,
 * in the usual forms: token shapes, a key in the query or a header, user and
 * password, basic authorization, a password in the address or a JSON body.
 * It reads text; it cannot recognise a credential that has no tell-tale shape
 * (a bare random string), so the vault stays the place for credentials.
 */
export const requestHoldsCredential = (text: string): boolean =>
  TOKEN_SHAPES.some((p) => p.test(text)) ||
  REQUEST_CREDENTIALS.some((pattern) =>
    [...text.matchAll(pattern)].some(
      (found) => !PLACEHOLDER.test(found[1] ?? ""),
    ),
  );

/** Python calls that run text or other programs, or load code from data. */
const DANGEROUS_PYTHON: { pattern: RegExp; what: string }[] = [
  { pattern: /(^|[^\w.])eval\s*\(/, what: "eval()" },
  { pattern: /(^|[^\w.])exec\s*\(/, what: "exec()" },
  {
    pattern: /\bos\.(system|popen|exec\w*|spawn\w*)\s*\(/,
    what: "os.system/popen",
  },
  { pattern: /\bsubprocess\b/, what: "subprocess" },
  { pattern: /\bpickle\.loads?\s*\(/, what: "pickle.load" },
  { pattern: /\bmarshal\.loads?\s*\(/, what: "marshal.load" },
  { pattern: /__import__\s*\(/, what: "__import__()" },
  { pattern: /\bctypes\b/, what: "ctypes" },
];

/** Python import names whose package has a different name on PyPI. */
const IMPORT_TO_PACKAGE: Record<string, string> = {
  yaml: "pyyaml",
  PIL: "pillow",
  cv2: "opencv-python",
  sklearn: "scikit-learn",
  bs4: "beautifulsoup4",
  dateutil: "python-dateutil",
  dotenv: "python-dotenv",
  jwt: "pyjwt",
  OpenSSL: "pyopenssl",
  attr: "attrs",
  serial: "pyserial",
};

const normalizePackage = (name: string) =>
  name.toLowerCase().replace(/[-_.]+/g, "-");

// --- Helpers ---

type Schema = Record<string, unknown>;

function propertiesOf(def: ToolDefinition): [string, Schema][] {
  const props = def.inputSchema["properties"];
  if (!props || typeof props !== "object") return [];
  return Object.entries(props as Record<string, unknown>).map(([k, v]) => [
    k,
    v && typeof v === "object" ? (v as Schema) : {},
  ]);
}

const has = (s: Schema, ...keys: string[]) => keys.some((k) => k in s);

function typesOf(s: Schema): string[] {
  const t = s["type"];
  if (typeof t === "string") return [t];
  if (Array.isArray(t))
    return t.filter((x): x is string => typeof x === "string");
  return [];
}

/** True if the property limits what a caller may send, beyond its bare type. */
function isConstrained(s: Schema): boolean {
  if (has(s, "enum", "const")) return true;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const parts = s[key];
    if (
      Array.isArray(parts) &&
      parts.length > 0 &&
      parts.every(
        (p) => p && typeof p === "object" && isConstrained(p as Schema),
      )
    ) {
      return true;
    }
  }
  const types = typesOf(s);
  if (types.length === 0) return false;
  return types.every((t) => {
    switch (t) {
      case "string":
        return has(s, "maxLength", "pattern");
      case "integer":
      case "number":
        return (
          has(s, "minimum", "exclusiveMinimum") &&
          has(s, "maximum", "exclusiveMaximum")
        );
      case "boolean":
      case "null":
        return true;
      case "array":
        return has(s, "maxItems");
      case "object":
        return (
          typeof s["properties"] === "object" &&
          s["properties"] !== null &&
          s["additionalProperties"] === false
        );
      default:
        return false;
    }
  });
}

function definitionText(def: ToolDefinition): string {
  // The vault reference is the one place a credential's name is meant to appear.
  return JSON.stringify({ ...def, authRef: null });
}

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    h === "localhost" ||
    h === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    h.endsWith(".localhost")
  );
}

// --- The scorer ---

interface Run {
  def: CheckDef;
  units: number;
  failures: Omit<
    Finding,
    "checkId" | "item" | "priority" | "section" | "url" | "points"
  >[];
}

/** Scores a server from what it contains. Pure: the same input gives the same score. */
export function scoreServer(input: ScoreInput): SecurityScore {
  const now = input.now ?? new Date();
  const runs: Run[] = [];
  const start = (def: CheckDef): Run => {
    const run: Run = { def, units: 0, failures: [] };
    runs.push(run);
    return run;
  };

  // Input Validation: every input says more than its bare type.
  const validation = start(CHECKS.inputValidation);
  // Sensitive Data Identification: no input is a credential in disguise.
  const sensitive = start(CHECKS.sensitiveData);
  // Tool Behavior Constraints: inputs that steer a path, address or command are limited.
  const behavior = start(CHECKS.behavior);
  for (const def of input.tools) {
    for (const [name, schema] of propertiesOf(def)) {
      validation.units += 1;
      if (!isConstrained(schema)) {
        validation.failures.push({
          where: `${def.name}.${name}`,
          message: `The input '${name}' of ${def.name} accepts any value of its type.`,
          fix: `Limit it in the tool's input schema: for text add maxLength, pattern or enum; for numbers add minimum and maximum; for lists add maxItems.`,
        });
      }
      sensitive.units += 1;
      if (SENSITIVE_NAME.test(name)) {
        sensitive.failures.push({
          where: `${def.name}.${name}`,
          message: `The input '${name}' of ${def.name} looks like a credential that would pass through the model.`,
          fix: "Remove it from the inputs and store the credential in the secrets vault, then pick it as the tool's credential.",
        });
      }
      if (STEERING_NAME.test(name)) {
        behavior.units += 1;
        if (!has(schema, "enum", "const", "pattern")) {
          behavior.failures.push({
            where: `${def.name}.${name}`,
            message: `The input '${name}' of ${def.name} lets the model choose a ${name} freely.`,
            fix: `Restrict it with an enum of allowed values or a pattern that only matches what the tool should be allowed to reach.`,
          });
        }
      }
    }
  }

  // Only files the tools use count: a file left over from a removed tool is
  // not part of what the server does (and is not exported).
  const usedPaths = referencedPythonFiles(input.tools, input.files);
  const files = input.files.filter((f) => usedPaths.has(f.path));

  // Credential Management: no credential written into a definition or a file.
  const credentials = start(CHECKS.credentialManagement);
  for (const def of input.tools) {
    credentials.units += 1;
    const text = definitionText(def);
    if (SECRET_PATTERNS.some((p) => p.test(text))) {
      credentials.failures.push({
        where: def.name,
        message: `The definition of ${def.name} contains something that looks like a credential.`,
        fix: "Remove it and store the credential in the secrets vault; point the tool at it by name.",
      });
    }
  }
  for (const file of files) {
    credentials.units += 1;
    if (SECRET_PATTERNS.some((p) => p.test(file.content))) {
      credentials.failures.push({
        where: file.path,
        message: `${file.path} contains something that looks like a credential.`,
        fix: "Remove it from the code. Keep credentials in the secrets vault (REST tools) or read them from the environment (exported projects).",
      });
    }
  }

  // External Service Authentication: calls to other services use a secure channel.
  const external = start(CHECKS.externalAuth);
  for (const def of input.tools) {
    const source = def.source;
    if (
      source?.kind !== "rest" &&
      source?.kind !== "openapi" &&
      source?.kind !== "mcp"
    ) {
      continue;
    }
    external.units += 1;
    let insecure = false;
    try {
      const address =
        source.kind === "mcp" ? source.upstreamUrl : (source.serverUrl ?? "");
      const url = new URL(address);
      insecure = url.protocol === "http:" && !isLoopback(url.hostname);
    } catch {
      insecure = false;
    }
    if (insecure) {
      external.failures.push({
        where: def.name,
        message: def.authRef
          ? `${def.name} sends its credential over plain http.`
          : `${def.name} calls its service over plain http.`,
        fix:
          source.kind === "mcp"
            ? "Change the upstream address of the tool to https."
            : "Change the base URL in the tool's request settings to https.",
      });
    }
  }

  // Secure Coding Practices: Python tools avoid calls that run arbitrary code or programs.
  const coding = start(CHECKS.secureCoding);
  for (const file of files) {
    if (!file.path.endsWith(".py")) continue;
    coding.units += 1;
    const found = new Set<string>();
    for (const line of codeLines(file.content)) {
      for (const { pattern, what } of DANGEROUS_PYTHON) {
        if (pattern.test(line)) found.add(what);
      }
    }
    if (found.size > 0) {
      coding.failures.push({
        where: file.path,
        message: `${file.path} uses ${[...found].join(", ")}.`,
        fix: "Replace it with a plain function call or a library meant for the job; never run text from a model's input as code or as a command.",
      });
    }
  }

  // Dependency Management: every third-party import is a pinned requirement.
  const deps = start(CHECKS.dependencies);
  const local = new Set(
    files.map((f) => f.path.split("/")[0]!.replace(/\.py$/, "")),
  );
  const pinned = new Set(
    input.requirements.map((r) => normalizePackage(r.split("==")[0]!)),
  );
  const seen = new Set<string>();
  for (const file of files) {
    if (!file.path.endsWith(".py")) continue;
    for (const name of importedModules(file.content)) {
      if (
        PYTHON_STDLIB.has(name) ||
        name === "__future__" ||
        local.has(name) ||
        seen.has(name)
      )
        continue;
      seen.add(name);
      deps.units += 1;
      const pkg = normalizePackage(IMPORT_TO_PACKAGE[name] ?? name);
      if (!pinned.has(pkg)) {
        deps.failures.push({
          where: file.path,
          message: `${file.path} imports '${name}', which is not a pinned requirement.`,
          fix: `Add an exact pin such as ${pkg}==<version> under Python packages on the Publish page.`,
        });
      }
    }
  }

  // API Key Rotation: access keys do not live for ever.
  const rotation = start(CHECKS.keyRotation);
  const MAX_KEY_AGE_MS = 90 * 24 * 60 * 60 * 1000;
  for (const key of input.accessKeys) {
    if (key.revokedAt) continue;
    rotation.units += 1;
    if (now.getTime() - new Date(key.createdAt).getTime() > MAX_KEY_AGE_MS) {
      rotation.failures.push({
        where: null,
        message: "An access key is more than 90 days old.",
        fix: "Create a new access key, switch your agents to it, and revoke the old one.",
      });
    }
  }

  const applicable =
    input.tools.length === 0 ? [] : runs.filter((r) => r.units > 0);
  const checks: CheckSummary[] = applicable.map((r) => ({
    checkId: r.def.id,
    item: r.def.item,
    priority: r.def.priority,
    section: r.def.section,
    url: `${CHECKLIST}#${r.def.anchor}`,
    units: r.units,
    passed: r.units - r.failures.length,
  }));
  if (applicable.length === 0) {
    return { score: null, grade: null, findings: [], checks: [] };
  }
  const totalWeight = applicable.reduce(
    (n, r) => n + WEIGHT[r.def.priority],
    0,
  );
  const findings: Finding[] = applicable.flatMap((r) =>
    r.failures.map((f) => ({
      ...f,
      checkId: r.def.id,
      item: r.def.item,
      priority: r.def.priority,
      section: r.def.section,
      url: `${CHECKLIST}#${r.def.anchor}`,
      points:
        Math.round(
          ((100 * WEIGHT[r.def.priority]) / totalWeight / r.units) * 10000,
        ) / 10000,
    })),
  );
  const raw = applicable.reduce(
    (sum, r) =>
      sum +
      ((100 * WEIGHT[r.def.priority]) / totalWeight) *
        ((r.units - r.failures.length) / r.units),
    0,
  );
  const score = Math.round(raw * 10) / 10;
  const grade: Grade =
    score >= 90
      ? "A"
      : score >= 80
        ? "B"
        : score >= 70
          ? "C"
          : score >= 60
            ? "D"
            : "F";
  findings.sort((a, b) => b.points - a.points);
  return { score, grade, findings, checks };
}
