import { Queue } from "bullmq";
import { getRedisConnection } from "@/lib/queue/client";

export type PostJob = { targetId: string; postId: string; revision: number };
export type PostTask = "publish" | "activate" | "recover";
export const POST_QUEUE = "post-scheduler";
export const SCHEDULER_HEARTBEAT = "health:post-scheduler";
let queue: Queue<PostJob> | undefined;
export function getPostQueue() {
  return (queue ??= new Queue<PostJob>(POST_QUEUE, {
    connection: getRedisConnection(),
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  }));
}
