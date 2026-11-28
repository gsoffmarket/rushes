// Liveness only: proves the process serves requests. It reveals nothing about
// configuration or providers.
export const dynamic = "force-dynamic";

export function GET(): Response {
  return new Response("ok", { headers: { "Cache-Control": "no-store" } });
}
