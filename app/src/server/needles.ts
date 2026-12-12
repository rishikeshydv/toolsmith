/**
 * The texts to look for when removing a credential from something an
 * upstream sent back. Kept apart from the vault so the exported projects use
 * exactly the same list as the app (it is bundled into them).
 */
export type NeedleSecret =
  | { type: "apiKey"; value: string }
  | { type: "bearer"; token: string }
  | { type: "basic"; username: string; password: string };

/** Every value that is, or contains, the credential as it is sent. */
export function secretValues(payload: NeedleSecret): string[] {
  switch (payload.type) {
    case "apiKey":
      return [payload.value];
    case "bearer":
      // The whole header value as well: an echo of the Authorization header
      // is often base64 of "Bearer <token>", which does not contain the
      // token's own base64 (the seven-byte prefix shifts the alphabet).
      return [payload.token, `Bearer ${payload.token}`];
    case "basic": {
      const pair = `${payload.username}:${payload.password}`;
      return [
        payload.password,
        payload.username,
        pair,
        `Basic ${Buffer.from(pair).toString("base64")}`,
      ];
    }
  }
}

/** The values and their base64 forms (padded, unpadded, URL-safe), at least eight characters long. */
export function needlesFor(payload: NeedleSecret): string[] {
  const out = new Set<string>();
  for (const value of secretValues(payload)) {
    out.add(value);
    const bytes = Buffer.from(value);
    const padded = bytes.toString("base64");
    out.add(padded);
    out.add(padded.replace(/=+$/, ""));
    out.add(bytes.toString("base64url"));
  }
  return [...out].filter((v) => v.length >= 8);
}
