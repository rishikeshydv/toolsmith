import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

/**
 * Encryption for stored credentials: AES-256-GCM with a master key from the
 * `VAULT_MASTER_KEY` environment variable (32 random bytes, base64).
 *
 * - With a real database (`DATABASE_URL`) or on-disk dev data (`PGLITE_DIR`)
 *   the key is required; the app refuses to start vaulting without it.
 * - With the throwaway in-memory dev database, a random key is made for the
 *   life of the process, because the data disappears with the process anyway.
 */

/** Which encryption key sealed a secret, so keys can be rotated later. */
export const CURRENT_KEY_VERSION = 1;

/**
 * Shortest credential accepted. Very short values are weak, and scrubbing
 * them from upstream responses would mangle ordinary text.
 */
const MIN_SECRET = 8;

/**
 * The characters an API key or bearer token may contain: the alphabet real
 * keys use (base64, base64url, hex, JWTs, and a few symbols). Quotes,
 * backslashes, angle brackets, ampersands, percent signs and similar are
 * refused, because those are exactly the characters that different encoders
 * (URL, JSON, HTML) rewrite differently, which is how an upstream that echoes
 * its input could return a credential in a form that is not recognised.
 */
const KEY_CHARS = /^[A-Za-z0-9._~+/=:@!$*()-]+$/;
/** Same alphabet for a basic-auth username, minus ':' (which splits it from the password). */
const USERNAME_CHARS = /^[A-Za-z0-9._~+/=@!$*()-]+$/;
const KEY_CHARS_MESSAGE =
  "may contain only letters, digits and . _ ~ + / = : @ ! $ * ( ) -";

export const secretPayloadSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("apiKey"),
    /** Header or query parameter name the key is sent in. */
    name: z
      .string()
      .regex(
        /^[A-Za-z0-9_.-]{1,64}$/,
        "name must be 1-64 letters, digits, '_', '.' or '-'",
      ),
    in: z.enum(["header", "query"]),
    value: z
      .string()
      .min(MIN_SECRET, `the key must be at least ${MIN_SECRET} characters`)
      .max(4096)
      .regex(KEY_CHARS, `the key ${KEY_CHARS_MESSAGE}`),
  }),
  z.object({
    type: z.literal("bearer"),
    token: z
      .string()
      .min(MIN_SECRET, `the token must be at least ${MIN_SECRET} characters`)
      .max(4096)
      .regex(KEY_CHARS, `the token ${KEY_CHARS_MESSAGE}`),
  }),
  z.object({
    type: z.literal("basic"),
    username: z
      .string()
      .min(1)
      .max(256)
      .regex(
        USERNAME_CHARS,
        `the username ${KEY_CHARS_MESSAGE.replace(" : ", " ")}`,
      ),
    password: z
      .string()
      .min(MIN_SECRET, `the password must be at least ${MIN_SECRET} characters`)
      .max(256)
      .regex(KEY_CHARS, `the password ${KEY_CHARS_MESSAGE}`),
  }),
]);

export type SecretPayload = z.infer<typeof secretPayloadSchema>;

/** What may be shown about a secret: never the credential. */
export function publicMetaOf(payload: SecretPayload): Record<string, string> {
  return payload.type === "apiKey"
    ? { in: payload.in, name: payload.name }
    : {};
}

let cachedKey: Buffer | undefined;

function masterKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env["VAULT_MASTER_KEY"];
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) {
      throw new Error(
        "VAULT_MASTER_KEY must be 32 bytes, base64 encoded (for example: openssl rand -base64 32)",
      );
    }
    cachedKey = key;
  } else if (process.env["DATABASE_URL"] || process.env["PGLITE_DIR"]) {
    throw new Error(
      "VAULT_MASTER_KEY is required when data is kept on disk or in Postgres (openssl rand -base64 32)",
    );
  } else {
    console.warn(
      "VAULT_MASTER_KEY is not set: using a temporary key, so stored secrets will not survive a restart.",
    );
    cachedKey = randomBytes(32);
  }
  return cachedKey;
}

/** Forgets the cached key; for tests that change the environment. */
export function resetVaultKeyForTests() {
  cachedKey = undefined;
}

/**
 * Binds a ciphertext to its secret, so copying the stored value onto another
 * secret (or into another workspace) makes decryption fail.
 */
const aad = (workspaceId: string, name: string) =>
  Buffer.from(`${workspaceId}\u0000${name}`);

export interface Sealed {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

export function seal(
  workspaceId: string,
  name: string,
  payload: SecretPayload,
): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  cipher.setAAD(aad(workspaceId, name));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    keyVersion: CURRENT_KEY_VERSION,
  };
}

export function open(
  workspaceId: string,
  name: string,
  sealed: Sealed,
): SecretPayload {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    masterKey(),
    Buffer.from(sealed.iv, "base64"),
  );
  decipher.setAAD(aad(workspaceId, name));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return secretPayloadSchema.parse(JSON.parse(plain));
}

