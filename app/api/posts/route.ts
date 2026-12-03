import { postsRequest, postBody } from "@/lib/posts/http";
import { listPosts } from "@/lib/posts/query";
import { savePost } from "@/lib/posts/mutate";

export function GET(request: Request) {
  return postsRequest(false, (context) =>
    listPosts(context.workspaceId, new URL(request.url).searchParams),
  );
}
export function POST(request: Request) {
  return postsRequest(true, async (context) =>
    savePost(context, await postBody(request)),
  );
}
