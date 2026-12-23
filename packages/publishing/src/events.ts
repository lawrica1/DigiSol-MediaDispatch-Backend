/** Live status: the worker and API publish small change notices; the API streams them to browsers (SSE). */
import type { Redis } from 'ioredis';

export interface LiveEvent {
  type:
    | 'post.updated'
    | 'channel.updated'
    | 'media.updated'
    | 'render.updated'
    | 'video.updated'
    | 'notification.created'
    | 'inbox.updated'
    | 'approval.updated'
    | 'boost.updated'
    | 'report.updated';
  workspaceId: string;
  id: string;
  status?: string;
}

export const eventsChannel = (tenantId: string) => `md:events:${tenantId}`;

export async function emit(
  redis: Pick<Redis, 'publish'> | undefined,
  tenantId: string,
  e: LiveEvent,
): Promise<void> {
  if (!redis) return;
  try {
    await redis.publish(eventsChannel(tenantId), JSON.stringify(e));
  } catch {
    // Live updates are best-effort: the UI also refreshes on focus and every 30 seconds.
  }
}
