import { z } from "zod";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
  type WorkspaceContext,
} from "@/lib/workspace-access";

import { ApiError, checkOrigin, readJson } from "@/lib/integrations/http";
export { ApiError as PostError } from "@/lib/integrations/http";
export function postBody(request: Request) {
  checkOrigin(request);
  return readJson(request, 256 * 1024);
}

export async function postsRequest(
  write: boolean,
  fn: (context: WorkspaceContext) => Promise<unknown>,
) {
  try {
    const context = await getCurrentWorkspaceContext();
    if (!context) throw new ApiError("Sign in to access posts.", 401);
    if (write && !canManageWorkspace(context.role))
      throw new ApiError("An owner or admin can manage posts.", 403);
    return Response.json(
      { data: await fn(context) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof z.ZodError)
      return Response.json(
        { error: error.issues[0]?.message },
        { status: 400 },
      );
    if (error instanceof ApiError || error instanceof SyntaxError) {
      return Response.json(
        { error: error.message },
        { status: error instanceof ApiError ? error.status : 400 },
      );
    }
    return Response.json(
      {
        error: "Unable to complete the post operation. Refresh and try again.",
      },
      { status: 500 },
    );
  }
}
