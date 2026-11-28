import { handleWorkerRequest } from "@/server/workerApi";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

async function route(request: Request, context: Context): Promise<Response> {
  const { path } = await context.params;
  return handleWorkerRequest(request, path.join("/"));
}

export { route as GET, route as POST };
