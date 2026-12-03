import { postsRequest, postBody } from "@/lib/posts/http";
import { getPost } from "@/lib/posts/query";
import { savePost, actOnPost } from "@/lib/posts/mutate";

type Context = { params: Promise<{ id: string }> };
export function GET(_: Request, { params }: Context) {
  return postsRequest(false, async (context) =>
    getPost(context.workspaceId, (await params).id),
  );
}
export function PUT(request: Request, { params }: Context) {
  return postsRequest(true, async (context) =>
    savePost(context, await postBody(request), (await params).id),
  );
}
export function POST(request: Request, { params }: Context) {
  return postsRequest(true, async (context) =>
    actOnPost(context, (await params).id, await postBody(request)),
  );
}
