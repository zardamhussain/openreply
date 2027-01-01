import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ReelError, shortcode, track, unlink } from "@/lib/polling/reels";

const input = z.object({
  action: z.enum(["read", "link", "refresh", "unlink"]),
  binding: z.string().uuid(),
  media: z.string().regex(/^[\w.-]{1,256}$/),
  url: z.string().max(2048),
});
export async function POST(req: Request) {
  const expected = Buffer.from("Bearer " + process.env.REEL_API_SECRET);
  const actual = Buffer.from(req.headers.get("authorization") ?? "");
  if (
    !process.env.REEL_API_SECRET ||
    !process.env.REEL_WORKSPACE_ID ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  )
    return new Response(null, { status: 401 });
  const parsed = input.safeParse(await req.json().catch(() => null));
  const code = parsed.success && shortcode(parsed.data.url);
  if (!parsed.success || !code) return new Response(null, { status: 400 });
  const { binding: id, media, action } = parsed.data;
  const link = { id, media, code };
  try {
    if (action === "unlink") {
      await unlink(link);
      return new Response(null, { status: 204 });
    }
    return Response.json(await track(link, action));
  } catch (e) {
    if (e instanceof ReelError)
      return Response.json({ error: e.message }, { status: e.status });
    return Response.json(
      { error: "Instagram tracking is temporarily unavailable." },
      { status: 503 },
    );
  }
}
