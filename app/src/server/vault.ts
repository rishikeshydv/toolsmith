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

/** Only characters that are safe inside an HTTP header value. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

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
      .regex(
        HEADER_SAFE,
        "the key must be printable characters with no spaces or line breaks",
      ),
  }),
  z.object({
    type: z.literal("bearer"),
    token: z
      .string()
      .min(MIN_SECRET, `the token must be at least ${MIN_SECRET} characters`)
      .max(4096)
      .regex(
        HEADER_SAFE,
        "the token must be printable characters with no spaces or line breaks",
      ),
  }),
  z.object({
    type: z.literal("basic"),
    username: z
      .string()
      .min(1)
      .max(256)
      .refine((v) => !v.includes(":"), "the username cannot contain ':'")
      // eslint-disable-next-line no-control-regex
      .refine((v) => !/[\x00-\x1f\x7f]/.test(v), "no control characters"),
    password: z
      .string()
      .min(MIN_SECRET, `the password must be at least ${MIN_SECRET} characters`)
      .max(256)
      // eslint-disable-next-line no-control-regex
      .refine((v) => !/[\x00-\x1f\x7f]/.test(v), "no control characters"),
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

/** Every string a payload could show up as, so it can be scrubbed from output. */
export function sensitiveStrings(payload: SecretPayload): string[] {
  switch (payload.type) {
    case "apiKey":
      return [payload.value, encodeURIComponent(payload.value)];
    case "bearer":
      return [payload.token, encodeURIComponent(payload.token)];
    case "basic": {
      const pair = Buffer.from(
        `${payload.username}:${payload.password}`,
      ).toString("base64");
      return [payload.password, encodeURIComponent(payload.password), pair];
    }
  }
}
