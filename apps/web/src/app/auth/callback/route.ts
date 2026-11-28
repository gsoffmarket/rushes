import { copy } from "@/copy";
import { completeSignIn, SignInRefused } from "@/server/auth";
import { env } from "@/server/env";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  try {
    await completeSignIn(new URL(request.url));
  } catch (error) {
    if (!(error instanceof SignInRefused)) {
      console.error(
        JSON.stringify({ level: "error", at: "sign_in", message: (error as Error).message }),
      );
    }
    return new Response(copy.signInRefused, {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return Response.redirect(new URL("/productions", env().APP_BASE_URL), 303);
}