/** Percent-escapes written in lower case (`%2f`), which some servers do. */
const lowerPercent = (s: string) =>
  s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

/** Punctuation that some percent-encoders leave as it is and others encode. */
const OPTIONAL_KEEP = ["~", "!", "*", "(", ")", "'", "/"];

function percentEncode(value: string, keep: string): string {
  let out = "";
  for (const byte of Buffer.from(value)) {
    const ch = String.fromCharCode(byte);
    out +=
      /[A-Za-z0-9._-]/.test(ch) || keep.includes(ch)
        ? ch
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * Every form a credential could take when a server repeats it back: as it was
 * sent, URL-encoded by either encoder in use (`encodeURIComponent` and
 * `URLSearchParams` differ on `!~'()*`), with lower-case percent escapes,
 * escaped for JSON, escaped for HTML, and base64 / base64url encoded.
 * Missing a form would let a credential leak through an echoing upstream.
 */
function forms(value: string): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= 8) out.add(s);
  };
  add(value);
  const component = encodeURIComponent(value);
  const searchParam = new URLSearchParams({ k: value }).toString().slice(2);
  for (const url of [component, searchParam]) {
    add(url);
    add(lowerPercent(url));
  }
  add(JSON.stringify(value).slice(1, -1));
  // PHP's json_encode (and others) write "/" as "\/".
  add(JSON.stringify(value).slice(1, -1).replace(/\//g, "\\/"));
  // Percent-encoders disagree on which punctuation stays as it is (Python's
  // quote keeps "/" and "~", encodes "*"; JavaScript keeps "!*()"), so try
  // every combination of the optional characters, in both letter cases.
  for (let mask = 0; mask < 1 << OPTIONAL_KEEP.length; mask++) {
    const keep = OPTIONAL_KEEP.filter((_, i) => mask & (1 << i)).join("");
    const encoded = percentEncode(value, keep);
    add(encoded);
    add(lowerPercent(encoded));
  }
  add(
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;"),
  );
  add(value.replace(/'/g, "&#x27;").replace(/"/g, "&#x22;"));
  const bytes = Buffer.from(value);
  add(bytes.toString("base64"));
  add(bytes.toString("base64").replace(/=+$/, ""));
  add(bytes.toString("base64url"));
  return [...out];
}

/** Every string a payload could show up as, so it can be scrubbed from output. */
export function sensitiveStrings(payload: SecretPayload): string[] {
  switch (payload.type) {
    case "apiKey":
      return forms(payload.value);
    case "bearer":
      return forms(payload.token);
    case "basic": {
      const pair = Buffer.from(
        `${payload.username}:${payload.password}`,
      ).toString("base64");
      return [
        ...forms(payload.password),
        ...forms(payload.username),
        pair,
        pair.replace(/=+$/, ""),
        Buffer.from(`${payload.username}:${payload.password}`).toString(
          "base64url",
        ),
      ];
    }
  }
}

/** HTML names for the punctuation allowed in credentials. */
const ENTITY_NAMES: Record<string, string> = {
  "+": "plus",
  "=": "equals",
  "/": "sol",
  ":": "colon",
  "@": "commat",
  "!": "excl",
  $: "dollar",
  "*": "ast",
  "(": "lpar",
  ")": "rpar",
  ".": "period",
  _: "lowbar",
};

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/**
 * Regular-expression alternatives for every way an encoder may write one
 * character when it repeats a value back: as itself, backslash-escaped (PHP
 * writes "/" as "\/"), percent-encoded, `\uXXXX`, `\xXX`, or an HTML entity.
 * Letter case is ignored by the caller.
 */
function characterForms(ch: string): string[] {
  const code = ch.codePointAt(0)!;
  const hex = code.toString(16);
  const forms = [
    escapeRegex(ch),
    `\\\\${escapeRegex(ch)}`,
    `%0*${hex}`,
    `\\\\u0*${hex}`,
    `\\\\x0*${hex}`,
    `&#0*${code};`,
    `&#x0*${hex};`,
  ];
  const name = ENTITY_NAMES[ch];
  if (name) forms.push(`&${name};`);
  return forms;
}

/**
 * Patterns that find a credential however an upstream mixed plain and
 * escaped characters when repeating it, and whatever the letter case. A
 * credential uses a small alphabet, so the alternatives for a character never
 * overlap and matching stays linear. Used together with `sensitiveStrings`.
 */
export function sensitivePatterns(payload: SecretPayload): RegExp[] {
  const values =
    payload.type === "apiKey"
      ? [payload.value]
      : payload.type === "bearer"
        ? [payload.token]
        : [payload.password, payload.username];
  return values
    .filter((value) => value.length >= 8)
    .map(
      (value) =>
        new RegExp(
          [...value]
            .map((ch) => `(?:${characterForms(ch).join("|")})`)
            .join(""),
          "gi",
        ),
    );
}
