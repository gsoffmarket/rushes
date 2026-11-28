import { beginSignIn } from "@/server/auth";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  return Response.redirect(await beginSignIn(), 302);
}
