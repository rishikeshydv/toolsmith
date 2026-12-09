import { toNextJsHandler } from "better-auth/next-js";
import { getEnv } from "@/server/context";

// Sign-up and sign-in live here: POST /api/auth/sign-up/email, /api/auth/sign-in/email.
export async function GET(request: Request) {
  const { auth } = await getEnv();
  return toNextJsHandler(auth).GET(request);
}

export async function POST(request: Request) {
  const { auth } = await getEnv();
  return toNextJsHandler(auth).POST(request);
}
